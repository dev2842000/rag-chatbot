/**
 * Freshchat Escalation Service
 * Creates a conversation in Freshchat and assigns to an agent group when the bot cannot handle a query.
 *
 * Env: FRESHCHAT_BASE_URL, FRESHCHAT_API_TOKEN, FRESHCHAT_CHANNEL_ID, FRESHCHAT_GROUP_ID
 *
 * Usage:
 *   const result = await escalateToAgent({
 *     sessionId,
 *     userMessage,
 *     conversationHistory,
 *     userEmail,   // optional - from chat
 *     userName,    // optional
 *     userPhone,   // optional
 *     reason,     // e.g. 'low_confidence', 'no_match', 'human_requested'
 *   });
 */

require('dotenv').config();
const https = require('https');
const http = require('http');

function request(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: options.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...options.headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (ch) => (data += ch));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, data });
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function getBaseUrl() {
  let baseUrl = process.env.FRESHCHAT_BASE_URL || '';
  if (!baseUrl.startsWith('http')) baseUrl = `https://${baseUrl}`;
  return baseUrl.replace(/\/v2\/?$/, '');
}

function getAuthHeaders() {
  const token = process.env.FRESHCHAT_API_TOKEN;
  if (!token) return null;
  return { Authorization: `Bearer ${token}` };
}

/**
 * Create or get Freshchat user by reference_id (session_id)
 */
async function getOrCreateUser({ referenceId, email, firstName, lastName, phone }) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  const userId = referenceId || email || `bot-${Date.now()}`;
  const refId = String(referenceId || userId).slice(0, 100);

  // Try to find existing user by reference_id
  const listUrl = `${baseUrl}/v2/users?reference_id=${encodeURIComponent(refId)}`;
  const listRes = await request(listUrl, { headers });

  if (listRes.status === 200 && listRes.data?.users?.length > 0) {
    return listRes.data.users[0].id;
  }

  // Create user
  const createPayload = {
    reference_id: refId,
    first_name: firstName || 'Customer',
    last_name: lastName || 'User',
  };
  if (email) createPayload.email = email;
  if (phone) createPayload.phone = phone;

  const createRes = await request(`${baseUrl}/v2/users`, { method: 'POST', headers }, createPayload);
  if (createRes.status >= 200 && createRes.status < 300) {
    const uid = createRes.data?.id ?? createRes.data?.user?.id;
    if (uid) return uid;
  }
  throw new Error(`Failed to create user: ${JSON.stringify(createRes.data)}`);
}

/**
 * Create conversation and send transcript as first message
 */
async function createConversation(userId, transcript, channelId) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  channelId = channelId || process.env.FRESHCHAT_CHANNEL_ID;
  if (!channelId) {
    const chRes = await request(`${baseUrl}/v2/channels`, { headers });
    if (chRes.status === 200 && chRes.data?.channels?.length > 0) {
      const channels = chRes.data.channels;
      // Prefer WEB/CHAT/FRESHCHAT channel (EMAIL channels don't support API-created conversations)
      const webCh = channels.find((c) => ['WEB', 'CHAT', 'FRESHCHAT'].includes(c.source));
      const ch = webCh || channels[0];
      channelId = ch.id ?? ch.channel_id;
      if (process.env.DEBUG_ESCALATION) {
        console.log('[Escalation] Using channel:', ch.name, 'source:', ch.source);
      }
    }
  }

  if (!channelId) {
    throw new Error('No channel_id. Set FRESHCHAT_CHANNEL_ID to a WEB/CHAT/FRESHCHAT channel (not EMAIL).');
  }

  // Freshchat Create conversation (per docs + diagnostic):
  // - users: [{ id }] (required; user_id not accepted)
  // - channel_id: required; use WEB/CHAT/FRESHCHAT (EMAIL returns "Messages not supported")
  // - messages: required for FRESHCHAT channel; include transcript as first message
  const messageParts = [{ text: { content: transcript } }];
  const payload = {
    users: [{ id: userId }],
    channel_id: channelId,
    messages: [{ actor_type: 'user', actor_id: userId, message_parts: messageParts }],
  };

  if (process.env.DEBUG_ESCALATION) {
    console.log('[Escalation] Create conversation payload:', JSON.stringify({ ...payload, messages: '[omitted]' }));
  }

  const createRes = await request(
    `${baseUrl}/v2/conversations`,
    { method: 'POST', headers },
    payload,
  );

  if (createRes.status < 200 || createRes.status >= 300) {
    console.error('[Escalation] Create conversation failed:', {
      status: createRes.status,
      userIdLength: userId?.length,
      error: createRes.data,
    });
    throw new Error(`Failed to create conversation: ${JSON.stringify(createRes.data)}`);
  }

  const conv = createRes.data;
  const convId = conv.id || conv.conversation_id || conv.conversation?.id || conv.conversation?.conversation_id;
  if (!convId && process.env.DEBUG_ESCALATION) {
    console.log('[Escalation] Create response keys:', Object.keys(conv || {}));
  }
  return convId;
}

/**
 * Assign conversation to group (or make available for assignment)
 */
