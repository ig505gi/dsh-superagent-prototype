import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Engine, MemoryRepositories, key, type Candidate, type OutboundMessage, type StoredImageRef, type Ticket } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { apply as applyDingtalk, dingtalkKind, dingtalkTrigger, pendingThread, receiveDingtalk, sendDingtalk, sendDingtalkImageMessage } from '../src/sources/dingtalk.ts'
import { gitlabKind, pollGitlab, pollMr } from '../src/sources/gitlab.ts'
import { claimMr, mrEndNotices, type GitlabMr } from '../src/sources/gitlab-mr.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { PermanentAttachmentError, type SourceAttachments } from '../src/sources/kind.ts'
import { uploadDingtalkImage, type DingtalkLookup } from '../src/sources/dingtalk-media.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { resolveGitlab } from '../src/deployment.ts'
import { composePrompt, defaultPrompts } from '../src/app/prompts.ts'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'
import { trashSync } from './fixtures/trash.ts'

const message = (id: string, overrides: Record<string, unknown> = {}) => ({ msgId: id, conversationId: 'cid-group', conversationType: '2' as const,
  senderStaffId: 'alice', senderNick: 'Alice', robotCode: 'bot', createAt: 1_760_000_000_000, msgtype: 'text' as const,
  text: { content: 'Change the button' }, isInAtList: true, ...overrides })
const mr = (overrides: Partial<GitlabMr> = {}): GitlabMr => ({ iid: 7, title: 'Change the button', state: 'opened',
  web_url: 'https://gitlab.example.com/team/app/-/merge_requests/7', author: { username: 'agent' }, source_branch: 'agent/change',
  source_project_id: 3, target_project_id: 3, sha: 'head-1', head_pipeline: { id: 5, sha: 'head-1', status: 'running' }, ...overrides })

