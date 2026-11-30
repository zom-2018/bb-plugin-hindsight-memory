// Heuristic guard against writing credentials into shared memory.
// It catches common token shapes only. It is not a complete secret scanner.

const SECRET_PATTERNS: Array<[label: string, pattern: RegExp]> = [
  ["api-key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["aws-access-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["bearer-token", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  // A browser cookie export (a JSON array of {domain, httpOnly, name, value, ...}).
  ["cookie-export", /"(?:httpOnly|hostOnly|sameSite)"\s*:[^\]]{0,600}?"value"\s*:\s*"[^"\s]{12,}"/],
  ["cookie-export", /"value"\s*:\s*"[^"\s]{12,}"[^\]]{0,600}?"(?:httpOnly|hostOnly|sameSite)"\s*:/],
  ["cookie-header", /\b(?:set-)?cookie:\s*[^=\s;]+=[^;\s]{12,}/i],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/],
];

/** Returns the label of the first matching pattern, or null. Never returns the matched text. */
export function findSecretLike(text: string): string | null {
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}
