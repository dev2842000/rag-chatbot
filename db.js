/**
 * PostgreSQL database layer (Neon)
 *
 * Tables:
 *   sessions   — persists conversation history + escalation state
 *   chat_logs  — every message, for analysis and future training
 *
 * Env: DB=postgresql://...
 */

require("dotenv").config();
const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DB,
  ssl: { rejectUnauthorized: false },
});

// ─────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rag_chunks (
      id         BIGSERIAL    PRIMARY KEY,
      chunk_id   TEXT         UNIQUE NOT NULL,
      source     TEXT         NOT NULL DEFAULT 'freshchat',
      text       TEXT         NOT NULL,
      metadata   JSONB        NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_source ON rag_chunks(source);
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_created ON rag_chunks(created_at DESC);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id                TEXT PRIMARY KEY,
      history                   JSONB        NOT NULL DEFAULT '[]',
      freshchat_conversation_id TEXT,
      freshchat_user_id         TEXT,
      escalated                 BOOLEAN      NOT NULL DEFAULT FALSE,
      user_token                TEXT,
      created_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at                TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_token TEXT;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS recent_transaction_ids JSONB;

    CREATE INDEX IF NOT EXISTS idx_sessions_fc_conv
      ON sessions(freshchat_conversation_id)
      WHERE freshchat_conversation_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS chat_logs (
      id          BIGSERIAL    PRIMARY KEY,
      session_id  TEXT         NOT NULL,
      role        TEXT         NOT NULL,
      content     TEXT         NOT NULL,
      intent      TEXT,
      top_score   FLOAT,
      created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_chat_logs_session
      ON chat_logs(session_id, created_at DESC);
  `);
  console.log("✅ Database ready");
}

// ─────────────────────────────────────────────
// Sessions
// ─────────────────────────────────────────────

async function getSession(sessionId) {
  const { rows } = await pool.query(
    "SELECT * FROM sessions WHERE session_id = $1",
    [sessionId]
  );
  if (rows.length > 0) {
    const r = rows[0];
    return {
      history:                  r.history || [],
      freshchatConversationId:  r.freshchat_conversation_id || null,
      freshchatUserId:          r.freshchat_user_id || null,
      escalated:                r.escalated || false,
      userToken:                r.user_token || null,
      recentTransactionIds:     r.recent_transaction_ids || null,
    };
  }
  return { history: [], freshchatConversationId: null, freshchatUserId: null, escalated: false, userToken: null, recentTransactionIds: null };
}

async function saveSession(sessionId, session) {
  await pool.query(
    `INSERT INTO sessions
       (session_id, history, freshchat_conversation_id, freshchat_user_id, escalated, user_token, recent_transaction_ids, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (session_id) DO UPDATE SET
       history                   = $2,
       freshchat_conversation_id = $3,
       freshchat_user_id         = $4,
       escalated                 = $5,
       user_token                = $6,
       recent_transaction_ids    = $7,
       updated_at                = NOW()`,
    [
      sessionId,
      JSON.stringify(session.history || []),
      session.freshchatConversationId || null,
      session.freshchatUserId         || null,
      session.escalated               || false,
      session.userToken               || null,
      session.recentTransactionIds ? JSON.stringify(session.recentTransactionIds) : null,
    ]
  );
}

async function deleteSession(sessionId) {
  await pool.query("DELETE FROM sessions WHERE session_id = $1", [sessionId]);
}

/**
 * Reverse lookup: given a Freshchat conversation ID, return the session.
 * Used to relay agent replies back to WhatsApp (session_id = phone number).
 */
async function getSessionByFreshchatConvId(conversationId) {
  const { rows } = await pool.query(
    `SELECT session_id, freshchat_conversation_id, freshchat_user_id, escalated
     FROM sessions WHERE freshchat_conversation_id = $1`,
    [conversationId]
  );
  return rows[0] || null;
}

/**
 * Clear escalation state for a session without deleting history.
 * Called when a Freshchat conversation is resolved so the next user
 * message starts a fresh bot session instead of going to a closed conversation.
 */
async function clearEscalation(sessionId) {
  await pool.query(
    `UPDATE sessions SET
       freshchat_conversation_id = NULL,
       freshchat_user_id         = NULL,
       escalated                 = FALSE,
       history                   = '[]',
       updated_at                = NOW()
     WHERE session_id = $1`,
    [sessionId]
  );
}

async function getActiveSessionCount() {
  const { rows } = await pool.query(
    "SELECT COUNT(*) FROM sessions WHERE updated_at > NOW() - INTERVAL '24 hours'"
  );
  return parseInt(rows[0].count, 10);
}

// ─────────────────────────────────────────────
// Chat logging
// ─────────────────────────────────────────────

// ─────────────────────────────────────────────
// RAG Chunks
// ─────────────────────────────────────────────

async function getRagChunkCount() {
  const { rows } = await pool.query('SELECT COUNT(*) FROM rag_chunks');
  return parseInt(rows[0].count, 10);
}

async function getFreshchatChunkCount() {
  const { rows } = await pool.query("SELECT COUNT(*) FROM rag_chunks WHERE source = 'freshchat'");
  return parseInt(rows[0].count, 10);
}

async function loadRagChunks() {
  const { rows } = await pool.query(
    'SELECT chunk_id, source, text, metadata FROM rag_chunks ORDER BY created_at ASC'
  );
  return rows.map(r => ({
    id: r.chunk_id,
    source: r.source,
    text: r.text,
    metadata: r.metadata,
  }));
}

/**
 * Insert a single chunk. Silently ignores duplicates (ON CONFLICT DO NOTHING).
 */
async function saveRagChunk(chunk) {
  await pool.query(
    `INSERT INTO rag_chunks (chunk_id, source, text, metadata)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (chunk_id) DO NOTHING`,
    [
      chunk.id || chunk.chunk_id,
      chunk.source || 'live_chat',
      chunk.text,
      JSON.stringify(chunk.metadata || {}),
    ]
  );
}

/**
 * Bulk-insert chunks in batches of 200 (used for the initial JSONL seed).
 * Returns the number of rows actually inserted.
 */
async function bulkSaveRagChunks(chunks) {
  const BATCH = 200;
  let inserted = 0;
  for (let i = 0; i < chunks.length; i += BATCH) {
    const batch = chunks.slice(i, i + BATCH);
    // Build parameterised query: ($1,$2,$3,$4), ($5,$6,$7,$8), ...
    const values = [];
    const placeholders = batch.map((c, j) => {
      const base = j * 4;
      values.push(
        c.id || c.chunk_id,
        c.source || 'freshchat',
        c.text,
        JSON.stringify(c.metadata || {})
      );
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4})`;
    });
    const res = await pool.query(
      `INSERT INTO rag_chunks (chunk_id, source, text, metadata)
       VALUES ${placeholders.join(',')}
       ON CONFLICT (chunk_id) DO NOTHING`,
      values
    );
    inserted += res.rowCount || 0;
  }
  return inserted;
}

