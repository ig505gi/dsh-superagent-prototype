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
import { dingtalkContextMessage } from '../src/sources/dingtalk-context.ts'
import { stripBotMention } from '../src/sources/dingtalk-message.ts'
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
  it('validates explicit ticket answers after a bare @ mention', async () => {
    const h = harness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a decision', question: 'Choose A or B' })
    const notify = vi.spyOn(h.ctx, 'notify')
    await receiveDingtalk(h.ctx, message('invalid-bare-answer', { text: { content: '@ 回复工单 invalid：选 A' } }))
    expect(notify).toHaveBeenCalledTimes(1)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'invalid-bare-answer'))).toBeUndefined()

    const command = `回复工单 ${ticket.id.slice(0, 8)}：选 A`
    await receiveDingtalk(h.ctx, message('bare-answer', { text: { content: `@ ${command}` } }))
    const answer = h.repo.triggers.get(key('dingtalk', 'cid-group', 'bare-answer'))!
    expect(answer).toMatchObject({ text: command, threads: h.repo.triggers.get(ticket.origin.triggerId)!.threads,
      meta: { answerToTicket: ticket.id, answerToQuestion: 'Choose A or B' } })
    expect(h.repo.triggers.disposition(answer.id)?.fanout).toEqual([ticket.id])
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

  it.each([
    { identity: { chatbotNick: 'Vion-v7平台开发助手' }, written: '@Vion-v7平台开发助手把这里改成组织结构', expected: '把这里改成组织结构[图片]' },
    { identity: {}, written: '@Vion-v7平台开发助手把这里改成组织结构', expected: '@Vion-v7平台开发助手把这里改成组织结构[图片]' },
    { identity: { chatbotUserId: 'bot-user', atUsers: [{ dingtalkId: 'bot-user', name: '机器人' }] }, written: '@机器人', expected: '[图片]' },
  ])('preserves no-space mentions and their instructions alongside pictures (%#)', async ({ identity, written, expected }) => {
    const h = harness()
    mockMedia()
    await receiveDingtalk(h.ctx, message('mention-picture', { ...identity, msgtype: 'richText', content: { richText: [
      { text: written }, { type: 'picture', downloadCode: 'mention-picture-code' },
    ] } }), { account: mediaAccount })
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'mention-picture'))).toMatchObject({ text: expected,
      meta: { images: [expect.objectContaining({ source: 'message' })] } })
  })

  it.each([
    ['@BotName', ''], ['@BotName 修复', '修复'], ['@BotName改成中文', '改成中文'],
    ['@BotName：修改', '：修改'], ['@BotName, fix', ', fix'], ['@BotName[图片]', '[图片]'],
    ['@BotNameOther', '@BotNameOther'], ['@BotName12', '@BotName12'], ['@BotName_other', '@BotName_other'],
    ['@BotName-other', '@BotName-other'], ['@未知机器人修复', '@未知机器人修复'], ['@ 保留正文', '保留正文'],
    ['@', ''], ['@ ', ''], ['@[图片]', '[图片]'], ['@BotHelper把这里改成组织结构', '把这里改成组织结构'],
    ['@BotHelperOther', '@BotHelperOther'], ['@机器人助手把这里改成组织结构', '把这里改成组织结构'],
    ['@机器人助手Other', '@机器人助手Other'], ['@机器人助手_其他', '@机器人助手_其他'],
  ])('strips a bare or identified mention at a valid identifier boundary (%s)', (written, expected) => {
    const names = ['Bot', 'BotName', 'BotHelper', '机器人', '机器人助手']
    expect(stripBotMention(written, names)).toBe(expected)
    expect(stripBotMention(written, [...names].reverse())).toBe(expected)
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
    await receiveDingtalk(h.ctx, message('quoted-only', { chatbotNick: '机器人', text: { content: '@机器人', isReplyMsg: true, repliedMsg: {
      msgId: 'quoted-other', msgType: 'picture', content: { pictureDownloadCode: 'quote-only-code' },
    } } }), options)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'quoted-only'))).toMatchObject({ text: '[引用图片]', meta: { images: [expect.objectContaining({ source: 'reply' })], replyTo: { messageId: 'quoted-other' } } })
  })

  it.each([
    { text: { content: '请看', isReplyMsg: true, repliedMsg: { msgId: 'original', senderNick: 'Bob', msgType: 'text', content: { text: 'quoted text' } } } },
    { repliedMsg: { msgId: 'original', senderNick: 'Bob', msgType: 'text', content: { content: 'quoted text' } } },
    { content: { repliedMsg: { msgId: 'original', senderNick: 'Bob', msgtype: 'text', text: { content: 'quoted text' } } } },
    { msgtype: 'richText', richText: { richText: [{ content: '请看' }], repliedMsg: { msgId: 'original', senderNick: 'Bob', msgType: 'text', text: 'quoted text' } } },
  ])('normalizes a quoted text message without retaining its raw payload (%#)', async override => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('quoted-text', override))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'quoted-text'))!
    expect(saved.meta.replyTo).toMatchObject({ messageId: 'original', senderName: 'Bob', msgType: 'text', text: 'quoted text' })
    expect(saved.meta.images).toBeUndefined()
  })

  it.each(['@机器人', '', '@ ', '@'])('receives a text-only quote with no new user text (%s)', async content => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('quote-only-text', { chatbotName: '机器人', text: { content, isReplyMsg: true,
      repliedMsg: { msgId: 'original', msgType: 'text', content: { text: '请将页面改为组织结构' } },
    } }))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'quote-only-text'))!
    expect(saved).toMatchObject({ text: '[引用消息]', meta: { replyTo: { messageId: 'original', text: '请将页面改为组织结构' } } })
    expect(h.attachments.saveImage).not.toHaveBeenCalled()
  })

  const richParts = [{ text: '', content: '原文' }, { richText: [{ text: '及' },
    { type: 'picture', downloadCode: 'rich-variant-code', content: 'rich-variant-code' }] }, { text: '说明' }]
  it.each([
    { content: { richText: richParts } },
    { richText: { richText: richParts } },
    { content: { richText: [] }, richText: { richText: richParts } },
    { richText: richParts },
    { content: richParts },
  ])('retains text and pictures from rich-text messages and quotes in alternate shapes (%#)', async shape => {
    const h = harness()
    mockMedia()
    await receiveDingtalk(h.ctx, message('rich-variant', { msgtype: 'richText', ...shape, repliedMsg: { msgType: 'richText', ...shape } }),
      { account: mediaAccount })
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'rich-variant'))!
    expect(saved).toMatchObject({ text: '原文及[图片]说明\n[引用图片]', meta: {
      images: [expect.objectContaining({ source: 'message' }), expect.objectContaining({ source: 'reply' })],
      replyTo: { text: '原文及[图片]说明', images: [expect.objectContaining({ source: 'reply' })] },
    } })
    expect(JSON.stringify(saved)).not.toMatch(/downloadCode|rich-variant-code/)
  })

  it('retains a textual content caption on a rich-text picture part in both the message and the quote', async () => {
    const h = harness()
    mockMedia()
    const content = { richText: [{ type: 'picture', content: '组织结构截图', downloadCode: 'caption-picture-code' }] }
    await receiveDingtalk(h.ctx, message('picture-caption', { msgtype: 'richText', content, repliedMsg: { msgType: 'richText', content } }),
      { account: mediaAccount })
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'picture-caption'))!
    expect(saved).toMatchObject({ text: '组织结构截图[图片]\n[引用图片]', meta: { replyTo: { text: '组织结构截图[图片]' } } })
    expect(saved.meta.images).toHaveLength(2)
    expect(JSON.stringify(saved)).not.toContain('caption-picture-code')
  })

  it.each(['text', 'content'])('omits reflected picture credentials from either rich-text caption field (%s)', async field => {
    const h = harness()
    mockMedia()
    const code = 'fixture-reflected-picture-code'
    const content = { richText: [{ type: 'picture', downloadCode: code, [field]: code }] }
    await receiveDingtalk(h.ctx, message('reflected-code', { repliedMsg: { msgType: 'richText', content } }), { account: mediaAccount })
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'reflected-code'))!
    expect(saved.meta.replyTo).toMatchObject({ text: '[图片]', images: [expect.objectContaining({ source: 'reply' })] })
    expect(JSON.stringify(saved)).not.toContain(code)
  })

  const cardFields = { downloadCode: 'synthetic-card-code', accessToken: 'fake card token value', clientSecret: 'fake card secret value',
    actionUrl: 'https://private.example.invalid/synthetic-card-url' }
  it.each([
    { quote: { msgType: 'markdown', content: { title: '处理结果', text: '**已修改组织结构**', ...cardFields } },
      expected: '处理结果\n**已修改组织结构**' },
    { quote: { msgType: 'markdown', markdown: { text: '机器人 Markdown 回复', ...cardFields } },
      expected: '机器人 Markdown 回复' },
    { quote: { msgType: 'interactiveCard', content: { title: '任务通知', summary: '已完成', markdown: { text: '检查结果' },
      cardData: { cardParamMap: { markdownContent: '继续修改', ...cardFields, accessTokenText: cardFields.accessToken } },
    } }, expected: '任务通知\n已完成\n检查结果\n继续修改' },
    { quote: { msgType: 'interactiveCard', content: JSON.stringify({ cardData: JSON.stringify({ cardParamMap: {
      text: '序列化卡片正文', summary: `access_token: ${cardFields.accessToken}`, url: cardFields.actionUrl,
    } }) }) }, expected: '序列化卡片正文\n[引用内容包含敏感字段，已省略]' },
    { quote: { msgType: 'interactiveCard', interactiveCard: { cardParamMap: JSON.stringify({ securityText: '权限校验完成', body: '检查通过',
      redirectUri: cardFields.actionUrl, arbitraryValue: cardFields.clientSecret, token: cardFields.accessToken,
    }) } }, expected: '权限校验完成\n检查通过' },
  ])('extracts readable Markdown and interactive-card quote text without copying credentials (%#)', async ({ quote, expected }) => {
    const h = harness(), debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    await receiveDingtalk(h.ctx, message('card-quote', { chatbotNick: '机器人', text: { content: '@机器人', repliedMsg: quote } }))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'card-quote'))!
    expect(saved).toMatchObject({ text: '[引用消息]', meta: { replyTo: { msgType: quote.msgType, text: expected } } })
    const serialized = JSON.stringify(saved)
    for (const value of Object.values(cardFields)) expect(serialized).not.toContain(value)
    expect(serialized).not.toMatch(/downloadCode|accessToken|access_token|clientSecret|actionUrl/)
    expect(h.attachments.saveImage).not.toHaveBeenCalled()
    expect(debug).not.toHaveBeenCalled()
  })

  it('shares a node limit across the entire card and stops reading wide parameter maps', async () => {
    const h = harness()
    const cardParamMap = Object.fromEntries(Array.from({ length: 128 }, (_, index) =>
      [index % 2 ? `unknown${index}` : `row${index}Text`, `row-${index}`]))
    const late = vi.fn(() => 'late card text')
    Object.defineProperty(cardParamMap, 'lateText', { enumerable: true, get: late })
    await receiveDingtalk(h.ctx, message('wide-card', { repliedMsg: { msgType: 'interactiveCard', cardData: { cardParamMap } } }))
    const replyTo = h.repo.triggers.get(key('dingtalk', 'cid-group', 'wide-card'))?.meta.replyTo
    expect(replyTo).toMatchObject({ text: expect.stringContaining('row-0') })
    expect((replyTo as { text: string }).text.split('\n').length).toBeLessThanOrEqual(32)
    expect(JSON.stringify(replyTo)).not.toMatch(/row-64|row-126|late card text/)
    expect(late).not.toHaveBeenCalled()
  })

  it('shares the traversal limit across nested card arrays and rich-text parts', async () => {
    const h = harness()
    const rows = Array.from({ length: 80 }, (_, index) => ({ body: [{ text: `row-${index} ` }] }))
    await receiveDingtalk(h.ctx, message('nested-card', { repliedMsg: { msgType: 'interactiveCard', content: { body: rows } } }))
    const card = h.repo.triggers.get(key('dingtalk', 'cid-group', 'nested-card'))!
    expect(card.meta.replyTo).toMatchObject({ text: expect.stringContaining('row-0') })
    expect(JSON.stringify(card.meta.replyTo)).not.toMatch(/row-32|row-79/)

    const richText = Array.from({ length: 80 }, (_, index) => ({ richText: [{ text: `part-${index} ` }] }))
    await receiveDingtalk(h.ctx, message('nested-richtext', { msgtype: 'richText', content: { richText },
      repliedMsg: { msgType: 'richText', content: { richText } } }))
    const rich = h.repo.triggers.get(key('dingtalk', 'cid-group', 'nested-richtext'))!
    expect(rich).toMatchObject({ text: expect.stringContaining('part-0'), meta: { replyTo: { text: rich.text } } })
    expect(rich.text.split(' ').length).toBeLessThanOrEqual(32)
    expect(rich.text).not.toMatch(/part-32|part-79/)
  })

  it.each(['x'.repeat(32 * 1024), '甲'.repeat(11_000)])('skips oversized serialized quote and card fields without attempting JSON.parse (%#)', async padding => {
    const h = harness(), oversized = JSON.stringify({ text: 'oversized text', padding })
    const parse = vi.spyOn(JSON, 'parse')
    await receiveDingtalk(h.ctx, message('oversized-reply', { repliedMsg: oversized }))
    await receiveDingtalk(h.ctx, message('oversized-content', { repliedMsg: { msgType: 'text', content: oversized } }))
    await receiveDingtalk(h.ctx, message('oversized-card', { repliedMsg: { msgType: 'interactiveCard', content: {
      title: 'Readable heading', cardData: { cardParamMap: oversized }, body: oversized,
    } } }))
    const parsedOversized = parse.mock.calls.some(([value]) => value === oversized)
    parse.mockRestore()
    expect(parsedOversized).toBe(false)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'oversized-reply'))?.meta.replyTo).toBeUndefined()
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'oversized-content'))?.meta.replyTo).toEqual({ msgType: 'text' })
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'oversized-card'))?.meta.replyTo).toMatchObject({ text: 'Readable heading' })
  })

  it.each([
    { msgType: 'text', content: { text: '甲'.repeat(1500) + '乙'.repeat(1500) } },
    { msgType: 'richText', content: { richText: [{ text: '甲'.repeat(1500) }, { content: '乙'.repeat(1500) }] } },
    { msgType: 'markdown', content: { title: '甲'.repeat(1500), text: '乙'.repeat(1500) } },
  ])('bounds the entire extracted quote to 2,000 characters (%#)', async repliedMsg => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('long-quote', { repliedMsg }))
    const replyTo = h.repo.triggers.get(key('dingtalk', 'cid-group', 'long-quote'))?.meta.replyTo as { text: string }
    expect(replyTo.text).toHaveLength(2_000)
    expect(replyTo.text.startsWith('甲'.repeat(1500))).toBe(true)
    expect(replyTo.text.endsWith('乙'.repeat(499))).toBe(true)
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
    expect(debug).toHaveBeenCalledWith('DingTalk unsupported reply structure', expect.objectContaining({ root: { other: 1 } }))
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/newShape|private-reply-code|private-reply-webhook|The user message/)
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'unknown-reply'))?.meta.replyTo).toBeUndefined()
  })

  it('logs only allowlisted protocol keys, value types and unknown-key counts in every diagnostic shape', async () => {
    const h = harness(), debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const extra = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`extra-${i}`, 'private-debug-value']))
    await receiveDingtalk(h.ctx, message('shape', { msgtype: 'richText', content: { richText: [{ text: 'Keep this text' },
      { type: 'fixture-custom-type', customPart: 'private-part-value', attributes: [], 'bad key': 'private-debug-value', ['x'.repeat(41)]: true, ...extra },
    ] }, repliedMsg: JSON.stringify({ msgType: 'custom', customRoot: true, content: JSON.stringify({ customContent: 123, details: null,
      title: 'private-title-value', markdown: {} }), text: { customText: 'private-text-value', body: [] } }) }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'shape'))?.text).toBe('Keep this text')
    const diagnostics = debug.mock.calls
    expect(diagnostics).toContainEqual(['DingTalk unsupported reply structure', expect.objectContaining({
      root: { msgType: 'string', content: 'string', text: 'object', other: 1 },
      content: { title: 'string', markdown: 'object', other: 2 }, text: { body: 'array', other: 1 },
    })])
    const messageShape = diagnostics.find(([kind]) => kind === 'DingTalk unsupported message structure')?.[1]
    expect(messageShape).toMatchObject({ richText: [{ type: 'string', other: 29 }] })
    const logged = JSON.stringify(diagnostics)
    expect(logged).not.toMatch(/customRoot|customContent|details|customText|customPart|attributes|extra-\d+|bad key|x{41}/)
    expect(logged).not.toMatch(/private-(?:debug|part|text|title)-value|fixture-custom-type|Keep this text|123/)
  })

  it.each([254, 255, 1024])('caps diagnostic key scanning for an object with %i unknown fields', async count => {
    const h = harness(), debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const content = { title: 'fixture-title-value', ...Object.fromEntries(Array.from({ length: count }, (_, i) =>
      [`extra-${i}`, 'fixture-debug-value'])), body: [] }
    const keys = vi.spyOn(Object, 'keys')
    await receiveDingtalk(h.ctx, message('wide-shape', { msgtype: 'voice', content }))
    const enumerated = keys.mock.calls.some(([value]) => value === content)
    keys.mockRestore()
    expect(enumerated).toBe(false)
    expect(debug).toHaveBeenCalledWith('DingTalk unsupported message structure', expect.objectContaining({
      content: { title: 'string', body: 'array', other: Math.min(count, 255), ...(count > 254 ? { otherCapped: true } : {}) },
    }))
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/extra-\d+|fixture-(?:title|debug)-value/)
  })

  it('reports unknown rich-text quote elements without losing the readable quote', async () => {
    const h = harness(), debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    await receiveDingtalk(h.ctx, message('quote-shape', { repliedMsg: { msgType: 'richText', richText: { richText: [
      { content: 'Quoted words' }, { unknownPart: 'private-quote-value', customFlag: false },
    ] } } }))
    expect(h.repo.triggers.get(key('dingtalk', 'cid-group', 'quote-shape'))?.meta.replyTo).toMatchObject({ text: 'Quoted words' })
    expect(debug).toHaveBeenCalledWith('DingTalk unsupported reply structure', expect.objectContaining({
      richText: [{ other: 2 }],
    }))
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/unknownPart|customFlag|Quoted words|private-quote-value/)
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

  const redactedQuote = '[引用内容包含敏感字段，已省略]'
  const userInfo = 'fixture-user-info'
  it.each([
    { content: 'downloadCode: fixture-sensitive-code', hidden: 'fixture-sensitive-code', expected: redactedQuote },
    { content: 'pictureDownloadCode = fixture-sensitive-picture', hidden: 'fixture-sensitive-picture', expected: redactedQuote },
    { content: 'sessionWebhook https://private.example.invalid/push', hidden: 'https://private.example.invalid/push', expected: redactedQuote },
    { content: 'access_token fixture-sensitive-value', hidden: 'fixture-sensitive-value', expected: redactedQuote },
    { content: 'See https://private.example.invalid/file?code=fixture-query-value now', hidden: 'fixture-query-value', expected: `See ${redactedQuote} now` },
    { content: `See https://reader:${userInfo}@private.example.invalid/file now`, hidden: userInfo, expected: `See ${redactedQuote} now` },
    { content: 'See https://private.example.invalid/d/fixture-opaque-path-1234567890 now', hidden: 'fixture-opaque-path-1234567890', expected: `See ${redactedQuote} now` },
    { content: 'See https://private.example.invalid/d/fixture-opaque-path-1234567890/../guide now', hidden: 'fixture-opaque-path-1234567890', expected: `See ${redactedQuote} now` },
    { content: 'See https://private.example.invalid/webhook/fixture-route now', hidden: 'fixture-route', expected: `See ${redactedQuote} now` },
    { content: 'See https://docs.example.invalid/guide now', hidden: '', expected: 'See https://docs.example.invalid/guide now' },
  ])('cleans sensitive labels and inline URLs in both rich-text quote fields (%#)', async ({ content, hidden, expected }) => {
    const h = harness()
    for (const field of ['text', 'content']) {
      await receiveDingtalk(h.ctx, message(`sensitive-${field}`, { repliedMsg: { msgType: 'richText', content: { richText: [{ [field]: content }] } } }))
      const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', `sensitive-${field}`))!
      expect(saved.meta.replyTo).toMatchObject({ text: expected })
      if (hidden) expect(JSON.stringify(saved)).not.toContain(hidden)
    }
  })

  it.each(['sessionWebhook', 'accessToken', 'access_token'])('omits a reflected credential from either quoted rich-text field (%s)', async credential => {
    const h = harness(), value = 'fixture-reflected-value'
    for (const field of ['text', 'content']) {
      await receiveDingtalk(h.ctx, message(`reflected-${field}`, { repliedMsg: { msgType: 'richText', content: { richText: [
        { [credential]: value, [field]: `See ${value}` },
      ] } } }))
      const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', `reflected-${field}`))!
      expect(saved.meta.replyTo).toMatchObject({ text: redactedQuote })
      expect(JSON.stringify(saved)).not.toContain(value)
    }
  })

  it('sanitizes a credential URL before truncating the quote', async () => {
    const h = harness(), prefix = 'x'.repeat(1_980) + ' ', value = 'https://x.invalid/fixture-opaque-path-1234567890'
    await receiveDingtalk(h.ctx, message('truncated-url', { repliedMsg: { msgType: 'richText', content: { richText: [{ text: prefix + value }] } } }))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'truncated-url'))!
    expect(saved.meta.replyTo).toMatchObject({ text: prefix + redactedQuote })
    expect(JSON.stringify(saved)).not.toContain('https://')
  })

  it.each(['downloadCode: synthetic-plain-code', '{"pictureDownloadCode":"synthetic-plain-code"', 'access_token: synthetic-plain-code',
    '{"downloadUrl":"https://private.example.invalid/synthetic-plain-code"',
    'https://private.example.invalid/download?code=synthetic-plain-code', 'Authorization: Bearer synthetic-plain-code', 'Quoted text'])(
    'sanitizes sensitive fields in plain or malformed quote text while preserving ordinary text (%#)', async content => {
    const h = harness()
    await receiveDingtalk(h.ctx, message('plain-quote', { repliedMsg: { msgType: 'text', content } }))
    const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', 'plain-quote'))!
    expect(saved.meta.replyTo).toMatchObject({ text: content === 'Quoted text' ? content : '[引用内容包含敏感字段，已省略]' })
    expect(JSON.stringify(saved)).not.toMatch(/synthetic-plain-code|downloadCode|pictureDownloadCode|access_token|downloadUrl/)
  })

  it.each(['clientSecret', 'password', 'appSecret', 'accessToken', 'access_token', 'downloadCode', 'sessionWebhook'])(
    'redacts repeated inline %s assignments from text, rich-text and card quotes', async field => {
      const h = harness(), values = ['fixture-first-value', 'fixture-second-value']
      const json = `{"${field}":"${values[0]}","${field}":"${values[1]}","text":"${values.join(' ')}"}`
      const variants = [json, JSON.stringify(json).slice(1, -1),
        values.map(value => `${field}=${value}`).join('\n'), values.map(value => `${field}: ${value}`).join('\n')]
      for (const [format, text] of variants.entries()) {
        const quotes = [{ msgType: 'text', content: { text } }, { msgType: 'richText', content: { richText: [{ text }] } },
          { msgType: 'markdown', content: { text } }, { msgType: 'interactiveCard', cardData: { cardParamMap: { markdownContent: text } } }]
        for (const [index, repliedMsg] of quotes.entries()) {
          const id = `inline-credential-${format}-${index}`
          await receiveDingtalk(h.ctx, message(id, { repliedMsg }))
          const saved = h.repo.triggers.get(key('dingtalk', 'cid-group', id))!
          expect(saved.meta.replyTo).toMatchObject({ text: redactedQuote })
          for (const value of values) expect(JSON.stringify(saved)).not.toContain(value)
        }
      }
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
    expect(debug).toHaveBeenCalledWith('DingTalk unsupported message structure', expect.objectContaining({ content: { other: 2 } }))
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/sessionWebhook|private-key-fixture|sensitive-debug-value|private-value/)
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

describe('DingTalk quote context', () => {
  it.each(['[引用图片]', '[引用消息]', '继续处理'])('includes quoted text in the group history summary (%s)', text => {
    const trigger = dingtalkTrigger(message('context', { text: { content: text } }), undefined, [], { text: '之前的组织结构需求' })
    expect(dingtalkContextMessage(trigger).text).toBe(`${text}\n[引用] 之前的组织结构需求`)
  })

  it('avoids duplicating the quote when the text already includes it', () => {
    const trigger = dingtalkTrigger(message('context', { text: { content: '继续处理之前的组织结构需求' } }), undefined, [], { text: '之前的组织结构需求' })
    expect(dingtalkContextMessage(trigger).text).toBe(trigger.text)
  })

  it('keeps image-only quote summaries compact', () => {
    const trigger = dingtalkTrigger(message('context', { text: { content: '[引用图片]' } }), undefined, [], { text: '[图片]' })
    expect(dingtalkContextMessage(trigger).text).toBe('[引用图片]')
  })

  it('keeps both the current and quoted text within the existing context length limit', () => {
    const trigger = dingtalkTrigger(message('context', { text: { content: '新'.repeat(500) } }), undefined, [], { text: '旧'.repeat(500) })
    const summary = dingtalkContextMessage(trigger).text
    expect(summary).toHaveLength(400)
    expect(summary).toMatch(/^新+\n\[引用\] 旧+$/)
  })

  it('redacts sensitive quote text in historical records before projecting it', () => {
    const trigger = dingtalkTrigger(message('context', { text: { content: '[引用消息]' } }), undefined, [], { text: 'access_token: context-fixture-value' })
    expect(dingtalkContextMessage(trigger).text).toBe('[引用消息]\n[引用] [引用内容包含敏感字段，已省略]')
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

  it('sends one deployment notice with only the after image and no follow-up tail or result link', async () => {
    const h = harness(), after = ref('after.png')
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ accessToken, expireIn: 7200 }))
      .mockResolvedValueOnce(Response.json({ errcode: 0, media_id: '@after-media' }))
      .mockResolvedValueOnce(Response.json({ processQueryKey: 'sent' }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await sendDingtalk(h.ctx, { id: key('gitlab-deploy-final', '69', 'merge-sha'), channel, kind: 'notice',
      text: '修改完毕（!69），按钮文案已调整，部署成功。', attachments: [after] })).toBe('sent')
    expect(h.attachments.read).toHaveBeenCalledExactlyOnceWith(after.id)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const body = JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))
    expect(body.msgKey).toBe('sampleMarkdown')
    expect(JSON.parse(body.msgParam).text).toBe('修改完毕（!69），按钮文案已调整，部署成功。\n\n![after.png](@after-media)')
    expect(JSON.parse(body.msgParam).text).not.toMatch(/回复工单|https?:\/\//)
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
