/**
 * Intent Router - Detects query intent and account lookup needs
 */

class IntentRouter {
  static ACCOUNT_KEYWORDS = [
    "my transaction", "my transfer", "my kyc", "my account",
    "my money", "my refund", "my payment", "my order",
    "where is my", "status of my", "check my", "track my",
  ];

  static needsAccountLookup(message) {
    const lower = message.toLowerCase();
    return IntentRouter.ACCOUNT_KEYWORDS.some((kw) => lower.includes(kw));
  }

  static detectIntent(message) {
    const lower = message.toLowerCase();

    if (["kyc", "verification", "verify", "identity"].some((w) => lower.includes(w))) {
      return "kyc_issue";
    }
    if (["pending", "failed", "transaction", "transfer", "stuck"].some((w) => lower.includes(w))) {
      return "transaction_issue";
    }
    if (["refund", "money back", "cancel"].some((w) => lower.includes(w))) {
      return "refund_request";
    }
    if (["login", "log in", "password", "otp", "cannot access"].some((w) => lower.includes(w))) {
      return "login_issue";
    }
    if (["bank", "beneficiary", "account number", "ifsc", "add"].some((w) => lower.includes(w))) {
      return "bank_setup";
    }
    return "general_inquiry";
  }
}

module.exports = IntentRouter;
