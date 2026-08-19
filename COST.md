# Crobo Chatbot — Cost Breakdown

All prices as of **February 2026**. Covers current architecture and future planned upgrades.

---

## Services Used

| Service | Purpose | Pricing Model |
|---|---|---|
| Anthropic Claude API | AI response generation | Per token (input + output) |
| Neon PostgreSQL | Sessions, chat logs, RAG chunks | Per compute-hour + GB storage |
| Twilio WhatsApp | WhatsApp messaging | Per message sent/received + Meta fee |
| Railway / Server host | Node.js server | Flat monthly + resource usage |
| OpenAI Embeddings *(future)* | Vector search index | Per token (input only) |

---

## Current Token Usage Per Message (Claude Sonnet 4)

Every user message triggers one Claude API call with this approximate token usage:

| Component | Tokens |
|---|---|
| System prompt (base) | ~400 |
| 5 RAG chunks × 1,500 chars | ~1,875 |
| Transaction / limits context (when fetched) | ~300 |
| Conversation history (avg 5 messages) | ~250 |
| User message | ~30 |
| **Total input** | **~2,855 tokens** |
| **Bot response (output)** | **~150 tokens** |

**Cost per message (Claude Sonnet 4, no caching):**
```
Input:  2,855 / 1,000,000 × $3.00  = $0.0086
Output:   150 / 1,000,000 × $15.00 = $0.0023
─────────────────────────────────────────────
Total per message                  ≈ $0.011
```

---

## Current Pricing (Per Service)

### Anthropic Claude API

| Model | Input | Output |
|---|---|---|
| `claude-sonnet-4` (current) | $3.00 / MTok | $15.00 / MTok |
| `claude-haiku-4-5` (cheaper option) | $1.00 / MTok | $5.00 / MTok |
| Batch API (50% off, async) | $1.50 / MTok (Sonnet) | $7.50 / MTok (Sonnet) |

**Prompt caching** (not yet implemented, but available):
- Cache write (1-hour TTL): 2× input rate → saves heavily on repeated system prompts
- Cache read: 0.1× input rate → **90% savings** on cached tokens
- A cached system prompt (2,500 tokens) across 10 messages in same conversation saves ~71% of input cost

### Neon PostgreSQL

| Plan | Storage | Compute | Cost |
|---|---|---|---|
| Free | 0.5 GB | 100 CU-hrs/month | $0 |
| Launch | Pay-as-you-go | $0.106 / CU-hour | ~$15/month typical |

Current DB size estimate:
- `sessions`: ~1 KB per active session → negligible
- `chat_logs`: ~200 bytes per message → 100k messages ≈ 20 MB
- `rag_chunks`: ~1 KB per chunk × 11,000 = ~11 MB

**Current total: < 50 MB — comfortably within the free tier.**

### Twilio WhatsApp

| Fee Type | Cost |
|---|---|
| Twilio per message (inbound) | $0.005 |
| Twilio per message (outbound) | $0.005 |
| Meta fee — utility message inside 24h window | $0.00 (free) |
| Meta fee — utility template outside 24h window | $0.0034 |
| Meta fee — authentication template | $0.0034 |
| Meta fee — marketing template (India) | ~$0.0107 |

**For support bot (customer-initiated, inside 24h window):**
Most messages qualify as utility service responses → Meta fee = $0.
Effective cost: **$0.005 per message** (Twilio fee only).

### Railway Hosting

| Plan | Monthly Fee | Included Credits | Suitable For |
|---|---|---|---|
| Hobby | $5/month | $5 usage credit | Dev / low traffic |
| Pro | $20/month | $20 usage credit | Production |

A standard Node.js process (512MB RAM, low CPU) typically costs ~$3-5/month in resources — covered by the included credit on both plans.

---

## Cost at Different Scales

Assumes **5 messages per conversation average**, all WhatsApp, utility service responses (Meta fee = $0).

### Small — 100 conversations/day (500 messages/day)

| Service | Daily | Monthly |
|---|---|---|
| Claude Sonnet 4 | 500 × $0.011 = $5.50 | **$165** |
| Twilio WhatsApp | 500 × $0.005 = $2.50 | **$75** |
| Neon PostgreSQL | — | **$0** (free tier) |
| Hosting (Railway Hobby) | — | **$5** |
| **Total** | **$8.00/day** | **$245/month** |

### Medium — 1,000 conversations/day (5,000 messages/day)

| Service | Daily | Monthly |
|---|---|---|
| Claude Sonnet 4 | 5,000 × $0.011 = $55 | **$1,650** |
| Twilio WhatsApp | 5,000 × $0.005 = $25 | **$750** |
| Neon PostgreSQL | — | **$20** (Launch plan) |
| Hosting (Railway Pro) | — | **$20** |
| **Total** | **$80/day** | **$2,440/month** |

### Large — 10,000 conversations/day (50,000 messages/day)

