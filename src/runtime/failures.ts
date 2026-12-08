/** Safe internal failure categories; provider diagnostics never leave this classifier. */
const AUTH = /\b(?:401|403)\b|unauthori[sz]ed|unauthenticated|authentication failed|invalid api key|permission denied/i
const PASSING = /\b(?:408|429|50[0-4])\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|socket hang up|fetch failed|network error|overloaded|rate limit/i

/** Carries only the adapter's own retry decision alongside a fixed public diagnostic. */
export class ManagedProviderError extends Error {
  constructor(readonly retryable: boolean) {
    super('The managed provider failed. Inspect the original Paseo conversation.')
    this.name = 'ManagedProviderError'
  }
}

export function safeProviderFailure(diagnostic: unknown): ManagedProviderError {
  const text = typeof diagnostic === 'string' ? diagnostic.slice(0, 16_384) : ''
  return new ManagedProviderError(!AUTH.test(text) && PASSING.test(text))
}

/** Only explicit image/input rejections permit a second, text-only send of the same delivery. */
export function imageDeliveryRejected(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { name, message } = error
  const { code, status } = error as Error & { code?: string; status?: number }
  if (/connection|timeout|authentication|protocol/i.test(name) || /DAEMON_CONNECTION|ECONN|ETIMEDOUT|EPIPE|UND_ERR/i.test(code ?? '')
    || PASSING.test(message) || AUTH.test(message) || /timed?\s*out|timeout|disconnect|connection (?:lost|closed|reset|refused|unavailable|failed)|transport|socket (?:hang up|closed)/i.test(message)
    || typeof status === 'number' && (status === 408 || status === 429 || status >= 500)) return false
  if (status === 413 || code === 'PAYLOAD_TOO_LARGE' || /(?:^|\bHTTP\s+|\bstatus(?: code)?\s*[:=]?\s*)413\b/i.test(message)) return true
  return /\b(?:does not|doesn't|do not|cannot) support (?:\w+ )?(?:images?|vision|multimodal)\b/i.test(message)
    || /\b(?:images?(?: input| attachments?| formats?)?|vision|multimodal input) (?:is |are )?(?:not supported|unsupported|not accepted|not allowed)\b/i.test(message)
    || /\b(?:unsupported|invalid) (?:image (?:input|format|type|data|mime(?: type)?)|image\b|mime type\b)/i.test(message)
    || /\b(?:image(?: data| size)?|payload|request(?: body| entity| size)?|message body) (?:is |was )?(?:too (?:large|big)|exceeds? (?:the )?(?:maximum|limit|allowed size)|size limit exceeded)\b/i.test(message)
}
