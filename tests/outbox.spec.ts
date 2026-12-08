/** Outbox delivery when processing is paused or a Source kind registers late. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { OutboundMessage } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { PermanentAttachmentError, type SourceKind } from '../src/sources/kind.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
async function at(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms })
  try { await h.runtime.pump(); await h.runtime.sendReplies() } finally { vi.useRealTimers() }
}

it('holds every message while processing is paused, and sends it once processing resumes', async () => {
  const lark = vi.mocked(Commands.prototype.lark)
  await h.runtime.settings.pause(true, 'panel')
  lark.mockClear()
  h.runtime.outbox.send({ id: 'held', channel: feishu('1', 'x').channel!, text: '已合并。', kind: 'notice' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('held'), lark.mock.calls.length]).toEqual(['pending', 0])
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('held')).toBe('sent')
  expect(JSON.stringify(lark.mock.calls)).toContain('已合并。')
})

it('keeps a message for a Source that is not installed waiting, and sends it once the Source\'s kind registers', async () => {
  const sent: OutboundMessage[] = []
  const probe: SourceKind<Record<string, never>> = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [],
    channel: { send: async (_host, message) => { sent.push(message); return 'sent' }, link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.outbox.send({ id: 'waiting', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply' })
  await h.runtime.sendReplies()
  expect([h.runtime.outbox.status('waiting'), h.runtime.health.reply?.state]).toEqual(['pending', 'ready'])
  h.runtime.sources.register(probe)
  // A message whose Source was not installed is tried again after 5 seconds.
  await at(5000)
  expect([h.runtime.outbox.status('waiting'), sent.map(message => message.id)]).toEqual(['sent', ['waiting']])
})

it('keeps an image receipt pending while its Source is temporarily unregistered', async () => {
  const image = await h.attachments.saveImage({ data: Uint8Array.of(1), mediaType: 'image/png', name: 'capture.png' })
  const send = vi.fn(async () => 'sent' as const)
  const probe: SourceKind = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [], channel: { attachmentTypes: ['image/png'], send,
      link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  const unregister = h.runtime.sources.register(probe)
  const message: OutboundMessage = { id: 'waiting-image', channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply', attachments: [image] }
  h.runtime.outbox.send(message)
  unregister()
  const supports = vi.spyOn(h.runtime.sources, 'supportsAttachments'), has = vi.spyOn(h.attachments, 'has')
  await h.runtime.sendReplies()
  expect(h.runtime.store.receipts.get(message.id)).toMatchObject({ status: 'pending', attachments: [image] })
  expect(h.runtime.effects.pending('reply', message.id)).toBe(true)
  expect(supports).not.toHaveBeenCalled()
  expect(has).not.toHaveBeenCalled()
  expect(send).not.toHaveBeenCalled()
  h.runtime.sources.register(probe)
  await at(5000)
  expect(h.runtime.outbox.status(message.id)).toBe('sent')
  expect(send).toHaveBeenCalledOnce()
})

it('drops an already-queued image reply for a text-only channel and never retries it', async () => {
  const image = await h.attachments.saveImage({ data: Uint8Array.of(1), mediaType: 'image/png', name: 'capture.png' })
  const message: OutboundMessage = { id: 'old-image-reply', channel: feishu('1', 'x').channel!, text: 'Done', kind: 'reply', attachments: [image] }
  const lark = vi.mocked(Commands.prototype.lark)
  lark.mockClear()
  expect(() => h.runtime.outbox.send(message)).toThrow('cannot send these image attachments')
  expect(h.runtime.store.receipts.get(message.id)).toBeUndefined()
  h.runtime.store.receipts.add(message)
  h.runtime.effects.enqueue('reply', message.id, {})
  await h.runtime.sendReplies()
  expect(h.runtime.store.receipts.get(message.id)).toMatchObject({ status: 'dropped', dropped: { reason: 'attachmentUnsupported' }, attachments: [image] })
  expect(h.runtime.effects.pending('reply', message.id)).toBe(false)
  await at(300_000)
  expect(lark).not.toHaveBeenCalled()
})

it('settles permanent image failures and missing files, while temporary upload failures back off and retry', async () => {
  const image = await h.attachments.saveImage({ data: Uint8Array.of(1), mediaType: 'image/png', name: 'capture.png' })
  const send = vi.fn<NonNullable<SourceKind['channel']>['send']>()
  const probe: SourceKind = { kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [], channel: { attachmentTypes: ['image/png'], send,
      link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } }
  h.runtime.sources.register(probe)
  const message = (id: string): OutboundMessage => ({ id, channel: { source: 'probe', thread: 'probe:1', address: {} },
    text: 'Done', kind: 'reply', attachments: [image] })
  send.mockRejectedValueOnce(new PermanentAttachmentError('Image rejected'))
    .mockRejectedValueOnce(Object.assign(new Error('Storage read race'), { code: 'ENOENT' }))
    .mockRejectedValueOnce(new Error('Transient service failure'))
    .mockResolvedValue('sent')
  for (const id of ['permanent', 'missing-race', 'retry']) {
    h.runtime.outbox.send(message(id))
    await h.runtime.sendReplies()
  }
  expect(send.mock.calls[0]![0].attachments).toBe(h.attachments)
  expect(h.runtime.outbox.status('permanent')).toBe('dropped')
  expect(h.runtime.outbox.status('missing-race')).toBe('dropped')
  expect(h.runtime.outbox.status('retry')).toBe('pending')
  expect(h.runtime.store.receipts.get('missing-race')?.dropped?.reason).toBe('attachmentUnsupported')
  expect(h.runtime.effects.pending('reply', 'permanent')).toBe(false)
  expect(h.runtime.effects.pending('reply', 'missing-race')).toBe(false)
  expect(h.runtime.effects.pending('reply', 'retry')).toBe(true)
  h.runtime.outbox.send({ ...message('already-missing'), attachments: [{ ...image, id: 'deadbeef' }] })
  await h.runtime.sendReplies()
  expect(h.runtime.outbox.status('already-missing')).toBe('dropped')
  expect(send).toHaveBeenCalledTimes(3)
  await at(6000)
  expect(h.runtime.outbox.status('retry')).toBe('sent')
  expect(send).toHaveBeenCalledTimes(4)
})

it.each(['EIO', 'EMFILE', 'EACCES', 'ENOENT'])('classifies attachment preflight filesystem failure %s without losing retryable receipts', async code => {
  const image = await h.attachments.saveImage({ data: Uint8Array.of(1), mediaType: 'image/png', name: 'capture.png' })
  const send = vi.fn(async () => 'sent' as const)
  h.runtime.sources.register({ kind: 'probe', title: { zh: '探针', en: 'Probe' }, description: { zh: '', en: '' }, health: [],
    schema: z.object({}).strict(), fields: [], channel: { attachmentTypes: ['image/png'], send,
      link: () => ({ url: '', label: { zh: '探针', en: 'Probe' } }) } })
  vi.spyOn(h.attachments, 'has').mockImplementationOnce(() => { throw Object.assign(new Error('Synthetic storage failure'), { code }) })
  const id = 'filesystem-check'
  h.runtime.outbox.send({ id, channel: { source: 'probe', thread: 'probe:1', address: {} }, text: 'Done', kind: 'reply', attachments: [image] })
  await h.runtime.sendReplies()
  expect(send).not.toHaveBeenCalled()
  if (code === 'ENOENT') {
    expect(h.runtime.store.receipts.get(id)).toMatchObject({ status: 'dropped', dropped: { reason: 'attachmentUnsupported' } })
    expect(h.runtime.effects.pending('reply', id)).toBe(false)
  } else {
    expect(h.runtime.outbox.status(id)).toBe('pending')
    expect(h.runtime.effects.pending('reply', id)).toBe(true)
    expect(h.runtime.store.db.prepare("SELECT attempts FROM effect WHERE kind = 'reply' AND key = ?").get(id)?.attempts).toBe(1)
  }
  await at(6000)
  expect(h.runtime.outbox.status(id)).toBe(code === 'ENOENT' ? 'dropped' : 'sent')
  expect(send).toHaveBeenCalledTimes(code === 'ENOENT' ? 0 : 1)
})
