import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { frontdeskAnswerId, key, reportImages, type OutboundMessage, type StoredImageRef } from '../src/core/index.ts'
import { dingtalkKind, dingtalkTrigger } from '../src/sources/dingtalk.ts'
import type { SourceChannelHost } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42])
let h: Host
const sent = vi.fn(async (_host: SourceChannelHost, _message: OutboundMessage) => 'sent' as const)
async function save(name = 'evidence.png'): Promise<StoredImageRef> {
  return h.attachments.saveImage({ data: png, mediaType: 'image/png', name })
}
const trigger = (id: string, images: readonly StoredImageRef[] = [], group = 'a') =>
  dingtalkTrigger({ msgId: id, conversationId: group, conversationType: '2', senderStaffId: 'alice', robotCode: 'bot',
    createAt: Date.now(), text: { content: id } }, undefined, images)
const reply = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_reply', { text: 'Done', ...args })
const messages = () => sent.mock.calls.map(([, message]) => message).filter(message => message.kind === 'reply')
const receiptCount = () => Number(h.runtime.store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n)
beforeEach(async () => {
  h = await startRuntime()
  sent.mockClear()
  h.runtime.sources.register({ ...dingtalkKind, channel: { ...dingtalkKind.channel!, send: sent } })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, dingtalk: { enabled: true, config: { groups: [{ id: 'a' }, { id: 'b' }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, dingtalk: { allowed: [{ id: 'alice' }] } } } })
})
afterEach(async () => { await h.stop() })

it('sends a direct answer and supplements it with distinct attachment sets, deduplicating reordered IDs', async () => {
  const a = await save('a.png'), b = await save('b.png'), request = trigger('direct', [a, b])
  h.runtime.receive(request); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: request.id, reason: 'Direct question' })
  const answer = (attachment_ids?: string[]) => reply({ purpose: 'answer', trigger_id: request.id, attachment_ids })
  expect(await answer()).toEqual({ status: 'sent' })
  expect(await answer([a.id])).toEqual({ status: 'sent' })
  expect(await answer([a.id, b.id])).toEqual({ status: 'sent' })
  expect(await answer([b.id, a.id])).toEqual({ status: 'sent' })
  expect(messages().map(message => message.attachments?.map(ref => ref.id) ?? [])).toEqual([[], [a.id], [a.id, b.id]])
  const store = h.runtime.store
  expect(store.receipts.get(frontdeskAnswerId(request))?.status).toBe('sent')
  const id = frontdeskAnswerId(request, [b.id, a.id])
  expect(store.receipts.get(id)).toMatchObject({ status: 'sent', answerTo: request.id, attachments: [a, b] })
  expect(store.receipts.directAnswer(request)?.id).toBe(id)
  // The existing group-history projection must still see image-bearing direct answers.
  const later = { ...trigger('later'), at: new Date(Date.parse(request.at) + 1000).toISOString() }
  store.triggers.save(later)
  const history = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `dingtalk/${later.id}/history` })
  expect(history).toMatchObject({ items: [expect.objectContaining({ trigger_id: request.id, reply: 'Done' })] })
})

it('deduplicates result images by set and allows the same worker-authorized answer to be supplemented', async () => {
  const a = await save('a.png'), b = await save('b.png'), request = trigger('work')
  const { ticket } = await h.acceptedTicket(request)
  const followup = { ...trigger('question', [b]), threads: request.threads }
  h.runtime.receive(followup); await h.runtime.idle()
  h.runtime.engine.report(ticket.id, { state: 'progress', summary: 'Answered', answers: followup.id, attachments: [a] })
  const answer = (attachment_ids?: string[], text = 'Done') => reply({ purpose: 'answer', ticket_id: ticket.id, trigger_id: followup.id, text, attachment_ids })
  await answer()
  expect(h.runtime.store.tickets.get(ticket.id)?.answers).toEqual([])
  await answer([a.id])
  await answer([b.id, a.id])
  await answer([a.id, b.id])
  await expect(answer([a.id], 'Different answer')).rejects.toMatchObject({ code: 'noAnswer' })
  expect(messages().map(message => message.attachments?.map(ref => ref.id) ?? [])).toEqual([[], [a.id], [b.id, a.id]])
  // A ready result goes to the ticket origin and owns the report images.
  h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Complete', attachments: [a, b] })
  const result = (attachment_ids?: string[]) => reply({ purpose: 'result', ticket_id: ticket.id, attachment_ids })
  await result()
  await result([a.id])
  await result([b.id, a.id])
  await result([a.id, b.id])
  expect(messages()).toHaveLength(6)
  expect(h.runtime.store.receipts.get(key('reply', ticket.id, 'Done', ...[a.id, b.id].sort()))).toMatchObject({
    channel: request.channel, attachments: [b, a], status: 'sent',
  })
})

