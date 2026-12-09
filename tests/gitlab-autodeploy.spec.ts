/** GitLab 9.0.2 API fixtures drive the actual Runtime, Source context, main tools and durable outbox. */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { key, latestAssignment, type OutboundMessage, type StoredImageRef, type TicketInput } from '../src/core/index.ts'
import { SETUP_FIELDS } from '../src/deployment.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV, type PendingDeploy } from '../src/kv.ts'
import { dingtalkKind, dingtalkTrigger } from '../src/sources/dingtalk.ts'
import { deliverySettings, deploySuccessText, pipelineForCommit, pipelineJobs, pollPendingDeploys } from '../src/sources/gitlab-deploy.ts'
import { apply as applyGitlab, gitlabKind, pollGitlab, pollMr, type GitlabConfig } from '../src/sources/gitlab.ts'
import type { GitlabMr } from '../src/sources/gitlab-mr.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { PermanentAttachmentError, type SourceChannelHost } from '../src/sources/kind.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const IID = 69, SOURCE = 'a'.repeat(40), NEXT = 'c'.repeat(40), MERGED = 'b'.repeat(40)
let sourceRef = 'agent/fix-regression'
const BRANCH = 'main', MR_PIPELINE = 11, MAIN_PIPELINE = 21, DEPLOY = 101
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXGkAAAAASUVORK5CYII=', 'base64')
const mr = (overrides: Partial<GitlabMr> = {}): GitlabMr => ({ iid: IID, title: '调整按钮', state: 'opened', web_url: `https://gitlab.example.com/acme/widgets/merge_requests/${IID}`,
  author: { username: 'agent-bot' }, source_branch: sourceRef, target_branch: BRANCH, source_project_id: 7, target_project_id: 7,
  sha: SOURCE, merge_status: 'can_be_merged', work_in_progress: false, ...overrides })
const pipeline = (id: number, ref: string, sha: string, status = 'success') => ({ id, ref, sha, status })
const job = (id: number, name: string, status = 'success', allow_failure = true) => ({ id, name, status, allow_failure })
const status = (id: number, name: string, sha: string, ref: string, allow_failure: boolean) => ({ id, name, sha, ref, allow_failure })
const change = (path = 'src/button.tsx', overrides: Record<string, unknown> = {}) => ({ old_path: path, new_path: path,
  diff: '@@ -1 +1 @@\n-old\n+new\n', new_file: false, renamed_file: false, deleted_file: false, ...overrides })
const version = (sha = SOURCE, real_size: string | number = '1', id = 20, overrides: Record<string, unknown> = {}) =>
  ({ id, head_commit_sha: sha, state: 'collected', real_size, ...overrides })
const record = () => h.runtime.store.get(KV.gitlab.pendingDeploy(IID))
const setRecord = (patch: Partial<PendingDeploy>) => h.runtime.store.set(KV.gitlab.pendingDeploy(IID), { ...record()!, ...patch })
const finalId = (sha = MERGED) => key('gitlab-deploy-final', String(IID), sha)

class Gitlab9 {
  mr = mr()
  head = MERGED
  sourceHead = SOURCE
  heads: string[] = []
  // Newest matching pipeline and latest same-name job need not occur on the first page.
  lists = new Map<string, unknown[][]>()
  changes: Record<string, unknown> = { sha: SOURCE, changes: [change()] }
  versions = [version(NEXT, '1', 1), version()]
  deploy = job(DEPLOY, 'deploy_test', 'manual')
  calls: { path: string; method: string; args: string[] }[] = []
  onReadMr?: () => GitlabMr
  onMerge?: () => unknown
  onPlay?: () => unknown
  onHead?: () => string
  onSourceHead?: () => string
  onReadJob?: () => ReturnType<typeof job>
  onListRead?: (path: string, page: number) => void
  constructor() {
    this.sourcePipelines()
    this.mainJobs()
    vi.mocked(Commands.prototype.run).mockImplementation(async (_cli, args) => {
      const endpoint = args[1]!, url = new URL(endpoint, 'https://gitlab.example.com/')
      expect(args.slice(0, 1)).toEqual(['api'])
      expect(args.slice(2, 4)).toEqual(['--hostname', 'gitlab.example.com'])
      const path = url.pathname.replace(/^\/projects\/acme%2Fwidgets\//, '')
      const method = args.includes('-X') ? args[args.indexOf('-X') + 1]! : 'GET'
      this.calls.push({ path, method, args })
      const list = this.lists.get(path) ?? (path === `merge_requests/${IID}/versions` ? [this.versions] : undefined)
      if (list) {
        expect(method).toBe('GET')
        expect(args).toContain('--include')
        expect([...url.searchParams.keys()]).toEqual(['per_page', 'page'])
        expect(url.searchParams.get('per_page')).toBe('100')
        const page = Number(url.searchParams.get('page'))
        this.onListRead?.(path, page)
        const body = list[page - 1] ?? []
        return `HTTP/1.1 200 OK\r\nX-NeXt-PaGe: ${page < list.length ? page + 1 : ''}\r\n\r\n${JSON.stringify(body)}`
      }
      if (path === `merge_requests/${IID}` && method === 'GET') return JSON.stringify(this.onReadMr?.() ?? this.mr)
      if (path === `merge_requests/${IID}/merge` && method === 'PUT') {
        expect(record()).toMatchObject({ state: 'merging', sourceHeadSha: this.mr.sha, mergeRequestedSha: this.mr.sha })
        expect(args.slice(4)).toEqual(['-X', 'PUT', '-f', `sha=${this.mr.sha}`, '-F', 'merge_when_pipeline_succeeds=false'])
        return JSON.stringify(this.onMerge ? this.onMerge() : this.merge())
      }
      if (path === `repository/branches/${BRANCH}`) return JSON.stringify({ commit: { id: this.onHead?.() ?? this.heads.shift() ?? this.head } })
      if (path === `repository/branches/${encodeURIComponent(this.mr.source_branch)}`) return JSON.stringify({ commit: { id: this.onSourceHead?.() ?? this.sourceHead } })
      if (path === `merge_requests/${IID}/changes`) return JSON.stringify(this.changes)
      if (path === `jobs/${DEPLOY}` && method === 'GET') return JSON.stringify(this.onReadJob?.() ?? this.deploy)
      if (path === `jobs/${DEPLOY}/play` && method === 'POST') {
        expect(record()).toMatchObject({ state: 'deploying', deployJobId: DEPLOY, decision: 'deploy' })
        expect(args.slice(4)).toEqual(['-X', 'POST'])
        if (this.onPlay) return JSON.stringify(this.onPlay())
        this.deploy.status = 'running'; return JSON.stringify(this.deploy)
      }
      throw new Error(`Unexpected GitLab API: ${method} ${path}`)
    })
  }
  sourcePipelines(sha = SOURCE) {
    this.sourceHead = sha
    this.lists.set('pipelines', [[pipeline(MAIN_PIPELINE, BRANCH, MERGED), pipeline(8, sourceRef, sha), pipeline(999, BRANCH, sha)], [pipeline(MR_PIPELINE, sourceRef, sha)]])
    this.lists.set(`pipelines/${MR_PIPELINE}/jobs`, [[job(1, 'verify_quick', 'failed'), job(2, 'verify_mr')], [job(3, 'verify_quick'), job(4, 'optional', 'failed', false)]])
    this.lists.set(`repository/commits/${sha}/statuses`, [[status(1, 'verify_quick', sha, sourceRef, false), status(2, 'verify_mr', sha, sourceRef, false)],
      [...Array.from({ length: 25 }, (_, n) => status(200 + n, 'irrelevant', NEXT, sourceRef, true)), status(3, 'verify_quick', sha, sourceRef, false), status(4, 'optional', sha, sourceRef, true)]])
  }
  mainJobs(verifyStatus = 'success', otherStatus = 'success') {
    this.lists.set(`pipelines/${MAIN_PIPELINE}/jobs`, [[job(98, 'verify', verifyStatus), job(99, 'other', otherStatus), job(100, 'deploy_test', 'failed')], [this.deploy]])
    this.lists.set(`repository/commits/${MERGED}/statuses`, [[status(98, 'verify', MERGED, BRANCH, false), status(99, 'other', MERGED, BRANCH, false)],
      [...Array.from({ length: 25 }, (_, i) => status(500 + i, 'old', SOURCE, sourceRef, true)), status(DEPLOY, 'deploy_test', MERGED, BRANCH, true)]])
  }
  merge() {
    this.mr = { ...this.mr, state: 'merged', merge_commit_sha: MERGED, merged_at: new Date(Date.now() + 1000).toISOString() }
    this.versions = [version(this.mr.sha!)]
    this.changes.sha = this.mr.sha
    return this.mr
  }
  writes() { return this.calls.filter(call => call.method !== 'GET') }
  reads(path: string) { return this.calls.filter(call => call.method === 'GET' && call.path === path) }
}
let h: Host, ctx: SourceContext, api: Gitlab9
const sent = vi.fn(async (_host: SourceChannelHost, _message: OutboundMessage) => 'sent' as const)
const messages = () => sent.mock.calls.map(([, message]) => message)
const notices = () => messages().filter(message => message.kind === 'notice')
const gates = () => h.relays(h.runtime.masterId).filter(item => item.kind === 'deploy_gate')
const config = (overrides: Partial<GitlabConfig>) => {
  const store = h.runtime.store, settings = store.settings(), gitlab = settings.sources.gitlab!
  store.saveSettings({ ...settings, sources: { ...settings.sources, gitlab: { ...gitlab, config: { ...gitlab.config, ...overrides } } } })
}
function disableGitlab() {
  const store = h.runtime.store, settings = store.settings(), gitlab = settings.sources.gitlab!
  store.saveSettings({ ...settings, sources: { ...settings.sources, gitlab: { ...gitlab, enabled: false } } })
}
beforeEach(async () => {
  sourceRef = 'agent/fix-regression'
  h = await startRuntime(undefined, 'gitlab')
  expect(h.runtime.deployment.forge.kind).toBe('gitlab')
  sent.mockReset().mockResolvedValue('sent')
  h.runtime.sources.register({ ...dingtalkKind, channel: { ...dingtalkKind.channel!, send: sent } })
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings,
    sources: { ...settings.sources, dingtalk: { enabled: true, config: { groups: [{ id: 'group' }] } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, dingtalk: { allowed: [{ id: 'alice' }] } } } })
  config({ autoMerge: true, autoDeploy: true, autoMergeJobs: 'verify_quick, verify_mr' })
  ctx = h.runtime.context(gitlabKind)
  api = new Gitlab9()
})
afterEach(async () => { await h.stop() })

