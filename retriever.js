/**
 * RAG Retriever - TF-IDF based conversation search
 * Uses the 'natural' NLP library for TF-IDF indexing
 */

const natural = require("natural");
const fs = require("fs");
const path = require("path");

class RAGRetriever {
  constructor() {
    this.conversations = [];
    this.tfidf = new natural.TfIdf();
  }

  /** Load from an array of chunk objects (from DB or any source). */
  loadFromChunks(chunks) {
    this.conversations = [];
    this.tfidf = new natural.TfIdf();
    for (const conv of chunks) {
      this._addToIndex(conv);
    }
    console.log(`✅ Loaded ${this.conversations.length} conversations into TF-IDF index`);
  }

  /** Read chunks from a JSONL file without building the index. */
  readFromFile(dataPath) {
    const filePath = path.resolve(dataPath);
    const lines = fs.readFileSync(filePath, "utf-8").trim().split("\n");
    return lines.map(l => JSON.parse(l));
  }

  /** Seed from the JSONL file (used when DB is empty on first run). */
  loadFromFile(dataPath) {
    const chunks = this.readFromFile(dataPath);
    this.loadFromChunks(chunks);
    return chunks;
  }

  /** Add a single new chunk to the live index (no restart needed). */
  addChunk(conv) {
    this._addToIndex(conv);
  }

  _addToIndex(conv) {
    this.conversations.push(conv);
    const firstQuery = conv.metadata?.first_query || "";
    const fullText = conv.text || "";
    // Weight the first query higher by repeating it
    this.tfidf.addDocument(`${firstQuery} ${firstQuery} ${fullText}`);
  }

  retrieve(query, topK = 5, minScore = 0.1) {
    const scores = [];

    this.tfidf.tfidfs(query, (docIndex, measure) => {
      if (measure > minScore) {
        scores.push({ index: docIndex, score: measure });
      }
    });

    scores.sort((a, b) => b.score - a.score);
    const topResults = scores.slice(0, topK);

    return topResults.map((s) => ({
      score: s.score,
      conversation: this.conversations[s.index],
    }));
  }
}

module.exports = RAGRetriever;
