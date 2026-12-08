/** The Engine's messages to Channels, each by the rule that allows it. */
import { frontdeskAnswerId, key } from './ids.ts'
import { UserError } from './errors.ts'
import { isAttachmentId, isFrontdeskSource, isReadOnlyInvestigation, latestAssignment, liveTicket, reportImages, storedImages, ticketOutcome } from './model.ts'
import type { Attention, ChannelRef, StoredImageRef, Ticket, Trigger } from './model.ts'
import type { ReplyStatus } from './ports.ts'
import { EnginePart } from './part.ts'

/**
 * A message for a Channel, by purpose: an Executor's acknowledgement of a person's request it works on, the answer to a
 * person's question once the worker reported it, the result of a ticket that is `ready`, `completed`, `merged`, or `dropped`,
 * or the ticket's current `question` for a person (`attention`). When `ticketId` is omitted, the ticket that `triggerId` reached is used.
 */
export type ReplyRequest =
  | { purpose: 'acknowledgement'; ticketId: string; triggerId: string; text: string }
  | { purpose: 'answer' | 'result' | 'attention'; ticketId?: string; triggerId?: string; question?: string; text: string; attachmentIds?: readonly string[] }
/** A queued message: its id, whether it went out, and whether an earlier request had queued it already. */
export interface Reply { id: string; status: ReplyStatus; reused: boolean }

/**
 * Replies writes the Engine's messages to Channels through the Outbox port: an acknowledgement, the answer to a person's
 * question, a ticket's result, and its question for a person, each only when its rule allows it, under a deterministic id
 * that keeps it from going out twice (idempotent). The Engine routes `reply` here; Tickets asks it for the acknowledgement
 * an accept carries, and Assignments asks it to withdraw a question a report replaced.
 */
