/** Independent investigation Profiles through real ticket acceptance, SQLite, and the injected Paseo daemon. */
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Runtime } from '../src/app/runtime.ts'
import { Store } from '../src/app/store.ts'
import { latestAssignment, type Ticket } from '../src/core/index.ts'
import { READ_ONLY_INVESTIGATION_RULE, isReadOnlyInvestigation, type RoleModel, type Settings } from '../src/policy.ts'
import { PaseoRuntime } from '../src/runtime/paseo.ts'
import { RuntimeState } from '../src/runtime/state.ts'
import { loadConfig } from '../src/server/config.ts'
import { paseoKind, paseoTrigger } from '../src/sources/paseo.ts'
import { testMachine } from './fixtures/deployment.ts'
import { assessorProfile, executorProfile, managedFixture, TestDaemon, type ManagedFixture } from './fixtures/paseo-runtime.ts'
import { trashSync } from './fixtures/trash.ts'

const projectId = 'prj_investigation_profile'
const receiver = 'd070f3ad-19fa-4af3-a3f0-479ef668bc66'
const investigationProfile: RoleModel = { profileId: 'investigation-example', name: 'Investigator', provider: 'pi',
  model: 'example-investigation', thinkingOptionId: 'low' }
const investigationRef = { profileId: investigationProfile.profileId, name: investigationProfile.name }
const RULE = READ_ONLY_INVESTIGATION_RULE
let fixture: ManagedFixture | undefined
afterEach(async () => {
  if (fixture) {
    await fixture.close()
    trashSync(fixture.root, { recursive: true, force: true })
    fixture = undefined
  }
  vi.restoreAllMocks()
})

function daemonForProject() {
  const daemon = new TestDaemon()
  daemon.addProject(projectId)
  daemon.profiles.push(investigationProfile)
  return daemon
}

async function open(daemon = daemonForProject(), placement: { projectId?: string } = { projectId }) {
  const f = fixture = await managedFixture(placement, undefined, daemon)
  f.runtime.sources.register(paseoKind)
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, paseo: { enabled: true, config: { sessions: [{ id: receiver }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, paseo: { allowed: [{ id: 'operator' }] } },
      rules: [...settings.policy.rules, { id: RULE, name: 'Read-only investigation', enabled: true, instruction: 'Investigate only.' }] } })
  return f
}

async function saveExecutor(f: ManagedFixture, patch: Partial<Settings['executor']>) {
  const { store, settings } = f.runtime
  const result = await settings.save('executor', { ...store.settings().executor, ...patch }, store.blockRevision('executor'), 'panel')
  expect(result).toMatchObject({ saved: true, policy_changed: false, restarting: false })
}

async function tool(f: ManagedFixture, owner: string, name: string, args: object) {
  const response = await f.rpc(owner, 'tool', { name, args })
  expect(response.ok).toBe(true)
  expect(await response.json()).not.toHaveProperty('isError')
}

async function acceptInvestigation(f: ManagedFixture, id = 'investigation') {
  const trigger = paseoTrigger(receiver, { id, from: 'operator', at: new Date().toISOString(),
    text: 'Why did CI fail? Investigate only.' }, [])
  expect(f.runtime.receive(trigger)).toBe('stored')
  await f.runtime.idle()
  await tool(f, f.runtime.masterId, 'orchestrator_eval', { trigger_id: trigger.id })
  await tool(f, f.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: trigger.id, decision: 'accept',
    title: 'Investigate CI failure', scope: 'Read-only evidence', reason: 'Investigate only', worktree_name: 'investigate-ci', intent_evidence: trigger.text,
    direction: { implementation_requested: false, investigation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: trigger.text },
    rule_assessments: f.runtime.store.settings().policy.rules.filter(rule => rule.enabled).map(rule => ({
      rule_id: rule.id, matched: rule.id === RULE, reason: 'Judged from the request',
    })) })
  await f.runtime.idle()
  const ticket = f.runtime.store.tickets.list().find(ticket => ticket.origin.triggerId === trigger.id)!
  expect(ticket).toBeDefined()
  expect(isReadOnlyInvestigation(ticket.mandate)).toBe(true)
  return { ticket, trigger, owner: `worker-${ticket.id}` }
}

