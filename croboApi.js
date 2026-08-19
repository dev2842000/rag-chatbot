/**
 * Crobo Backend API client
 * Used by the chatbot to fetch real account/transaction data.
 *
 * Non-auth API calls use: x-auth-token, x-auth-refresh-token, traceparent, Authorization: Bearer.
 * Token refresh: if access token is expired, refresh via refresh token before the request.
 *
 * Env:
 *   CROBO_ADMIN_URL   — Admin backend (auth + recent-transactions). For local backend use http://localhost:3001
 *   CROBO_LUNAR_URL   — Lunar backend (transaction by ID). For local backend use http://localhost:3001
 *   CROBO_BACKEND_URL — Fallback if ADMIN/LUNAR not set (e.g. https://admin.backend.getbit.money)
 *   CROBO_REFRESH_URL     — Optional: auth refresh endpoint (default: CROBO_ADMIN_URL/auth/refresh)
 *   CROBO_CHATBOT_AUTH_PATH — Path for chatbot auth (default: /auth/authenticate-chatbot). Use if backend uses a different route.
 */

require('dotenv').config();
const https = require('https');
const http  = require('http');
const zlib  = require('zlib');

function getLunarUrl() {
  const url = process.env.CROBO_LUNAR_URL || 'http://localhost:3001';
  return String(url).replace(/\/$/, '');
}

function getChatbotAuthUrl() {
  const path = '/chatbot/auth';
  const base = getLunarUrl();
  return path.startsWith('http') ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
}

// In-memory token cache: phone → { token, refreshToken?, expiresAt }
const tokenCache = new Map();

let refreshPromise = null;

/** W3C Trace Context: version-traceId-parentId-traceFlags */
function generateTraceparent() {
  const hex = (len) => {
    let s = '';
    const c = '0123456789abcdef';
    for (let i = 0; i < len; i++) s += c.charAt(Math.floor(Math.random() * 16));
    return s;
  };
  return `00-${hex(32)}-${hex(16)}-01`;
}

/** Check if JWT is expired (payload.exp in seconds). */
function isJwtExpired(token) {
  if (!token || typeof token !== 'string') return true;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return true;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    const exp = payload.exp;
    if (exp == null) return false;
    return Date.now() >= exp * 1000;
  } catch {
    return true;
  }
}

/** Build auth headers for non-auth API calls (same as frontend tokenValidatorAxios). */
function getAuthHeaders(token, refreshToken) {
  const headers = {
    'Authorization':    `Bearer ${token}`,
    'x-auth-token':     token,
    'traceparent':      generateTraceparent(),
    'Content-Type':     'application/json',
    'Accept':           'application/json',
    'Accept-Encoding':  'identity', // avoid gzip so we get plain JSON (Node doesn't auto-decompress like browser)
  };
  if (refreshToken) headers['x-auth-refresh-token'] = refreshToken;
  return headers;
}

/** Decode response body; decompress gzip/deflate if needed. */
function decodeResponseBody(res, buffer) {
  const enc = (res.headers && res.headers['content-encoding']) || '';
  if (enc === 'gzip') {
    return new Promise((resolve, reject) => {
      zlib.gunzip(buffer, (err, out) => {
        if (err) return reject(err);
        resolve(out.toString('utf8'));
      });
    });
  }
  if (enc === 'deflate') {
    return new Promise((resolve, reject) => {
      zlib.inflate(buffer, (err, out) => {
        if (err) return reject(err);
        resolve(out.toString('utf8'));
      });
    });
  }
  return Promise.resolve(buffer.toString('utf8'));
}

/** Call backend refresh endpoint; returns { token, refreshToken? } or null. */
async function refreshAccessToken(refreshTokenValue) {
  if (!refreshTokenValue) return null;
  const url = process.env.CROBO_REFRESH_URL || `${getLunarUrl()}/auth/refresh`;
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const body = JSON.stringify({ refresh_token: refreshTokenValue });

  return new Promise((resolve) => {
    const req = lib.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-auth-refresh-token': refreshTokenValue,
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', ch => (data += ch));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const token = json.access_token || json.token || json.accessToken;
            const refresh = json.refresh_token || json.refreshToken;
            if (token) {
              console.log('[CroboAPI] Token refreshed');
              return resolve({ token, refreshToken: refresh || refreshTokenValue });
            }
          }
          console.warn('[CroboAPI] Refresh failed:', res.statusCode, data.slice(0, 200));
        } catch (e) {
          console.error('[CroboAPI] Refresh parse error:', e.message);
        }
        resolve(null);
      });
    });
    req.on('error', err => { console.error('[CroboAPI] Refresh request error:', err.message); resolve(null); });
    req.write(body);
    req.end();
  });
}

