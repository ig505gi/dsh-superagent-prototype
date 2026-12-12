/** An injected daemon transport with real application sessions, private HTTP guards, and persistent SQLite ledgers. */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { vi } from 'vitest'
import { PaseoRuntime, type PaseoOptions } from '../../src/runtime/paseo.ts'
import { Runtime } from '../../src/app/runtime.ts'
import { Setup } from '../../src/app/setup.ts'
import { Store } from '../../src/app/store.ts'
import { SettingsSchema, type RoleModel } from '../../src/policy.ts'
import { feishuKind } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import { loadConfig, type StandaloneConfig } from '../../src/server/config.ts'
import { testDeployment, testMachine } from './deployment.ts'
import { feishu, MEMBER, CHAT } from './host.ts'
import type { Binding } from '../../src/runtime/state.ts'

type Client = NonNullable<PaseoOptions['client']>
type Snapshot = Awaited<ReturnType<Client['createAgent']>>
type Project = Awaited<ReturnType<Client['listProjects']>>['projects'][number]
type WorkspaceResponse = Awaited<ReturnType<Client['createWorkspace']>>
type Workspace = NonNullable<WorkspaceResponse['workspace']>
type WorkspaceInput = Parameters<Client['createWorkspace']>[0]
type WorkspaceRecord = Workspace & { archivedAt?: string }
const creationFingerprint = (intent: object) => JSON.stringify(intent, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)
export const assessorProfile: RoleModel = { profileId: 'eval-example', name: 'Assessor', provider: 'pi', model: 'example-pi', thinkingOptionId: 'high' }
export const executorProfile: RoleModel = { profileId: 'worker-example', name: 'Executor', provider: 'codex', model: 'example-codex',
  modeId: 'full-access', thinkingOptionId: 'medium', featureValues: { reasoning: true } }