function expectWorker(f: ManagedFixture, ticket: Ticket, profile: RoleModel) {
  const binding = f.adapter.binding(`worker-${ticket.id}`), { profileId: _id, name: _name, ...launch } = profile
  expect(binding).toMatchObject({ profile, projectId, cwd: ticket.execution!.directory, workspaceId: expect.any(String), createdRemote: true })
  expect(f.daemon.workspaces.get(binding.workspaceId!)?.projectId).toBe(projectId)
  expect(f.daemon.creates.find(input => input.agentId === binding.agentId)).toMatchObject({ ...launch, workspaceId: binding.workspaceId, cwd: binding.cwd })
  return binding
}

async function restart(f: ManagedFixture, afterClose?: () => void, placement: { projectId?: string } = { projectId }) {
  await f.close()
  fixture = undefined
  afterClose?.()
  const restored = fixture = await managedFixture(placement, f.root, f.daemon)
  restored.runtime.sources.register(paseoKind)
  return restored
}

it.each([false, true])('launches the investigation and implementation workers in the configured Project (dedicated Profile: %s)', async configured => {
  const daemon = daemonForProject()
  const provision = vi.spyOn(daemon.client, 'createWorkspace'), create = vi.spyOn(daemon.client, 'createAgent')
  const f = await open(daemon), invalidate = vi.spyOn(f.adapter, 'invalidateProfile')
  await saveExecutor(f, { investigationModel: configured ? investigationProfile : null })
  if (configured) expect(invalidate).toHaveBeenCalledWith(investigationProfile.profileId)
  const started = vi.spyOn(f.runtime.engine, 'assignmentStarted')
  const ordinary = await f.acceptedTicket(), investigation = await acceptInvestigation(f)
  expect(started).toHaveBeenCalledTimes(2)
  expect(ordinary.ticket.execution).not.toHaveProperty('profile')
  if (configured) expect(investigation.ticket.execution?.profile).toEqual(investigationRef)
  else expect(investigation.ticket.execution).not.toHaveProperty('profile')
  expect(investigation.ticket.execution?.directory).toBe(join(f.root, 'investigations', investigation.ticket.execution!.name))
  const workers = [expectWorker(f, ordinary.ticket, executorProfile),
    expectWorker(f, investigation.ticket, configured ? investigationProfile : executorProfile)]
  for (const binding of workers) {
    const workspaceIndex = daemon.workspaceCreates.findIndex(input => input.source.kind === 'directory' && input.source.path === binding.cwd)
    const agentIndex = daemon.creates.findIndex(input => input.agentId === binding.agentId)
    expect(daemon.workspaceCreates[workspaceIndex]?.source).toEqual({ kind: 'directory', path: binding.cwd, projectId })
    expect(provision.mock.invocationCallOrder[workspaceIndex]).toBeLessThan(create.mock.invocationCallOrder[agentIndex]!)
  }
  expect(daemon.workspaceCreates).toHaveLength(3)
  expect(daemon.projects.size).toBe(1)
})

it.each([false, true])('keeps the Profile choice of a queued investigation when settings change before launch (dedicated at acceptance: %s)', async configured => {
  const f = await open()
  await saveExecutor(f, { investigationModel: configured ? investigationProfile : null, maxWorkers: 1 })
  await f.acceptedTicket()
  const investigation = await acceptInvestigation(f)
  expect(latestAssignment(investigation.ticket)?.state).toBe('pending')
  expect(investigation.ticket.execution?.profile).toEqual(configured ? investigationRef : undefined)
  expect(f.adapter.state.get('binding', investigation.owner)).toBeUndefined()
  // Open another worker slot in the save that changes the Profile, while the first worker keeps running.
  await saveExecutor(f, { investigationModel: assessorProfile, maxWorkers: 2 })
  await f.runtime.pump()
  await f.runtime.idle()
  const launched = f.runtime.store.tickets.get(investigation.ticket.id)!
  expect(latestAssignment(launched)?.state).toBe('running')
  expect(launched.execution?.profile).toEqual(configured ? investigationRef : undefined)
  expectWorker(f, launched, configured ? investigationProfile : executorProfile)
})

