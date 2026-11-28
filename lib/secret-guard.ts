// Heuristic guard against writing credentials into shared memory.
// It catches common token shapes only. It is not a complete secret scanner.

const SECRET_PATTERNS: Array<[label: string, pattern: RegExp]> = [
  ["api-key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
];

/** Returns the label of the first matching pattern, or null. Never returns the matched text. */
export function findSecretLike(text: string): string | null {
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}
