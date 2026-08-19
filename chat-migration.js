#!/usr/bin/env node
require('dotenv').config();
/**
 * Freshchat extract + Chatwoot health check.
 *
 * Usage:
 *   node scripts/chat-migration.js freshchat           # Message-Sent (metadata only)
 *   node scripts/chat-migration.js freshchat transcript  # Chat-Transcript (actual message content)
 *   node scripts/chat-migration.js chatwoot-health
 *
 * Env: FRESHCHAT_BASE_URL, FRESHCHAT_API_TOKEN, CHATWOOT_*, etc.
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

const POST_RATE_MS = 61000; // 1 per minute for Freshchat
const POLL_INTERVAL_MS = 60000;
const MAX_POLL = 120;
const DATA_RAW_DIR = path.join(__dirname, 'data', 'raw');

function request(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: options.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...options.headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (ch) => (data += ch));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, data });
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/** Download file from URL and return buffer (for CSV/binary). */
function downloadFile(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      { method: 'GET' },
      (res) => {
        const chunks = [];
        res.on('data', (ch) => chunks.push(ch));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function toISO(d) {
  return d.toISOString();
}

function startOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function endOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
}

function subMonths(d, n) {
  const out = new Date(d);
  out.setMonth(out.getMonth() - n);
  return out;
}

function formatMonth(d) {
  return d.toISOString().slice(0, 7);
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll job status until COMPLETED or FAILED; return download URL when ready. */
async function pollJobStatus(baseUrl, token, jobId) {
  const pollUrl = `${baseUrl}/v2/reports/raw/${jobId}`;
  for (let i = 0; i < MAX_POLL; i++) {
    const { status, data } = await request(pollUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (status !== 200) {
      throw new Error(`Poll failed ${status}: ${JSON.stringify(data)}`);
    }
    const jobStatus = data?.status ?? data?.Status ?? '';
    if (jobStatus === 'COMPLETED') {
      const links = data?.links ?? data?.Links ?? [];
      const href = links[0]?.link?.href ?? links[0]?.link?.Href ?? links[0]?.href;
      if (href) return href;
      throw new Error(`COMPLETED but no download link: ${JSON.stringify(data)}`);
    }
    if (jobStatus === 'FAILED') {
      throw new Error(`Job failed: ${JSON.stringify(data)}`);
    }
    if (i < MAX_POLL - 1) await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timeout after ${MAX_POLL} polls`);
}

async function freshchatExtract(eventType = 'Message-Sent') {
  let baseUrl =
    process.env.FRESHCHAT_BASE_URL ||
    'https://getbit-674567128105659999-95c8b3aca73070117071693.freshchat.com/v2';
  const token = process.env.FRESHCHAT_API_TOKEN;

  if (!baseUrl || !token) {
    console.error('Set FRESHCHAT_BASE_URL and FRESHCHAT_API_TOKEN');
    process.exit(1);
  }
  if (!baseUrl.startsWith('http')) baseUrl = `https://${baseUrl}`;
  baseUrl = baseUrl.replace(/\/v2\/?$/, '');

  fs.mkdirSync(DATA_RAW_DIR, { recursive: true });

  const months = 15;
  const results = [];
  const eventSlug = eventType.replace(/\s+/g, '-');

  // Chat-Transcript = actual message content; Message-Sent = metadata only
  console.log(`Extracting ${eventType} (1 request/min, ~${months} min total)\n`);

  for (let i = 0; i < months; i++) {
    const monthEnd = subMonths(new Date(), i);
    const start = startOfMonth(monthEnd);
    const end = endOfMonth(monthEnd);
    const label = formatMonth(start);

    if (i > 0) await sleep(POST_RATE_MS);

    const payload = {
      start: toISO(start),
      end: toISO(end),
      event: eventType,
      format: 'csv',
    };

    const extractUrl = `${baseUrl}/v2/reports/raw`;
    const { status, data } = await request(
      extractUrl,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      payload,
    );

    const jobId = data?.id ?? data?.Id ?? data?.id;
    if (status >= 200 && status < 300 && jobId) {
      results.push({ month: label, jobId, status: 'REQUESTED' });
      console.log(`${label}: jobId=${jobId}`);
    } else {
      results.push({ month: label, jobId: null, status: 'FAILED', error: JSON.stringify(data) });
      console.error(`${label}: FAILED`, data);
    }
  }

  // Poll each job and download to data/raw
  const jobs = results.filter((r) => r.jobId);
  console.log(`\nPolling ${jobs.length} jobs (every ${POLL_INTERVAL_MS / 1000}s)...`);

  for (const { month, jobId } of jobs) {
    try {
      console.log(`${month}: polling ${jobId}...`);
      const downloadUrl = await pollJobStatus(baseUrl, token, jobId);
      let buf = await downloadFile(downloadUrl);
      // Freshchat returns ZIP; extract CSV
      if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) {
        const tmpZip = path.join(os.tmpdir(), `freshchat_${jobId}.zip`);
        fs.writeFileSync(tmpZip, buf);
        buf = execFileSync('unzip', ['-p', tmpZip], { maxBuffer: 50 * 1024 * 1024 });
        fs.unlinkSync(tmpZip);
      }
      const filename = `${eventSlug}_${month}.csv`;
      const filepath = path.join(DATA_RAW_DIR, filename);
      fs.writeFileSync(filepath, buf);
      console.log(`${month}: saved ${filename}`);
    } catch (err) {
      console.error(`${month}: ${err.message}`);
    }
  }

  return results;
}

async function chatwootHealth() {
  const baseUrl = process.env.CHATWOOT_BASE_URL?.replace(/\/$/, '') || 'https://app.chatwoot.com';
  const token = process.env.CHATWOOT_ACCESS_TOKEN;
  const accountId = process.env.CHATWOOT_ACCOUNT_ID;

  if (!token || !accountId) {
    console.error('Set CHATWOOT_ACCESS_TOKEN and CHATWOOT_ACCOUNT_ID');
    process.exit(1);
  }

  const { status, data } = await request(`${baseUrl}/api/v1/accounts/${accountId}/inboxes`, {
    headers: { api_access_token: token },
  });

  if (status === 200) {
    console.log('Chatwoot OK. Account:', accountId);
    return true;
  }
  console.error('Chatwoot health check failed:', status, data);
  return false;
}

const cmd = process.argv[2] || 'freshchat';
const subCmd = process.argv[3] || '';
if (cmd === 'freshchat') {
  const event = subCmd === 'transcript' ? 'Chat-Transcript' : 'Message-Sent';
  freshchatExtract(event).catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else if (cmd === 'chatwoot-health') {
  chatwootHealth().catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  console.log('Usage:');
  console.log('  node chat-migration.js freshchat           # Message-Sent (metadata)');
  console.log(
    '  node chat-migration.js freshchat transcript  # Chat-Transcript (actual message content)',
  );
  console.log('  node chat-migration.js chatwoot-health');
}