/**
 * Ensure we have a valid access token. If expired, try refresh; return { token, refreshToken } or null.
 * Serializes refresh so only one refresh runs at a time.
 */
async function ensureValidToken(userToken, userRefreshToken) {
  if (!userToken) return null;
  if (!isJwtExpired(userToken)) {
    return { token: userToken, refreshToken: userRefreshToken || null };
  }

  const refreshTokenValue = userRefreshToken || null;
  if (!refreshTokenValue || isJwtExpired(refreshTokenValue)) {
    console.warn('[CroboAPI] Token expired and no valid refresh token');
    return null;
  }

  if (!refreshPromise) {
    refreshPromise = refreshAccessToken(refreshTokenValue).finally(() => { refreshPromise = null; });
  }
  const result = await refreshPromise;
  return result || null;
}

/**
 * Authenticate with the Crobo chatbot auth endpoint using a verified phone number.
 * Returns { token, refreshToken? } or just the token string for backward compatibility.
 * Caches for 50 minutes. Auth API does NOT use x-auth-token / traceparent.
 */
async function authenticateChatbot(phone) {
  const cached = tokenCache.get(phone);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }

  try {
    const authUrl = getChatbotAuthUrl();
    const u = new URL(authUrl);
    const lib = u.protocol === 'https:' ? https : http;
    const body = JSON.stringify({ phone });

    const result = await new Promise((resolve) => {
      const req = lib.request(authUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-chatbot-token': 'freshwork_crobo', 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        let data = '';
        res.on('data', ch => data += ch);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const t = json.token || json.access_token || json.accessToken || json.jwt;
            const r = json.refresh_token || json.refreshToken;
            if (res.statusCode >= 200 && res.statusCode < 300 && t) {
              resolve({ token: t, refreshToken: r || null });
            } else {
              console.warn('[CroboAPI] Auth failed:', res.statusCode, data);
              resolve(null);
            }
          } catch { resolve(null); }
        });
      });
      req.on('error', err => { console.error('[CroboAPI] Auth request error:', err.message); resolve(null); });
      req.write(body);
      req.end();
    });

    if (result && result.token) {
      tokenCache.set(phone, {
        token: result.token,
        refreshToken: result.refreshToken,
        expiresAt: Date.now() + 50 * 60 * 1000,
      });
      console.log(`[CroboAPI] Authenticated for ${phone}`);
      return result.token;
    }
    return null;
  } catch (err) {
    console.error('[CroboAPI] authenticateChatbot error:', err.message);
    return null;
  }
}

/** Get cached token and refreshToken for a phone (for use by ensureValidToken). */
function getCachedTokens(phone) {
  const c = tokenCache.get(phone);
  return c ? { token: c.token, refreshToken: c.refreshToken || null } : null;
}

function getBackendUrl() {
  return getLunarUrl();
}

async function apiRequest(path, userToken, bodyObj = {}, userRefreshToken = null) {
  console.log(`[CroboAPI] apiRequest → POST ${path} | body: ${JSON.stringify(bodyObj)}`);
  const baseUrl = getBackendUrl();
  if (!baseUrl) throw new Error('CROBO_BACKEND_URL not set');

  let token = userToken || process.env.CROBO_API_TOKEN;
  if (!token) throw new Error('No auth token available for Crobo API');

  const valid = await ensureValidToken(token, userRefreshToken);
  if (!valid) throw new Error('Token expired and refresh failed or no refresh token');
  token = valid.token;
  const refreshToken = valid.refreshToken;

  const url = `${baseUrl}${path}`;
  console.log(`[CroboAPI] apiRequest → url: ${url}`);
  const u    = new URL(url);
  const lib  = u.protocol === 'https:' ? https : http;
  const body = JSON.stringify(bodyObj);

  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method: 'POST',
      headers: {
        ...getAuthHeaders(token, refreshToken),
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', ch => data += ch);
      res.on('end', () => {
        console.log(`[CroboAPI] apiRequest ← status: ${res.statusCode} | body: ${data.slice(0, 200)}`);
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, data }); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Fetch recent transactions for the authenticated user.
 * Uses GET /transaction/history?singleHistory=true&page=1&pageSize=10 on Lunar backend.
 * Returns an array of transaction objects, or null on failure.
 */
async function getRecentTransactions(userToken, userRefreshToken = null) {
  if (!userToken) return null;
  const valid = await ensureValidToken(userToken, userRefreshToken);
  if (!valid) {
    console.warn('[CroboAPI] getRecentTransactions: no valid token');
    return null;
  }
  const { token, refreshToken } = valid;

  const url = `${getLunarUrl()}/transaction/history?singleHistory=true&page=1&pageSize=10`;
  const u   = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;

  console.log(`[CroboAPI] getRecentTransactions → GET ${url}`);

  return new Promise((resolve) => {
    const req = lib.request(url, {
      method: 'GET',
      headers: getAuthHeaders(token, refreshToken),
    }, (res) => {
      const chunks = [];
      res.on('data', ch => chunks.push(ch));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        decodeResponseBody(res, buffer)
          .then((data) => {
            console.log(`[CroboAPI] getRecentTransactions ← status: ${res.statusCode}`);
            console.log(`[CroboAPI] getRecentTransactions ← body: ${data.slice(0, 400)}`);
            try {
              const json = JSON.parse(data);
              if (res.statusCode >= 200 && res.statusCode < 300) {
                // Direct array
                if (Array.isArray(json)) {
                  console.log(`[CroboAPI] Recent transactions fetched: ${json.length}`);
                  return resolve(json);
                }
                // Paginated: { data: [...], total, page } or { transactions: [...] }
                const list = json.data || json.transactions || json.result || json.rows;
                if (Array.isArray(list)) {
                  console.log(`[CroboAPI] Recent transactions fetched: ${list.length}`);
                  return resolve(list);
                }
                console.warn('[CroboAPI] Recent transactions: unexpected shape:', JSON.stringify(json).slice(0, 150));
                resolve(null);
              } else {
                console.warn('[CroboAPI] Recent transactions failed:', res.statusCode, data.slice(0, 200));
                resolve(null);
              }
            } catch (e) {
              console.error('[CroboAPI] Recent transactions parse error:', e.message, '| raw:', data.slice(0, 100));
              resolve(null);
            }
          })
          .catch((e) => {
            console.error('[CroboAPI] getRecentTransactions decode error:', e.message);
            resolve(null);
          });
      });
    });
    req.on('error', err => { console.error('[CroboAPI] getRecentTransactions error:', err.message); resolve(null); });
    req.end();
  });
}

