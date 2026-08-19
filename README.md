<div align="center">

<img src="./assets/banner.svg" alt="RAG Chatbot banner" width="100%">

# 🤖 RAG Chatbot

**Retrieval-augmented support chatbot** — Web UI + WhatsApp, live backend data injection, human-agent escalation, and a self-growing knowledge base.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Claude](https://img.shields.io/badge/LLM-Claude%20Sonnet%204-D97757?logo=anthropic&logoColor=white)](https://www.anthropic.com)
[![PostgreSQL](https://img.shields.io/badge/DB-PostgreSQL%20(Neon)-4169E1?logo=postgresql&logoColor=white)](https://neon.tech)
[![Twilio](https://img.shields.io/badge/Channel-WhatsApp%20(Twilio)-25D366?logo=whatsapp&logoColor=white)](https://www.twilio.com)
[![License](https://img.shields.io/badge/license-MIT-blue)](#license)

Built for a real fintech (money remittance) support desk — replaced/augmented human agents on ~7,000+ real conversations before this copy was scrubbed of customer data for portfolio use.

</div>

---

## Table of Contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Key features](#key-features)
- [Quickstart](#quickstart)
- [Project structure](#project-structure)
- [Database schema](#database-schema)
- [API reference](#api-reference)
- [How the retrieval works](#how-the-retrieval-works)
- [Escalation flow](#escalation-flow)
- [Roadmap](#roadmap)

---

## Why this exists

Most support bots either hallucinate answers or bounce every hard question straight to a human. This one is built around a simple idea: **answer from real precedent, back it with live data, and know when to give up.**

- It retrieves from thousands of *real* resolved conversations instead of a hand-written FAQ.
- It pulls the user's actual account state (transactions, limits) from the backend before answering — no generic "please check your app" replies.
- When confidence is low, it hands off to a human agent on Freshchat, and relays the agent's reply back over WhatsApp automatically.
- Every conversation that gets resolved becomes new training data. No manual retraining loop.

> **Note on this copy:** the original deployment ships with ~7,200 real support transcripts as seed data. Those are excluded here (`data/` is gitignored) since they contain real customer information. The retrieval/index code is unchanged — bring your own transcripts (see [Quickstart](#quickstart)).

---

## How it works

<img src="./assets/flow.svg" alt="Message flow: message, retrieve, live data, generate, escalate, learn" width="100%">

<table>
<tr><td>1</td><td>Customer messages on WhatsApp or the Web UI</td></tr>
<tr><td>2</td><td>Bot searches past resolved conversations (TF-IDF) for relevant context</td></tr>
<tr><td>3</td><td>Live account data (transaction status, transfer limits) is fetched from the backend API for that specific user</td></tr>
<tr><td>4</td><td><b>Claude</b> generates a response grounded in both the retrieved context and the live data</td></tr>
<tr><td>5</td><td>Low confidence / explicit request / no match → escalates to a human agent; replies relay back to WhatsApp automatically</td></tr>
<tr><td>6</td><td>Every resolved conversation is saved as new training data — the index grows on its own</td></tr>
</table>

<details>
<summary><b>▶ Architecture diagram</b> (click to expand)</summary>

```mermaid
flowchart TD
    U["Customer"] -->|WhatsApp / Web UI| E[Express server]
    E --> R{"In-memory TF-IDF index"}
    R -->|top-5 relevant chunks| C["Claude Sonnet 4"]
    E -->|user auth + txn/limits| API["Backend API"]
    API --> C
    C -->|confident| E
    C -->|low confidence| F["Freshchat: create conversation"]
    F -->|agent reply| W["Twilio WhatsApp"]
    W --> U
    E -->|resolved conversation| DB[("PostgreSQL — rag_chunks")]
    DB -->|feeds back into| R
```

</details>

---

## Key features

<details open>
<summary><b>RAG from real conversations</b></summary>
<br>
Thousands of past support transcripts seed the knowledge base on first run. The index is held in memory for fast (&lt;10ms) retrieval — no vector DB required at this scale.
</details>

<details>
<summary><b>Live backend data injection</b></summary>
<br>
Fetches the user's actual transaction history and transfer limits per message. Responses include real amounts, dates, and statuses instead of generic boilerplate — and won't suggest an account upgrade the user doesn't need.
</details>

<details>
<summary><b>Self-learning knowledge base</b></summary>
<br>
Every resolved conversation is automatically saved as a new chunk. A background sync also runs periodically to catch sessions that weren't explicitly closed. No manual retraining.
</details>

<details>
<summary><b>Smart escalation</b></summary>
<br>

Escalates to a human agent when:
- Retrieval confidence is below threshold
- No matching precedent is found
- The user explicitly asks for a human
- The bot's own draft response implies it can't help

Escalation is suppressed whenever live account data was successfully injected — the bot already has what it needs to answer.
</details>

<details>
<summary><b>Seamless WhatsApp ↔ agent relay</b></summary>
<br>
After escalation the customer stays on WhatsApp. Agent replies in Freshchat are forwarded automatically via Twilio; when the agent resolves the conversation, the user gets a closure message and the session resets.
</details>

---

## Quickstart

```bash
git clone https://github.com/dev2842000/rag-chatbot.git
cd rag-chatbot
npm install
cp .env.example .env   # fill in the required keys below
npm run dev             # http://localhost:8000
```

<details>
<summary><b>▶ Environment variables</b></summary>

**Required**

| Variable | Description |
|---|---|
| `ANTHROPIC_API_KEY` | Claude API key ([console.anthropic.com](https://console.anthropic.com)) |
| `DATABASE_URL` | PostgreSQL connection string (e.g. [Neon](https://neon.tech)) |
| `FRESHCHAT_BASE_URL` | e.g. `your-org.freshchat.com/v2` |
| `FRESHCHAT_API_TOKEN` | Freshchat → Settings → API Tokens |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | Twilio credentials |
| `TWILIO_WHATSAPP_FROM` | e.g. `whatsapp:+14155238886` |

**Optional**

| Variable | Default | Description |
|---|---|---|
| `ENV` | — | `dev` uses `DEV_USER_*` as a fallback local auth user |
| `ESCALATION_ENABLED` | `true` | Disable agent escalation entirely |
| `ESCALATION_SCORE_THRESHOLD` | `1.5` | Retrieval score below which the bot escalates |
| `TWILIO_VALIDATE_SIGNATURE` | `true` | Set `false` for local dev / ngrok |
| `FRESHCHAT_WEBHOOK_PUBLIC_KEY` | — | RSA key for webhook signature verification |

</details>

<details>
<summary><b>▶ Seeding your own data</b></summary>
<br>

Drop a JSONL file of past conversations at `data/freshchat_rag_chunks.jsonl` (one object per line, shape below) and restart — the server seeds the index automatically on boot.

```json
{"id": "uuid", "metadata": {"date": "2026-01-01", "channel": "Whatsapp"}, "text": "Agent: ...\nCustomer: ...\nAgent: ..."}
```

`chat-migration.js` includes a working example of transforming raw Freshchat export transcripts into this shape.
</details>

---

## Project structure

```
server.js                — Express server, routes, startup + seeding
chatbot.js                — Claude integration, RAG pipeline, escalation logic
retriever.js               — TF-IDF index: build, search, add live chunks
intentRouter.js             — Keyword-based intent detection
croboApi.js                  — Backend integration: auth, transactions, limits
db.js                         — PostgreSQL: sessions, chat_logs, rag_chunks
freshchatEscalation.js         — Freshchat API: conversations, messages, resolution
freshchat-webhook.js             — Relays agent replies back to WhatsApp
whatsapp.js                       — Twilio WhatsApp webhook handler
cli.js                              — Interactive CLI for local testing
pipeline.js                          — Data pipeline utilities
chat-migration.js                     — Transcript → RAG chunk migration
public/index.html                       — Web chat UI
```

---

## Database schema

| Table | Purpose |
|---|---|
| `sessions` | Per-user conversation state, history, escalation status |
| `chat_logs` | Every message (user + bot), source of truth for analytics |
| `rag_chunks` | Retrieval index data (seed + live conversations) |

---

## API reference

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/chat` | Web UI chat |
| `POST` | `/api/whatsapp` | Twilio WhatsApp webhook |
| `POST` | `/api/freshchat-webhook` | Freshchat event webhook |
| `GET` | `/api/session` | Session state (history + agent mode) |
| `GET` | `/api/agent/messages` | Poll for agent replies (web UI) |
| `POST` | `/api/reset` | Clear a session |
| `GET` | `/api/health` | Server health + index stats |
| `GET` | `/api/debug?q=query` | Debug retrieval scores for a query |

---

## How the retrieval works

<details>
<summary><b>▶ TF-IDF, explained with an example</b></summary>
<br>

Every message is scored against all indexed chunks using **TF-IDF** (Term Frequency × Inverse Document Frequency): common words are down-weighted, rare/specific words carry the signal.

```
score = (frequency of word in this doc) × (rarity of word across all docs)
```

**Example** — user asks *"my IMPS transfer failed"*:

| Word | Appears in | Weight |
|---|---|---|
| "my" | ~every doc | near zero |
| "transfer" | ~70% of docs | medium |
| "IMPS" | ~2% of docs | very high |
| "failed" | ~40% of docs | medium |

Top-5 scoring chunks are passed to Claude as context.

**Works well because:** support conversations are repetitive — same problems, same words — and it's fast enough to run entirely in memory.

**Falls short on:** pure keyword matching misses paraphrase — *"my money didn't arrive"* won't match *"transfer pending"* despite meaning the same thing. See [Roadmap](#roadmap).
</details>

---

## Escalation flow

<details>
<summary><b>▶ Full flow diagrams</b></summary>

```mermaid
sequenceDiagram
    participant U as User
    participant B as Bot
    participant F as Freshchat
    participant A as Agent

    U->>B: message
    alt no open escalation
        B->>B: run retrieval + Claude
        alt low confidence
            B->>F: create conversation + transcript
            F-->>U: "Connected you with a support agent"
        else confident
            B-->>U: bot answer
        end
    else escalation already open
        B->>F: relay message to agent
        Note over U,A: bot stays silent until agent/resolution
    end
    A->>F: reply
    F->>B: webhook (message_create)
    B-->>U: relay via WhatsApp
    A->>F: resolve conversation
    F->>B: webhook (conversation_resolution)
    B-->>U: closure message
    B->>B: clear session, save as new rag_chunk
```

</details>

---

## Roadmap

The TF-IDF index runs in memory and scans all records per query — fine up to ~30k entries, but keyword matching alone has a ceiling.

**Planned: vector embeddings (pgvector)** — replace keyword matching with semantic search. Each chunk gets an embedding at index time; retrieval becomes a nearest-neighbour lookup. Scales to millions of rows and understands meaning, not just words (*"money didn't arrive"* would correctly match *"transfer pending"*).

---

## License

MIT — use freely, no warranty.