const imageData = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
const mediaAccount = { clientId: 'fixture-media-app', clientSecret: 'fixture-media-secret' }
function mockMedia(failed: readonly string[] = []) {
  vi.spyOn(dns as { lookup: DingtalkLookup }, 'lookup').mockResolvedValue([{ address: '8.8.8.8', family: 4 }])
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const address = String(url)
    if (address.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'fixture-media-token' })
    if (address.endsWith('/robot/messageFiles/download')) {
      const { downloadCode } = JSON.parse(String(init?.body)) as { downloadCode: string }
      return Response.json({ downloadUrl: `https://media.example.invalid/image?code=${encodeURIComponent(downloadCode)}` })
    }
    if (failed.includes(new URL(address).searchParams.get('code') ?? '')) throw new Error(`Download failed: ${address}`)
    return new Response(imageData, { headers: { 'content-type': 'image/png' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function harness(groups = ['cid-group']) {
  const repo = new MemoryRepositories(), outgoing: OutboundMessage[] = [], candidates: Candidate[] = []
  const settings = SettingsSchema.parse({ sources: { dingtalk: { enabled: true, config: { groups: groups.map(id => ({ id })) } },
    gitlab: { enabled: true, config: { host: 'gitlab.example.com', project: 'team/app', cli: 'glab' } } },
    policy: { sources: { dingtalk: { allowed: [{ id: 'alice' }] } } } })
  const sources = new SourceRegistry(() => settings)
  sources.register(dingtalkKind); sources.register(gitlabKind)
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: sources, policy: () => settingsPolicy(settings, sources),
    assessor: { request: candidate => { candidates.push(candidate) }, release: () => {} }, executor,
    outbox: { send: item => outgoing.push(item), status: () => undefined, withdraw: () => {} },
    prepareTicket: ticket => ({ ...ticket, execution: { name: 'change', directory: '/tmp/ticket', assignment: '' } }) })
  const deployment = testDeployment({ repository: 'team/app', forge: { kind: 'gitlab', host: 'gitlab.example.com', cli: 'glab', login: 'agent', noreply: 'agent@example.com' } })
  const state = new Map<string, unknown>()
  const run = vi.fn(async () => JSON.stringify(mr()))
  const commands = { run, withSignal() { return this } }
  const attachments: SourceAttachments = {
    imageLimits: { maxImageBytes: 10_000_000, maxMessageImageBytes: 20_000_000 },
    saveImage: vi.fn(async ({ data, mediaType, name }) => ({ id: randomUUID(), mediaType, name, bytes: data.byteLength })),
    retireImage: vi.fn(async () => {}),
    read: vi.fn(async () => imageData),
    size: () => imageData.length,
    has: () => true,
  }
  const patchThread = (threadKey: string, meta: Record<string, unknown>) => {
    const thread = repo.threads.get(threadKey)
    if (thread) { thread.meta = { ...thread.meta, ...meta }; repo.threads.save(thread) }
  }
  const ctx = { deployment, commands, attachments, ready: Promise.resolve(), configured: () => true,
    config: (kind: string) => sources.instance(kind)?.config, receive: (trigger: Parameters<Engine['receive']>[0]) => engine.receive(trigger),
    atomic: <T>(work: () => T) => repo.atomic(work),
    state: { get: (name: string) => state.get(name), set: (name: string, value: unknown) => { state.set(name, value) }, keys: () => [] },
    tickets: { get: repo.tickets.get, open: repo.tickets.open, bindThread: (id: string, ref: { source: string; id: string }, own: boolean) => { engine.bindThread(id, ref, own) },
      threadClosed: (ref: { source: string; id: string }, outcome: 'merged' | 'closed', at: string) => { engine.threadClosed(ref, outcome, at) } },
    threads: { get: repo.threads.get, subscribed: () => repo.threads.list(), patch: patchThread,
      describe: (id: string, value: unknown) => patchThread(id, { description: value }) },
    triggers: { get: repo.triggers.get, latest: () => undefined, recentBySender: () => [], recentByChannel: () => [] },
    receipt: (id: string) => outgoing.find(item => item.id === id), directAnswer: () => undefined, notify: (item: OutboundMessage) => outgoing.push(item),
    report: () => {} } as unknown as SourceContext
  const accept = async () => {
    await receiveDingtalk(ctx, message('first'))
    engine.evaluateDue()
    const candidate = candidates.at(-1)!
    const decision = engine.decide(candidate.triggers[0]!.id, { kind: 'accept', evalId: candidate.evalId, title: 'Change', scope: 'Change', reason: 'requested' })
    const ticket = repo.tickets.get(decision.ticketId!)!
    engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id)
    return repo.tickets.get(ticket.id)!
  }
  return { repo, engine, ctx, state, run, attachments, outgoing, executor, accept }
}

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('DingTalk intake', () => {
  beforeEach(() => {
    for (const key of ['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_ID_FILE', 'DINGTALK_CLIENT_SECRET', 'DINGTALK_CLIENT_SECRET_FILE']) {
      vi.stubEnv(key, undefined)
    }
  })

  it('registers the Stream callback, acknowledges intake and reconnects after a disconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-credentials-'))
    onTestFinished(() => trashSync(dir))
    const idFile = join(dir, 'id'), secretFile = join(dir, 'secret')
    await Promise.all([writeFile(idFile, 'test-app\n', { mode: 0o600 }), writeFile(secretFile, 'test-secret\r\n', { mode: 0o600 })])
    vi.stubEnv('DINGTALK_CLIENT_ID_FILE', idFile)
    vi.stubEnv('DINGTALK_CLIENT_SECRET_FILE', secretFile)
    const clients: DWClient[] = []
    const connect = vi.spyOn(DWClient.prototype, 'connect').mockImplementation(async function (this: DWClient) { clients.push(this); this.connected = true })
    vi.spyOn(DWClient.prototype, 'disconnect').mockImplementation(function (this: DWClient) { this.connected = false })
    const ack = vi.spyOn(DWClient.prototype, 'socketCallBackResponse').mockImplementation(() => {})
    const h = harness(), disposers: (() => unknown)[] = []
    const host = { sources: { register: () => () => {} }, context: () => h.ctx }
    applyDingtalk({ orchestrator: host, effect: (work: () => () => unknown) => { disposers.push(work()) } } as never)
    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1))
      const first = clients[0]!
      expect(first.config).toMatchObject({ clientId: 'test-app', clientSecret: 'test-secret' })
      first.emit(TOPIC_ROBOT, { headers: { messageId: 'delivery-1' }, data: JSON.stringify(message('stream')) })
      await vi.waitFor(() => expect(ack).toHaveBeenCalledWith('delivery-1', null))
      expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'stream'))).toBeDefined()
      const fetchMock = mockMedia()
      first.emit(TOPIC_ROBOT, { headers: { messageId: 'delivery-image' }, data: JSON.stringify(message('stream-image', { msgtype: 'picture', content: { pictureDownloadCode: 'stream-image-code' } })) })
      await vi.waitFor(() => expect(ack).toHaveBeenCalledWith('delivery-image', null))
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'stream-image'))?.meta.images).toEqual([expect.objectContaining({ source: 'message', mediaType: 'image/png' })])
      first.connected = false
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2), { timeout: 7000 })
    } finally { await disposers[1]!() }
  }, 10000)
  it.each(['DINGTALK_CLIENT_ID', 'DINGTALK_CLIENT_SECRET'])('rejects conflicting sources for %s before opening a Stream or sending', async name => {
    vi.stubEnv(name, 'synthetic-credential')
    vi.stubEnv(`${name}_FILE`, '/example/credential')
    const detail = `Set only one of ${name} and ${name}_FILE`
    const connect = vi.spyOn(DWClient.prototype, 'connect').mockResolvedValue()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const h = harness(), report = vi.spyOn(h.ctx, 'report'), disposers: (() => unknown)[] = []
    const host = { sources: { register: () => () => {} }, context: () => h.ctx }
    applyDingtalk({ orchestrator: host, effect: (work: () => () => unknown) => { disposers.push(work()) } } as never)
    try {
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith('dingtalk', { state: 'error', detail }))
      const trigger = dingtalkTrigger(message('first'))
      await expect(sendDingtalk({} as never, { id: 'out-1', channel: trigger.channel!, text: 'Done', kind: 'reply' })).rejects.toThrow(detail)
      expect(connect).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    } finally { await disposers[1]!() }
  })
  it('requires an absolute readable credential file and omits its path from errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dingtalk-credentials-'))
    onTestFinished(() => trashSync(dir))
    const trigger = dingtalkTrigger(message('first'))
    const send = () => sendDingtalk({} as never, { id: 'out-1', channel: trigger.channel!, text: 'Done', kind: 'reply' })
    vi.stubEnv('DINGTALK_CLIENT_ID', 'test-app')
    vi.stubEnv('DINGTALK_CLIENT_SECRET_FILE', 'relative')
    await expect(send()).rejects.toThrow(/^DINGTALK_CLIENT_SECRET_FILE must be an absolute path$/)
    vi.stubEnv('DINGTALK_CLIENT_SECRET_FILE', join(dir, 'missing'))
    await expect(send()).rejects.toThrow(/^Cannot read DINGTALK_CLIENT_SECRET_FILE$/)
  })
  it('creates a ticket, routes its question to the original group and delivers the answer to that ticket', async () => {
    const h = harness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Choose A or B' })
    h.engine.reply({ ticketId: ticket.id, purpose: 'attention', question: 'Choose A or B', text: 'Choose A or B' })
    expect(h.outgoing.at(-1)?.channel.address).toEqual({ conversationId: 'cid-group', robotCode: 'bot' })
    await receiveDingtalk(h.ctx, message('answer', { text: { content: `工单 ${ticket.id.slice(0, 8)} 选 A` } }))
    const answer = h.repo.triggers.get(key('dingtalk', 'cid-group', 'answer'))!
    expect(h.repo.triggers.disposition(answer.id)?.fanout).toEqual([ticket.id])
    expect(answer.threads).toEqual(h.repo.triggers.get(ticket.origin.triggerId)!.threads)
    expect(answer.meta).toMatchObject({ answerToTicket: ticket.id, answerToQuestion: 'Choose A or B' })
    expect(h.executor.deliver).toHaveBeenCalled()
    expect(h.engine.receive(answer)).toBe('duplicate')
    h.engine.report(ticket.id, { state: 'progress', summary: 'Applied A', question: null })
    const count = h.outgoing.length
    await receiveDingtalk(h.ctx, message('answer', { text: { content: `工单 ${ticket.id.slice(0, 8)} 选 A` } }))
    expect(h.outgoing).toHaveLength(count)
  })
  it('refuses malformed, closed, ambiguous and cross-group answers without starting work, even on redelivery', async () => {
    const h = harness(['cid-group', 'cid-second']), ticket = await h.accept()
    const prefix = ticket.id.slice(0, 8), content = `回复工单 ${prefix}：选 B`
    const receive = vi.spyOn(h.ctx, 'receive'), notify = vi.spyOn(h.ctx, 'notify')
    await receiveDingtalk(h.ctx, message('no-question', { text: { content } }))
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Decision needed', question: 'A or B?' })
    await receiveDingtalk(h.ctx, message('no-question', { text: { content } }))
    expect(notify).toHaveBeenCalledTimes(1)
    await receiveDingtalk(h.ctx, message('invalid', { text: { content: '回复工单 xyz：A' } }))
    await receiveDingtalk(h.ctx, message('no-answer', { text: { content: `回复工单 ${prefix}：` } }))
    await receiveDingtalk(h.ctx, message('cross', { conversationId: 'cid-second', text: { content } }))
    expect(notify.mock.calls.at(-1)![0].channel.address.conversationId).toBe('cid-second')
    await receiveDingtalk(h.ctx, message('different-bot', { robotCode: 'other-bot', text: { content } }))
    const waiting = h.repo.tickets.get(ticket.id)!
    h.repo.tickets.save({ ...waiting, id: prefix + '1'.repeat(24) })
    await receiveDingtalk(h.ctx, message('ambiguous', { text: { content } }))
    expect(receive).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(6)

    // A full ID disambiguates the first ticket. A normal status question stays a new mention.
    await receiveDingtalk(h.ctx, message('selected', { text: { content: `回复工单 ${ticket.id}：B` } }))
    expect(receive.mock.calls.at(-1)![0].meta.answerToTicket).toBe(ticket.id)
    await receiveDingtalk(h.ctx, message('status', { text: { content: `请问工单 ${prefix} 进度如何？` } }))
    expect(receive.mock.calls.at(-1)![0].threads[0]!.id).toBe('cid-group:status')
    h.engine.stopTicket(ticket.id)
    const received = receive.mock.calls.length
    await receiveDingtalk(h.ctx, message('ended', { text: { content: `回复工单 ${ticket.id}：B` } }))
    expect(receive).toHaveBeenCalledTimes(received)
    expect(notify).toHaveBeenCalledTimes(7)
  })
  it('allows a numbered answer only in the group that received this question on a multi-group ticket', async () => {
    const h = harness(['cid-group', 'cid-second']), ticket = await h.accept()
    // Attach a second group's conversation before the worker asks that person a question.
    await receiveDingtalk(h.ctx, message('asker', { conversationId: 'cid-second' }))
    const second = h.repo.triggers.get(key('dingtalk', 'cid-second', 'asker'))!
    h.engine.attach(ticket.id, second.id)
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Ask in the second group', question: 'Which date?', askedBy: second.id })
    h.engine.reply({ ticketId: ticket.id, purpose: 'attention', question: 'Which date?', text: 'Which date?' })
    expect(h.outgoing.at(-1)?.channel).toEqual(second.channel)
    const text = { content: `回复工单 ${ticket.id}：明天` }
    await receiveDingtalk(h.ctx, message('wrong-group', { text }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'wrong-group'))).toBeUndefined()
    await receiveDingtalk(h.ctx, message('right-group', { conversationId: 'cid-second', text }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-second', 'right-group'))).toMatchObject({ threads: second.threads,
      meta: { answerToTicket: ticket.id, answerToQuestion: 'Which date?' } })
  })
  it('normalizes rich text and millisecond strings, accepts image-only messages and still filters bot echoes and DMs', async () => {
    const h = harness(), receive = vi.spyOn(h.ctx, 'receive')
    await receiveDingtalk(h.ctx, message('echo', { senderId: 'robot', chatbotUserId: 'robot' }))
    await receiveDingtalk(h.ctx, message('dm', { conversationType: '1' }))
    await receiveDingtalk(h.ctx, message('bad-date', { createAt: '99999999999999999' }))
    expect(receive).not.toHaveBeenCalled()
    const fetchMock = mockMedia(), options = { account: mediaAccount }
    const picture = { type: 'picture', downloadCode: 'private-fixture' }
    await receiveDingtalk(h.ctx, message('only-image', { msgtype: 'richText', content: { richText: [picture] } }), options)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'only-image'))).toMatchObject({ text: '[图片]', meta: { images: [expect.objectContaining({ source: 'message' })] } })
    await receiveDingtalk(h.ctx, message('rich', { msgtype: 'richText', createAt: '1760000000000',
      content: { richText: [{ text: '请看' }, picture, { text: '这个按钮' }, { type: 'picture', pictureDownloadCode: 'second-code' }] }, sessionWebhook: 'private-webhook' }), options)
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'rich'))!
    expect(saved.text).toBe('请看[图片]这个按钮[图片]')
    expect(saved.meta.images).toEqual([expect.objectContaining({ source: 'message', bytes: imageData.length }), expect.objectContaining({ source: 'message', bytes: imageData.length })])
    expect(saved.at).toBe(new Date(1_760_000_000_000).toISOString())
    for (const value of ['private-fixture', 'private-webhook', 'second-code', 'fixture-media-secret', 'fixture-media-token', 'downloadCode', 'sessionWebhook']) expect(JSON.stringify(saved)).not.toContain(value)
    const requests = fetchMock.mock.calls.length
    await receiveDingtalk(h.ctx, message('rich', { msgtype: 'picture', content: { downloadCode: 'repeat-code' } }), options)
    expect(fetchMock).toHaveBeenCalledTimes(requests)
    expect(h.attachments.saveImage).toHaveBeenCalledTimes(3)
  })

  it('retains the current and quoted images as separate source references, even when the message consists only of a mention', async () => {
    const h = harness(), fetchMock = mockMedia(), options = { account: mediaAccount }
    await receiveDingtalk(h.ctx, message('picture', { msgtype: 'picture', content: { pictureDownloadCode: 'current-picture', repliedMsg: {
      msgId: 'quoted', senderNick: 'Bob', createdAt: '1760000000000', msgType: 'richText', content: { richText: [{ text: '原图' }, { type: 'picture', downloadCode: 'quote-picture' }] },
    } } }), options)
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'picture'))!
    expect(saved.text).toBe('[图片]\n[引用图片]')
    expect(saved.meta.images).toEqual([expect.objectContaining({ source: 'message' }), expect.objectContaining({ source: 'reply' })])
    expect(saved.meta.replyTo).toEqual({ messageId: 'quoted', senderName: 'Bob', at: new Date(1_760_000_000_000).toISOString(), msgType: 'richText', text: '原图[图片]', images: [(saved.meta.images as unknown[])[1]] })
    expect(fetchMock).toHaveBeenCalledTimes(5)
    await receiveDingtalk(h.ctx, message('quoted-only', { text: { content: '@机器人', isReplyMsg: true, repliedMsg: {
      msgId: 'quoted-other', msgType: 'picture', content: { pictureDownloadCode: 'quote-only-code' },
    } } }), options)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'quoted-only'))).toMatchObject({ text: '[引用图片]', meta: { images: [expect.objectContaining({ source: 'reply' })], replyTo: { messageId: 'quoted-other' } } })
  })

  it.each([
    { text: { content: '请看', isReplyMsg: true, repliedMsg: { msgId: 'original', senderNick: 'Bob', msgType: 'text', content: { text: 'quoted text' } } } },
    { repliedMsg: { msgId: 'original', senderNick: 'Bob', msgType: 'text', content: { content: 'quoted text' } } },
    { content: { repliedMsg: { msgId: 'original', senderNick: 'Bob', msgtype: 'text', text: { content: 'quoted text' } } } },
  ])('normalizes a quoted text message without retaining its raw payload (%#)', async override => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('quoted-text', override))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'quoted-text'))!
    expect(saved.meta.replyTo).toMatchObject({ messageId: 'original', senderName: 'Bob', msgType: 'text', text: 'quoted text' })
    expect(saved.meta.images).toBeUndefined()
  })

  it('preserves a mixed message on individual download failures and records only sanitized errors', async () => {
    const h = harness()
    mockMedia(['private-failed-code'])
    await receiveDingtalk(h.ctx, message('mixed-failure', { msgtype: 'richText', content: { richText: [
      { text: 'A' }, { type: 'picture', downloadCode: 'private-failed-code' }, { type: 'picture', downloadCode: 'good-code' }, { text: 'B' },
    ], repliedMsg: { msgType: 'picture', msgId: 'reply', content: { downloadCode: 'private-failed-code' } } }, sessionWebhook: 'private-webhook' }), { account: mediaAccount })
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'mixed-failure'))!
    expect(saved.text).toBe('A[图片下载失败][图片]B\n[图片下载失败]')
    expect(saved.meta.images).toHaveLength(1)
    expect(saved.meta.imageErrors).toEqual([expect.stringContaining('message image 1'), expect.stringContaining('reply image 3')])
    expect(saved.meta.replyTo).toMatchObject({ text: '[图片下载失败]' })
    expect(JSON.stringify(saved)).not.toMatch(/private-failed-code|good-code|private-webhook|media\.example\.invalid|fixture-media-token/)
  })

  it('logs only the structure of an unknown reply while still receiving the surrounding text', async () => {
    const h = harness(), debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    await receiveDingtalk(h.ctx, message('unknown-reply', { text: { content: 'The user message', isReplyMsg: true, repliedMsg: { newShape: { downloadCode: 'private-reply-code', sessionWebhook: 'private-reply-webhook' } } } }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'unknown-reply'))).toMatchObject({ text: 'The user message' })
    expect(debug).toHaveBeenCalled()
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private-reply-code|private-reply-webhook|The user message/)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'unknown-reply'))?.meta.replyTo).toBeUndefined()
  })

  it.each([
    { msgId: 'historical-message', msgType: 'text', content: { text: 'Earlier discussion' } },
    { msgType: 'text', content: { text: 'Missing message ID' } },
    { senderNick: 'Bob' },
    { unsupported: true },
    {},
  ])('keeps legacy numbered mentions with any quote independent, while explicit answers still match (%#)', async repliedMsg => {
    const h = harness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Choose A or B' })
    const legacy = message('legacy-quote', { text: { content: `工单 ${ticket.id} 选 A` }, repliedMsg })
    expect(pendingThread(h.ctx, legacy)).toBeUndefined()
    await receiveDingtalk(h.ctx, legacy)
    const independent = h.repo.triggers.get(key('dingtalk', 'cid-group', 'legacy-quote'))!
    expect(independent.threads[0]!.id).toBe('cid-group:legacy-quote')
    expect(independent.meta.answerToTicket).toBeUndefined()
    await receiveDingtalk(h.ctx, message('explicit-quote', { text: { content: `回复工单 ${ticket.id}：选 A` }, repliedMsg }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'explicit-quote'))?.meta.answerToTicket).toBe(ticket.id)
  })

  it('also refuses implicit pending-question binding when the quote flag is present without a reply payload', async () => {
    const h = harness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Which?' })
    const input = message('flag-only', { text: { content: `工单 ${ticket.id} 选 A`, isReplyMsg: true } })
    expect(pendingThread(h.ctx, input)).toBeUndefined()
    await receiveDingtalk(h.ctx, input)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'flag-only'))?.meta.answerToTicket).toBeUndefined()
  })

  it.each([
    { msgType: 'richText', content: JSON.stringify({ richText: [{ text: 'Quoted text' }, { type: 'picture', downloadCode: 'synthetic-quote-code' }] }), expected: 'Quoted text[图片]' },
    { msgType: 'picture', content: JSON.stringify({ pictureDownloadCode: 'synthetic-quote-code' }), expected: '[图片]' },
  ])('parses serialized quote content into text and image references without persisting download codes (%#)', async ({ msgType, content, expected }) => {
    const h = harness(), fetchMock = mockMedia()
    await receiveDingtalk(h.ctx, message('serialized-quote', { text: { content: 'Please check', repliedMsg: { msgType, content } } }), { account: mediaAccount })
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'serialized-quote'))!
    expect(saved.meta.replyTo).toMatchObject({ text: expected, images: [expect.objectContaining({ source: 'reply' })] })
    expect(saved.meta.images).toEqual([expect.objectContaining({ source: 'reply' })])
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/robot/messageFiles/download'))).toHaveLength(1)
    expect(JSON.stringify(saved)).not.toMatch(/synthetic-quote-code|downloadCode|pictureDownloadCode/)
  })

  it.each(['downloadCode: synthetic-plain-code', '{"pictureDownloadCode":"synthetic-plain-code"', 'Quoted text'])(
    'sanitizes download-code fields in plain or malformed quote text while preserving ordinary text (%#)', async content => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('plain-quote', { repliedMsg: { msgType: 'text', content } }))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'plain-quote'))!
    expect(saved.meta.replyTo).toMatchObject({ text: content === 'Quoted text' ? content : '[引用内容包含敏感字段，已省略]' })
    expect(JSON.stringify(saved)).not.toMatch(/synthetic-plain-code|downloadCode|pictureDownloadCode/)
  })
  it('routes only an explicitly identified answer, even with one pending question', async () => {
    const h = harness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Choose A or B' })
    expect(pendingThread(h.ctx, message('next', { senderStaffId: 'bob' }))).toBeUndefined()
    expect(pendingThread(h.ctx, message('next', { senderStaffId: 'bob', text: { content: `工单 ${ticket.id.slice(0, 8)} 选 A` } })))
      .toEqual(h.repo.triggers.get(ticket.origin.triggerId)!.threads[0])
    h.repo.tickets.save({ ...h.repo.tickets.get(ticket.id)!, id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })
    expect(pendingThread(h.ctx, message('next'))).toBeUndefined()
    expect(pendingThread(h.ctx, message('selected', { text: { content: `工单 ${ticket.id.slice(0, 8)} 选 A` } })))
      .toEqual(h.repo.triggers.get(ticket.origin.triggerId)!.threads[0])
    expect(dingtalkTrigger(message('next')).threads[0]!.id).toBe('cid-group:next')
  })
  it('filters other groups, unsupported types, and non-mentioned callbacks, but preserves failed picture messages', async () => {
    const h = harness()
    const receive = vi.spyOn(h.ctx, 'receive')
    await receiveDingtalk(h.ctx, message('other', { conversationId: 'cid-other' }))
    expect(receive).not.toHaveBeenCalled()
    expect(h.repo.triggers.get(key('dingtalk', 'cid-other', 'other'))).toBeUndefined()
    expect(h.repo.triggers.disposition(key('dingtalk', 'cid-other', 'other'))).toBeUndefined()
    await receiveDingtalk(h.ctx, message('not-mentioned', { isInAtList: false }))
    await receiveDingtalk(h.ctx, message('mention-unknown', { isInAtList: undefined }))
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    await receiveDingtalk(h.ctx, message('unsupported', { msgtype: 'voice', content: { sessionWebhook: 'sensitive-debug-value', 'private-key-fixture': 'private-value' } }))
    expect(debug).toHaveBeenCalled()
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/sensitive-debug-value|private-key-fixture|private-value/)
    await receiveDingtalk(h.ctx, message('image', { msgtype: 'picture' }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'not-mentioned'))).toBeUndefined()
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'mention-unknown'))).toBeUndefined()
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'unsupported'))).toBeUndefined()
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'image'))).toMatchObject({ text: '[图片下载失败]', meta: { imageErrors: [expect.any(String)] } })
  })
  it('recognizes an @ mention from the bot identity when isInAtList is absent', async () => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('at-user', { isInAtList: undefined, chatbotUserId: 'bot-user', atUsers: [{ dingtalkId: 'bot-user' }] }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'at-user'))).toBeDefined()
  })
  it('sends a long-running ticket result with the application bot, without storing a temporary webhook', async () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'test-app')
    vi.stubEnv('DINGTALK_CLIENT_SECRET', 'test-secret')
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ accessToken: 'test-token' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ processQueryKey: 'sent' })))
    vi.stubGlobal('fetch', fetchMock)
    const trigger = dingtalkTrigger(message('first'))
    const sent = await sendDingtalk({} as never, { id: 'out-1', channel: trigger.channel!, text: 'Done', kind: 'reply',
      ticketId: '12345678aaaaaaaaaaaaaaaaaaaaaaaa' })
    expect(sent).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))).toMatchObject({ openConversationId: 'cid-group', robotCode: 'bot', msgKey: 'sampleMarkdown' })
    expect(JSON.parse(JSON.parse(String(fetchMock.mock.calls[1]![1].body)).msgParam).text)
      .toContain('如需追问，请 @ 机器人发送：回复工单 12345678：<你的回答>')
    expect(JSON.stringify(trigger)).not.toContain('test-secret')
    expect(JSON.stringify(trigger)).not.toContain('sessionWebhook')
  })
  it('does not treat a malformed bot send response as a successful delivery', async () => {
    vi.stubEnv('DINGTALK_CLIENT_ID', 'test-app'); vi.stubEnv('DINGTALK_CLIENT_SECRET', 'test-secret')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ accessToken: 'test-token' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not sent' }))))
    const trigger = dingtalkTrigger(message('first'))
    await expect(sendDingtalk({} as never, { id: 'out-1', channel: trigger.channel!, text: 'Done', kind: 'reply' })).rejects.toThrow()
  })
})

