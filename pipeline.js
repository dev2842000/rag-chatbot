/**
 * Crobo Data Pipeline
 * ====================
 * Processes raw Freshchat CSV exports into RAG-ready JSONL format.
 * 
 * Usage:
 *   node pipeline.js                              # Process all CSVs in data/raw/
 *   node pipeline.js myfile.csv                   # Process a specific file
 *   node pipeline.js file1.csv file2.csv          # Process multiple files
 * 
 * Output:
 *   data/freshchat_rag_chunks.jsonl               # Updated with new + existing data
 *   data/backups/backup_<timestamp>.jsonl          # Backup of previous data
 * 
 * What it does:
 *   1. Reads raw Freshchat CSV exports
 *   2. Filters out system messages (SLA, routing, auto-resolve)
 *   3. Extracts clean text from message_parts JSON
 *   4. Anonymizes PII (emails, phones, bank accounts, IFSC, PAN, Aadhaar)
 *   5. Groups messages into conversation threads
 *   6. Merges with existing data (deduplicates by conversation_id)
 *   7. Saves RAG-ready JSONL
 */

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// ─────────────────────────────────────────────────────────────
// CSV PARSER (no external dependency)
// Handles Freshchat's double-quote escaping correctly
// ─────────────────────────────────────────────────────────────

function parseCSV(content) {
  const rows = [];
  const records = [];
  let current = "";
  let inQuotes = false;

  // Split into logical lines (respecting quoted fields with newlines)
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (char === '"') {
      current += char; // Keep all quotes for splitCSVLine to handle
      if (inQuotes && content[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "\n" && !inQuotes) {
      if (current.trim()) records.push(current);
      current = "";
    } else if (char === "\r" && !inQuotes) {
      // skip
    } else {
      current += char;
    }
  }
  if (current.trim()) records.push(current);

  if (records.length === 0) return [];

  const headers = splitCSVLine(records[0]);

  for (let i = 1; i < records.length; i++) {
    const values = splitCSVLine(records[i]);
    if (values.length === headers.length) {
      const row = {};
      headers.forEach((h, idx) => (row[h] = values[idx]));
      rows.push(row);
    }
  }

  return rows;
}

function splitCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (!inQuotes) {
        inQuotes = true; // Opening quote — don't add to value
      } else if (line[i + 1] === '"') {
        current += '"';  // Escaped quote "" → single "
        i++;
      } else {
        inQuotes = false; // Closing quote — don't add to value
      }
    } else if (char === "," && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current);
  return result;
}

// ─────────────────────────────────────────────────────────────
// STEP 1: FILTER - Remove system messages & noise
// ─────────────────────────────────────────────────────────────

function filterRows(rows) {
  const before = rows.length;

  // Remove system messages (routing, SLA, auto-resolve)
  let filtered = rows.filter((r) => r.message_type !== "system");

  // Remove private agent notes
  filtered = filtered.filter((r) => r.message_type !== "private");

  const after = filtered.length;
  console.log(`   [Filter] ${before} → ${after} rows (removed ${before - after} system/private messages)`);

  return filtered;
}

// ─────────────────────────────────────────────────────────────
// STEP 2: EXTRACT - Pull clean text from message_parts JSON
// ─────────────────────────────────────────────────────────────

function extractMessageText(messageParts) {
  try {
    const parts = JSON.parse(messageParts);
    const texts = [];

    for (const part of parts) {
      if (part.text && part.text.content) {
        texts.push(part.text.content);
      } else if (part.email) {
        const content = part.email.content || "";
        const subject = part.email.subject || "";
        texts.push(subject ? `[Email - ${subject}] ${content}` : content);
      }
    }

    return texts.join(" ").trim();
  } catch {
    return null;
  }
}

function extractText(rows) {
  let extracted = 0;
  let failed = 0;

  const result = [];
  for (const row of rows) {
    const text = extractMessageText(row.message_parts || "");
    if (text && text.length > 0) {
      row.clean_text = text;
      result.push(row);
      extracted++;
    } else {
      failed++;
    }
  }

  console.log(`   [Extract] ${extracted} messages extracted, ${failed} empty/failed`);
  return result;
}

// ─────────────────────────────────────────────────────────────
// STEP 3: ANONYMIZE - Replace PII with placeholders
// ─────────────────────────────────────────────────────────────

