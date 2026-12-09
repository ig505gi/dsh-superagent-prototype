/** DingTalk application bot: Stream intake and outbound group messages. */
import type { Context } from '../runtime/context.ts'
import { DWClient, TOPIC_ROBOT, type DWClientDownStream } from 'dingtalk-stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { isAttachmentId, type ChannelRef, type OutboundMessage } from '../core/index.ts'
import { frontdeskThreadContext } from './admission-context.ts'
import { receiveDingtalk } from './dingtalk-trigger.ts'
import { DINGTALK_ATTACHMENT_TYPES, dingtalkAuth, dingtalkCredentials, dingtalkRequest, permanentDingtalkFailure, uploadDingtalkImage, type DingtalkAccount } from './dingtalk-media.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import { PermanentAttachmentError, type SourceChannelHost, type SourceKind } from './kind.ts'

export { dingtalkTrigger, pendingThread, receiveDingtalk } from './dingtalk-trigger.ts'

const SOURCE = 'dingtalk'
const ConfigSchema = z.object({ groups: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict())
  .refine(groups => new Set(groups.map(group => group.id)).size === groups.length, 'Duplicate group IDs').default([]) }).strict()
export type DingtalkConfig = z.infer<typeof ConfigSchema>

/** Send via the application bot API so a long-running ticket does not depend on a temporary session webhook. */
export async function sendDingtalk(host: SourceChannelHost, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const account = await dingtalkCredentials(), { conversationId, robotCode } = message.channel.address
  if (!account || !conversationId || !robotCode) throw new Error('DingTalk bot credentials or group address are unavailable')
  const authenticate = dingtalkAuth(account)
  let text = message.text.trim() ? message.text : '任务通知'
  if (message.ticketId) text += `\n\n如需追问，请 @ 机器人发送：回复工单 ${message.ticketId.slice(0, 8)}：<你的回答>`
  const images = message.attachments ?? []
  if (images.length) {
    const storage = host.attachments
    if (!storage || images.length > 6 || images.some(image => !isAttachmentId(image.id)
      || !DINGTALK_ATTACHMENT_TYPES.some(type => type === image.mediaType))) throw new PermanentAttachmentError('DingTalk image attachments are unavailable or unsupported')
    let bytes = 0
    for (const image of images) {
      const data = await storage.read(image.id).catch(error => {
        if (message.kind === 'notice' || (error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          throw new PermanentAttachmentError('A DingTalk image attachment is unavailable')
        }
        throw error
      })
      bytes += data.byteLength
      if (data.byteLength > storage.imageLimits.maxImageBytes || bytes > Math.min(20_000_000, storage.imageLimits.maxMessageImageBytes)) {
        throw new PermanentAttachmentError('DingTalk image byte limit exceeded')
      }
      const mediaId = await uploadDingtalkImage(account, image, data, authenticate).catch(error => {
        if (message.kind === 'notice') throw new PermanentAttachmentError('The notice image could not be uploaded')
        throw error
      })
      const alt = image.name.replace(/[\[\]()\\\p{Cc}\p{Cf}]/gu, ' ').trim() || '图片'
      text += `\n\n![${alt}](${mediaId})`
    }
  }
  try { return await authenticate(token => sendGroupMessage(token, message.channel, 'sampleMarkdown', { title: '任务通知', text })) }
  catch (error) {
    if (images.length && permanentDingtalkFailure(error)) throw new PermanentAttachmentError('DingTalk permanently rejected the image reply')
    throw error
  }
}

async function sendGroupMessage(token: string, channel: ChannelRef, msgKey: string, params: Record<string, string>): Promise<'sent'> {
  const { conversationId, robotCode } = channel.address
  if (!conversationId || !robotCode) throw new Error('DingTalk group address is unavailable')
  const result = await dingtalkRequest('robot/groupMessages/send',
    { robotCode, openConversationId: conversationId, msgKey, msgParam: JSON.stringify(params) }, token)
  if (!z.looseObject({ processQueryKey: z.string().min(1) }).safeParse(result).success) throw new Error('DingTalk returned no send receipt')
  return 'sent'
}

/** Alternative image-only message for a client that cannot render a Markdown media ID. */
export function sendDingtalkImageMessage(token: string, channel: ChannelRef, mediaId: string): Promise<'sent'> {
  return sendGroupMessage(token, channel, 'sampleImageMsg', { photoURL: mediaId })
}

export const dingtalkKind: SourceKind<DingtalkConfig> = {
  kind: SOURCE, title: { zh: '钉钉', en: 'DingTalk' },
  description: { zh: '接收指定群里 @ 机器人的文字和图片消息。', en: 'Receives text and image messages mentioning the bot in configured groups.' },
  schema: ConfigSchema,
  fields: [{ key: 'groups', type: 'rows', label: { zh: '接收的群', en: 'Groups' }, columns: [
    { key: 'id', type: 'text', label: { zh: '群会话 ID', en: 'Conversation ID' } },
    { key: 'name', type: 'text', label: { zh: '名称', en: 'Name' }, optional: true },
  ] }],
  health: ['dingtalk'],
  scope: ({ meta }, config) => config.groups.some(group => group.id === meta.chatId)
    ? { listened: true, observed: false, row: String(meta.chatId) } : { listened: false, reason: 'chat_not_allowed' },
  channel: { allowed: (address, config) => config.groups.some(group => group.id === address.conversationId), send: sendDingtalk, attachmentTypes: DINGTALK_ATTACHMENT_TYPES,
    link: () => ({ url: '', label: { zh: '钉钉群', en: 'DingTalk group' } }) },
  threadContext: frontdeskThreadContext,
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '员工 ID', en: 'Staff ID' } }, { key: 'name', type: 'text', label: { zh: '名称', en: 'Name' }, optional: true },
    ] }],
    explicit: { zh: '名单内的人在指定群 @ 机器人。', en: 'A listed person mentions the bot in a configured group.' },
  },
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  let account: DingtalkAccount | undefined
  try { account = await dingtalkCredentials() }
  catch (error) {
    if (!signal.aborted) ctx.report(SOURCE, { state: 'error', detail: (error as Error).message })
    return
  }
  let client: DWClient | undefined
  let processing = Promise.resolve()
  try {
    while (!signal.aborted) {
      const config = ctx.config<DingtalkConfig>(SOURCE)
      if (!config || !config.groups.length || !account) {
        client?.disconnect(); client = undefined
        ctx.report(SOURCE, { state: 'paused', detail: !config ? 'DingTalk Source is off' : !account ? 'DingTalk bot credentials are not set' : 'No DingTalk groups configured' })
      } else if (!client?.connected) {
        client?.disconnect()
        const current = client = new DWClient({ ...account, keepAlive: true, debug: false })
        current.config.autoReconnect = false
        current.config.subscriptions = []
        current.registerCallbackListener(TOPIC_ROBOT, (event: DWClientDownStream) => {
          processing = processing.then(async () => {
            if (signal.aborted || current !== client) return
            let input: unknown
            try { input = JSON.parse(event.data) } catch { /* Discard malformed callbacks and acknowledge them. */ }
            await receiveDingtalk(ctx, input, { account, signal })
            if (current.connected) {
              current.socketCallBackResponse(event.headers.messageId, null)
              ctx.report(SOURCE, { state: 'ready', detail: 'DingTalk Stream connected', at: new Date().toISOString() })
            }
          }).catch(() => { if (!signal.aborted) ctx.report(SOURCE, { state: 'error', detail: 'Could not process a DingTalk message' }) })
        })
        let abandoned = false
        const connection = current.connect().finally(() => { if (abandoned || signal.aborted) current.disconnect() })
        await Promise.race([connection, delay(15_000, undefined, { signal }).catch(() => {})])
        if (!current.connected) { abandoned = true; current.disconnect() }
        if (!signal.aborted) ctx.report(SOURCE, current.connected
          ? { state: 'ready', detail: 'DingTalk Stream connected', at: new Date().toISOString() }
          : { state: 'error', detail: 'DingTalk Stream connection failed; retrying' })
      }
      await delay(5000, undefined, { signal }).catch(() => {})
    }
  } finally { client?.disconnect(); await processing }
}

export const name = 'dsh-superagent-dingtalk'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(dingtalkKind), 'dingtalk: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, dingtalkKind), controller = new AbortController()
    const running = watch(source, controller.signal).catch(() => { source.report(SOURCE, { state: 'error', detail: 'DingTalk Stream stopped' }) })
    return async () => { controller.abort(); await running }
  })
}
