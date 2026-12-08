import { storedImages, type OutboundMessage, type ReplyStatus, type Trigger } from '../core/index.ts'
import type { ContextMessage } from './kind.ts'

/** A bounded group-history entry and the direct response whose delivery was confirmed to the same robot and group. */
export function dingtalkContextMessage(trigger: Trigger, answer?: OutboundMessage & { status: ReplyStatus }): ContextMessage & { reply?: string } {
  const images = storedImages(trigger.meta.images).map(image => `trigger/${trigger.id}/image/${image.id}`)
  const sameChannel = answer?.status === 'sent' && answer.channel.source === trigger.channel?.source
    && answer.channel.thread === trigger.channel?.thread && answer.channel.address.robotCode === trigger.channel?.address.robotCode
  return { id: String(trigger.meta.messageId), from: trigger.actor.id, at: trigger.at, text: trigger.text.slice(0, 400),
    ...(typeof trigger.meta.senderName === 'string' ? { name: trigger.meta.senderName } : {}),
    ...(images.length ? { images } : {}), ...(sameChannel ? { reply: answer.text.slice(0, 400) } : {}) }
}
