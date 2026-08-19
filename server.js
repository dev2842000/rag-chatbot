/**
 * Crobo Chatbot - Express Server
 *
 * Run:   npm start
 * Dev:   npm run dev
 * Visit: http://localhost:8000
 * API:   POST /api/chat
 */

require("dotenv").config();
const express = require("express");
const path = require("path");
const CroboBot = require("./chatbot");
const { escalateToAgent, resolveConversation, sendMessage, getMessages, getConversation } = require("./freshchatEscalation");
const { registerWhatsAppRoutes } = require("./whatsapp");
const { registerFreshchatWebhookRoutes } = require("./freshchat-webhook");
const { authenticateChatbot, getRecentTransactions, extractTransactionIdList, formatRecentTransactionsContext, getTransactionById, extractTransactionId, formatTransactionContext, getUserLimits, formatLimitsContext, isJwtExpired } = require("./croboApi");
const db = require("./db");
const { getRagChunkCount, getFreshchatChunkCount, loadRagChunks, saveRagChunk,
        bulkSaveRagChunks, getSessionLogs, getUnchunkedSessions } = db;

const app = express();
const PORT = process.env.PORT || 8000;

app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; } // needed for Freshchat webhook signature verification
}));
app.use(express.urlencoded({ extended: false })); // needed for Twilio WhatsApp webhooks
app.use(express.static(path.join(__dirname, "public")));

// ─────────────────────────────────────────────
// Initialize bot + database
// ─────────────────────────────────────────────

console.log("\n" + "=".repeat(50));
console.log("  CROBO SUPPORT CHATBOT (Node.js)");
console.log("=".repeat(50) + "\n");

const bot = new CroboBot();

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

/**
 * Build a RAG chunk from chat_logs for a given session.
 * Uses the DB as source of truth so it works even after session history is cleared.
 */
async function buildChunkFromLogs(sessionId, channel = 'web') {
  const logs = await getSessionLogs(sessionId);
  if (logs.length < 4) return null;
  const lines = logs.map(m =>
    `${m.role === 'user' ? 'Customer' : 'Agent'}: ${m.content}`
  );
  const firstUserMsg = logs.find(m => m.role === 'user')?.content || '';
  return {
    id: `live_${sessionId}_${Date.now()}`,
    source: 'live_chat',
    text: lines.join('\n'),
    metadata: {
      first_query: firstUserMsg.slice(0, 200),
      num_turns: logs.length,
      date: new Date().toISOString().split('T')[0],
      channel,
    },
  };
}

/**
 * Convert all sessions in chat_logs that don't have a rag_chunk yet.
 * Called at startup and periodically so no conversation is left behind.
 */
async function syncChatLogsToRagChunks() {
  const sessions = await getUnchunkedSessions(4);
  if (sessions.length === 0) return;
  console.log(`[RAG Sync] ${sessions.length} sessions to convert...`);
  let saved = 0;
  for (const { session_id } of sessions) {
    const chunk = await buildChunkFromLogs(session_id, 'web');
    if (!chunk) continue;
    await saveRagChunk(chunk);
    bot.addChunk(chunk);
    saved++;
  }
  if (saved > 0) console.log(`[RAG Sync] ✅ Added ${saved} new chunks from chat_logs`);
}

// ─────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────

// WhatsApp via Twilio (only needed if NOT using Freshchat's WhatsApp number)
registerWhatsAppRoutes(app, bot, db);

// WhatsApp via Freshchat (use this if WhatsApp is connected to Freshchat)
registerFreshchatWebhookRoutes(app, bot, db);