it.each(['frozen', 'default'] as const)('rejects a queued worker whose %s Profile was deleted while its launch cache was warm', async kind => {
  const f = await open(), profile = kind === 'frozen' ? investigationProfile : executorProfile
  await saveExecutor(f, { investigationModel: kind === 'frozen' ? profile : null, maxWorkers: 1 })
  const first = kind === 'frozen' ? await acceptInvestigation(f, 'warm-cache') : await f.acceptedTicket()
  expectWorker(f, first.ticket, profile)
  const queued = kind === 'frozen' ? await acceptInvestigation(f, 'queued') : await f.acceptedTicket()
  expect(latestAssignment(queued.ticket)?.state).toBe('pending')
  expect(f.adapter.state.get('binding', queued.owner)).toBeUndefined()
  const creates = f.daemon.creates.length, workspaces = f.daemon.workspaceCreates.length
  const catalog = vi.spyOn(f.daemon.client, 'getDaemonConfig')
  f.daemon.profiles = f.daemon.profiles.filter(item => item.profileId !== profile.profileId)
  // The daemon changed without a Settings save or an explicit cache invalidation.
  f.runtime.engine.stopTicket(first.ticket.id)
  await f.runtime.idle()
  const failed = f.runtime.store.tickets.get(queued.ticket.id)!
  expect(latestAssignment(failed)?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining(profile.profileId) })
  expect(latestAssignment(failed)?.report?.summary).toContain(profile.name)
  if (kind === 'frozen') {
    expect(failed.execution?.profile).toEqual(investigationRef)
    expect(latestAssignment(failed)?.report?.summary).toMatch(/frozen investigation profile.*same ID.*retry/i)
  }
  expect(catalog).toHaveBeenCalled()
  expect(f.adapter.state.get('binding', queued.owner)).toBeUndefined()
  expect(f.daemon.creates).toHaveLength(creates)
  expect(f.daemon.workspaceCreates).toHaveLength(workspaces)
  expect(f.runtime.executor.activeCount()).toBe(0)
})

it.each(['selected', 'all'] as const)('discards an in-flight catalog response after %s Profile cache invalidation', async kind => {
  const f = await open(), { daemon, adapter } = f
  const oldCatalog = await daemon.client.getDaemonConfig()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  vi.spyOn(daemon.client, 'getDaemonConfig').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return oldCatalog
  })
  const delayed = adapter.context.sessionController.create({ sessionId: 'stale-profile-response', workspaceId: f.root,
    agentPreset: 'dsh-superagent-worker', profileId: executorProfile.profileId })
  try {
    await entered.promise
    const updated = { ...executorProfile, model: 'example-codex-after-invalidation' }
    daemon.profiles = daemon.profiles.map(item => item.profileId === updated.profileId ? updated : item)
    adapter.invalidateProfile(kind === 'selected' ? updated.profileId : undefined)
    const first = await f.acceptedTicket()
    expectWorker(f, first.ticket, updated)
    release.resolve()
    await delayed
    const next = await f.acceptedTicket()
    expectWorker(f, next.ticket, updated)
    expect(adapter.binding('stale-profile-response').profile).toEqual(updated)
  } finally {
    release.resolve()
    await delayed.catch(() => {})
  }
})

