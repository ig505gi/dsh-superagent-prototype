/** Map authenticated DingTalk Stream callbacks to human messages and route numbered answers. */
import { z } from 'zod'
import { dingtalkReplyMeta, key, storedImages, threadKey, type DingtalkReplyMeta, type StoredImageRef, type ThreadRef, type Ticket, type Trigger } from '../core/index.ts'
import type { DingtalkConfig } from './dingtalk.ts'
import type { SourceContext } from './host.ts'
import { dingtalkContextMessage } from './dingtalk-context.ts'
import { downloadDingtalkPictures, type DingtalkAccount, type DingtalkLookup, type DingtalkPicture, type PictureResult } from './dingtalk-media.ts'
import { parseDingtalkBody, parseDingtalkReply, picturesOf, renderDingtalkParts, stripBotMention } from './dingtalk-message.ts'

const SOURCE = 'dingtalk'
const GroupMessage = z.object({
  msgId: z.string().min(1), conversationId: z.string().min(1), conversationType: z.literal('2'),
  senderStaffId: z.string().min(1), senderNick: z.string().optional(), robotCode: z.string().min(1),
  createAt: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(0).max(8.64e15)),
  senderId: z.string().optional(), chatbotUserId: z.string().optional(), isInAtList: z.boolean().optional(),
  chatbotNick: z.string().optional(), chatbotName: z.string().optional(), robotNick: z.string().optional(),
  atUsers: z.array(z.object({ dingtalkId: z.string(), name: z.string().optional(), nick: z.string().optional() })).optional(),
})
type Message = z.infer<typeof GroupMessage> & { text: { content: string } }

/** Independent mentions get independent ticket threads, even in a busy group. */
export function dingtalkTrigger(message: Message, thread?: ThreadRef, images: readonly StoredImageRef[] = [], replyTo?: DingtalkReplyMeta): Trigger {
  const id = key(SOURCE, message.conversationId, message.msgId)
  const ref = thread ?? { source: SOURCE, id: `${message.conversationId}:${message.msgId}` }
  const refs = storedImages(images), reply = dingtalkReplyMeta(replyTo)
  return { id, source: SOURCE, threads: [ref], actor: { source: SOURCE, id: message.senderStaffId }, human: true, addressed: 'mention',
    at: new Date(message.createAt).toISOString(), text: message.text.content,
    channel: { source: SOURCE, thread: `${SOURCE}:${message.conversationId}`, address: { conversationId: message.conversationId, robotCode: message.robotCode } },
    meta: { chatId: message.conversationId, messageId: message.msgId, ...(message.senderNick ? { senderName: message.senderNick } : {}),
      ...(refs.length ? { images: refs } : {}), ...(reply ? { replyTo: reply } : {}) } }
}

