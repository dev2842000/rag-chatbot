require('dotenv').config();
const https = require('https');
const http = require('http');

const token = process.env.FRESHCHAT_API_TOKEN;
let baseUrl = process.env.FRESHCHAT_BASE_URL || '';
if (!baseUrl.startsWith('http')) baseUrl = `https://${baseUrl}`;
baseUrl = baseUrl.replace(/\/v2\/?$/, '');

function get(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, (res) => {
      let data = '';
      res.on('data', ch => data += ch);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function main() {
  // 1. Try /v2/agents/me — this is what the bot uses to identify itself
  console.log('\n── /v2/agents/me ──────────────────────────────────');
  try {
    const me = await get(`${baseUrl}/v2/agents/me`);
    console.log('Status:', me.status);
    try {
      const json = JSON.parse(me.body);
      if (json.id) {
        console.log('\n✅ Bot agent ID found:');
        console.log(`   ID:    ${json.id}`);
        console.log(`   Name:  ${json.first_name} ${json.last_name || ''}`.trim());
        console.log(`   Email: ${json.email}`);
        console.log(`\n→ Add this to your .env:`);
        console.log(`   FRESHCHAT_BOT_AGENT_ID=${json.id}`);
      } else {
        console.log('Response (no id field):', JSON.stringify(json, null, 2).slice(0, 500));
      }
    } catch {
      console.log('Raw response:', me.body.slice(0, 500));
    }
  } catch (err) {
    console.error('Request failed:', err.message);
  }

  // 2. List all agents — useful for manual identification
  console.log('\n── All agents (first 10) ──────────────────────────');
  try {
    const list = await get(`${baseUrl}/v2/agents?items_per_page=10`);
    const json = JSON.parse(list.body);
    if (json.agents) {
      json.agents.forEach(a => {
        const status = a.is_deactivated ? ' [DEACTIVATED]' : '';
        console.log(`  ${a.id}  ${a.first_name} ${a.last_name || ''}  <${a.email}>${status}`);
      });
      console.log(`\n  Total agents: ${json.pagination?.total_items}`);
    } else {
      console.log('Response:', JSON.stringify(json).slice(0, 500));
    }
  } catch (err) {
    console.error('Request failed:', err.message);
  }
}

main();