it.each(['selected', 'all'] as const)('rechecks an in-flight missing Profile after %s cache invalidation', async kind => {
  const f = await open(), { daemon, adapter } = f
  daemon.profiles = daemon.profiles.filter(profile => profile.profileId !== executorProfile.profileId)
  const oldCatalog = await daemon.client.getDaemonConfig()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  vi.spyOn(daemon.client, 'getDaemonConfig').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return oldCatalog
  })
  const delayed = adapter.context.sessionController.create({ sessionId: 'stale-missing-profile', workspaceId: join(f.root, 'stale-missing-profile'),
    agentPreset: 'dsh-superagent-worker', profileId: executorProfile.profileId })
  const result = delayed.then(() => ({ ok: true }), error => ({ ok: false, error: String(error) }))
  try {
    await entered.promise
    const restored = { ...executorProfile, model: 'example-restored-profile' }
    daemon.profiles.push(restored)
    adapter.invalidateProfile(kind === 'selected' ? restored.profileId : undefined)
    expectWorker(f, (await f.acceptedTicket()).ticket, restored)
    release.resolve()
    expect(await result).toEqual({ ok: true })
    expect(adapter.binding('stale-missing-profile').profile).toEqual(restored)
  } finally {
    release.resolve()
    await result
  }
})

it('bounds Profile lookup retries when the cache is invalidated again during the retry', async () => {
  const { adapter, daemon, root } = await open()
  const catalog = daemon.client.getDaemonConfig
  const invalidate = async () => {
    adapter.invalidateProfile(executorProfile.profileId)
    return catalog()
  }
  const read = vi.spyOn(daemon.client, 'getDaemonConfig').mockImplementationOnce(invalidate).mockImplementationOnce(invalidate)
  await expect(adapter.context.sessionController.create({ sessionId: 'changing-profile', workspaceId: join(root, 'changing-profile'),
    agentPreset: 'dsh-superagent-worker', profileId: executorProfile.profileId })).rejects.toThrow(/Profile catalog changed.*retry/i)
  expect(read).toHaveBeenCalledTimes(2)
  expect(adapter.state.get('binding', 'changing-profile')).toBeUndefined()
})

it.each([
  { missing: false, keepBinding: false },
  { missing: true, keepBinding: false },
  { missing: true, keepBinding: true },
])('isolates a lost running investigation during restart (%j)', async ({ missing, keepBinding }) => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, owner } = await acceptInvestigation(f), original = expectWorker(f, ticket, investigationProfile)
  const other = await f.acceptedTicket(), healthy = expectWorker(f, other.ticket, executorProfile)
  await saveExecutor(f, { investigationModel: assessorProfile })
  const restored = await restart(f, () => {
    if (!keepBinding) {
      const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
      try { state.delete('binding', owner) } finally { state.close() }
    }
    f.daemon.snapshots.delete(original.agentId)
    f.daemon.workspaces.delete(original.workspaceId!)
    if (missing) f.daemon.profiles = f.daemon.profiles.filter(item => item.profileId !== investigationProfile.profileId)
  })
  await restored.runtime.idle()
  expect(restored.runtime.health.runtime?.state).toBe('ready')
  const current = restored.runtime.store.tickets.get(ticket.id)!
  const unaffected = restored.runtime.store.tickets.get(other.ticket.id)!
  expect(current.execution?.profile).toEqual(investigationRef)
  expect(latestAssignment(unaffected)?.state).toBe('running')
  expect(latestAssignment(unaffected)?.id).not.toBe(latestAssignment(other.ticket)?.id)
  expect(restored.adapter.binding(other.owner).agentId).toBe(healthy.agentId)
  if (missing) {
    expect(latestAssignment(current)?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining(investigationProfile.profileId) })
    expect(restored.adapter.state.get('binding', owner)?.agentId).toBe(keepBinding ? original.agentId : undefined)
  } else {
    expect(latestAssignment(current)?.state).toBe('running')
    expect(latestAssignment(current)?.report).toBeUndefined()
    const rebuilt = expectWorker(restored, current, investigationProfile)
    expect(rebuilt.agentId).not.toBe(original.agentId)
    expect(restored.daemon.sent.some(row => row.agentId === rebuilt.agentId && row.text.includes(ticket.origin.triggerId))).toBe(true)
  }
})

