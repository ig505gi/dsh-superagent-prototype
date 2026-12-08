/** Native Paseo image delivery through the real adapter, durable receipts, and the private resource gateway. */
import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import * as fs from 'node:fs'
import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type StoredImageRef } from '../src/core/model.ts'
import { dingtalkKind, dingtalkTrigger, receiveDingtalk } from '../src/sources/dingtalk.ts'
import type { DingtalkLookup } from '../src/sources/dingtalk-media.ts'
import type { UserMessage } from '../src/runtime/types.ts'
import { deliveryReference } from '../src/runtime/envelope.ts'
import { managedFixture, type ManagedFixture } from './fixtures/paseo-runtime.ts'
import { trashSync } from './fixtures/trash.ts'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof fs>()
  return { ...actual, statSync: vi.fn(actual.statSync), writeFileSync: vi.fn(actual.writeFileSync) }
})

let fixture: ManagedFixture | undefined
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (fixture) { await fixture.close(); trashSync(fixture.root); fixture = undefined }
  vi.restoreAllMocks()
})
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXGkAAAAASUVORK5CYII=', 'base64')
const save = async (f: ManagedFixture, data: Uint8Array = pixel, source: StoredImageRef['source'] = 'message'): Promise<StoredImageRef> => {
  const { id, mediaType, name, bytes } = await f.adapter.context.attachments.saveImage({ data, mediaType: 'image/png', name: 'pixel.png' })
  return { id, mediaType, name, bytes, source }
}
const imageBlocks = (refs: readonly StoredImageRef[]): UserMessage['content'] => refs.map(({ id, mediaType, name }) => ({ type: 'image', attachment: { id, mediaType, name } }))
const input = (id: string, refs: readonly StoredImageRef[]): UserMessage => ({ id, role: 'user', content: [{ type: 'text', text: `Image request ${id} (orchestrator_read lists the image resources)` }, ...imageBlocks(refs)], source: { kind: 'dsh-superagent' } })
const message = (id: string, fields: Record<string, unknown> = {}) => ({ msgId: id, conversationId: 'group', conversationType: '2' as const,
  senderStaffId: 'alice', robotCode: 'robot', createAt: Date.now(), isInAtList: true, msgtype: 'text', text: { content: 'Check the screenshots' }, ...fields })
const configureDingtalk = (f: ManagedFixture) => {
  const { runtime } = f, settings = runtime.store.settings()
  runtime.sources.register({ ...dingtalkKind, channel: { ...dingtalkKind.channel!, send: vi.fn(async () => 'sent' as const) } })
  runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: { groups: [{ id: 'group' }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, dingtalk: { allowed: [{ id: 'alice' }], admission: {} } } } })
}