async function bound(options: { state?: 'ready' | 'progress' | 'blocked'; image?: boolean; markAfter?: boolean } = {}) {
  const trigger = dingtalkTrigger({ msgId: 'request', conversationId: 'group', conversationType: '2', senderStaffId: 'alice', robotCode: 'bot',
    createAt: Date.now() - 1000, text: { content: '调整按钮文案' } })
  const { ticket, sessionId } = await h.acceptedTicket(trigger)
  sourceRef = `agent/${ticket.execution!.name}`
  api.mr.source_branch = sourceRef
  api.sourcePipelines()
  const args: Record<string, unknown> = { state: options.state ?? 'ready', summary: '按钮文案已调整', pr_number: IID }
  if (options.image) {
    const cwd = ticket.execution!.directory
    await Promise.all(['before.png', 'after.png'].map(path => writeFile(join(cwd, path), png)))
    args.screenshots = ['after.png', 'before.png']
    if (options.markAfter !== false) args.after_screenshot = 'after.png'
  }
  await h.runTool(sessionId, 'orchestrator_report', args)
  await h.runtime.idle()
  return { ticket: h.runtime.store.tickets.get(ticket.id)!, sessionId, trigger }
}
const pollOpen = () => pollMr(ctx, api.mr)
const pollPending = async () => { await pollPendingDeploys(ctx); await h.runtime.idle() }
const decide = (patch: Record<string, unknown> = {}) => h.runTool(h.runtime.masterId, 'orchestrator_deploy_decide', { mr_iid: IID, sha: MERGED, action: 'deploy', summary: '按钮文案已更新。', ...patch })
async function merged(options: Parameters<typeof bound>[0] = {}) {
  const ticket = await bound(options)
  api.merge()
  await pollOpen()
  expect(record()?.state).toBe('awaiting_pipeline')
  return ticket
}
async function gate(options: Parameters<typeof bound>[0] = {}) {
  const result = await merged(options)
  await pollPending()
  expect(record()).toMatchObject({ state: 'awaiting_decision', pipelineId: MAIN_PIPELINE, deployJobId: DEPLOY, sourceHeadSha: SOURCE, mergeCommitSha: MERGED })
  return result
}
async function played(options: Parameters<typeof bound>[0] = {}) {
  const result = await gate(options)
  expect(await decide()).toEqual({ status: 'recorded' })
  await pollPending()
  expect(record()?.state).toBe('deploying')
  return result
}

it('defaults to both delivery switches off without changing setup-sensitive fields or requiring new config keys', () => {
  const old = gitlabKind.schema.parse({ host: 'gitlab.example.com', project: 'acme/widgets', cli: 'glab', pollSeconds: 60 })
  expect(old).toEqual({ host: 'gitlab.example.com', project: 'acme/widgets', cli: 'glab', pollSeconds: 60 })
  expect(deliverySettings(old)).toMatchObject({ autoMerge: false, autoDeploy: false, quietUntilDeployed: false, deployBranch: 'main',
    deployVerifyJobs: ['verify'], deployJob: 'deploy_test', deployMaxFiles: 5, deployMaxLines: 200, deployDecisionSeconds: 300, deployWaitSeconds: 1800 })
  expect(SETUP_FIELDS.gitlab).toEqual(['host', 'project', 'cli'])
  expect(gitlabKind.fields.map(field => field.key)).toEqual(expect.arrayContaining(['autoMerge', 'autoMergeJobs', 'autoDeploy', 'quietUntilDeployed',
    'deployBranch', 'deployVerifyJobs', 'deployJob', 'deployMaxFiles', 'deployMaxLines', 'deployDecisionSeconds', 'deployWaitSeconds', 'deployForbiddenPatterns']))
  expect(deliverySettings({ ...old, autoDeploy: true }).quietUntilDeployed).toBe(true)
  expect(deliverySettings({ ...old, autoDeploy: true, quietUntilDeployed: false }).quietUntilDeployed).toBe(false)
})

