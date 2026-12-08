/** Model-facing projections for stored inbound images and quoted messages. */
import { dingtalkReplyMeta, storedImages, type StoredImageRef, type Trigger } from '../core/model.ts'

export const imageRead = (triggerId: string, imageId: string): string => `trigger/${triggerId}/image/${imageId}`
export const imagesOf = (triggers: readonly Trigger[]): StoredImageRef[] => triggers.flatMap(trigger => storedImages(trigger.meta.images))

export function triggerMedia(trigger: Trigger) {
  const images = storedImages(trigger.meta.images).map(image => ({ ...image, read: imageRead(trigger.id, image.id) }))
  const reply = trigger.source === 'dingtalk' ? dingtalkReplyMeta(trigger.meta.replyTo) : undefined
  const replyImages = images.filter(image => image.source === 'reply' && reply?.images?.some(ref => ref.id === image.id))
  return {
    ...(images.length ? { images, image_read: 'Use orchestrator_read with the image read resource for any image not delivered inline.' } : {}),
    ...(reply ? { reply_to: { ...reply, text: reply.text?.slice(0, 600), images: replyImages.length ? replyImages : undefined } } : {}),
  }
}