async function assignToGroup(conversationId, groupId) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) return;

  groupId = groupId || process.env.FRESHCHAT_GROUP_ID;
  if (!groupId) {
    // Fetch first group if not configured
    const grRes = await request(`${baseUrl}/v2/groups`, { headers });
    if (grRes.status === 200 && grRes.data?.groups?.length > 0) {
      groupId = grRes.data.groups[0].id;
    }
  }

  if (!groupId) {
    // No group - conversation stays in "new" and Assignment Rules/IntelliAssign will route it
    return;
  }

  await request(
    `${baseUrl}/v2/conversations/${conversationId}`,
    { method: 'PUT', headers },
    { group_id: groupId },
  );
}

/**
 * Get conversation details (includes user_id of the conversation owner).
 * API returns user_id directly; also supports userId or users[0].id as fallbacks.
 */
async function getConversation(conversationId) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  const res = await request(`${baseUrl}/v2/conversations/${conversationId}`, { headers });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to get conversation: ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

/**
 * Send a user message to an existing Freshchat conversation.
 */
async function sendMessage(conversationId, userId, text) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  const res = await request(
    `${baseUrl}/v2/conversations/${conversationId}/messages`,
    { method: 'POST', headers },
    {
      actor_type: 'user',
      actor_id: userId,
      message_parts: [{ text: { content: text } }],
    },
  );

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to send message: ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

/**
 * List messages in a Freshchat conversation (for polling agent replies).
 * Returns messages with { id, actor_type, content, created_time }.
 */
async function getMessages(conversationId, options = {}) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  const params = new URLSearchParams();
  if (options.page) params.set('page', String(options.page));
  if (options.items_per_page) params.set('items_per_page', String(options.items_per_page));
  if (options.sort_order) params.set('sort_order', options.sort_order);
  if (options.sort_by) params.set('sort_by', options.sort_by);

  const qs = params.toString();
  const url = `${baseUrl}/v2/conversations/${conversationId}/messages${qs ? `?${qs}` : ''}`;
  const res = await request(url, { headers });

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to get messages: ${JSON.stringify(res.data)}`);
  }

  const raw = res.data?.messages || res.data?.message || res.data?.data?.messages || [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((m) => {
    const parts = m.message_parts || [];
    const content = parts
      .map((p) => (p.text?.content || p.content || '')).filter(Boolean).join('');
    return {
      id: m.id,
      actor_type: (m.actor_type || m.actorType || 'user').toLowerCase(),
      actor_id: m.actor_id,
      content,
      created_time: m.created_time,
    };
  });
}

/**
 * Resolve a Freshchat conversation (mark as resolved).
 * Called when the user indicates satisfaction so the agent queue is kept clean.
 */
async function resolveConversation(conversationId) {
  const baseUrl = getBaseUrl();
  const headers = getAuthHeaders();
  if (!headers) throw new Error('FRESHCHAT_API_TOKEN not set');

  const res = await request(
    `${baseUrl}/v2/conversations/${conversationId}`,
    { method: 'PUT', headers },
    { status: 'resolved' },
  );

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to resolve conversation: ${JSON.stringify(res.data)}`);
  }
  console.log(`[Freshchat] Conversation ${conversationId} marked as resolved`);
  return res.data;
}

/**
 * Escalate a conversation to a Freshchat agent.
 * @returns {Promise<{ success: boolean, conversationId?: string, error?: string }>}
 */
async function escalateToAgent(options) {
  const {
    sessionId,
    userMessage,
    conversationHistory = [],
    userEmail,
    userName,
    userPhone,
    reason = 'escalation',
  } = options;

  if (!process.env.FRESHCHAT_API_TOKEN) {
    return { success: false, error: 'FRESHCHAT_API_TOKEN not configured' };
  }

  try {
    // Build transcript for agent context
    const historyLines = conversationHistory.map(
      (m) => `${m.role === 'user' ? 'Customer' : 'Agent'}: ${m.content}`,
    );
    const transcript = [
      `[Escalated from Crobo bot - reason: ${reason}]`,
      '',
      ...historyLines,
      `Customer: ${userMessage}`,
    ].join('\n');

    const [firstName, ...lastParts] = (userName || '').trim().split(/\s+/);
    const lastName = lastParts.join(' ') || 'User';

    // Always use a unique reference ID so Freshchat creates a brand new
    // user + conversation instead of reopening an existing resolved one.
    const uniqueRef = `${sessionId}_${Date.now()}`;

    const userId = await getOrCreateUser({
      referenceId: uniqueRef,
      email: userEmail,
      firstName: firstName || 'Customer',
      lastName,
      phone: userPhone,
    });

    console.log('[Escalation] new user created:', userId, '| ref:', uniqueRef, '| phone:', userPhone, '| email:', userEmail);

    if (!userId) {
      throw new Error('Failed to get or create user');
    }

    const conversationId = await createConversation(userId, transcript);
    await assignToGroup(conversationId);

    return { success: true, conversationId, userId };
  } catch (err) {
    console.error('Freshchat escalation error:', err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  escalateToAgent,
  resolveConversation,
  getOrCreateUser,
  createConversation,
  assignToGroup,
  getConversation,
  sendMessage,
  getMessages,
};
