/**
 * Freshchat Webhook Handler
 *
 * Freshchat fires a POST to this endpoint whenever a message is created
 * in any conversation — including WhatsApp messages.
 *
 * Setup (in Freshchat console):
 *   Settings → Integrations → Webhooks → Add Webhook
 *   URL: https://your-domain.com/api/freshchat-webhook
 *   Events: message_create
 *
 * How it works:
 *   1. Freshchat POSTs the message payload here
 *   2. We ignore bot/agent messages (only process actor_type === "user")
 *   3. Bot processes the message via TF-IDF + Claude
 *   4. Bot reply is sent back via Freshchat API as actor_type === "agent"
 *      → this prevents webhook loops (agent messages don't re-trigger)
 *   5. If escalation needed: assign conversation to agent group instead
 *      of creating a new one (conversation already exists in Freshchat)
 */

require("dotenv").config();
const crypto = require("crypto");
const twilio = require("twilio");
const { assignToGroup } = require("./freshchatEscalation");
const https = require("https");
const http = require("http");

/**
 * Send a message to a WhatsApp user via Twilio (proactive — not a webhook reply).
 * Used to relay Freshchat agent replies back to the user on WhatsApp.
 */
async function sendWhatsAppMessage(toPhone, text) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM;

  if (!accountSid || !authToken || !from) {
    console.warn("[Freshchat webhook] Twilio not configured — cannot relay agent reply to WhatsApp");
    return;
  }

  const client = twilio(accountSid, authToken);
  await client.messages.create({
    from,
    to: `whatsapp:${toPhone}`,
    body: text.slice(0, 1600),
  });
  // console.log(`[Freshchat webhook] Agent reply relayed to WhatsApp: ${toPhone}`);
}

// ─────────────────────────────────────────────
// Webhook signature verification
// ─────────────────────────────────────────────

/**
 * Verify that the request came from Freshchat using their RSA public key.
 * Freshchat signs the raw request body with RSA-SHA256 and sends the
 * base64-encoded signature in the X-Freshchat-Signature header.
 */
/**
 * Normalize a PEM key: strip headers, re-wrap base64 at 64 chars, re-add headers.
 * Freshchat provides the key with the body on one line; OpenSSL requires 64-char wrapping.
 */
function normalizePem(pem) {
  const base64 = pem
    .replace(/-----BEGIN[^-]+-----/, "")
    .replace(/-----END[^-]+-----/, "")
    .replace(/\s/g, "");
  const wrapped = base64.match(/.{1,64}/g).join("\n");
  // Freshchat labels the key "RSA PUBLIC KEY" but the DER structure is actually
  // SubjectPublicKeyInfo (SPKI), so we use the correct "PUBLIC KEY" header.
  return `-----BEGIN PUBLIC KEY-----\n${wrapped}\n-----END PUBLIC KEY-----`;
}

function verifyWebhookSignature(rawBody, signature) {
  const rawPem = process.env.FRESHCHAT_WEBHOOK_PUBLIC_KEY;

  if (!rawPem) {
    console.warn("[Freshchat webhook] FRESHCHAT_WEBHOOK_PUBLIC_KEY not set — skipping signature check");
    return true;
  }

  if (!signature) {
    // Freshchat doesn't sign all event types — allow through but log it
    console.warn("[Freshchat webhook] No X-Freshchat-Signature header — allowing through");
    return true;
  }

  try {
    const publicKeyPem = normalizePem(rawPem);
    const verify = crypto.createVerify("RSA-SHA256");
    verify.update(rawBody);
    return verify.verify(publicKeyPem, signature, "base64");
  } catch (err) {
    console.error("[Freshchat webhook] Signature verification error:", err.message);
    return false;
  }
}

// ─────────────────────────────────────────────
// Freshchat API helpers
// ─────────────────────────────────────────────

function getBaseUrl() {
  let baseUrl = process.env.FRESHCHAT_BASE_URL || "";
  if (!baseUrl.startsWith("http")) baseUrl = `https://${baseUrl}`;
  return baseUrl.replace(/\/v2\/?$/, "");
}

function getAuthHeaders() {
  const token = process.env.FRESHCHAT_API_TOKEN;
  if (!token) return null;
  return { Authorization: `Bearer ${token}` };
}

function fcRequest(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method: options.method || "GET",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...options.headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (ch) => (data += ch));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, data });
          }
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

// Cache the bot's agent ID so we only fetch it once
let botAgentId = process.env.FRESHCHAT_BOT_AGENT_ID || null;