/**
 * Format recent transactions list for Claude's context.
 */
/**
 * Extract the ordered list of transaction IDs from a transactions array.
 * Used to store in session so number picks (1, 2, 3) can be resolved later.
 */
function extractTransactionIdList(transactions) {
  if (!transactions || !transactions.length) return [];
  return transactions.map(txn => txn.trans_id || txn.transaction_id || txn.id || txn._id).filter(Boolean);
}

function formatRecentTransactionsContext(transactions) {
  if (!transactions || transactions.length === 0) return null;
  const lines = [
    '[RECENT TRANSACTIONS — show this numbered list to the user. When they reply with a number (1, 2, 3...) or a transaction ID, the system will automatically fetch full details. Do NOT fetch details yourself — just present the list and ask which one they need help with.]',
  ];
  transactions.forEach((txn, i) => {
    const id      = txn.trans_id || txn.transaction_id || txn.id || txn._id || 'N/A';
    const rawStatus = txn.status;
    const receiveAtBank = txn.receiveAtBank ?? txn.receive_at_bank ?? null;
    let statusLabel = 'Unknown';
    if (rawStatus === 2) statusLabel = 'Failed';
    else if (rawStatus === 4 || rawStatus === 5) statusLabel = 'Cancelled';
    else if (receiveAtBank === 1) statusLabel = 'Completed';
    else if (rawStatus === 1 || rawStatus === 0) statusLabel = 'In Progress';

    const amountUSD = txn.base_sub_total ?? txn.amount;
    const amountINR = txn.base_total_amount ?? txn.destination_amount;
    const date      = txn.transactional_time || txn.createDate || txn.cdate || txn.created_at || '';
    const dateStr   = date ? new Date(date).toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
    const isInstant = txn.metadata?.is_instant === 1;
    const mode      = isInstant ? 'Instant' : 'Crobo Max';

    const fmtUSD = amountUSD != null ? `$${parseFloat(amountUSD).toFixed(2)}` : null;
    const fmtINR = amountINR != null ? `₹${parseFloat(amountINR).toFixed(2)}` : null;

    let line = `${i + 1}. ID: ${id} | ${statusLabel} | ${mode}`;
    if (fmtUSD) line += ` | ${fmtUSD}`;
    if (fmtINR) line += ` → ${fmtINR}`;
    if (dateStr) line += ` | ${dateStr}`;
    lines.push(line);
  });
  lines.push('\nAsk the user: "Which transaction would you like help with? Reply with the number (1, 2, 3...) or share the transaction ID directly."');
  return lines.join('\n');
}

/**
 * Fetch a transaction by ID (or 'latest' for the most recent one).
 * Returns the transaction object, or null if not found.
 */