/** Controlled daemon simulator. It never calls a model; production loopback endpoints still authenticate every request. */
export class TestDaemon {
  readonly snapshots: Map<string, Snapshot> = new Map()
  readonly history = new Map<string, { seqStart: number; seqEnd: number; item: Record<string, unknown> }[]>()
  readonly creates: Parameters<Client['createAgent']>[0][] = []
  readonly workspaceCreates: WorkspaceInput[] = []
  readonly projects = new Map<string, Project & { archivedAt?: string }>()
  readonly workspaces = new Map<string, WorkspaceRecord>()
  readonly workspaceTitles = new Map<string, string | null>()
  readonly sent: { agentId: string; text: string; messageId: string; images?: { data: string; mimeType: string }[] }[] = []
  readonly archived: string[] = []
  profiles = [assessorProfile, executorProfile]
  providers = [{ provider: 'pi', available: true }, { provider: 'codex', available: true }]
  exposeInput = true
  timelineEpoch = 'epoch'
  private epoch = 0
  private workspaceSequence = 0
  private readonly workspaceReceipts = new Map<string, { fingerprint: string; workspace: Workspace }>()
  private readonly agentReceipts = new Map<string, { fingerprint: string; agent?: Snapshot }>()
  private readonly raw = new Set<(message: unknown) => void>()
  private readonly listeners = new Set<(event: unknown) => void>()
  private timestamp() { return new Date(1_800_000_000_000 + this.epoch++).toISOString() }
  addProject(projectId: string, rootPath = '/fixture/project'): Project {
    const project: Project = { projectId, projectRootPath: resolve(rootPath), projectDisplayName: basename(rootPath), projectKind: 'git' }
    this.projects.set(projectId, project)
    return project
  }
  private directoryProject(path: string): Project & { archivedAt?: string } {
    const cwd = resolve(path)
    return [...this.projects.values()].find(project => !project.archivedAt && project.projectRootPath === cwd)
      ?? this.addProject(`prj_legacy_${this.projects.size}`, cwd)
  }
  archiveProject(projectId: string, deleteAgents = false): void {
    const project = this.projects.get(projectId)!
    project.archivedAt = this.timestamp()
    for (const workspace of this.workspaces.values()) if (workspace.projectId === projectId) {
      workspace.archivedAt = project.archivedAt
      for (const snapshot of this.snapshots.values()) if (snapshot.workspaceId === workspace.id) {
        if (deleteAgents) this.snapshots.delete(snapshot.id)
        else this.snapshots.set(snapshot.id, { ...snapshot, archivedAt: project.archivedAt, status: 'closed', updatedAt: this.timestamp() })
      }
    }
  }
  private makeWorkspace(project: Project, cwd: string, id: string, title?: string | null): Workspace {
    const workspace: Workspace = { id, projectId: project.projectId, projectDisplayName: project.projectDisplayName,
      projectRootPath: project.projectRootPath, projectKind: project.projectKind, workspaceDirectory: resolve(cwd), workspaceKind: 'checkout',
      name: title || basename(cwd), title: title || null, archivingAt: null, status: 'done', statusEnteredAt: null, activityAt: null, scripts: [] }
    this.workspaces.set(id, workspace)
    return workspace
  }
  private activeWorkspace(workspace: WorkspaceRecord): boolean {
    const project = this.projects.get(workspace.projectId)
    return !!project && !project.archivedAt && !workspace.archivedAt
  }
  readonly client = {
    isConnected: true,
    connect: async () => { for (const cb of this.raw) cb({ type: 'status', payload: { status: 'server_info', serverId: 'srv_test' } }) },
    close: async () => {},
    subscribeRawMessages: (cb: (value: unknown) => void) => { this.raw.add(cb); return () => { this.raw.delete(cb) } },
    subscribe: (cb: (value: unknown) => void) => { this.listeners.add(cb); return () => { this.listeners.delete(cb) } },
    listProjects: async (): Promise<Awaited<ReturnType<Client['listProjects']>>> => ({ requestId: 'projects',
      projects: [...this.projects.values()].filter(project => !project.archivedAt).map(({ archivedAt: _archivedAt, ...project }) => project) }),
    fetchWorkspaces: async (options?: Parameters<Client['fetchWorkspaces']>[0]) => {
      const { filter, page } = options ?? {}
      const entries = [...this.workspaces.values()].filter(workspace => this.activeWorkspace(workspace)
        && (!filter?.projectId || workspace.projectId === filter.projectId)
        && (!filter?.query || [workspace.id, workspace.projectId, workspace.name].some(value => value.toLowerCase().includes(filter.query!.toLowerCase()))))
        .map(({ archivedAt: _archivedAt, ...workspace }) => workspace)
      const offset = Number(page?.cursor ?? 0), limit = page?.limit ?? 200
      const hasMore = offset + limit < entries.length
      return { requestId: 'workspaces', entries: entries.slice(offset, offset + limit), emptyProjects: [], pageInfo: { hasMore,
        nextCursor: hasMore ? String(offset + limit) : null, prevCursor: page?.cursor ?? null } }
    },
    createWorkspace: async (input: WorkspaceInput): Promise<WorkspaceResponse> => {
      this.workspaceCreates.push(input)
      const response = (workspace: Workspace | null, error: string | null = null, errorCode?: string): WorkspaceResponse => ({
        requestId: input.requestId ?? 'workspace', workspace, error, errorCode, setupTerminalId: null })
      const { requestId: _requestId, onEvent: _onEvent, idempotencyKey, ...intent } = input
      const fingerprint = creationFingerprint(intent)
      const previous = idempotencyKey && this.workspaceReceipts.get(idempotencyKey)
      if (previous) {
        if (previous.fingerprint !== fingerprint) return response(null, 'workspace_request_key_conflict')
        if (!this.workspaces.has(previous.workspace.id)) return response(null, 'Previously created workspace no longer exists')
        return response(structuredClone(previous.workspace))
      }
      if (input.source.kind !== 'directory') throw new Error('Fixture supports directory workspace creation only')
      const project = input.source.projectId ? this.projects.get(input.source.projectId) : this.directoryProject(input.source.path)
      if (!project) return response(null, `Unknown project: ${input.source.projectId}`, 'unknown_project')
      if (project.archivedAt) return response(null, `Archived project: ${project.projectId}`, 'archived_project')
      const id = `wks_${(++this.workspaceSequence).toString(16).padStart(16, '0')}`
      const workspace = this.makeWorkspace(project, input.source.path, id, input.title)
      if (idempotencyKey) this.workspaceReceipts.set(idempotencyKey, { fingerprint, workspace: structuredClone(workspace) })
      return response(workspace)
    },
    createAgent: async (input: Parameters<Client['createAgent']>[0]) => {
      this.creates.push(input)
      const { requestId: _requestId, onEvent: _onEvent, idempotencyKey, ...intent } = input
      const fingerprint = creationFingerprint(intent)
      if (idempotencyKey) {
        const receipt = this.agentReceipts.get(idempotencyKey)
        if (receipt && receipt.fingerprint !== fingerprint) throw new Error('agent_request_key_conflict')
        if (receipt?.agent) {
          if (!this.snapshots.has(receipt.agent.id)) throw new Error('Previously created agent no longer exists')
          return structuredClone(receipt.agent)
        }
        this.agentReceipts.set(idempotencyKey, { fingerprint })
      }
      const complete = (agent: Snapshot) => {
        if (idempotencyKey) this.agentReceipts.set(idempotencyKey, { fingerprint, agent: structuredClone(agent) })
        return agent
      }
      const caller = input.callerAgentId ? this.snapshots.get(input.callerAgentId) : undefined
      if (input.callerAgentId && (!caller || caller.archivedAt)) throw new Error('Caller agent not found')
      const workspaceId = input.workspaceId ?? caller?.workspaceId
      let workspace = workspaceId ? this.workspaces.get(workspaceId) : undefined
      if (workspaceId && (!workspace || !this.activeWorkspace(workspace))) throw new Error(`Workspace ${workspaceId} not found`)
      const previous = this.snapshots.get(input.agentId!)
      if (previous) {
        if (workspaceId && previous.workspaceId !== workspaceId) throw new Error('agent_request_key_conflict')
        return complete(previous)
      }
      if (!workspace) {
        const cwd = resolve(input.cwd!)
        const project = this.directoryProject(cwd)
        workspace = this.makeWorkspace(project, cwd, `workspace-${input.agentId}`, input.title)
      }
      const snapshot = { id: input.agentId, provider: input.provider, model: input.model ?? null, thinkingOptionId: input.thinkingOptionId,
        currentModeId: input.modeId ?? null, title: input.title, cwd: workspace.workspaceDirectory,
        workspaceId: workspace.id, persistence: { sessionId: `native-${input.agentId}` }, status: 'idle', updatedAt: this.timestamp() } as Snapshot
      this.snapshots.set(snapshot.id, snapshot); this.history.set(snapshot.id, []); return complete(snapshot)
    },
    fetchAgent: async (id: string) => this.snapshots.has(id) ? { agent: this.snapshots.get(id) } : null,
    fetchAgentTimeline: async (id: string, options: { limit?: number; cursor?: { seq: number } } = {}) => {
      const entries = this.history.get(id) ?? [], before = options.cursor?.seq ?? Infinity, filtered = entries.filter(row => row.seqStart < before)
      const page = filtered.slice(-(options.limit ?? 500))
      return { agentId: id, agent: this.snapshots.get(id), entries: page, epoch: this.timelineEpoch, hasOlder: filtered.length > page.length,
        startCursor: page[0] ? { epoch: this.timelineEpoch, seq: page[0].seqStart } : undefined }
    },
    sendAgentMessage: async (id: string, text: string, options: { messageId: string; images?: { data: string; mimeType: string }[] }) => {
      const history = this.history.get(id)!
      if (!this.sent.some(row => row.agentId === id && row.messageId === options.messageId)) {
        this.sent.push({ agentId: id, text, messageId: options.messageId, ...(options.images ? { images: options.images } : {}) })
        if (this.exposeInput) history.push({ seqStart: history.length + 1, seqEnd: history.length + 1, item: { type: 'user_message', clientMessageId: options.messageId, text } })
      }
      this.status(id, 'running', false); return { accepted: true }
    },
    cancelAgent: async (id: string) => { this.status(id, 'idle') },
    archiveAgent: async (id: string) => {
      this.archived.push(id)
      this.snapshots.set(id, { ...this.snapshots.get(id)!, archivedAt: this.timestamp() })
      this.status(id, 'closed')
    },
    updateAgent: async (id: string, { name }: { name: string }) => { this.snapshots.set(id, { ...this.snapshots.get(id)!, title: name }) },
    setWorkspaceTitle: async (id: string, title: string | null) => {
      this.workspaceTitles.set(id, title)
      const workspace = this.workspaces.get(id)
      if (workspace) this.workspaces.set(id, { ...workspace, title, name: title || basename(workspace.workspaceDirectory) })
      return { title }
    },
    getDaemonConfig: async () => ({ config: { agentProfiles: this.profiles.map(({ profileId, ...profile }) => ({ ...profile, id: profileId })) } }),
    listAvailableProviders: async () => ({ providers: this.providers }),
  } as unknown as Client
  status(id: string, status: string, publish = true): void {
    const snapshot = { ...this.snapshots.get(id)!, status, updatedAt: this.timestamp() } as Snapshot
    this.snapshots.set(id, snapshot)
    if (publish) for (const cb of this.listeners) cb({ type: 'agent_update', payload: { kind: 'upsert', agent: snapshot } })
  }
  append(id: string, item: Record<string, unknown>): void {
    const history = this.history.get(id)!
    const seq = (history.at(-1)?.seqEnd ?? 0) + 1
    history.push({ seqStart: seq, seqEnd: seq, item })
  }
  showInput(index: number): void {
    const { agentId, messageId, text } = this.sent[index]!
    this.append(agentId, { type: 'user_message', clientMessageId: messageId, text })
  }
}

