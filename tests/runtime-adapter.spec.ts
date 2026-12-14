/** Production adapter contracts through its real SQLite and HTTP boundaries; the daemon is injected, models are not invoked. */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { assessorProfile, executorProfile, managedFixture, TestDaemon, type ManagedFixture } from './fixtures/paseo-runtime.ts'
import { trashSync } from './fixtures/trash.ts'
import { latestAssignment, threadKey } from '../src/core/index.ts'
import { READ_ONLY_INVESTIGATION_RULE, isReadOnlyInvestigation, settingsPolicy, SettingsSchema } from '../src/policy.ts'
import { paseoKind, paseoTrigger } from '../src/sources/paseo.ts'
import { RuntimeState, type Binding, type OwnedExecution } from '../src/runtime/state.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { deferred, track } from './fixtures/async.ts'
import { CHAT, feishu, MEMBER } from './fixtures/host.ts'

let fixture: ManagedFixture | undefined
const open = async (options: Parameters<typeof managedFixture>[0] = {}, daemon?: TestDaemon) => fixture = await managedFixture(options, undefined, daemon)
afterEach(async () => { if (fixture) { await fixture.close(); trashSync(fixture.root, { recursive: true, force: true }); fixture = undefined }; vi.restoreAllMocks(); vi.unstubAllEnvs() })

const projectId = 'prj_superagent_shared'
function sharedDaemon() {
  const daemon = new TestDaemon()
  daemon.addProject(projectId)
  return daemon
}

it('binds the orchestrator, implementation worker and read-only investigation to one explicitly selected Project', async () => {
  const daemon = sharedDaemon(), list = vi.spyOn(daemon.client, 'listProjects'), provision = vi.spyOn(daemon.client, 'createWorkspace'), create = vi.spyOn(daemon.client, 'createAgent')
  const f = await open({ projectId, roleTitles: { orchestrator: 'Dispatcher', worker: 'Worker' } }, daemon)
  const worker = await f.acceptedTicket()
  f.runtime.sources.register(paseoKind)
  const receiver = 'd070f3ad-19fa-4af3-a3f0-479ef668bc66', settings = f.runtime.store.settings()
  f.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...settings.sources, paseo: { enabled: true, config: { sessions: [{ id: receiver }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, paseo: { allowed: [{ id: 'operator' }] } },
      rules: [{ id: READ_ONLY_INVESTIGATION_RULE, name: 'Read-only investigation', enabled: true, instruction: 'Investigate only.' }] } }))
  const trigger = paseoTrigger(receiver, { id: 'investigation', from: 'operator', at: new Date().toISOString(), text: 'Why did CI fail? Investigate only.' }, [])
  f.runtime.receive(trigger); await f.runtime.idle()
  const evalContext = await f.rpc(f.runtime.masterId, 'tool', { name: 'orchestrator_eval', args: { trigger_id: trigger.id } })
  expect(await evalContext.json()).not.toHaveProperty('isError')
  const decision = await f.rpc(f.runtime.masterId, 'tool', { name: 'orchestrator_eval_decide', args: { trigger_id: trigger.id, decision: 'accept',
    title: 'Investigate CI failure', scope: 'Read-only evidence', reason: 'Investigate only', worktree_name: 'investigate-ci', intent_evidence: trigger.text,
    direction: { implementation_requested: false, investigation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: trigger.text },
    rule_assessments: [{ rule_id: READ_ONLY_INVESTIGATION_RULE, matched: true, reason: 'Specific investigation request' }] } })
  expect(await decision.json()).not.toHaveProperty('isError')
  await f.runtime.idle()
  const investigation = f.runtime.store.tickets.list().find(ticket => ticket.origin.triggerId === trigger.id)!
  expect(investigation).toBeDefined()
  expect(isReadOnlyInvestigation(investigation.mandate)).toBe(true)
  const bindings = [f.adapter.binding(f.runtime.masterId), f.adapter.binding(worker.owner), f.adapter.binding(`worker-${investigation.id}`)]
  expect(bindings[2]!.cwd).toBe(join(f.root, 'investigations', investigation.execution!.name))
  expect(new Set(bindings.map(binding => binding.workspaceId)).size).toBe(3)
  for (const [index, binding] of bindings.entries()) {
    expect(binding).toMatchObject({ projectId, workspaceId: expect.any(String), createdRemote: true })
    expect(daemon.workspaceCreates[index]).toEqual({ source: { kind: 'directory', path: binding.cwd, projectId }, idempotencyKey: `superagent:workspace:${binding.agentId}:${projectId}` })
    expect(daemon.creates[index]).toMatchObject({ agentId: binding.agentId, workspaceId: binding.workspaceId, cwd: binding.cwd })
    expect(list.mock.invocationCallOrder[index]).toBeLessThan(provision.mock.invocationCallOrder[index]!)
    expect(provision.mock.invocationCallOrder[index]).toBeLessThan(create.mock.invocationCallOrder[index]!)
    expect(daemon.workspaces.get(binding.workspaceId!)?.projectId).toBe(projectId)
    expect(daemon.workspaceTitles.get(binding.workspaceId!)).toBeTruthy()
  }
  expect(daemon.creates[2]?.systemPrompt).toContain('grants read-only investigation only')
  expect(daemon.workspaceCreates).toHaveLength(3)
  expect(daemon.workspaces.size).toBe(3)
  expect([...daemon.projects.keys()]).toEqual([projectId])
})

it.each([false, true])('reuses the persisted workspace and agent ID after an agent creation failure and restart (remote committed: %s)', async committed => {
  const daemon = sharedDaemon(), createRemote = daemon.client.createAgent
  const provision = vi.spyOn(daemon.client, 'createWorkspace'), create = vi.spyOn(daemon.client, 'createAgent')
  let savedBeforeCreate: unknown
  create.mockImplementationOnce(async input => {
    const root = dirname(dirname(dirname(input.env!.SUPERAGENT_CONTROL_FILE!)))
    const state = new RuntimeState(join(root, 'paseo.sqlite'))
    try { savedBeforeCreate = state.list('binding').find(binding => binding.agentId === input.agentId) }
    finally { state.close() }
    if (committed) await createRemote(input)
    throw new Error('Injected agent creation failure')
  })
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId, reserved = f.adapter.binding(owner)
  expect(f.runtime.health.runtime?.state).toBe('error')
  expect(reserved).toMatchObject({ projectId, workspaceId: expect.any(String), createdRemote: false })
  expect(savedBeforeCreate).toMatchObject({ agentId: reserved.agentId, projectId, workspaceId: reserved.workspaceId, createdRemote: false })
  expect(create).toHaveBeenCalledOnce(); expect(provision).toHaveBeenCalledOnce()
  await f.close(); fixture = undefined
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: reserved.agentId, projectId, workspaceId: reserved.workspaceId, createdRemote: true })
  expect(create).toHaveBeenCalledTimes(2)
  expect(create.mock.calls[1]![0]).toMatchObject({ agentId: reserved.agentId, workspaceId: reserved.workspaceId })
  expect(provision).toHaveBeenCalledOnce()
  expect(daemon.workspaces.size).toBe(1)
  expect(daemon.snapshots.size).toBe(1)
  expect(daemon.projects.size).toBe(1)
})

it('replays the original creation prompt after a lost response, then sends the current revision with the next input', async () => {
  const daemon = sharedDaemon(), create = daemon.client.createAgent
  vi.spyOn(daemon.client, 'createAgent').mockImplementationOnce(async input => {
    await create(input)
    throw new Error('Lost agent creation response')
  })
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId
  const before = f.runtime.prompts.current(), updated = 'Review the current application instructions.'
  f.runtime.prompts.save({ ...before.config, communication: updated }, before.revision, 'panel')
  await f.close(); fixture = undefined
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(daemon.creates).toHaveLength(2)
  expect(daemon.creates[1]!.idempotencyKey).toBe(daemon.creates[0]!.idempotencyKey)
  expect(daemon.creates[1]!.systemPrompt === daemon.creates[0]!.systemPrompt).toBe(true)
  expect(fixture.adapter.binding(owner).creationPrompt).toBeUndefined()
  expect(daemon.snapshots.size).toBe(1)
  await fixture.runtime.sessions.prompt(owner, 'after-recovery', 'Continue', 'steer')
  expect(daemon.sent.at(-1)?.text).toContain(updated)
})

it('replays the identical workspace request after its successful response is lost before the SQLite commit', async () => {
  const daemon = sharedDaemon(), provision = daemon.client.createWorkspace
  vi.spyOn(daemon.client, 'createWorkspace').mockImplementationOnce(async input => { await provision(input); throw new Error('Lost workspace response') })
  const f = await open({ projectId, roleTitles: { orchestrator: 'Old title', worker: 'Worker' } }, daemon), owner = f.runtime.masterId
  const reserved = f.adapter.binding(owner)
  expect(reserved).toMatchObject({ createdRemote: false })
  expect(reserved.workspaceId).toBeUndefined()
  expect(daemon.creates).toHaveLength(0)
  expect(daemon.workspaces.size).toBe(1)
  const workspaceId = [...daemon.workspaces.keys()][0]
  await f.close(); fixture = undefined
  fixture = await managedFixture({ projectId, roleTitles: { orchestrator: 'New title', worker: 'Worker' } }, f.root, daemon)
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: reserved.agentId, workspaceId, projectId, createdRemote: true })
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.workspaceCreates[0]).toEqual(daemon.workspaceCreates[1])
  expect(daemon.workspaceCreates[0]).not.toHaveProperty('title')
  expect(daemon.workspaces.size).toBe(1)
  expect(daemon.workspaceTitles.get(workspaceId!)).toBe('New title')
})

it.each(['response', 'reconnect rejection'] as const)('rotates a deleted workspace receipt durably after a lost response (%s)', async failure => {
  const daemon = sharedDaemon(), provision = daemon.client.createWorkspace
  const create = vi.spyOn(daemon.client, 'createWorkspace').mockImplementationOnce(async input => {
    await provision(input); throw new Error('Lost original workspace response')
  })
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId, reserved = f.adapter.binding(owner)
  const originalKey = daemon.workspaceCreates[0]!.idempotencyKey, expired = [...daemon.workspaces.keys()][0]!
  expect(reserved.workspaceId).toBeUndefined()
  expect(reserved.createdRemote).toBe(false)
  await f.close(); fixture = undefined
  daemon.workspaces.delete(expired)
  let rotatedKey: string | undefined
  create.mockImplementation(async input => {
    if (input.idempotencyKey !== originalKey && !rotatedKey) {
      rotatedKey = input.idempotencyKey
      const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
      try { expect(state.get('binding', owner)).toMatchObject({ agentId: reserved.agentId, workspaceCreationAttempt: 1, createdRemote: false }) }
      finally { state.close() }
      await provision(input)
      throw new Error('Lost rotated workspace response')
    }
    const result = await provision(input)
    if (input.idempotencyKey === originalKey) {
      expect(result).toMatchObject({ workspace: null, error: 'Previously created workspace no longer exists' })
      if (failure === 'reconnect rejection') throw new Error(result.error!)
    }
    return result
  })
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('error')
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: reserved.agentId, workspaceCreationAttempt: 1, createdRemote: false })
  expect(fixture.adapter.binding(owner).workspaceId).toBeUndefined()
  expect(rotatedKey).toBeTruthy(); expect(rotatedKey).not.toBe(originalKey)
  expect(daemon.workspaces.size).toBe(1)
  const recreated = [...daemon.workspaces.keys()][0]!
  await fixture.close(); fixture = undefined
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: reserved.agentId, workspaceId: recreated, projectId, createdRemote: true })
  expect(daemon.workspaceCreates.map(input => input.idempotencyKey)).toEqual([originalKey, originalKey, rotatedKey, rotatedKey])
  expect(daemon.creates).toHaveLength(1)
  expect(daemon.workspaces.size).toBe(1)
})