async function logMessage(sessionId, role, content, meta = {}) {
  await pool.query(
    "INSERT INTO chat_logs (session_id, role, content, intent, top_score) VALUES ($1, $2, $3, $4, $5)",
    [sessionId, role, content, meta.intent || null, meta.topScore ?? null]
  );
}

/**
 * Fetch all messages for a session from chat_logs, oldest first.
 * Used to build RAG chunks from real conversations.
 */
async function getSessionLogs(sessionId) {
  const { rows } = await pool.query(
    'SELECT role, content FROM chat_logs WHERE session_id = $1 ORDER BY created_at ASC',
    [sessionId]
  );
  return rows;
}

/**
 * Find sessions in chat_logs that have enough messages but no matching rag_chunk yet.
 * Returns session_ids eligible to be converted into new RAG chunks.
 * minTurns = minimum number of messages (user + assistant combined).
 */
async function getUnchunkedSessions(minTurns = 4) {
  const { rows } = await pool.query(`
    SELECT cl.session_id, COUNT(*) AS turn_count
    FROM chat_logs cl
    WHERE NOT EXISTS (
      SELECT 1 FROM rag_chunks rc
      WHERE rc.chunk_id LIKE 'live_' || cl.session_id || '_%'
    )
    GROUP BY cl.session_id
    HAVING COUNT(*) >= $1
  `, [minTurns]);
  return rows;
}

module.exports = {
  initDb,
  getSession,
  saveSession,
  deleteSession,
  clearEscalation,
  getSessionByFreshchatConvId,
  getActiveSessionCount,
  logMessage,
  getSessionLogs,
  getUnchunkedSessions,
  getRagChunkCount,
  getFreshchatChunkCount,
  loadRagChunks,
  saveRagChunk,
  bulkSaveRagChunks,
};
