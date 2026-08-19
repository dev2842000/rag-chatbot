/**
 * WhatsApp webhook handler via Twilio
 *
 * Twilio sends a POST with form-data when a WhatsApp message arrives.
 * We parse it, run through the bot, and return a TwiML reply.
 *
 * Setup:
 *   1. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM in .env
 *   2. Point your Twilio WhatsApp sandbox/number webhook to:
 *      https://your-domain.com/api/whatsapp
 */

const twilio = require("twilio");
const { escalateToAgent, resolveConversation, getConversation, sendMessage } = require("./freshchatEscalation");
const { authenticateChatbot, getRecentTransactions, extractTransactionIdList, formatRecentTransactionsContext, getTransactionById, extractTransactionId, formatTransactionContext, getUserLimits, formatLimitsContext, isJwtExpired } = require("./croboApi");

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

/** Wrap a message in TwiML so Twilio delivers it as a WhatsApp reply */
function twiml(message) {
  const escaped = message
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>`;
}

/**
 * Validate Twilio's request signature.
 * Set TWILIO_VALIDATE_SIGNATURE=false to skip (useful for local dev/ngrok).
 */
function isValidTwilioRequest(req) {
  if (process.env.TWILIO_VALIDATE_SIGNATURE === "false") return true;

  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) {
    console.warn("[WhatsApp] TWILIO_AUTH_TOKEN not set — skipping signature validation");
    return true;
  }

  const signature = req.headers["x-twilio-signature"];
  if (!signature) return false;

  // TWILIO_WEBHOOK_URL lets you override the URL used for validation
  // (needed when behind a proxy/ngrok that changes protocol/host)
  const url =
    process.env.TWILIO_WEBHOOK_URL ||
    `${req.protocol}://${req.get("host")}${req.originalUrl}`;

  return twilio.validateRequest(authToken, signature, url, req.body);
}

// ─────────────────────────────────────────────
// Route registration
// ─────────────────────────────────────────────

/**
 * Register WhatsApp webhook routes on the Express app.
 * Call this from server.js after the bot and sessions are initialised.
 */