async function getTransactionById(transactionId, userToken, userRefreshToken = null) {
  if (!userToken) return null;
  const valid = await ensureValidToken(userToken, userRefreshToken);
  if (!valid) {
    console.warn('[CroboAPI] getTransactionById: no valid token');
    return null;
  }
  const { token, refreshToken } = valid;

  const id = (!transactionId || transactionId === 'null') ? 'latest' : transactionId;
  const url = `${getLunarUrl()}/transaction/history/${encodeURIComponent(id)}`;
  console.log(`[CroboAPI] getTransactionById → GET ${url}`);

  const u   = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    const req = lib.request(url, {
      method: 'GET',
      headers: getAuthHeaders(token, refreshToken),
    }, (res) => {
      const chunks = [];
      res.on('data', ch => chunks.push(ch));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        decodeResponseBody(res, buffer)
          .then((data) => {
            console.log(`[CroboAPI] getTransactionById ← status: ${res.statusCode} | body: ${data.slice(0, 200)}`);
            try {
              const json = JSON.parse(data);
              if (res.statusCode === 200) {
                const txn = json.data || json;
                console.log(`[CroboAPI] ✅ Transaction fetched: ${JSON.stringify(txn).slice(0, 100)}`);
                return resolve(txn);
              }
              if (res.statusCode === 404) { console.log(`[CroboAPI] Transaction ${id} not found`); return resolve(null); }
              console.warn(`[CroboAPI] Transaction lookup returned ${res.statusCode}:`, data);
              resolve(null);
            } catch (e) {
              console.error('[CroboAPI] getTransactionById parse error:', e.message);
              resolve(null);
            }
          })
          .catch((e) => {
            console.error('[CroboAPI] getTransactionById decode error:', e.message);
            resolve(null);
          });
      });
    });
    req.on('error', err => { console.error('[CroboAPI] getTransactionById error:', err.message); resolve(null); });
    req.end();
  });
}

/**
 * Extract a transaction ID from a user message.
 * Matches formats like: TX-123456, TXN-789, 7007-331604-1905, #123456, etc.
 */