it.each(['missing', 'still running', 'already closed'] as const)('recovers other tickets and discards an orphan child with a missing parent binding (%s)', async disposition => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, owner } = await acceptInvestigation(f), parent = expectWorker(f, ticket, investigationProfile)
  const other = await acceptInvestigation(f, 'healthy'), healthy = expectWorker(f, other.ticket, investigationProfile)
  await f.adapter.createChild(parent, { prompt: 'Inspect fixture evidence' })
  const child = f.adapter.children(owner)[0]!, snapshot = f.daemon.snapshots.get(child.agentId)!
  const execution = f.adapter.state.list('execution').find(row => row.childAlias === child.id)!
  expect(child.createdRemote).toBe(true)
  expect(['reserved', 'running']).toContain(execution.state)
  // Recreate the ledger left by a crash before child cleanup, or a prior recovery with a pending notification.
  await f.close(); fixture = undefined
  const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
  try {
    state.atomic(() => {
      state.delete('binding', owner)
      state.put('binding', child.id, disposition === 'already closed' ? { ...child, closed: true, status: 'closed' } : child)
      state.put('execution', execution.id, disposition === 'already closed'
        ? { ...execution, state: 'killed', endedAt: new Date().toISOString(), cleanupPending: false, notification: 'pending' } : execution)
    })
  } finally { state.close() }
  f.daemon.snapshots.delete(parent.agentId)
  if (disposition === 'still running') f.daemon.snapshots.set(child.agentId, snapshot)
  else f.daemon.snapshots.delete(child.agentId)
  f.daemon.workspaces.delete(parent.workspaceId!)
  const archive = vi.spyOn(f.daemon.client, 'archiveAgent')
  const adapter = new PaseoRuntime(loadConfig({ stateDir: f.root, paseo: { projectId } }), { client: f.daemon.client })
  let runtime: Runtime | undefined
  try {
    await adapter.ready
    runtime = new Runtime(adapter.context, testMachine({ stateDir: f.root }), () => {})
    runtime.sources.register(paseoKind)
    await expect(runtime.ready).resolves.toBeUndefined()
    await runtime.idle()
    expect(runtime.health.runtime?.state).toBe('ready')
    expect(adapter.binding(child.id)).toMatchObject({ closed: true, status: 'closed' })
    expect(adapter.state.get('execution', execution.id)).toMatchObject({ state: 'killed', endedAt: expect.any(String), cleanupPending: false, notification: 'discarded' })
    expect(adapter.context.agents.has(child.id)).toBe(false)
    if (disposition === 'still running') expect(archive).toHaveBeenCalledWith(child.agentId)
    else expect(archive).not.toHaveBeenCalledWith(child.agentId)
    expect(adapter.binding(other.owner).agentId).toBe(healthy.agentId)
    expect(latestAssignment(runtime.store.tickets.get(other.ticket.id)!)?.state).toBe('running')
    expect(adapter.binding(owner).agentId).not.toBe(parent.agentId)
    expect(adapter.binding(owner).profile).toEqual(investigationProfile)
    expect(latestAssignment(runtime.store.tickets.get(ticket.id)!)?.state).toBe('running')
    await adapter.reconcile()
    expect(adapter.state.get('execution', execution.id)?.notification).toBe('discarded')
    expect(f.daemon.sent.some(row => row.text.includes(child.agentId))).toBe(false)
  } finally {
    try { await runtime?.stop() } finally { await adapter.close(); trashSync(f.root) }
  }
})