it('reprovisions an unconfirmed workspace when an archived resource still has a successful creation receipt', async () => {
  const daemon = sharedDaemon(), provision = daemon.client.createWorkspace
  vi.spyOn(daemon.client, 'createWorkspace').mockImplementationOnce(async input => {
    await provision(input); throw new Error('Lost workspace response before archive')
  })
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId, reserved = f.adapter.binding(owner)
  const expired = [...daemon.workspaces.values()][0]!
  expect(reserved.workspaceId).toBeUndefined()
  await f.close(); fixture = undefined
  expired.archivedAt = new Date().toISOString()
  fixture = await managedFixture({ projectId }, f.root, daemon)
  const current = fixture.adapter.binding(owner)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(current).toMatchObject({ agentId: reserved.agentId, projectId, workspaceCreationAttempt: 1, createdRemote: true })
  expect(current.workspaceId).not.toBe(expired.id)
  expect(daemon.workspaceCreates[0]).toEqual(daemon.workspaceCreates[1])
  expect(daemon.workspaceCreates[2]!.idempotencyKey).not.toBe(daemon.workspaceCreates[0]!.idempotencyKey)
  expect(daemon.creates).toHaveLength(1)
  expect(daemon.creates[0]?.workspaceId).toBe(current.workspaceId)
})

it('keeps the original workspace receipt key when directory verification fails transiently', async () => {
  const daemon = sharedDaemon()
  vi.spyOn(daemon.client, 'fetchWorkspaces').mockRejectedValueOnce(new Error('Temporary workspace directory failure'))
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId, reserved = f.adapter.binding(owner)
  expect(reserved.workspaceCreationAttempt).toBeUndefined()
  expect(reserved.createdRemote).toBe(false)
  expect(daemon.workspaces.size).toBe(1)
  await f.adapter.context.sessionController.resolveAgent(owner)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.workspaceCreates[0]).toEqual(daemon.workspaceCreates[1])
  expect(daemon.workspaces.size).toBe(1)
  expect(f.adapter.binding(owner)).toMatchObject({ agentId: reserved.agentId, projectId, createdRemote: true })
})

it('rotates a lost and deleted replacement workspace receipt while retaining the original main until confirmation', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner), daemon = f.daemon
  await f.close(); fixture = undefined
  daemon.addProject(projectId)
  const provision = daemon.client.createWorkspace
  vi.spyOn(daemon.client, 'createWorkspace').mockImplementationOnce(async input => {
    await provision(input); throw new Error('Lost replacement workspace response')
  })
  fixture = await managedFixture({ projectId }, f.root, daemon)
  const pending = fixture.adapter.state.get('replacement', owner)!
  expect(pending.workspaceId).toBeUndefined()
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(daemon.archived).toEqual([])
  const expired = [...daemon.workspaces.values()].find(workspace => workspace.projectId === projectId)!
  daemon.workspaces.delete(expired.id)
  await fixture.adapter.refreshMainSession()
  const migrated = fixture.adapter.binding(owner)
  expect(migrated).toMatchObject({ agentId: pending.agentId, workspaceCreationAttempt: 1, projectId, createdRemote: true })
  expect(migrated.workspaceId).not.toBe(expired.id)
  expect(daemon.workspaceCreates[1]!.idempotencyKey).toBe(daemon.workspaceCreates[0]!.idempotencyKey)
  expect(daemon.workspaceCreates[2]!.idempotencyKey).not.toBe(daemon.workspaceCreates[1]!.idempotencyKey)
  expect(daemon.archived).toEqual([original.agentId])
  expect(fixture.adapter.state.get('replacement', owner)).toBeUndefined()
})

it.each(['archived', 'deleted'] as const)('reprovisions a %s workspace without replaying its completed creation receipt', async state => {
  const daemon = sharedDaemon()
  vi.spyOn(daemon.client, 'createAgent').mockRejectedValueOnce(new Error('Injected agent creation failure'))
  const f = await open({ projectId }, daemon), owner = f.runtime.masterId, expired = f.adapter.binding(owner)
  expect(expired.workspaceId).toBeTruthy()
  if (state === 'archived') daemon.workspaces.get(expired.workspaceId!)!.archivedAt = new Date().toISOString()
  else daemon.workspaces.delete(expired.workspaceId!)
  await f.adapter.context.sessionController.resolveAgent(owner)
  const current = f.adapter.binding(owner)
  expect(current).toMatchObject({ projectId, createdRemote: true })
  expect(current.agentId).not.toBe(expired.agentId)
  expect(current.workspaceId).not.toBe(expired.workspaceId)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.workspaceCreates[1]!.idempotencyKey).toBe(`superagent:workspace:${current.agentId}:${projectId}`)
  expect(daemon.creates[0]).toMatchObject({ agentId: current.agentId, workspaceId: current.workspaceId })
  expect(daemon.projects.size).toBe(1)
})

it('reuses a valid workspace for an idle orchestrator Profile rotation within the selected Project', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  await f.runtime.settings.save('eval', { ...f.runtime.store.settings().eval, model: executorProfile }, f.runtime.store.blockRevision('eval'), 'panel')
  await vi.waitFor(() => expect(f.adapter.binding(owner).profile).toEqual(executorProfile))
  await vi.waitFor(() => expect(daemon.archived).toEqual([original.agentId]))
  const current = f.adapter.binding(owner)
  expect(current.agentId).not.toBe(original.agentId)
  expect(current).toMatchObject({ projectId, workspaceId: original.workspaceId, createdRemote: true })
  expect(daemon.creates[1]).toMatchObject({ agentId: current.agentId, workspaceId: original.workspaceId })
  expect(daemon.workspaceCreates).toHaveLength(1)
  expect(daemon.workspaces.size).toBe(1)
  expect(daemon.projects.size).toBe(1)
  await f.adapter.reconcile()
  expect(daemon.creates).toHaveLength(2)
})

it('creates a new workspace when a Profile rotation finds the existing workspace archived', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const archivedAt = new Date().toISOString()
  daemon.workspaces.get(original.workspaceId!)!.archivedAt = archivedAt
  daemon.snapshots.set(original.agentId, { ...daemon.snapshots.get(original.agentId)!, status: 'closed', archivedAt })
  await f.runtime.settings.save('eval', { ...f.runtime.store.settings().eval, model: executorProfile }, f.runtime.store.blockRevision('eval'), 'panel')
  await vi.waitFor(() => expect(f.adapter.binding(owner).profile).toEqual(executorProfile))
  const current = f.adapter.binding(owner)
  expect(current).toMatchObject({ projectId, createdRemote: true })
  expect(current.workspaceId).not.toBe(original.workspaceId)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.creates[1]!.workspaceId).toBe(current.workspaceId)
  expect(daemon.projects.size).toBe(1)
})

it('automatically migrates a legacy orchestrator with an unchanged Profile and persists the new Project across restarts', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner), daemon = f.daemon
  expect(original.projectId).toBeUndefined()
  await f.close(); fixture = undefined
  daemon.addProject(projectId)
  const archive = daemon.client.archiveAgent
  vi.spyOn(daemon.client, 'archiveAgent').mockImplementation(async id => {
    expect(daemon.creates.at(-1)?.agentId).not.toBe(id)
    expect(daemon.snapshots.get(daemon.creates.at(-1)!.agentId!)?.workspaceId).toBe(daemon.creates.at(-1)?.workspaceId)
    return archive(id)
  })
  fixture = await managedFixture({ projectId }, f.root, daemon)
  const migrated = fixture.adapter.binding(owner)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(migrated).toMatchObject({ projectId, profile: original.profile, cwd: original.cwd, createdRemote: true })
  expect(migrated.agentId).not.toBe(original.agentId)
  expect(migrated.workspaceId).not.toBe(original.workspaceId)
  expect(daemon.archived).toEqual([original.agentId])
  expect(daemon.workspaceCreates).toHaveLength(1)
  expect(daemon.workspaces.get(migrated.workspaceId!)?.projectId).toBe(projectId)
  expect(daemon.projects.size).toBe(2)
  await fixture.adapter.reconcile()
  await fixture.close(); fixture = undefined
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: migrated.agentId, workspaceId: migrated.workspaceId, projectId })
  expect(daemon.creates).toHaveLength(2)
  expect(daemon.workspaceCreates).toHaveLength(1)
})

it('keeps a working orchestrator bound until a failed Project migration succeeds using the persisted replacement workspace', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner), daemon = f.daemon
  await f.close(); fixture = undefined
  daemon.addProject(projectId)
  vi.spyOn(daemon.client, 'createAgent').mockRejectedValueOnce(new Error('Injected replacement creation failure'))
  fixture = await managedFixture({ projectId }, f.root, daemon)
  const replacement = fixture.adapter.state.get('replacement', owner)!
  expect(replacement).toMatchObject({ projectId, workspaceId: expect.any(String), createdRemote: false })
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(fixture.runtime.health.runtime?.state).toBe('error')
  expect(daemon.archived).toEqual([])
  expect(daemon.workspaceCreates).toHaveLength(1)
  await fixture.adapter.refreshMainSession()
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: replacement.agentId, workspaceId: replacement.workspaceId, projectId, createdRemote: true })
  expect(fixture.adapter.state.get('replacement', owner)).toBeUndefined()
  expect(daemon.archived).toEqual([original.agentId])
  expect(daemon.workspaceCreates).toHaveLength(1)
})

it('migrates an already configured orchestrator when the selected Project changes', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const target = 'prj_new_target'
  daemon.addProject(target)
  await f.close(); fixture = undefined
  fixture = await managedFixture({ projectId: target }, f.root, daemon)
  const migrated = fixture.adapter.binding(owner)
  expect(migrated).toMatchObject({ projectId: target, createdRemote: true, cwd: original.cwd })
  expect(migrated.workspaceId).not.toBe(original.workspaceId)
  expect(daemon.archived).toEqual([original.agentId])
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.workspaceCreates[1]!.source).toEqual({ kind: 'directory', path: original.cwd, projectId: target })
  expect(daemon.projects.size).toBe(2)
})

it('preserves a remotely running main when its first Project migration fetch throws despite a saved idle status', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner), daemon = f.daemon
  await f.close(); fixture = undefined
  daemon.addProject(projectId)
  daemon.status(original.agentId, 'running', false)
  const fetch = vi.spyOn(daemon.client, 'fetchAgent').mockRejectedValueOnce(new Error('Temporary main fetch failure'))
  const cancel = vi.spyOn(daemon.client, 'cancelAgent'), archive = vi.spyOn(daemon.client, 'archiveAgent')
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('error')
  expect(fetch).toHaveBeenCalledWith(original.agentId)
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(fixture.adapter.state.get('replacement', owner)).toBeUndefined()
  expect(daemon.workspaceCreates).toHaveLength(0)
  expect(daemon.creates).toHaveLength(1)
  expect(cancel).not.toHaveBeenCalledWith(original.agentId)
  expect(archive).not.toHaveBeenCalledWith(original.agentId)
  expect(daemon.snapshots.get(original.agentId)?.status).toBe('running')
  await fixture.adapter.refreshMainSession()
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(cancel).not.toHaveBeenCalledWith(original.agentId)
  daemon.status(original.agentId, 'idle', false)
  await fixture.adapter.refreshMainSession()
  expect(fixture.adapter.binding(owner)).toMatchObject({ projectId, createdRemote: true })
  expect(fixture.adapter.binding(owner).agentId).not.toBe(original.agentId)
  expect(daemon.archived).toEqual([original.agentId])
})

it('propagates a main fetch error during Profile rotation and retries only after the old turn is idle', async () => {
  const f = await open({ projectId }, sharedDaemon()), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  f.daemon.status(original.agentId, 'running', false)
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, model: executorProfile } })
  const cancel = vi.spyOn(f.daemon.client, 'cancelAgent'), archive = vi.spyOn(f.daemon.client, 'archiveAgent')
  vi.spyOn(f.daemon.client, 'fetchAgent').mockRejectedValueOnce(new Error('Main RPC interrupted'))
  await expect(f.adapter.refreshMainSession()).rejects.toThrow('Main RPC interrupted')
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(f.adapter.state.get('replacement', owner)).toBeUndefined()
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  await f.adapter.refreshMainSession()
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(f.daemon.snapshots.get(original.agentId)?.status).toBe('running')
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  f.daemon.status(original.agentId, 'idle', false)
  await f.adapter.refreshMainSession()
  expect(f.adapter.binding(owner)).toMatchObject({ profile: executorProfile, workspaceId: original.workspaceId })
  expect(f.daemon.archived).toEqual([original.agentId])
})