function extractTransactionId(message) {
  const patterns = [
    /\b(TX[N]?[-_]?\d[\w-]{3,})\b/i,           // TXN-123456, TX-789
    /\b(\d{4}-\d{6}-\d{4})\b/,                  // 7007-331604-1905
    /\btransaction\s+(?:id|ID|#)?\s*[:#]?\s*([\w-]{5,})\b/i,
    /\bID\s*[:#]?\s*([\w-]{5,})\b/i,
    /\b#([\w-]{5,})\b/,
  ];
  for (const re of patterns) {
    const m = message.match(re);
    if (m) return m[1] || m[0];
  }
  return null;
}

/**
 * Interpret transaction status using the same logic as the app's TransactionDetails component.
 * Returns { label, message } describing the human-readable status.
 */
function interpretTransactionStatus(txn) {
  const status       = txn.status;
  const receiveAtBank = txn.receiveAtBank ?? txn.receive_at_bank ?? null;
  const isInstant    = txn.metadata?.is_instant === 1;
  const errorCode    = txn.withdraw?.error_code || null;

  // ── Cancelled ──
  if (status === 4 || status === 5) {
    const fee = txn.metadata?.cancellation_fees;
    return {
      label: 'CANCELLED',
      message: `Transaction was cancelled.${fee ? ` Cancellation fee: $${fee}.` : ''} Any refund will be processed to the source account within 5–6 business days.`,
    };
  }

  // ── Failed ──
  if (status === 2) {
    const reason = txn.metadata?.payout_failed_reason || errorCode;
    return {
      label: 'FAILED',
      message: `Transaction failed.${reason ? ` Reason: ${reason}.` : ''} Any debited amount will be refunded within 2 business days.`,
    };
  }

  // ── Completed ──
  if (receiveAtBank === 1) {
    const utr = txn.utr_no && txn.utr_no !== '00' ? txn.utr_no : null;
    return {
      label: 'COMPLETED',
      message: `Transaction completed successfully. Funds have been credited to the recipient's account.${utr ? ` UTR: ${utr}.` : ''}`,
    };
  }

  // ── Instant transfer — time-based messaging ──
  if (isInstant) {
    const knownErrors = [
      'Invalid Bank IFSC Code',
      'Invalid Account Number',
      'npciM3 ACCOUNT BLOCKEDFROZEN Account blockedfrozen',
      'npciM4 Beneficiary Bank is not enabled for Foreign Inward Remittance through IMPS. Beneficiary Bank is not enabled for Foreign Inward Remittance through IMPS',
      'Account blockedfrozen LogRes',
    ];
    if (knownErrors.includes(errorCode)) {
      return {
        label: 'FAILED',
        message: "We're unable to process this transaction. Please check the recipient's bank details. Any debited amount will be refunded within 2 business days.",
      };
    }
    const createdAt = txn.transactional_time || txn.cdate || txn.createDate || txn.created_at;
    const minutesElapsed = createdAt ? (Date.now() - new Date(createdAt)) / 60000 : 999;
    if (minutesElapsed <= 10) {
      return { label: 'IN PROGRESS', message: 'Transaction is under process and may take a few more minutes. Please wait.' };
    }
    if (minutesElapsed <= 30) {
      return { label: 'IN PROGRESS', message: 'Transaction is taking longer than expected. Please wait a little longer.' };
    }
    if (receiveAtBank === null) {
      return { label: 'DELAYED', message: "We're experiencing some delays. Your transaction is taking longer than expected. Please allow 24–48 hours to resolve." };
    }
    return { label: 'FAILED', message: "We're unable to process this transaction at the moment. Any debited amount will be refunded within 2 business days." };
  }

  // ── Crobo Max — expected credit date ──
  const completionDate = txn.updateDate?.completionDate || txn.update_date?.completion_date;
  if (completionDate) {
    const expected  = new Date(completionDate);
    expected.setUTCHours(23, 59, 59, 999);
    const now       = new Date();
    const dateStr   = expected.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const delayed   = txn.updateDate?.totalDelayDays > 0;
    if (now > expected) {
      return { label: 'DELAYED', message: `Expected credit date was ${dateStr} UTC. Payment is still in progress — please check again after some time.` };
    }
    if (delayed) {
      const original = new Date(txn.updateDate.dateWithoutDelays).toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
      return { label: 'DELAYED', message: `Transaction is delayed. Original expected date was ${original}. New expected credit date: ${dateStr} UTC by end of business day.` };
    }
    return { label: 'IN PROGRESS', message: `Transaction is in progress. Expected credit date: ${dateStr} UTC by end of business day.` };
  }

  return { label: 'IN PROGRESS', message: 'Transaction is in progress.' };
}

/**
 * Format transaction data into a readable summary for Claude's context.
 * Applies the same status logic as the app's TransactionDetails component.
 */
function formatTransactionContext(txn) {
  if (!txn) return null;

  const { label, message } = interpretTransactionStatus(txn);
  const transId    = txn.trans_id || txn.transaction_id || txn.id || 'N/A';
  const amountUSD  = txn.base_sub_total ?? txn.amount;
  const amountINR  = txn.base_total_amount ?? txn.destination_amount;
  const rate       = txn.getbit_exchange_rate ?? txn.exchange_rate;
  const mode       = txn.metadata?.is_instant === 1 ? 'Crobo Instant' : 'Crobo Max';
  const createdAt  = txn.transactional_time || txn.createDate || txn.cdate || txn.created_at;
  const recipient  = txn.receiverUnverifiedName || txn.receiverName || txn.beneficiary_name || null;
  const bank       = txn.bankName || txn.receiver?.bank_name || null;
  const accountNo  = txn.bankAccountNumber || txn.receiver?.bank_account_number || null;
  const ifsc       = txn.bankIFSC || null;
  const utr        = txn.utr_no && txn.utr_no !== '00' && txn.receiveAtBank === 1 ? txn.utr_no : null;
  const rawFee     = txn.metadata?.cancellation_fees;
  const cancelFee  = rawFee != null && parseFloat(rawFee) > 0 ? parseFloat(rawFee).toFixed(2) : null;

  const fmtUSD = amountUSD != null ? parseFloat(amountUSD).toFixed(2) : null;
  const fmtINR = amountINR != null ? parseFloat(amountINR).toFixed(2) : null;
  const fmtRate = rate != null ? parseFloat(rate).toFixed(2) : null;

  const lines = [
    '[TRANSACTION DATA — use exactly this information to answer the user. Do not guess or add any detail not listed here.]',
    `Transaction ID  : ${transId}`,
    `Status          : ${label} — ${message}`,
    `Transfer mode   : ${mode}`,
  ];

  if (fmtUSD != null)  lines.push(`Amount (USD)    : $${fmtUSD}`);
  if (fmtINR != null)  lines.push(`Amount (INR)    : ₹${fmtINR}`);
  if (fmtRate != null) lines.push(`Exchange rate   : $1 = ₹${fmtRate}`);
  if (recipient)          lines.push(`Recipient       : ${recipient}`);
  if (bank)               lines.push(`Recipient bank  : ${bank}`);
  if (accountNo)          lines.push(`Account number  : ${accountNo}`);
  if (ifsc)               lines.push(`IFSC code       : ${ifsc}`);
  if (utr)                lines.push(`UTR No          : ${utr}`);
  if (cancelFee)          lines.push(`Cancellation fee: $${cancelFee}`);
  if (createdAt)          lines.push(`Initiated at    : ${new Date(createdAt).toUTCString()}`);

  // Append status-specific follow-up Q&A guide
  lines.push('');
  lines.push(getFollowUpGuide(label, { utr, mode }));

  return lines.join('\n');
}

/**
 * Returns the follow-up Q&A guide for Claude based on transaction status label.
 */
function getFollowUpGuide(label, { utr, mode } = {}) {
  const utrLine = utr ? `UTR / Reference Number: ${utr}` : 'UTR / Reference Number: (not yet available — transaction not completed)';

  if (label === 'COMPLETED') {
    return `[FOLLOW-UP Q&A — use these answers for any follow-up questions about this transaction]
Q: What is the current status of my transaction?
A: Your transaction has been successfully completed from our end. ${utrLine}

Q: The transaction shows completed but the recipient has not received the funds.
A: The transaction has been successfully processed from our banking partner's end. ${utrLine}. If the recipient has not received the funds, kindly request them to share their latest bank statement in PDF format (covering the transaction date) so we can investigate further.

Q: Can the transaction be reversed or cancelled?
A: Once a transaction is marked as completed, it cannot be cancelled or reversed, as the funds have already been transferred to the beneficiary bank.

Q: Can you share the transaction reference number (UTR)?
A: Yes. ${utrLine}. The recipient can share this reference number with their bank for tracking purposes.

Q: The recipient bank says they have not received the funds. What should I do?
A: The transaction has been successfully completed from our end. ${utrLine}. Kindly ask the recipient to check with their bank using this UTR. If the issue persists, please share the recipient's bank statement (PDF) so we can escalate further.`;
  }

  if (label === 'IN PROGRESS' || label === 'DELAYED') {
    const modeNote = mode === 'Crobo Instant'
      ? 'This is an Instant transfer — it may be temporarily queued at the bank\'s end and will be processed shortly.'
      : 'This is a Crobo Max transfer — it is typically credited within 3–4 business days. Weekends and bank holidays are not counted as business days.';
    return `[FOLLOW-UP Q&A — use these answers for any follow-up questions about this transaction]
Q: What is the current status of my transaction?
A: Your transaction is currently in process. ${modeNote}

Q: Can I cancel the transaction?
A: Once a transaction is initiated, cancellation is not supported as the banking process begins immediately.

Q: Can I change the transfer mode?
A: The transfer mode cannot be changed after a transaction has been initiated.

Q: Why is it showing 5–6 business days?
A: The expected date reflects the maximum processing timeline. Weekends and bank holidays are not counted as business days.

Q: Can you complete it on priority? It is urgent.
A: We understand the urgency. We can raise a priority request with our banking partner; however, the final processing timeline depends on the banking system.

Q: Has the amount been debited already?
A: Once a transaction is initiated, the debit process begins immediately. For ACH transfers, debit confirmation may take 24–48 business hours.

Q: I do not have sufficient funds. What will happen?
A: If there are insufficient funds at the time of processing, the transaction may fail or be returned. Please ensure sufficient available balance before retrying.

Q: Can you provide proof of transfer?
A: The transaction is currently in process. Once completed, we will share the UTR / reference number.`;
  }

  if (label === 'FAILED') {
    return `[FOLLOW-UP Q&A — use these answers for any follow-up questions about this transaction]
Q: Why did my transaction fail?
A: Possible reasons include: insufficient funds, beneficiary bank rejection, sender bank rejection, account blocked or frozen, compliance or risk screening rejection, transaction limit exceeded, NPCI rejection, or system downtime. We will review the failed transaction and inform you of the exact reason.

Q: Do I need to initiate the transaction again?
A: Yes. If the transaction is marked as failed, you will need to initiate a new transaction after resolving the underlying issue.

Q: Was it rejected by my bank or the recipient bank?
A: We will verify the rejection source and confirm: Beneficiary Rejection = issue at recipient bank | ACH Failure = issue at sender bank | Compliance Rejection = risk screening decline | Fiat Failed = transaction not successfully initiated.

Q: When will I get my refund?
A: Any debited amount will be refunded to your source account within 2 business days.

Q: What should I check before retrying?
A: Please verify: sufficient funds in your account, correct recipient bank details (account number and IFSC), and that your account is not restricted.`;
  }

  if (label === 'CANCELLED') {
    return `[FOLLOW-UP Q&A — use these answers for any follow-up questions about this transaction]
Q: When will I receive my refund?
A: The remaining amount (after the cancellation fee) will be refunded to your source account within 5–6 business days.

Q: Why was a cancellation fee charged?
A: A cancellation fee is applied to cover the costs already incurred in initiating the banking process.

Q: Can I re-initiate the same transaction?
A: Yes, once the cancellation is processed and refund received, you can initiate a new transaction.`;
  }

  return '';
}

/**
 * Parse a full phone string like "+12148140654" into { countryCode, phoneNumber }.
 * Handles +1 (US/CA), +91 (IN), +44 (UK), and any other ITU prefix up to 3 digits.
 */
function parsePhone(phone) {
  const s = String(phone || '').trim();
  if (!s.startsWith('+')) return { countryCode: '+1', phoneNumber: s };
  // Known multi-digit country codes checked longest-first
  const known = ['+358','+354','+353','+352','+351','+350','+299','+298','+297',
    '+264','+263','+262','+261','+260','+258','+257','+256','+255','+254','+253',
    '+252','+251','+250','+249','+248','+247','+246','+245','+244','+243','+242',
    '+241','+240','+239','+238','+237','+236','+235','+234','+233','+232','+231',
    '+230','+229','+228','+227','+226','+225','+224','+223','+222','+221','+220',
    '+218','+216','+213','+212','+211','+998','+996','+995','+994','+993','+992',
    '+977','+976','+975','+974','+973','+972','+971','+970','+968','+967','+966',
    '+965','+964','+963','+962','+961','+960','+886','+880','+856','+855','+853',
    '+852','+850','+692','+691','+690','+689','+688','+687','+686','+685','+684',
    '+683','+682','+681','+680','+679','+678','+677','+676','+675','+674','+673',
    '+672','+670','+509','+508','+507','+506','+505','+504','+503','+502','+501',
    '+500','+423','+421','+420','+389','+387','+386','+385','+383','+382','+381',
    '+380','+379','+378','+377','+376','+375','+374','+373','+372','+371','+370',
    '+359','+358','+357','+356','+355','+354','+353','+352','+351','+350','+298',
    '+297','+291','+290','+269','+268','+267','+266','+265','+264','+263','+262',
    '+261','+260','+258','+257','+256','+255','+254','+253','+252','+251','+250',
    '+249','+248','+247','+246','+245','+244','+243','+242','+241','+240','+239',
    '+238','+237','+236','+235','+234','+233','+232','+231','+230','+229','+228',
    '+227','+226','+225','+224','+223','+222','+221','+220','+218','+216','+213',
    '+212','+211','+91','+92','+93','+94','+95','+98','+20','+27','+30','+31',
    '+32','+33','+34','+36','+39','+40','+41','+43','+44','+45','+46','+47',
    '+48','+49','+51','+52','+53','+54','+55','+56','+57','+58','+60','+61',
    '+62','+63','+64','+65','+66','+7','+1'];
  for (const cc of known) {
    if (s.startsWith(cc)) {
      return { countryCode: cc, phoneNumber: s.slice(cc.length) };
    }
  }
  // Fallback: first 2 chars as country code
  return { countryCode: s.slice(0, 2), phoneNumber: s.slice(2) };
}

/**
 * Fetch the authenticated user's transaction limits.
 * Uses POST /users/v2/fetch with the user's JWT.
 */
async function getUserLimits(phone, userToken, userRefreshToken = null) {
  if (!userToken) return null;
  const valid = await ensureValidToken(userToken, userRefreshToken);
  if (!valid) {
    console.warn('[CroboAPI] getUserLimits: no valid token');
    return null;
  }
  const { token, refreshToken } = valid;
  const { countryCode, phoneNumber } = parsePhone(phone);

  const url = `${getLunarUrl()}/users/v2/fetch`;
  const u   = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  const body = JSON.stringify({
    phone_number: phoneNumber,
    country_code: countryCode,
    client_id:    'APIGetBitRemitWeb',
    user_type:    'sender',
  });

  console.log(`[CroboAPI] getUserLimits → POST ${url} | phone: ${countryCode}${phoneNumber}`);

  return new Promise((resolve) => {
    const req = lib.request(url, {
      method: 'POST',
      headers: { ...getAuthHeaders(token, refreshToken), 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on('data', ch => chunks.push(ch));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        decodeResponseBody(res, buffer).then((data) => {
          console.log(`[CroboAPI] getUserLimits ← status: ${res.statusCode} | body: ${data.slice(0, 800)}`);
          try {
            const json = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) {
              const limits = json.transaction_limits || json.data?.transaction_limits || null;
              console.log('[CroboAPI] transaction_limits raw:', JSON.stringify(limits));
              if (limits && typeof limits === 'object' && Object.keys(limits).length > 0) {
                console.log('[CroboAPI] ✅ transaction_limits fetched');
                return resolve(limits);
              }
              // Limits exist but empty — user may have no approved limit yet
              if (limits !== undefined) {
                console.warn('[CroboAPI] getUserLimits: transaction_limits is empty/null — isLimitReq:', json.isLimitReq);
                return resolve({ _status: 'unavailable', isLimitReq: json.isLimitReq });
              }
              console.warn('[CroboAPI] getUserLimits: no transaction_limits field in response');
              resolve(null);
            } else {
              console.warn(`[CroboAPI] getUserLimits failed: ${res.statusCode}`);
              resolve(null);
            }
          } catch (e) {
            console.error('[CroboAPI] getUserLimits parse error:', e.message);
            resolve(null);
          }
        }).catch(() => resolve(null));
      });
    });
    req.on('error', err => { console.error('[CroboAPI] getUserLimits error:', err.message); resolve(null); });
    req.write(body);
    req.end();
  });
}