it.each(['interrupted turn', 'lost first ACK'] as const)('resends the full assignment to a rebuilt worker without a configured Project (%s)', async condition => {
  const f = await open(daemonForProject(), {})
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, trigger, owner } = await acceptInvestigation(f), original = f.adapter.binding(owner)
  expect(original.projectId).toBeUndefined()
  const requestId = `assignment:${ticket.id}`, messageId = f.runtime.sessions.promptedId(requestId), id = `${owner}:${messageId}`
  await f.sync(owner)
  const receipt = f.adapter.state.get('delivery', id)!
  expect(receipt.consumedAt).toBeTruthy()
  expect(f.adapter.state.list('event', owner).some(event => event.type === 'user/message' && event.data.id === messageId)).toBe(true)
  expect(await f.runtime.sessions.holds(owner, requestId)).toBe(true)
  const restored = await restart(f, () => {
    const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
    try { state.delete('binding', owner) } finally { state.close() }
    f.daemon.snapshots.delete(original.agentId)
    f.daemon.workspaces.delete(original.workspaceId!)
    if (condition === 'lost first ACK') {
      const store = new Store(join(f.root, 'orchestrator.sqlite'))
      try {
        const saved = store.tickets.get(ticket.id)!, assignment = latestAssignment(saved)!
        store.tickets.save({ ...saved, assignments: [{ ...assignment, state: 'pending', startedAt: undefined, idleAt: undefined, report: undefined }] })
      } finally { store.close() }
    }
  }, {})
  await restored.runtime.idle()
  const rebuilt = restored.adapter.binding(owner)
  expect(rebuilt).toMatchObject({ profile: investigationProfile, createdRemote: true })
  expect(rebuilt.projectId).toBeUndefined()
  expect(rebuilt.agentId).not.toBe(original.agentId)
  expect(latestAssignment(restored.runtime.store.tickets.get(ticket.id)!)?.state).toBe('running')
  const sent = restored.daemon.sent.filter(row => row.agentId === rebuilt.agentId)
  const full = sent.filter(row => row.text.includes(ticket.origin.triggerId))
  expect(full).toHaveLength(1)
  const delivery = restored.adapter.state.list('delivery', owner).find(row => row.remoteId === full[0]!.messageId)!
  const text = delivery.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  expect(JSON.parse(text)).toMatchObject({ ticket_id: ticket.id, title: ticket.title, assignment: ticket.execution!.assignment,
    trigger: { trigger_id: trigger.id, text: trigger.text } })
  expect(full[0]!.text).toContain(text)
  if (condition === 'interrupted turn') {
    expect(sent.some(row => row.text.includes('The host restarted during this ticket'))).toBe(true)
  } else {
    expect(delivery.id).toBe(id)
    expect(delivery.remoteId).not.toBe(receipt.remoteId)
    await restored.runtime.sessions.prompt(owner, requestId, text, 'queue')
    expect(restored.daemon.sent.filter(row => row.agentId === rebuilt.agentId && row.messageId === delivery.remoteId)).toHaveLength(1)
  }
})

