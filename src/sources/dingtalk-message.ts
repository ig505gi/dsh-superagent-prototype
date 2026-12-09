/** Defensive parsing of DingTalk message and quote variants, restricted to text and picture parts. */
import type { DingtalkReplyMeta } from '../core/model.ts'
import type { DingtalkPicture, PictureResult } from './dingtalk-media.ts'

type Part = string | DingtalkPicture
type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
const string = (...values: unknown[]): string | undefined => values.find((value): value is string => typeof value === 'string' && !!value.trim())
const picture = (content: ObjectValue, source: DingtalkPicture['source']): DingtalkPicture =>
  ({ downloadCode: string(content.downloadCode, content.pictureDownloadCode), source })
const MAX_NESTING = 16, MAX_NODES = 64, MAX_JSON_BYTES = 32 * 1024, MAX_QUOTE_CHARS = 2_000
const oversized = (value: string): boolean => value.length > MAX_JSON_BYTES || Buffer.byteLength(value) > MAX_JSON_BYTES
const REDACTED_QUOTE = '[引用内容包含敏感字段，已省略]'
const sensitiveField = (key: string): boolean =>
  /downloadcode|url|uri(?:$|text|content|value)|href|link|token|secret|password|passwd|credential|authorization|webhook|cookie|signature|(?:api|app|private|access|client|signing)key/i.test(key.replace(/[_.-]/g, ''))
