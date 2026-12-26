// Heuristic for credentials crossing the shared memory boundary, not a complete secret scanner.

const SECRET_PATTERNS: Array<[label: string, pattern: RegExp]> = [
  ["totp-seed", /\botpauth:\/\/|\b[A-Z2-7]{32,64}={0,6}\b|^\s*[`"']?[A-Z2-7]{16,31}={0,6}[`"']?\s*$/m],
  ["totp-seed", /(?:\b(?:totp|2fa|otp)[_ -]*(?:seed|secret|key)?|секрет(?:ный ключ)?\s+2FA)[ \t]*[:=][ \t]*[`"']?[a-z2-7]{16,}/i],
  ["password", /(?:\b(?:[a-z0-9]+[_-])*(?:password|passwd|passphrase)|пароль)(?:[ \t]+[^\r\n:=`]{0,80})?[ \t]*[:=][ \t]*(?:[`"'][^`"'\s]{6,}[`"']|(?=[^\s`"']*[\d!@#$%^&*_+~./-])[^\s`"']{8,})/iu],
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

/** A secret-looking variable written with its value: NAME=abc. NAME=$VAR, NAME=$(cmd) and NAME=<placeholder> are fine. */
export function hasEnvValue(text: string): boolean {
  return /\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS)[A-Z0-9_]*=["']?(?![$<{*.…"'\s])\S{4,}/.test(text);
}