it('refuses unsupported channels and MIME types, unknown files, paths, and images belonging to other tickets or triggers before enqueue', async () => {
  const owned = await save(), other = await save(), otherGroup = await save(), inbound = await save()
  const webp = { ...await save(), mediaType: 'image/webp' as const }
  const missing = { ...owned, id: 'deadbeef-dead-beef-dead-beefdeadbeef' }
  const request = trigger('origin', [inbound])
  const a = await h.acceptedTicket(request), b = await h.acceptedTicket(trigger('other-ticket', [], 'b'))
  h.runtime.engine.report(a.ticket.id, { state: 'ready', summary: 'Done', attachments: [owned, webp, missing] })
  h.runtime.engine.report(b.ticket.id, { state: 'ready', summary: 'Done', attachments: [other] })
  const elsewhere = trigger('elsewhere', [otherGroup], 'b')
  h.runtime.receive(elsewhere); await h.runtime.idle()
  const f = await h.acceptedTicket(feishu('6', 'Fix it'))
  h.runtime.engine.report(f.ticket.id, { state: 'ready', summary: 'Done', attachments: [owned] })
  const before = receiptCount()
  const check = async (args: Record<string, unknown>, code: string) => {
    await expect(reply(args)).rejects.toMatchObject({ code })
    expect(receiptCount()).toBe(before)
    expect(h.runtime.effects.pending('reply')).toBe(false)
  }
  const result = (attachment_ids: string[]) => ({ purpose: 'result', ticket_id: a.ticket.id, attachment_ids })
  await check(result(Array(7).fill(owned.id)), 'attachmentLimit')
  await check(result([webp.id]), 'attachmentUnsupported')
  await check(result([other.id]), 'attachmentNotOwned')
  await check(result([missing.id]), 'unknownAttachment')
  await check(result([inbound.id]), 'attachmentNotOwned')
  await check({ ...result([otherGroup.id]), trigger_id: elsewhere.id }, 'attachmentNotOwned')
  await check(result(['/tmp/photo.png']), 'unknownAttachment')
  await check(result(['https://files.example.invalid/image']), 'unknownAttachment')
  await check({ purpose: 'answer', trigger_id: elsewhere.id, ticket_id: a.ticket.id, attachment_ids: [owned.id] }, 'attachmentNotOwned')
  await check({ purpose: 'answer', trigger_id: elsewhere.id, attachment_ids: [inbound.id] }, 'attachmentNotOwned')
  await check({ purpose: 'result', ticket_id: f.ticket.id, attachment_ids: [owned.id] }, 'attachmentUnsupported')
  expect(messages()).toEqual([])
  expect(await reply(result([owned.id]))).toEqual({ status: 'sent' })
})

it('limits attention attachments to the current ticket and the exact human trigger that raised the question', async () => {
  const originImage = await save(), askerImage = await save(), evidence = await save()
  const origin = trigger('work', [originImage])
  const { ticket } = await h.acceptedTicket(origin)
  const asker = trigger('question', [askerImage], 'b')
  h.runtime.receive(asker); await h.runtime.idle()
  h.runtime.engine.attach(ticket.id, asker.id)
  h.runtime.engine.report(ticket.id, { state: 'blocked', summary: 'Need decision', question: 'Which?', askedBy: asker.id, attachments: [evidence] })
  const attention = (attachment_ids: string[]) => reply({ purpose: 'attention', ticket_id: ticket.id, human_action: 'Which?', attachment_ids })
  await expect(attention([originImage.id])).rejects.toMatchObject({ code: 'attachmentNotOwned' })
  expect(await attention([askerImage.id, evidence.id])).toEqual({ status: 'sent' })
  expect(messages()).toEqual([expect.objectContaining({ channel: asker.channel, attachments: [askerImage, evidence] })])
})

it('preserves historical attachment IDs across consecutive reports and upgrades a legacy assignment on its next report', async () => {
  const a = await save('first.png'), b = await save('second.png')
  const { ticket } = await h.acceptedTicket(trigger('history'))
  const { engine, store } = h.runtime
  engine.report(ticket.id, { state: 'progress', summary: 'First', attachments: [a, a] })
  const legacy = store.tickets.get(ticket.id)!
  expect(legacy.assignments.at(-1)?.attachments).toEqual([a])
  delete legacy.assignments.at(-1)!.attachments
  store.tickets.save(legacy)
  const read = `ticket/${ticket.id}/attachment/${a.id}`
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: read })).toMatchObject({ attachment_id: a.id })
  engine.report(ticket.id, { state: 'progress', summary: 'Text only' })
  engine.report(ticket.id, { state: 'progress', summary: 'More evidence', attachments: [b, a, b] })
  engine.report(ticket.id, { state: 'ready', summary: 'Complete' })
  const updated = store.tickets.get(ticket.id)!
  expect(updated.assignments.at(-1)?.report?.attachments).toBeUndefined()
  expect(reportImages(updated)).toEqual([a, b])
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: read })).toMatchObject({ attachment_id: a.id })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({
    attachments: [expect.objectContaining({ attachment_id: a.id, read }), expect.objectContaining({ attachment_id: b.id })],
  })
  expect(await reply({ purpose: 'result', ticket_id: ticket.id, attachment_ids: [a.id, b.id] })).toEqual({ status: 'sent' })
  expect(messages()).toEqual([expect.objectContaining({ attachments: [a, b] })])
})

