#!/usr/bin/env node
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
/**
 * Download 15 months of Freshchat Chat-Transcript data and save to data/raw.
 *
 * Usage: node scripts/download-freshchat.js
 *
 * Env: FRESHCHAT_BASE_URL, FRESHCHAT_API_TOKEN
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

const POST_RATE_MS = 61000;
const POLL_INTERVAL_MS = 60000;
const MAX_POLL = 120;
const DATA_RAW_DIR = path.join(__dirname, '..', 'data', 'raw');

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

function downloadFile(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(url, { method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (ch) => chunks.push(ch));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function main() {
  let baseUrl = process.env.FRESHCHAT_BASE_URL;
  const token = process.env.FRESHCHAT_API_TOKEN;

  if (!baseUrl || !token) {
    console.error('Set FRESHCHAT_BASE_URL and FRESHCHAT_API_TOKEN in .env');
    process.exit(1);
  }
  if (!baseUrl.startsWith('http')) baseUrl = `https://${baseUrl}`;
  baseUrl = baseUrl.replace(/\/v2\/?$/, '');

  fs.mkdirSync(DATA_RAW_DIR, { recursive: true });

  const eventType = 'Chat-Transcript';
  const months = 15;
  const eventSlug = eventType.replace(/\s+/g, '-');
  const results = [];

  console.log(`Downloading ${months} months of ${eventType} (1 request/min)...\n`);

  for (let i = 0; i < months; i++) {
    const monthEnd = subMonths(new Date(), i);
    const start = startOfMonth(monthEnd);
    const end = endOfMonth(monthEnd);
    const label = formatMonth(start);

    if (i > 0) await sleep(POST_RATE_MS);

    const { status, data } = await request(
      `${baseUrl}/v2/reports/raw`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` } },
      {
        start: toISO(start),
        end: toISO(end),
        event: eventType,
        format: 'csv',
      },
    );

    const jobId = data?.id ?? data?.Id;
    if (status >= 200 && status < 300 && jobId) {
      results.push({ month: label, jobId });
      console.log(`${label}: jobId=${jobId}`);
    } else {
      console.error(`${label}: FAILED`, data);
    }
  }

  console.log(`\nPolling ${results.length} jobs (every ${POLL_INTERVAL_MS / 1000}s)...`);

  for (const { month, jobId } of results) {
    try {
      console.log(`${month}: polling...`);
      const downloadUrl = await pollJobStatus(baseUrl, token, jobId);
      let buf = await downloadFile(downloadUrl);
      if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) {
        const tmpZip = path.join(os.tmpdir(), `freshchat_${jobId}.zip`);
        fs.writeFileSync(tmpZip, buf);
        buf = execFileSync('unzip', ['-p', tmpZip], { maxBuffer: 50 * 1024 * 1024 });
        fs.unlinkSync(tmpZip);
      }
      const filename = `${eventSlug}_${month}.csv`;
      fs.writeFileSync(path.join(DATA_RAW_DIR, filename), buf);
      console.log(`${month}: saved ${filename}`);
    } catch (err) {
      console.error(`${month}: ${err.message}`);
    }
  }

  console.log('\nDone.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