it.each([
  ['按钮文案已更新', '修改完毕（!72），按钮文案已更新，部署成功。'],
  [' 按钮文案已更新。 ', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['修改完毕，按钮文案已更新！', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['改好了: 按钮文案已更新!.', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['修改完毕', '修改完毕（!72），部署成功。'],
  ['改好了。', '修改完毕（!72），部署成功。'],
  ['修改完毕。按钮文案已更新。', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['按钮文案已更新，', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['部署成功。', '修改完毕（!72），部署成功。'],
  ['改好了？', '修改完毕（!72），部署成功。'],
  ['按钮文案已更新，已部署成功。', '修改完毕（!72），按钮文案已更新，部署成功。'],
  ['', '修改完毕（!72），部署成功。'],
])('formats the final success notice for summary %j', (summary, expected) => {
  expect(deploySuccessText(72, summary)).toBe(expected)
})

it('finds the highest exact ref/SHA pipeline across pages, with a ten-page cap and no server-side filters', async () => {
  expect(await pipelineForCommit(ctx, sourceRef, SOURCE)).toEqual(pipeline(MR_PIPELINE, sourceRef, SOURCE))
  expect(api.reads('pipelines')).toHaveLength(2)
  api.lists.set('pipelines', Array.from({ length: 10 }, (_, index) => [pipeline(index + 1, sourceRef, SOURCE)]))
  api.calls.length = 0
  expect(await pipelineForCommit(ctx, sourceRef, SOURCE)).toEqual(pipeline(10, sourceRef, SOURCE))
  expect(api.reads('pipelines')).toHaveLength(10)
})

it.each(['descending', 'ascending'] as const)('rejects capped pipeline history in %s order even with an exact match', async order => {
  api.lists.set('pipelines', Array.from({ length: 11 }, (_, index) => [pipeline(order === 'descending' ? 11 - index : index + 1, sourceRef, SOURCE)]))
  await expect(pipelineForCommit(ctx, sourceRef, SOURCE)).rejects.toThrow('10-page limit')
  expect(api.reads('pipelines')).toHaveLength(10)
})

it('uses latest job retries and only exact status IDs on the same ref and SHA, with missing flags required', async () => {
  api.lists.set(`pipelines/${MR_PIPELINE}/jobs`, [[job(1, 'verify', 'failed'), job(6, 'fallback'), job(9, 'unknown')],
    [job(5, 'verify'), job(8, 'required'), job(10, 'wrong_ref'), job(11, 'wrong_sha'), job(12, 'optional')]])
  api.lists.set(`repository/commits/${SOURCE}/statuses`, [[...Array.from({ length: 30 }, (_, index) => status(900 + index, 'irrelevant', SOURCE, sourceRef, true)),
    status(5, 'verify', SOURCE, 'other', true), status(8, 'required', NEXT, sourceRef, true), status(90, 'fallback', SOURCE, sourceRef, false),
    status(10, 'wrong_ref', SOURCE, 'other', true), status(11, 'wrong_sha', NEXT, sourceRef, true)],
    [status(5, 'verify', SOURCE, sourceRef, false), status(700, 'verify', SOURCE, sourceRef, true), status(91, 'fallback', SOURCE, sourceRef, true),
      status(8, 'required', SOURCE, sourceRef, false), status(12, 'optional', SOURCE, sourceRef, true)]])
  const jobs = await pipelineJobs(ctx, pipeline(MR_PIPELINE, sourceRef, SOURCE))
  expect(jobs).toEqual(expect.arrayContaining([
    { id: 5, name: 'verify', status: 'success', allowFailure: false }, { id: 6, name: 'fallback', status: 'success', allowFailure: false },
    { id: 9, name: 'unknown', status: 'success', allowFailure: false }, { id: 8, name: 'required', status: 'success', allowFailure: false },
    { id: 10, name: 'wrong_ref', status: 'success', allowFailure: false }, { id: 11, name: 'wrong_sha', status: 'success', allowFailure: false },
    { id: 12, name: 'optional', status: 'success', allowFailure: true },
  ]))
  expect(jobs).toHaveLength(7)
  expect(api.reads(`repository/commits/${SOURCE}/statuses`)).toHaveLength(2)
})

it.each(['jobs', 'statuses'] as const)('fails closed on a truncated %s list even when the first pages look green', async resource => {
  await bound()
  const path = resource === 'jobs' ? `pipelines/${MR_PIPELINE}/jobs` : `repository/commits/${SOURCE}/statuses`
  const first = api.lists.get(path)!.flat()
  api.lists.set(path, [first, ...Array.from({ length: 20 }, () => [])])
  await expect(pollOpen()).rejects.toThrow('20-page limit')
  expect(api.reads(path)).toHaveLength(20)
  expect(api.writes()).toEqual([])
  expect(record()).toBeUndefined()
  // The same list is acceptable when page 20 really is its last page.
  api.lists.get(path)!.pop()
  await pollOpen()
  expect(api.writes()).toHaveLength(1)
})

describe('automatic merge', () => {
  it('persists merge intent, closes the ticket silently, and tracks test deploy independently of open tickets', async () => {
    const { ticket, trigger } = await bound({ image: true })
    const report = latestAssignment(ticket)?.report!, after = report.afterAttachment!
    expect(after.id).toBe(report.attachments![0]!.id)
    expect(after.id).not.toBe(report.attachments!.at(-1)!.id)
    expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ kind: 'acknowledgement', status: 'sent' })
    const result = () => h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'result', ticket_id: ticket.id, text: '已提交 MR。' })
    expect(await result()).toMatchObject({ status: 'refused' })
    api.onMerge = () => {
      expect(record()?.afterAttachment).toEqual(after)
      api.merge()
      // GitLab's successful response may omit merge_commit_sha; reread the MR.
      return { state: 'merged' }
    }
    await pollOpen(); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('merged')
    expect(h.runtime.store.tickets.open()).toHaveLength(0)
    expect(record()).toMatchObject({ state: 'awaiting_pipeline', mergeAttempts: 1, sourceHeadSha: SOURCE, mergeRequestedSha: SOURCE,
      mergeCommitSha: MERGED, afterAttachment: after, quietUntilDeployed: true })
    expect(api.reads(`merge_requests/${IID}`).length).toBeGreaterThanOrEqual(3)
    expect(notices()).toEqual([])
    expect(await result()).toMatchObject({ status: 'refused' })
    await pollGitlab(h.runtime.context(gitlabKind)); await h.runtime.idle()
    expect(gates()).toEqual([expect.objectContaining({ mr_iid: IID, sha: MERGED, origin_text: trigger.text, additions: 1, deletions: 1,
      files: [expect.objectContaining({ old_path: 'src/button.tsx', new_path: 'src/button.tsx' })], after_attachment_id: after.id })])
    expect(h.deliveries.mock.calls.filter(([call]) => call.text.includes('"kind":"deploy_gate"')).map(([call]) => call.id)).toHaveLength(1)
    await pollPending()
    expect(gates()).toHaveLength(1)
    expect(await decide()).toEqual({ status: 'recorded' })
    const before = api.reads(`repository/branches/${BRANCH}`).length
    await pollPending()
    expect(api.reads(`repository/branches/${BRANCH}`).length - before).toBe(2)
    expect(api.writes().map(call => call.path)).toEqual([`merge_requests/${IID}/merge`, `jobs/${DEPLOY}/play`])
    api.deploy.status = 'success'; api.calls.length = 0
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('reported')
    expect(api.calls.map(call => call.path)).toEqual([`jobs/${DEPLOY}`])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), kind: 'notice', channel: trigger.channel,
      text: `修改完毕（!${IID}），按钮文案已更新，部署成功。`, attachments: [after] })])
    expect(notices()[0]).not.toHaveProperty('ticketId')
    expect(notices()[0]?.text).not.toMatch(/https?:\/\/|\r|\n|回复工单/)
    expect(h.runtime.store.receipts.get(finalId())).toMatchObject({ status: 'sent', attachments: [after] })
    expect((await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).deployments).toEqual([
      { mr_iid: IID, sha: MERGED, action: 'deploy', state: 'reported' },
    ])
    await pollPending()
    expect(notices()).toHaveLength(1)
  })

  it.each([
    { draft: true }, { work_in_progress: true }, { title: 'Draft: change' }, { title: 'WIP: change' }, { source_project_id: 8 },
    { target_branch: 'develop' }, { has_conflicts: true }, { merge_status: 'unchecked', has_conflicts: true },
    { merge_status: 'cannot_be_merged' }, { merge_status: 'cannot_be_merged_recheck' },
    { merge_status: 'unchecked', detailed_merge_status: 'checking' }, { detailed_merge_status: 'conflict' },
  ])('waits or refuses to merge an ineligible MR (%j)', async overrides => {
    await bound(); api.mr = { ...api.mr, ...overrides }
    await pollOpen()
    expect(api.writes()).toEqual([])
    expect(record()).toBeUndefined()
    expect(notices()).toEqual([])
  })

  it.each([undefined, 'mergeable'])('lets the GitLab 9.0.2 merge endpoint evaluate unchecked MRs (detailed status %s)', async detailed => {
    await bound(); api.mr.merge_status = 'unchecked'; api.mr.detailed_merge_status = detailed
    await pollOpen()
    expect(api.writes()).toEqual([expect.objectContaining({ method: 'PUT', path: `merge_requests/${IID}/merge` })])
    expect(record()?.state).toBe('awaiting_pipeline')
  })

  it('waits for the MR cache and CI to catch up when the real source HEAD has advanced', async () => {
    await bound(); api.mr.merge_status = 'unchecked'; api.sourceHead = NEXT
    await pollOpen()
    expect(api.reads(`repository/branches/${encodeURIComponent(sourceRef)}`)).toHaveLength(1)
    expect(api.writes()).toEqual([])
    expect(record()).toMatchObject({ state: 'merging', mergeAttempts: 0 })
    expect(record()?.mergeRequestedSha).toBeUndefined()
    // A refreshed MR without a green pipeline for the new HEAD is still ineligible.
    api.mr.sha = NEXT
    await pollOpen()
    expect(api.writes()).toEqual([])
    api.sourcePipelines(NEXT)
    await pollOpen()
    expect(api.writes().map(call => call.args.find(arg => arg.startsWith('sha=')))).toEqual([`sha=${NEXT}`])
    expect(record()).toMatchObject({ sourceHeadSha: NEXT, state: 'awaiting_pipeline', mergeAttempts: 1 })
  })

  it('releases an unattempted merge intent if the independent source HEAD read fails', async () => {
    await bound(); api.onSourceHead = () => { throw new Error('branch unavailable') }
    await expect(pollOpen()).rejects.toThrow('branch unavailable')
    expect(record()?.mergeRequestedSha).toBeUndefined()
    expect(record()?.mergeAttempts).toBe(0)
    expect(api.writes()).toEqual([])
    api.onSourceHead = undefined
    await pollOpen()
    expect(api.writes()).toHaveLength(1)
  })

  it.each(['progress', 'blocked'] as const)('does not merge when latest report is %s', async state => {
    await bound({ state }); await pollOpen()
    expect(api.writes()).toEqual([])
  })
  it('does not merge a ready ticket with a pending question, or a context-only follow', async () => {
    const { ticket } = await bound()
    h.runtime.store.tickets.save({ ...ticket, attention: { id: 'question', question: '待确认' } })
    await pollOpen()
    h.runtime.store.tickets.save({ ...ticket, follows: ticket.follows!.map(follow => ({ ...follow, own: false })) })
    await pollOpen()
    expect(api.writes()).toEqual([])
  })

  it.each(['new input', 'undelivered input', 'unread input', 'read after report', 'legacy delivery after report'] as const)(
    'blocks an old ready report while a human has a %s', async kind => {
      const { ticket } = await bound(), at = Date.parse(latestAssignment(ticket)!.report!.at)
      const before = new Date(at - 1000).toISOString(), after = new Date(at + 1000).toISOString()
      const input: TicketInput = { id: 'follow-up', kind: 'trigger', triggerId: 'human', human: true, at: before, readAt: before }
      if (kind === 'new input') { input.at = after; input.readAt = after }
      if (kind === 'undelivered input') { ticket.undelivered.push(input.id); delete input.readAt }
      if (kind === 'unread input') input.readAt = null
      if (kind === 'read after report') input.readAt = after
      if (kind === 'legacy delivery after report') { delete input.readAt; input.deliveredAt = after }
      h.runtime.store.tickets.save({ ...ticket, inputs: [...ticket.inputs, input] })
      await pollOpen()
      expect(api.writes()).toEqual([])
      expect(record()).toBeUndefined()
    })

  it('rechecks a human follow-up arriving during the last source HEAD read and waits for a fresh worker report', async () => {
    const { ticket, sessionId, trigger } = await bound()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const at = Date.parse(latestAssignment(ticket)!.report!.at)
      vi.setSystemTime(at + 1000)
      const followup = dingtalkTrigger({ msgId: 'follow-up', conversationId: 'group', conversationType: '2', senderStaffId: 'alice', robotCode: 'bot',
        createAt: Date.now(), text: { content: '请再调整一下颜色' } }, trigger.threads[0])
      api.onSourceHead = () => { h.runtime.receive(followup); return SOURCE }
      await pollOpen(); await h.runtime.idle()
      expect(api.writes()).toEqual([])
      expect(record()?.mergeRequestedSha).toBeUndefined()
      expect(h.runtime.store.tickets.get(ticket.id)?.inputs).toContainEqual(expect.objectContaining({ triggerId: followup.id, human: true, readAt: null }))
      api.onSourceHead = undefined
      // Even reporting ready before reading a queued input cannot authorize a merge.
      vi.setSystemTime(at + 2000)
      await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '旧报告' })
      await pollOpen()
      expect(api.writes()).toEqual([])
      vi.setSystemTime(at + 3000); h.step(sessionId)
      await pollOpen()
      expect(api.writes()).toEqual([])
      vi.setSystemTime(at + 4000)
      await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '已处理追加要求' })
      await pollOpen()
      expect(api.writes()).toHaveLength(1)
      expect(record()?.state).toBe('awaiting_pipeline')
    } finally { vi.useRealTimers() }
  })

  it('accepts a ready report covering legacy human inputs and does not confuse a later CI event with a human request', async () => {
    const { ticket } = await bound(), at = Date.parse(latestAssignment(ticket)!.report!.at)
    const before = new Date(at - 1000).toISOString(), after = new Date(at + 1000).toISOString()
    h.runtime.store.tickets.save({ ...ticket, inputs: [{ id: 'legacy', kind: 'trigger', triggerId: 'human', human: true, at: before, deliveredAt: before },
      { id: 'ci', kind: 'trigger', triggerId: 'ci-trigger', at: after, readAt: null }], undelivered: ['ci'] })
    await pollOpen()
    expect(api.writes()).toHaveLength(1)
  })
  it('requires configured MR jobs to be green and required, including failures with unknown allow_failure', async () => {
    await bound()
    const path = `repository/commits/${SOURCE}/statuses`
    api.lists.set(path, [[status(2, 'verify_mr', SOURCE, sourceRef, true), status(3, 'verify_quick', SOURCE, sourceRef, false), status(4, 'optional', SOURCE, sourceRef, true)]])
    await pollOpen()
    expect(api.writes()).toEqual([])
    api.lists.set(path, [[status(2, 'verify_mr', SOURCE, sourceRef, false), status(3, 'verify_quick', SOURCE, sourceRef, false)]])
    await pollOpen()
    expect(api.writes()).toEqual([]) // optional's absent status is required, even though the job itself says allow_failure.
    api.lists.get(path)![0]!.push(status(500, 'optional', SOURCE, sourceRef, true))
    await pollOpen()
    expect(api.writes()).toEqual([]) // a different pipeline's same-name status cannot make job 4 optional.
    config({ autoMergeJobs: '' })
    api.lists.set(`pipelines/${MR_PIPELINE}/jobs`, [[job(2, 'verify_mr')]])
    api.lists.set(path, [[status(2, 'verify_mr', SOURCE, sourceRef, true)]])
    await pollOpen()
    expect(api.writes()).toEqual([]) // Empty required set cannot authorize merge.
    api.lists.set(path, [[status(2, 'verify_mr', SOURCE, sourceRef, false)]])
    await pollOpen()
    expect(api.writes()).toHaveLength(1)
  })
  it('does not use a green pipeline from another ref, SHA or a superseded pipeline', async () => {
    await bound()
    api.lists.set('pipelines', [[pipeline(10, sourceRef, SOURCE), pipeline(99, sourceRef, NEXT), pipeline(100, BRANCH, SOURCE), pipeline(11, sourceRef, SOURCE, 'running')]])
    await pollOpen()
    expect(api.writes()).toEqual([])
    api.mr.sha = NEXT
    api.lists.set('pipelines', [[pipeline(10, sourceRef, SOURCE), pipeline(99, BRANCH, NEXT)]])
    await pollOpen()
    expect(api.writes()).toEqual([])
  })
  it('rolls back a merge intent on a fresh-MR SHA change without using old CI green lights', async () => {
    await bound()
    api.onReadMr = () => { api.mr.sha = NEXT; return api.mr }
    await pollOpen()
    expect(api.writes()).toEqual([])
    expect(record()?.mergeRequestedSha).toBeUndefined()
    api.onReadMr = undefined
    api.sourcePipelines(NEXT)
    await pollOpen()
    expect(api.writes()[0]?.args).toContain(`sha=${NEXT}`)
    expect(record()).toMatchObject({ sourceHeadSha: NEXT, mergeCommitSha: MERGED })
  })
  it('clears a confirmed HTTP 409 intent and reevaluates the new SHA next round', async () => {
    await bound()
    api.onMerge = () => {
      api.onReadMr = () => { throw new Error('MR GET failed after HTTP 409') }
      throw new CliError('Conflict (HTTP 409)', 409)
    }
    await pollOpen()
    expect(record()).toMatchObject({ state: 'merging', mergeAttempts: 1, mergeConflictSha: SOURCE })
    expect(record()?.mergeRequestedSha).toBeUndefined()
    expect(api.writes()).toHaveLength(1)
    api.onReadMr = undefined
    await pollOpen() // The MR still reports the refused SHA.
    expect(api.writes()).toHaveLength(1)
    api.onMerge = undefined; api.mr.sha = NEXT; api.sourcePipelines(NEXT)
    await pollOpen()
    expect(api.writes().map(call => call.args.find(arg => arg.startsWith('sha=')))).toEqual([`sha=${SOURCE}`, `sha=${NEXT}`])
    expect(record()).toMatchObject({ state: 'awaiting_pipeline', sourceHeadSha: NEXT, mergeAttempts: 2 })
  })
  it.each([405, 406])('locks a failed merge with one handoff on HTTP %s', async code => {
    await bound(); api.mr.merge_status = 'unchecked'
    api.onMerge = () => {
      api.onReadMr = () => { throw new Error('MR GET failed after explicit refusal') }
      throw new CliError(`Refused (HTTP ${code})`, code)
    }
    await pollOpen(); await pollOpen(); await h.runtime.idle()
    expect(record()).toMatchObject({ state: 'failed', terminalReason: expect.stringContaining(String(code)) })
    expect(api.writes()).toHaveLength(1)
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(SOURCE), text: expect.stringContaining('手动'), kind: 'notice' })])
    expect(notices()[0]).not.toHaveProperty('ticketId')
  })
  it('limits confirmed 409 retries to three attempts and does not retry a terminal record', async () => {
    await bound(); api.onMerge = () => { throw new CliError('Conflict', 409) }
    for (const sha of [SOURCE, NEXT, 'd'.repeat(40), 'e'.repeat(40), 'f'.repeat(40)]) {
      api.mr.sha = sha; api.sourcePipelines(sha)
      await pollOpen()
    }
    await h.runtime.idle()
    expect(record()).toMatchObject({ state: 'failed', mergeAttempts: 3 })
    expect(api.writes()).toHaveLength(3)
    expect(notices()).toHaveLength(1)
  })
  it('does not repeat an uncertain PUT, reconciles a later merge, and times out an unresolved intent', async () => {
    await bound(); api.onMerge = () => { throw new Error('lost response') }
    await expect(pollOpen()).rejects.toThrow('lost response')
    expect(record()).toMatchObject({ state: 'merging', mergeRequestedSha: SOURCE })
    await pollOpen()
    expect(api.writes()).toHaveLength(1)
    setRecord({ mergeStartedAt: new Date(Date.now() - 181_000).toISOString() })
    await pollPending()
    expect(record()?.state).toBe('failed')
    expect(notices()).toHaveLength(1)
  })
  it('adopts a merge even if the PUT response was lost', async () => {
    await bound(); api.onMerge = () => { api.merge(); throw new Error('lost response') }
    await pollOpen()
    expect(record()?.state).toBe('awaiting_pipeline')
    expect(api.writes()).toHaveLength(1)
  })
  it('expires an unresolved merge across failing MR reads, without replaying the PUT', async () => {
    await bound(); api.onMerge = () => { throw new Error('lost response') }
    await expect(pollOpen()).rejects.toThrow('lost response')
    setRecord({ mergeStartedAt: new Date(Date.now() - 181_000).toISOString() })
    api.onReadMr = () => { throw new Error('GitLab unavailable') }
    await expect(pollGitlab(ctx)).rejects.toThrow('Cannot read merge requests')
    await h.runtime.idle()
    expect(record()?.state).toBe('failed')
    expect(api.writes()).toHaveLength(1)
    expect(notices()).toHaveLength(1)
  })

  it.each(['open-ticket poll', 'pending-record poll'])('expires a GitLab 9.0.2 locked MR through the %s', async route => {
    await bound()
    api.onMerge = () => { api.mr.state = 'locked'; return { state: 'locked' } }
    await pollOpen()
    expect(record()?.state).toBe('merging')
    const poll = route === 'open-ticket poll' ? async () => { await pollGitlab(ctx); await h.runtime.idle() } : pollPending
    await poll()
    expect(record()?.state).toBe('merging')
    setRecord({ mergeStartedAt: new Date(Date.now() - 181_000).toISOString() })
    await poll(); await poll()
    expect(record()).toMatchObject({ state: 'failed', terminalReason: expect.stringContaining('timed out') })
    expect(api.writes()).toHaveLength(1)
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('手动') })])
  })
  it('leaves legacy MR completion notices intact when only auto-merge is enabled', async () => {
    config({ autoDeploy: false })
    const { ticket } = await bound()
    await pollOpen(); await pollPending()
    expect(record()).toBeUndefined()
    expect(notices()).toEqual([expect.objectContaining({ ticketId: ticket.id, text: expect.stringContaining('已合并') })])
    expect(api.writes().map(call => call.path)).toEqual([`merge_requests/${IID}/merge`])
  })
})

