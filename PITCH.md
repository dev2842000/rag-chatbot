# Crobo AI Support Chatbot

---

## What Is It?

A custom-built AI chatbot for Crobo customer support — running on **Web** and **WhatsApp**.
It replaces our old Freshchat rule-based bot with a system that understands natural language,
pulls live account data, and hands off to human agents seamlessly.

---

## Why We Built This (Root Cause)

The Freshchat bot has a hard ceiling. It can only handle cases we manually configure —
essentially a glorified FAQ. The only difference between a plain FAQ page and the Freshchat bot
is that the Freshchat bot can hit an API and show a response, then add conditional branches
based on that response.

The moment a customer goes off-script — asks something slightly different, combines two questions,
or phrases it in a way we didn't anticipate — the Freshchat bot fails. Every new case type
requires a developer to manually add a new flow. It does not learn, it does not understand,
it only pattern-matches against what we pre-programmed.

That is the root cause. We needed a bot that understands intent, not just keywords.

---

## How It Works

1. Customer messages on WhatsApp or Web
2. Bot searches **11,000+ real past support conversations** for relevant context
3. Fetches **live data** — transaction status, transfer limits — directly from Crobo's API
4. **Claude AI** generates an accurate, human-like response grounded in that context
5. If it can't handle it → escalates to a Freshchat agent, replies relay back to WhatsApp automatically

---

## Key Features

- **Natural language understanding** — handles anything a customer types, not just pre-set flows
- **RAG (Retrieval-Augmented Generation)** — answers grounded in 11,000+ real Crobo support conversations
- **Live account data** — fetches real-time transaction status and transfer limits per user
- **Self-learning** — every resolved chat automatically becomes new training data
- **Smart escalation** — knows when to hand off to a human, preserves full context

---

## Does It Answer Things Outside Crobo's Knowledge?

No — and this is by design.

The bot only answers using:
1. Past Crobo support conversations (11,000+ real cases)
2. Live data fetched from Crobo's own API (transactions, limits)
3. The system prompt which strictly scopes it to Crobo support topics

If a user asks something completely unrelated to Crobo — the bot has no relevant context to
draw from, scores low confidence, and either gives a polite out-of-scope response or escalates
to a human agent. It cannot and does not fabricate Crobo-specific information.

---

## Data Privacy & Security

**Question raised: We are sharing user personal info (contact, email, bank-related data) with an AI — how do we ensure it doesn't backfire?**

### Why a third-party pre-built system is actually riskier

The suggestion was to use a pre-built system like other big tech companies have built.
The concern is valid — but using someone else's system increases the risk, not reduces it:

| | Third-party Pre-built System | Our Custom Build |
|---|---|---|
| Data leaves to | External vendor's servers | Anthropic API only (Claude) |
| What we send | Full user profiles, conversation history | Only the relevant message + context |
| Vendor visibility | Full access to your data by default | Zero — Anthropic does not train on API data |
| Compliance control | Depends on vendor's policies | We control exactly what is sent |
| Customisation | Limited — their rules, their data handling | Full control |

### What we actually send to Claude

We send only:
- The user's message
- Relevant past conversation snippets (no PII)
- Transaction data fetched fresh for that session

We do **not** send: full account profiles, bank account numbers, KYC documents, or any data not needed to answer the specific question.

### Anthropic's data policy

Claude (Anthropic API) does not use API inputs to train its models.
Data sent via API is not retained beyond the request.
This is covered under Anthropic's enterprise data privacy policy.

### Comparison with the status quo

Today, agents in Freshchat see the full user profile, conversation history, and linked bank details.
The bot sees far less than a human agent does — and handles it more consistently.

---

## How We Test It Safely — Shadow Mode

**Question raised: How do we test it without affecting real users?**

We have built **shadow mode** — already live and running.

The bot is currently connected to Freshchat and reading every incoming customer message in real time.
For each message it:
1. Retrieves relevant past conversations
2. Fetches live account data
3. Generates a full response using Claude AI
4. **Saves the response to our database — but does not send it to the customer**

Human agents handle the conversation as normal. The customer sees nothing from the bot.

We can then review the saved responses and compare:
- What did the bot say vs what the agent said?
- Would the bot have escalated correctly?
- Where does it struggle?

This gives us real data on bot behaviour with zero risk to customers.
When we are satisfied with quality, we flip one config flag (`FRESHCHAT_LIVE_REPLY=true`) to go live.

---

## Freshchat Bot vs This Bot

| | Freshchat Bot | This Bot |
|---|---|---|
| Responses | Pre-written scripts only | AI-generated from 11,000+ real cases |
| Handles off-script questions | No — fails or loops | Yes — understands intent |
| Learns over time | Manual developer updates | Automatic from every resolved chat |
| WhatsApp handoff | Drops context | Seamless relay, full context preserved |
| Customisation | Limited by Freshchat platform | Full control over logic and data |
| Cost at scale | Per-agent seat pricing | Flat infrastructure cost |
| Testing before go-live | No safe way to test | Shadow mode — live testing, zero user impact |
| Data shared externally | Full profile to Freshchat servers | Only message + context to Claude API |

### Our Disadvantages
- Requires a developer for behaviour changes (no drag-and-drop builder)
- No built-in visual analytics dashboard (data is in DB — can be queried or a dashboard can be built)
- Dependent on Anthropic API uptime (mitigated by fallback escalation to human agents)

---

## Known Limitation & Roadmap

**Current search scans all records on every message.**
It runs in-memory (TF-IDF) so at 11k entries it's under 10ms — not a problem today.
The real bottleneck is the Claude AI call (1–2 seconds), not the search.

| Scale | Status |
|---|---|
| Up to ~30k entries | Current approach is fine |
| 30k–100k entries | Performance starts to degrade |
| 100k+ entries | Needs architectural upgrade |

**Planned fix: Vector Embeddings + pgvector**
Store a mathematical "meaning vector" for each conversation in PostgreSQL.
Search becomes a nearest-neighbour lookup — scales to millions of rows, faster, and semantically smarter
(e.g. "my transfer is stuck" matches "pending transaction" even with no shared words).
Neon (our DB) already supports pgvector — migration is straightforward when needed.

---

## Bottom Line

The Freshchat bot hit a ceiling the moment a customer went off-script.
This bot has no ceiling — it understands anything, answers with real data, and gets smarter every day.

We are not replacing human agents. We are handling the volume that doesn't need them —
so agents can focus on cases that actually require a human.

Shadow mode is live today. We have a safe, zero-risk path to validate before going live.

**Faster resolution. Lower agent load. Better customer experience. Full data control.**

---
