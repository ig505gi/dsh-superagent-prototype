import { dingtalkReplyMeta, storedImages, type OutboundMessage, type ReplyStatus, type Trigger } from '../core/index.ts'
import { quoteText } from './dingtalk-message.ts'
import type { ContextMessage } from './kind.ts'

const TEXT_LIMIT = 400, QUOTE_LIMIT = 160
/** A bounded group-history entry and the direct response whose delivery was confirmed to the same robot and group. */
export function dingtalkContextMessage(trigger: Trigger, answer?: OutboundMessage & { status: ReplyStatus }): ContextMessage & { reply?: string } {
  const images = storedImages(trigger.meta.images).map(image => `trigger/${trigger.id}/image/${image.id}`)
  const sameChannel = answer?.status === 'sent' && answer.channel.source === trigger.channel?.source
    && answer.channel.thread === trigger.channel?.thread && answer.channel.address.robotCode === trigger.channel?.address.robotCode
  const text = trigger.text.slice(0, TEXT_LIMIT), quoted = quoteText(dingtalkReplyMeta(trigger.meta.replyTo)?.text ?? '').trim()
  const snippet = quoted.slice(0, QUOTE_LIMIT)
  const suffix = snippet && !text.includes(snippet) && !/^(?:\[图片(?:下载失败)?\]\s*)+$/.test(quoted) ? `\n[引用] ${snippet}` : ''
  return { id: String(trigger.meta.messageId), from: trigger.actor.id, at: trigger.at, text: text.slice(0, TEXT_LIMIT - suffix.length) + suffix,
    ...(typeof trigger.meta.senderName === 'string' ? { name: trigger.meta.senderName } : {}),
    ...(images.length ? { images } : {}), ...(sameChannel ? { reply: answer.text.slice(0, TEXT_LIMIT) } : {}) }
}