it('carries a real worker screenshot through the private report gateway, native main preview, on-demand read and DingTalk outbox', async () => {
  const f = fixture = await managedFixture(), master = f.runtime.masterId, { runtime } = f
  runtime.sources.register(dingtalkKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, dingtalk: { enabled: true, config: { groups: [{ id: 'group' }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, dingtalk: { allowed: [{ id: 'alice' }], admission: {} } } } })
  vi.stubEnv('DINGTALK_CLIENT_ID_FILE', undefined); vi.stubEnv('DINGTALK_CLIENT_SECRET_FILE', undefined)
  vi.stubEnv('DINGTALK_CLIENT_ID', randomUUID()); vi.stubEnv('DINGTALK_CLIENT_SECRET', 'synthetic-report-secret')
  const realFetch = globalThis.fetch, groupMessages: { msgKey: string; msgParam: string; openConversationId: string }[] = []
  const upload = vi.fn(async (body: FormData) => {
    expect(Buffer.from(await (body.get('media') as Blob).arrayBuffer())).toEqual(pixel)
    return Response.json({ errcode: 0, media_id: '@acceptance-image' })
  })
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input)
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input, init)
    if (url.pathname.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'synthetic-report-token', expireIn: 7200 })
    if (url.pathname === '/media/upload') return upload(init!.body as FormData)
    if (url.pathname.endsWith('/robot/groupMessages/send')) {
      groupMessages.push(JSON.parse(String(init!.body)))
      return Response.json({ processQueryKey: 'sent' })
    }
    throw new Error('Unexpected external request in test')
  })
  const request = dingtalkTrigger(message('acceptance'))
  runtime.receive(request); await runtime.idle()
  const call = async (owner: string, name: string, args: unknown) => (await f.rpc(owner, 'tool', { name, args })).json()
  expect(await call(master, 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: request.id, title: 'UI acceptance',
    worktree_name: 'ui-acceptance', acknowledgement: 'Received' }] })).not.toHaveProperty('isError')
  await runtime.idle()
  const ticket = runtime.store.tickets.list().find(item => item.origin.triggerId === request.id)!, worker = `worker-${ticket.id}`
  const cwd = f.adapter.binding(worker).cwd
  await mkdir(cwd, { recursive: true })
  await writeFile(join(cwd, 'acceptance.png'), pixel)
  expect(await call(worker, 'orchestrator_report', { state: 'progress', summary: 'UI screenshot', screenshots: ['acceptance.png'] })).not.toHaveProperty('isError')
  await runtime.idle()
  const ref = runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report!.attachments![0]!
  const relay = f.daemon.sent.find(row => row.agentId === f.adapter.binding(master).agentId && row.text.includes('"kind":"worker_report"'))!
  expect(relay.images).toEqual([{ data: pixel.toString('base64'), mimeType: 'image/png' }])
  const read = `ticket/${ticket.id}/attachment/${ref.id}`
  expect(relay.text).toContain(read)
  expect(relay.text).not.toContain(cwd)
  // The subsequent text-only report must not invalidate the earlier relay's read path or its reply attachment.
  expect(await call(worker, 'orchestrator_report', { state: 'ready', summary: 'UI verified' })).not.toHaveProperty('isError')
  await runtime.idle()
  const assignment = runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!
  expect(assignment.report?.attachments).toBeUndefined()
  expect(assignment.attachments).toEqual([ref])
  const viewed = await call(master, 'orchestrator_read', { resource: read })
  expect(viewed.content).toContainEqual({ type: 'image', data: pixel.toString('base64'), mimeType: 'image/png' })
  expect(viewed.structuredContent).toEqual({ attachment_id: ref.id, media_type: 'image/png', bytes: pixel.length, name: 'acceptance.png',
    image: { id: ref.id, mediaType: 'image/png', name: 'acceptance.png' } })
  const reply = await call(master, 'orchestrator_reply', { purpose: 'result', ticket_id: ticket.id, text: 'UI verified', attachment_ids: [ref.id] })
  expect(reply.structuredContent).toEqual({ status: 'sent' })
  expect(upload).toHaveBeenCalledTimes(1)
  expect(groupMessages).toHaveLength(2)
  expect(groupMessages[1]).toMatchObject({ openConversationId: 'group', msgKey: 'sampleMarkdown' })
  expect(JSON.parse(groupMessages[1]!.msgParam).text).toContain('![acceptance.png](@acceptance-image)')
})

it('retires partially written and uncommitted attachment files after a storage or Engine.report failure', async () => {
  const f = fixture = await managedFixture(), storage = f.adapter.context.attachments
  const original = await save(f), directory = join(f.root, 'attachments')
  const { ticket, owner } = await f.acceptedTicket(), cwd = f.adapter.binding(owner).cwd
  await mkdir(cwd, { recursive: true })
  await Promise.all(['first.png', 'second.png'].map(name => writeFile(join(cwd, name), pixel)))
  const before = await readdir(directory), previous = f.runtime.store.tickets.get(ticket.id)
  const report = async (screenshots: string[], extra: Record<string, unknown> = {}) => (await f.rpc(owner, 'tool', {
    name: 'orchestrator_report', args: { state: 'progress', summary: 'Test screenshots', screenshots, ...extra },
  })).json()
  const realSave = storage.saveImage.bind(storage), saveImage = vi.spyOn(storage, 'saveImage')
  saveImage.mockImplementationOnce(realSave).mockRejectedValueOnce(new Error('Synthetic second image write failure'))
  expect(await report(['first.png', 'second.png'])).toMatchObject({ isError: true })
  expect(await readdir(directory)).toEqual(before)
  expect(f.runtime.store.tickets.get(ticket.id)).toEqual(previous)
  const error = await report(['first.png'], { state: 'ready', human_action: 'Invalid combined report' })
  expect(error).toMatchObject({ isError: true })
  expect(await readdir(directory)).toEqual(before)
  expect(f.runtime.store.tickets.get(ticket.id)).toEqual(previous)
  expect(storage.has(original.id)).toBe(true)

  const originalWrite = (await vi.importActual<typeof fs>('node:fs')).writeFileSync
  const write = vi.mocked(fs.writeFileSync).mockClear().mockImplementationOnce((file, data) => {
    originalWrite(file, Buffer.from(data as Uint8Array).subarray(0, 1))
    throw Object.assign(new Error('Synthetic partial write failure'), { code: 'EIO' })
  })
  try {
    await expect(storage.saveImage({ data: pixel, mediaType: 'image/png', name: 'partial.png' })).rejects.toMatchObject({ code: 'EIO' })
    expect(write).toHaveBeenCalledOnce()
    expect(await readdir(directory)).toEqual(before)
  } finally { write.mockReset().mockImplementation(originalWrite) }
})