describe('after merge', () => {
  it('waits through pipeline #825 with created manual jobs until deployment becomes manual, then reports success with the after image', async () => {
    const { ticket, trigger } = await merged({ image: true })
    const after = latestAssignment(ticket)!.report!.afterAttachment!
    const target = pipeline(825, BRANCH, MERGED, 'running')
    const verifyRelease = job(98, 'verify_app_release', 'success', false)
    const verifyDocs = job(99, 'verify_docs_main', 'running', false)
    const verify = job(100, 'verify', 'running', false)
    const rollback = job(102, 'rollback_test', 'created', true)
    api.deploy.status = 'created'
    const jobs = [verifyRelease, verifyDocs, verify, api.deploy, rollback]
    api.lists.set('pipelines', [[target]])
    api.lists.set(`pipelines/${target.id}/jobs`, [jobs])
    api.lists.set(`repository/commits/${MERGED}/statuses`, [jobs.map(item => status(item.id, item.name, MERGED, BRANCH, item.allow_failure))])

    const started = record()!.stateStartedAt
    await pollPending()
    expect(record()).toMatchObject({ state: 'awaiting_pipeline', stateStartedAt: started })
    expect(notices()).toEqual([])
    expect(gates()).toEqual([])
    expect(api.writes()).toEqual([])

    // All required jobs have finished, but GitLab has not yet made the manual jobs playable.
    verifyDocs.status = verify.status = 'success'
    target.status = 'success'
    await pollPending()
    expect(record()).toMatchObject({ state: 'awaiting_pipeline', stateStartedAt: started })
    expect(notices()).toEqual([])
    expect(gates()).toEqual([])
    expect(api.writes()).toEqual([])

    api.deploy.status = rollback.status = 'manual'
    await pollPending()
    expect(record()).toMatchObject({ state: 'awaiting_decision', pipelineId: target.id, deployJobId: DEPLOY })
    expect(gates()).toEqual([expect.objectContaining({ mr_iid: IID, sha: MERGED, after_attachment_id: after.id })])
    expect(notices()).toEqual([])
    expect(api.writes()).toEqual([])

    expect(await decide()).toEqual({ status: 'recorded' })
    await pollPending()
    expect(record()?.state).toBe('deploying')
    expect(api.writes().map(call => call.path)).toEqual([`jobs/${DEPLOY}/play`])
    expect(notices()).toEqual([])

    api.deploy.status = 'success'
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('reported')
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), kind: 'notice', channel: trigger.channel,
      text: `修改完毕（!${IID}），按钮文案已更新，部署成功。`, attachments: [after] })])
    expect(h.runtime.store.receipts.get(finalId())).toMatchObject({ status: 'sent', attachments: [after] })
  })

  it('adopts a separately merged ticket before its end notice, even with automatic merge off', async () => {
    config({ autoMerge: false })
    const { ticket } = await merged()
    await pollPending()
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('merged')
    expect(notices()).toEqual([])
    expect(gates()).toHaveLength(1)
    expect(api.writes()).toEqual([])
  })
  it('honors explicit nonquiet mode and sends the ordinary merged notice', async () => {
    config({ quietUntilDeployed: false })
    const { ticket } = await merged()
    await h.runtime.idle()
    expect(record()?.quietUntilDeployed).toBe(false)
    expect(notices()).toEqual([expect.objectContaining({ ticketId: ticket.id, text: expect.stringContaining('已合并') })])
  })

  it.each([
    ['merged', 'quiet first'], ['merged', 'quiet last'], ['closed', 'quiet first'], ['closed', 'quiet last'],
  ] as const)('keeps another MR\'s %s notice when the quiet MR ends %s', async (outcome, order) => {
    const { ticket } = await bound(), other = IID + 1
    ctx.tickets.bindThread(ticket.id, { source: 'gitlab', id: `mr:${other}` }, true)
    const earlier = new Date(Date.now() + 1000).toISOString(), later = new Date(Date.now() + 2000).toISOString()
    const otherAt = order === 'quiet first' ? later : earlier
    const closeOther = () => pollMr(ctx, mr({ iid: other, state: outcome, target_branch: 'develop',
      merged_at: otherAt, closed_at: otherAt }))
    // A stale quiet record for a separate ticket cannot suppress this ticket's other MR.
    if (order === 'quiet first') {
      api.merge(); api.mr.merged_at = earlier; await pollOpen()
      h.runtime.store.set(KV.gitlab.pendingDeploy(other), { ...record()!, mrIid: other, ticketId: 'unrelated-ticket', state: 'reported' })
      expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
      await closeOther()
    } else {
      await closeOther(); expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
      api.merge(); api.mr.merged_at = later; await pollOpen()
    }
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeDefined()
    expect(record()?.state).toBe('awaiting_pipeline')
    expect(notices()).toEqual([expect.objectContaining({ ticketId: ticket.id, text: expect.stringContaining(`MR !${other}`) })])
    expect(notices()[0]?.text).toContain(outcome === 'merged' ? '已合并' : '已关闭，未合并')
  })

  it('does not suppress a closed-without-merge notice just because the MR has a quiet failed merge record', async () => {
    await bound(); api.onMerge = () => { throw new CliError('Refused', 406) }
    await pollOpen(); await h.runtime.idle()
    expect(record()).toMatchObject({ state: 'failed', quietUntilDeployed: true })
    api.mr.state = 'closed'; await pollOpen(); await h.runtime.idle()
    expect(notices().map(message => message.text)).toEqual([
      expect.stringContaining('自动合并没成功'), expect.stringContaining('已关闭，未合并'),
    ])
  })
  it.each(['initial HEAD check', 'HEAD after diff gate'] as const)('hands off on drift during %s', async stage => {
    await merged()
    api.heads = stage === 'initial HEAD check' ? [NEXT] : [MERGED, NEXT]
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(gates()).toHaveLength(0)
    expect(api.writes()).toHaveLength(0)
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
  })
  it.each(['failed', 'canceled'])('locks a target pipeline in %s and notifies once', async failed => {
    await merged(); api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE, BRANCH, MERGED, failed)]])
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('failed')
    expect(notices()).toHaveLength(1)
  })
  it.each(['failed', 'canceled'])('locks a required target job in %s (even without a status association)', async failed => {
    await merged(); api.mainJobs('success', failed)
    api.lists.set(`repository/commits/${MERGED}/statuses`, [[status(98, 'verify', MERGED, BRANCH, false)]])
    await pollPending()
    expect(record()?.state).toBe('failed')
    expect(notices()).toHaveLength(1)
  })
  it('hands off when verification is green and the deploy job is already running', async () => {
    await merged(); api.mainJobs(); api.deploy.status = 'running'
    await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: 'The deploy job is no longer manual' })
    expect(gates()).toHaveLength(0)
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: `!${IID} 测试部署有变动，麻烦手动确认一下。` })])
  })
  it.each(['pending', 'running', 'success', 'failed', 'canceled', 'skipped'])('hands off if a waiting deploy job goes from created to %s', async state => {
    await merged(); api.mainJobs('running'); api.deploy.status = 'created'
    await pollPending()
    expect(record()?.state).toBe('awaiting_pipeline')
    expect(notices()).toEqual([])
    api.deploy.status = state
    await pollPending(); await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: 'The deploy job is no longer manual' })
    expect(gates()).toHaveLength(0)
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: `!${IID} 测试部署有变动，麻烦手动确认一下。` })])
  })
  it('waits for every configured verification and all required jobs, ignoring truly optional failed jobs', async () => {
    config({ deployVerifyJobs: 'verify, verify_extra' })
    await merged(); api.mainJobs('running')
    await pollPending(); expect(record()?.state).toBe('awaiting_pipeline')
    api.mainJobs()
    await pollPending(); expect(record()?.state).toBe('awaiting_pipeline')
    api.lists.set(`pipelines/${MAIN_PIPELINE}/jobs`, [[job(98, 'verify'), job(99, 'verify_extra'), job(97, 'optional', 'failed'), api.deploy]])
    api.lists.set(`repository/commits/${MERGED}/statuses`, [[status(98, 'verify', MERGED, BRANCH, false), status(99, 'verify_extra', MERGED, BRANCH, true), status(97, 'optional', MERGED, BRANCH, true)]])
    await pollPending(); expect(record()?.state).toBe('awaiting_decision')
  })
})