it.each([false, true])('keeps the old main bound when a prepared replacement cannot recheck its availability (first fetch missing: %s)', async missing => {
  const f = await open({ projectId }, sharedDaemon()), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, model: executorProfile } })
  const fetchAgent = f.daemon.client.fetchAgent, cancel = vi.spyOn(f.daemon.client, 'cancelAgent'), archive = vi.spyOn(f.daemon.client, 'archiveAgent')
  if (missing) f.daemon.status(original.agentId, 'running', false)
  let queried = 0
  const fetch = vi.spyOn(f.daemon.client, 'fetchAgent').mockImplementation(async id => {
    if (id === original.agentId) {
      if (++queried === 1 && missing) return null
      if (queried === 2) {
        f.daemon.status(original.agentId, 'running', false)
        throw new Error('Lost availability recheck')
      }
    }
    return fetchAgent(id)
  })
  await expect(f.adapter.refreshMainSession()).rejects.toThrow('Lost availability recheck')
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  const pending = f.adapter.state.get('replacement', owner)!
  expect(pending).toMatchObject({ workspaceId: original.workspaceId, createdRemote: false })
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  fetch.mockRestore()
  await f.adapter.refreshMainSession()
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(f.daemon.snapshots.get(original.agentId)?.status).toBe('running')
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  f.daemon.status(original.agentId, 'idle', false)
  await f.adapter.refreshMainSession()
  expect(f.adapter.binding(owner)).toMatchObject({ agentId: pending.agentId, createdRemote: true, profile: executorProfile })
  const attempts = f.daemon.creates.filter(input => input.agentId === pending.agentId)
  expect(attempts).toEqual([attempts[0], attempts[0]])
  expect(f.daemon.archived).toEqual([original.agentId])
})

it('defers retirement when an archival fetch fails and the superseded main starts another turn', async () => {
  const f = await open({ projectId }, sharedDaemon()), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, model: executorProfile } })
  const fetchAgent = f.daemon.client.fetchAgent, cancel = vi.spyOn(f.daemon.client, 'cancelAgent'), archive = vi.spyOn(f.daemon.client, 'archiveAgent')
  let queried = 0
  vi.spyOn(f.daemon.client, 'fetchAgent').mockImplementation(async id => {
    if (id === original.agentId && ++queried === 3) throw new Error('Temporary archival fetch failure')
    return fetchAgent(id)
  })
  await f.adapter.refreshMainSession()
  expect(f.adapter.binding(owner).agentId).not.toBe(original.agentId)
  expect(f.adapter.state.get('retirement', original.agentId)).toBeTruthy()
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  f.daemon.status(original.agentId, 'running', false)
  await f.adapter.reconcile()
  expect(f.adapter.state.get('retirement', original.agentId)).toBeTruthy()
  expect(cancel).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled()
  expect(f.daemon.snapshots.get(original.agentId)?.status).toBe('running')
  f.daemon.status(original.agentId, 'idle', false)
  await f.adapter.reconcile()
  expect(f.daemon.archived).toEqual([original.agentId])
  expect(f.adapter.state.get('retirement', original.agentId)).toBeUndefined()
})

it('coalesces concurrent creation of the same top-level session', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon)
  const input = { sessionId: 'concurrent-session', workspaceId: join(f.root, 'concurrent-session'), agentPreset: 'dsh-superagent-worker' }
  await Promise.all([f.adapter.context.sessionController.create(input), f.adapter.context.sessionController.create(input)])
  const binding = f.adapter.binding(input.sessionId)
  expect(daemon.creates).toHaveLength(2)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.creates[1]!.workspaceId).toBe(binding.workspaceId)
  expect(daemon.projects.size).toBe(1)
})

it('inherits the parent workspace and caller identity for children and grandchildren without new workspaces', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  const before = daemon.workspaceCreates.length
  await f.adapter.createChild(parent, { prompt: 'Inspect the fixture evidence' })
  const child = f.adapter.children(owner)[0]!
  await f.adapter.createChild(child, { prompt: 'Check the same evidence' })
  const grandchild = f.adapter.children(child.id)[0]!
  for (const [binding, caller] of [[child, parent], [grandchild, child]] as const) {
    expect(binding).toMatchObject({ projectId, workspaceId: parent.workspaceId })
    expect(daemon.creates.find(input => input.agentId === binding.agentId)).toMatchObject({ callerAgentId: caller.agentId, workspaceId: parent.workspaceId, cwd: parent.cwd })
  }
  expect(daemon.workspaceCreates).toHaveLength(before)
  expect(daemon.workspaces.size).toBe(2)
  expect(daemon.projects.size).toBe(1)
})

it.each([false, true])('replays an unconfirmed legacy child with its original caller-only creation fingerprint (configured Project: %s)', async configured => {
  const daemon = configured ? sharedDaemon() : new TestDaemon(), options = configured ? { projectId } : {}
  const f = await open(options, daemon), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  const create = daemon.client.createAgent
  let reservation: Binding | undefined, execution: OwnedExecution | undefined
  let remote: Awaited<ReturnType<typeof create>> | undefined
  vi.spyOn(daemon.client, 'createAgent').mockImplementationOnce(async input => {
    const child = f.adapter.children(owner)[0]!
    reservation = { ...child, workspaceId: undefined, projectId: undefined, creationTitle: undefined }
    execution = f.adapter.state.list('execution').find(row => row.childAlias === child.id)
    const { workspaceId: _workspaceId, ...legacyIntent } = input
    remote = await create(legacyIntent)
    return remote
  })
  await f.adapter.createChild(parent, { prompt: 'Create a legacy caller-only receipt' })
  const child = f.adapter.children(owner)[0]!
  expect(reservation).toMatchObject({ agentId: child.agentId, createdRemote: false, contextRevision: expect.any(String) })
  expect(reservation?.workspaceId).toBeUndefined()
  expect(execution?.state).toBe('reserved')
  expect(remote?.workspaceId).toBe(parent.workspaceId)
  const first = daemon.creates.find(input => input.agentId === child.agentId)!
  expect(first).not.toHaveProperty('workspaceId')
  expect(first.callerAgentId).toBe(parent.agentId)
  await f.close(); fixture = undefined
  // Restore the exact pre-confirmation boundary of an older binary after the daemon committed its receipt.
  const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
  try {
    state.put('binding', child.id, reservation!)
    state.put('execution', execution!.id, execution!)
    for (const row of state.list('delivery', child.id)) state.delete('delivery', row.id)
    for (const event of state.list('event', child.id)) state.delete('event', `${child.id}:${event.seq}`)
  } finally { state.close() }
  daemon.snapshots.set(child.agentId, remote!)
  daemon.history.set(child.agentId, [])
  fixture = await managedFixture(options, f.root, daemon)
  await fixture.runtime.idle()
  const attempts = daemon.creates.filter(input => input.agentId === child.agentId)
  expect(attempts).toEqual([first, first])
  expect(attempts[1]).not.toHaveProperty('workspaceId')
  expect(fixture.adapter.binding(child.id)).toMatchObject({ agentId: child.agentId, createdRemote: true, workspaceId: parent.workspaceId, ...configured ? { projectId } : {} })
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
})

type ChildReservation = { child: Binding; execution: OwnedExecution }

async function captureUnconfirmedChild(f: ManagedFixture, parent: Binding, committed: boolean): Promise<ChildReservation> {
  const create = f.daemon.client.createAgent
  let reservation!: ChildReservation
  const lost = vi.spyOn(f.daemon.client, 'createAgent').mockImplementationOnce(async input => {
    const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
    try {
      const child = state.list('binding').find(binding => binding.agentId === input.agentId)!
      const execution = state.list('execution').find(row => row.childAlias === child.id)!
      reservation = { child, execution }
      expect(child).toMatchObject({ parent: parent.id, createdRemote: false, contextRevision: expect.any(String) })
      expect(execution.state).toBe('reserved')
    } finally { state.close() }
    if (committed) await create(input)
    throw new Error('Injected child creation response loss')
  })
  try {
    await expect(f.adapter.createChild(parent, { prompt: 'Child interrupted before local confirmation' })).rejects.toThrow('Injected child creation response loss')
  } finally { lost.mockRestore() }
  return reservation
}

function restoreChildReservation(state: RuntimeState, { child, execution }: ChildReservation): void {
  // Restore the committed pre-confirmation ledger of a process that stopped before its error cleanup ran.
  state.atomic(() => {
    state.put('binding', child.id, child)
    state.put('execution', execution.id, execution)
  })
}

async function shutDownWithUnconfirmedChild(f: ManagedFixture, reservation: ChildReservation): Promise<void> {
  await f.close(); fixture = undefined
  const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
  try { restoreChildReservation(state, reservation) } finally { state.close() }
}

async function childParent(f: ManagedFixture): Promise<Binding> {
  // No ticket reassignment or shutdown drain can mask the adapter's recovery of this worker's child.
  const id = 'child-parent'
  await f.adapter.context.sessionController.create({ sessionId: id, workspaceId: join(f.root, id), agentPreset: 'dsh-superagent-worker' })
  return f.adapter.binding(id)
}

function waitForOwnedChildren(f: ManagedFixture, parent: Binding): Promise<boolean> {
  const agent = f.adapter.agent(parent.id)
  const subagents = f.adapter.context.get('subagents') as { waitForChildren(parent: typeof agent): Promise<boolean> }
  return subagents.waitForChildren(agent)
}

function expectClosedReservation(f: ManagedFixture, { child, execution }: ChildReservation): void {
  expect(f.adapter.binding(child.id)).toMatchObject({ agentId: child.agentId, createdRemote: false, closed: true, status: 'closed' })
  expect(f.adapter.state.get('execution', execution.id)).toMatchObject({ state: 'killed', failure: 'provider-closed', cleanupPending: false, endedAt: expect.any(String) })
  expect(f.adapter.context.agents.has(child.id)).toBe(false)
}

it('recovers an unconfirmed child whose completed creation receipt points to a deleted agent', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), parent = await childParent(f)
  const reservation = await captureUnconfirmedChild(f, parent, true), { child, execution } = reservation
  const original = daemon.creates.find(input => input.agentId === child.agentId)!
  expect(daemon.snapshots.has(child.agentId)).toBe(true)
  await shutDownWithUnconfirmedChild(f, reservation)
  daemon.snapshots.delete(child.agentId); daemon.history.delete(child.agentId)
  const timeline = vi.spyOn(daemon.client, 'fetchAgentTimeline'), archive = vi.spyOn(daemon.client, 'archiveAgent')
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expectClosedReservation(fixture, reservation)
  expect(daemon.creates.filter(input => input.agentId === child.agentId)).toEqual([original, original])
  expect(await waitForOwnedChildren(fixture, parent)).toBe(false)
  await fixture.adapter.reconcile()
  expect(fixture.adapter.state.get('execution', execution.id)?.notification).toBe('delivered')
  expect(daemon.sent.filter(row => row.agentId === parent.agentId && row.text.includes('provider-closed'))).toHaveLength(1)
  expect(fixture.adapter.agent(parent.id).status).toBe('running')
  expect(timeline).not.toHaveBeenCalledWith(child.agentId, expect.anything())
  expect(archive).not.toHaveBeenCalledWith(child.agentId)
})

it.each(['archived', 'closed'] as const)('recovers an unconfirmed child with a remotely %s snapshot before replaying creation', async disposition => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), parent = await childParent(f)
  const reservation = await captureUnconfirmedChild(f, parent, true), { child, execution } = reservation
  await shutDownWithUnconfirmedChild(f, reservation)
  const remote = daemon.snapshots.get(child.agentId)!
  daemon.snapshots.set(child.agentId, { ...remote, status: 'closed', archivedAt: disposition === 'archived' ? remote.archivedAt : undefined })
  daemon.history.delete(child.agentId)
  const timeline = vi.spyOn(daemon.client, 'fetchAgentTimeline'), archive = vi.spyOn(daemon.client, 'archiveAgent')
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expectClosedReservation(fixture, reservation)
  expect(daemon.creates.filter(input => input.agentId === child.agentId)).toHaveLength(1)
  expect(await waitForOwnedChildren(fixture, parent)).toBe(false)
  await fixture.adapter.reconcile()
  expect(fixture.adapter.state.get('execution', execution.id)?.notification).toBe('delivered')
  expect(daemon.sent.filter(row => row.agentId === parent.agentId && row.text.includes('provider-closed'))).toHaveLength(1)
  expect(fixture.adapter.agent(parent.id).status).toBe('running')
  expect(timeline).not.toHaveBeenCalledWith(child.agentId, expect.anything())
  expect(archive).not.toHaveBeenCalledWith(child.agentId)
})