export async function managedFixture({ instanceId, roleTitles, projectId, ...options }: PaseoOptions & { instanceId?: string; projectId?: string; roleTitles?: StandaloneConfig['paseo']['roleTitles'] } = {}, directory?: string, daemon = new TestDaemon()) {
  const root = directory ?? mkdtempSync(join(tmpdir(), 'superagent-runtime-'))
  vi.spyOn(Setup.prototype, 'run').mockResolvedValue(true)
  vi.spyOn(Setup.prototype, 'configured').mockReturnValue(true)
  vi.spyOn(Setup.prototype, 'deployment', 'get').mockImplementation(() => testDeployment({ stateDir: root }))
  if (!directory) {
    const seed = new Store(join(root, 'orchestrator.sqlite'))
    seed.saveSettings(SettingsSchema.parse({ ...seed.settings(), eval: { mode: 'auto', model: assessorProfile }, executor: { model: executorProfile },
      policy: { sources: { feishu: { allowed: [{ id: MEMBER }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } } })); seed.close()
  }
  const adapter = new PaseoRuntime(loadConfig({ stateDir: root, instanceId, paseo: { roleTitles, projectId } }), { client: daemon.client, ...options })
  await adapter.ready
  const runtime = new Runtime(adapter.context, testMachine({ stateDir: root }), () => {})
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  await runtime.ready
  const rpc = async (owner: string, path: string, body: unknown, method = 'POST') => {
    const binding = adapter.binding(owner), controls = JSON.parse(readFileSync(binding.file, 'utf8'))
    return fetch(`${controls.endpoint}/${path}`, { method, headers: { authorization: `Bearer ${controls.capability}` },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) })
  }
  const sync = (owner: string) => adapter.context.sessionController.inspect(owner)
  const acceptedTicket = async () => {
    const trigger = feishu(`t${Date.now()}`, 'Please fix a regression')
    runtime.receive(trigger); await runtime.idle()
    const result = await rpc(runtime.masterId, 'tool', { name: 'orchestrator_route', args: { decisions: [{ kind: 'accept', trigger_id: trigger.id,
      title: 'Fix regression', worktree_name: 'regression', acknowledgement: 'Received' }] } })
    const answer = JSON.stringify(await result.json()); if (answer.includes('isError')) throw new Error(answer)
    await runtime.idle()
    const ticket = runtime.store.tickets.list().find(ticket => ticket.origin.triggerId === trigger.id)!
    return { ticket, trigger, owner: `worker-${ticket.id}` }
  }
  const close = async () => { await runtime.stop(); await adapter.close() }
  return { root, adapter, runtime, daemon, rpc, sync, acceptedTicket, close }
}
export type ManagedFixture = Awaited<ReturnType<typeof managedFixture>>
export type { Binding }