describe('complete change gate', () => {
  it.each([
    ['merge commit instead of source SHA', () => { api.versions = [version(MERGED)] }],
    ['changes SHA differs from source SHA', () => { api.changes.sha = NEXT }],
    ['changes SHA missing', () => { delete api.changes.sha }],
    ['latest version by maximum ID mismatches', () => { api.versions = [version(), version(NEXT, '1', 29)] }],
    ['uncollected diff', () => { api.versions = [version(SOURCE, '1', 20, { state: 'overflow' })] }],
    ['100+ real size', () => { api.versions = [version(SOURCE, '100+')] }],
    ['real size mismatch', () => { api.versions = [version(SOURCE, 2)] }],
    ['root overflow', () => { api.changes.overflow = true }],
    ['version too_large', () => { api.versions = [version(SOURCE, 1, 20, { too_large: true })] }],
    ['collapsed file', () => { api.changes.changes = [change('src/button.tsx', { collapsed: true })] }],
    ['too_large file', () => { api.changes.changes = [change('src/button.tsx', { too_large: true })] }],
    ['empty changes response', () => { api.changes.changes = []; api.versions = [version(SOURCE, 0)] }],
    ['empty modified diff', () => { api.changes.changes = [change('src/button.tsx', { diff: '' })] }],
    ['empty added file', () => { api.changes.changes = [change('src/new.txt', { new_file: true, diff: '' })] }],
    ['empty removed file', () => { api.changes.changes = [change('src/removed.txt', { deleted_file: true, diff: '' })] }],
    ['empty renamed file', () => { api.changes.changes = [change('src/renamed.txt', { renamed_file: true, new_path: 'src/name.txt', diff: '' })] }],
    ['nonempty rename metadata with no hunk', () => { api.changes.changes = [change('src/old.txt', { renamed_file: true, new_path: 'src/new.txt', diff: 'similarity index 100%\nrename from src/old.txt\nrename to src/new.txt' })] }],
    ['binary diff without a hunk', () => { api.changes.changes = [change('src/logo.png', { diff: 'Binary files a/src/logo.png and b/src/logo.png differ' })] }],
    ['file headers without a hunk', () => { api.changes.changes = [change('src/button.tsx', { diff: '--- a/src/button.tsx\n+++ b/src/button.tsx' })] }],
    ['invalid hunk', () => { api.changes.changes = [change('src/button.tsx', { diff: '@@ invalid @@\n-old\n+new' })] }],
    ['invalid hunk terminator', () => { api.changes.changes = [change('src/button.tsx', { diff: '@@ -1 +1 @@@\n-old\n+new' })] }],
    ['zero-length hunk', () => { api.changes.changes = [change('src/button.tsx', { diff: '@@ -0,0 +0,0 @@\n' })] }],
    ['truncated hunk', () => { api.changes.changes = [change('src/button.tsx', { diff: '@@ -1,10 +1,10 @@\n-old\n+new' })] }],
    ['file limit', () => { config({ deployMaxFiles: 0 }) }],
    ['line limit', () => { config({ deployMaxLines: 1 }) }],
    ['custom pattern', () => { config({ deployForbiddenPatterns: '^src/never,\nbutton\\.tsx$' }) }],
    ['invalid regex', () => { config({ deployForbiddenPatterns: '[' }) }],
    ['rename out of a forbidden directory', () => { api.changes.changes = [change('src/auth/token.ts', { new_path: 'src/ordinary.ts', renamed_file: true })] }],
  ] as const)('holds %s and sends one handoff', async (_label, modify) => {
    await merged(); modify()
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('held')
    expect(gates()).toHaveLength(0)
    expect(api.writes()).toHaveLength(0)
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), kind: 'notice', text: expect.stringContaining('手动') })])
    expect(notices()[0]).not.toHaveProperty('ticketId')
    expect(notices()[0]?.text).not.toMatch(/https?:\/\/|\r|\n/)
  })
  it.each(['db/migrate/1.sql', 'migration/a.sql', 'prisma/migrations/a.sql', 'flyway/a.sql', 'liquibase/a.xml', '.gitlab-ci.yml', 'deploy/app.sh', 'infra/x',
    'k8s/app.yml', 'helm/chart.yml', 'terraform/main.tf', 'Dockerfile', 'docker-compose.yml', 'src/KeycloakConfig.java', 'src/requireAuth.ts', 'security/policy.js'])('holds hard-forbidden path %s', async path => {
    await merged(); api.changes.changes = [change(path)]
    await pollPending()
    expect(record()?.state).toBe('held')
    expect(notices()).toHaveLength(1)
  })
  it('accepts structural changes with complete hunks and counts actual additions/deletions without file headers', async () => {
    await merged()
    api.changes.changes = [change('src/new', { new_file: true, diff: '@@ -0,0 +1 @@\n+new\n' }),
      change('src/removed', { deleted_file: true, diff: '@@ -1 +0,0 @@\n-old\n' }),
      change('src/rename', { new_path: 'src/renamed', renamed_file: true }), change('src/button.tsx', { diff: '--- a/src/button.tsx\n+++ b/src/button.tsx\n@@ -1 +1 @@\n-old\n+new' })]
    api.versions = [version(NEXT, 4, 19), version(SOURCE, '4', 20)]
    await pollPending()
    expect(record()?.state).toBe('awaiting_decision')
    expect(gates()[0]).toMatchObject({ file_count: 4, additions: 3, deletions: 3 })
  })

  it.each([16_000, 16_001])('only relays a complete diff within the display limit (%s characters)', async length => {
    await merged()
    const path = 'src/button.tsx', header = `${path} -> ${path}\n`, start = '@@ -1 +1 @@\n-old\n+', end = 'last-line-marker\n'
    const diff = start + 'x'.repeat(length - header.length - start.length - end.length) + end
    api.changes.changes = [change(path, { diff })]
    await pollPending(); await pollPending()
    if (length === 16_000) {
      expect(record()?.state).toBe('awaiting_decision')
      expect(gates()).toEqual([expect.objectContaining({ diff_summary: header + diff, diff_truncated: false, additions: 1, deletions: 1 })])
      expect(notices()).toEqual([])
    } else {
      expect(record()).toMatchObject({ state: 'held', terminalReason: expect.stringContaining('diff exceeds') })
      expect(gates()).toEqual([])
      expect(await decide()).toMatchObject({ status: 'refused' })
      expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
    }
    expect(api.writes()).toEqual([])
  })

  it.each([SOURCE, NEXT])('reads all version pages and checks the latest version SHA %s', async sha => {
    await merged()
    const path = `merge_requests/${IID}/versions`
    api.lists.set(path, [[version(SOURCE, 1, 20)], [version(sha, 1, 21)]])
    await pollPending()
    expect(api.reads(path)).toHaveLength(2)
    expect(record()?.state).toBe(sha === SOURCE ? 'awaiting_decision' : 'held')
    expect(gates()).toHaveLength(sha === SOURCE ? 1 : 0)
    expect(notices()).toHaveLength(sha === SOURCE ? 0 : 1)
  })

  it('holds a multi-page diff when the versions list exceeds its cap, even if the visible version matches', async () => {
    await merged()
    const path = `merge_requests/${IID}/versions`
    api.lists.set(path, Array.from({ length: 21 }, (_, n) => [version(n === 20 ? NEXT : SOURCE, 1, n + 1)]))
    await pollPending(); await pollPending()
    expect(api.reads(path)).toHaveLength(20)
    expect(record()?.state).toBe('held')
    expect(gates()).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })
})

