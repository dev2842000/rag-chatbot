#!/usr/bin/env node
/**
 * API test runner
 *
 * Usage:
 *   node test-api.js <function> [args...]
 *
 * Examples:
 *   node test-api.js auth
 *   node test-api.js auth +14256473121
 *   node test-api.js recent
 *   node test-api.js txn 7007-310963-4826
 *   node test-api.js extract "my transaction 7007-310963-4826 is stuck"
 *   node test-api.js format-txn 7007-310963-4826
 *   node test-api.js format-recent
 */

require('dotenv').config();

const {
  authenticateChatbot,
  getRecentTransactions,
  getTransactionById,
  extractTransactionId,
  formatTransactionContext,
  formatRecentTransactionsContext,
} = require('./croboApi');

// ── Config ────────────────────────────────────────────────────────────────────
const DEFAULT_PHONE = process.env.DEV_USER_PHONE || process.env.TEST_PHONE || '+12148140654';
const DEFAULT_TXN   = process.env.TEST_TXN_ID || '7007-570618-6626';

// ── Helpers ───────────────────────────────────────────────────────────────────
function hr() { console.log('\n' + '─'.repeat(60)); }
function section(title) { hr(); console.log(`  ${title}`); hr(); }

async function getToken(phone = DEFAULT_PHONE) {
  console.log(`\nAuthenticating as ${phone}...`);
  const token = await authenticateChatbot(phone);
  if (!token) { console.error('❌ Authentication failed'); process.exit(1); }
  console.log(`✅ Token: ${token.slice(0, 40)}...`);
  return token;
}

// ── Test functions ─────────────────────────────────────────────────────────────
const tests = {

  // node test-api.js auth [phone]
  async auth(phone = DEFAULT_PHONE) {
    section(`auth — phone: ${phone}`);
    const token = await authenticateChatbot(phone);
    console.log('\nResult:', token ? `✅ ${token}` : '❌ null');
  },

  // node test-api.js recent [phone]
  async recent(phone = DEFAULT_PHONE) {
    section(`getRecentTransactions — phone: ${phone}`);
    const token = await getToken(phone);
    const result = await getRecentTransactions(token);
    console.log('\nRaw result:', JSON.stringify(result, null, 2));
    if (result) {
      console.log('\nFormatted context:');
      console.log(formatRecentTransactionsContext(result));
    }
  },

  // node test-api.js txn [transactionId] [phone]
  async txn(transactionId = DEFAULT_TXN, phone = DEFAULT_PHONE) {
    section(`getTransactionById — id: ${transactionId} | phone: ${phone}`);
    const token = await getToken(phone);
    const result = await getTransactionById(transactionId, token);
    console.log('\nRaw result:', JSON.stringify(result, null, 2));
    if (result) {
      console.log('\nFormatted context:');
      console.log(formatTransactionContext(result));
    }
  },

  // node test-api.js extract "message text"
  async extract(message = `my transaction ${DEFAULT_TXN} is stuck`) {
    section(`extractTransactionId — message: "${message}"`);
    const id = extractTransactionId(message);
    console.log('\nExtracted ID:', id ?? '❌ none found');
  },

  // node test-api.js format-txn [transactionId] [phone]
  async 'format-txn'(transactionId = DEFAULT_TXN, phone = DEFAULT_PHONE) {
    await tests.txn(transactionId, phone);
  },

  // node test-api.js format-recent [phone]
  async 'format-recent'(phone = DEFAULT_PHONE) {
    await tests.recent(phone);
  },

  // node test-api.js all [phone]
  async all(phone = DEFAULT_PHONE) {
    await tests.auth(phone);
    await tests.recent(phone);
    await tests.txn(DEFAULT_TXN, phone);
    await tests.extract(`my transaction ${DEFAULT_TXN} is stuck`);
  },
};

// ── Runner ────────────────────────────────────────────────────────────────────
(async () => {
  const [,, fn, ...args] = process.argv;

  if (!fn || fn === 'help') {
    console.log(`
Usage: node test-api.js <function> [args...]

Functions:
  auth          [phone]              Authenticate and print token
  recent        [phone]              Fetch recent 3 transactions
  txn           [txnId] [phone]      Fetch transaction by ID
  extract       "message text"       Extract transaction ID from text
  format-txn    [txnId] [phone]      Fetch + format transaction context
  format-recent [phone]              Fetch + format recent transactions
  all           [phone]              Run all tests

Defaults:
  phone  = ${DEFAULT_PHONE}  (override with TEST_PHONE in .env)
  txnId  = ${DEFAULT_TXN}  (override with TEST_TXN_ID in .env)
`);
    process.exit(0);
  }

  const testFn = tests[fn];
  if (!testFn) {
    console.error(`❌ Unknown function: "${fn}"\nRun: node test-api.js help`);
    process.exit(1);
  }

  try {
    await testFn(...args);
    hr();
    console.log('\n✅ Done\n');
  } catch (err) {
    console.error('\n❌ Error:', err.message);
    process.exit(1);
  }
})();