function sensitiveUrl(value: string): boolean {
  if (/[?@#]/.test(value)) return true
  try {
    const url = new URL(value), segments = value.split(/[\\/]/).slice(3)
    // Inspect the original path, since URL normalization can discard dot segments.
    const path = decodeURIComponent('/' + segments.join('/'))
    return /[?@#]|webhook|\/hooks?(?:\/|$)|\/robot\/send|\/(?:token|credential|signature)(?:\/|$)/i.test(`${url.hostname}${path}`)
      || segments.some(segment => segment.length >= 24)
  } catch { return true }
}
function sanitizeQuoteText(text: string): string {
  if (oversized(text) || /download[\s_.-]*code|session[\s_.-]*webhook|access[\s_.-]*token|\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(text)) return REDACTED_QUOTE
  // Omit the entire text when a sensitive assignment appears, including in escaped JSON.
  for (const [, key] of text.matchAll(/(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)[\\`'"*]*\s*[:=：]/g)) {
    if (sensitiveField(key!)) return REDACTED_QUOTE
  }
  // Omit standalone links, signed URLs, webhook endpoints and opaque credential paths.
  const trimmed = text.trim()
  return text.replace(/https?:\/\/[^\s<>"'`]+/gi, url => trimmed === url || sensitiveUrl(url) ? REDACTED_QUOTE : url)
}
export const quoteText = (text: string): string => sanitizeQuoteText(text).slice(0, MAX_QUOTE_CHARS)

/** Older callbacks can serialize content as JSON or send plain text. */
function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (oversized(value)) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (typeof parsed === 'string' || parsed && typeof parsed === 'object') return parsed
  } catch { /* Plain or malformed text must still pass through quoteText. */ }
  return value
}
function richTextItems(...values: unknown[]): unknown[] | undefined {
  let empty: unknown[] | undefined
  for (const value of values) {
    const data = decoded(value), items = Array.isArray(data) ? data : decoded(object(data).richText)
    if (!Array.isArray(items)) continue
    if (items.length) return items
    empty = items
  }
  return empty
}

// Only known protocol field names and the count of other keys may reach diagnostics.
const MAX_UNKNOWN_PARTS = 20, MAX_SHAPE_KEYS = 256
const SHAPE_KEYS = new Set(['msgtype', 'msgType', 'msgId', 'messageId', 'senderNick', 'senderName', 'createdAt', 'createAt',
  'text', 'content', 'richText', 'type', 'isReplyMsg', 'repliedMsg', 'downloadCode', 'pictureDownloadCode',
  'markdown', 'title', 'summary', 'interactiveCard', 'cardData', 'cardParamMap', 'cardContent', 'header', 'body'])
function shape(value: unknown) {
  const input = object(value), known = [...SHAPE_KEYS].filter(key => Object.prototype.propertyIsEnumerable.call(input, key))
  const fields = known.map(key => {
    const entry = input[key]
    return [key, entry === null ? 'null' : Array.isArray(entry) ? 'array' : typeof entry]
  })
  let scanned = 0, other = 0, otherCapped = false
  for (const key in input) {
    if (scanned === MAX_SHAPE_KEYS) { otherCapped = true; break }
    scanned++
    if (Object.hasOwn(input, key) && !SHAPE_KEYS.has(key)) other++
  }
  return { ...Object.fromEntries(fields), other, ...(otherCapped ? { otherCapped: true } : {}) }
}
function unknownShape(kind: 'message' | 'reply', value: unknown, unknownParts?: readonly unknown[]): void {
  const input = object(decoded(value)), content = decoded(input.content), text = decoded(input.text)
  const items = unknownParts?.length ? unknownParts : richTextItems(content, input.richText) ?? []
  console.debug(`DingTalk unsupported ${kind} structure`, { root: shape(input), content: shape(content), text: shape(text),
    ...(items.length ? { richText: items.slice(0, MAX_UNKNOWN_PARTS).map(shape) } : {}) })
}

function richText(items: readonly unknown[], source: DingtalkPicture['source'], unknownParts: unknown[], depth = 0,
  remaining = { nodes: MAX_NODES, chars: MAX_QUOTE_CHARS }): Part[] {
  const result: Part[] = []
  for (let index = 0; index < items.length && remaining.nodes > 0; index++) {
    const item = items[index]
    remaining.nodes--
    const part = object(item)
    const codes = [part.downloadCode, part.pictureDownloadCode], hasPicture = part.type === 'picture' || !!string(...codes)
    const credentials = source === 'reply' ? [...codes, part.sessionWebhook, part.accessToken, part.access_token] : codes
    // Apply the same cleanup to both caption variants, including reflected credential values.
    const caption = (value: unknown): string | undefined => {
      if (typeof value !== 'string') return undefined
      if (source === 'message' && !hasPicture) return value
      if (source === 'reply' && !remaining.chars) return ''
      const cleaned = sanitizeQuoteText(value)
      if (cleaned.trim() === REDACTED_QUOTE || credentials.some(credential => typeof credential === 'string'
        && !!credential.trim() && value.includes(credential))) return hasPicture ? undefined : REDACTED_QUOTE
      return cleaned
    }
    const text = caption(part.text), content = caption(part.content)
    const written = string(text, content) ?? text ?? content
    const parts: Part[] = []
    if (written !== undefined) {
      const extracted = source === 'reply' ? written.slice(0, remaining.chars) : written
      if (source === 'reply') remaining.chars -= extracted.length
      parts.push(extracted)
    }
    if (hasPicture) parts.push(picture(part, source))
    if (depth < MAX_NESTING && remaining.nodes > 0) {
      const nested = richTextItems(part.richText)
      if (nested) parts.push(...richText(nested, source, unknownParts, depth + 1, remaining))
    }
    if (!parts.length && unknownParts.length < MAX_UNKNOWN_PARTS) unknownParts.push(item)
    result.push(...parts)
  }
  return result
}
export function parseDingtalkBody(input: unknown): Part[] | undefined {
  const value = object(input), body = decoded(value.content), text = object(value.text)
  const type = string(value.msgtype, value.msgType)?.toLowerCase()
  if (type === 'text') return [typeof text.content === 'string' ? text.content : '']
  if (type === 'picture') return [picture(object(body), 'message')]
  if (type === 'richtext') {
    const items = richTextItems(body, value.richText)
    if (items) {
      const unknownParts: unknown[] = [], parts = richText(items, 'message', unknownParts)
      if (unknownParts.length) unknownShape('message', input, unknownParts)
      return parts
    }
  }
  unknownShape('message', input)
}

/** Cards can contain serialized parameter maps. Only traverse containers and readable text fields. */
function cardText(value: unknown): string {
  const seen = new Set<string>()
  let remaining = MAX_NODES - 1, text = ''
  function visit(value: unknown, depth: number): void {
    if (depth > MAX_NESTING || !remaining || text.length >= MAX_QUOTE_CHARS) return
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length && remaining > 0 && text.length < MAX_QUOTE_CHARS; index++) {
        remaining--
        visit(value[index], depth + 1)
      }
      return
    }
    const fields = object(value)
    for (const key in fields) {
      if (!remaining || text.length >= MAX_QUOTE_CHARS) break
      remaining--
      if (!Object.hasOwn(fields, key) || sensitiveField(key)) continue
      const container = /^(?:interactiveCard|cardData|cardParamMap)$/i.test(key)
      if (!container && !/(?:title|text|markdown|summary|content|body|description|message|label)$/i.test(key)) continue
      const raw = fields[key]
      let data = decoded(raw)
      // Check pasted JSON in text fields before traversing it, retaining serialized card containers.
      if (!container && typeof raw === 'string' && data && typeof data === 'object'
        && !/^(?:content|cardContent)$/i.test(key) && sanitizeQuoteText(raw) === REDACTED_QUOTE) data = REDACTED_QUOTE
      if (!container && typeof data === 'string') {
        const written = quoteText(data.trim())
        if (!written || seen.has(written)) continue
        seen.add(written)
        text += `${text ? '\n' : ''}${written}`.slice(0, MAX_QUOTE_CHARS - text.length)
      } else visit(data, depth + 1)
    }
  }
  visit(value, 0)
  return text
}

