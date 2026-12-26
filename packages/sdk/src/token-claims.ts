/**
 * What a token lets its holder do. A provider with short-lived tokens gives out new ones all the
 * time; when their claims match, nothing changed for the session. A token that is no JWT cannot be
 * compared, and gives null.
 */

/** Claims that move with every new token. `fva` is Clerk's age of the last sign-in, in minutes. */
const VOLATILE_CLAIMS = new Set(["iat", "exp", "nbf", "jti", "fva"]);

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Not every runtime of this SDK has `Buffer` or `atob`. */
function base64UrlDecode(segment: string): string | null {
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  let bits = 0;
  let bitCount = 0;
  let bytes = "";
  const paddingStart = base64.indexOf("=");
  if (paddingStart !== -1 && /[^=]/.test(base64.slice(paddingStart))) {
    return null;
  }
  for (const char of base64) {
    if (char === "=") break;
    const value = BASE64_ALPHABET.indexOf(char);
    if (value === -1) return null;
    bits = (bits << 6) | value;
    bitCount += 6;
    if (bitCount >= 8) {
      bitCount -= 8;
      bytes += String.fromCharCode((bits >> bitCount) & 0xff);
    }
  }
  try {
    // The bytes are UTF-8.
    return decodeURIComponent(escape(bytes));
  } catch {
    return null;
  }
}

function canonicalize(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function _authorizationClaims(
  token: string,
): Record<string, unknown> | null {
  const segments = token.split(".");
  if (segments.length !== 3) return null;
  const decoded = base64UrlDecode(segments[1]!);
  if (decoded === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    return null;
  }
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(payload as Record<string, unknown>).filter(
      ([claim]) => !VOLATILE_CLAIMS.has(claim),
    ),
  );
}

/** Names only: a claim can identify a person, and this goes to the log. */
export function _differingClaimNames(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): string[] {
  const names = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...names]
    .filter((name) => canonicalize(previous[name]) !== canonicalize(next[name]))
    .sort();
}