// Keep the old “工单 <id> <answer>” form for questions already sent by older releases.
// Other mentions of a ticket number, such as a request for its status, go to the dispatcher.
function answerReference(text: string, replyTo?: DingtalkReplyMeta): { prefix?: string } | undefined {
  const explicit = /^(?:回复工单|回答工单|reply\s+ticket)\s*[:：#]?\s*/i.exec(text)
  // The bot's send receipt has no quoted message ID to verify against a pending question. A native quote
  // of a historical message requires the explicit answer command; otherwise preserve an independent mention.
  if (!explicit && replyTo) return undefined
  const command = explicit ?? /^(?:工单|ticket)\s*[:：#]?\s*(?=[a-f\d]{8})/i.exec(text)
  if (!command) return undefined
  const match = /^([a-f\d]{8,32})(?=\s|[:：]|$)([\s\S]*)$/i.exec(text.slice(command[0].length))
  return match && match[2]!.trim().replace(/^[:：]/, '').trim() ? { prefix: match[1]!.toLowerCase() } : {}
}

function pendingQuestion(ctx: SourceContext, message: Message, prefix: string): { ticket: Ticket; thread: ThreadRef } | undefined {
  const matches = ctx.tickets.open().flatMap(ticket => {
    if (!ticket.attention || !ticket.id.startsWith(prefix)) return []
    // Replies sends attention to the person who raised the question, falling back to its origin.
    const asker = ticket.attention.triggerId && ctx.triggers.get(ticket.attention.triggerId)
    const target = asker && asker.channel ? asker : ctx.triggers.get(ticket.origin.triggerId)
    const channel = target?.channel
    if (channel?.source !== SOURCE || channel.address.conversationId !== message.conversationId || channel.address.robotCode !== message.robotCode) return []
    return [{ ticket, thread: target?.threads.find(ref => ref.source === SOURCE) }]
  })
  const match = matches.length === 1 ? matches[0] : undefined
  if (!match?.thread) return undefined
  const thread = ctx.threads.get(threadKey(match.thread))
  return thread?.subscriptions.length === 1 && thread.subscriptions[0] === match.ticket.id && !thread.context?.includes(match.ticket.id)
    ? { ticket: match.ticket, thread: match.thread } : undefined
}

export function pendingThread(ctx: SourceContext, message: Message): ThreadRef | undefined {
  const prefix = answerReference(message.text.content, parseDingtalkReply(message)?.meta)?.prefix
  return prefix ? pendingQuestion(ctx, message, prefix)?.thread : undefined
}

/** Show earlier mentions received by this robot in the same group, in conversation order. */
function conversation(ctx: SourceContext, trigger: Trigger) {
  return ctx.triggers.recentByChannel(trigger, 8).reverse()
    .map(prior => dingtalkContextMessage(prior, ctx.directAnswer(prior)))
}

export interface ReceiveDingtalkOptions { account?: DingtalkAccount; signal?: AbortSignal; lookup?: DingtalkLookup }
export async function receiveDingtalk(ctx: SourceContext, input: unknown, options: ReceiveDingtalkOptions = {}): Promise<void> {
  const header = GroupMessage.safeParse(input)
  if (!header.success) return
  const group = header.data
  if (group.senderId && group.senderId === group.chatbotUserId) return
  const mentioned = group.isInAtList === true || (group.chatbotUserId && group.atUsers?.some(user => user.dingtalkId === group.chatbotUserId))
  if (!mentioned || !ctx.config<DingtalkConfig>(SOURCE)?.groups.some(row => row.id === group.conversationId)) return
  // Redelivered callbacks must not download or store the same attachments again.
  const id = key(SOURCE, group.conversationId, group.msgId), refused = key('dingtalk-answer-refused', id)
  if (ctx.triggers.get(id) || ctx.receipt(refused)) return
  let parts = parseDingtalkBody(input)
  if (!parts) return
  const quote = parseDingtalkReply(input), quoted = picturesOf(quote?.parts ?? [])
  const pictures = [...picturesOf(parts), ...quoted]
  const bot = group.atUsers?.find(user => user.dingtalkId === group.chatbotUserId)
  const names = [group.robotCode, group.chatbotUserId, group.chatbotNick, group.chatbotName, group.robotNick, bot?.name, bot?.nick]
  // A callback can contain only the bot mention plus pictures even when the display name is unavailable.
  const written = parts.filter(part => typeof part === 'string').join('').trim()
  if (pictures.length && /^@[^\s@]*$/.test(written)) parts = picturesOf(parts)
  const body = (results?: ReadonlyMap<DingtalkPicture, PictureResult>) => {
    const content = stripBotMention(renderDingtalkParts(parts, results), names)
    const markers = quoted.map(picture => !results || 'image' in (results.get(picture) ?? {}) ? '[引用图片]' : '[图片下载失败]')
    return [content, markers.join('')].filter(Boolean).join('\n')
  }
  const initialText = body()
  if (!initialText) return
  const message = { ...group, text: { content: initialText } }
  const answer = answerReference(initialText, quote?.meta)
  const match = answer?.prefix ? pendingQuestion(ctx, message, answer.prefix) : undefined
  const refuse = () => {
    if (ctx.receipt(refused)) return
    ctx.notify({ id: refused, channel: dingtalkTrigger(message).channel!, kind: 'reply',
      text: '这条回答未转交。请核对本群当前待答问题的工单号，再 @ 机器人发送「回复工单 <工单号>：<你的答案>」。' })
  }
  if (answer && !match) { refuse(); return }
  const downloaded = pictures.length ? await downloadDingtalkPictures(ctx.attachments, options.account, group.robotCode, pictures, options.signal, options.lookup) : []
  if (ctx.triggers.get(id)) return
  const results = new Map(pictures.map((picture, index) => [picture, downloaded[index]!] as const))
  const images = downloaded.flatMap(result => 'image' in result ? [result.image] : [])
  const errors = downloaded.flatMap((result, index) => 'error' in result ? [`${pictures[index]!.source} image ${index + 1}: ${result.error}`] : [])
  const replyTo = quote && { ...quote.meta, ...(quote.parts.length ? { text: renderDingtalkParts(quote.parts, results) } : {}),
    ...images.some(image => image.source === 'reply') ? { images: images.filter(image => image.source === 'reply') } : {} }
  message.text.content = body(results)
  const trigger = dingtalkTrigger(message, undefined, images, replyTo)
  if (errors.length) trigger.meta.imageErrors = errors
  if (answer) {
    // Downloads may have taken time: ensure the same question is still pending before binding the answer.
    const current = answer.prefix && pendingQuestion(ctx, message, answer.prefix)
    if (!current || current.ticket.id !== match!.ticket.id || current.ticket.attention!.id !== match!.ticket.attention!.id) { refuse(); return }
    trigger.threads = [current.thread]
    trigger.meta.answerToTicket = current.ticket.id
    trigger.meta.answerToQuestion = current.ticket.attention!.question
  }
  trigger.meta.context = conversation(ctx, trigger)
  await ctx.receive(trigger)
}
