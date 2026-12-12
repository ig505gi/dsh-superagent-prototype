/** Idempotent message delivery to DSH agents across Session restarts. */
import type { Context } from '../runtime/context.ts'
import type { Agent } from '../runtime/types.ts'
import { freezeMessage, MessageId, type ContentBlock, type UserMessage } from '../runtime/types.ts'
import type { Session } from '../runtime/types.ts'
import type { StoredImageRef } from '../core/model.ts'
import { INLINE_IMAGE_LIMITS } from '../infra/image.ts'

/** The text projection lists every image, while the native message carries only references within transport limits. */
function imageBlocks(images: readonly StoredImageRef[]): ContentBlock[] {
  const blocks: ContentBlock[] = [], seen = new Set<string>()
  let bytes = 0
  for (const { id, name, mediaType, bytes: size } of images) {
    if (blocks.length >= INLINE_IMAGE_LIMITS.count) break
    if (seen.has(id) || size > INLINE_IMAGE_LIMITS.singleBytes || bytes + size > INLINE_IMAGE_LIMITS.totalBytes) continue
    blocks.push({ type: 'image', attachment: { id, mediaType, name } })
    seen.add(id); bytes += size
  }
  return blocks
}

type Seen = { ids: Set<string>; loaded?: Promise<void> }
/** The id of the message delivered under `requestId`, the same on every retry. */
export const messageId = (requestId: string) => MessageId(`dsh-superagent:${requestId}`)
/** Extracts the idempotency key from current or legacy plugin message sources. */
function deliveryId(message: UserMessage): string | undefined {
  // Persisted sources may predate the current producer-specific source map.
  const source: { kind: string; plugin?: unknown; rpcId?: unknown } = message.source
  if (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return message.id
  // Requests admitted by the former user RPC retain their original attribution.
  if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') return messageId(source.rpcId)
}

/**
 * Delivers messages to DSH agents at most once per request ID across active and restored Sessions.
 * Tracks delivered message IDs from live Session events, persisted history, and pending inboxes so retries from `Sessions` do not duplicate messages,
 * and marks delivered messages with `dsh-superagent`'s own source (`dsh-superagent`) rather than user RPCs so they are never mistaken for messages written by a person.
 */
export class AgentDelivery {
  private readonly seen = new WeakMap<Session, Seen>()
  constructor(private readonly ctx: Context) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const id = deliveryId(event.data)
      if (id) this.seen.get(session)?.ids.add(id)
    })
  }
  private async history(agent: Agent): Promise<Seen> {
    let seen = this.seen.get(agent.session)
    if (!seen) { seen = { ids: new Set() }; this.seen.set(agent.session, seen) }
    const state = seen
    state.loaded ??= (async () => {
      await this.ctx.sessionPersistence.flush()
      await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
      for (let offset = 0; ; ) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        for (const event of events) {
          if (event.type !== 'user/message') continue
          const id = deliveryId(event.data)
          if (id) state.ids.add(id)
        }
        offset += events.length
      }
    })().catch(error => { state.loaded = undefined; throw error })
    await state.loaded
    return state
  }
  async holds(agent: Agent, requestId: string): Promise<boolean> {
    const id = messageId(requestId)
    const seen = await this.history(agent)
    return this.ctx.runtime?.holdsWorkerDelivery(agent.id, id) ?? (seen.ids.has(id) || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id))
  }
  /** Delivers once to the selected inbox, or injects into history without waking the agent, and flushes Session persistence before acknowledging the producer. */
  async send(agent: Agent, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string; mergeKey?: string }, signal: AbortSignal, authorize?: () => void,
    accepted?: () => void, images: readonly StoredImageRef[] = []): Promise<void> {
    signal.throwIfAborted()
    const seen = await this.history(agent)
    signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error('Delivery target was disposed')
    authorize?.()
    const id = messageId(requestId)
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
    const held = typeof mode === 'object' ? undefined : this.ctx.runtime?.holdsWorkerDelivery(agent.id, id)
    if (!(held ?? (seen.ids.has(id) || pending))) {
      const source = typeof mode === 'object' ? { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: mode.inject, ...(mode.mergeKey ? { mergeKey: mode.mergeKey } : {}) }
        : { kind: 'dsh-superagent' as const, form: 'relay' as const }
      const message = freezeMessage({ id, role: 'user' as const, content: [{ type: 'text' as const, text }, ...imageBlocks(images)], source })
      if (typeof mode === 'object') { await agent.inject(message); seen.ids.add(id) }
      else if (mode === 'steer') await agent.steer(message)
      else await agent.followup(message)
    } else if (typeof mode !== 'object') await this.ctx.runtime?.retryDelivery(agent.id, id)
    accepted?.()
    await this.ctx.sessionPersistence.flush()
  }
}