it('creates an unconfirmed child normally after restart when no remote creation request was sent', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), parent = await childParent(f)
  const reservation = await captureUnconfirmedChild(f, parent, false), { child, execution } = reservation
  expect(await daemon.client.fetchAgent(child.agentId)).toBeNull()
  expect(daemon.creates.some(input => input.agentId === child.agentId)).toBe(false)
  await shutDownWithUnconfirmedChild(f, reservation)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  const confirmed = fixture.adapter.binding(child.id)
  expect(confirmed).toMatchObject({ agentId: child.agentId, workspaceId: parent.workspaceId, createdRemote: true })
  expect(confirmed.closed).toBeUndefined()
  expect(daemon.creates.filter(input => input.agentId === child.agentId)).toMatchObject([{ idempotencyKey: `superagent:${child.agentId}`, callerAgentId: parent.agentId }])
  expect(daemon.snapshots.has(child.agentId)).toBe(true)
  expect(fixture.adapter.state.get('execution', execution.id)?.state).toBe('reserved')
})

it('settles a deleted unconfirmed child during a live ensure and preserves unknown creation failures', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  const reservation = await captureUnconfirmedChild(f, parent, true), { child, execution } = reservation
  restoreChildReservation(f.adapter.state, reservation)
  daemon.snapshots.delete(child.agentId); daemon.history.delete(child.agentId)
  const waiting = track(waitForOwnedChildren(f, parent)), create = vi.spyOn(daemon.client, 'createAgent')
  expect(waiting.settled).toBe(false)
  for (const error of [new Error('Temporary network failure'), new Error('Previously created agent no longer exists (unverified)')]) {
    create.mockRejectedValueOnce(error)
    await expect(f.adapter.context.sessionController.resolveAgent(child.id)).rejects.toBe(error)
    expect(f.adapter.binding(child.id).closed).toBeUndefined()
    expect(f.adapter.state.get('execution', execution.id)?.state).toBe('reserved')
    expect(waiting.settled).toBe(false)
  }
  await expect(f.adapter.context.sessionController.resolveAgent(child.id)).rejects.toThrow(/^Previously created agent no longer exists$/)
  expectClosedReservation(f, reservation)
  expect(await waiting.promise).toBe(true)
  expect(f.adapter.state.get('execution', execution.id)?.notification).toBe('delivered')
  expect(daemon.sent.filter(row => row.agentId === parent.agentId && row.text.includes('provider-closed'))).toHaveLength(1)
  expect(await f.adapter.context.sessionController.resolveAgent(child.id)).toEqual({ error: { code: 'session/not-found' } })
})

it('settles a deleted unconfirmed child receipt before replacing its unavailable worker parent', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  const reservation = await captureUnconfirmedChild(f, parent, true), { child } = reservation
  restoreChildReservation(f.adapter.state, reservation)
  daemon.snapshots.delete(child.agentId); daemon.history.delete(child.agentId)
  daemon.snapshots.delete(parent.agentId); daemon.history.delete(parent.agentId); daemon.workspaces.delete(parent.workspaceId!)
  const waiting = track(waitForOwnedChildren(f, parent))
  expect(waiting.settled).toBe(false)
  await expect(f.adapter.context.sessionController.resolveAgent(owner)).resolves.toHaveProperty('agent')
  expectClosedReservation(f, reservation)
  expect(await waiting.promise).toBe(true)
  expect(f.adapter.binding(owner).agentId).not.toBe(parent.agentId)
  expect(daemon.creates.filter(input => input.agentId === child.agentId)).toHaveLength(2)
})

it.each(['deleted', 'archived'] as const)('settles an unloaded %s child, drains its owned work and wakes its waiting parent', async disposition => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  await f.adapter.createChild(parent, { prompt: 'Child with independently owned work' })
  const child = f.adapter.children(owner)[0]!
  await f.adapter.createChild(child, { prompt: 'Nested child still running' })
  const nested = f.adapter.children(child.id)[0]!
  daemon.status(child.agentId, 'running')
  await vi.waitFor(() => expect(f.adapter.state.list('execution').find(row => row.childAlias === child.id)?.state).toBe('running'))
  const job = await f.adapter.jobs.start(child, 'sleep 30', {}, 0, true)
  daemon.append(child.agentId, { type: 'assistant_message', text: 'Persisted partial child result' })
  await f.sync(child.id)
  const execution = f.adapter.state.list('execution').find(row => row.childAlias === child.id)!
  const parentAgent = f.adapter.agent(owner), childAgent = f.adapter.agent(child.id)
  daemon.status(parent.agentId, 'idle')
  await vi.waitFor(() => expect(parentAgent.status).toBe('idle'))
  const subagents = f.adapter.context.get('subagents') as { waitForChildren(parent: typeof parentAgent): Promise<boolean> }
  const waiting = track(subagents.waitForChildren(parentAgent))
  expect(waiting.settled).toBe(false)
  f.adapter.context.agents.delete(child.id)
  f.adapter.context.emit('agent/disposed', { agent: childAgent })
  if (disposition === 'deleted') daemon.snapshots.delete(child.agentId)
  else daemon.snapshots.set(child.agentId, { ...daemon.snapshots.get(child.agentId)!, status: 'closed', archivedAt: new Date().toISOString() })
  daemon.history.delete(child.agentId)

  const fetch = daemon.client.fetchAgent
  const fault = vi.spyOn(daemon.client, 'fetchAgent').mockImplementation(async id => {
    if (id === child.agentId) throw new Error('Temporary child fetch failure')
    return fetch(id)
  })
  const cancel = vi.spyOn(daemon.client, 'cancelAgent'), archive = vi.spyOn(daemon.client, 'archiveAgent')
  await expect(f.adapter.reconcile()).rejects.toThrow('Temporary child fetch failure')
  expect(f.adapter.binding(child.id).closed).toBeUndefined()
  expect(f.adapter.state.get('execution', execution.id)?.state).toBe('running')
  expect(waiting.settled).toBe(false)
  fault.mockRestore()
  await f.adapter.reconcile()
  await vi.waitFor(() => expect(waiting.settled).toBe(true))
  expect(await waiting.promise).toBe(true)
  expect(f.adapter.binding(child.id)).toMatchObject({ closed: true, status: 'closed' })
  expect(f.adapter.binding(nested.id).closed).toBe(true)
  expect(f.adapter.state.get('execution', String(job.job_id))?.state).toBe('killed')
  expect(f.adapter.state.get('execution', execution.id)).toMatchObject({ state: 'killed', failure: 'provider-closed', cleanupPending: false, notification: 'delivered' })
  expect(f.adapter.state.list('execution').filter(row => row.kind === 'child' && ['reserved', 'running', 'stopping'].includes(row.state))).toEqual([])
  expect(cancel).not.toHaveBeenCalledWith(child.agentId)
  expect(archive).not.toHaveBeenCalledWith(child.agentId)
  const notified = daemon.sent.filter(row => row.agentId === parent.agentId && row.text.includes('provider-closed'))
  expect(notified).toHaveLength(1)
  expect(notified[0]?.text).toContain('Persisted partial child result')
  expect(parentAgent.status).toBe('running')
  await f.adapter.reconcile()
  expect(daemon.sent.filter(row => row.agentId === parent.agentId && row.text.includes('provider-closed'))).toHaveLength(1)
})

it.each([false, true])('cleans a missing persisted child before recovering its parent after a restart (historical ticket: %s)', async historical => {
  const f = await open(), { owner, ticket, trigger } = await f.acceptedTicket(), parent = f.adapter.binding(owner), daemon = f.daemon
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...settings.sources,
    feishu: { enabled: true, config: { chats: [{ chatId: CHAT, listen: 'all' }] } } } }))
  await f.adapter.createChild(parent, { prompt: 'Child left in the ledger by an unclean shutdown' })
  const child = f.adapter.children(owner)[0]!, execution = f.adapter.state.list('execution').find(row => row.childAlias === child.id)!
  if (historical) {
    f.runtime.engine.report(ticket.id, { state: 'ready', summary: 'Finished' })
    await f.runtime.idle()
    expect(f.runtime.store.tickets.get(ticket.id)?.ended).toBeTruthy()
  }
  await f.close(); fixture = undefined
  const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
  try {
    state.put('binding', child.id, child)
    state.put('execution', execution.id, { ...execution, state: 'stopping', cleanupPending: true })
  } finally { state.close() }
  daemon.archiveProject(daemon.workspaces.get(parent.workspaceId!)!.projectId, true)
  daemon.workspaces.delete(parent.workspaceId!)
  daemon.history.delete(child.agentId)
  daemon.addProject(projectId)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  await fixture.runtime.idle()
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(fixture.adapter.context.agents.has(child.id)).toBe(false)
  expect(fixture.adapter.binding(child.id)).toMatchObject({ closed: true, status: 'closed' })
  expect(fixture.adapter.state.get('execution', execution.id)).toMatchObject({ state: 'killed', failure: 'provider-closed', cleanupPending: false })
  if (historical) {
    expect(fixture.adapter.context.agents.has(owner)).toBe(false)
    expect(fixture.adapter.binding(owner).agentId).toBe(parent.agentId)
    const followup = feishu(`resume-child-${Date.now()}`, '@bot Continue the same ticket', { root_id: trigger.meta.messageId })
    expect(fixture.runtime.receive(followup)).toBe('stored')
    await fixture.runtime.idle()
  }
  const recovered = fixture.adapter.binding(owner)
  expect(recovered).toMatchObject({ projectId, createdRemote: true, ticketId: ticket.id })
  expect(recovered.agentId).not.toBe(parent.agentId)
  expect(daemon.sent.some(row => row.agentId === recovered.agentId && row.text.includes(ticket.title))).toBe(true)
  await fixture.adapter.reconcile()
  expect(fixture.adapter.state.get('execution', execution.id)?.notification).toBe('discarded')
  expect(daemon.creates.filter(input => input.agentId === child.agentId)).toHaveLength(1)
})

it.each([false, true])('restores a live legacy worker after its old Project is removed (agent record deleted: %s)', async deleteAgents => {
  const f = await open(), { owner, ticket } = await f.acceptedTicket(), original = f.adapter.binding(owner), daemon = f.daemon
  const oldProject = daemon.workspaces.get(original.workspaceId!)!.projectId
  const oldMain = f.adapter.binding(f.runtime.masterId)
  await f.close(); fixture = undefined
  daemon.archiveProject(oldProject, deleteAgents)
  if (deleteAgents) { daemon.projects.delete(oldProject); daemon.workspaces.delete(original.workspaceId!) }
  daemon.addProject(projectId)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  await fixture.runtime.idle()
  const current = fixture.adapter.binding(owner)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(current).toMatchObject({ projectId, ticketId: ticket.id, cwd: original.cwd, profile: original.profile, createdRemote: true })
  expect(current.agentId).not.toBe(original.agentId)
  expect(current.workspaceId).not.toBe(original.workspaceId)
  expect(daemon.workspaces.get(current.workspaceId!)?.projectId).toBe(projectId)
  expect(daemon.archived).toContain(oldMain.agentId)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.workspaceCreates.every(input => input.source.kind === 'directory' && input.source.projectId === projectId)).toBe(true)
  expect(daemon.projects.size).toBe(deleteAgents ? 2 : 3)
  expect(existsSync(original.cwd)).toBe(true)
  const before = daemon.creates.length
  await fixture.adapter.context.sessionController.resolveAgent(owner)
  expect(daemon.creates).toHaveLength(before)
})

it('refuses a follow-up checked against a different remote worker', async () => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner, ticket } = await f.acceptedTicket()
  const original = f.adapter.binding(owner), delivery = await f.runtime.sessions.workerDelivery(owner, () => {})
  expect(await delivery.holds(`assignment:${ticket.id}`)).toBe(true)
  daemon.snapshots.delete(original.agentId)
  daemon.workspaces.delete(original.workspaceId!)
  await f.adapter.context.sessionController.resolveAgent(owner)
  expect(f.adapter.binding(owner).agentId).not.toBe(original.agentId)
  await expect(delivery.send('late-input', 'Stale follow-up', 'steer')).rejects.toThrow('Worker changed during delivery')
  expect(daemon.sent.some(row => row.text.includes('Stale follow-up'))).toBe(false)
})