function registerWhatsAppRoutes(app, bot, db) {
  app.post("/api/whatsapp", async (req, res) => {
    res.set("Content-Type", "text/xml");

    if (!isValidTwilioRequest(req)) {
      console.warn("[WhatsApp] Rejected — invalid Twilio signature");
      return res.status(403).send(twiml("Unauthorized"));
    }

    const from = req.body.From;
    const body = req.body.Body?.trim();

    if (!from || !body) {
      return res.send(twiml("Sorry, I couldn't understand your message. Please try again."));
    }

    const sessionId = from.replace(/^whatsapp:/, "");
    console.log(`\n━━━ [WhatsApp] Incoming ━━━`);
    console.log(`  From    : ${sessionId}`);
    console.log(`  Message : ${body.slice(0, 120)}`);

    const session = await db.getSession(sessionId);
    console.log(`  Session : escalated=${session.escalated} | fcConvId=${session.freshchatConversationId || 'none'}`);

    try {
      // ── Authenticate upfront — WhatsApp phone is Twilio-verified, safe to auth ──
      const authPhone = sessionId; // verified WhatsApp number
      let authToken = session.userToken || null;
      if (authToken && isJwtExpired(authToken)) {
        console.log(`  [Auth] Stored token expired — re-authenticating`);
        authToken = null;
        session.userToken = null;
      }
      if (!authToken) {
        console.log(`  [Auth] No token in session — authenticating for ${authPhone}`);
        authToken = await authenticateChatbot(authPhone);
        if (authToken) {
          session.userToken = authToken;
          await db.saveSession(sessionId, session);
          console.log(`  [Auth] ✅ Token obtained and saved to session`);
        } else {
          console.warn(`  [Auth] ⚠️  Authentication failed — API calls will be skipped`);
        }
      } else {
        console.log(`  [Auth] Using existing token from session`);
      }

      // ── Already escalated: relay message directly to Freshchat agent ──
      if (session.freshchatConversationId) {
        console.log(`  [Step 1] Session is escalated — checking Freshchat conversation status`);
        try {
          const conv = await getConversation(session.freshchatConversationId);
          console.log(`  [Step 1] Freshchat conv status: ${conv?.status}`);

          // If the agent resolved the conversation, clear escalation and restart bot
          if (conv?.status === "resolved") {
            console.log(`  [Step 1] Conversation resolved — clearing session, restarting bot flow`);
            session.freshchatConversationId = null;
            session.freshchatUserId = null;
            session.escalated = false;
            session.history = [];
            await db.saveSession(sessionId, session);
            // fall through to normal bot flow below
          } else {
            const userId =
              conv?.user_id ??
              conv?.userId ??
              conv?.users?.[0]?.id ??
              (typeof conv?.users?.[0] === "string" ? conv.users[0] : null);

            console.log(`  [Step 1] Relaying to agent — convId=${conv?.conversation_id} userId=${userId}`);
            if (userId) {
              const convId = conv?.conversation_id ?? session.freshchatConversationId;

              // Detect satisfaction so we can close the Freshchat ticket
              const userSatisfied = /\b(thanks?(\s+for)?|thank\s+you|got\s+it(\s+(done|sorted))?|all\s+good|problem\s+solved|issue\s+resolved|that'?s\s+(all|great)|no\s+more\s+help|bye|goodbye|all\s+done|done\s+thanks?|much\s+better|resolved)\b/i.test(body);

              await sendMessage(convId, userId, body);
              session.history.push({ role: "user", content: body });
              await db.logMessage(sessionId, "user", body);

              if (userSatisfied) {
                try {
                  await resolveConversation(convId);
                  console.log(`  [Step 1] User satisfied — Freshchat conv ${convId} resolved`);
                } catch (err) {
                  console.warn(`  [Step 1] Could not resolve Freshchat conversation: ${err.message}`);
                }
                const goodbyeMsg = "Thank you! Your conversation has been closed. Feel free to message us anytime if you need further help.";
                session.freshchatConversationId = null;
                session.freshchatUserId = null;
                session.escalated = false;
                session.history = [];
                await db.saveSession(sessionId, session);
                await db.logMessage(sessionId, "assistant", goodbyeMsg);
                return res.send(twiml(goodbyeMsg));
              }

              await db.saveSession(sessionId, session);
              console.log(`  [Step 1] ✅ Message relayed to agent — no bot reply sent`);
              // Return empty TwiML — no confirmation needed, agent reply comes back via webhook
              return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response></Response>`);
            } else {
              console.warn(`  [Step 1] ⚠️  Could not find userId in conversation — falling through to bot`);
            }
          }
        } catch (err) {
          console.error(`  [Step 1] ❌ Failed to relay to agent: ${err.message} — falling through to bot`);
          session.freshchatConversationId = null;
          session.freshchatUserId = null;
        }
      }

      // ── Transaction / Limits lookup ──
      let transactionContext = null;

      const isLimitsQuery = /\blimit|how much can i send|max(imum)?\s*(transfer|send|amount)|min(imum)?\s*(transfer|send|amount)|sending limit|transfer limit|daily\s*(limit|cap)|weekly\s*(limit|cap)|monthly\s*(limit|cap)/i.test(body);
      if (authToken && isLimitsQuery) {
        console.log(`  [Limits] Limits query detected — fetching user limits`);
        const limits = await getUserLimits(sessionId, authToken);
        transactionContext = formatLimitsContext(limits);
        if (transactionContext) {
          console.log(`  [Limits] ✅ User limits fetched`);
        } else {
          transactionContext = '[USER TRANSACTION LIMITS] Could not retrieve limits at this time. Tell the user to try again or contact support.';
          console.warn(`  [Limits] No limits data returned — using fallback context`);
        }
      }

      // Check if user is picking a number from the recent transactions list.
      // Matches bare digits ("3"), ordinals ("3rd", "10th"), or phrases ("check 3rd transaction").
      const numberPick = (() => {
        if (/^([1-9][0-9]?)$/.test(body.trim())) return parseInt(body.trim(), 10);
        const m = body.match(/\b(\d{1,2})(?:st|nd|rd|th)\b/i);
        return m ? parseInt(m[1], 10) : null;
      })();
      const pickedTxnId = numberPick && session.recentTransactionIds?.[numberPick - 1]
        ? session.recentTransactionIds[numberPick - 1]
        : null;

      const txnId = pickedTxnId || extractTransactionId(body);
      const isTransactionQuery = !isLimitsQuery && /transaction|transfer|payment|refund|pending|failed|send|sent|money/i.test(body);

      if (authToken && (txnId || isTransactionQuery)) {
        if (txnId) {
          console.log(`  [Txn] ${pickedTxnId ? `User picked #${numberPick}` : 'Transaction ID detected'}: ${txnId} — fetching details`);
          const txnData = await getTransactionById(txnId, authToken);
          if (txnData) {
            transactionContext = formatTransactionContext(txnData);
            console.log(`  [Txn] ✅ Transaction data fetched for ${txnId}`);
          } else {
            console.log(`  [Txn] Transaction ${txnId} not found`);
            transactionContext = `[Transaction ID ${txnId} was provided but could not be found in the system. Tell the user this transaction ID appears invalid or does not exist on their account.]`;
          }
        } else {
          console.log(`  [Txn] Transaction query without ID — fetching recent transactions`);
          const recent = await getRecentTransactions(authToken);
          if (recent && recent.length > 0) {
            session.recentTransactionIds = extractTransactionIdList(recent);
            transactionContext = formatRecentTransactionsContext(recent);
            console.log(`  [Txn] ✅ Recent transactions fetched (${recent.length}), IDs saved to session`);
          } else {
            console.log(`  [Txn] No recent transactions found`);
          }
        }
      } else if (!authToken && (txnId || isTransactionQuery)) {
        console.warn(`  [Txn] ⚠️  No token — skipping transaction lookup`);
      }

      // ── Normal bot flow ──
      console.log(`  [Step 2] Running bot.chat()`);
      const t2 = Date.now();
      const result = await bot.chat(body, session.history, transactionContext);
      console.log(`  [Step 2] Bot result — intent=${result.intent} | score=${result.topScore?.toFixed(2)} | refs=${result.retrievedCount} | shouldEscalate=${result.shouldEscalate} | took=${Date.now()-t2}ms`);
      console.log(`  [Step 2] Bot response: ${result.response.slice(0, 100)}...`);
      let responseText = result.response;

      // ── Escalation ──
      const escalationEnabled = process.env.ESCALATION_ENABLED !== "false";
      if (!escalationEnabled) {
        console.log(`  [Step 3] Escalation disabled via ESCALATION_ENABLED=false`);
      } else if (!result.shouldEscalate) {
        console.log(`  [Step 3] No escalation needed (score=${result.topScore?.toFixed(2)}, shouldEscalate=false)`);
      } else {
        const reason = result.retrievedCount === 0
          ? "no_match"
          : result.topScore < (parseFloat(process.env.ESCALATION_SCORE_THRESHOLD) || 1.5)
            ? "low_confidence"
            : "human_requested";
        console.log(`  [Step 3] Escalating — reason=${reason}`);
        try {
          const escalationResult = await escalateToAgent({
            sessionId,
            userMessage: body,
            conversationHistory: session.history,
            userPhone: sessionId,
            reason,
          });

          if (escalationResult?.success) {
            session.freshchatConversationId = escalationResult.conversationId;
            session.freshchatUserId = escalationResult.userId;
            console.log(`  [Step 3] ✅ Escalation success — fc:${escalationResult.conversationId} → ${sessionId}`);
            responseText =
              "I've connected you with a Crobo support agent. They'll review your query and get back to you. " +
              "You can keep sending messages here and they'll be forwarded to the agent.";
          } else {
            console.warn(`  [Step 3] ❌ Escalation failed: ${escalationResult?.error}`);
            responseText = "I'm having trouble connecting you to a support agent right now. Please try again in a moment or contact us directly.";
          }
        } catch (err) {
          console.error(`  [Step 3] ❌ Escalation error: ${err.message}`);
          responseText = "I'm having trouble connecting you to a support agent right now. Please try again in a moment or contact us directly.";
        }
      }

      // ── Satisfaction: save chunk, resolve Freshchat, clear history ──
      if (result.isSatisfied) {
        console.log(`  [Step 3b] User satisfied — clearing session history`);
        try {
          const logs = await db.getSessionLogs(sessionId);
          if (logs.length >= 4) {
            const lines = logs.map(m =>
              `${m.role === 'user' ? 'Customer' : 'Agent'}: ${m.content}`
            );
            const firstUserMsg = logs.find(m => m.role === 'user')?.content || '';
            const chunk = {
              id: `live_${sessionId}_${Date.now()}`,
              source: 'live_chat',
              text: lines.join('\n'),
              metadata: {
                first_query: firstUserMsg.slice(0, 200),
                num_turns: logs.length,
                date: new Date().toISOString().split('T')[0],
                channel: 'whatsapp',
              },
            };
            await db.saveRagChunk(chunk);
            bot.addChunk(chunk);
            console.log(`  [Step 3b] ✅ New RAG chunk saved from chat_logs (${logs.length} turns)`);
          }
        } catch (err) {
          console.warn(`  [Step 3b] Could not save RAG chunk: ${err.message}`);
        }
        if (session.freshchatConversationId) {
          try {
            await resolveConversation(session.freshchatConversationId);
            console.log(`  [Step 3b] ✅ Freshchat conversation resolved`);
          } catch (err) {
            console.warn(`  [Step 3b] Could not resolve Freshchat conversation: ${err.message}`);
          }
          session.freshchatConversationId = null;
          session.freshchatUserId = null;
          session.escalated = false;
        }
      }

      // Persist session + log messages
      session.history.push({ role: "user", content: body });
      session.history.push({ role: "assistant", content: responseText });
      if (result.isSatisfied) {
        session.history = [];
      } else if (session.history.length > 20) {
        session.history = session.history.slice(-20);
      }
      await db.saveSession(sessionId, session);
      await db.logMessage(sessionId, "user", body);
      if (!result.isError) {
        await db.logMessage(sessionId, "assistant", responseText, { intent: result.intent, topScore: result.topScore });
      }

      const twimlResponse = twiml(responseText.slice(0, 1600));
      console.log(`  [Step 4] TwiML: ${twimlResponse.slice(0, 200)}`);
      console.log(`  [Step 4] ✅ Reply sent: ${responseText.slice(0, 80)}...`);
      console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
      return res.send(twimlResponse);
    } catch (err) {
      console.error(`  ❌ [WhatsApp] Unhandled error:`, err);
      return res.send(twiml("Something went wrong. Please try again in a moment."));
    }
  });
}

module.exports = { registerWhatsAppRoutes };