describe('DingTalk outbound images', () => {
  const ref = (name = 'capture.png'): StoredImageRef => ({ id: randomUUID(), name, mediaType: 'image/png', bytes: imageData.byteLength })
  const channel = dingtalkTrigger(message('group-message')).channel!
  const accessToken = 'synthetic-outbound-token'
  beforeEach(() => {
    vi.stubEnv('DINGTALK_CLIENT_ID_FILE', undefined); vi.stubEnv('DINGTALK_CLIENT_SECRET_FILE', undefined)
    vi.stubEnv('DINGTALK_CLIENT_ID', randomUUID()); vi.stubEnv('DINGTALK_CLIENT_SECRET', 'synthetic-media-secret')
  })

  it('uploads all images using the v1.0 token and sends one Markdown message with sanitized alt labels', async () => {
    const h = harness(), images = [ref('before[]()\r\n\x00.png'), ref('after.png')]
    const uploaded: Blob[] = []
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const address = new URL(url)
      if (address.pathname.endsWith('/oauth2/accessToken')) {
        expect(address.hostname).toBe('api.dingtalk.com')
        expect(address.search).toBe('')
        return Response.json({ accessToken, expireIn: 7200 })
      }
      if (address.pathname === '/media/upload') {
        expect(address.hostname).toBe('oapi.dingtalk.com')
        expect(address.searchParams.get('access_token')).toBe(accessToken)
        expect(address.searchParams.get('type')).toBe('image')
        expect(init?.method).toBe('POST')
        expect(init?.redirect).toBe('manual')
        expect(init?.signal).toBeDefined()
        const blob = (init?.body as FormData).get('media') as Blob
        expect(blob.type).toBe('image/png')
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(imageData)
        uploaded.push(blob)
        return Response.json({ errcode: 0, media_id: `@media${uploaded.length}` })
      }
      expect(address.pathname).toBe('/v1.0/robot/groupMessages/send')
      expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe(accessToken)
      return Response.json({ processQueryKey: 'sent' })
    })
    vi.stubGlobal('fetch', fetchMock)
    const host = { commands: h.ctx.commands, attachments: h.attachments }
    const outbound = { id: 'images', channel, kind: 'reply' as const, text: 'Done', ticketId: '1234567890', attachments: images }
    expect(await sendDingtalk(host, outbound)).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(h.attachments.read).toHaveBeenCalledTimes(2)
    const body = JSON.parse(String(fetchMock.mock.calls[3]![1]?.body))
    expect(body).toMatchObject({ robotCode: 'bot', openConversationId: 'cid-group', msgKey: 'sampleMarkdown' })
    const params = JSON.parse(body.msgParam)
    expect(params.title).toBeTruthy()
    expect(params.text).toContain('Done')
    expect(params.text).toContain('回复工单 12345678')
    expect(params.text).toMatch(/\n\n!\[before +\.png\]\(@media1\)\n\n!\[after\.png\]\(@media2\)$/)
    expect(params.text).not.toMatch(/[\r\x00]/)
    // A retry reads the same stored bytes, but reuses the successful media IDs.
    await sendDingtalk(host, outbound)
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(uploaded).toHaveLength(2)
    expect(JSON.parse(String(fetchMock.mock.calls[4]![1]?.body))).toEqual(body)
  })

  it('keeps the image-only API available as an explicit fallback', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ processQueryKey: 'sent' }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await sendDingtalkImageMessage(accessToken, channel, '@media-id')).toBe('sent')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1].body))
    expect(body).toMatchObject({ msgKey: 'sampleImageMsg', robotCode: 'bot', openConversationId: 'cid-group' })
    expect(JSON.parse(body.msgParam)).toEqual({ photoURL: '@media-id' })
  })

  it.each([
    () => new Response('private auth diagnostic', { status: 401 }),
    () => Response.json({ errcode: 40014, errmsg: 'private auth diagnostic' }),
    () => Response.json({ errcode: 42001, errmsg: 'private auth diagnostic' }),
  ])('refreshes the token during media upload and sends the group reply using the refreshed token (%#)', async invalid => {
    const h = harness(), image = ref(), used: string[] = []
    let oauth = 0
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const address = new URL(url)
      if (address.pathname.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: `fixture-${++oauth}`, expireIn: 7200 })
      if (address.pathname === '/media/upload') {
        used.push(address.searchParams.get('access_token')!)
        return used.length === 1 ? invalid() : Response.json({ errcode: 0, media_id: '@refreshed-media' })
      }
      expect(new Headers(init?.headers).get('x-acs-dingtalk-access-token')).toBe('fixture-2')
      return Response.json({ processQueryKey: 'sent' })
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(await sendDingtalk(h.ctx, { id: 'refresh-upload', channel, kind: 'reply', text: 'Done', attachments: [image] })).toBe('sent')
    expect(oauth).toBe(2)
    expect(used).toEqual(['fixture-1', 'fixture-2'])
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('refreshes once on group send authentication errors without uploading the image again', async () => {
    const h = harness(), image = ref(), groupTokens: string[] = []
    let oauth = 0, uploads = 0
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const address = new URL(url)
      if (address.pathname.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: `fixture-${++oauth}`, expireIn: 7200 })
      if (address.pathname === '/media/upload') { uploads++; return Response.json({ errcode: 0, media_id: '@group-image' }) }
      groupTokens.push(new Headers(init?.headers).get('x-acs-dingtalk-access-token')!)
      return groupTokens.length === 1 ? Response.json({ code: 'InvalidAuthentication', message: 'private diagnostic' }, { status: 400 })
        : Response.json({ processQueryKey: 'sent' })
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(await sendDingtalk(h.ctx, { id: 'refresh-group', channel, kind: 'reply', text: 'Done', attachments: [image] })).toBe('sent')
    expect([oauth, uploads]).toEqual([2, 1])
    expect(groupTokens).toEqual(['fixture-1', 'fixture-2'])
  })

  it.each(['EIO', 'EMFILE', 'EACCES', 'ENOENT'])('distinguishes temporary storage read failure %s from a missing image', async code => {
    const h = harness(), image = ref(), error = Object.assign(new Error('Synthetic storage failure'), { code })
    vi.mocked(h.attachments.read).mockRejectedValueOnce(error)
    vi.spyOn(h.attachments, 'has').mockReturnValue(false)
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock)
    const failure = await sendDingtalk(h.ctx, { id: 'read-failure', channel, kind: 'reply', text: 'Done', attachments: [image] }).catch(error => error)
    if (code === 'ENOENT') expect(failure).toBeInstanceOf(PermanentAttachmentError)
    else expect(failure).toBe(error)
    expect(h.attachments.has).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([400, 403, 413, 415, 429, 503])('classifies HTTP %s and redacts credential-bearing upload failures', async status => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(`Do not reveal ${accessToken}`, { status }))
    vi.stubGlobal('fetch', fetchMock)
    const account = { clientId: randomUUID(), clientSecret: 'synthetic-upload-secret' }
    const error = await uploadDingtalkImage(account, ref(), imageData, accessToken).catch(error => error)
    expect(error).toBeInstanceOf(Error)
    expect(error instanceof PermanentAttachmentError).toBe(status < 429)
    expect(error.message).toBe(`DingTalk image upload failed with HTTP ${status}`)
    expect(JSON.stringify(error)).not.toContain(accessToken)
  })

  it('treats invalid-media API responses as permanent without leaking the response or sending a partial group message', async () => {
    const h = harness(), images = [ref(), ref()]
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ accessToken }))
      .mockResolvedValueOnce(Response.json({ errcode: 0, media_id: '@media1' }))
      .mockResolvedValueOnce(Response.json({ errcode: 40005, errmsg: `Private ${accessToken}` }))
    vi.stubGlobal('fetch', fetchMock)
    const error = await sendDingtalk(h.ctx, { id: 'invalid', channel, kind: 'reply', text: 'Done', attachments: images }).catch(error => error)
    expect(error).toBeInstanceOf(PermanentAttachmentError)
    expect(error.message).toBe('DingTalk rejected the uploaded image')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    fetchMock.mockRejectedValueOnce(new Error(`Network failed at https://oapi.dingtalk.com/media/upload?access_token=${accessToken}`))
    await expect(uploadDingtalkImage({ clientId: randomUUID(), clientSecret: 'synthetic' }, ref(), imageData, accessToken))
      .rejects.toThrow(/^DingTalk image upload failed$/)
  })

  it.each([400, 429, 503])('classifies a group send HTTP %s after media upload and reuses its media ID if retried', async status => {
    const h = harness(), image = ref()
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ accessToken, expireIn: 7200 }))
      .mockResolvedValueOnce(Response.json({ errcode: 0, media_id: '@media-id' }))
      .mockResolvedValueOnce(new Response('Private message', { status }))
      .mockResolvedValueOnce(Response.json({ processQueryKey: 'sent' }))
    vi.stubGlobal('fetch', fetchMock)
    const outbound = { id: 'group-failure', channel, kind: 'reply' as const, text: 'Done', attachments: [image] }
    const error = await sendDingtalk(h.ctx, outbound).catch(error => error)
    expect(error instanceof PermanentAttachmentError).toBe(status === 400)
    expect(String(error)).not.toContain('Private message')
    if (status !== 400) {
      expect(await sendDingtalk(h.ctx, outbound)).toBe('sent')
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(String(fetchMock.mock.calls[3]![0])).toContain('/robot/groupMessages/send')
    }
  })

  it('expires media IDs after 24 hours and bounds the cache to 256 entries', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
    const account = { clientId: randomUUID(), clientSecret: 'synthetic-cache-secret' }
    let uploads = 0
    const fetchMock = vi.fn(async () => Response.json({ errcode: 0, media_id: `@media${++uploads}` }))
    vi.stubGlobal('fetch', fetchMock)
    const first = ref(), upload = (image: StoredImageRef) => uploadDingtalkImage(account, image, imageData, accessToken)
    expect(await upload(first)).toBe('@media1')
    expect(await upload(first)).toBe('@media1')
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
    expect(await upload(first)).toBe('@media2')
    for (let i = 0; i < 256; i++) await upload(ref())
    expect(await upload(first)).toBe('@media259')
    expect(fetchMock).toHaveBeenCalledTimes(259)
  })
})