it.each([false, true])('resends a same-ID first assignment to a replacement worker after holds is false (old receipt finished: %s)', async finished => {
  const daemon = sharedDaemon(), f = await open({ projectId }, daemon), { owner, ticket } = await f.acceptedTicket(), original = f.adapter.binding(owner)
  const requestId = `assignment:${ticket.id}`, messageId = f.runtime.sessions.promptedId(requestId), id = `${owner}:${messageId}`
  await f.sync(owner)
  const old = f.adapter.state.get('delivery', id)!
  expect(old.consumedAt).toBeTruthy()
  if (finished) f.adapter.state.put('delivery', id, { ...old, finishedAt: new Date().toISOString() })
  expect(await f.runtime.sessions.holds(owner, requestId)).toBe(true)
  daemon.snapshots.delete(original.agentId)
  daemon.workspaces.delete(original.workspaceId!)
  expect(await f.runtime.sessions.holds(owner, requestId)).toBe(false)
  const replacement = f.adapter.binding(owner), accepted = vi.fn(), text = JSON.stringify({ ticket_id: ticket.id, title: ticket.title, assignment: 'Restored full assignment' })
  expect(replacement.agentId).not.toBe(original.agentId)
  await Promise.all([f.runtime.sessions.prompt(owner, requestId, text, 'queue', undefined, accepted),
    f.runtime.sessions.prompt(owner, requestId, text, 'queue', undefined, accepted)])
  const current = f.adapter.state.get('delivery', id)!
  expect(current.remoteId).not.toBe(old.remoteId)
  expect(current.removedAt).toBeUndefined()
  expect(current.finishedAt).toBeUndefined()
  expect(current.acceptedAt).toBeTruthy()
  expect(accepted).toHaveBeenCalledTimes(2)
  const sends = daemon.sent.filter(row => row.agentId === replacement.agentId && row.messageId === current.remoteId)
  expect(sends).toHaveLength(1)
  expect(sends[0]?.text).toContain(text)
  const events = (await f.sync(owner)).events.filter(event => event.type === 'user/message' && event.data.id === messageId)
  expect(events).toHaveLength(2)
  expect(f.adapter.state.get('delivery', id)?.consumedAt).toBeTruthy()
  expect(await f.runtime.sessions.holds(owner, requestId)).toBe(true)
  await f.runtime.sessions.prompt(owner, requestId, text, 'queue')
  expect(daemon.sent.filter(row => row.agentId === replacement.agentId && row.messageId === current.remoteId)).toHaveLength(1)
})

it('delivers the first pending assignment through the executor after replacing a worker whose prior launch ACK was lost', async () => {
  const f = await open(), { owner, ticket } = await f.acceptedTicket(), original = f.adapter.binding(owner), daemon = f.daemon
  const requestId = `assignment:${ticket.id}`, messageId = f.runtime.sessions.promptedId(requestId), id = `${owner}:${messageId}`
  await f.sync(owner)
  const old = f.adapter.state.get('delivery', id)!
  expect(old.consumedAt).toBeTruthy()
  await f.close(); fixture = undefined
  // The transport receipt and transcript survived, but the domain transaction acknowledging the first assignment did not.
  const store = new Store(join(f.root, 'orchestrator.sqlite'))
  try {
    const saved = store.tickets.get(ticket.id)!, assignment = latestAssignment(saved)!
    store.tickets.save({ ...saved, assignments: [{ ...assignment, state: 'pending', startedAt: undefined, idleAt: undefined, report: undefined }] })
  } finally { store.close() }
  daemon.archiveProject(daemon.workspaces.get(original.workspaceId!)!.projectId, true)
  daemon.workspaces.delete(original.workspaceId!)
  daemon.addProject(projectId)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  await fixture.runtime.idle()
  const replacement = fixture.adapter.binding(owner), current = fixture.adapter.state.get('delivery', id)!
  expect(replacement.agentId).not.toBe(original.agentId)
  expect(latestAssignment(fixture.runtime.store.tickets.get(ticket.id)!)).toMatchObject({ id: latestAssignment(ticket)!.id, state: 'running' })
  expect(current.remoteId).not.toBe(old.remoteId)
  expect(current.acceptedAt).toBeTruthy()
  expect(daemon.sent.filter(row => row.agentId === replacement.agentId && row.messageId === current.remoteId)).toMatchObject([
    { text: expect.stringContaining(`"title":"${ticket.title}"`) },
  ])
  await fixture.sync(owner)
  expect(fixture.adapter.state.get('delivery', id)?.consumedAt).toBeTruthy()
  expect(await fixture.runtime.sessions.holds(owner, requestId)).toBe(true)
})

it('requeues an accepted but unread ticket input to the replacement worker with a fresh remote receipt', async () => {
  const f = await open(), { owner, ticket, trigger } = await f.acceptedTicket(), original = f.adapter.binding(owner), daemon = f.daemon
  await f.sync(owner)
  daemon.exposeInput = false
  const more = feishu('replacement-unread', '@bot Unread input for the replacement worker', { root_id: trigger.meta.messageId })
  f.runtime.receive(more); await f.runtime.idle()
  expect(await (await f.rpc(f.runtime.masterId, 'tool', { name: 'orchestrator_route', args: { decisions: [{ kind: 'attach', trigger_id: more.id, ticket_id: ticket.id }] } })).json()).not.toHaveProperty('isError')
  await f.runtime.idle()
  const input = f.runtime.store.tickets.get(ticket.id)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === more.id)!
  const id = `${owner}:${f.runtime.sessions.promptedId(input.id)}`, old = f.adapter.state.get('delivery', id)!
  expect(input).toMatchObject({ deliveredTo: original.assignmentId, readAt: null })
  expect(old.acceptedAt).toBeTruthy(); expect(old.consumedAt).toBeUndefined()
  await f.close(); fixture = undefined
  daemon.archiveProject(daemon.workspaces.get(original.workspaceId!)!.projectId, true)
  daemon.workspaces.delete(original.workspaceId!)
  daemon.addProject(projectId)
  daemon.exposeInput = true
  fixture = await managedFixture({ projectId }, f.root, daemon)
  await fixture.runtime.idle()
  const replacement = fixture.adapter.binding(owner), current = fixture.adapter.state.get('delivery', id)!
  expect(replacement.agentId).not.toBe(original.agentId)
  expect(current.remoteId).not.toBe(old.remoteId)
  expect(current).toMatchObject({ assignmentId: replacement.assignmentId, generation: replacement.generation, acceptedAt: expect.any(String) })
  expect(current.removedAt).toBeUndefined()
  expect(daemon.sent.filter(row => row.agentId === replacement.agentId && row.messageId === current.remoteId)).toMatchObject([
    { text: expect.stringContaining(more.id) },
  ])
  await fixture.sync(owner)
  await vi.waitFor(() => expect(fixture!.runtime.store.tickets.get(ticket.id)!.inputs.find(row => row.id === input.id)).toMatchObject({ deliveredTo: replacement.assignmentId, readAt: expect.any(String) }))
  expect(fixture.runtime.store.tickets.get(ticket.id)!.undelivered).not.toContain(input.id)
  expect(fixture.adapter.state.get('delivery', id)?.consumedAt).toBeTruthy()
  expect(daemon.sent.filter(row => row.messageId === old.remoteId)).toHaveLength(1)
})

it('keeps a deleted historical worker dormant at startup, then rebuilds it in the selected Project when its ticket resumes', async () => {
  const f = await open(), settings = f.runtime.store.settings()
  f.runtime.store.saveSettings(SettingsSchema.parse({ ...settings, sources: { ...settings.sources,
    feishu: { enabled: true, config: { chats: [{ chatId: CHAT, listen: 'all' }] } } } }))
  const { owner, ticket, trigger } = await f.acceptedTicket(), original = f.adapter.binding(owner), daemon = f.daemon
  expect(await (await f.rpc(owner, 'tool', { name: 'orchestrator_report', args: { state: 'ready', summary: 'Finished' } })).json()).not.toHaveProperty('isError')
  await f.runtime.idle()
  expect(f.runtime.store.tickets.get(ticket.id)?.ended).toBeTruthy()
  const history = (await f.sync(owner)).events
  await f.close(); fixture = undefined
  daemon.archiveProject(daemon.workspaces.get(original.workspaceId!)!.projectId, true)
  daemon.addProject(projectId)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime?.state).toBe('ready')
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(fixture.adapter.context.agents.has(owner)).toBe(false)
  expect((await fixture.sync(owner)).events).toEqual(history)
  expect(daemon.workspaceCreates).toHaveLength(1)
  expect(fixture.runtime.store.threads.get(threadKey(trigger.threads[0]!))?.subscriptions).toContain(ticket.id)
  expect(fixture.runtime.store.settings().policy.sources.feishu?.allowed).toContainEqual(expect.objectContaining({ id: MEMBER }))
  expect(fixture.runtime.sources.scope(trigger).listened).toBe(true)
  expect(settingsPolicy(fixture.runtime.store.settings(), fixture.runtime.sources).revalidate(ticket.mandate)).toBe(true)
  const followup = feishu(`restore-${Date.now()}`, '@bot Please continue the ticket', { root_id: trigger.meta.messageId })
  expect(fixture.runtime.receive(followup)).toBe('stored')
  expect(fixture.runtime.store.triggers.disposition(followup.id)?.fanout).toContain(ticket.id)
  await fixture.runtime.idle()
  expect(fixture.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
  const restored = fixture.adapter.binding(owner)
  expect(restored).toMatchObject({ projectId, cwd: original.cwd, ticketId: ticket.id, createdRemote: true })
  expect(restored.agentId).not.toBe(original.agentId)
  expect(restored.workspaceId).not.toBe(original.workspaceId)
  expect(daemon.sent.some(row => row.agentId === restored.agentId && row.text.includes(`\"title\":\"${ticket.title}\"`))).toBe(true)
  expect(daemon.workspaceCreates).toHaveLength(2)
  expect(daemon.projects.size).toBe(3)
})

it('does not replace a legacy worker on a transport error or a missing agent in a still-active workspace', async () => {
  const f = await open(), { owner } = await f.acceptedTicket(), original = f.adapter.binding(owner), daemon = f.daemon
  await f.close(); fixture = undefined
  daemon.addProject(projectId)
  fixture = await managedFixture({ projectId }, f.root, daemon)
  await fixture.runtime.idle()
  const fetch = vi.spyOn(daemon.client, 'fetchAgent').mockRejectedValueOnce(new Error('Temporary daemon failure'))
  await expect(fixture.adapter.context.sessionController.resolveAgent(owner)).rejects.toThrow('Temporary daemon failure')
  fetch.mockRestore()
  const snapshot = daemon.snapshots.get(original.agentId)!
  daemon.snapshots.delete(original.agentId)
  try { await expect(fixture.adapter.context.sessionController.resolveAgent(owner)).rejects.toThrow('refusing to clone') }
  finally { daemon.snapshots.set(original.agentId, snapshot) }
  expect(fixture.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(daemon.workspaceCreates).toHaveLength(1)
  expect(daemon.projects.size).toBe(3)
})

it.each(['missing', 'archived'] as const)('fails closed with an explicit main problem for a %s configured Project', async state => {
  const daemon = new TestDaemon()
  if (state === 'archived') { daemon.addProject(projectId); daemon.archiveProject(projectId) }
  const f = await open({ projectId }, daemon)
  expect(f.runtime.health.runtime).toMatchObject({ state: 'error', detail: expect.stringContaining(`Configured Paseo project "${projectId}" was not found or is archived`) })
  await expect(f.adapter.context.sessionController.resolveAgent(f.runtime.masterId)).rejects.toThrow('was not found or is archived')
  expect(f.adapter.binding(f.runtime.masterId).createdRemote).toBe(false)
  expect(daemon.workspaceCreates).toHaveLength(0)
  expect(daemon.creates).toHaveLength(0)
  expect(daemon.projects.size).toBe(state === 'archived' ? 1 : 0)
})

it('does not launch a cwd-only agent after an unsuccessful workspace response', async () => {
  const daemon = sharedDaemon()
  vi.spyOn(daemon.client, 'createWorkspace').mockResolvedValueOnce({ workspace: null, error: 'Archived project', errorCode: 'archived_project', requestId: 'fixture', setupTerminalId: null })
  const f = await open({ projectId }, daemon)
  expect(f.runtime.health.runtime).toMatchObject({ state: 'error', detail: expect.stringContaining(projectId) })
  expect(f.adapter.binding(f.runtime.masterId).workspaceId).toBeUndefined()
  expect(daemon.creates).toHaveLength(0)
  expect(daemon.workspaces.size).toBe(0)
  expect(daemon.projects.size).toBe(1)
})

it('reports a missing target Project during legacy migration without retiring the working orchestrator', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner), daemon = f.daemon
  await f.close(); fixture = undefined
  fixture = await managedFixture({ projectId }, f.root, daemon)
  expect(fixture.runtime.health.runtime).toMatchObject({ state: 'error', detail: expect.stringContaining(projectId) })
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: original.agentId, workspaceId: original.workspaceId })
  expect(daemon.creates).toHaveLength(1)
  expect(daemon.workspaceCreates).toHaveLength(0)
  expect(daemon.archived).toEqual([])
})

