/**
 * Terminal Chat Interface
 * Run: npm run cli
 */

require("dotenv").config();
const readline = require("readline");
const CroboBot = require("./chatbot");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

console.log("=".repeat(50));
console.log("  CROBO SUPPORT CHATBOT");
console.log("  Type 'quit' to exit | 'reset' to clear history");
console.log("  Type 'debug <query>' to see retrieval results");
console.log("=".repeat(50) + "\n");

const bot = new CroboBot("data/freshchat_rag_chunks.jsonl");
let history = [];

console.log();

function prompt() {
  rl.question("You: ", async (input) => {
    const text = input.trim();

    if (!text) return prompt();

    if (text.toLowerCase() === "quit") {
      console.log("Bye!");
      rl.close();
      return;
    }

    if (text.toLowerCase() === "reset") {
      history = [];
      console.log("🔄 Conversation reset.\n");
      return prompt();
    }

    if (text.toLowerCase().startsWith("debug ")) {
      const query = text.slice(6);
      const results = bot.getRetrievalDebug(query);
      console.log(`\n📊 Retrieval for: "${query}"`);
      results.forEach((r, i) => {
        console.log(`   ${i + 1}. [score: ${r.score.toFixed(2)}] (${r.turns} turns) ${r.firstQuery}...`);
      });
      console.log();
      return prompt();
    }

    try {
      const result = await bot.chat(text, history);

      // Update history
      history.push({ role: "user", content: text });
      history.push({ role: "assistant", content: result.response });

      console.log(`\n🤖 Bot: ${result.response}`);
      console.log(
        `   [intent: ${result.intent} | retrieved: ${result.retrievedCount} | score: ${result.topScore.toFixed(2)}${
          result.needsAccountLookup ? " | 🔑 account lookup" : ""
        }]`
      );
      console.log();
    } catch (err) {
      console.error("Error:", err.message);
      console.log();
    }

    prompt();
  });
}

prompt();