function anonymizeText(text) {
  if (!text) return text;

  // Email addresses
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[EMAIL]");

  // Phone numbers (international formats)
  text = text.replace(/\+?\d{1,3}[-.\s]?\(?\d{2,4}\)?[-.\s]?\d{3,4}[-.\s]?\d{3,4}/g, "[PHONE]");
  // Standalone 10-digit numbers (Indian mobile)
  text = text.replace(/\b\d{10}\b/g, "[PHONE]");

  // Bank account numbers (with context keywords)
  text = text.replace(
    /(?:account\s*(?:number|no|num|#)?[\s:]*)\d{8,18}/gi,
    (match) => match.replace(/\d{8,18}/, "[ACCOUNT_NUMBER]")
  );

  // Long standalone numbers (likely account numbers)
  text = text.replace(/\b\d{11,18}\b/g, "[ACCOUNT_NUMBER]");

  // IFSC codes (4 letters + 0 + 6 alphanumeric)
  text = text.replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, "[IFSC]");

  // PAN numbers (5 letters + 4 digits + 1 letter)
  text = text.replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[PAN]");

  // Aadhaar numbers (12 digits, with or without spaces)
  text = text.replace(/\b\d{4}\s?\d{4}\s?\d{4}\b/g, "[AADHAAR]");

  // UPI IDs
  text = text.replace(/[a-zA-Z0-9._%+-]+@[a-z]{2,}/g, "[UPI_ID]");

  return text;
}

function anonymizeRows(rows) {
  let piiCounts = { EMAIL: 0, PHONE: 0, ACCOUNT_NUMBER: 0, IFSC: 0, PAN: 0, AADHAAR: 0, UPI_ID: 0 };

  for (const row of rows) {
    const before = row.clean_text;
    row.clean_text = anonymizeText(row.clean_text);

    // Count replacements
    const after = row.clean_text;
    for (const tag of Object.keys(piiCounts)) {
      const regex = new RegExp(`\\[${tag}\\]`, "g");
      const matches = after.match(regex);
      if (matches) piiCounts[tag] += matches.length;
    }
  }

  const total = Object.values(piiCounts).reduce((a, b) => a + b, 0);
  console.log(`   [Anonymize] ${total} PII items replaced:`);
  for (const [tag, count] of Object.entries(piiCounts)) {
    if (count > 0) console.log(`     ${tag}: ${count}`);
  }

  return rows;
}

// ─────────────────────────────────────────────────────────────
// STEP 4: GROUP - Build conversation threads
// ─────────────────────────────────────────────────────────────

function buildConversations(rows) {
  // Group by conversation_id
  const groups = {};
  for (const row of rows) {
    const id = row.conversation_id;
    if (!groups[id]) groups[id] = [];
    groups[id].push(row);
  }

  const conversations = [];
  let skipped = 0;

  for (const [convId, messages] of Object.entries(groups)) {
    // Sort by timestamp
    messages.sort((a, b) => new Date(a.created_time) - new Date(b.created_time));

    // Build dialogue turns (merge consecutive same-role messages)
    const turns = [];
    for (const msg of messages) {
      const role = msg.actor_type === "user" ? "Customer" : "Agent";
      const text = msg.clean_text.trim();
      if (!text) continue;

      if (turns.length > 0 && turns[turns.length - 1].role === role) {
        turns[turns.length - 1].text += `\n${text}`;
      } else {
        turns.push({ role, text });
      }
    }

    // Need at least 1 customer + 1 agent message
    const hasCustomer = turns.some((t) => t.role === "Customer");
    const hasAgent = turns.some((t) => t.role === "Agent");

    if (!hasCustomer || !hasAgent || turns.length < 2) {
      skipped++;
      continue;
    }

    // Build formatted dialogue
    const dialogue = turns.map((t) => `${t.role}: ${t.text}`).join("\n");
    const firstCustomerMsg = turns.find((t) => t.role === "Customer")?.text || "";

    conversations.push({
      id: convId,
      metadata: {
        date: messages[0].created_time?.slice(0, 10) || "",
        channel: messages[0].channel_name || "",
        num_turns: turns.length,
        first_query: firstCustomerMsg.slice(0, 200),
      },
      text: dialogue,
    });
  }

  console.log(`   [Group] ${conversations.length} conversations built, ${skipped} skipped (no real exchange)`);
  return conversations;
}

// ─────────────────────────────────────────────────────────────
// STEP 5: MERGE - Combine with existing data, deduplicate
// ─────────────────────────────────────────────────────────────

function loadExistingData(jsonlPath) {
  if (!fs.existsSync(jsonlPath)) return [];

  const lines = fs.readFileSync(jsonlPath, "utf-8").trim().split("\n");
  return lines.filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function mergeConversations(existing, newConvs) {
  const existingIds = new Set(existing.map((c) => c.id));
  let added = 0;
  let duplicates = 0;

  for (const conv of newConvs) {
    if (existingIds.has(conv.id)) {
      duplicates++;
    } else {
      existing.push(conv);
      existingIds.add(conv.id);
      added++;
    }
  }

  console.log(`   [Merge] ${added} new conversations added, ${duplicates} duplicates skipped`);
  return existing;
}

function saveJSONL(conversations, outputPath) {
  const lines = conversations.map((c) => JSON.stringify(c));
  fs.writeFileSync(outputPath, lines.join("\n") + "\n");
  console.log(`   [Save] ${conversations.length} conversations → ${outputPath}`);
}

// ─────────────────────────────────────────────────────────────
// READ CSV (handles plain CSV or ZIP-wrapped CSV from Freshchat)
// ─────────────────────────────────────────────────────────────

function readCSVContent(filePath) {
  const buf = fs.readFileSync(filePath);
  // Freshchat returns exports as ZIP; detect PK magic
  if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) {
    return execFileSync("unzip", ["-p", filePath], {
      encoding: "utf-8",
      maxBuffer: 50 * 1024 * 1024,
    });
  }
  return buf.toString("utf-8");
}

// ─────────────────────────────────────────────────────────────
// MAIN PIPELINE
// ─────────────────────────────────────────────────────────────

function processCSV(filePath) {
  console.log(`\n📄 Processing: ${path.basename(filePath)}`);

  const content = readCSVContent(filePath);
  let rows = parseCSV(content);
  console.log(`   Raw rows: ${rows.length}`);

  if (rows.length === 0) {
    console.log("   ⚠️  Empty file, skipping.");
    return [];
  }

  // Step 1: Filter
  rows = filterRows(rows);

  // Step 2: Extract text
  rows = extractText(rows);

  // Step 3: Anonymize
  rows = anonymizeRows(rows);

  // Step 4: Build conversations
  const conversations = buildConversations(rows);

  return conversations;
}

function main() {
  const args = process.argv.slice(2);
  const dataDir = path.join(__dirname, "data");
  const rawDir = path.join(dataDir, "raw");
  const outputPath = path.join(dataDir, "freshchat_rag_chunks.jsonl");
  const backupDir = path.join(dataDir, "backups");

  console.log("=".repeat(50));
  console.log("  CROBO DATA PIPELINE");
  console.log("  Freshchat CSV → RAG-ready JSONL");
  console.log("=".repeat(50));

  // Determine which files to process
  let csvFiles = [];

  if (args.length > 0) {
    // Process specific files passed as arguments
    for (const arg of args) {
      const filePath = path.resolve(arg);
      if (fs.existsSync(filePath)) {
        csvFiles.push(filePath);
      } else {
        console.log(`⚠️  File not found: ${arg}`);
      }
    }
  } else {
    // Process all CSVs in data/raw/
    if (!fs.existsSync(rawDir)) {
      fs.mkdirSync(rawDir, { recursive: true });
      console.log(`\n📁 Created ${rawDir}`);
      console.log(`   Drop your Freshchat CSV exports there and run again.`);
      console.log(`\n   Or pass files directly:`);
      console.log(`   node pipeline.js /path/to/export.csv\n`);
      return;
    }

    csvFiles = fs
      .readdirSync(rawDir)
      .filter((f) => f.endsWith(".csv"))
      .map((f) => path.join(rawDir, f));

    if (csvFiles.length === 0) {
      console.log(`\n⚠️  No CSV files found in ${rawDir}`);
      console.log(`   Drop your Freshchat CSV exports there and run again.`);
      console.log(`\n   Or pass files directly:`);
      console.log(`   node pipeline.js /path/to/export.csv\n`);
      return;
    }
  }

  console.log(`\nFound ${csvFiles.length} CSV file(s) to process`);

  // Process all CSVs
  let allNewConversations = [];
  for (const file of csvFiles) {
    const convs = processCSV(file);
    allNewConversations = allNewConversations.concat(convs);
  }

  // Deduplicate within new data
  const seen = new Set();
  allNewConversations = allNewConversations.filter((c) => {
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });

  console.log(`\n${"─".repeat(50)}`);
  console.log(`Total new conversations: ${allNewConversations.length}`);

  // Backup existing data
  const existing = loadExistingData(outputPath);
  if (existing.length > 0) {
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, `backup_${Date.now()}.jsonl`);
    saveJSONL(existing, backupPath);
    console.log(`   [Backup] Existing data backed up (${existing.length} conversations)`);
  }

  // Merge
  const merged = mergeConversations(existing, allNewConversations);

  // Save
  saveJSONL(merged, outputPath);

  // Delete processed CSV files
  for (const filePath of csvFiles) {
    try {
      fs.unlinkSync(filePath);
      console.log(`   [Delete] ${path.basename(filePath)}`);
    } catch (err) {
      console.warn(`   ⚠️  Could not delete ${path.basename(filePath)}: ${err.message}`);
    }
  }

  console.log(`\n${"=".repeat(50)}`);
  console.log(`✅ DONE`);
  console.log(`   Total conversations: ${merged.length}`);
  console.log(`   Output: ${outputPath}`);
  console.log(`\n   Restart the chatbot server to load new data.`);
  console.log(`${"=".repeat(50)}\n`);
}

main();