it('preserves cwd-only top-level creation when no Project is configured', async () => {
  const daemon = new TestDaemon(), list = vi.spyOn(daemon.client, 'listProjects'), f = await open({}, daemon)
  const { owner } = await f.acceptedTicket(), worker = f.adapter.binding(owner)
  expect(f.adapter.binding(f.runtime.masterId).projectId).toBeUndefined()
  expect(worker.projectId).toBeUndefined()
  expect(daemon.creates).toHaveLength(2)
  for (const input of daemon.creates) { expect(input).not.toHaveProperty('workspaceId'); expect(input.cwd).toBeTruthy() }
  expect(list).not.toHaveBeenCalled()
  expect(daemon.workspaceCreates).toEqual([])
  expect(daemon.projects.size).toBe(2)
  await f.adapter.createChild(worker, { prompt: 'Reuse the existing caller workspace' })
  expect(daemon.creates[2]).toMatchObject({ callerAgentId: worker.agentId, workspaceId: worker.workspaceId })
  expect(daemon.workspaces.size).toBe(2)
  expect(daemon.workspaceCreates).toEqual([])
})

it('creates one visible fixed agent, launches the selected Profile and exposes only the application tools for its role', async () => {
  const f = await open(), owner = f.runtime.masterId, binding = f.adapter.binding(owner)
  await Promise.all([f.adapter.context.sessionController.resolveAgent(owner), f.adapter.context.sessionController.resolveAgent(owner)])
  expect(f.daemon.creates).toHaveLength(1)
  expect(f.daemon.creates[0]).toMatchObject({ agentId: binding.agentId, idempotencyKey: `superagent:${binding.agentId}`, provider: 'pi', model: assessorProfile.model, thinkingOptionId: assessorProfile.thinkingOptionId })
  expect(f.daemon.creates[0]).not.toHaveProperty('modeId')
  expect(f.adapter.link(owner)).toEqual({ serverId: 'srv_test', agentId: binding.agentId })
  const tools = await (await f.rpc(owner, 'tools', {})).json() as { tools: { name: string }[] }
  expect(tools.tools.filter(tool => tool.name.startsWith('orchestrator_'))).toHaveLength(15)
  expect(tools.tools.some(tool => tool.name === 'orchestrator_deploy_decide')).toBe(true)
  expect(tools.tools.some(tool => tool.name === 'superagent_subagent')).toBe(false)
  for (const name of ['bash', 'subagent', 'codemode', 'tool_search', 'powershell', 'write', 'made_up_tool']) {
    expect(await f.adapter.authorize(binding, name, {}), name).toBeTruthy()
  }
  expect(await f.adapter.authorize(binding, 'orchestrator_read', {})).toBeUndefined()
  expect(await f.adapter.authorize(binding, 'orchestrator_deploy_decide', {})).toBeUndefined()
  expect(f.daemon.creates[0]?.systemPrompt).toContain('superagent-tool call orchestrator_read --stdin')
  expect(f.daemon.creates[0]?.systemPrompt).toContain('orchestrator_eval_decide')
  expect(f.daemon.creates[0]?.systemPrompt).toContain('## Policy')
})
it('labels new Paseo main and worker sessions and applies the instance prefix exactly once on rename', async () => {
  const f = await open({ instanceId: 'project-a' })
  expect(f.daemon.creates[0]?.title).toBe('[project-a] Superagent orchestrator')
  const { owner, ticket } = await f.acceptedTicket()
  const worker = f.adapter.binding(owner)
  expect(f.daemon.creates.find(agent => agent.agentId === worker.agentId)?.title).toBe(`[project-a] Superagent ${ticket.id}`)
  const renamed = vi.spyOn(f.daemon.client, 'updateAgent')
  for (const title of ['Work in progress', '[project-a] Work in progress']) {
    await f.adapter.context.sessionController.rename({ sessionId: owner, title })
    expect(renamed).toHaveBeenLastCalledWith(worker.agentId, { name: '[project-a] Work in progress' })
  }
})
it('uses configured role titles for new agents and their workspaces without renaming child workspaces', async () => {
  const f = await open({ instanceId: 'project-a', roleTitles: { orchestrator: '调度员', worker: '工程师' } })
  const main = f.adapter.binding(f.runtime.masterId)
  expect(f.daemon.creates[0]?.title).toBe('project-a · 调度员')
  expect(f.daemon.snapshots.get(main.agentId)?.title).toBe('project-a · 调度员')
  expect(f.daemon.workspaceTitles.get(main.workspaceId!)).toBe('project-a · 调度员')
  const { owner, ticket } = await f.acceptedTicket()
  const worker = f.adapter.binding(owner), name = `project-a · 工程师 · ${ticket.title}`
  expect(f.daemon.creates.find(agent => agent.agentId === worker.agentId)?.title).toBe(name)
  expect(f.daemon.snapshots.get(worker.agentId)?.title).toBe(name)
  expect(f.daemon.workspaceTitles.get(worker.workspaceId!)).toBe(name)
  await f.adapter.context.sessionController.rename({ sessionId: owner, title: name })
  expect(f.daemon.snapshots.get(worker.agentId)?.title).toBe(name)
  expect(f.daemon.workspaceTitles.get(worker.workspaceId!)).toBe(name)
  const setTitle = vi.spyOn(f.daemon.client, 'setWorkspaceTitle')
  await f.adapter.createChild(worker, { prompt: 'Investigate the relevant evidence' })
  expect(setTitle).not.toHaveBeenCalled()
  expect(f.daemon.workspaceTitles.get(worker.workspaceId!)).toBe(name)
})
it('passes only the instance Git and forge CLI environment to native provider shells', async () => {
  const forge = { GH_CONFIG_DIR: '/fixture/project-a/gh', GLAB_CONFIG_DIR: '/fixture/project-a/glab',
    GLAB_AGENT_REAL: '/fixture/bin/glab', GITLAB_HOST: 'gitlab.example.test' }
  for (const [name, value] of Object.entries(forge)) vi.stubEnv(name, value)
  for (const name of ['GH_TOKEN', 'GLAB_TOKEN', 'PASEO_PASSWORD', 'DINGTALK_CLIENT_SECRET', 'UNRELATED_VARIABLE']) vi.stubEnv(name, 'fixture-value')
  const f = await open()
  await f.acceptedTicket()
  expect(f.daemon.creates.map(input => input.provider)).toEqual(['pi', 'codex'])
  for (const input of f.daemon.creates) {
    expect(input.env).toMatchObject({ ...forge, GIT_CONFIG_GLOBAL: join(f.root, 'worker-gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GLAB_NO_PROMPT: '1' })
    expect(input.env).not.toHaveProperty('UNRELATED_VARIABLE')
    expect(Object.keys(input.env!).filter(name => /KEY|PASSWORD|SECRET|TOKEN|CREDENTIAL/i.test(name))).toEqual([])
  }
})
it('enforces main noWait against the usable controlled shell and permits a short command', async () => {
  const f = await open(), owner = f.runtime.masterId
  for (const args of [{ command: 'sleep 1' }, { command: 'printf hi', timeoutMs: 30001 }]) {
    const result = await (await f.rpc(owner, 'tool', { name: 'superagent_shell', args })).json()
    expect(result).toHaveProperty('isError', true)
  }
  expect(f.adapter.state.list('execution')).toHaveLength(0)
  const result = await (await f.rpc(owner, 'tool', { name: 'superagent_shell', args: { command: 'printf controlled-short' } })).json() as { content: { text: string }[] }
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: 'completed', output: 'controlled-short', exit_code: 0 })
})
it('recovers an accepted remote message after local commit failure without copying it, including concurrent retries', async () => {
  let fail = true
  const f = await open({ afterRemoteSend: () => { if (fail) { fail = false; throw new Error('Injected local receipt failure') } } })
  const owner = f.runtime.masterId, message = { id: 'local-commit-fault', role: 'user' as const, content: [{ type: 'text' as const, text: 'A single durable input' }], source: { kind: 'dsh-superagent', form: 'relay' } }
  await expect(f.adapter.agent(owner).steer(message)).rejects.toThrow('Injected local receipt')
  expect(f.adapter.state.get('delivery', `${owner}:${message.id}`)?.acceptedAt).toBeUndefined()
  await Promise.all([f.adapter.agent(owner).steer(message), f.adapter.agent(owner).steer(message)])
  expect(f.daemon.sent.filter(row => row.text.includes('A single durable input'))).toHaveLength(1)
  expect(f.adapter.state.get('delivery', `${owner}:${message.id}`)?.acceptedAt).toBeTruthy()
  expect(f.adapter.agent(owner).session.snapshotEvents().filter(event => event.type === 'user/message' && event.data.id === message.id)).toHaveLength(1)
})

it('keeps acknowledged input unread until the daemon exposes it, even when a turn is cancelled', async () => {
  const f = await open(), owner = f.runtime.masterId
  f.daemon.exposeInput = false
  await f.runtime.sessions.prompt(owner, 'cancel-before-read', 'Pending input', 'steer')
  const id = f.runtime.sessions.promptedId('cancel-before-read')
  const input = () => f.adapter.state.get('delivery', owner + ':' + id)
  expect(input()?.acceptedAt).toBeTruthy()
  expect(input()?.consumedAt).toBeUndefined()
  f.adapter.agent(owner).cancel(undefined, { keepInbox: true })
  await f.adapter.context.sessionController.resolveAgent(owner)
  expect(await (await f.rpc(owner, 'tool', { name: 'orchestrator_read', args: { resource: 'guide' } })).json()).toHaveProperty('isError', true)
  expect(input()?.removedAt).toBeUndefined()
  expect(input()?.consumedAt).toBeUndefined()
  f.daemon.showInput(0)
  await f.sync(owner)
  expect(input()?.consumedAt).toBeTruthy()
})




it('delivers a new prompt and policy revision with the next input and tracks it after a timeline receipt', async () => {
  const f = await open(), owner = f.runtime.masterId, changed = f.runtime.prompts.current()
  const before = f.adapter.binding(owner).contextRevision
  const version = f.runtime.prompts.save({ ...changed.config, communication: 'Current application instructions' }, changed.revision, 'panel')
  const settings = f.runtime.store.settings()
  f.runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'observe' } })
  expect(f.daemon.sent).toHaveLength(0)
  await f.runtime.sessions.prompt(owner, 'context-update', 'Continue with current context', 'steer')
  const body = f.daemon.sent.at(-1)!.text
  expect(body.indexOf('<superagent_context_v1')).toBeLessThan(body.indexOf('Continue with current context'))
  expect(body).toContain('Current application instructions')
  expect(f.adapter.binding(owner).contextRevision).not.toBe(before)
  await f.sync(owner)
  expect(f.runtime.sessions.mayRead(owner, version.revision)).toBe(true)
  await f.runtime.sessions.prompt(owner, 'context-unchanged', 'No duplicate context required', 'steer')
  expect(f.daemon.sent.at(-1)!.text).not.toContain('<superagent_context_v1')
})


it('keeps the original provider identity and rewrites the tool script when reopening the instance', async () => {
  const f = await open(), owner = f.runtime.masterId, before = f.adapter.binding(owner)
  const wrapper = join(dirname(before.file), 'bin', 'superagent-tool')
  expect(readFileSync(wrapper, 'utf8')).toContain('/src/runtime/tool-cli.ts')
  await f.close(); fixture = undefined
  fixture = await managedFixture({}, f.root, f.daemon)
  expect(fixture.adapter.binding(owner)).toMatchObject({ agentId: before.agentId, nativeSessionId: before.nativeSessionId, provider: before.provider })
  expect(f.daemon.creates).toHaveLength(1)
  expect(readFileSync(wrapper, 'utf8')).toContain('/src/runtime/tool-cli.ts')
  await fixture.runtime.sessions.prompt(owner, 'after-reconnect', 'Continue on this original ID', 'steer')
  await fixture.sync(owner)
  expect(fixture.adapter.state.list('delivery', owner).some(row => row.body.includes('Continue on this original ID') && row.consumedAt)).toBe(true)
})