it.each(['available', 'missing', 'paused after creation', 'remote only', 'remote and Profile'] as const)('recovers a transient retry using its frozen Profile (%s)', async condition => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, owner } = await acceptInvestigation(f), original = expectWorker(f, ticket, investigationProfile)
  await saveExecutor(f, { investigationModel: null })
  if (condition === 'paused after creation') {
    const ensure = f.runtime.sessions.ensure.bind(f.runtime.sessions)
    let paused = false
    vi.spyOn(f.runtime.sessions, 'ensure').mockImplementation(async (...args) => {
      const agent = await ensure(...args)
      if (args[0] === owner && !paused) {
        paused = true
        f.runtime.store.saveSettings({ ...f.runtime.store.settings(), paused: true })
      }
      return agent
    })
  }
  const agent = f.adapter.agent(owner)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    f.adapter.context.emit('agent/error', { agent, error: Object.assign(new Error('Service Unavailable'), { status: 503 }) })
    if (condition !== 'remote only' && condition !== 'remote and Profile') {
      f.adapter.context.agents.delete(owner)
      f.adapter.state.delete('binding', owner)
    }
    f.daemon.snapshots.delete(original.agentId)
    f.daemon.workspaces.delete(original.workspaceId!)
    if (condition === 'missing' || condition === 'remote and Profile') f.daemon.profiles = f.daemon.profiles.filter(item => item.profileId !== investigationProfile.profileId)
    await vi.advanceTimersByTimeAsync(15_000)
    if (condition === 'paused after creation') {
      await vi.waitFor(() => expect(f.runtime.store.settings().paused).toBe(true))
      await vi.advanceTimersByTimeAsync(0)
      expect(f.daemon.sent.some(row => row.text.includes('Your last turn failed for a passing reason'))).toBe(false)
      f.runtime.store.saveSettings({ ...f.runtime.store.settings(), paused: false })
      await vi.advanceTimersByTimeAsync(5_000)
    }
  } finally { vi.useRealTimers() }
  const current = () => f.runtime.store.tickets.get(ticket.id)!
  if (condition === 'missing' || condition === 'remote and Profile') {
    await vi.waitFor(() => expect(latestAssignment(current())?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining(investigationProfile.profileId) }))
    expect(f.adapter.state.get('binding', owner)?.agentId).toBe(condition === 'missing' ? undefined : original.agentId)
    expect(f.daemon.creates.filter(input => input.model === investigationProfile.model)).toHaveLength(1)
  } else {
    await vi.waitFor(() => expect(f.daemon.sent.some(row => row.agentId !== original.agentId && row.text.includes('Your last turn failed for a passing reason'))).toBe(true))
    const rebuilt = expectWorker(f, current(), investigationProfile)
    expect(rebuilt.agentId).not.toBe(original.agentId)
    expect(f.daemon.sent.filter(row => row.agentId === rebuilt.agentId && row.text.includes(ticket.origin.triggerId))).toHaveLength(1)
    expect(latestAssignment(current())?.report).toBeUndefined()
  }
  expect(latestAssignment(current())?.id).toBe(latestAssignment(ticket)?.id)
  expect(current().execution?.profile).toEqual(investigationRef)
  const other = await f.acceptedTicket()
  expectWorker(f, other.ticket, executorProfile)
  expect(f.runtime.health.runtime?.state).toBe('ready')
})

it('restores a running investigation with its original Profile and inherits it and the workspace for managed children', async () => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, owner } = await acceptInvestigation(f), original = expectWorker(f, ticket, investigationProfile)
  await saveExecutor(f, { investigationModel: assessorProfile })
  const restored = await restart(f)
  await restored.runtime.idle()
  expect(restored.runtime.store.tickets.get(ticket.id)?.execution?.profile).toEqual(investigationRef)
  const parent = expectWorker(restored, ticket, investigationProfile)
  expect(parent.agentId).toBe(original.agentId)
  const before = restored.daemon.workspaceCreates.length
  await restored.adapter.createChild(parent, { prompt: 'Review the fixture evidence' })
  const child = restored.adapter.children(owner)[0]!
  expect(child).toMatchObject({ profile: investigationProfile, projectId, workspaceId: parent.workspaceId })
  expect(restored.daemon.creates.find(input => input.agentId === child.agentId))
    .toMatchObject({ provider: investigationProfile.provider, model: investigationProfile.model, callerAgentId: parent.agentId,
      cwd: parent.cwd, workspaceId: parent.workspaceId })
  await restored.adapter.createChild(parent, { prompt: 'Check the evidence with a different Profile', profileId: executorProfile.profileId })
  const explicit = restored.adapter.children(owner).find(item => item.id !== child.id)!
  expect(explicit).toMatchObject({ profile: executorProfile, projectId, workspaceId: parent.workspaceId })
  expect(restored.daemon.workspaceCreates).toHaveLength(before)
})