describe('decision, play and report', () => {
  it('locks the exact decision, refuses stale SHA, invalid summary and reversal, and never wakes the worker with a gate', async () => {
    const { sessionId } = await gate()
    expect(h.tools.get(sessionId)?.has('orchestrator_deploy_decide')).toBe(false)
    expect(await decide({ sha: NEXT })).toMatchObject({ status: 'refused' })
    for (const summary of ['', ' ', '。！？', '123', '🎉', 'line\nline', 'line\rline', '文字\u2028文字', 'https://example.invalid',
      'HTTP://example.invalid', '已更新 ftp://example.invalid', '已更新 WWW.example.invalid', 'mailto:someone@example.invalid',
      '已更新 ssh://example.invalid', '更新 custom+scheme.1-test://example.invalid', '//example.invalid/guide', '查看 //example.invalid/guide',
      '查看（//example.invalid/guide）', '查看 [//example.invalid/guide]', '查看：//example.invalid/guide', '查看<//example.invalid/guide>',
      '[查看](relative/path)', '[外层[内层]](relative/path)', '修改完毕，https://example.invalid', '改好了，//example.invalid/guide', 'word '.repeat(100)]) {
      expect(await decide({ summary })).toMatchObject({ status: 'refused' })
    }
    expect(record()?.decision).toBeUndefined()
    expect(await decide({ summary: '中/英文文案已更新' })).toEqual({ status: 'recorded' })
    expect(await decide({ summary: '改写' })).toEqual({ status: 'reused' })
    expect(await decide({ action: 'manual', reason: 'changed mind' })).toMatchObject({ status: 'refused' })
    expect(record()?.decisionSummary).toBe('中/英文文案已更新')
  })
  it.each(['before gate', 'before play'] as const)('does not deploy when HEAD drifts %s during the decision phase', async stage => {
    await gate(); await decide()
    api.heads = stage === 'before gate' ? [NEXT] : [MERGED, NEXT]
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })
  it.each(['running', 'created'])('hands off when the selected job becomes %s while the decision waits', async state => {
    await gate(); await decide(); api.deploy.status = state
    await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: 'The deploy job is no longer manual' })
    expect(api.writes()).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })
  it('hands off when the target branch disappears during the decision phase', async () => {
    await gate(); await decide()
    api.onHead = () => { throw new CliError('Not Found (HTTP 404)', 404) }
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })
  it('also hands off if a decision arrives during a HEAD read that detects drift', async () => {
    await gate()
    api.onHead = () => {
      setRecord({ decision: 'deploy', decisionSummary: '按钮更新。' })
      return NEXT
    }
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toHaveLength(0)
  })

  it.each([
    ['a newer matching pipeline', 'manual', () => { api.lists.get('pipelines')!.at(-1)!.push(pipeline(MAIN_PIPELINE + 1, BRANCH, MERGED)) }],
    ['a missing pipeline', 'manual', () => { api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE + 1, sourceRef, SOURCE)]]) }],
    ['a failed pipeline', 'failed', () => { api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE, BRANCH, MERGED, 'failed')]]) }],
    ['a canceled pipeline', 'failed', () => { api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE, BRANCH, MERGED, 'canceled')]]) }],
    ['verification rerun failed', 'failed', () => { api.mainJobs('failed') }],
    ['another required job canceled', 'failed', () => { api.mainJobs('success', 'canceled') }],
    ['a missing named verification', 'manual', () => { api.lists.set(`pipelines/${MAIN_PIPELINE}/jobs`, [[job(99, 'other'), api.deploy]]) }],
    ['a new manual deploy retry', 'manual', () => { api.lists.get(`pipelines/${MAIN_PIPELINE}/jobs`)!.at(-1)!.push(job(DEPLOY + 1, 'deploy_test', 'manual')) }],
    ['a deploy job back in created', 'manual', () => { api.lists.get(`pipelines/${MAIN_PIPELINE}/jobs`)!.at(-1)![0] = job(DEPLOY, 'deploy_test', 'created') }],
    ['a same-name status on another pipeline', 'failed', () => {
      api.mainJobs('success', 'failed')
      api.lists.set(`repository/commits/${MERGED}/statuses`, [[status(98, 'verify', MERGED, BRANCH, false), status(900, 'other', MERGED, BRANCH, true)]])
    }],
    ['truncated target pipelines', 'manual', () => {
      api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE, BRANCH, MERGED)], ...Array.from({ length: 10 }, (_, index) => [pipeline(MAIN_PIPELINE - index - 1, sourceRef, SOURCE)])])
    }],
    ['truncated deployment jobs', 'manual', () => {
      const path = `pipelines/${MAIN_PIPELINE}/jobs`
      api.lists.set(path, [api.lists.get(path)!.flat(), ...Array.from({ length: 20 }, () => [])])
    }],
    ['truncated deployment statuses', 'manual', () => {
      const path = `repository/commits/${MERGED}/statuses`
      api.lists.set(path, [api.lists.get(path)!.flat(), ...Array.from({ length: 20 }, () => [])])
    }],
  ] as const)('refuses play after approval if the fresh CI check finds %s', async (_label, state, modify) => {
    await gate(); expect(await decide()).toEqual({ status: 'recorded' }); modify()
    api.calls.length = 0
    await pollPending(); await pollPending()
    expect(api.reads('pipelines').length).toBeGreaterThan(0)
    expect(record()?.state).toBe(state)
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
  })

  it.each([
    [1, 'verify', 'pending', false, 'recovers'],
    [2, 'verify', 'pending', false, 'recovers'],
    [2, 'other', 'running', false, 'times out'],
    [2, 'other', 'running', true, 'recovers'],
  ] as const)('waits when CI pull %s finds %s %s (configured optional: %s), then %s', async (pull, name, retry, optional, outcome) => {
    if (optional) config({ deployVerifyJobs: 'verify, other' })
    await gate(); await decide()
    let pulls = 0
    const statuses = `repository/commits/${MERGED}/statuses`
    api.onListRead = (path, page) => {
      if (path !== 'pipelines' || page !== 1 || ++pulls !== pull) return
      api.lists.get('pipelines')![0]![0] = pipeline(MAIN_PIPELINE, BRANCH, MERGED, 'running')
      api.mainJobs(name === 'verify' ? retry : 'success', name === 'other' ? retry : 'success')
      if (optional) api.lists.get(statuses)![0]![1] = status(99, 'other', MERGED, BRANCH, true)
    }
    api.calls.length = 0
    await pollPending()
    expect(pulls).toBe(pull)
    expect(api.reads(`pipelines/${MAIN_PIPELINE}/jobs`)).toHaveLength(pull * 2)
    expect(api.reads(statuses)).toHaveLength(pull * 2)
    api.onListRead = undefined
    await pollPending()
    expect(record()).toMatchObject({ state: 'awaiting_decision', decision: 'deploy' })
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([])
    if (outcome === 'times out') {
      setRecord({ stateStartedAt: new Date(Date.now() - 1801_000).toISOString() })
      await pollPending(); await pollPending()
      expect(record()).toMatchObject({ state: 'manual', terminalReason: expect.stringContaining('timed out') })
      expect(api.writes()).toEqual([])
      expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
    } else {
      api.lists.get('pipelines')![0]![0] = pipeline(MAIN_PIPELINE, BRANCH, MERGED)
      api.mainJobs()
      await pollPending()
      expect(record()?.state).toBe('deploying')
      expect(api.writes().map(call => call.path)).toEqual([`jobs/${DEPLOY}/play`])
      expect(gates()).toHaveLength(1)
    }
  })

  it('checks for a newer pipeline again after reading jobs and statuses before play', async () => {
    await gate(); await decide()
    api.onListRead = path => {
      if (path === `pipelines/${MAIN_PIPELINE}/jobs`) api.lists.set('pipelines', [[pipeline(MAIN_PIPELINE + 1, BRANCH, MERGED), pipeline(MAIN_PIPELINE, BRANCH, MERGED)]])
    }
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toEqual([])
    expect(notices()).toHaveLength(1)
  })

  it.each([
    ['autoDeploy disabled', { autoDeploy: false }, 'manual'],
    ['target branch changed', { deployBranch: 'other' }, 'manual'],
    ['deploy job changed', { deployJob: 'other_deploy' }, 'manual'],
    ['verification set changed, even though all the new jobs are green', { deployVerifyJobs: 'verify, other' }, 'manual'],
    ['file limit reduced', { deployMaxFiles: 0 }, 'held'],
    ['line limit reduced', { deployMaxLines: 0 }, 'held'],
    ['forbidden pattern added', { deployForbiddenPatterns: 'button\\.tsx$' }, 'held'],
  ] as const)('revalidates approval against the current settings when %s', async (_label, overrides, state) => {
    await gate(); await decide(); config(overrides)
    api.calls.length = 0
    await pollPending(); await pollPending()
    expect(record()?.state).toBe(state)
    if (state === 'held') expect(api.reads(`merge_requests/${IID}/changes`)).toHaveLength(1)
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
  })

  it('holds an approved deployment if the fresh MR diff can no longer be verified', async () => {
    await gate(); await decide(); api.changes.overflow = true
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('held')
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
  })

  it.each([
    [{ deployMaxLines: 0 }, 'held'],
    [{ autoDeploy: false }, 'manual'],
    [{ deployVerifyJobs: 'verify, other' }, 'manual'],
    [{ deployMaxLines: 2 }, 'deploying'],
  ] as const)('rechecks %j changed during the last HEAD read before play', async (overrides, state) => {
    await gate(); await decide()
    let reads = 0
    api.onHead = () => { if (++reads === 2) config(overrides); return MERGED }
    await pollPending()
    expect(reads).toBe(2)
    expect(record()?.state).toBe(state)
    if (state === 'deploying') {
      expect(api.writes().map(call => call.path)).toEqual([`jobs/${DEPLOY}/play`])
      expect(notices()).toEqual([])
    } else {
      expect(api.writes()).toEqual([])
      expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('手动') })])
    }
  })

  it('hands off a legacy decision record without the reviewed job settings', async () => {
    await gate(); await decide(); setRecord({ gateJobs: undefined })
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toEqual([])
    expect(notices()).toHaveLength(1)
  })

  it.each(['job', 'HEAD'])('hands off an approved deployment when the first pre-play %s read is unavailable', async unavailable => {
    await gate(); await decide()
    const fail = () => { throw new CliError('Unavailable', 502) }
    if (unavailable === 'job') api.onReadJob = fail
    else api.onHead = fail
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('部署前没能重新确认流水线和部署任务') })])
  })
  it('records manual and timeout decisions as terminal handoffs without needing an API read', async () => {
    await gate(); setRecord({ deadlineAt: new Date(Date.now() - 1).toISOString() })
    expect(await decide()).toMatchObject({ status: 'refused' })
    api.calls.length = 0
    await pollPending(); await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: expect.stringContaining('timed out') })
    expect(api.calls).toHaveLength(0)
    expect(notices()).toHaveLength(1)
  })
  it('does one manual handoff on the main Session decision and does not accept another action', async () => {
    await gate(); expect(await decide({ action: 'manual', reason: 'risk' })).toEqual({ status: 'recorded' })
    await pollPending()
    expect(record()).toMatchObject({ state: 'manual', decision: 'manual', decisionReason: 'risk' })
    expect(await decide()).toMatchObject({ status: 'refused' })
    expect(notices()).toHaveLength(1)
    expect(api.writes()).toHaveLength(0)
  })
  it.each(['failed', 'canceled'])('permanently locks deploy job %s, even if a human later retries it', async state => {
    await played(); api.deploy.status = state
    await pollPending()
    api.deploy.status = 'success'; api.calls.length = 0
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('failed')
    expect(api.calls).toHaveLength(0)
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: expect.stringContaining('测试部署没成功') })])
  })

  it.each([400, 403, 404, 405, 409, 422])('ends a definitively refused HTTP %s play when the job is still manual', async code => {
    await gate(); await decide()
    api.onPlay = () => {
      api.onReadJob = () => {
        expect(record()).toMatchObject({ state: 'play_rejected', playRejectionCode: code })
        return api.deploy
      }
      throw new CliError(`Refused (HTTP ${code})`, code)
    }
    await pollPending()
    expect(record()).toMatchObject({ state: 'failed', terminalReason: expect.stringContaining(String(code)) })
    api.onReadJob = undefined; api.deploy.status = 'success'; api.calls.length = 0
    await pollPending(); await pollPending()
    expect(api.calls).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('没能自动触发测试部署') })])
  })

  it.each(['running', 'success'])('does not claim a human deployment already %s when play gets a definite rejection', async state => {
    await gate(); await decide()
    api.onPlay = () => { api.deploy.status = state; throw new CliError('Job already played (HTTP 409)', 409) }
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toHaveLength(1)
    api.deploy.status = 'success'; api.calls.length = 0
    await pollPending()
    expect(api.calls).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('测试部署可能已经触发了') })])
  })

  it('ends a definite play refusal even when the follow-up job GET also fails', async () => {
    await gate(); await decide()
    api.onPlay = () => {
      api.onReadJob = () => { throw new CliError('GitLab unavailable', 502) }
      throw new CliError('Forbidden (HTTP 403)', 403)
    }
    await pollPending()
    expect(record()?.state).toBe('failed')
    api.onReadJob = undefined; api.deploy.status = 'success'; api.calls.length = 0
    await pollPending()
    expect(api.calls).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('没能自动触发测试部署') })])
  })

  it('recovers a persisted HTTP refusal without claiming a human deployment or replaying the play', async () => {
    await gate(); await decide()
    setRecord({ state: 'play_rejected', playRejectionCode: 409 })
    api.deploy.status = 'success'
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('测试部署可能已经触发了') })])
  })
  it('does not replay a play intent left by an uncertain response or crash', async () => {
    await gate(); await decide()
    api.onPlay = () => { throw new Error('connection lost') }
    await expect(pollPendingDeploys(ctx)).rejects.toThrow('Cannot advance GitLab delivery')
    expect(record()?.state).toBe('deploying')
    await pollPendingDeploys(h.runtime.context(gitlabKind)); await h.runtime.idle()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toHaveLength(1)
    expect(notices()).toHaveLength(1)
  })

  it('reconciles a truly uncertain play response by tracking the recorded job to success', async () => {
    await gate(); await decide()
    api.onPlay = () => { api.deploy.status = 'running'; throw new CliError('glab timed out after 90 s') }
    await expect(pollPendingDeploys(ctx)).rejects.toThrow('Cannot advance GitLab delivery')
    expect(record()).toMatchObject({ state: 'deploying', deployJobId: DEPLOY })
    api.deploy.status = 'success'; await pollPending(); await pollPending()
    expect(record()?.state).toBe('reported')
    expect(api.writes()).toHaveLength(1)
    expect(notices()).toEqual([expect.objectContaining({ text: `修改完毕（!${IID}），按钮文案已更新，部署成功。` })])
  })
  it.each([undefined, '', '修改完毕，https://example.invalid'])('reports a minimal success notice for a missing or invalid saved summary (%j)', async decisionSummary => {
    await played({ image: true })
    const after = record()!.afterAttachment!
    setRecord({ decisionSummary })
    api.deploy.status = 'success'
    await pollPending(); await pollPending()
    expect(record()?.state).toBe('reported')
    expect(notices()).toEqual([expect.objectContaining({ id: finalId(), text: `修改完毕（!${IID}），部署成功。`, attachments: [after] })])
  })
  it.each(['unmarked', 'missing', 'unsupported MIME', 'text-only', 'upload error'] as const)('delivers success as plain text for %s after evidence', async missing => {
    await played({ image: true, markAfter: missing !== 'unmarked' })
    const after = record()?.afterAttachment
    if (missing === 'missing') await h.attachments.retireImage(after!.id)
    if (missing === 'unsupported MIME') setRecord({ afterAttachment: { ...after!, mediaType: 'image/webp' } })
    if (missing === 'text-only') vi.spyOn(h.runtime.sources, 'supportsAttachments').mockReturnValue(false)
    if (missing === 'upload error') sent.mockRejectedValueOnce(new PermanentAttachmentError('upload failed'))
    if (missing === 'unmarked') expect(after).toBeUndefined()
    api.deploy.status = 'success'
    await pollPending(); await pollPending()
    const receipt = h.runtime.store.receipts.get(finalId())
    expect(record()?.state).toBe('reported')
    expect(receipt).toMatchObject({ status: 'sent', kind: 'notice', text: `修改完毕（!${IID}），按钮文案已更新，部署成功。` })
    expect(receipt?.attachments).toBeUndefined()
    expect(notices().at(-1)?.attachments).toBeUndefined()
    expect(notices().at(-1)).not.toHaveProperty('ticketId')
    expect(notices().every(message => message.id === finalId())).toBe(true)
    expect(notices()).toHaveLength(missing === 'upload error' ? 2 : 1) // One failed image attempt, one text-only delivery under the same receipt.
  })
  it('retains the reporting intent and downgrades a vanished queued image under the same receipt ID', async () => {
    await played({ image: true })
    const after = record()!.afterAttachment as StoredImageRef
    await h.runtime.settings.pause(true, 'panel')
    api.deploy.status = 'success'; await pollPending()
    expect(record()?.state).toBe('reporting')
    expect(h.runtime.store.receipts.get(finalId())).toMatchObject({ status: 'pending', attachments: [after] })
    await h.attachments.retireImage(after.id)
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.pump(); await h.runtime.idle()
    await pollPending()
    expect(record()?.state).toBe('reported')
    expect(notices()).toHaveLength(1)
    expect(notices()[0]?.attachments).toBeUndefined()
    expect(h.runtime.store.receipts.get(finalId())?.status).toBe('sent')
  })
})