it('starts a new main session after a locally retired identity error without contacting the drifted outer agent', async () => {
  const f = await open(), owner = f.runtime.masterId, old = f.adapter.binding(owner)
  const newOwner = 'orchestrator-local-repair-fixture'
  await f.close(); fixture = undefined
  const state = new RuntimeState(join(f.root, 'paseo.sqlite'))
  state.put('binding', owner, { ...old, closed: true, identityError: 'native-session-changed' })
  expect(state.list('retirement')).toEqual([])
  state.close()
  const store = new Store(join(f.root, 'orchestrator.sqlite'))
  store.set(KV.runtime.masterId, newOwner)
  const settings = store.settings()
  store.saveSettings({ ...settings, eval: { ...settings.eval, model: executorProfile } })
  store.close()
  const original = f.daemon.snapshots.get(old.agentId)!
  const foreign = { ...original, status: 'running' as const, persistence: { ...original.persistence!, sessionId: 'unknown-drifted-native' } }
  f.daemon.snapshots.set(old.agentId, foreign)
  const spies = [
    vi.spyOn(f.daemon.client, 'fetchAgent'), vi.spyOn(f.daemon.client, 'fetchAgentTimeline'),
    vi.spyOn(f.daemon.client, 'cancelAgent'), vi.spyOn(f.daemon.client, 'archiveAgent'),
    vi.spyOn(f.daemon.client, 'sendAgentMessage'), vi.spyOn(f.daemon.client, 'updateAgent'),
  ]
  fixture = await managedFixture({}, f.root, f.daemon)
  await fixture.adapter.reconcile()
  expect(fixture.runtime.masterId).toBe(newOwner)
  expect(fixture.adapter.binding(newOwner).provider).toBe('codex')
  expect(fixture.adapter.binding(owner)).toMatchObject({ closed: true, nativeSessionId: old.nativeSessionId, identityError: 'native-session-changed' })
  expect(fixture.adapter.state.list('retirement')).toEqual([])
  for (const spy of spies) expect(spy.mock.calls.some(call => call[0] === old.agentId)).toBe(false)
  expect(f.daemon.snapshots.get(old.agentId)).toEqual(foreign)
})

it('reconciles rebuilt history by the delivery frame and retains distinct direct messages', async () => {
  const f = await open(), owner = f.runtime.masterId, { agentId } = f.adapter.binding(owner)
  await f.runtime.sessions.prompt(owner, 'before-rebuild', 'Same text', 'steer')
  const original = f.adapter.state.list('delivery', owner)[0]!
  const history = f.daemon.history.get(agentId)!
  history[0]!.item = { type: 'user_message', messageId: 'rebuilt-id', text: original.body }
  f.daemon.append(agentId, { type: 'user_message', messageId: 'direct-1', text: 'Same text' })
  f.daemon.append(agentId, { type: 'user_message', messageId: 'direct-2', text: 'Same text' })
  await f.sync(owner)
  const rows = f.adapter.state.list('delivery', owner)
  expect(rows).toHaveLength(3)
  expect(rows.find(row => row.id === original.id)).toMatchObject({ consumedAt: expect.any(String), remoteId: original.remoteId, nativeMessageId: 'rebuilt-id' })
  expect(rows.filter(row => row.message.source.kind === 'user').map(row => row.remoteId)).toEqual(['direct-1', 'direct-2'])
  await f.sync(owner)
  expect(f.adapter.agent(owner).session.snapshotEvents().filter(event => event.type === 'user/message')).toHaveLength(3)
})



it('does not attribute timeline entries from another native session', async () => {
  const f = await open(), owner = f.runtime.masterId, { agentId } = f.adapter.binding(owner)
  const old = f.daemon.snapshots.get(agentId)!
  f.daemon.snapshots.set(agentId, { ...old, persistence: { ...old.persistence!, sessionId: 'foreign-native-session' } })
  f.daemon.history.get(agentId)!.push({ seqStart: 1, seqEnd: 1, item: { type: 'user_message', text: 'Foreign content', messageId: 'foreign-input' } })
  await expect(f.adapter.context.sessionController.inspect(owner)).rejects.toThrow('original Paseo conversation identity changed')
  expect(f.adapter.state.list('delivery', owner)).toHaveLength(0)
})

it('deduplicates direct timeline entries by their native ID after a rebuild', async () => {
  const f = await open(), owner = f.runtime.masterId, { agentId } = f.adapter.binding(owner)
  const history = f.daemon.history.get(agentId)!
  f.daemon.append(agentId, { type: 'user_message', clientMessageId: 'client', messageId: 'native', text: 'Direct user input' })
  await f.sync(owner)
  history[0]!.item = { type: 'user_message', messageId: 'native', text: 'Direct user input' }
  await f.sync(owner)
  expect(f.adapter.state.list('delivery', owner)).toMatchObject([{ remoteId: 'client', nativeMessageId: 'native', consumedAt: expect.any(String) }])
})



it('binds worker tools to server identity and rejects ended and old assignment generations at dispatch', async () => {
  const f = await open(), { ticket, owner } = await f.acceptedTicket(), worker = f.adapter.binding(owner)
  const call = await f.sync(owner), tools = await (await f.rpc(owner, 'tools', {})).json() as { tools: { name: string }[] }
  expect(tools.tools.filter(tool => tool.name.startsWith('orchestrator_'))).toHaveLength(6)
  expect(tools.tools.some(tool => tool.name === 'orchestrator_deploy_decide')).toBe(false)
  expect(await f.adapter.authorize(worker, 'orchestrator_route', { role: 'orchestrator', ticket_id: 'forged' })).toBeTruthy()
  const execution = await f.rpc(owner, 'tool', { name: 'orchestrator_route', args: { role: 'orchestrator', ticket_id: 'forged' } })
  expect(await execution.json()).toHaveProperty('isError', true)
  f.adapter.state.put('binding', owner, { ...worker, generation: worker.generation + 1 })
  expect(await (await f.rpc(owner, 'tool', { name: 'orchestrator_read', args: { resource: 'guide' } })).json()).toHaveProperty('isError', true)
  f.adapter.state.put('binding', owner, worker)
  const ended = { ...f.runtime.store.tickets.get(ticket.id)!, ended: { at: new Date().toISOString(), by: 'operator', reason: 'test', outcome: 'cancelled' } }
  f.runtime.store.tickets.save(ended as never)
  for (const name of ['read', 'superagent_shell', 'orchestrator_report', 'superagent_subagent']) expect(await f.adapter.authorize(worker, name, {}), name).toBeTruthy()
  expect(latestAssignment(ticket)).toBeTruthy()
  expect(readFileSync(worker.file, 'utf8')).not.toContain('forged')
})
it('waits for previous assignment child cleanup before ensuring the original worker and handing over unread input once', async () => {
  const f = await open(), trigger = feishu('1', '@bot 修复回归')
  f.runtime.receive(trigger); await f.runtime.idle()
  expect(await (await f.rpc(f.runtime.masterId, 'tool', { name: 'orchestrator_route', args: { decisions: [{ kind: 'accept', trigger_id: trigger.id,
    title: 'Fix regression', worktree_name: 'regression', acknowledgement: 'Received' }] } })).json()).not.toHaveProperty('isError')
  await f.runtime.idle()
  const ticket = f.runtime.store.tickets.list()[0]!, owner = `worker-${ticket.id}`, original = f.adapter.binding(owner)
  await f.adapter.createChild(original, { prompt: 'Controlled previous-assignment child' })
  const child = f.adapter.children(owner)[0]!, cleanup = deferred(), entered = deferred()
  try {
    const cancel = f.daemon.client.cancelAgent.bind(f.daemon.client)
    vi.spyOn(f.daemon.client, 'cancelAgent').mockImplementation(async id => {
      if (id === child.agentId) { entered.resolve(); await cleanup.promise }
      return cancel(id)
    })
    f.daemon.exposeInput = false
    const more = feishu('2', '@bot Unread input before delayed cleanup', { root_id: trigger.meta.messageId })
    f.runtime.receive(more); await f.runtime.idle()
    const attached = await f.sync(f.runtime.masterId)
    expect(await (await f.rpc(f.runtime.masterId, 'tool', { name: 'orchestrator_route', args: { decisions: [{ kind: 'attach', trigger_id: more.id, ticket_id: ticket.id }] } })).json()).not.toHaveProperty('isError')
    await f.runtime.idle()
    const input = f.runtime.store.tickets.get(ticket.id)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === more.id)
    if (!input || input.kind !== 'trigger') throw new Error('Expected the attached unread trigger input')
    const delivery = f.adapter.state.get('delivery', `${owner}:${f.runtime.sessions.promptedId(input.id)}`)!
    expect(input.readAt).toBeNull(); expect(delivery.acceptedAt).toBeTruthy(); expect(delivery.consumedAt).toBeUndefined()
    const stopped = vi.spyOn(f.runtime.executor as unknown as { stopped(id: string): Promise<void> }, 'stopped')
    const ensure = vi.spyOn(f.runtime.sessions, 'ensure'), sends = () => f.daemon.sent.filter(row => row.agentId === original.agentId).length, sent = sends()
    f.runtime.executor.resume()
    const pumping = f.runtime.pump()
    await entered.promise
    await vi.waitFor(() => expect(stopped.mock.calls.some(([id]) => id === ticket.id) || ensure.mock.calls.some(([id]) => id === owner)).toBe(true))
    expect(ensure.mock.calls.filter(([id]) => id === owner)).toHaveLength(0)
    expect(f.adapter.binding(owner)).toMatchObject({ assignmentId: original.assignmentId, generation: original.generation })
    expect(latestAssignment(f.runtime.store.tickets.get(ticket.id)!)?.report).toBeUndefined()
    expect(sends()).toBe(sent)
    // The actual SQLite-backed guard still rejects replacement while the old child owns live work.
    await expect(f.adapter.context.sessionController.resolveAgent(owner)).rejects.toThrow('Previous assignment owned work must finish cleanup before replacement')
    cleanup.resolve(); await pumping; await f.runtime.idle()
    const assignment = latestAssignment(f.runtime.store.tickets.get(ticket.id)!)!, current = f.adapter.binding(owner)
    expect(assignment).toMatchObject({ state: 'running' }); expect(assignment.report).toBeUndefined()
    expect(assignment.id).not.toBe(original.assignmentId)
    expect(current).toMatchObject({ agentId: original.agentId, nativeSessionId: original.nativeSessionId, assignmentId: assignment.id, generation: original.generation + 1 })
    expect(f.daemon.creates.filter(row => row.agentId === original.agentId)).toHaveLength(1)
    expect(f.adapter.binding(child.id).closed).toBe(true)
    const resumed = f.runtime.store.tickets.get(ticket.id)!
    expect(resumed.delivery).toBeUndefined()
    expect(resumed.inputs.find(row => row.id === input.id)).toMatchObject({ deliveredTo: assignment.id, readAt: null })
    expect(f.daemon.sent.filter(row => row.messageId === delivery.remoteId)).toHaveLength(1)
    expect(await (await f.rpc(owner, 'tool', { name: 'orchestrator_read', args: { resource: 'guide' } })).json()).toHaveProperty('isError', true)
    f.daemon.showInput(f.daemon.sent.findIndex(row => row.messageId === delivery.remoteId))
    await f.sync(owner)
    await vi.waitFor(() => expect(f.runtime.store.tickets.get(ticket.id)!.inputs.find(row => row.id === input.id)).toMatchObject({ deliveredTo: assignment.id, readAt: expect.any(String) }))
    expect(f.adapter.state.get('delivery', delivery.id)).toMatchObject({ assignmentId: assignment.id, generation: current.generation, consumedAt: expect.any(String) })
    expect(f.daemon.sent.filter(row => row.messageId === delivery.remoteId)).toHaveLength(1)
  } finally { cleanup.resolve(); await f.runtime.idle() }
})
it.each(['cancel', 'generation', 'stop'] as const)('rechecks an async business handler before its transaction after %s without partial writes', async revoke => {
  const f = await open(), { owner, ticket } = await f.acceptedTicket()
  let resume!: () => void, entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  f.adapter.agent(owner).tools.register({ name: 'orchestrator_ack', execute: async () => {
    entered(); await new Promise<void>(resolve => { resume = resolve })
    f.runtime.store.atomic(() => { f.runtime.store.set('test-stale-commit' as never, 'bad') }); return { committed: true }
  } })
  const pending = f.rpc(owner, 'tool', { name: 'orchestrator_ack', args: {} })
  await waiting
  if (revoke === 'cancel') {
    f.adapter.agent(owner).cancel(undefined, { keepInbox: true })
    expect(await (await pending).json()).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('cancelled') }] })
  }
  else if (revoke === 'generation') { const binding = f.adapter.binding(owner); f.adapter.state.put('binding', owner, { ...binding, generation: binding.generation + 1 }) }
  else f.runtime.engine.stopTicket(ticket.id)
  resume()
  if (revoke !== 'cancel') expect(await (await pending).json()).toHaveProperty('isError', true)
  expect(f.runtime.store.get('test-stale-commit' as never)).toBeUndefined()
})
it('keeps a child registered while its real shell continues after turn idle, and stops descendants on human handoff', async () => {
  const f = await open(), { owner } = await f.acceptedTicket(), parent = f.adapter.binding(owner)
  await f.adapter.createChild(parent, { prompt: 'Isolated child task' })
  const child = f.adapter.children(owner)[0]!
  f.daemon.status(child.agentId, 'running')
  await vi.waitFor(() => expect(f.adapter.state.list('execution').find(row => row.childAlias === child.id)?.state).toBe('running'))
  const shell = await (await f.rpc(child.id, 'tool', { name: 'superagent_shell', args: { command: 'sleep 30', run_in_background: true } })).json() as { content: { text: string }[] }
  const job = JSON.parse(shell.content[0]!.text)
  expect(job.status).toBe('running')
  f.daemon.status(child.agentId, 'idle')
  await f.adapter.reconcile()
  await vi.waitFor(() => expect(f.adapter.agent(child.id).status).toBe('idle'))
  expect(f.adapter.state.list('execution').find(row => row.childAlias === child.id)?.state).toBe('running')
  expect(await f.adapter.authorize(child, 'orchestrator_route', { role: 'orchestrator' })).toBeTruthy()
  const retained = await (await f.rpc(owner, 'tool', { name: 'superagent_shell', args: { command: 'sleep 30', run_in_background: true } })).json() as { content: { text: string }[] }
  const retainedJob = JSON.parse(retained.content[0]!.text)
  const report = await (await f.rpc(owner, 'tool', { name: 'orchestrator_report', args: { state: 'blocked', summary: 'Need a human', human_action: 'Continue?' } })).json()
  expect(report).not.toHaveProperty('isError')
  f.daemon.status(parent.agentId, 'idle')
  await vi.waitFor(() => expect(f.adapter.binding(owner).handedBack).toBe(true))
  await vi.waitFor(() => expect(f.adapter.binding(child.id).closed).toBe(true))
  expect(f.adapter.state.get('execution', retainedJob.job_id)).toMatchObject({ state: 'running', handedBack: true, generation: parent.generation })
  expect(f.runtime.executor.activeCount()).toBe(0)
  expect(f.daemon.archived).toContain(child.agentId)
})
it('allows an authorized ready report to end its own ticket and commit the report and relay atomically', async () => {
  const f = await open(), { ticket, owner } = await f.acceptedTicket()
  const result = await (await f.rpc(owner, 'tool', { name: 'orchestrator_report', args: { state: 'ready', summary: 'Completed without a pull request' } })).json()
  expect(result).not.toHaveProperty('isError')
  const current = f.runtime.store.tickets.get(ticket.id)!
  expect(current.ended).toBeTruthy(); expect(current.assignments.at(-1)?.report).toMatchObject({ state: 'ready', summary: 'Completed without a pull request' })
  expect(await f.adapter.authorize(f.adapter.binding(owner), 'read', {})).toBeTruthy()
  await f.runtime.idle()
  expect(f.adapter.state.list('delivery', f.runtime.masterId).some(row => row.body.includes('Completed without a pull request'))).toBe(true)
})