it.each([false, true])('resumes an ended investigation after clearing its setting and restarting (remote worker lost: %s)', async lost => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, trigger, owner } = await acceptInvestigation(f), original = expectWorker(f, ticket, investigationProfile)
  await tool(f, owner, 'orchestrator_report', { state: 'ready', summary: 'Evidence found' })
  await f.runtime.idle()
  expect(f.runtime.store.tickets.get(ticket.id)?.ended).toBeTruthy()
  await saveExecutor(f, { investigationModel: null })
  await f.close()
  fixture = undefined
  if (lost) {
    f.daemon.snapshots.delete(original.agentId)
    f.daemon.workspaces.delete(original.workspaceId!)
  }
  const restored = fixture = await managedFixture({ projectId }, f.root, f.daemon)
  restored.runtime.sources.register(paseoKind)
  expect(restored.runtime.store.settings().executor.investigationModel).toBeNull()
  expect(restored.runtime.store.tickets.get(ticket.id)?.execution?.profile).toEqual(investigationRef)
  const followup = { ...paseoTrigger(receiver, { id: 'follow-up', from: 'operator', at: new Date().toISOString(),
    text: 'Which job produced the error?' }, []), threads: trigger.threads }
  expect(restored.runtime.receive(followup)).toBe('stored')
  expect(restored.runtime.store.triggers.disposition(followup.id)?.fanout).toContain(ticket.id)
  await restored.runtime.idle()
  const resumed = restored.runtime.store.tickets.get(ticket.id)!
  expect(resumed.ended).toBeUndefined()
  expect(latestAssignment(resumed)?.state).toBe('running')
  expect(resumed.execution?.profile).toEqual(investigationRef)
  const binding = expectWorker(restored, resumed, investigationProfile)
  if (lost) {
    expect(binding.agentId).not.toBe(original.agentId)
    expect(binding.workspaceId).not.toBe(original.workspaceId)
  } else expect(binding.agentId).toBe(original.agentId)
  expect(restored.daemon.sent.some(row => row.agentId === binding.agentId && row.text.includes(followup.id))).toBe(true)
})

it.each([true, false])('restores the original assignment once before follow-ups (local binding lost: %s)', async lost => {
  const f = await open()
  await saveExecutor(f, { investigationModel: investigationProfile })
  const { ticket, trigger, owner } = await acceptInvestigation(f), original = expectWorker(f, ticket, investigationProfile)
  await saveExecutor(f, { investigationModel: null })
  if (lost) {
    f.adapter.context.agents.delete(owner)
    f.adapter.state.delete('binding', owner)
  }
  f.daemon.snapshots.delete(original.agentId)
  f.daemon.workspaces.delete(original.workspaceId!)
  const create = vi.spyOn(f.adapter.context.sessionController, 'create')
  const followup = { ...paseoTrigger(receiver, { id: 'queued-question', from: 'operator', at: new Date().toISOString(),
    text: 'Please also check the relevant job.' }, []), threads: trigger.threads }
  expect(f.runtime.receive(followup)).toBe('stored')
  await f.runtime.idle()
  const current = f.runtime.store.tickets.get(ticket.id)!
  expect(current.undelivered).toEqual([])
  expect(current.execution?.profile).toEqual(investigationRef)
  if (lost) expect(create).toHaveBeenCalledWith({ sessionId: owner, workspaceId: ticket.execution!.directory,
    agentPreset: 'dsh-superagent-worker', profileId: investigationProfile.profileId })
  const binding = expectWorker(f, current, investigationProfile)
  expect(binding.agentId).not.toBe(original.agentId)
  const next = { ...paseoTrigger(receiver, { id: 'next-question', from: 'operator', at: new Date().toISOString(),
    text: 'Which stage?' }, []), threads: trigger.threads }
  expect(f.runtime.receive(next)).toBe('stored')
  await f.runtime.idle()
  const sent = f.daemon.sent.filter(row => row.agentId === binding.agentId)
  expect(sent[0]?.text).toContain(trigger.id)
  expect(sent[0]?.text).toContain(trigger.text)
  for (const id of [trigger.id, followup.id, next.id]) expect(sent.filter(row => row.text.includes(id))).toHaveLength(1)
})