export class Replies extends EnginePart {
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where that person's message was
   * written, attention where the message that raised the question was (or to the ticket's starting conversation), and a
   * result to the conversation where the ticket started (`result` is allowed only for a ticket in `ready`, `completed`,
   * `merged`, or `dropped`). Each message is queued at most once (idempotent). An acknowledgement, even one already queued,
   * records that the ticket's worker took the message up.
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket
   * that is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply {
    return request.purpose === 'acknowledgement' ? this.acknowledge(request) : this.answer(request)
  }
  /**
   * Queue the acknowledgement an accept carries where the message that started the ticket was written, if it has a Channel
   * and a person wrote it.
   */
  acknowledgeAccepted(ticketId: string, trigger: Trigger, text: string): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (ticket && isReadOnlyInvestigation(ticket.mandate)) return
    if (trigger.channel && trigger.human) this.options.outbox.send({ id: key('ack', trigger.id), channel: trigger.channel, text, kind: 'acknowledgement', ticketId })
  }
  /** Withdraw a ticket's question for a person from the outbox, unless it went out already. */
  withdrawAttention(attention: Attention): void {
    for (const id of new Set([key('attention-reply', attention.id), ...attention.replyIds ?? []])) this.options.outbox.withdraw(id)
  }
  private acknowledge(request: Extract<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    const ticket = this.require(request.ticketId)
    if (isReadOnlyInvestigation(ticket.mandate) && request.triggerId === ticket.origin.triggerId) throw new UserError('investigationResultOnly')
    if (!liveTicket(ticket)) throw new UserError('ackEnded')
    const trigger = this.repo.triggers.get(request.triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    // Context-only threads are read-only and cannot receive acknowledgements.
    if (!this.reaches(ticket, trigger, false)) throw new UserError('notReached')
    if (!trigger.channel) throw new UserError('ackNoChannel')
    const id = key('ack', trigger.id)
    const existing = this.options.outbox.status(id)
    if (!existing && !trigger.human) throw new UserError('ackNotPerson')
    // Preserve the automatic or first queued acknowledgement.
    if (!existing) this.options.outbox.send({ id, channel: trigger.channel, text: request.text, kind: 'acknowledgement', ticketId: ticket.id })
    this.takeUp(ticket.id, trigger.id)
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private answer(request: Exclude<ReplyRequest, { purpose: 'acknowledgement' }>): Reply {
    if ((request.attachmentIds?.length ?? 0) > 6) throw new UserError('attachmentLimit', { limit: '6' })
    const ids = [...new Set(request.attachmentIds ?? [])]
    const trigger = request.triggerId ? this.repo.triggers.get(request.triggerId) : undefined
    if (request.triggerId && !trigger) throw new UserError('unknownTrigger')
    const ticket = request.ticketId ? this.require(request.ticketId)
      : trigger ? this.repo.tickets.list().find(item => this.reaches(item, trigger)) : undefined
    const investigationResult = request.purpose === 'result' && !!ticket && isReadOnlyInvestigation(ticket.mandate)
    if (request.purpose === 'answer' && trigger?.source === 'paseo'
      && this.repo.tickets.list().some(item => item.origin.triggerId === trigger.id && isReadOnlyInvestigation(item.mandate))) {
      throw new UserError('investigationResultOnly')
    }
    if (investigationResult && (!request.ticketId || request.triggerId)) throw new UserError('investigationResultOnly')
    if (request.purpose === 'result') {
      const outcome = ticket && ticketOutcome(ticket)
      const reported = !!ticket && liveTicket(ticket) && latestAssignment(ticket)?.report?.state === 'ready'
      const ready = outcome === 'merged' || outcome === 'completed' || outcome === 'dropped' || reported
      if (!ticket || !ready || investigationResult && latestAssignment(ticket)?.report?.state !== 'ready') throw new UserError('notReady')
    }
    const attention = request.purpose === 'attention' ? ticket?.attention : undefined
    // Attention replies must match the ticket's currently open question text.
    if (request.purpose === 'attention' && (!attention || attention.question !== request.question)) throw new UserError('notAttention')
    if (request.purpose === 'answer' && !trigger?.human) throw new UserError('notQuestion')
    const directAnswer = request.purpose === 'answer' && trigger && isFrontdeskSource(trigger.source) && !ticket
    const asker = attention?.triggerId ? this.repo.triggers.get(attention.triggerId) : undefined
    const channel = investigationResult ? this.source(ticket!)?.channel
      : request.purpose === 'answer' ? trigger!.channel : asker?.channel ?? (ticket ? this.sourceChannel(ticket) : undefined)
    if (!channel || investigationResult && (channel.source !== 'paseo' || channel.address.agentId !== ticket!.mandate.basis.row)) throw new UserError('noChannel')
    // A result goes to the ticket's origin; an arbitrary trigger supplied with it grants no attachment access.
    const attachmentTrigger = request.purpose === 'answer' ? trigger : request.purpose === 'attention' ? asker : undefined
    const attachments = ids.length ? this.resolveAttachments(channel, ticket, attachmentTrigger, ids) : []
    if (ids.length && request.purpose === 'answer' && ticket && trigger && !this.reaches(ticket, trigger, false)) {
      throw new UserError('attachmentNotOwned')
    }
    const sortedIds = ids.slice().sort()
    const target = request.purpose === 'result' && ids.length ? ticket!.id : trigger?.id ?? ticket?.id ?? ''
    let id = investigationResult ? key('investigation-result', ticket!.id, ...sortedIds)
      : attention ? key('attention-reply', attention.id, ...sortedIds) : key('reply', target, request.text, ...sortedIds)
    if (directAnswer) {
      // Keep one direct frontdesk answer per human message and image set across rephrased retries.
      // Preserve a matching receipt written by an older version as well.
      const stable = frontdeskAnswerId(trigger, ids)
      if (this.options.outbox.status(stable) !== undefined || this.options.outbox.status(id) === undefined) id = stable
    }
    const existing = this.options.outbox.status(id)
    // These responses have one durable user-facing result, even when the router rephrases it.
    if ((investigationResult || directAnswer) && existing) return { id, status: existing, reused: true }
    const ready = !ticket || !trigger || ticket.answers?.includes(trigger.id)
      || this.options.outbox.answered?.(ticket.id, trigger.id, request.text)
    if (request.purpose === 'answer' && !ready && !existing) throw new UserError('noAnswer')
    this.options.outbox.send({ id, channel, text: request.text, kind: 'reply', ...ticket ? { ticketId: ticket.id } : {},
      ...(request.purpose === 'answer' && trigger ? { answerTo: trigger.id } : {}), ...(attachments.length ? { attachments } : {}) })
    if (ticket && attention && attachments.length && !attention.replyIds?.includes(id)) {
      attention.replyIds = [...attention.replyIds ?? [], id]
      this.repo.tickets.save(ticket)
    }
    if (request.purpose === 'answer' && ticket && trigger && ticket.answers?.includes(trigger.id)) {
      ticket.answers = ticket.answers.filter(item => item !== trigger.id)
      this.repo.tickets.save(ticket)
    }
    return { id, status: this.options.outbox.status(id) ?? 'pending', reused: existing !== undefined }
  }
  private resolveAttachments(channel: ChannelRef, ticket: Ticket | undefined, trigger: Trigger | undefined, ids: readonly string[]): StoredImageRef[] {
    const access = this.options.replyAttachments
    const unsupported = () => new UserError('attachmentUnsupported', { source: channel.source })
    if (!access?.supports(channel)) throw unsupported()
    const allowed = new Map([...(ticket ? reportImages(ticket) : []), ...storedImages(trigger?.meta.images)].map(ref => [ref.id, ref]))
    const images = ids.map(id => {
      if (!isAttachmentId(id)) throw new UserError('unknownAttachment')
      const ref = allowed.get(id)
      if (!ref) throw new UserError('attachmentNotOwned')
      return ref
    })
    if (!access.supports(channel, images)) throw unsupported()
    const totalLimit = Math.min(20_000_000, access.imageLimits.maxMessageImageBytes)
    const singleLimit = Math.min(10_000_000, access.imageLimits.maxImageBytes)
    let bytes = 0
    for (const image of images) {
      const size = access.size(image.id)
      if (size === undefined) throw new UserError('unknownAttachment')
      const imageBytes = Math.max(image.bytes, size)
      if (imageBytes > singleLimit) throw new UserError('attachmentLimit', { limit: `${singleLimit} bytes per image` })
      bytes += imageBytes
      if (bytes > totalLimit) throw new UserError('attachmentLimit', { limit: `${totalLimit} bytes total` })
    }
    return images
  }
  /** The conversation a ticket started in: its origin Trigger's Channel, else its first Channel. */
  private sourceChannel(ticket: Ticket): ChannelRef | undefined { return this.source(ticket)?.channel ?? ticket.channels[0] }
}