it('switches the idle main profile across providers and uses the worker selection only for newly created workers', async () => {
  const f = await open({ instanceId: 'project-a' }), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const worker = await f.acceptedTicket()
  const firstWorker = f.adapter.binding(worker.owner)
  f.daemon.status(original.agentId, 'running')
  const settings = f.runtime.store.settings()
  await f.runtime.settings.save('eval', { ...settings.eval, model: executorProfile }, f.runtime.store.blockRevision('eval'), 'panel')
  await f.runtime.settings.save('executor', { ...settings.executor, model: assessorProfile }, f.runtime.store.blockRevision('executor'), 'panel')
  await f.adapter.reconcile()
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  const archive = f.daemon.client.archiveAgent
  const archived = vi.spyOn(f.daemon.client, 'archiveAgent').mockImplementation(async id => {
    const replacementId = f.daemon.creates.at(-1)?.agentId
    expect(replacementId).not.toBe(id)
    expect(f.daemon.snapshots.get(replacementId!)?.provider).toBe('codex')
    await archive(id)
    return { archivedAt: f.daemon.snapshots.get(id)!.archivedAt! }
  })
  const cancel = vi.spyOn(f.daemon.client, 'cancelAgent')
  f.daemon.status(original.agentId, 'idle')
  await f.adapter.reconcile()
  const current = f.adapter.binding(owner)
  expect(current.agentId).not.toBe(original.agentId)
  expect(current).toMatchObject({ provider: 'codex', profile: executorProfile })
  expect(f.daemon.archived).toEqual([original.agentId])
  expect(cancel).toHaveBeenCalledWith(original.agentId)
  expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(archived.mock.invocationCallOrder[0]!)
  expect(f.daemon.creates.at(-1)).toMatchObject({ provider: 'codex', model: executorProfile.model, title: '[project-a] dsh-superagent orchestrator',
    modeId: 'full-access', thinkingOptionId: 'medium', featureValues: { reasoning: true } })
  expect(f.adapter.binding(worker.owner)).toMatchObject({ agentId: firstWorker.agentId, provider: 'codex' })
  const secondWorker = await f.acceptedTicket()
  expect(f.adapter.binding(secondWorker.owner)).toMatchObject({ provider: 'pi', profile: assessorProfile })
  expect(f.daemon.creates.at(-1)).not.toHaveProperty('modeId')
  const { tools } = await (await f.rpc(secondWorker.owner, 'tools', {})).json() as { tools: { name: string }[] }
  expect(tools.filter(tool => tool.name.startsWith('orchestrator_'))).toHaveLength(6)
})

it('resolves the latest Profile parameters for new workers and reuses the launch cache for thirty minutes', async () => {
  const f = await open(), first = await f.acceptedTicket()
  expect(f.adapter.binding(first.owner)).toMatchObject({ profile: executorProfile })
  f.daemon.profiles = f.daemon.profiles.map(profile => profile.profileId === executorProfile.profileId
    ? { ...profile, model: 'example-codex-v2', thinkingOptionId: 'low' } : profile)
  const cached = await f.acceptedTicket()
  expect(f.adapter.binding(cached.owner)).toMatchObject({ profile: executorProfile })
  const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + 30 * 60 * 1000 + 1)
  try {
    const refreshed = await f.acceptedTicket()
    expect(f.adapter.binding(refreshed.owner)).toMatchObject({ profile: { ...executorProfile, model: 'example-codex-v2', thinkingOptionId: 'low' } })
    expect(f.daemon.creates.at(-1)).toMatchObject({ provider: 'codex', model: 'example-codex-v2', thinkingOptionId: 'low' })
  } finally { clock.mockRestore() }
  expect(f.adapter.binding(first.owner)).toMatchObject({ profile: executorProfile })
  expect(f.adapter.binding(cached.owner)).toMatchObject({ profile: executorProfile })
})

it('preserves the working Codex binding when Pi creation fails and recovers when Codex is saved again', async () => {
  const f = await open(), owner = f.runtime.masterId
  const save = (model: typeof assessorProfile) => f.runtime.settings.save('eval', { ...f.runtime.store.settings().eval, model },
    f.runtime.store.blockRevision('eval'), 'panel')
  await save(executorProfile)
  await vi.waitFor(() => expect(f.adapter.binding(owner).profile).toEqual(executorProfile))
  await vi.waitFor(() => expect(f.runtime.health.runtime?.state).toBe('ready'))
  const original = f.adapter.binding(owner), archive = vi.spyOn(f.daemon.client, 'archiveAgent'), cancel = vi.spyOn(f.daemon.client, 'cancelAgent')
  const create = f.daemon.client.createAgent
  vi.spyOn(f.daemon.client, 'createAgent').mockImplementation(input =>
    input.provider === 'pi' ? Promise.reject(new Error('Injected Pi creation failure')) : create(input))

  await save(assessorProfile)
  await vi.waitFor(() => expect(f.runtime.health.runtime).toMatchObject({ state: 'error', detail: expect.stringContaining(assessorProfile.name) }))
  await f.runtime.pump()
  expect(f.runtime.health.runtime?.state).toBe('error')
  expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
  expect(f.adapter.link(owner)?.agentId).toBe(original.agentId)
  expect(cancel).not.toHaveBeenCalledWith(original.agentId)
  expect(archive).not.toHaveBeenCalledWith(original.agentId)
  expect((await f.rpc(owner, 'tools', {})).status).toBe(200)

  await save(executorProfile)
  await vi.waitFor(() => expect(f.runtime.health.runtime).toMatchObject({ state: 'ready' }))
  expect(f.adapter.binding(owner)).toMatchObject({ agentId: original.agentId, createdRemote: true, profile: executorProfile })
  expect(f.daemon.creates).toHaveLength(2)
  await f.adapter.agent(owner).steer({ id: 'profile-recovered', role: 'user', content: [{ type: 'text', text: 'Main session is usable' }],
    source: { kind: 'dsh-superagent', form: 'relay' } })
  expect(f.daemon.sent.at(-1)?.agentId).toBe(original.agentId)
})

it('keeps the current session when the selected Profile changes again during remote creation', async () => {
  const f = await open(), owner = f.runtime.masterId, original = f.adapter.binding(owner)
  const release = deferred(), create = f.daemon.client.createAgent
  const creating = vi.spyOn(f.daemon.client, 'createAgent').mockImplementation(async input => {
    await release.promise
    return create(input)
  })
  const save = (model: typeof assessorProfile) => f.runtime.settings.save('eval', { ...f.runtime.store.settings().eval, model },
    f.runtime.store.blockRevision('eval'), 'panel')
  try {
    await save(executorProfile)
    await vi.waitFor(() => expect(creating).toHaveBeenCalledOnce())
    expect(f.adapter.binding(owner).agentId).toBe(original.agentId)
    expect(f.daemon.archived).toEqual([])
    const reverting = track(save(assessorProfile))
    await vi.waitFor(() => expect(reverting.settled).toBe(true))
    await reverting.promise
  } finally { release.resolve() }

  await vi.waitFor(() => expect(f.daemon.archived).toEqual([f.daemon.creates[1]?.agentId]))
  expect(f.adapter.binding(owner)).toMatchObject({ agentId: original.agentId, profile: assessorProfile })
  expect(f.runtime.health.runtime?.state).toBe('ready')
})

it('checks historical pages beyond the daemon dedup window after a lost local receipt', async () => {
  let fail = true
  const f = await open({ afterRemoteSend: () => { if (fail) { fail = false; throw new Error('Lost local commit') } } }), owner = f.runtime.masterId
  const message = { id: 'older-message', role: 'user' as const, content: [{ type: 'text' as const, text: 'Historical unique input' }], source: { kind: 'dsh-superagent' } }
  await expect(f.adapter.agent(owner).steer(message)).rejects.toThrow('Lost local commit')
  const history = f.daemon.history.get(f.adapter.binding(owner).agentId)!
  for (let i = 0; i < 600; i++) history.push({ seqStart: history.length + 1, seqEnd: history.length + 1, item: { type: 'assistant_message', text: 'Later context' } })
  await f.adapter.agent(owner).steer(message)
  expect(f.daemon.sent.filter(row => row.text.includes('Historical unique input'))).toHaveLength(1)
  const transcript = await f.adapter.context.sessionController.inspect(owner)
  expect(transcript.events.filter(event => event.type === 'assistant/message')).toHaveLength(600)
})
it('drains nested descendants once each without racing two archives of the same child', async () => {
  const f = await open(), { owner } = await f.acceptedTicket()
  await f.adapter.createChild(f.adapter.binding(owner), { prompt: 'Child acceptance' })
  const child = f.adapter.children(owner)[0]!
  await f.adapter.createChild(child, { prompt: 'Grandchild acceptance' })
  const descendants = f.adapter.children(owner)
  const service = f.adapter.context.get('subagents') as { drainDescendants(parents: { id: string }[]): Promise<void> }
  await Promise.all([service.drainDescendants([{ id: owner }]), service.drainDescendants([{ id: owner }])])
  for (const descendant of descendants) {
    expect(f.adapter.binding(descendant.id).closed).toBe(true)
    expect(f.daemon.archived.filter(id => id === descendant.agentId)).toHaveLength(1)
  }
})