describe('bounded delivery monitoring', () => {
  it.each(['missing pipeline', 'waiting verification', 'deploy stuck in created'] as const)('times out awaiting_pipeline with a %s and reminds the original group once', async problem => {
    config({ deployWaitSeconds: 2 })
    await merged()
    if (problem === 'missing pipeline') api.lists.set('pipelines', [[]])
    else if (problem === 'waiting verification') api.mainJobs('running')
    else api.deploy.status = 'created'
    await pollPending()
    expect(record()?.state).toBe('awaiting_pipeline')
    setRecord({ stateStartedAt: new Date(Date.now() - 3000).toISOString(), updatedAt: new Date().toISOString() })
    await pollPending(); await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: expect.stringContaining('timed out') })
    expect(gates()).toHaveLength(0)
    expect(api.writes()).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('合并后一直没等到测试部署') })])
  })

  it('times out a running deployment using the phase start, even after recent polls', async () => {
    await played()
    setRecord({ stateStartedAt: new Date(Date.now() - 1801_000).toISOString(), updatedAt: new Date().toISOString() })
    await pollPending()
    expect(record()?.state).toBe('manual')
    api.deploy.status = 'success'; api.calls.length = 0
    await pollPending()
    expect(api.calls).toEqual([])
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('等了很久还没拿到部署结果') })])
  })

  it('applies the waiting limit to an older persisted record without stateStartedAt', async () => {
    await merged()
    setRecord({ stateStartedAt: undefined, updatedAt: new Date(Date.now() - 1801_000).toISOString() })
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(notices()).toHaveLength(1)
  })

  it('does not play an approved decision left waiting beyond the delivery phase limit', async () => {
    await gate(); await decide()
    setRecord({ stateStartedAt: new Date(Date.now() - 1801_000).toISOString() })
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(api.writes()).toEqual([])
    expect(notices()).toHaveLength(1)
  })

  it.each(['awaiting_pipeline', 'deploying'] as const)('hands off after three consecutive API errors in %s across polling contexts', async phase => {
    if (phase === 'awaiting_pipeline') {
      await merged(); api.onHead = () => { throw new CliError('Unavailable', 502) }
    } else {
      await played(); api.onReadJob = () => { throw new CliError('Unavailable', 502) }
    }
    const started = record()!.stateStartedAt
    for (const count of [1, 2]) {
      await expect(pollPendingDeploys(h.runtime.context(gitlabKind))).rejects.toThrow('Cannot advance GitLab delivery')
      expect(record()).toMatchObject({ state: phase, apiErrorCount: count, stateStartedAt: started })
    }
    await expect(pollPendingDeploys(h.runtime.context(gitlabKind))).rejects.toThrow('Cannot advance GitLab delivery')
    await pollPending(); await pollPending()
    expect(record()).toMatchObject({ state: 'manual', terminalReason: 'Consecutive GitLab delivery API errors' })
    expect(notices()).toEqual([expect.objectContaining({ text: expect.stringContaining('一直查不到 GitLab 的部署状态') })])
  })

  it('resets consecutive errors on a successful read and limits a persistent error by elapsed time', async () => {
    await merged()
    const unavailable = () => { throw new CliError('Unavailable', 502) }
    api.onHead = unavailable
    await expect(pollPendingDeploys(ctx)).rejects.toThrow('Cannot advance GitLab delivery')
    expect(record()?.apiErrorCount).toBe(1)
    const started = record()!.stateStartedAt
    api.onHead = undefined; api.lists.set('pipelines', [[]])
    await pollPending()
    expect(record()?.apiErrorCount).toBeUndefined()
    expect(record()?.apiErrorSince).toBeUndefined()
    expect(record()?.stateStartedAt).toBe(started)
    api.onHead = unavailable
    await expect(pollPendingDeploys(ctx)).rejects.toThrow('Cannot advance GitLab delivery')
    expect(record()?.apiErrorCount).toBe(1)
    setRecord({ apiErrorSince: new Date(Date.now() - 181_000).toISOString() })
    await expect(pollPendingDeploys(ctx)).rejects.toThrow('Cannot advance GitLab delivery')
    await pollPending()
    expect(record()?.state).toBe('manual')
    expect(notices()).toHaveLength(1)
  })

  it('settles every nonterminal record on source disable without another GitLab API call', async () => {
    await merged()
    const before = record()!
    const states: PendingDeploy['state'][] = ['merging', 'awaiting_decision', 'deploying', 'play_rejected', 'reporting', 'reported']
    states.forEach((state, index) => {
      const mrIid = IID + index + 1
      h.runtime.store.set(KV.gitlab.pendingDeploy(mrIid), { ...before, mrIid, state, quietUntilDeployed: index % 2 === 0 })
    })
    disableGitlab(); api.calls.length = 0
    await pollGitlab(ctx); await pollPending(); await pollGitlab(ctx); await h.runtime.idle()
    expect(api.calls).toEqual([])
    for (let iid = IID; iid <= IID + 5; iid++) expect(h.runtime.store.get(KV.gitlab.pendingDeploy(iid))?.state).toBe('manual')
    expect(h.runtime.store.get(KV.gitlab.pendingDeploy(IID + 6))?.state).toBe('reported')
    expect(notices()).toHaveLength(6)
    expect(notices().every(notice => notice.text.includes('自动部署监控关了，麻烦手动确认一下'))).toBe(true)
  })

  it.each([true, false])('settles records in the source settings save with quietUntilDeployed %s, even if reenabled before the next poll', async quietUntilDeployed => {
    config({ quietUntilDeployed })
    await gate(); await decide()
    const previousNotices = notices()
    const source = h.runtime.store.settings().sources.gitlab!
    const save = (enabled: boolean) => h.runtime.settings.save('source:gitlab', { ...source, enabled }, h.runtime.store.blockRevision('source:gitlab'), 'panel')
    api.calls.length = 0
    await save(false)
    expect(record()?.state).toBe('manual')
    expect(h.runtime.store.receipts.get(finalId())?.text).toContain('自动部署监控关了')
    await save(true)
    await pollPending(); await pollPending()
    expect(api.calls).toEqual([])
    expect(notices()).toEqual([...previousNotices, expect.objectContaining({ id: finalId(), text: expect.stringContaining('自动部署监控关了') })])
  })

  it.each([true, false])('settles reporting as reported on source disable when success was sent (quietUntilDeployed %s)', async quietUntilDeployed => {
    config({ quietUntilDeployed })
    await played()
    api.deploy.status = 'success'; await pollPending()
    expect(record()?.state).toBe('reporting')
    const receipt = h.runtime.store.receipts.get(finalId())
    expect(receipt).toMatchObject({ status: 'sent', text: expect.stringContaining('部署成功') })
    const previousNotices = notices()
    const source = h.runtime.store.settings().sources.gitlab!
    api.calls.length = 0
    await h.runtime.settings.save('source:gitlab', { ...source, enabled: false }, h.runtime.store.blockRevision('source:gitlab'), 'panel')
    expect(record()?.state).toBe('reported')
    await pollGitlab(ctx); await pollPending()
    expect(api.calls).toEqual([])
    expect(h.runtime.store.receipts.get(finalId())).toEqual(receipt)
    expect(h.runtime.store.receipts.get(key('gitlab-deploy-monitor-stopped', finalId()))).toBeUndefined()
    expect(notices()).toEqual(previousNotices)
  })

  it.each(['disabled', 'still enabled'] as const)('reconciles quiet records as the watcher exits with the source %s', async status => {
    await merged()
    const disposers: (() => unknown)[] = []
    const host = { sources: { register: () => () => {} }, context: () => ctx }
    applyGitlab({ orchestrator: host, effect: (work: () => () => unknown) => { disposers.push(work()) } } as never)
    try {
      await vi.waitFor(() => expect(record()?.state).toBe('awaiting_decision'))
      if (status === 'disabled') disableGitlab()
    } finally { await disposers[1]!() }
    await h.runtime.idle()
    expect(record()?.state).toBe(status === 'disabled' ? 'manual' : 'awaiting_decision')
    expect(notices()).toHaveLength(status === 'disabled' ? 1 : 0)
  })

  it('queues a source-stop reminder even when a confirmed deployment notice is already pending', async () => {
    await played()
    await h.runtime.settings.pause(true, 'panel')
    api.deploy.status = 'success'; await pollPending()
    expect(record()?.state).toBe('reporting')
    expect(h.runtime.store.receipts.get(finalId())?.status).toBe('pending')
    disableGitlab()
    await pollGitlab(ctx)
    expect(record()?.state).toBe('manual')
    const stopId = key('gitlab-deploy-monitor-stopped', finalId())
    expect(h.runtime.store.receipts.get(stopId)).toMatchObject({ status: 'pending', text: expect.stringContaining('自动部署监控关了') })
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.pump(); await h.runtime.idle()
    expect(notices().filter(notice => notice.id === stopId)).toHaveLength(1)
  })
})
