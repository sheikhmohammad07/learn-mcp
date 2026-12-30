// Secret patterns for logs, errors and audit metadata. Tool errors and stack
// traces must never carry a database password, bearer token, confirmation
// state, or webhook signing secret into Cloudflare Logs or a client response.

const CONNECTION_STRING = /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const BEARER_TOKEN = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const WEBHOOK_SECRET = /whsec_[A-Za-z0-9_-]+/g;
const CREDENTIAL_ASSIGNMENT = /((?:password|passwd|secret|token|api[_-]?key|authorization|webhooksecret|requeststate|confirmationtoken)\s*[:=]\s*)([^\s,;"'`)]+)/gi;

/** Scrub known secret shapes from any text before it is logged or returned. */
export function redactSecrets(text: string): string {
  return text
    .replace(CONNECTION_STRING, "$1[redacted]@")
    .replace(BEARER_TOKEN, "$1[redacted]")
    .replace(WEBHOOK_SECRET, "[redacted]")
    .replace(CREDENTIAL_ASSIGNMENT, "$1[redacted]");
}

/**
 * Log one sanitized line. Passing the raw `Error` object would let Node print
 * extra properties and stack frames that contain values we do not control.
 */
export function safeLogError(message: string, error?: unknown): void {
  if (error === undefined) {
    console.error(redactSecrets(message));
    return;
  }
  const detail = error instanceof Error ? error.message : String(error);
  console.error(redactSecrets(`${message}: ${detail}`));
}

export function safeLogWarn(message: string): void {
  console.warn(redactSecrets(message));
}
