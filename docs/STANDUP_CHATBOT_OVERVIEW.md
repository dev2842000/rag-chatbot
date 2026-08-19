# Crobo Support Chatbot — Standup Overview

**Quick reference for team standups.** Explains what we use, how it works, and how the bot “learns” new information.

---

## 1. What Model Are We Using?

| Component        | Technology                                              |
|-----------------|---------------------------------------------------------|
| **LLM**         | **Claude Sonnet 4** (`claude-sonnet-4-20250514`)        |
| **Provider**    | Anthropic (via `@anthropic-ai/sdk`)                    |
| **Retrieval**   | TF-IDF (natural library) — no embeddings               |
| **Intent**      | Rule-based keyword matching (intentRouter.js)           |

---

## 2. How It Works (RAG Architecture)

```
User Query  →  TF-IDF Search  →  Top 5 Past Conversations  →  Claude (with context)  →  Response
```

1. **User sends a message** (e.g. “My KYC failed”)
2. **TF-IDF retriever** searches past support conversations for similar queries
3. **Top 5 matching conversations** are passed as context to Claude
4. **Claude** generates a reply using that context (tone, format, approach)
5. **Response** is returned to the user

No fine-tuning or custom model training. The LLM is used as-is; learning happens via **retrieval** (RAG).

---

## 3. Data Flow

```
Freshchat (CSV export)
    ↓
chat-migration.js  →  Downloads & extracts CSVs to data/raw/
    ↓
pipeline.js        →  Filters, anonymizes, builds conversations → JSONL
    ↓
data/freshchat_rag_chunks.jsonl   ← Knowledge base (3,000+ conversations)
    ↓
RAGRetriever       →  TF-IDF index on startup
    ↓
Chatbot            →  Retrieves + sends to Claude
```

---

## 4. How the Bot “Learns” New Things

There is no model training or fine-tuning. “Learning” means **adding more knowledge to the RAG index**.

| Step | Action |
|------|--------|
| 1 | Run `node chat-migration.js freshchat transcript` to download new Freshchat exports |
| 2 | Run `npm run pipeline` to process CSVs and update `freshchat_rag_chunks.jsonl` |
| 3 | Restart the chatbot server so TF-IDF index reloads |

New conversations are merged into the JSONL file. On restart, the retriever indexes them and they become available for search. No retraining, no embeddings, no model updates.

---

## 5. Intent Detection (Account Lookup)

| Intent              | Triggers (keywords)                                              |
|---------------------|------------------------------------------------------------------|
| `kyc_issue`         | kyc, verification, verify, identity                              |
| `transaction_issue` | pending, failed, transaction, transfer, stuck                   |
| `refund_request`     | refund, money back, cancel                                       |
| `login_issue`        | login, password, otp, cannot access                             |
| `bank_setup`         | bank, beneficiary, account number, ifsc, add                    |
| `general_inquiry`   | fallback                                                         |

**Account lookup flag** – Set when user says things like “my transaction”, “my KYC”, etc. Used to decide when to ask for email or connect to a human.

---

## 6. Fallback Mode

Without `ANTHROPIC_API_KEY`, the bot still works:

- Uses TF-IDF to find similar conversations
- Returns the most relevant past agent replies (no LLM)
- Useful for testing retrieval

---

## 7. Key Files

| File            | Role                                      |
|-----------------|-------------------------------------------|
| `chatbot.js`    | RAG + Claude integration                  |
| `retriever.js`  | TF-IDF indexing and search               |
| `intentRouter.js` | Intent detection and account lookup    |
| `pipeline.js`   | CSV → JSONL conversion and merge          |
| `chat-migration.js` | Freshchat export download and extract |

---

## 8. TL;DR for Standup

> **We use Claude Sonnet 4 as a RAG-based support bot.** Past conversations are indexed with TF-IDF. For each user query, we retrieve the top 5 similar cases and pass them to Claude as context. The bot “learns” by adding new conversations to the JSONL file and restarting — no model training. Intent and account lookup are handled with simple rule-based logic.
