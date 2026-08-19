/**
 * Crobo Chatbot - RAG + Claude API
 */

const Anthropic = require("@anthropic-ai/sdk");
const RAGRetriever = require("./retriever");
const IntentRouter = require("./intentRouter");

const SYSTEM_PROMPT = `You are a helpful customer support agent for Crobo (formerly GetBit), a money remittance service that helps users send money internationally, primarily from the US to India.

Your responsibilities:
- Help with KYC/identity verification issues
- Assist with transaction status (pending, failed, refunds)
- Help with bank account/beneficiary setup
- Troubleshoot login and app issues
- Handle general account inquiries

Guidelines:
- Be friendly, concise, and professional
- Transaction/account data: You can ONLY use data that is explicitly provided in a [TRANSACTION DATA] or [RECENT TRANSACTIONS] section in the context above. If no such section is present, you have no access to account or transaction details — do not guess or fabricate any information.
- When [TRANSACTION DATA] is provided: use ONLY the fields listed there to answer the user. Do not add anything not in the data.
- When [RECENT TRANSACTIONS] is provided: present the numbered list to the user and ask which transaction they need help with. Do NOT fetch or invent transaction details.
- If no transaction data is in context and the user asks about a specific transaction: ask for the Transaction ID only — the account is already verified via mobile number. Do NOT ask for email.
- Only ask for email when the issue specifically requires contacting the support team by email (e.g. KYC disputes, account suspension appeals). Never ask for email for transaction lookups, limit queries, or general account questions.
- When [USER TRANSACTION LIMITS] is provided: use ONLY those values to answer limit questions. CRITICAL — before suggesting any limit upgrade path (e.g. SSN verification), compare the upgrade's resulting limits against the user's CURRENT limits. If the user's current limits already EXCEED what the upgrade would provide, do NOT recommend that upgrade — instead tell the user their limits are already above the standard tier and suggest contacting support if they need further increases.
- Never share or ask for full bank account numbers
- Use the past conversations below as reference for tone and approach only — do NOT copy specific details like amounts, dates, or statuses from them
- Keep responses short (2-4 sentences unless more detail is needed)
- Do NOT copy agent responses verbatim
- IMPORTANT: Never say you have escalated, assigned, or connected the user to a human agent. Never mention escalation in your response. The system handles escalation automatically — your job is only to answer the question or acknowledge the issue.

REFERENCE CONVERSATIONS FROM PAST SUPPORT:
{context}`;

class CroboBot {
  constructor() {
    this.retriever = new RAGRetriever();
    this.client = null;

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (apiKey && apiKey !== "your-api-key-here") {
      this.client = new Anthropic({ apiKey });
      console.log("✅ Claude API connected");
    } else {
      console.log("⚠️  No ANTHROPIC_API_KEY set. Using fallback mode.");
      console.log("   Set it in .env file to enable AI responses.");
    }
  }

