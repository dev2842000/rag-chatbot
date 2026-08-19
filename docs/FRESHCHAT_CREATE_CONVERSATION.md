# Freshchat Create Conversation API – Schema (discovered via diagnostic)

## Official docs

The Freshchat API docs at [developers.freshchat.com](https://developers.freshchat.com/api/#create-a-conversation) do **not** publish the exact request body schema. The correct format was found by running `scripts/freshchat-diagnose.js`.

## Working request schema

```json
{
  "users": [{ "id": "<user_uuid>" }],
  "channel_id": "<channel_uuid>",
  "messages": [{
    "actor_type": "user",
    "actor_id": "<user_uuid>",
    "message_parts": [{ "text": { "content": "<transcript>" } }]
  }]
}
```

## Findings

| What | Result |
|------|--------|
| `user_id` | ❌ Returns "users cannot be empty" |
| `users: [{ id }]` | ✅ Required |
| `channel_id` | ✅ Required; must be WEB/CHAT/FRESHCHAT |
| EMAIL channel | ❌ "Messages not supported in email channel" |
| FRESHCHAT channel without messages | ❌ "No messages provided for creating conversation" |
| `messages` array | ✅ Required for FRESHCHAT channel |

## Channel selection

- Use a channel with `source: "WEB"`, `"CHAT"`, or `"FRESHCHAT"`.
- EMAIL and WHATSAPP channels may not support API-created conversations.
- Get channel IDs: `GET /v2/channels` – use `id` from the channel object.

## Diagnostic script

```bash
node scripts/freshchat-diagnose.js
```

With channel override:
```bash
FRESHCHAT_CHANNEL_ID=7ec0ef28-eb0e-4fe8-8254-84a194246a65 node scripts/freshchat-diagnose.js
```