async function getBotAgentId() {
  if (botAgentId) return botAgentId;
  // Freshchat's /v2/agents/me returns 404 with API tokens (only works with OAuth).
  // FRESHCHAT_BOT_AGENT_ID must be set in .env — run: node get-agent-id.js
  console.error("[Freshchat webhook] FRESHCHAT_BOT_AGENT_ID not set in .env — run: node get-agent-id.js");
  return null;
}

/**
 * Send a reply from the bot as actor_type "agent".
 * This shows correctly in Freshchat and does NOT re-trigger the webhook.
 */
async function sendBotReply(conversationId, text) {
  const headers = getAuthHeaders();
  if (!headers) throw new Error("FRESHCHAT_API_TOKEN not set");

  const agentId = await getBotAgentId();
  if (!agentId) throw new Error("Could not determine bot agent ID");

  const res = await fcRequest(
    `${getBaseUrl()}/v2/conversations/${conversationId}/messages`,
    { method: "POST", headers },
    {
      actor_type: "agent",
      actor_id: agentId,
      message_parts: [{ text: { content: text } }],
    }
  );

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Failed to send bot reply: ${JSON.stringify(res.data)}`);
  }
  return res.data;
}

/** Extract plain text from a Freshchat message_parts array */
function extractText(messageParts = []) {
  return messageParts
    .map((p) => p.text?.content || p.content || "")
    .filter(Boolean)
    .join(" ")
    .trim();
}

// ─────────────────────────────────────────────
// Route registration
// ─────────────────────────────────────────────

function registerFreshchatWebhookRoutes(app, bot, db) {
  // Fetch bot agent ID at startup so first message isn't delayed
  getBotAgentId().catch(() => {});

  app.post("/api/freshchat-webhook", async (req, res) => {
    // Verify signature before anything else
    const signature = req.headers["x-freshchat-signature"];
    if (!verifyWebhookSignature(req.rawBody, signature)) {
      console.warn("[Freshchat webhook] Rejected — invalid signature");
      return res.status(403).json({ error: "Invalid signature" });
    }

    // Acknowledge immediately — Freshchat expects a fast 200
    res.status(200).json({ status: "ok" });

    const { actor, action, data } = req.body || {};

    // Debug: log every non-message_create action so we can see what Freshchat sends
    // if (action !== "message_create") {
    //   console.log(`[Freshchat webhook] action="${action}" payload:`, JSON.stringify(req.body, null, 2));
    // }

    // ── Conversation reopened: immediately re-resolve it so a new conversation is always created ──
    if (action === "conversation_reopen") {
      const conversationId =
        data?.reopen?.conversation?.conversation_id ||
        data?.conversation?.conversation_id;
      if (conversationId) {
        try {
          const headers = getAuthHeaders();
          if (headers) {
            await fcRequest(
              `${getBaseUrl()}/v2/conversations/${conversationId}`,
              { method: "PUT", headers },
              { status: "resolved" }
            );
            // console.log(`[Freshchat webhook] Re-resolved conversation ${conversationId} — next message will create a new conversation`);
          }
        } catch (err) {
          console.error("[Freshchat webhook] Failed to re-resolve reopened conversation:", err.message);
        }
        // Clear session state so next message is treated as fresh
        try {
          const row = await db.getSessionByFreshchatConvId(conversationId);
          if (row?.session_id) await db.clearEscalation(row.session_id);
          await db.clearEscalation(conversationId);
        } catch (err) {
          console.error("[Freshchat webhook] Failed to clear session for reopened conversation:", err.message);
        }
      }
      return;
    }

    // ── Conversation resolved: clear escalation so next user message starts fresh ──
    if (action === "conversation_resolution") {
      const conversationId =
        data?.resolve?.conversation?.conversation_id ||
        data?.conversation?.conversation_id ||
        data?.conversation?.id;
      if (conversationId) {
        try {
          // Find the WhatsApp session (phone-keyed) linked to this conversation
          const row = await db.getSessionByFreshchatConvId(conversationId);
          if (row?.session_id) {
            // Notify the user on WhatsApp that the conversation has been resolved
            try {
              await sendWhatsAppMessage(
                row.session_id,
                "Your conversation with a Crobo support agent has been resolved. " +
                "If you need further help, feel free to message us anytime — we're happy to assist!"
              );
            } catch (err) {
              console.error("[Freshchat webhook] Failed to send resolution message to WhatsApp:", err.message);
            }
            await db.clearEscalation(row.session_id);
            // console.log(`[Freshchat webhook] conv:${conversationId} resolved — WhatsApp session cleared for ${row.session_id}`);
          }
          // Also clear the Freshchat-native session (keyed by conversationId itself)
          await db.clearEscalation(conversationId);
        } catch (err) {
          console.error("[Freshchat webhook] Failed to clear resolved session:", err.message);
        }
      }
      return;
    }

    // Only handle message creation events
    if (action !== "message_create") return;

    const actorType = (actor?.actor_type || data?.message?.actor_type || "").toLowerCase();
    const actorId = actor?.actor_id || data?.message?.actor_id;
    const message = data?.message;
    const conversationId =
      message?.conversation_id ||
      data?.conversation?.conversation_id;
    const text = extractText(message?.message_parts);

    if (!conversationId || !text) return;

    // ── Agent reply: relay back to WhatsApp if this conversation came from WhatsApp ──
    if (actorType === "agent") {
      const botId = await getBotAgentId();
      if (actorId === botId) return; // skip our own bot's messages

      const row = await db.getSessionByFreshchatConvId(conversationId);
      if (row?.session_id) {
        try {
          await sendWhatsAppMessage(row.session_id, text);
        } catch (err) {
          console.error("[Freshchat webhook] Failed to relay agent reply to WhatsApp:", err.message);
        }
      }
      return;
    }

    // Only process user messages for the bot flow
    if (actorType !== "user") return;

    // console.log(`[Freshchat webhook] conv:${conversationId} — ${text.slice(0, 120)}`);

    const session = await db.getSession(conversationId);

    // If already escalated to a human agent, don't bot-reply
    if (session.escalated) {
      return;
    }

    // Shadow mode (DEFAULT): run the full bot pipeline but never send the reply.
    // Responses are logged with role "bot_shadow" for offline analysis.
    // To enable live bot replies on Freshchat, set FRESHCHAT_LIVE_REPLY=true in .env.
    const liveReply = process.env.FRESHCHAT_LIVE_REPLY === "true";

    try {
      const result = await bot.chat(text, session.history);
      const responseText = result.response;

      // Persist session history so multi-turn context is realistic
      session.history.push({ role: "user", content: text });
      session.history.push({ role: "assistant", content: responseText });
      if (session.history.length > 20) session.history = session.history.slice(-20);
      await db.saveSession(conversationId, session);
      await db.logMessage(conversationId, "user", text);

      if (!liveReply) {
        if (result.isError) {
          console.warn(`[Freshchat webhook][SHADOW] Claude API error — skipping log for conv:${conversationId}`);
        } else {
          // Log as "bot_shadow" — never touches Freshchat, never escalates
          await db.logMessage(conversationId, "bot_shadow", responseText, { intent: result.intent, topScore: result.topScore });
          // console.log(`[Freshchat webhook][SHADOW] intent=${result.intent} score=${result.topScore?.toFixed(2)} shouldEscalate=${result.shouldEscalate}`);
          // console.log(`[Freshchat webhook][SHADOW] Response (not sent): ${responseText.slice(0, 120)}`);
        }
        return;
      }

      // ── Live reply mode ──
      // Escalation: assign the existing Freshchat conversation to an agent group
      const escalationEnabled = process.env.ESCALATION_ENABLED !== "false";
      if (escalationEnabled && result.shouldEscalate) {
        try {
          await assignToGroup(conversationId);
          session.escalated = true;
          await db.saveSession(conversationId, session);
          const escalationMsg = "I've connected you with a Crobo support agent. They'll review your query and get back to you shortly.";
          await db.logMessage(conversationId, "assistant", escalationMsg, { intent: result.intent, topScore: result.topScore });
          await sendBotReply(conversationId, escalationMsg);
          // console.log(`[Freshchat webhook] conv:${conversationId} escalated to agent`);
          return;
        } catch (err) {
          console.error("[Freshchat webhook] Escalation failed:", err.message);
        }
      }

      await db.logMessage(conversationId, "assistant", responseText, { intent: result.intent, topScore: result.topScore });
      await sendBotReply(conversationId, responseText);
    } catch (err) {
      console.error("[Freshchat webhook] Error:", err.message);
      if (liveReply) {
        try {
          await sendBotReply(conversationId, "Sorry, something went wrong. Please try again in a moment.");
        } catch {
          // If reply also fails, nothing more we can do
        }
      }
    }
  });
}

module.exports = { registerFreshchatWebhookRoutes };
