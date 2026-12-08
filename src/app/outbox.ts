/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import { UserError, type OutboundMessage, type Outbox as OutboxPort, type ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { PermanentAttachmentError, type SourceAttachments } from '../sources/kind.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'supportsAttachments' | 'send'>
  readonly attachments?: SourceAttachments
  readonly commands: Commands
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && (message.channel.source === 'feishu' || message.channel.source === 'dingtalk')) checkedImText(message.text)
    if (message.attachments?.length && (!this.host.attachments || !this.host.sources.supportsAttachments(message.channel, message.attachments))) {
      throw new UserError('attachmentUnsupported', { source: message.channel.source })
    }
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  answered(ticketId: string, triggerId: string, text: string): boolean {
    return this.host.store.receipts.answered(ticketId, triggerId, text)
  }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands, attachments } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    const images = receipt.attachments ?? []
    try {
      if (images.length && (!attachments || !sources.supportsAttachments(receipt.channel, images)
        || images.some(image => !attachments.has(image.id)))) {
        store.receipts.settle(receipt, 'attachmentUnsupported'); return
      }
      // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
      if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
      if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
      // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
      const result = await sources.send(receipt, commands, attachments)
      if (result === 'waiting') throw new Later('The Source is not installed')
      store.receipts.settle(receipt, result === 'gone' ? 'channelGone' : 'sent')
    } catch (error) {
      if (images.length && (error instanceof PermanentAttachmentError || (error as NodeJS.ErrnoException | null)?.code === 'ENOENT')) {
        store.receipts.settle(receipt, 'attachmentUnsupported'); return
      }
      throw error
    }
  }
}