it.each(['ENOENT', 'EIO', 'EMFILE', 'EACCES'])('distinguishes missing attachments from actual stat failure %s', async code => {
  const f = fixture = await managedFixture(), storage = f.adapter.context.attachments, ref = await save(f)
  const error = Object.assign(new Error('Synthetic attachment stat failure'), { code })
  expect(storage.size(ref.id)).toBe(pixel.length)
  const originalStat = (await vi.importActual<typeof fs>('node:fs')).statSync
  const stat = vi.mocked(fs.statSync).mockClear().mockImplementationOnce(() => { throw error })
  try {
    if (code === 'ENOENT') expect(storage.has(ref.id)).toBe(false)
    else expect(() => storage.has(ref.id)).toThrow(error)
    expect(stat).toHaveBeenCalledOnce()
    expect(storage.has(ref.id)).toBe(true)
    expect(storage.has(randomUUID())).toBe(false)
  } finally { stat.mockReset().mockImplementation(originalStat) }
})

it('delivers candidates, initial assignments and numbered picture answers natively while keeping every read path and no base64 in the ledger', async () => {
  const f = fixture = await managedFixture(), master = f.runtime.masterId
  configureDingtalk(f)
  const refs = await Promise.all(Array.from({ length: 6 }, (_, i) => save(f, pixel, i === 1 ? 'reply' : 'message')))
  const trigger = dingtalkTrigger(message('origin'), undefined, refs, { messageId: 'quoted', text: 'Earlier screenshot', images: [refs[1]!] })
  f.runtime.receive(trigger); await f.runtime.idle()
  const candidate = f.daemon.sent.find(row => row.agentId === f.adapter.binding(master).agentId && row.text.includes('"kind":"candidate"'))!
  expect(candidate.images).toEqual(refs.slice(0, 4).map(() => ({ data: pixel.toString('base64'), mimeType: 'image/png' })))
  for (const ref of refs) expect(candidate.text).toContain(`trigger/${trigger.id}/image/${ref.id}`)
  expect(candidate.text).toContain('orchestrator_read')
  const route = await (await f.rpc(master, 'tool', { name: 'orchestrator_route', args: { decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'Check screenshots', worktree_name: 'screenshots', acknowledgement: 'Received' }] } })).json()
  expect(route).not.toHaveProperty('isError')
  await f.runtime.idle()
  const ticket = f.runtime.store.tickets.list().find(item => item.origin.triggerId === trigger.id)!, worker = `worker-${ticket.id}`
  const assignment = f.daemon.sent.find(row => row.agentId === f.adapter.binding(worker).agentId && row.text.includes('"trigger":'))!
  expect(assignment.images).toEqual(candidate.images)
  for (const ref of refs) expect(assignment.text).toContain(`trigger/${trigger.id}/image/${ref.id}`)

  // The on-demand channel gives both permitted roles the actual image, with no server path or duplicated base64 in text.
  const read = `trigger/${trigger.id}/image/${refs[5]!.id}`
  for (const owner of [master, worker]) {
    const result = await (await f.rpc(owner, 'tool', { name: 'orchestrator_read', args: { resource: read } })).json() as { content: { type: string; data?: string; text?: string }[]; structuredContent: unknown }
    expect(result.structuredContent).toMatchObject({ attachment_id: refs[5]!.id, image: { id: refs[5]!.id, mediaType: 'image/png', name: 'pixel.png' } })
    expect(result.content.filter(block => block.type === 'image')).toEqual([{ type: 'image', data: pixel.toString('base64'), mimeType: 'image/png' }])
    expect(JSON.stringify(result.structuredContent)).not.toContain(f.root)
    expect(result.content[0]!.text).not.toContain(pixel.toString('base64'))
  }

  f.runtime.engine.report(ticket.id, { state: 'blocked', summary: 'Need a screenshot', question: 'Which one?' })
  const downloadCode = 'synthetic-answer-image-code'
  vi.spyOn(dns as { lookup: DingtalkLookup }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }])
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ accessToken: 'synthetic-image-token' }))
    .mockResolvedValueOnce(Response.json({ downloadUrl: 'https://files.example.invalid/answer' })).mockResolvedValueOnce(new Response(pixel)))
  try {
    await receiveDingtalk(f.runtime.context(dingtalkKind), message('answer', { msgtype: 'richText', content: { richText: [
      { text: `回复工单 ${ticket.id}：这张` }, { type: 'picture', downloadCode },
    ] } }), { account: { clientId: randomUUID(), clientSecret: 'synthetic-secret' } })
  } finally { vi.unstubAllGlobals() }
  await f.runtime.idle()
  const answer = f.runtime.store.read.recentTriggers().find(item => item.meta.messageId === 'answer')!
  expect(answer.meta.answerToTicket).toBe(ticket.id)
  const answerRef = (answer.meta.images as StoredImageRef[])[0]!
  const followup = f.daemon.sent.find(row => row.agentId === f.adapter.binding(worker).agentId && row.text.includes(`trigger/${answer.id}/image/${answerRef.id}`))!
  expect(followup.images).toEqual([{ data: pixel.toString('base64'), mimeType: 'image/png' }])
  for (const owner of [master, worker]) await f.sync(owner)
  const ledger = f.adapter.state.db.prepare('SELECT value FROM runtime_record').all().map(row => String(row.value)).join('\n')
  expect(ledger).not.toContain(pixel.toString('base64'))
  expect(ledger).not.toContain(downloadCode)
  expect(f.adapter.state.list('delivery', master).find(row => row.remoteId === candidate.messageId)?.message.content.filter(block => block.type === 'image')).toEqual(imageBlocks(refs.slice(0, 4)))
})