describe('GitLab ticket MR and CI', () => {
  it('uses the configured instance for both setup probes', async () => {
    const probe = vi.fn(async (argv: string[]) => argv[2] === 'user'
      ? JSON.stringify({ id: 1, username: 'agent' })
      : JSON.stringify({ path_with_namespace: 'team/app', permissions: { project_access: { access_level: 30 } } }))
    await resolveGitlab(testDeployment(), { host: 'gitlab.example.com:8443', project: 'team/app', cli: '/usr/bin/true' }, probe)
    expect(probe.mock.calls.map(([argv]) => argv.slice(1))).toEqual([
      ['api', 'user', '--hostname', 'gitlab.example.com:8443'],
      ['api', 'projects/team%2Fapp', '--hostname', 'gitlab.example.com:8443'],
    ])
  })
  it('uses the GitLab worker and delivery instructions without GitHub auto-merge instructions', () => {
    const prompt = composePrompt(defaultPrompts(), 'worker', undefined, undefined, 'gitlab')
    expect(prompt).toContain('Use glab for GitLab operations')
    expect(prompt).toContain('enable GitLab auto-merge')
    expect(prompt).not.toContain('Never enable auto-merge as the agent account')
    expect(prompt).not.toContain('Use gh for ALL GitHub operations')
    expect(prompt).toContain('GitLab review comments are not automatically collected')
    expect(prompt).toContain('Report the MR IID immediately')
    expect(prompt).not.toContain('CLI Markdown-to-rich-text transport')
    expect(defaultPrompts('gitlab').delivery).toContain('GitLab auto-merge')
  })
  it('binds only the agent MR on this ticket branch and observes CI then merge', async () => {
    const h = harness(), ticket = await h.accept()
    expect(claimMr(h.ctx, ticket.id, mr({ source_branch: 'agent/other' }))).toContain('ticket branch')
    expect(claimMr(h.ctx, ticket.id, mr({ source_project_id: 9 }))).toContain('project')
    expect(claimMr(h.ctx, ticket.id, mr())).toBeUndefined()
    expect(h.repo.tickets.get(ticket.id)?.follows).toMatchObject([{ thread: 'gitlab:mr:7', own: true }])
    await pollMr(h.ctx, mr())
    await pollMr(h.ctx, mr({ head_pipeline: { id: 5, sha: 'head-1', status: 'failed' } }))
    const failed = [...h.state.entries()].find(([key]) => key === 'gitlab-ci:7')?.[1]
    expect(failed).toMatchObject({ revision: 1 })
    expect(h.repo.triggers.get(key('gitlab-pipeline', 'mr', '7', '1'))?.text).toContain('failed')
    h.engine.report(ticket.id, { state: 'ready', summary: 'Ready' })
    await pollMr(h.ctx, mr({ state: 'merged', merged_at: new Date(Date.now() + 60_000).toISOString() }))
    const ended = h.repo.tickets.get(ticket.id)!
    expect(ended.ended?.outcome).toBe('merged')
    expect(mrEndNotices(ended, '修改按钮', 'gitlab.example.com', 'team/app')[0]?.text).toContain('已合并')
  })
  it('does not call an old pipeline for another head successful', async () => {
    const h = harness(), ticket = await h.accept()
    claimMr(h.ctx, ticket.id, mr())
    await pollMr(h.ctx, mr({ sha: 'new-head', head_pipeline: { id: 6, sha: 'old-head', status: 'success' } }))
    const thread = h.repo.threads.get('gitlab:mr:7')!
    expect(JSON.stringify(thread.meta)).toContain('unknown')
    expect(JSON.stringify(thread.meta)).not.toContain('success')
  })
  it('polls only merge requests bound to open tickets on the configured host', async () => {
    const h = harness(), ticket = await h.accept()
    claimMr(h.ctx, ticket.id, mr())
    await pollGitlab(h.ctx)
    expect(h.run).toHaveBeenCalledWith('glab', ['api', 'projects/team%2Fapp/merge_requests/7', '--hostname', 'gitlab.example.com'])
  })
})
