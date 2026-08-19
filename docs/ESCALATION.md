# Agent Escalation Setup

When the bot encounters queries it cannot confidently handle ("unidentical" cases), it escalates them to a human agent on Freshchat. This keeps the support process running with no dead ends.

## Connect Human Agent (Two Options)

### Option A: In-UI agent chat (default)

After escalation, the user **continues the conversation in the same chat UI**. Messages are sent to Freshchat via API; agent replies are polled and displayed in the chat. No widget required.

**Flow:** User chats with bot → escalates → Bot creates Freshchat conversation with transcript → User keeps typing in the same input → Messages go to Freshchat → Agent replies appear in the chat (polled every 4 seconds).

### Option B: Freshchat Web Widget (fallback)

1. Get your **Web Chat Token** from Freshchat: **Settings → SDK Integrations → Web**
2. Add to `.env`: `FRESHCHAT_WIDGET_TOKEN=your-token-here`
3. Restart the server

User can open the widget manually for a different experience. The in-UI flow does not auto-open the widget.

### Option C: API-only (no in-UI polling)

If the frontend cannot poll (e.g. static page), escalation still creates the conversation in Freshchat. The agent sees it in their inbox. The user sees a confirmation; to continue, they would need the widget or another channel.

## When Escalation Triggers

| Condition | Description |
|-----------|-------------|
| **Low confidence** | Top retrieval score < 1.5 (configurable via `ESCALATION_SCORE_THRESHOLD`) |
| **No match** | Zero relevant past conversations found |
| **Human requested** | User says "agent", "human", "speak to person", "talk to agent", "connect me", etc. |

## Flow

1. User sends message → Bot processes with RAG
2. If escalation conditions met → `freshchatEscalation.js` creates:
   - Freshchat user (by session_id / reference_id)
   - Conversation with chat transcript
   - Assignment to agent group (or "new" for Assignment Rules)
3. User sees: *"I've connected you with a support agent who will assist you shortly."*
4. Agent picks up the conversation in Freshchat inbox

## Configuration

Add to `.env`:

```bash
# Required for escalation
FRESHCHAT_BASE_URL=getbit-xxx.freshchat.com/v2
FRESHCHAT_API_TOKEN=your-api-token

# Optional
ESCALATION_ENABLED=true                    # Set to false to disable
ESCALATION_SCORE_THRESHOLD=1.5             # Lower = less escalations
FRESHCHAT_CHANNEL_ID=                      # Auto-detected (first channel) if empty
FRESHCHAT_GROUP_ID=                        # Auto-detected (first group) or Assignment Rules if empty
```

### Getting Channel & Group IDs

1. **Channels** (topics): `GET https://{domain}.freshchat.com/v2/channels` with Bearer token
2. **Groups**: `GET https://{domain}.freshchat.com/v2/groups` with Bearer token

**Important:** Use a channel with source `WEB`, `CHAT`, or `FRESHCHAT` — not `EMAIL`. EMAIL channels return "Messages not supported".

If `FRESHCHAT_CHANNEL_ID` is empty, the service auto-selects the first WEB/CHAT/FRESHCHAT channel.

## API

### POST /api/chat

Optional body fields for better user context when escalating:

```json
{
  "message": "My KYC failed",
  "session_id": "user123",
  "user_email": "customer@example.com",
  "user_name": "John Doe",
  "user_phone": "+1234567890"
}
```

Response includes escalation status:

```json
{
  "response": "I've connected you with a support agent...",
  "escalated": true,
  "escalation_error": null
}
```

## Freshchat API Permissions

The API token must have: `conversation:create`, `conversation:update`, `user:create`, `user:read`, `message:create`.