| Service | Daily | Monthly |
|---|---|---|
| Claude Sonnet 4 (all) | 50,000 × $0.011 = $550 | **$16,500** |
| Twilio WhatsApp | 50,000 × $0.005 = $250 | **$7,500** |
| Neon PostgreSQL | — | **$80** |
| Hosting (2 instances) | — | **$100** |
| **Total** | **$800/day** | **$24,180/month** |

**Optimised at large scale** (70% simple queries → Haiku, 30% complex → Sonnet):

| Model | Messages | Cost/day |
|---|---|---|
| Claude Haiku 4.5 (70%) | 35,000 × $0.004 | $140 |
| Claude Sonnet 4 (30%) | 15,000 × $0.011 | $165 |
| Twilio + Neon + Hosting | — | $258 |
| **Total optimised** | — | **$563/day = $16,890/month** |

→ Savings vs all-Sonnet: **~$7,290/month (30% reduction)**

---

## Cost vs Freshchat Bot

| Cost Item | Freshchat Bot | This Bot |
|---|---|---|
| Bot platform fee | $0 (included in Freshchat plan) | Claude API (scales with usage) |
| Agent seats (human) | $19–$49 / agent / month | Same (agents still use Freshchat) |
| WhatsApp | Included in Freshchat plan | $0.005 / message (Twilio) |
| Customisation cost | Limited (no dev needed, but no control) | Developer time for changes |
| At 500 msgs/day | ~$0 bot cost (flat seat pricing) | ~$245/month |
| At 50,000 msgs/day | Same flat seat cost | ~$16,890/month (optimised) |
| **Key difference** | Fixed cost regardless of volume — but also fixed capability | Scales in cost but scales in intelligence and control |

**When this bot wins on cost:** Once Freshchat's platform + seat + WhatsApp add-on fees exceed the Claude + Twilio variable costs. For high-volume, low-agent-intervention scenarios this bot is significantly cheaper — there's no per-seat charge for automated conversations.

---

## Cost Optimisations (Available Now)

### 1. Prompt Caching
Not yet implemented. The system prompt + RAG context (~2,500 tokens) is the same structure on every call. Enabling `cache_control` in the Anthropic SDK would give **~71% savings on input tokens** across multi-turn conversations.

Estimated savings at 5,000 messages/day: ~**$500/month**.

### 2. Route Simple Queries to Haiku
Not yet implemented. Intents like `login_issue`, `general_inquiry`, or `account_lookup` don't need Sonnet. Routing them to Haiku (3× cheaper input, 3× cheaper output) would reduce Claude costs by 20–30% at medium scale.

### 3. Reduce RAG Context Size
Currently 5 chunks × 1,500 chars each = ~1,875 tokens of context per call. Reducing to 3 chunks or 1,000 chars each would cut input tokens by ~30% with minimal quality loss for common queries.

### 4. Batch API for Non-Urgent Flows
Anthropic's Batch API gives 50% off for async processing. Not suitable for real-time chat but could be used for things like pre-generating summaries or syncing RAG chunks.

---

## Future Architecture Cost: Vector Embeddings + pgvector

When TF-IDF retrieval is replaced with semantic vector search:

### One-Time Migration Cost

| Task | Tokens | Cost |
|---|---|---|
| Embed 11,000 existing chunks (500 tokens avg) | 5.5M tokens | **$0.11** |
| Embed new chunks going forward (~10/day) | 5,000 tokens/day | ~**$0.003/month** |

Using `text-embedding-3-small` at $0.02/MTok. Effectively negligible.

### Ongoing Infrastructure Change

| Item | Current (TF-IDF) | Future (pgvector) |
|---|---|---|
| Memory per 11k chunks | ~100 MB RAM (in-process) | ~0 MB RAM (in DB) |
| Search latency | < 10ms (in-memory) | 10–50ms (DB query) |
| Neon compute (search) | $0 | minimal — ~$1–3/month extra |
| Accuracy | Keyword matching | Semantic meaning |
| Cost to migrate | — | ~$0.11 one-time |

pgvector queries run as SQL inside Neon — no new service, no new monthly cost. The memory freed from the in-memory TF-IDF index (~100 MB) actually reduces hosting requirements.

**Net cost impact of pgvector migration: ~+$2/month. Net quality impact: significantly better.**

---

## Current Development Cost (Today)

Running locally with Neon free tier:

| Item | Cost |
|---|---|
| Neon PostgreSQL | $0 (free tier) |
| Claude API (test calls) | < $5/month |
| Twilio (test messages) | < $2/month |
| Hosting | $0 (local) |
| **Total** | **< $7/month** |

---

## Summary

| Scale | Monthly Cost | Notes |
|---|---|---|
| Development (now) | < $7 | Local + free tier |
| 100 conv/day | ~$245 | Free Neon, Railway Hobby |
| 1,000 conv/day | ~$2,440 | Neon Launch, Railway Pro |
| 10,000 conv/day | ~$16,890 (optimised) | Mixed Haiku/Sonnet routing |
| pgvector migration | +$0.11 one-time | +~$2/month ongoing |
| Prompt caching (savings) | −$500/month at medium scale | Not yet implemented |
