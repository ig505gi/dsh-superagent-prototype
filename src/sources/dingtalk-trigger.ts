/** Map authenticated DingTalk Stream callbacks to human messages and route numbered answers. */
import { z } from 'zod'
import { frontdeskAnswerId, key, threadKey, type ThreadRef, type Ticket, type Trigger } from '../core/index.ts'
import type { DingtalkConfig } from './dingtalk.ts'
import type { SourceContext } from './host.ts'
import type { ContextMessage } from './kind.ts'

const SOURCE = 'dingtalk'
const GroupMessage = z.object({
  msgId: z.string().min(1), conversationId: z.string().min(1), conversationType: z.literal('2'),
  senderStaffId: z.string().min(1), senderNick: z.string().optional(), robotCode: z.string().min(1),
  createAt: z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)]).pipe(z.number().int().min(0).max(8.64e15)),
  senderId: z.string().optional(), chatbotUserId: z.string().optional(), isInAtList: z.boolean().optional(),
  atUsers: z.array(z.object({ dingtalkId: z.string() })).optional(),
})
const Body = z.discriminatedUnion('msgtype', [
  z.object({ msgtype: z.literal('text'), text: z.object({ content: z.string() }) }),
  z.object({ msgtype: z.literal('richText'), content: z.object({ richText: z.array(z.object({
    text: z.string().optional(), type: z.string().optional(),
  })) }) }),
]).transform(body => {
  if (body.msgtype === 'text') return body.text.content
  const parts = body.content.richText
  if (!parts.some(part => part.text?.trim())) return ''
  return parts.map(part => part.text ?? (part.type === 'picture' ? '[图片未读取]' : '')).join('')
}).pipe(z.string().trim().min(1))
type Message = z.infer<typeof GroupMessage> & { text: { content: string } }

/** Independent mentions get independent ticket threads, even in a busy group. */
export function dingtalkTrigger(message: Message, thread?: ThreadRef): Trigger {
  const id = key(SOURCE, message.conversationId, message.msgId)
  const ref = thread ?? { source: SOURCE, id: `${message.conversationId}:${message.msgId}` }
  return { id, source: SOURCE, threads: [ref], actor: { source: SOURCE, id: message.senderStaffId }, human: true, addressed: 'mention',
    at: new Date(message.createAt).toISOString(), text: message.text.content,
    channel: { source: SOURCE, thread: `${SOURCE}:${message.conversationId}`, address: { conversationId: message.conversationId, robotCode: message.robotCode } },
    meta: { chatId: message.conversationId, messageId: message.msgId, ...(message.senderNick ? { senderName: message.senderNick } : {}) } }
}

// Keep the old “工单 <id> <answer>” form for questions already sent by older releases.
// Other mentions of a ticket number, such as a request for its status, go to the dispatcher.
function answerReference(text: string): { prefix?: string } | undefined {
  const command = /^(?:回复工单|回答工单|reply\s+ticket)\s*[:：#]?\s*/i.exec(text)
    ?? /^(?:工单|ticket)\s*[:：#]?\s*(?=[a-f\d]{8})/i.exec(text)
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
  const prefix = answerReference(message.text.content)?.prefix
  return prefix ? pendingQuestion(ctx, message, prefix)?.thread : undefined
}

/** Show only this member's earlier mentions in the same group and direct answers confirmed sent there. */
function conversation(ctx: SourceContext, trigger: Trigger, robotCode: string): (ContextMessage & { reply?: string })[] {
  return ctx.triggers.recentBySender(trigger, 4).reverse()
    .filter(prior => prior.channel?.address.robotCode === robotCode)
    .map(prior => {
      const answer = ctx.receipt(frontdeskAnswerId(prior))
      return { id: String(prior.meta.messageId), from: prior.actor.id, at: prior.at, text: prior.text.slice(0, 400),
        ...(answer?.status === 'sent' && answer.channel.thread === prior.channel!.thread ? { reply: answer.text.slice(0, 400) } : {}) }
    })
}

export async function receiveDingtalk(ctx: SourceContext, input: unknown): Promise<void> {
  const header = GroupMessage.safeParse(input)
  if (!header.success) return
  const group = header.data
  if (group.senderId && group.senderId === group.chatbotUserId) return
  const mentioned = group.isInAtList === true || (group.chatbotUserId && group.atUsers?.some(user => user.dingtalkId === group.chatbotUserId))
  if (!mentioned || !ctx.config<DingtalkConfig>(SOURCE)?.groups.some(row => row.id === group.conversationId)) return
  const body = Body.safeParse(input)
  if (!body.success) return
  const message = { ...group, text: { content: body.data } }
  const trigger = dingtalkTrigger(message)
  // A redelivery can arrive after the worker has already cleared the question.
  if (ctx.triggers.get(trigger.id)) return
  const answer = answerReference(trigger.text)
  if (answer) {
    const refused = key('dingtalk-answer-refused', trigger.id)
    if (ctx.receipt(refused)) return
    const match = answer.prefix && pendingQuestion(ctx, message, answer.prefix)
    if (!match) {
      ctx.notify({ id: refused, channel: trigger.channel!, kind: 'reply',
        text: '这条回答未转交。请核对本群当前待答问题的工单号，再 @ 机器人发送「回复工单 <工单号>：<你的答案>」。' })
      return
    }
    trigger.threads = [match.thread]
    trigger.meta.answerToTicket = match.ticket.id
    trigger.meta.answerToQuestion = match.ticket.attention!.question
  }
  trigger.meta.context = conversation(ctx, trigger, group.robotCode)
  await ctx.receive(trigger)
}