function timestamp(value: unknown): string | undefined {
  const time = typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value) ? Number(value)
    : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && time >= 0 && time <= 8.64e15 ? new Date(time).toISOString() : undefined
}
interface Quote { meta: DingtalkReplyMeta; parts: Part[] }
function parseQuote(raw: unknown): Quote | undefined {
  const reply = object(decoded(raw)), text = object(reply.text), body = decoded(reply.content)
  const content = object(body)
  const meta: DingtalkReplyMeta = {}
  const messageId = string(reply.msgId, reply.messageId), senderName = string(reply.senderNick, reply.senderName)
  const at = timestamp(reply.createdAt ?? reply.createAt), msgType = string(reply.msgType, reply.msgtype)
  if (messageId) meta.messageId = messageId
  if (senderName) meta.senderName = senderName
  if (at) meta.at = at
  if (msgType) meta.msgType = msgType
  const type = msgType?.toLowerCase()
  let parts: Part[] = []
  const unknownParts: unknown[] = []
  if (!type || ['text', 'picture', 'richtext'].includes(type)) {
    const items = richTextItems(body, reply.richText)
    if (items) parts = richText(items, 'reply', unknownParts)
    else if (type === 'picture' || string(content.downloadCode, content.pictureDownloadCode)) parts = [picture(content, 'reply')]
    else {
      const written = string(content.text, content.content, text.content, reply.text, body)
      if (written) parts = [quoteText(written)]
    }
  } else if (type === 'markdown' || type === 'interactivecard') {
    const written = cardText(reply)
    if (written) parts = [written]
  }
  if (!parts.length || unknownParts.length) unknownShape('reply', reply, unknownParts)
  return parts.length || Object.keys(meta).length ? { meta, parts } : undefined
}
export function parseDingtalkReply(input: unknown): Quote | undefined {
  const value = object(input)
  const containers = [object(value.text), value, object(decoded(value.content)), object(decoded(value.richText))]
  const replies = containers.map(container => container.repliedMsg).filter(raw => raw !== undefined && raw !== null)
  const hasQuote = replies.length > 0 || containers.some(container => container.isReplyMsg === true)
  let metadata: Quote | undefined
  for (const raw of replies) {
    const quote = parseQuote(raw)
    if (quote?.parts.length) return quote
    metadata ??= quote
  }
  if (hasQuote && !replies.length) unknownShape('reply', input)
  return metadata ?? (hasQuote ? { meta: {}, parts: [] } : undefined)
}

export const picturesOf = (parts: readonly Part[]): DingtalkPicture[] => parts.filter((part): part is DingtalkPicture => typeof part !== 'string')
export function renderDingtalkParts(parts: readonly Part[], results?: ReadonlyMap<DingtalkPicture, PictureResult>): string {
  return parts.map(part => typeof part === 'string' ? part : results && !('image' in (results.get(part) ?? {})) ? '[图片下载失败]' : '[图片]').join('').trim()
}

/** DingTalk normally removes the mention from text.content; also handle explicitly supplied bot identifiers and nicknames. */
export function stripBotMention(text: string, names: readonly (string | undefined)[]): string {
  const trimmed = text.trim()
  for (const name of names.filter((name): name is string => !!name).sort((a, b) => b.length - a.length)) {
    const prefix = `@${name}`
    if (trimmed.startsWith(prefix)) return /[A-Za-z0-9_-]/.test(trimmed[prefix.length] ?? '') ? trimmed : trimmed.slice(prefix.length).trimStart()
  }
  return trimmed.replace(/^@(?=\s|\[|$)\s*/, '').trim()
}