it.each([
  { sizes: [80, 80, 80, 80, 80, 80], expected: [80, 80, 80, 80] },
  { sizes: [4_000_001, 4_000_000, 4_000_000, 80], expected: [4_000_000, 4_000_000] },
])('rechecks hard native limits against actual bytes, including direct UserMessage input (%#)', async ({ sizes, expected }) => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId
  const images = await Promise.all(sizes.map(size => save(f, Buffer.alloc(size, 0x61))))
  await f.adapter.agent(owner).steer(input('limits', images))
  const sent = f.daemon.sent.at(-1)!
  expect(sent.images?.map(image => Buffer.from(image.data, 'base64').byteLength)).toEqual(expected)
  expect(sent.text).toContain('[image omitted by inline limits:')
  expect(sent.text).toContain('orchestrator_read')
  const row = f.adapter.state.get('delivery', `${owner}:limits`)
  expect(row?.body).toEqual(sent.text)
  expect(deliveryReference(sent.text)?.id).toBe('limits')
})

it('degrades missing queued images without blocking flushQueued or changing the delivery identity', async () => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, { agentId } = f.adapter.binding(owner)
  const valid = await save(f), missing = { ...valid, id: randomUUID() }
  f.daemon.status(agentId, 'running')
  await vi.waitFor(() => expect(f.adapter.agent(owner).status).toBe('running'))
  await f.adapter.agent(owner).followup(input('queued-image', [missing, valid]))
  expect(f.daemon.sent).toHaveLength(0)
  f.daemon.status(agentId, 'idle')
  await vi.waitFor(() => expect(f.adapter.state.get('delivery', `${owner}:queued-image`)?.acceptedAt).toBeTruthy())
  const sent = f.daemon.sent[0]!
  expect(sent.text).toContain(`[image unavailable: ${missing.id}]`)
  expect(sent.images).toEqual([{ data: pixel.toString('base64'), mimeType: 'image/png' }])
  expect(deliveryReference(sent.text)?.id).toBe('queued-image')
  await f.sync(owner)
  expect(f.adapter.state.get('delivery', `${owner}:queued-image`)?.consumedAt).toBeTruthy()
})

