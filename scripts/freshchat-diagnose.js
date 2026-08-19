#!/usr/bin/env node
/**
 * Freshchat Create Conversation diagnostic script.
 * Run: node scripts/freshchat-diagnose.js
 * Requires: FRESHCHAT_BASE_URL, FRESHCHAT_API_TOKEN in .env
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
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
          Authorization: `Bearer ${process.env.FRESHCHAT_API_TOKEN}`,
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

async function main() {
  const baseUrl = getBaseUrl();
  if (!process.env.FRESHCHAT_API_TOKEN) {
    console.error('Set FRESHCHAT_API_TOKEN in .env');
    process.exit(1);
  }

  console.log('--- 1. Channels ---');
  const chRes = await request(`${baseUrl}/v2/channels`, {});
  console.log('Status:', chRes.status);
  if (chRes.status === 200 && chRes.data?.channels?.length) {
    chRes.data.channels.forEach((c, i) => {
      console.log(`Channel ${i}:`, c.name, 'source:', c.source, 'id:', c.id ?? c.channel_id);
    });
    const ch = chRes.data.channels[0];
    console.log('First channel keys:', Object.keys(ch));
  } else {
    console.log('Channels:', JSON.stringify(chRes.data, null, 2).slice(0, 800));
  }

  console.log('\n--- 2. Conversation fields ---');
  const fieldsRes = await request(`${baseUrl}/conversations/fields`, {});
  console.log('Status:', fieldsRes.status);
  if (fieldsRes.data) console.log('Fields:', JSON.stringify(fieldsRes.data, null, 2).slice(0, 800));

  console.log('\n--- 3. Create test user ---');
  const ref = `diag-${Date.now()}`;
  const userRes = await request(`${baseUrl}/v2/users`, { method: 'POST' }, {
    reference_id: ref,
    first_name: 'Diagnostic',
    last_name: 'User',
  });
  console.log('Status:', userRes.status);
  const userId = userRes.data?.id ?? userRes.data?.user?.id;
  if (!userId) {
    console.log('User create failed:', userRes.data);
    return;
  }
  console.log('userId:', userId);

  // Prefer WEB/CHAT/FRESHCHAT channel (EMAIL/WHATSAPP may not support API-created conversations)
  const channels = chRes.status === 200 ? chRes.data?.channels || [] : [];
  const webChannel = channels.find((c) => ['WEB', 'CHAT', 'FRESHCHAT'].includes(c.source));
  const channel = webChannel || channels[0];
  const channelId = process.env.FRESHCHAT_CHANNEL_ID || (channel ? (channel.channel_id ?? channel.id) : null);
  if (channel) console.log('Using channel:', channel.name, 'source:', channel.source);

  const msg = { actor_type: 'user', actor_id: userId, message_parts: [{ text: { content: 'Diagnostic test message' } }] };
  const payloads = [
    { name: 'users + channel + messages', body: { users: [{ id: userId }], channel_id: channelId, messages: [msg] } },
  ];

  console.log('\n--- 4. Create conversation ---');
  let convId = null;
  for (const { name, body } of payloads) {
    const res = await request(`${baseUrl}/v2/conversations`, { method: 'POST' }, body);
    console.log(name, '->', res.status, res.data?.message || JSON.stringify(res.data).slice(0, 120));
    if (res.status >= 200 && res.status < 300) {
      convId = res.data?.id || res.data?.conversation_id;
      console.log('conversation_id:', convId);
      break;
    }
  }

  if (convId) {
    console.log('\n--- 5. GET conversation (check user_id structure) ---');
    const getConv = await request(`${baseUrl}/v2/conversations/${convId}`, {});
    console.log('GET conversation status:', getConv.status);
    if (getConv.status === 200 && getConv.data) {
      const d = getConv.data;
      console.log('Top-level keys:', Object.keys(d));
      console.log('user_id:', d.user_id, 'userId:', d.userId);
      console.log('users:', JSON.stringify(d.users));
      console.log('Raw (truncated):', JSON.stringify(d, null, 2).slice(0, 800));
    } else {
      console.log('Response:', JSON.stringify(getConv.data).slice(0, 400));
    }

    console.log('\n--- 6. Send follow-up message (POST .../messages) ---');
    const sendRes = await request(
      `${baseUrl}/v2/conversations/${convId}/messages`,
      { method: 'POST' },
      { actor_type: 'user', actor_id: userId, message_parts: [{ text: { content: 'Follow-up message from diagnostic' } }] }
    );
    console.log('Send message ->', sendRes.status, sendRes.data?.message || JSON.stringify(sendRes.data).slice(0, 200));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