/**
 * Format transaction_limits object into Claude context.
 */
function formatLimitsContext(limits) {
  if (!limits) return null;

  // Limits not yet approved for this user
  if (limits._status === 'unavailable') {
    const reason = limits.isLimitReq === 1
      ? 'Your limit request is pending approval.'
      : limits.isLimitReq === 2
        ? 'Your limit request has been rejected. Please contact support to resolve this.'
        : 'Transaction limits are not available for this account at the moment.';
    return `[USER TRANSACTION LIMITS — use exactly this to answer]\nStatus: ${reason}`;
  }

  const fmt = (v) => (v != null ? `$${parseFloat(v).toFixed(2)}` : null);

  const lines = [
    '[USER TRANSACTION LIMITS — use exactly this data to answer. Do not guess or add anything not listed here.]',
  ];

  // API returns Transaction_limit as an array — take first USD entry
  const arr = limits.Transaction_limit || limits.transaction_limit;
  const entry = Array.isArray(arr)
    ? (arr.find(e => (e.currency || '').toUpperCase() === 'USD') || arr[0])
    : null;

  if (entry) {
    // Per transaction
    if (entry.Per_transaction_min != null) lines.push(`Per transaction min : ${fmt(entry.Per_transaction_min)}`);
    if (entry.Per_transaction_max != null) lines.push(`Per transaction max : ${fmt(entry.Per_transaction_max)}`);

    // Daily — API: Daily = remaining, Max_daily = limit
    if (entry.Max_daily != null) {
      lines.push(`Daily limit         : ${fmt(entry.Max_daily)}`);
      if (entry.Daily != null) {
        lines.push(`Daily remaining     : ${fmt(entry.Daily)}`);
        lines.push(`Daily used          : ${fmt(parseFloat(entry.Max_daily) - parseFloat(entry.Daily))}`);
      }
    }

    // Weekly
    if (entry.Max_weekly != null) {
      lines.push(`Weekly limit        : ${fmt(entry.Max_weekly)}`);
      if (entry.Weekly != null) {
        lines.push(`Weekly remaining    : ${fmt(entry.Weekly)}`);
        lines.push(`Weekly used         : ${fmt(parseFloat(entry.Max_weekly) - parseFloat(entry.Weekly))}`);
      }
    }

    // Monthly
    if (entry.Max_monthly != null) {
      lines.push(`Monthly limit       : ${fmt(entry.Max_monthly)}`);
      if (entry.Monthly != null) {
        lines.push(`Monthly remaining   : ${fmt(entry.Monthly)}`);
        lines.push(`Monthly used        : ${fmt(parseFloat(entry.Max_monthly) - parseFloat(entry.Monthly))}`);
      }
    }

    // Instant
    if (entry.Max_instant != null) {
      lines.push(`Instant per txn max : ${fmt(entry.Max_instant)}`);
      if (entry.Instant != null) {
        lines.push(`Instant remaining   : ${fmt(entry.Instant)}`);
      }
    }
  } else {
    // Flat structure fallback (per_transaction / daily / weekly / monthly)
    const perTxn = limits.per_transaction || limits.perTransaction;
    if (perTxn?.min != null) lines.push(`Per transaction min : ${fmt(perTxn.min)}`);
    if (perTxn?.max != null) lines.push(`Per transaction max : ${fmt(perTxn.max)}`);
    const daily = limits.daily;
    if (daily?.limit != null) lines.push(`Daily limit         : ${fmt(daily.limit)}`);
    if (daily?.used  != null) lines.push(`Daily used          : ${fmt(daily.used)}`);
    const weekly = limits.weekly;
    if (weekly?.limit != null) lines.push(`Weekly limit        : ${fmt(weekly.limit)}`);
    const monthly = limits.monthly;
    if (monthly?.limit != null) lines.push(`Monthly limit       : ${fmt(monthly.limit)}`);
  }

  if (lines.length === 1) return null;
  return lines.join('\n');
}

module.exports = {
  authenticateChatbot,
  getRecentTransactions,
  extractTransactionIdList,
  formatRecentTransactionsContext,
  getTransactionById,
  extractTransactionId,
  formatTransactionContext,
  getUserLimits,
  formatLimitsContext,
  getCachedTokens,
  isJwtExpired,
};
