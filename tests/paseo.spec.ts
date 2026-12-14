import { appendFile, mkdir, mkdtemp, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { ProjectListResponseMessageSchema, WorkspaceCreateResponseSchema } from '@getpaseo/protocol/messages'
import { Engine, MemoryRepositories, key, type Candidate, type OutboundMessage, type ReceiveResult, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { apply, conversationMessage, notifyPaseoQuestions, paseoChannel, paseoKind, pollSession, receivePaseo, resolveSession } from '../src/sources/paseo.ts'
import { paseoNotification } from '../src/sources/paseo-channel.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { triggerMessage } from '../src/executor/paseo.ts'
import { TestDaemon } from './fixtures/paseo-runtime.ts'

describe('Paseo project and workspace contracts', () => {
  it('lists active projects by projectId and rejects unknown or archived explicit projects', async () => {
    const daemon = new TestDaemon()
    const active = daemon.addProject('prj_active')
    daemon.addProject('prj_archived'); daemon.archiveProject('prj_archived')
    const listed = ProjectListResponseMessageSchema.parse({ type: 'project.list.response', payload: await daemon.client.listProjects() }).payload
    expect(listed.projects).toEqual([active])
    for (const [projectId, errorCode] of [['prj_missing', 'unknown_project'], ['prj_archived', 'archived_project']] as const) {
      const result = await daemon.client.createWorkspace({ source: { kind: 'directory', path: '/fixture/work', projectId } })
      expect(result).toMatchObject({ workspace: null, error: expect.stringContaining(projectId), errorCode })
    }
    expect(daemon.workspaces.size).toBe(0)
    expect(daemon.projects.size).toBe(2)
  })

  it('creates a fresh directory workspace unless an identical creation key is replayed', async () => {
    const daemon = new TestDaemon()
    daemon.addProject('prj_shared')
    const source = { kind: 'directory' as const, path: '/fixture/work', projectId: 'prj_shared' }
    const input = { source, idempotencyKey: 'superagent:workspace:agent:prj_shared' }
    const first = WorkspaceCreateResponseSchema.parse({ type: 'workspace.create.response', payload: await daemon.client.createWorkspace(input) }).payload
    expect(first).toMatchObject({ error: null, workspace: { id: expect.any(String), projectId: source.projectId, workspaceDirectory: source.path } })
    await daemon.client.setWorkspaceTitle(first.workspace!.id, 'Renamed after creation')
    expect((await daemon.client.createWorkspace({ ...input, requestId: 'retry' })).workspace?.id).toBe(first.workspace!.id)
    expect(await daemon.client.createWorkspace({ ...input, title: 'Different creation intent' })).toMatchObject({ workspace: null, error: 'workspace_request_key_conflict' })
    const second = await daemon.client.createWorkspace({ source, idempotencyKey: 'different-agent' })
    expect(second.workspace?.id).not.toBe(first.workspace!.id)
    expect(daemon.workspaces.size).toBe(2)
    expect(daemon.projects.size).toBe(1)
    const agent = await daemon.client.createAgent({ agentId, provider: 'codex', cwd: source.path, workspaceId: first.workspace!.id })
    expect(agent).toMatchObject({ workspaceId: first.workspace!.id, cwd: source.path })
    await expect(daemon.client.createAgent({ agentId: sessionId, provider: 'codex', cwd: source.path, workspaceId: 'missing' })).rejects.toThrow('Workspace missing not found')
    expect(daemon.workspaces.size).toBe(2)
  })
})

const agentId = 'd070f3ad-19fa-4af3-a3f0-479ef668bc66', sessionId = '01a1afa8-27f4-7840-b65d-a427d651c4eb'
const at = '2026-11-06T07:00:00.000Z'
const record = (role: 'user' | 'assistant', id: string, text: string | string[], fields: Record<string, unknown> = {}) => {
  const parts = Array.isArray(text) ? text : [text]
  return JSON.stringify({
    type: 'response_item', timestamp: at, payload: { type: 'message', role, id,
      ...(role === 'user' ? { internal_chat_message_metadata_passthrough: { content_item_kinds: parts.map(() => 'user.text') } } : { phase: 'final_answer' }),
      content: parts.map(text => ({ type: role === 'user' ? 'input_text' : 'output_text', text })), ...fields },
  })
}

function ticketHarness() {
  const repo = new MemoryRepositories(), candidates: Candidate[] = [], outgoing = new Map<string, OutboundMessage>()
  const settings = SettingsSchema.parse({ eval: { mode: 'auto' },
    sources: { paseo: { enabled: true, config: { sessions: [{ id: agentId }] } } },
    policy: { sources: { paseo: { allowed: [{ id: 'operator' }] } } } })
  const sources = new SourceRegistry(() => settings); sources.register(paseoKind)
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const notify = (item: OutboundMessage) => { if (!outgoing.has(item.id)) outgoing.set(item.id, item) }
  const receipt: SourceContext['receipt'] = id => {
    const message = outgoing.get(id)
    return message?.channel.source === 'paseo' ? { ...message, status: 'pending' } : undefined
  }
  const engine = new Engine({ repo, scope: sources, policy: () => settingsPolicy(settings, sources), executor,
    assessor: { request: candidate => { candidates.push(candidate) } },
    outbox: { send: notify, status: id => outgoing.has(id) ? 'pending' : undefined, withdraw: id => { outgoing.delete(id) } } })
  const ctx = { config: () => sources.instance('paseo')?.enabled ? sources.instance('paseo')?.config : undefined,
    receive: (trigger: Trigger) => engine.receive(trigger), notify, receipt,
    tickets: { open: repo.tickets.open, get: repo.tickets.get, bindChannel: (id: string, channel: Parameters<Engine['bindChannel']>[1]) => { engine.bindChannel(id, channel) } },
    triggers: { get: repo.triggers.get }, threads: { get: repo.threads.get } } as unknown as SourceContext
  const human = (id: string, text: string) => ({ id, from: 'operator', at, text })
  const accept = async (id = 'first', selectedAgent = agentId) => {
    // A second configured conversation is used only for destination-isolation tests.
    const config = settings.sources.paseo!.config as { sessions: { id: string }[] }
    if (!config.sessions.some(item => item.id === selectedAgent)) {
      config.sessions.push({ id: selectedAgent })
    }
    await receivePaseo(ctx, selectedAgent, human(id, 'Please implement the agreed change'), [])
    engine.evaluateDue()
    const candidate = candidates.at(-1)!
    const decision = engine.decide(candidate.triggers[0]!.id, { kind: 'accept', evalId: candidate.evalId,
      title: 'Implement confirmed change', scope: 'confirmed scope', reason: 'confirmed', rules: ['copy'] })
    const ticket = repo.tickets.get(decision.ticketId!)!
    engine.assignmentStarted(ticket.id, ticket.assignments[0]!.id)
    engine.report(ticket.id, { state: 'blocked', summary: 'Needs a business decision', question: 'Choose A or B' })
    return repo.tickets.get(ticket.id)!
  }
  return { repo, sources, settings, engine, executor, candidates, outgoing, ctx, human, accept }
}

describe('Paseo ticket questions and answers', () => {
  it('queues one question, sends a numbered answer to the original worker and creates no second ticket', async () => {
    const h = ticketHarness(), ticket = await h.accept()
    notifyPaseoQuestions(h.ctx); notifyPaseoQuestions(h.ctx)
    expect(h.outgoing.size).toBe(1)
    expect([...h.outgoing.values()][0]).toMatchObject({ id: key('attention-reply', ticket.attention!.id),
      channel: paseoChannel(agentId), ticketId: ticket.id, text: expect.stringContaining('Choose A or B') })
    const answer = h.human('answer', `回复工单 ${ticket.id.slice(0, 8)}：选择 A`)
    await receivePaseo(h.ctx, agentId, answer, [])
    await receivePaseo(h.ctx, agentId, answer, [])
    h.engine.evaluateDue()
    const saved = h.repo.triggers.get(key('paseo', agentId, answer.id))!
    expect(saved.text).toBe(answer.text)
    expect(saved.threads).toEqual(h.repo.triggers.get(ticket.origin.triggerId)!.threads)
    expect(h.repo.triggers.disposition(saved.id)?.fanout).toEqual([ticket.id])
    expect(triggerMessage(saved, {})).toMatchObject({ answering: { ticket_id: ticket.id, question: 'Choose A or B' }, reply_available: true })
    expect(h.executor.deliver).toHaveBeenCalled()
    expect(h.repo.tickets.list()).toHaveLength(1)
    expect(h.candidates).toHaveLength(1)
    expect(h.repo.tickets.get(ticket.id)!.inputs.filter(item => item.kind === 'trigger' && item.triggerId === saved.id)).toHaveLength(1)
    h.engine.report(ticket.id, { state: 'progress', summary: 'Continuing with A', question: null })
    expect(h.repo.tickets.get(ticket.id)!.attention).toBeUndefined()
  })

  it('does not refuse or redeliver a numbered answer replay after its question closes', async () => {
    const h = ticketHarness(), ticket = await h.accept()
    notifyPaseoQuestions(h.ctx)
    const answer = h.human('replay', `回复工单 ${ticket.id.slice(0, 8)}：选择 A`)
    const id = key('paseo', agentId, answer.id)
    await receivePaseo(h.ctx, agentId, answer, [])
    expect(h.repo.triggers.disposition(id)?.fanout).toEqual([ticket.id])
    h.engine.report(ticket.id, { state: 'progress', summary: 'Continuing with A', question: null })
    expect(h.repo.tickets.get(ticket.id)!.attention).toBeUndefined()
    const before = h.outgoing.size
    h.executor.deliver.mockClear()

    await receivePaseo(h.ctx, agentId, answer, [])

    expect(h.repo.triggers.get(id)?.text).toBe(answer.text)
    expect(h.repo.tickets.get(ticket.id)!.inputs.filter(item => item.kind === 'trigger' && item.triggerId === id)).toHaveLength(1)
    expect(h.executor.deliver).not.toHaveBeenCalled()
    expect(h.outgoing.has(key('paseo-answer-refused', id))).toBe(false)
    expect(h.outgoing.size).toBe(before)
  })

  it('does not apply an already refused numbered answer replay to a later question', async () => {
    const h = ticketHarness(), ticket = await h.accept()
    h.engine.report(ticket.id, { state: 'progress', summary: 'No pending question', question: null })
    const answer = h.human('refused-replay', `回复工单 ${ticket.id.slice(0, 8)}：选择 A`)
    const id = key('paseo', agentId, answer.id)
    await receivePaseo(h.ctx, agentId, answer, [])
    const refusal = h.ctx.receipt(key('paseo-answer-refused', id))
    expect(refusal?.text).toContain('答案未转交')
    expect(h.repo.triggers.get(id)).toBeUndefined()
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Need a later decision', question: 'Choose C or D' })

    await receivePaseo(h.ctx, agentId, answer, [])

    expect(h.repo.triggers.get(id)).toBeUndefined()
    expect(h.ctx.receipt(key('paseo-answer-refused', id))).toEqual(refusal)
    expect(h.executor.deliver).not.toHaveBeenCalled()
    expect(h.repo.tickets.get(ticket.id)!.attention?.question).toBe('Choose C or D')

    const fresh = h.human('fresh', `回复工单 ${ticket.id.slice(0, 8)}：选择 C`)
    await receivePaseo(h.ctx, agentId, fresh, [])
    const saved = h.repo.triggers.get(key('paseo', agentId, fresh.id))!
    expect(saved.text).toBe(fresh.text)
    expect(saved.meta.answerToQuestion).toBe('Choose C or D')
    expect(h.repo.triggers.disposition(saved.id)?.fanout).toEqual([ticket.id])
  })

  it('recovers a pre-upgrade ticket channel and question without restarting its assignment or changing its mandate', async () => {
    const h = ticketHarness(), ticket = await h.accept(), origin = h.repo.triggers.get(ticket.origin.triggerId)!
    delete origin.channel; h.repo.triggers.save(origin)
    h.repo.tickets.save({ ...ticket, channels: [] })
    h.executor.start.mockClear(); h.executor.deliver.mockClear()
    notifyPaseoQuestions(h.ctx)
    const restored = h.repo.tickets.get(ticket.id)!
    expect(restored.channels).toEqual([paseoChannel(agentId)])
    expect(h.repo.triggers.get(origin.id)!.channel).toEqual(paseoChannel(agentId))
    expect(restored.mandate).toEqual(ticket.mandate)
    expect(restored.assignments).toEqual(ticket.assignments)
    expect(h.executor.start).not.toHaveBeenCalled(); expect(h.executor.deliver).not.toHaveBeenCalled()
    expect(h.outgoing.size).toBe(1)
    h.engine.report(ticket.id, { state: 'ready', summary: 'Done' })
    h.engine.reply({ purpose: 'result', ticketId: ticket.id, text: 'Done' })
    expect([...h.outgoing.values()].at(-1)?.channel).toEqual(paseoChannel(agentId))
  })

  it('selects the numbered question when two tickets are waiting and preserves unnumbered conversation as new intake', async () => {
    const h = ticketHarness(), first = await h.accept('first'), second = await h.accept('second')
    await receivePaseo(h.ctx, agentId, h.human('answer', `回复工单 ${second.id.slice(0, 8)}：B`), [])
    const saved = h.repo.triggers.get(key('paseo', agentId, 'answer'))!
    expect(h.repo.triggers.disposition(saved.id)?.fanout).toEqual([second.id])
    expect(h.repo.tickets.get(first.id)!.undelivered).toEqual([])
    await receivePaseo(h.ctx, agentId, h.human('discussion', 'What about another feature?'), [])
    expect(h.repo.triggers.disposition(key('paseo', agentId, 'discussion'))?.fanout).toEqual([])
    expect(h.repo.tickets.list()).toHaveLength(2)
  })

  it('refuses wrong, malformed, ended and cross-conversation references without new work', async () => {
    const h = ticketHarness(), ticket = await h.accept()
    const otherAgent = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    for (const [id, selectedAgent, text] of [
      ['wrong', agentId, '回复工单 deadbeef：A'],
      ['malformed', agentId, `回复工单 ${ticket.id.slice(0, 8)}`],
      ['other-session', otherAgent, `回复工单 ${ticket.id.slice(0, 8)}：A`],
    ]) await receivePaseo(h.ctx, selectedAgent!, h.human(id!, text!), [])
    h.engine.stopTicket(ticket.id)
    await receivePaseo(h.ctx, agentId, h.human('ended', `回复工单 ${ticket.id.slice(0, 8)}：A`), [])
    expect(h.repo.tickets.list()).toHaveLength(1)
    expect(h.repo.triggers.get(key('paseo', agentId, 'wrong'))).toBeUndefined()
    expect([...h.outgoing.values()].filter(item => item.text.includes('答案未转交'))).toHaveLength(4)
    expect(h.executor.deliver).not.toHaveBeenCalled()
  })

  it('withdraws replaced questions and stops notifications after source deselection', async () => {
    const h = ticketHarness(), ticket = await h.accept()
    notifyPaseoQuestions(h.ctx)
    h.engine.report(ticket.id, { state: 'blocked', summary: 'Different question', question: 'Choose C or D' })
    notifyPaseoQuestions(h.ctx)
    expect(h.outgoing.size).toBe(1)
    expect([...h.outgoing.values()][0]!.text).toContain('Choose C or D')
    h.settings.sources.paseo!.enabled = false
    h.outgoing.clear()
    notifyPaseoQuestions(h.ctx)
    expect(h.outgoing.size).toBe(0)
  })
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-paseo-test-'))
  const paseo = join(root, '.paseo'), codex = join(root, '.codex'), checkout = join(root, 'workspace')
  await mkdir(join(paseo, 'agents', 'project'), { recursive: true })
  await mkdir(join(codex, 'sessions', '2026', '11', '06'), { recursive: true })
  await writeFile(join(paseo, 'agents', 'project', `${agentId}.json`), JSON.stringify({ id: agentId, provider: 'codex', cwd: checkout,
    persistence: { provider: 'codex', sessionId } }))
  const file = join(codex, 'sessions', '2026', '11', '06', `rollout-2026-11-06T14-59-55-${sessionId}.jsonl`)
  await writeFile(file, `${record('user', 'old', 'old conversation')}\n${record('assistant', 'old-answer', 'the previous answer')}\n`)
  const state = new Map<string, unknown>(), received: Trigger[] = []
  let selected = true
  const receive = vi.fn(async (trigger: Trigger): Promise<ReceiveResult> => { received.push(trigger); return 'stored' })
  const ctx = { state: { get: (name: string) => state.get(name), set: (name: string, value: unknown) => state.set(name, value),
    keys: (family: { prefix: string }) => [...state.keys()].filter(name => name.startsWith(family.prefix)) },
    ready: Promise.resolve(), configured: () => true, report: vi.fn(),
    config: () => selected ? { sessions: [{ id: agentId }] } : { sessions: [] }, receive,
    tickets: { open: () => [] } } as unknown as SourceContext
  return { root, paseo, codex, checkout, file, state, received, receive, ctx, deselect: () => { selected = false } }
}

const forkId = '01a1afa8-27f4-7840-b65d-a427d651c4ec'
async function route(f: Awaited<ReturnType<typeof fixture>>, history: string[], message: string) {
  const id = history.at(-1)!, parent = history.at(-2)!
  const file = f.file.replace(sessionId, id)
  const header = JSON.stringify({ type: 'session_meta', payload: { id, cwd: f.checkout, forked_from_id: parent,
    history_mode: 'paginated', history_base: { thread_id: parent } } })
  await writeFile(file, `${header}\n${record('user', message, message)}\n`)
  await writeFile(join(f.codex, 'paseo-thread-routes.json'), JSON.stringify({ version: 1,
    logicalToReal: { [sessionId]: { realThreadId: id, history } } }))
  return file
}

describe('Paseo Codex intake', () => {
  it('registers the Source and watches a selected session until disposed', async () => {
    const f = await fixture(), disposers: (() => unknown)[] = []
    vi.stubEnv('HOME', f.root); vi.stubEnv('CODEX_HOME', f.codex)
    const register = vi.fn(() => () => {})
    apply({ orchestrator: { sources: { register }, context: () => f.ctx },
      effect: (work: () => () => unknown) => { disposers.push(work()) } } as never)
    try {
      await vi.waitFor(() => expect(f.ctx.report).toHaveBeenCalledWith('paseo', expect.objectContaining({ state: 'ready' })))
      expect(register).toHaveBeenCalledWith(paseoKind)
      await route(f, [sessionId, forkId], 'new request')
      await vi.waitFor(() => expect(f.received.map(trigger => trigger.text)).toEqual(['new request']), { timeout: 4000 })
    } finally {
      await disposers[1]!(); vi.unstubAllEnvs()
    }
  })
  it('starts at the routed tail for new and pre-router observers, then receives only new messages', async () => {
    for (const legacy of [false, true]) {
      const f = await fixture()
      if (legacy) f.state.set(`paseo-cursor:${agentId}`, { sessionId, file: f.file })
      const file = await route(f, [sessionId, forkId], 'already answered')
      const resolved = await resolveSession(agentId, f.paseo, f.codex)
      expect(resolved).toMatchObject({ sessionId: forkId, file })
      await pollSession(f.ctx, agentId, resolved)
      await appendFile(file, `${record('user', 'live', 'live')}\n`)
      await pollSession(f.ctx, agentId, resolved)
      expect(f.received.map(item => item.text)).toEqual(['live'])
      expect(f.received[0]!.meta.context).toMatchObject([{ text: 'already answered' }])
    }
  })

  it('drains pending messages across rapid forks and retries the first failed delivery without changing agent', async () => {
    const f = await fixture()
    await pollSession(f.ctx, agentId, await resolveSession(agentId, f.paseo, f.codex))
    await appendFile(f.file, `${record('user', 'pending', 'pending')}\n`)
    await route(f, [sessionId, forkId], 'first')
    await route(f, [sessionId, forkId, '01a1afa8-27f4-7840-b65d-a427d651c4ed'], 'second')
    const resolved = await resolveSession(agentId, f.paseo, f.codex)
    f.receive.mockImplementationOnce(async trigger => { f.received.push(trigger); return 'stored' }).mockRejectedValueOnce(new Error('unavailable'))
    await expect(pollSession(f.ctx, agentId, resolved)).rejects.toThrow('unavailable')
    await pollSession(f.ctx, agentId, resolved)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received.map(item => item.text)).toEqual(['pending', 'first', 'second'])
    expect(f.received[2]).toMatchObject({ channel: paseoChannel(agentId), meta: { agentId, frontdeskCwd: f.checkout,
      context: [{ id: 'old' }, { id: 'old-answer' }, { id: 'pending' }, { id: 'first' }] } })
  })

  it('does not follow malformed or unrelated routes, and resumes from the original cursor after repair', async () => {
    const f = await fixture()
    await pollSession(f.ctx, agentId, await resolveSession(agentId, f.paseo, f.codex))
    const poll = async () => pollSession(f.ctx, agentId, await resolveSession(agentId, f.paseo, f.codex))
    await writeFile(join(f.codex, 'paseo-thread-routes.json'), JSON.stringify({ version: 1,
      logicalToReal: { [sessionId]: { realThreadId: '../bad', history: [sessionId, '../bad'] } } }))
    await expect(poll()).rejects.toThrow()
    const file = await route(f, [sessionId, forkId], 'wrong')
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: forkId, forked_from_id: agentId } }) + '\n')
    await expect(poll()).rejects.toThrow()
    await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: forkId, cwd: f.checkout } }) + '\n')
    await expect(poll()).rejects.toThrow('Invalid Paseo thread route')
    await route(f, [sessionId, forkId], 'recovered')
    await poll()
    expect(f.received.map(item => item.text)).toEqual(['recovered'])
  })

  it('keeps the old cursor until a partial line finishes and refuses to rewind when the mapping disappears', async () => {
    const f = await fixture()
    const poll = async () => pollSession(f.ctx, agentId, await resolveSession(agentId, f.paseo, f.codex))
    await poll()
    await appendFile(f.file, record('user', 'end', 'end'))
    await route(f, [sessionId, forkId], 'start')
    await poll()
    expect(f.received).toHaveLength(0)
    await appendFile(f.file, '\n')
    await poll()
    await writeFile(join(f.codex, 'paseo-thread-routes.json'), JSON.stringify({ version: 1, logicalToReal: {} }))
    await expect(poll()).rejects.toThrow('Invalid Paseo thread route')
    expect(f.received.map(item => item.text)).toEqual(['end', 'start'])
  })
  it('resolves only a selected Codex agent and rejects other providers', async () => {
    const f = await fixture()
    expect(await resolveSession(agentId, f.paseo, f.codex)).toEqual({ sessionId, file: f.file, cwd: f.checkout })
    await writeFile(join(f.paseo, 'agents', 'project', `${agentId}.json`), JSON.stringify({ id: agentId, provider: 'pi' }))
    await expect(resolveSession(agentId, f.paseo, f.codex)).rejects.toThrow('no local Codex session')
    await expect(resolveSession('../bad', f.paseo, f.codex)).rejects.toThrow('Invalid Paseo agent ID')
  })

  it('filters injected instructions, reasoning, tools and non-final assistant text', () => {
    expect(conversationMessage(record('user', '1', 'hello'))).toMatchObject({ id: '1', from: 'operator', text: 'hello' })
    expect(conversationMessage(record('assistant', '2', 'answer'))).toMatchObject({ bot: true, text: 'answer' })
    expect(conversationMessage(record('user', '3', 'injected', { internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions'] } }))).toBeUndefined()
    expect(conversationMessage(record('assistant', '4', 'progress', { phase: 'commentary' }))).toBeUndefined()
    expect(conversationMessage(JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'secret' } }))).toBeUndefined()
    expect(conversationMessage('null')).toBeUndefined()
    expect(conversationMessage(record('user', '5', 'bad', { content: [null] }))).toBeUndefined()
  })

  it('rejects empty, mixed or malformed human content kinds and non-human roles', () => {
    const parts = ['request', 'additional text']
    for (const kinds of [[], ['user.text', 'agents_md.instructions'], ['agents_md.instructions', 'user.text'], ['user.text', null], 'user.text', undefined]) {
      expect(conversationMessage(record('user', 'invalid-kinds', parts, {
        internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
      }))).toBeUndefined()
    }
    expect(conversationMessage(record('user', 'developer', parts, { role: 'developer' }))).toBeUndefined()
    expect(conversationMessage(record('user', 'system', parts, { role: 'system' }))).toBeUndefined()
    expect(conversationMessage(record('assistant', 'commentary', parts, { phase: 'commentary' }))).toBeUndefined()
  })

  it('starts at the end, retains bounded conversation, and consumes a new complete human message only once', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(0)
    await appendFile(f.file, `${record('assistant', 'comment', 'internal', { phase: 'commentary' })}\n${record('user', 'new', 'Please implement the agreed change')}\n`)
    await pollSession(f.ctx, agentId, resolved)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(1)
    expect(f.received[0]).toMatchObject({ id: key('paseo', agentId, 'new'), human: true, text: 'Please implement the agreed change',
      meta: { agentId, messageId: 'new', frontdeskCwd: f.checkout, context: [{ id: 'old' }, { id: 'old-answer', bot: true }] } })
    expect(f.received[0]!.addressed).toBeUndefined()
    expect(f.received[0]!.channel).toEqual(paseoChannel(agentId))
    expect(triggerMessage(f.received[0]!, {})).toMatchObject({ reply_available: true, conversation: [{ id: 'old' }, { id: 'old-answer' }] })
    const context = await paseoKind.threadContext!.read({} as never, f.received[0]!, 'thread', undefined, { sessions: [{ id: agentId }] })
    expect(context.messages.map(message => message.id)).toEqual(['old', 'old-answer', 'new'])
    expect(await paseoKind.threadContext!.read({} as never, f.received[0]!, 'parent', undefined, { sessions: [{ id: agentId }] }))
      .toMatchObject({ messages: [], status: 'not_available' })
  })

  it('consumes multi-part human input once and preserves the attachment text in the trigger and next context', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    const parts = ['看下这个图的bug。是否能理解这个问题', 'Attached file: reproduction.mp4\nPath: /tmp/paseo-fixture/reproduction.mp4\nMIME type: video/mp4']
    const text = parts.join('\n')
    await appendFile(f.file, `${record('user', 'with-attachment', parts)}\n`)
    await pollSession(f.ctx, agentId, resolved)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(1)
    expect(f.received[0]).toMatchObject({ id: key('paseo', agentId, 'with-attachment'), human: true, text,
      meta: { agentId, messageId: 'with-attachment', frontdeskCwd: f.checkout } })

    await appendFile(f.file, `${record('user', 'follow-up', '继续')}\n`)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(2)
    expect(f.received[1]!.meta.context).toContainEqual({ id: 'with-attachment', from: 'operator', at, text })
  })

  it('retains the displayed backend answer for the next human message without reingesting notices or agent messages', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    const answer = '当前分支是 develop，是否需要切换到 main？'
    const notice = paseoNotification({ id: 'direct-answer', channel: paseoChannel(agentId), kind: 'reply', text: answer })
    const internal = '<paseo-system version="1" kind="agent-message" source-agent-id="other-agent">\nInternal context only\n</paseo-system>'
    await appendFile(f.file, [record('user', 'notice', notice), record('user', 'multi-notice', [notice, 'additional notice text']),
      record('assistant', 'displayed', answer), record('user', 'agent-message', internal),
      record('user', 'multi-agent-message', [internal, 'additional internal text']), record('user', 'confirm', '切回 main')].join('\n') + '\n')
    await pollSession(f.ctx, agentId, resolved)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received.map(trigger => trigger.text)).toEqual(['切回 main'])
    expect(f.received[0]!.meta.context).toEqual(expect.arrayContaining([{ id: 'displayed', from: 'assistant', at, text: answer, bot: true }]))
    expect(JSON.stringify(f.received[0]!.meta.context)).not.toContain('Internal context only')
    expect(JSON.stringify(f.received[0]!.meta.context)).not.toContain('[dsh-superagent-notification:')
  })

  it('waits for a complete line, resumes after receive failure, and stops after deselection', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    const line = record('user', 'new', 'do this')
    await appendFile(f.file, line.slice(0, 30))
    await pollSession(f.ctx, agentId, resolved)
    expect(f.receive).not.toHaveBeenCalled()
    await appendFile(f.file, `${line.slice(30)}\n`)
    f.receive.mockRejectedValueOnce(new Error('unavailable'))
    await expect(pollSession(f.ctx, agentId, resolved)).rejects.toThrow('unavailable')
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(1)
    await appendFile(f.file, `${record('user', 'later', 'other')}\n`)
    f.deselect()
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received).toHaveLength(1)
  })

  it('does not replay a line that was already partial when observation started', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    const old = record('user', 'partial-old', 'old request')
    await appendFile(f.file, old.slice(0, 25))
    await pollSession(f.ctx, agentId, resolved)
    await appendFile(f.file, `${old.slice(25)}\n${record('user', 'new', 'new request')}\n`)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received.map(trigger => trigger.text)).toEqual(['new request'])
  })

  it('skips oversized tool records without blocking the next user message', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    await appendFile(f.file, `${JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(4 * 1024 * 1024) } })}\n${record('user', 'new', 'new request')}\n`)
    await pollSession(f.ctx, agentId, resolved)
    await pollSession(f.ctx, agentId, resolved)
    expect(f.received.map(trigger => trigger.text)).toEqual(['new request'])
  })

  it('does not replay a replaced or truncated rollout', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    await pollSession(f.ctx, agentId, resolved)
    await truncate(f.file, 0)
    await expect(pollSession(f.ctx, agentId, resolved)).rejects.toThrow('truncated')
    expect(f.received).toHaveLength(0)
  })

  it('feeds unaddressed messages into existing policy as inferred candidates', async () => {
    const f = await fixture(), resolved = await resolveSession(agentId, f.paseo, f.codex)
    const settings = SettingsSchema.parse({ eval: { mode: 'auto' }, sources: { paseo: { enabled: true, config: { sessions: [{ id: agentId }] } } },
      policy: { sources: { paseo: { allowed: [{ id: 'operator' }] } } } })
    const sources = new SourceRegistry(() => settings); sources.register(paseoKind)
    const repo = new MemoryRepositories(), candidates: Candidate[] = []
    const engine = new Engine({ repo, scope: sources, policy: () => settingsPolicy(settings, sources),
      assessor: { request: candidate => { candidates.push(candidate) } }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
    f.receive.mockImplementation(async trigger => engine.receive(trigger))
    await pollSession(f.ctx, agentId, resolved)
    await appendFile(f.file, `${record('user', 'candidate', 'Please fix the button wording')}\n`)
    await pollSession(f.ctx, agentId, resolved)
    engine.evaluateDue()
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ strength: 'inferred', triggers: [{ text: 'Please fix the button wording' }] })
    const candidate = candidates[0]!
    const decision = engine.decide(candidate.triggers[0]!.id, { kind: 'accept', evalId: candidate.evalId, title: 'Fix wording', scope: 'button', reason: 'matches', rules: ['copy'] })
    expect(decision.kind).toBe('accept')
    expect(repo.tickets.get(decision.ticketId!)?.origin.triggerId).toBe(candidate.triggers[0]!.id)
  })
})