it('keeps attention replies distinct by sorted attachment set and reuses only the same set', async () => {
  const a = await save('first.png'), b = await save('second.png'), { ticket } = await h.acceptedTicket(trigger('attention'))
  const { engine } = h.runtime
  const question = 'Which?'
  const reported = engine.report(ticket.id, { state: 'blocked', summary: 'Need decision', question, attachments: [a, b] })
  const ask = (attachmentIds: string[] = []) => engine.reply({ purpose: 'attention', ticketId: ticket.id, question, text: question, attachmentIds })
  const sets = [[], [a.id], [b.id], [b.id, a.id]]
  for (const ids of sets) {
    expect(ask(ids)).toMatchObject({ id: key('attention-reply', reported.attention!.id, ...ids.slice().sort()), reused: false })
    await h.runtime.sendReplies()
  }
  expect(ask([a.id, b.id])).toMatchObject({ status: 'sent', reused: true })
  expect(messages().map(message => message.attachments?.map(image => image.id) ?? [])).toEqual(sets)
})

it('withdraws every pending attachment variant when the attention question is cleared', async () => {
  const image = await save(), { ticket } = await h.acceptedTicket(trigger('withdraw-attention'))
  const { engine, outbox, effects } = h.runtime, question = 'Which?'
  engine.report(ticket.id, { state: 'blocked', summary: 'Need decision', question, attachments: [image] })
  const replies = [[], [image.id]].map(attachmentIds => engine.reply({ purpose: 'attention', ticketId: ticket.id, question, text: question, attachmentIds }))
  expect(replies.map(item => item.status)).toEqual(['pending', 'pending'])
  engine.report(ticket.id, { state: 'progress', summary: 'Question resolved', question: null })
  for (const item of replies) {
    expect(outbox.status(item.id)).toBeUndefined()
    expect(effects.pending('reply', item.id)).toBe(false)
  }
  await h.runtime.sendReplies()
  expect(messages()).toEqual([])
})

it('withdraws the pending text and every image variant when a ticket is stopped', async () => {
  const a = await save('first.png'), b = await save('second.png'), { ticket } = await h.acceptedTicket(trigger('stop-attention'))
  const { engine, store, outbox, effects } = h.runtime, question = 'Which?'
  engine.report(ticket.id, { state: 'blocked', summary: 'Need decision', question, attachments: [a, b] })
  const replies = [[], [a.id], [b.id], [a.id, b.id]].map(attachmentIds =>
    engine.reply({ purpose: 'attention', ticketId: ticket.id, question, text: question, attachmentIds }))
  expect(replies.map(item => item.status)).toEqual(['pending', 'pending', 'pending', 'pending'])
  expect(store.tickets.get(ticket.id)?.attention?.replyIds).toEqual(replies.slice(1).map(item => item.id))
  expect(engine.stopTicket(ticket.id).ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(store.tickets.get(ticket.id)?.attention).toBeUndefined()
  for (const item of replies) {
    expect(outbox.status(item.id)).toBeUndefined()
    expect(effects.pending('reply', item.id)).toBe(false)
  }
  await h.runtime.sendReplies()
  expect(messages()).toEqual([])
})

it.each(['metadata', 'actual file'])('rejects an outbound image total over 20 MB based on %s bytes before enqueue', async source => {
  const refs = await Promise.all(Array.from({ length: 3 }, (_, index) => h.attachments.saveImage({
    data: source === 'actual file' ? Buffer.alloc(7_000_000) : png, mediaType: 'image/png', name: `${index}.png`,
  })))
  const images = refs.map(ref => ({ ...ref, bytes: source === 'metadata' ? 7_000_000 : png.length }))
  const { ticket } = await h.acceptedTicket(trigger('oversized-reply'))
  h.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Complete', attachments: images })
  const before = receiptCount()
  await expect(reply({ purpose: 'result', ticket_id: ticket.id, attachment_ids: images.map(image => image.id) }))
    .rejects.toMatchObject({ code: 'attachmentLimit', values: { limit: '20000000 bytes total' } })
  expect(receiptCount()).toBe(before)
  expect(h.runtime.effects.pending('reply')).toBe(false)
  expect(messages()).toEqual([])
  expect(await reply({ purpose: 'result', ticket_id: ticket.id, attachment_ids: [images[0]!.id, images[1]!.id] })).toEqual({ status: 'sent' })
})