it.each(['Provider does not support images', 'Unsupported image format', 'HTTP 413 Request entity too large'])('downgrades only clearly rejected image requests (%s)', async diagnostic => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, ref = await save(f)
  const send = vi.spyOn(f.daemon.client, 'sendAgentMessage').mockRejectedValueOnce(new Error(diagnostic))
  const message = input('downgraded', [ref])
  await f.adapter.agent(owner).steer(message)
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[0]![2]?.images).toHaveLength(1)
  expect(send.mock.calls[1]![2]?.images).toBeUndefined()
  expect(send.mock.calls[0]![2]?.messageId).toEqual(send.mock.calls[1]![2]?.messageId)
  expect(send.mock.calls[1]![1]).toContain('Inline images were rejected. Use orchestrator_read')
  expect(f.adapter.state.get('delivery', `${owner}:downgraded`)).toMatchObject({ body: send.mock.calls[1]![1], imageFallback: true, acceptedAt: expect.any(String) })
  // Rebuilt native history can identify the actual downgraded frame without the daemon's client ID.
  const { agentId } = f.adapter.binding(owner)
  f.daemon.history.get(agentId)![0]!.item = { type: 'user_message', messageId: 'rebuilt-downgraded', text: send.mock.calls[1]![1] }
  await f.sync(owner)
  expect(f.adapter.state.get('delivery', `${owner}:downgraded`)?.consumedAt).toBeTruthy()
  await f.adapter.agent(owner).steer(message)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each(['Daemon disconnected during image delivery', 'Timed out sending images', 'HTTP 503 unsupported image input', 'HTTP 400 unknown request failure'])('surfaces transport or unclassified errors without sending a text fallback (%s)', async diagnostic => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, ref = await save(f)
  const error = new Error(diagnostic), send = vi.spyOn(f.daemon.client, 'sendAgentMessage').mockRejectedValueOnce(error)
  await expect(f.adapter.agent(owner).steer(input('failed', [ref]))).rejects.toBe(error)
  expect(send).toHaveBeenCalledTimes(1)
  expect(f.adapter.state.get('delivery', `${owner}:failed`)?.acceptedAt).toBeUndefined()
  expect(f.adapter.state.get('delivery', `${owner}:failed`)?.imageFallback).toBeUndefined()
})

it('does not resend a text fallback if the remote timeline already holds the image input', async () => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, ref = await save(f)
  const deliver = f.daemon.client.sendAgentMessage.bind(f.daemon.client)
  const send = vi.spyOn(f.daemon.client, 'sendAgentMessage').mockImplementationOnce(async (...args) => {
    await deliver(...args); throw new Error('Unsupported image format')
  })
  await expect(f.adapter.agent(owner).steer(input('held-image', [ref]))).rejects.toThrow('Unsupported image format')
  expect(send).toHaveBeenCalledTimes(1)
  expect(f.adapter.state.get('delivery', `${owner}:held-image`)).toMatchObject({ consumedAt: expect.any(String), acceptedAt: expect.any(String) })
  expect(f.adapter.state.get('delivery', `${owner}:held-image`)?.imageFallback).toBeUndefined()
})

it('wakes interrupted inputs across timeline epochs without retransmitting the original image', async () => {
  const f = fixture = await managedFixture(), owner = f.runtime.masterId, ref = await save(f), { agentId } = f.adapter.binding(owner)
  const message = input('interrupted-image', [ref])
  await f.adapter.agent(owner).steer(message)
  await f.sync(owner)
  const consumedAt = f.adapter.state.get('delivery', `${owner}:interrupted-image`)?.consumedAt
  expect(consumedAt).toBeTruthy()
  f.daemon.timelineEpoch = 'restarted-image'; f.daemon.status(agentId, 'idle')
  await f.adapter.reconcile()
  expect(f.daemon.sent).toHaveLength(2)
  expect(f.daemon.sent[0]?.images).toHaveLength(1)
  expect(f.daemon.sent[1]?.images).toBeUndefined()
  expect(f.daemon.sent[1]?.text).toContain('Continue the previously delivered application input')
  await f.adapter.reconcile()
  expect(f.daemon.sent).toHaveLength(2)
  expect(f.adapter.state.get('delivery', `${owner}:interrupted-image`)?.consumedAt).toBe(consumedAt)
})

it('reads stored bytes by validated attachment id and refuses paths outside the attachment directory', async () => {
  const f = fixture = await managedFixture(), ref = await save(f), attachments = f.adapter.context.attachments
  expect(await attachments.read(ref.id)).toEqual(pixel)
  for (const bad of ['../fixture.png', 'a/b', '.', 'ABC', '']) await expect(attachments.read(bad)).rejects.toThrow('Invalid attachment ID')
  const outside = join(f.root, 'outside-fixture.png'), alias = randomUUID()
  await writeFile(outside, pixel)
  await symlink(outside, join(f.root, 'attachments', alias))
  await expect(attachments.read(alias)).rejects.toThrow('outside its allowed directory')
})