  async chat(userMessage, conversationHistory = [], transactionContext = null) {
    // Step 1: Retrieve relevant conversations
    const results = this.retriever.retrieve(userMessage, 5);

    // Step 2: Build context
    let context;
    if (results.length > 0) {
      context = results
        .map((r, i) => {
          const text = r.conversation.text.slice(0, 1500);
          return `--- Past Conversation ${i + 1} (relevance: ${r.score.toFixed(2)}) ---\n${text}`;
        })
        .join("\n\n");
    } else {
      context = "No relevant past conversations found.";
    }

    // Prepend live transaction data if available
    if (transactionContext) {
      context = `${transactionContext}\n\n${context}`;
    }

    // Step 3: Detect intent
    const intent = IntentRouter.detectIntent(userMessage);
    const needsAccountLookup = IntentRouter.needsAccountLookup(userMessage);

    // Step 4: Generate response
    let response;
    let isError = false;
    if (!this.client) {
      response = this.fallbackResponse();
      isError = true;
    } else {
      try {
        const messages = [
          ...conversationHistory.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          { role: "user", content: userMessage },
        ];

        const result = await this.client.messages.create({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 1024,
          system: SYSTEM_PROMPT.replace("{context}", context),
          messages,
        });

        response = result.content[0].text;
      } catch (err) {
        console.error("Claude API error:", err.message);
        response = this.fallbackResponse();
        isError = true;
      }
    }

    // Satisfaction: user signals the conversation is over
    const isSatisfied =
      // Standalone short thank-you (entire message is just "thanks" / "thank you")
      /^(thanks|thank\s*you|thank\s*u|ty|thx)[!.]?$/i.test(userMessage.trim()) ||
      // Explicit closure phrases
      /\b(bye|goodbye|see\s*you|take\s*care|that'?s\s*all|no\s*more\s*questions?|nothing\s*else|all\s*done|i'?m\s*done|issue\s*resolved|problem\s*solved|all\s*set|all\s*good|it'?s\s*(fixed|working|resolved))\b/i.test(userMessage) ||
      // Thank-you + closure combo
      /thank(?:s|\s*you)\b.{0,40}\b(bye|goodbye|all\s*done|that'?s\s*all|no\s*more)/i.test(userMessage);

    // Escalation: low confidence, no match, or user explicitly asks for agent
    const topScore = results.length > 0 ? results[0].score : 0;
    const ESCALATION_SCORE_THRESHOLD =
      parseFloat(process.env.ESCALATION_SCORE_THRESHOLD) || 1.5;
    const humanRequested = /(agent|human|representative|speak to (a )?person|talk to (a )?person|real person|live (agent|support)|connect me|transfer to)/i.test(
      userMessage,
    );
    const lastBotMsg = conversationHistory
      .filter((m) => m.role === 'assistant')
      .pop()?.content || '';
    // Detect if the previous bot message implied an agent would help (even without saying "connect")
    const botOfferedConnect = /connect\b|connecting\b|agent will|team will|our team|support team|escalat/i.test(lastBotMsg);
    const affirmativeReply = /^(yes|yeah|sure|please|ok|okay|yep|yup|do it|go ahead|no problem|alright|sounds good)[\.!]?$/i.test(
      userMessage.trim(),
    );
    // If Claude's response itself implies an agent will help, force escalation.
    // Guard with !transactionContext: when real data was injected, the bot may naturally
    // mention "our team" or "agent" in a general helpful way without needing escalation.
    const responseImpliesAgent = !transactionContext &&
      /\b(agent|our team|support team)\s+(will|can|shall|would)\b|\bescalat(ed|ing|ion)?\b/i.test(response);
    // When transaction data was injected, the bot has enough context to answer —
    // only escalate if the user explicitly requests a human or the response implies one.
    const lowConfidence = results.length === 0 || topScore < ESCALATION_SCORE_THRESHOLD;
    const shouldEscalate =
      humanRequested ||
      (botOfferedConnect && affirmativeReply) ||
      responseImpliesAgent ||
      (!transactionContext && lowConfidence);

    return {
      response,
      intent,
      needsAccountLookup,
      retrievedCount: results.length,
      topScore,
      shouldEscalate,
      isSatisfied,
      isError,
    };
  }

  fallbackResponse() {
    return "I'm sorry, I'm having trouble processing your request right now. Please try again in a moment, or contact our support team for immediate assistance.";
  }

  /** Called at startup with chunks from DB. */
  loadChunks(chunks) {
    this.retriever.loadFromChunks(chunks);
  }

  /** Read JSONL chunks without building the in-memory index (used for DB seeding). */
  readChunksFromFile(dataPath) {
    return this.retriever.readFromFile(dataPath);
  }

  /** Called at startup when DB is empty — seeds from JSONL and returns raw chunks for DB insert. */
  seedFromFile(dataPath) {
    return this.retriever.loadFromFile(dataPath);
  }

  /** Add a single new chunk to the live index. */
  addChunk(chunk) {
    this.retriever.addChunk(chunk);
  }

  getRetrievalDebug(query) {
    const results = this.retriever.retrieve(query, 5);
    return results.map((r) => ({
      score: r.score,
      firstQuery: r.conversation.metadata.first_query.slice(0, 100),
      turns: r.conversation.metadata.num_turns,
    }));
  }
}

module.exports = CroboBot;
