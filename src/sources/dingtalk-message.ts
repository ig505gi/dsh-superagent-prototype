/** Defensive parsing of DingTalk message and quote variants, restricted to text and picture parts. */
import type { DingtalkReplyMeta } from '../core/model.ts'
import type { DingtalkPicture, PictureResult } from './dingtalk-media.ts'

type Part = string | DingtalkPicture
type ObjectValue = Record<string, unknown>
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {}
const string = (...values: unknown[]): string | undefined => values.find((value): value is string => typeof value === 'string' && !!value.trim())
const picture = (content: ObjectValue, source: DingtalkPicture['source']): DingtalkPicture =>
  ({ downloadCode: string(content.downloadCode, content.pictureDownloadCode), source })
const quoteText = (text: string): string => /downloadcode/i.test(text) ? '[引用内容包含敏感字段，已省略]' : text

// Only schema keys and counts of other keys are logged, even when an unexpected payload contains arbitrary field names.
const SHAPE_KEYS = new Set(['msgtype', 'msgType', 'msgId', 'messageId', 'senderNick', 'senderName', 'createdAt', 'createAt',
  'text', 'content', 'richText', 'type', 'isReplyMsg', 'repliedMsg', 'downloadCode', 'pictureDownloadCode'])
const shape = (value: unknown) => {
  const keys = Object.keys(object(value)), known = keys.filter(key => SHAPE_KEYS.has(key))
  return { keys: known, other: keys.length - known.length }
}
function unknownShape(kind: 'message' | 'reply', value: unknown): void {
  const input = object(value)
  console.debug(`DingTalk unsupported ${kind} structure`, { root: shape(input), content: shape(input.content), text: shape(input.text) })
}

function richText(value: unknown, source: DingtalkPicture['source']): Part[] {
  if (!Array.isArray(value)) return []
  return value.flatMap<Part>(item => {
    const part = object(item)
    const parts: Part[] = typeof part.text === 'string' ? [source === 'reply' ? quoteText(part.text) : part.text] : []
    if (part.type === 'picture' || string(part.downloadCode, part.pictureDownloadCode)) parts.push(picture(part, source))
    return parts
  })
}
export function parseDingtalkBody(input: unknown): Part[] | undefined {
  const value = object(input), content = object(value.content), text = object(value.text)
  if (value.msgtype === 'text') return [typeof text.content === 'string' ? text.content : '']
  if (value.msgtype === 'picture') return [picture(content, 'message')]
  if (value.msgtype === 'richText' && Array.isArray(content.richText)) return richText(content.richText, 'message')
  unknownShape('message', input)
}

function timestamp(value: unknown): string | undefined {
  const time = typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value) ? Number(value)
    : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && time >= 0 && time <= 8.64e15 ? new Date(time).toISOString() : undefined
}
interface Quote { meta: DingtalkReplyMeta; parts: Part[] }
function parseQuote(raw: unknown): Quote | undefined {
  let value = raw
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return }
  }
  const reply = object(value), text = object(reply.text)
  let body = reply.content
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body) as unknown
      if (typeof parsed === 'string' || parsed && typeof parsed === 'object') body = parsed
    } catch { /* Older text quotes may use plain strings. */ }
  }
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
  if (!type || ['text', 'picture', 'richtext'].includes(type)) {
    if (Array.isArray(content.richText)) parts = richText(content.richText, 'reply')
    else if (Array.isArray(body)) parts = richText(body, 'reply')
    else if (type === 'picture' || string(content.downloadCode, content.pictureDownloadCode)) parts = [picture(content, 'reply')]
    else {
      const written = string(content.text, content.content, text.content, body)
      if (written) parts = [quoteText(written)]
    }
  }
  return parts.length || Object.keys(meta).length ? { meta, parts } : undefined
}
export function parseDingtalkReply(input: unknown): Quote | undefined {
  const value = object(input), text = object(value.text), content = object(value.content)
  let metadata: Quote | undefined
  let hasQuote = text.isReplyMsg === true || value.isReplyMsg === true || content.isReplyMsg === true
  for (const raw of [text.repliedMsg, value.repliedMsg, content.repliedMsg]) {
    if (raw === undefined || raw === null) continue
    hasQuote = true
    const quote = parseQuote(raw)
    if (quote?.parts.length) return quote
    metadata ??= quote
    unknownShape('reply', raw)
  }
  if (text.isReplyMsg === true && !text.repliedMsg && !value.repliedMsg && !content.repliedMsg) unknownShape('reply', input)
  return metadata ?? (hasQuote ? { meta: {}, parts: [] } : undefined)
}

export const picturesOf = (parts: readonly Part[]): DingtalkPicture[] => parts.filter((part): part is DingtalkPicture => typeof part !== 'string')
export function renderDingtalkParts(parts: readonly Part[], results?: ReadonlyMap<DingtalkPicture, PictureResult>): string {
  return parts.map(part => typeof part === 'string' ? part : results && !('image' in (results.get(part) ?? {})) ? '[图片下载失败]' : '[图片]').join('').trim()
}

/** DingTalk normally removes the mention from text.content; also handle explicitly supplied bot identifiers and nicknames. */
export function stripBotMention(text: string, names: readonly (string | undefined)[]): string {
  let trimmed = text.trim()
  for (const name of names.filter((name): name is string => !!name).sort((a, b) => b.length - a.length)) {
    const prefix = `@${name}`
    if (trimmed.startsWith(prefix) && (!trimmed[prefix.length] || /[\s\[]/.test(trimmed[prefix.length]!))) trimmed = trimmed.slice(prefix.length).trimStart()
  }
  return trimmed.replace(/^@(?=\s|\[|$)\s*/, '').trim()
}