// Chat endpoint
app.post("/api/chat", async (req, res) => {
  try {
    const { message, session_id = "default", user_email, user_name, user_phone, user_token, conversation_id: clientConvId, user_id: clientUserId } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Message cannot be empty" });
    }

    const session = await db.getSession(session_id);
    const convId = session.freshchatConversationId || clientConvId;

    // Agent mode: send to Freshchat (actor_id must be the conversation's user)
    if (convId) {
      try {
        const conv = await getConversation(convId);

        // If conversation was resolved, clear session and fall through to bot
        if (conv?.status === "resolved") {
          console.log(`[Chat] conv:${convId} is resolved — clearing session, starting fresh`);
          session.freshchatConversationId = null;
          session.freshchatUserId = null;
          session.escalated = false;
          session.history = [];
          await db.saveSession(session_id, session);
          // fall through to normal bot flow below
        } else {
          const userId = conv?.user_id ?? conv?.userId ?? conv?.users?.[0]?.id ?? (typeof conv?.users?.[0] === 'string' ? conv.users[0] : null);
          if (!userId) {
            console.error("[Agent send] No user_id. conv keys:", Object.keys(conv || {}));
            return res.status(500).json({
              error: "Could not determine conversation user. Please start a new chat.",
              response: "Something went wrong. Please refresh and start a new conversation.",
              agent_mode: true,
            });
          }
          const sendConvId = conv?.conversation_id ?? convId;
          console.log("[Agent send] convId:", sendConvId, "userId:", userId);

          // Detect user satisfaction before relaying — so we can close the ticket
          const userSatisfied = /\b(thanks?(\s+for)?|thank\s+you|got\s+it(\s+(done|sorted))?|all\s+good|problem\s+solved|issue\s+resolved|that'?s\s+(all|great)|no\s+more\s+help|bye|goodbye|all\s+done|done\s+thanks?|much\s+better|resolved)\b/i.test(message.trim());

          await sendMessage(sendConvId, userId, message.trim());
          session.history.push({ role: "user", content: message.trim() });
          await db.logMessage(session_id, "user", message.trim());

          if (userSatisfied) {
            // Close the Freshchat ticket and exit agent mode
            try {
              await resolveConversation(sendConvId);
              console.log(`[Chat] User satisfied in agent mode — Freshchat conv ${sendConvId} resolved`);
            } catch (err) {
              console.warn("[Chat] Could not resolve Freshchat conversation:", err.message);
            }
            const goodbyeMsg = "Thank you! Your conversation has been closed. Feel free to message us anytime if you need further help.";
            session.freshchatConversationId = null;
            session.freshchatUserId = null;
            session.escalated = false;
            session.history = [];
            await db.saveSession(session_id, session);
            await db.logMessage(session_id, "assistant", goodbyeMsg);
            return res.json({
              response: goodbyeMsg,
              agent_mode: false,
              escalated: false,
            });
          }

          session.freshchatConversationId = sendConvId;
          session.freshchatUserId = userId;
          await db.saveSession(session_id, session);
          // Return silently — no confirmation bubble needed; user already sees their own message
          return res.json({
            agent_mode: true,
            silent: true,
            escalated: true,
            conversation_id: sendConvId,
            user_id: userId,
          });
        }
      } catch (err) {
        console.error("[Agent send] conversationId:", convId, "error:", err.message);
        // Clear broken session and fall through to bot
        session.freshchatConversationId = null;
        session.freshchatUserId = null;
        await db.saveSession(session_id, session);
      }
    }

    // ── Authenticate upfront (on every chat initiation) ──
    const isDev = process.env.ENV === 'dev';
    const authPhone  = user_phone  || (isDev ? process.env.DEV_USER_PHONE  : null);
    const authEmail  = user_email  || (isDev ? process.env.DEV_USER_EMAIL  : null);
    const authName   = user_name   || (isDev ? process.env.DEV_USER_NAME   : null);
    let resolvedToken = user_token || session.userToken || null;
    if (resolvedToken && isJwtExpired(resolvedToken)) {
      console.log(`[Chat] Stored token expired — re-authenticating`);
      resolvedToken = null;
      session.userToken = null;
    }
    if (!resolvedToken) {
      if (!authPhone) {
        console.warn(`[Chat] No phone available for auth — API calls will be skipped`);
      } else {
        console.log(`[Chat] Authenticating with ${authPhone}${isDev ? ' (dev user)' : ''}`);
        resolvedToken = await authenticateChatbot(authPhone);
      }
      if (resolvedToken) {
        session.userToken = resolvedToken;
        await db.saveSession(session_id, session);
        console.log(`[Chat] ✅ Token obtained and saved to session`);
      } else {
        console.warn(`[Chat] Auth failed — API calls will be skipped`);
      }
    } else {
      console.log(`[Chat] Using existing token from session`);
    }

    // ── Transaction / Limits lookup ──
    let transactionContext = null;
    const msg = message.trim();

    // Limits query — check before transaction so it short-circuits
    const isLimitsQuery = /\blimit|how much can i send|max(imum)?\s*(transfer|send|amount)|min(imum)?\s*(transfer|send|amount)|sending limit|transfer limit|daily\s*(limit|cap)|weekly\s*(limit|cap)|monthly\s*(limit|cap)/i.test(msg);
    if (resolvedToken && authPhone && isLimitsQuery) {
      console.log(`[Chat] Limits query detected — fetching user limits`);
      const limits = await getUserLimits(authPhone, resolvedToken);
      transactionContext = formatLimitsContext(limits);
      if (transactionContext) {
        console.log(`[Chat] ✅ User limits fetched`);
      } else {
        // Still set a context so the bot answers from this and doesn't escalate
        transactionContext = '[USER TRANSACTION LIMITS] Could not retrieve limits at this time. Tell the user to try again or contact support.';
        console.warn(`[Chat] No limits data returned — using fallback context`);
      }
    }

    // Check if user is picking a number from the recent transactions list.
    // Matches bare digits ("3"), ordinals ("3rd", "10th"), or phrases ("check 3rd transaction").
    const numberPick = (() => {
      if (/^([1-9][0-9]?)$/.test(msg.trim())) return parseInt(msg.trim(), 10);
      const m = msg.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/i);
      return m ? parseInt(m[1], 10) : null;
    })();
    const pickedTxnId = numberPick && session.recentTransactionIds?.[numberPick - 1]
      ? session.recentTransactionIds[numberPick - 1]
      : null;

    const txnId = pickedTxnId || extractTransactionId(msg);
    const isTransactionQuery = !isLimitsQuery && /transaction|transfer|payment|refund|pending|failed|send|sent|money/i.test(msg);

    if (resolvedToken && (txnId || isTransactionQuery)) {
      if (txnId) {
        console.log(`[Chat] ${pickedTxnId ? `User picked #${numberPick}` : 'Transaction ID detected'}: ${txnId} — fetching details`);
        const txnData = await getTransactionById(txnId, resolvedToken);
        if (txnData) {
          transactionContext = formatTransactionContext(txnData);
          console.log(`[Chat] ✅ Transaction data fetched for ${txnId}`);
        } else {
          console.log(`[Chat] Transaction ${txnId} not found`);
          transactionContext = `[Transaction ID ${txnId} was provided but could not be found in the system. Tell the user this transaction ID appears invalid or does not exist on their account.]`;
        }
      } else {
        console.log(`[Chat] Transaction query without ID — fetching recent transactions`);
        const recent = await getRecentTransactions(resolvedToken);
        if (recent && recent.length > 0) {
          session.recentTransactionIds = extractTransactionIdList(recent);
          transactionContext = formatRecentTransactionsContext(recent);
          console.log(`[Chat] ✅ Recent transactions fetched (${recent.length}), IDs saved to session`);
        } else {
          console.log(`[Chat] No recent transactions found`);
        }
      }
    }

    const result = await bot.chat(message.trim(), session.history, transactionContext);

    // Escalate to Freshchat agent when bot cannot handle
    let escalationResult = null;
    const escalationEnabled = process.env.ESCALATION_ENABLED !== "false";
    if (escalationEnabled && result.shouldEscalate) {
      escalationResult = await escalateToAgent({
        sessionId: session_id,
        userMessage: message.trim(),
        conversationHistory: session.history,
        userEmail: authEmail,
        userName: authName,
        userPhone: authPhone,
        reason:
          result.retrievedCount === 0
            ? "no_match"
            : result.topScore < 1.5
              ? "low_confidence"
              : "human_requested",
      });

      if (escalationResult?.success) {
        session.freshchatConversationId = escalationResult.conversationId;
        session.freshchatUserId = escalationResult.userId;
        result.response =
          "I've connected you with a support agent who will assist you shortly. You can continue the conversation here—just type your message below.";
      } else if (escalationResult && !escalationResult.success) {
        console.warn("[Chat] Escalation attempted but failed:", escalationResult.error);
        result.response = "I'm having trouble connecting you to a support agent right now. Please try again in a moment.";
      }
    }

    // ── Satisfaction: save chunk, resolve Freshchat, clear history ──
    if (result.isSatisfied) {
      console.log(`[Chat] User satisfied — clearing session history`);
      // Save this conversation as a new RAG chunk so the bot learns from it
      try {
        const chunk = await buildChunkFromLogs(session_id, 'web');
        if (chunk) {
          await saveRagChunk(chunk);
          bot.addChunk(chunk);
          console.log(`[Chat] ✅ New RAG chunk saved from chat_logs (${chunk.metadata.num_turns} turns)`);
        }
      } catch (err) {
        console.warn(`[Chat] Could not save RAG chunk: ${err.message}`);
      }
      if (session.freshchatConversationId) {
        try {
          await resolveConversation(session.freshchatConversationId);
          console.log(`[Chat] ✅ Freshchat conversation resolved`);
        } catch (err) {
          console.warn(`[Chat] Could not resolve Freshchat conversation: ${err.message}`);
        }
        session.freshchatConversationId = null;
        session.freshchatUserId = null;
        session.escalated = false;
      }
    }

    // Update and persist session history
    session.history.push({ role: "user", content: message.trim() });
    session.history.push({ role: "assistant", content: result.response });
    if (result.isSatisfied) {
      // Clear history after logging the farewell exchange so next session starts fresh
      session.history = [];
    } else if (session.history.length > 20) {
      session.history = session.history.slice(-20);
    }
    await db.saveSession(session_id, session);

    // Log messages for analysis (skip assistant log on API errors — don't pollute DB with fallback text)
    await db.logMessage(session_id, "user", message.trim());
    if (!result.isError) {
      await db.logMessage(session_id, "assistant", result.response, {
        intent: result.intent,
        topScore: result.topScore,
      });
    }

    res.json({
      response: result.response,
      intent: result.intent,
      needs_account_lookup: result.needsAccountLookup,
      retrieved_count: result.retrievedCount,
      top_score: result.topScore,
      escalated: escalationResult?.success ?? false,
      conversation_id: escalationResult?.conversationId,
      user_id: escalationResult?.userId,
      escalation_error: escalationResult?.error,
    });
  } catch (err) {
    console.error("Chat error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Session state (for restoring chat + agent mode on refresh)
app.get("/api/session", async (req, res) => {
  try {
    const { session_id: sessionId = "default" } = req.query;
    const session = await db.getSession(sessionId);
    res.json({
      history: session.history || [],
      agent_mode: !!session.freshchatConversationId,
      conversation_id: session.freshchatConversationId,
      user_id: session.freshchatUserId,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch session" });
  }
});

// Agent messages (for polling agent replies after escalation)
app.get("/api/agent/messages", async (req, res) => {
  try {
    const { session_id: sessionId = "default", conversation_id: clientConvId, debug } = req.query;
    const session = await db.getSession(sessionId);
    const convId = session.freshchatConversationId || clientConvId;
    if (!convId) {
      return res.json({ messages: [], agent_mode: false });
    }
    const rawRes = await getMessages(convId, {
      items_per_page: 50,
      sort_order: "asc",
      sort_by: "created_time",
    });
    const messages = Array.isArray(rawRes) ? rawRes : [];
    if (debug) {
      console.log("[Agent messages] session:", sessionId, "count:", messages.length, "sample:", JSON.stringify(messages[0]));
    }
    return res.json({
      messages,
      agent_mode: true,
      conversation_id: convId,
    });
  } catch (err) {
    console.error("Agent messages error:", err);
    res.status(500).json({ error: "Failed to fetch agent messages" });
  }
});

// Reset session
app.post("/api/reset", async (req, res) => {
  try {
    const { session_id = "default" } = req.body;
    await db.deleteSession(session_id);
    res.json({ status: "ok" });
  } catch (err) {
    res.status(500).json({ error: "Failed to reset session" });
  }
});

// Health check
app.get("/api/health", async (req, res) => {
  try {
    const activeSessions = await db.getActiveSessionCount();
    const ragCount = await getRagChunkCount();
    res.json({
      status: "ok",
      conversations_indexed: bot.retriever.conversations.length,
      rag_chunks_in_db: ragCount,
      sessions_active: activeSessions,
      has_api_key: !!bot.client,
    });
  } catch (err) {
    res.json({ status: "ok", conversations_indexed: bot.retriever.conversations.length, has_api_key: !!bot.client });
  }
});

// Config for frontend (Freshchat widget token, etc.)
app.get("/api/config", (req, res) => {
  res.json({
    freshchatWidgetToken: process.env.FRESHCHAT_WIDGET_TOKEN || null,
  });
});

// Debug: raw Freshchat messages
app.get("/api/debug/agent-messages", async (req, res) => {
  try {
    const { session_id: sessionId = "default" } = req.query;
    const session = await db.getSession(sessionId);
    if (!session.freshchatConversationId) {
      return res.json({
        error: "No escalated conversation for this session",
        hint: "Escalate first, then use session_id from localStorage.getItem('crobo_session_id')",
        sessionId,
      });
    }
    const messages = await getMessages(session.freshchatConversationId);
    return res.json({
      conversation_id: session.freshchatConversationId,
      message_count: messages.length,
      messages: messages.slice(-5),
      hint: "Agent messages have actor_type='agent'. They appear in the chat UI when polling.",
    });
  } catch (err) {
    return res.status(500).json({ error: String(err.message) });
  }
});

// Debug retrieval
app.get("/api/debug", (req, res) => {
  const { q } = req.query;
  if (!q) return res.status(400).json({ error: "Provide ?q=your+query" });
  const results = bot.getRetrievalDebug(q);
  res.json({ query: q, results });
});

// Serve web UI
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ─────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────

db.initDb().then(async () => {
  // Read JSONL to know how many freshchat chunks we expect
  const jsonlChunks = bot.readChunksFromFile("data/freshchat_rag_chunks.jsonl");
  const freshchatCount = await getFreshchatChunkCount();

  if (freshchatCount < jsonlChunks.length) {
    console.log(`📥 DB has ${freshchatCount}/${jsonlChunks.length} Freshchat chunks — seeding missing entries...`);
    const inserted = await bulkSaveRagChunks(jsonlChunks.map(c => ({ ...c, source: 'freshchat' })));
    console.log(`✅ Seeded ${inserted} new Freshchat chunks (total: ${jsonlChunks.length})`);
  }

  // Load full index from DB (Freshchat + live_chat)
  const allChunks = await loadRagChunks();
  bot.loadChunks(allChunks);
  const liveCount = allChunks.length - jsonlChunks.length;
  console.log(`✅ Loaded ${allChunks.length} RAG chunks from DB (freshchat: ${jsonlChunks.length}, live: ${liveCount > 0 ? liveCount : 0})`);


  // Convert any chat_logs sessions that haven't been chunked yet
  await syncChatLogsToRagChunks();
  // Re-run every 6 hours to pick up conversations that ended without a goodbye
  setInterval(syncChatLogsToRagChunks, 6 * 60 * 60 * 1000);

  app.listen(PORT, () => {
    console.log(`\n🚀 Server running at:`);
    console.log(`   Web UI:    http://localhost:${PORT}`);
    console.log(`   API:       http://localhost:${PORT}/api/chat`);
    console.log(`   WhatsApp:  http://localhost:${PORT}/api/whatsapp          (Twilio webhook)`);
    console.log(`   WhatsApp:  http://localhost:${PORT}/api/freshchat-webhook  (Freshchat webhook)`);
    console.log(`   Health:    http://localhost:${PORT}/api/health`);
    console.log(`   Debug:     http://localhost:${PORT}/api/debug?q=kyc+failed\n`);
  });
}).catch(err => {
  console.error("Failed to initialise database:", err.message);
  process.exit(1);
});
