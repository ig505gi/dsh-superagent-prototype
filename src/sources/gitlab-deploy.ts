/** Durable GitLab 9.0.2 merge and test deployment gates for ticket-owned merge requests. */
import { z } from 'zod'
import { key, latestAssignment, liveTicket, storedImages, waitsForPerson, type StoredImageRef, type Ticket } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import { activeDeploy, KV, type PendingDeploy } from '../kv.ts'
import { call, get, gitlabTarget, pages, send } from './gitlab-api.ts'
import { observeMr, readMr, type GitlabMr } from './gitlab-mr.ts'
import { SOURCE, threadId } from './gitlab-trigger.ts'
import type { GitlabConfig } from './gitlab.ts'
import type { SourceContext } from './host.ts'

const names = (text = '') => [...new Set(text.split(',').map(part => part.trim()).filter(Boolean))]
export function deliverySettings(config: GitlabConfig | undefined) {
  const autoDeploy = config?.autoDeploy === true
  const verifyJobs = names(config?.deployVerifyJobs)
  return {
    autoMerge: config?.autoMerge === true, autoMergeJobs: names(config?.autoMergeJobs), autoDeploy,
    quietUntilDeployed: autoDeploy && config?.quietUntilDeployed !== false,
    deployBranch: config?.deployBranch ?? 'main', deployVerifyJobs: verifyJobs.length ? verifyJobs : ['verify'],
    deployJob: config?.deployJob ?? 'deploy_test', deployMaxFiles: config?.deployMaxFiles ?? 5,
    deployMaxLines: config?.deployMaxLines ?? 200, deployDecisionSeconds: config?.deployDecisionSeconds ?? 300,
    deployWaitSeconds: config?.deployWaitSeconds ?? 1800,
    deployForbiddenPatterns: (config?.deployForbiddenPatterns ?? '').split(/[,\n]/).map(pattern => pattern.trim()).filter(Boolean),
  }
}
type DeliverySettings = ReturnType<typeof deliverySettings>
const settingsOf = (ctx: SourceContext) => deliverySettings(ctx.config<GitlabConfig>(SOURCE))
const now = () => new Date().toISOString()
const latest = <T extends { id: number }>(items: readonly T[]): T | undefined => items.reduce<T | undefined>((best, item) => !best || item.id > best.id ? item : best, undefined)
const failed = (status: string) => status === 'failed' || status === 'canceled'
const PipelineSchema = z.object({ id: z.number().int().positive(), sha: z.string(), ref: z.string(), status: z.string(), web_url: z.string().nullish() })
export type GitlabPipeline = z.infer<typeof PipelineSchema>
const JobSchema = z.object({ id: z.number().int().positive(), name: z.string(), status: z.string() })
const StatusSchema = z.object({ id: z.number().int().positive(), name: z.string(), ref: z.string().nullish(), sha: z.string().nullish(), allow_failure: z.boolean().nullish() })
type Job = z.infer<typeof JobSchema> & { allowFailure: boolean }

/** Old GitLab ignores server-side SHA/ref filters; select the newest exact match locally. */
export async function pipelineForCommit(ctx: SourceContext, ref: string, sha: string, signal?: AbortSignal): Promise<GitlabPipeline | undefined> {
  const pipelines = await pages(ctx.commands.withSignal(signal), gitlabTarget(ctx.deployment), PipelineSchema, 'pipelines', { maxPages: 10 })
  return latest(pipelines.filter(pipeline => pipeline.ref === ref && pipeline.sha === sha))
}

/** Jobs on this version omit allow_failure. Commit statuses, including all their pages, supply it. */
export async function pipelineJobs(ctx: SourceContext, pipeline: GitlabPipeline, signal?: AbortSignal): Promise<Job[]> {
  const commands = ctx.commands.withSignal(signal), target = gitlabTarget(ctx.deployment)
  const [jobs, statuses] = await Promise.all([
    pages(commands, target, JobSchema, `pipelines/${pipeline.id}/jobs`),
    pages(commands, target, StatusSchema, `repository/commits/${encodeURIComponent(pipeline.sha)}/statuses`),
  ])
  const matching = statuses.filter(status => status.ref === pipeline.ref && status.sha === pipeline.sha)
  const byName = new Map<string, z.infer<typeof JobSchema>>()
  for (const job of jobs) if ((byName.get(job.name)?.id ?? 0) < job.id) byName.set(job.name, job)
  return [...byName.values()].map(job => {
    const exact = matching.find(status => status.id === job.id)
    return { ...job, allowFailure: exact?.allow_failure === true }
  })
}

function missing(error: unknown): undefined {
  if (error instanceof CliError && error.code === 404) return undefined
  throw error
}
const branchHead = async (ctx: SourceContext, branch: string, signal?: AbortSignal) =>
  (await get(ctx.commands.withSignal(signal), gitlabTarget(ctx.deployment), z.object({ commit: z.object({ id: z.string().min(1) }) }),
    `repository/branches/${encodeURIComponent(branch)}`).catch(missing))?.commit.id
const readJob = (ctx: SourceContext, id: number, signal?: AbortSignal) =>
  get(ctx.commands.withSignal(signal), gitlabTarget(ctx.deployment), JobSchema, `jobs/${id}`).catch(missing)

const DiffFlags = { overflow: z.boolean().nullish(), too_large: z.boolean().nullish(), collapsed: z.boolean().nullish() }
const ChangeSchema = z.object({ old_path: z.string().min(1), new_path: z.string().min(1), diff: z.string(),
  new_file: z.boolean().optional(), deleted_file: z.boolean().optional(), renamed_file: z.boolean().optional(), ...DiffFlags })
const ChangesSchema = z.object({ sha: z.string().nullish(), changes: z.array(ChangeSchema), ...DiffFlags })
const VersionSchema = z.object({ id: z.number().int().positive(), head_commit_sha: z.string().nullish(), state: z.string().nullish(),
  real_size: z.union([z.string(), z.number()]).nullish(), ...DiffFlags })
const incomplete = (item: z.infer<typeof ChangesSchema> | z.infer<typeof ChangeSchema> | z.infer<typeof VersionSchema>) =>
  item.overflow === true || item.too_large === true || item.collapsed === true
// Match both paths, including files moved away from a protected directory. Auth-related names include common camel-case files.
const FORBIDDEN_PATHS = [
  /(?:^|\/)(?:migrations?|flyway|liquibase|deploy|infra|k8s|helm|terraform)(?:[\/._-]|$)|(?:^|\/)db\/migrate(?:[\/._-]|$)/i,
  /(?:^|\/)\.gitlab-ci\.yml$|(?:^|[/_.-])docker/i,
  /(?:^|[/_.-])(?:keycloak|security|oauth|auth(?!or(?:s|ship|ing)?(?:[/_.-]|$)))/i,
  /(?:Auth|Authentication|Authorization|Security|Keycloak|Migrations?)(?:[A-Z]|[/_.-]|$)/,
]
interface ChangedFile { old_path: string; new_path: string; additions: number; deletions: number }
interface DeployChanges { files: ChangedFile[]; additions: number; deletions: number; diffSummary: string }
type Gate = { reason: string } | DeployChanges
const MAX_DEPLOY_DIFF_CHARS = 16_000

function changeLimitReason(gate: DeployChanges, settings: DeliverySettings): string | undefined {
  if (gate.files.length > settings.deployMaxFiles) return 'Too many changed files'
  try {
    const forbidden = [...FORBIDDEN_PATHS, ...settings.deployForbiddenPatterns.map(pattern => new RegExp(pattern))]
    if (gate.files.some(file => forbidden.some(pattern => pattern.test(file.old_path) || pattern.test(file.new_path)))) {
      return 'A changed path is forbidden for automatic deployment'
    }
  } catch { return 'Cannot verify the MR diff or configured forbidden patterns' }
  if (gate.additions + gate.deletions > settings.deployMaxLines) return 'Too many changed lines'
}

function diffCounts(diff: string): { additions: number; deletions: number; complete: boolean } {
  let additions = 0, deletions = 0, old = 0, next = 0, hunk = false
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('@@')) {
      if (hunk && (old !== 0 || next !== 0)) return { additions, deletions, complete: false }
      const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:[ \t].*)?$/.exec(line)
      if (!header) return { additions, deletions, complete: false }
      old = Number(header[1] ?? 1); next = Number(header[2] ?? 1); hunk = true
      if (!Number.isSafeInteger(old) || !Number.isSafeInteger(next) || old === 0 && next === 0) return { additions, deletions, complete: false }
    } else if (hunk) {
      if (line.startsWith('+')) { additions++; next-- }
      else if (line.startsWith('-')) { deletions++; old-- }
      else if (line.startsWith(' ')) { old--; next-- }
      else if (line !== '\\ No newline at end of file' && (line !== '' || old !== 0 || next !== 0)) return { additions, deletions, complete: false }
      if (old < 0 || next < 0) return { additions, deletions, complete: false }
    }
  }
  return { additions, deletions, complete: hunk && old === 0 && next === 0 && additions + deletions > 0 }
}

/** Only a complete diff for the source head recorded at merge time can reach the model's decision gate. */
export async function checkDeployChanges(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<Gate> {
  const commands = ctx.commands.withSignal(signal), target = gitlabTarget(ctx.deployment), path = `merge_requests/${record.mrIid}`
  try {
    const [result, versions] = await Promise.all([
      get(commands, target, ChangesSchema, `${path}/changes`),
      pages(commands, target, VersionSchema, `${path}/versions`),
    ])
    const version = latest(versions), changes = result.changes
    const size = version?.real_size
    if (!changes.length || !version || !record.sourceHeadSha || result.sha !== record.sourceHeadSha || version.head_commit_sha !== record.sourceHeadSha || version.state !== 'collected'
      || size == null || String(size).trim() === '' || !Number.isFinite(Number(size)) || Number(size) !== changes.length
      || incomplete(result) || incomplete(version) || changes.some(change => incomplete(change) || !change.diff)) {
      return { reason: 'MR diff is incomplete or does not match the merged source head' }
    }
    const diffSummary = changes.map(change => `${change.old_path} -> ${change.new_path}\n${change.diff}`).join('\n')
    if (diffSummary.length > MAX_DEPLOY_DIFF_CHARS) return { reason: 'MR diff exceeds the deployment decision display limit' }
    const counts = changes.map(change => diffCounts(change.diff))
    if (counts.some(count => !count.complete)) return { reason: 'MR diff contains an incomplete hunk' }
    const additions = counts.reduce((sum, count) => sum + count.additions, 0), deletions = counts.reduce((sum, count) => sum + count.deletions, 0)
    const files = changes.map(({ old_path, new_path }, index) => ({ old_path, new_path, additions: counts[index]!.additions, deletions: counts[index]!.deletions }))
    const gate = { files, additions, deletions, diffSummary }, reason = changeLimitReason(gate, settings)
    return reason ? { reason } : gate
  } catch (error) {
    if (signal?.aborted || error instanceof Error && error.name === 'AbortError') throw error
    return { reason: 'Cannot verify the MR diff or configured forbidden patterns' }
  }
}

const compatibleMr = (mr: GitlabMr, settings: DeliverySettings): boolean => mr.target_branch === settings.deployBranch
  && !(mr.source_project_id && mr.target_project_id && mr.source_project_id !== mr.target_project_id)
  && mr.draft !== true && mr.work_in_progress !== true && !/^(?:draft|wip)\b/i.test(mr.title) && mr.has_conflicts !== true
// GitLab 9.0.2 calculates an unchecked MR's mergeability synchronously in the merge endpoint.
const mergeableMr = (mr: GitlabMr, settings: DeliverySettings): boolean => compatibleMr(mr, settings)
  && (mr.merge_status === 'can_be_merged' || mr.merge_status === 'unchecked')
  && (mr.detailed_merge_status == null || mr.detailed_merge_status === 'mergeable')
const ownTicket = (ctx: SourceContext, iid: number): Ticket | undefined => ctx.tickets.open().find(ticket =>
  ticket.follows?.some(follow => follow.own && !follow.closed && follow.thread === `${SOURCE}:${threadId('mr', iid)}`))
function ready(ticket: Ticket | undefined): ticket is Ticket {
  if (!ticket || !liveTicket(ticket) || ticket.attention || ticket.delivery || waitsForPerson(ticket)) return false
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'ready') return false
  return !ticket.inputs.some(input => {
    if (input.kind !== 'trigger' || !input.human) return false
    if (input.at > report.at || ticket.undelivered.includes(input.id)) return true
    // Older inputs recorded delivery without a read timestamp. Current inputs must have been read before this report.
    return input.readAt === undefined ? !!input.deliveredAt && input.deliveredAt > report.at : !input.readAt || input.readAt >= report.at
  })
}
const recordFor = (ctx: SourceContext, iid: number) => ctx.state.get(KV.gitlab.pendingDeploy(iid))
const same = (a: PendingDeploy | undefined, b: PendingDeploy | undefined) => JSON.stringify(a) === JSON.stringify(b)
function snapshot(ctx: SourceContext, ticket: Ticket, mr: GitlabMr, settings: DeliverySettings): PendingDeploy {
  const origin = ctx.triggers.get(ticket.origin.triggerId), report = latestAssignment(ticket)?.report
  return { ticketId: ticket.id, mrIid: mr.iid, targetBranch: settings.deployBranch, sourceHeadSha: mr.sha ?? '',
    mergeAttempts: 0, channel: origin?.channel && origin.channel.source !== SOURCE ? origin.channel : ticket.channels.find(channel => channel.source !== SOURCE),
    ticketTitle: ticket.title, originText: origin?.text ?? '', afterAttachment: report?.state === 'ready' ? report.afterAttachment : undefined,
    quietUntilDeployed: settings.quietUntilDeployed, state: 'merging', updatedAt: now() }
}

/** Compare-and-set across async API calls; queue any related effect in the same transaction. */
function advance(ctx: SourceContext, before: PendingDeploy, patch: Partial<PendingDeploy>, effect?: (record: PendingDeploy) => void): PendingDeploy | undefined {
  return ctx.atomic(() => {
    if (!same(recordFor(ctx, before.mrIid), before)) return undefined
    const at = now(), changed = patch.state !== undefined && patch.state !== before.state
    const next = { ...before, ...patch, stateStartedAt: changed ? at : before.stateStartedAt ?? before.updatedAt, updatedAt: at }
    if (changed) { delete next.apiErrorCount; delete next.apiErrorSince }
    ctx.state.set(KV.gitlab.pendingDeploy(next.mrIid), next)
    effect?.(next)
    return next
  })
}
const finalId = (record: PendingDeploy) => key('gitlab-deploy-final', String(record.mrIid), record.mergeCommitSha ?? record.sourceHeadSha)
export function deploySuccessText(iid: number, summary: string): string {
  const clean = summary.trim()
    .replace(/^(?:(?:修改完毕|改好了)[，,。！!？?：:；;、.\s]*)+/, '')
    .replace(/(?:[，,。！!？?：:；;、.\s]*(?:已?部署成功)?)+$/, '')
    .replace(/^[，,。！!？?：:；;、.\s]+|[，,。！!？?：:；;、.\s]+$/g, '')
  return /\p{L}/u.test(clean) ? `修改完毕（!${iid}），${clean}，部署成功。` : `修改完毕（!${iid}），部署成功。`
}
export function validateDeploySummary(iid: number, value: string | undefined): string {
  const summary = value?.trim() ?? ''
  if (!/\p{L}/u.test(summary) || /[\r\n\v\f\u0085\u2028\u2029]/.test(value ?? '')
    || /[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|\[[^\r\n]*\]\s*\(/i.test(summary)
    || /\/\/[^\s/]+/.test(summary)) throw new Error('summary must be readable text on one line and without links')
  checkedImText(deploySuccessText(iid, summary))
  return summary
}
function terminal(ctx: SourceContext, before: PendingDeploy, state: 'held' | 'manual' | 'failed', reason: string, notice: string, id = finalId(before)): void {
  advance(ctx, before, { state, terminalReason: reason }, record => {
    if (record.channel) ctx.notify({ id, channel: record.channel, kind: 'notice', text: `!${record.mrIid} ${notice}` })
  })
}
const mergeFailed = (ctx: SourceContext, record: PendingDeploy, reason: string) => terminal(ctx, record, 'failed', reason, '自动合并没成功，麻烦手动处理一下。')
const drifted = (ctx: SourceContext, record: PendingDeploy) => terminal(ctx, record, 'manual', 'Target branch HEAD changed', '目标分支状态有变化，麻烦手动确认后再部署。')
const jobTaken = (ctx: SourceContext, record: PendingDeploy) => terminal(ctx, record, 'manual', 'The deploy job is no longer manual', '测试部署有变动，麻烦手动确认一下。')
const deliveryDisabled = (ctx: SourceContext, record: PendingDeploy) => terminal(ctx, record, 'manual', 'Automatic delivery settings changed', '自动合并或部署的设置变了，麻烦手动处理一下。')
const holdChanges = (ctx: SourceContext, record: PendingDeploy, reason: string) =>
  terminal(ctx, record, 'held', reason, '已经合并了，这次改动需要手动确认后再部署。')

/** A disabled Source must settle every active delivery, including records left after their ticket ended. */
export function stopPendingDeploys(ctx: SourceContext): void {
  for (const name of ctx.state.keys(KV.gitlab.pendingDeploy)) {
    const record = ctx.state.get(name)
    if (!record || !activeDeploy(record)) continue
    const id = finalId(record), status = ctx.noticeStatus(id)
    if (record.state === 'reporting' && status === 'sent') { advance(ctx, record, { state: 'reported' }); continue }
    // A success notice may already be queued while the record is still reporting.
    terminal(ctx, record, 'manual', 'GitLab deployment monitoring disabled', '自动部署监控关了，麻烦手动确认一下。',
      status ? key('gitlab-deploy-monitor-stopped', id) : id)
  }
}

/** The deploy record must exist before threadClosed can emit ticket.ended and its normal merge notice. */
export function observeDeliveryMr(ctx: SourceContext, mr: GitlabMr, settings: DeliverySettings): void {
  ctx.atomic(() => {
    const before = recordFor(ctx, mr.iid)
    if (mr.state === 'merged' && (!before || before.state === 'merging')) {
      const ticket = ownTicket(ctx, mr.iid)
      if (settings.autoDeploy && (before || ticket && mr.target_branch === settings.deployBranch)) {
        const source = before?.mergeRequestedSha ? before : ticket ? snapshot(ctx, ticket, mr, settings) : before!
        const at = now()
        const record: PendingDeploy = { ...source, mergeAttempts: before?.mergeAttempts ?? 0, mergeStartedAt: before?.mergeStartedAt,
          mergeCommitSha: mr.merge_commit_sha || undefined, quietUntilDeployed: settings.quietUntilDeployed,
          state: 'awaiting_pipeline', stateStartedAt: at, updatedAt: at, apiErrorCount: undefined, apiErrorSince: undefined }
        ctx.state.set(KV.gitlab.pendingDeploy(mr.iid), record)
        if (!compatibleMr(mr, settings) || !record.sourceHeadSha || mr.sha && mr.sha !== record.sourceHeadSha) {
          terminal(ctx, record, 'held', 'The merged MR does not match its authorized source head or target', '已经合并了，但还不能确认能否自动部署，麻烦手动处理一下。')
        }
      } else if (before) {
        // Auto-merge alone retains the ordinary MR completion notice and needs no deploy record.
        ctx.state.set(KV.gitlab.pendingDeploy(mr.iid), undefined)
      }
    } else if (before?.state === 'merging') {
      if (mr.state === 'closed') mergeFailed(ctx, before, 'MR closed before automatic merge completed')
      else if (mergeExpired(before)) mergeFailed(ctx, before, 'Automatic merge timed out')
    }
    observeMr(ctx, mr)
  })
}

const MERGE_ATTEMPTS = 3, MERGE_TIMEOUT_MS = 180_000
const mergeExpired = (record: PendingDeploy) => !(Date.now() - Date.parse(record.mergeStartedAt ?? record.updatedAt) < MERGE_TIMEOUT_MS)
const mergeBudgetUsed = (record: PendingDeploy) => record.mergeAttempts >= MERGE_ATTEMPTS || mergeExpired(record)
function releaseMergeIntent(ctx: SourceContext, before: PendingDeploy, attempted = true, conflictSha = before.mergeConflictSha): void {
  const attempts = before.mergeAttempts - (attempted ? 0 : 1)
  if (attempts >= MERGE_ATTEMPTS || mergeExpired(before)) mergeFailed(ctx, before, 'Automatic merge retry or time limit reached')
  else advance(ctx, before, { mergeRequestedSha: undefined, mergeConflictSha: conflictSha, mergeAttempts: attempts })
}
function mergeJobsGreen(jobs: Job[], settings: DeliverySettings): boolean {
  const required = jobs.filter(job => !job.allowFailure)
  return required.length > 0 && required.every(job => job.status === 'success')
    && settings.autoMergeJobs.every(name => required.some(job => job.name === name))
}

function deploymentJobs(jobs: Job[], settings: DeliverySettings) {
  const deploy = jobs.find(job => job.name === settings.deployJob)
  const required = jobs.filter(job => job.name !== settings.deployJob && (!job.allowFailure || settings.deployVerifyJobs.includes(job.name)))
  const green = settings.deployVerifyJobs.every(name => required.some(job => job.name === name && job.status === 'success'))
    && required.every(job => job.status === 'success')
  return { deploy, required, green }
}
const MergeResultSchema = z.object({ state: z.string().nullish(), sha: z.string().nullish(), merge_commit_sha: z.string().nullish(), merged_at: z.string().nullish() })

export async function maybeAutoMerge(ctx: SourceContext, mr: GitlabMr, settings: DeliverySettings, pipeline: GitlabPipeline | undefined, signal?: AbortSignal): Promise<void> {
  let before = recordFor(ctx, mr.iid)
  if (before && before.state !== 'merging') return
  if (before && mergeExpired(before)) { mergeFailed(ctx, before, 'Automatic merge timed out'); return }
  if (mr.state !== 'opened') return
  if (!settings.autoMerge) { if (before) deliveryDisabled(ctx, before); return }
  const ticket = ownTicket(ctx, mr.iid)
  if (before && (!ticket || ticket.id !== before.ticketId)) { mergeFailed(ctx, before, 'The owning ticket is no longer open'); return }
  if (before?.mergeRequestedSha) {
    if (before.mergeRequestedSha === mr.sha) return // An uncertain PUT is reconciled by reading the MR, never blindly replayed.
    releaseMergeIntent(ctx, before)
    before = recordFor(ctx, mr.iid)
    if (before?.state !== 'merging') return
  }
  if (before && mergeBudgetUsed(before)) { mergeFailed(ctx, before, 'Automatic merge retry limit reached'); return }
  if (ctx.processingPaused() || !ready(ticket) || !mergeableMr(mr, settings) || !mr.sha || before?.mergeConflictSha === mr.sha
    || pipeline?.status !== 'success' || pipeline.sha !== mr.sha || pipeline.ref !== mr.source_branch) return
  if (!mergeJobsGreen(await pipelineJobs(ctx, pipeline, signal), settings)) return
  const intent = ctx.atomic(() => {
    const current = ownTicket(ctx, mr.iid)
    if (!same(recordFor(ctx, mr.iid), before) || !ready(current) || current.id !== ticket.id || ctx.processingPaused()
      || JSON.stringify(settingsOf(ctx)) !== JSON.stringify(settings)) return undefined
    if (before && mergeExpired(before)) { mergeFailed(ctx, before, 'Automatic merge timed out'); return undefined }
    const record: PendingDeploy = { ...snapshot(ctx, current, mr, settings), mergeRequestedSha: mr.sha!, mergeAttempts: (before?.mergeAttempts ?? 0) + 1,
      mergeConflictSha: before?.mergeConflictSha, mergeStartedAt: before?.mergeStartedAt ?? now() }
    ctx.state.set(KV.gitlab.pendingDeploy(mr.iid), record)
    return record
  })
  if (!intent) return
  let confirmed: GitlabMr, sourceHead: string | undefined
  try {
    confirmed = await readMr(ctx, mr.iid, signal)
    if (confirmed.state === 'opened' && confirmed.sha === intent.mergeRequestedSha && confirmed.source_branch === mr.source_branch && mergeableMr(confirmed, settings)) {
      sourceHead = await branchHead(ctx, confirmed.source_branch, signal)
    }
    signal?.throwIfAborted()
  } catch (error) {
    releaseMergeIntent(ctx, intent, false)
    throw error
  }
  if (confirmed.state !== 'opened') { observeDeliveryMr(ctx, confirmed, settingsOf(ctx)); return }
  if (mergeExpired(intent)) { mergeFailed(ctx, intent, 'Automatic merge timed out'); return }
  const current = ownTicket(ctx, mr.iid)
  // The MR's SHA can lag behind a new push. The actual branch HEAD must agree with the MR and the green pipeline.
  if (sourceHead !== intent.mergeRequestedSha || !ready(current) || current.id !== intent.ticketId || ctx.processingPaused()
    || JSON.stringify(settingsOf(ctx)) !== JSON.stringify(settings)) {
    releaseMergeIntent(ctx, intent, false); return
  }
  // A fresh ready report may have arrived during the MR read. Freeze its explicitly selected image before the PUT.
  const requested = advance(ctx, intent, { afterAttachment: latestAssignment(current)?.report?.afterAttachment })
  if (!requested) return
  const commands = ctx.commands.withSignal(signal), target = gitlabTarget(ctx.deployment)
  let result: z.infer<typeof MergeResultSchema>
  try {
    result = await send(commands, target, MergeResultSchema, `merge_requests/${mr.iid}/merge`,
      { method: 'PUT', fields: [`sha=${requested.mergeRequestedSha}`], typedFields: ['merge_when_pipeline_succeeds=false'] })
  } catch (error) {
    if (error instanceof CliError && error.code === 409) { releaseMergeIntent(ctx, requested, true, requested.mergeRequestedSha); return }
    if (error instanceof CliError && (error.code === 405 || error.code === 406)) { mergeFailed(ctx, requested, `GitLab refused the merge (HTTP ${error.code})`); return }
    signal?.throwIfAborted()
    const observed = await readMr(ctx, mr.iid, signal)
    if (observed.state !== 'opened') { observeDeliveryMr(ctx, observed, settingsOf(ctx)); return }
    // No confirmed refusal: a lost response may still correspond to a successful merge.
    throw error
  }
  const merged = result.state === 'merged' && result.merge_commit_sha
    ? { ...confirmed, ...result, state: 'merged' } : await readMr(ctx, mr.iid, signal)
  if (merged.state !== 'opened') observeDeliveryMr(ctx, merged, settingsOf(ctx))
}

function deliveryTimedOut(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings): boolean {
  if (record.state !== 'awaiting_pipeline' && record.state !== 'awaiting_decision' && record.state !== 'deploying') return false
  if (Date.now() - Date.parse(record.stateStartedAt ?? record.updatedAt) < settings.deployWaitSeconds * 1000) return false
  const notice = record.state === 'awaiting_pipeline' ? '合并后一直没等到测试部署，麻烦手动确认一下。'
    : record.state === 'deploying' ? '等了很久还没拿到部署结果，麻烦手动确认一下。' : '自动部署等太久了，麻烦手动确认一下。'
  terminal(ctx, record, 'manual', `${record.state} timed out`, notice)
  return true
}

async function awaitingPipeline(ctx: SourceContext, before: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<void> {
  let record = before
  if (!record.mergeCommitSha) {
    const mr = await readMr(ctx, record.mrIid, signal)
    if (mr.state !== 'merged' || !mr.merge_commit_sha || !compatibleMr(mr, settings) || mr.sha && mr.sha !== record.sourceHeadSha) {
      terminal(ctx, record, 'held', 'Cannot confirm the merge commit', '合并的是哪个版本还没确认，麻烦手动检查一下。'); return
    }
    const updated = advance(ctx, record, { mergeCommitSha: mr.merge_commit_sha })
    if (!updated) return
    record = updated
  }
  const sha = record.mergeCommitSha!
  if (await branchHead(ctx, record.targetBranch, signal) !== sha) { drifted(ctx, record); return }
  const pipeline = await pipelineForCommit(ctx, record.targetBranch, sha, signal)
  if (!pipeline) return
  if (failed(pipeline.status)) { terminal(ctx, record, 'failed', 'The target pipeline failed or was canceled', '合并后的流水线没跑通，麻烦手动处理一下。'); return }
  const { deploy, required, green } = deploymentJobs(await pipelineJobs(ctx, pipeline, signal), settings)
  if (required.some(job => failed(job.status))) { terminal(ctx, record, 'failed', 'A required verification job failed or was canceled', '合并后的验证没跑通，麻烦手动处理一下。'); return }
  // GitLab can leave a manual job in created briefly even after all preceding jobs turn green.
  if (deploy && deploy.status !== 'manual' && deploy.status !== 'created') { jobTaken(ctx, record); return }
  if (!deploy || deploy.status !== 'manual' || !green) return
  const gate = await checkDeployChanges(ctx, record, settings, signal)
  if ('reason' in gate) { holdChanges(ctx, record, gate.reason); return }
  if (await branchHead(ctx, record.targetBranch, signal) !== sha) { drifted(ctx, record); return }
  if (deliveryTimedOut(ctx, record, settings) || JSON.stringify(settingsOf(ctx)) !== JSON.stringify(settings)) return
  const card = { kind: 'deploy_gate', ticket_id: record.ticketId, ticket_title: record.ticketTitle.slice(0, 200), origin_text: record.originText.slice(0, 1200),
    mr_iid: record.mrIid, sha, files: gate.files, file_count: gate.files.length, additions: gate.additions, deletions: gate.deletions,
    diff_summary: gate.diffSummary, diff_truncated: false,
    ...(record.afterAttachment ? { after_attachment_id: record.afterAttachment.id } : {}),
    instruction: 'Judge the change in scope and risk; use orchestrator_deploy_decide with this MR and SHA. Deploy only a small, safe change. Write a short, colloquial Chinese summary: what changed, one line, no links or 修改完毕/部署成功. Choose manual if uncertain. The host sends the final notice.' }
  advance(ctx, record, { state: 'awaiting_decision', pipelineId: pipeline.id, deployJobId: deploy.id,
    gateJobs: { deployJob: settings.deployJob, deployVerifyJobs: settings.deployVerifyJobs },
    deadlineAt: new Date(Math.min(Date.now() + settings.deployDecisionSeconds * 1000, 8.64e15)).toISOString() },
  () => ctx.mainRelay(`deploy-gate:${record.mrIid}:${sha}`, JSON.stringify(card)))
}

/** Only the selected manual job may be played, and the last HEAD read is immediately before the durable play intent. */
async function stillManual(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<boolean> {
  if (!record.deployJobId || !record.mergeCommitSha) { jobTaken(ctx, record); return false }
  // The decision itself may have arrived while these reads were in flight. A stale HEAD or job still ends that gate.
  const changed = (stop: (ctx: SourceContext, record: PendingDeploy) => void) => {
    const current = recordFor(ctx, record.mrIid)
    if (current?.state === 'awaiting_decision' && current.mergeCommitSha === record.mergeCommitSha && current.deployJobId === record.deployJobId) stop(ctx, current)
    return false
  }
  const job = await readJob(ctx, record.deployJobId, signal)
  if (job?.id !== record.deployJobId || job.name !== settings.deployJob || job.status !== 'manual') return changed(jobTaken)
  if (await branchHead(ctx, record.targetBranch, signal) !== record.mergeCommitSha) return changed(drifted)
  return true
}
function decisionFinished(ctx: SourceContext, record: PendingDeploy): boolean {
  if (record.decision === 'manual') {
    terminal(ctx, record, 'manual', 'Main Session requested manual delivery', '已经合并了，麻烦确认一下，再手动部署。'); return true
  }
  if (!record.decision && (!record.deadlineAt || !(Date.now() < Date.parse(record.deadlineAt)))) {
    terminal(ctx, record, 'manual', 'Deployment decision timed out', '等了很久还没确认能否部署，麻烦手动处理一下。'); return true
  }
  return false
}

/** A decision authorizes only the selected pipeline and job, with every verification still green at play time. */
async function verifiedBeforePlay(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<boolean> {
  const verify = async () => {
    const pipeline = await pipelineForCommit(ctx, record.targetBranch, record.mergeCommitSha!, signal)
    if (!pipeline || pipeline.id !== record.pipelineId) {
      terminal(ctx, record, 'manual', 'The selected target pipeline was replaced or is missing', '合并后的流水线有变动，麻烦手动确认一下。')
      return false
    }
    if (failed(pipeline.status)) {
      terminal(ctx, record, 'failed', 'The target pipeline failed or was canceled', '合并后的流水线没跑通，麻烦手动处理一下。')
      return false
    }
    const { deploy, required, green } = deploymentJobs(await pipelineJobs(ctx, pipeline, signal), settings)
    if (required.some(job => failed(job.status))) {
      terminal(ctx, record, 'failed', 'A required verification job failed or was canceled', '合并后的验证没跑通，麻烦手动处理一下。'); return false
    }
    if (!deploy || deploy.id !== record.deployJobId || deploy.status !== 'manual') { jobTaken(ctx, record); return false }
    if (required.some(job => job.status === 'pending' || job.status === 'running')) return false
    if (!green) {
      terminal(ctx, record, 'manual', 'Required verification is no longer confirmed green', '验证还没全部通过，麻烦手动确认后再部署。'); return false
    }
    return true
  }
  // A newer pipeline may appear during pagination, or jobs on the same pipeline may have been retried.
  return await verify() && await verify()
}

async function rejectedPlay(ctx: SourceContext, record: PendingDeploy, signal?: AbortSignal): Promise<void> {
  const job = record.deployJobId ? await readJob(ctx, record.deployJobId, signal).catch(() => undefined) : undefined
  if (job && job.id === record.deployJobId && job.status !== 'manual') {
    terminal(ctx, record, 'manual', `GitLab refused play (HTTP ${record.playRejectionCode}); the job is no longer manual`, '测试部署可能已经触发了，麻烦手动确认一下。')
  } else {
    terminal(ctx, record, 'failed', `GitLab refused play (HTTP ${record.playRejectionCode})`, '没能自动触发测试部署，麻烦手动处理一下。')
  }
}

function decisionSettingsMatch(record: PendingDeploy, settings: DeliverySettings): boolean {
  return settings.autoDeploy && record.targetBranch === settings.deployBranch && record.gateJobs?.deployJob === settings.deployJob
    && JSON.stringify(record.gateJobs.deployVerifyJobs) === JSON.stringify(settings.deployVerifyJobs)
}

async function awaitingDecision(ctx: SourceContext, before: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<void> {
  if (decisionFinished(ctx, before)) return
  if (!decisionSettingsMatch(before, settings)) { deliveryDisabled(ctx, before); return }
  let record = before
  try {
    if (!await stillManual(ctx, before, settings, signal)) return
    const current = recordFor(ctx, before.mrIid)
    if (!current || current.state !== 'awaiting_decision' || current.mergeCommitSha !== before.mergeCommitSha) return
    record = current
    if (decisionFinished(ctx, record) || !record.decision || ctx.processingPaused()) return
    const currentSettings = settingsOf(ctx)
    if (!decisionSettingsMatch(record, currentSettings)) { deliveryDisabled(ctx, record); return }
    const gate = await checkDeployChanges(ctx, record, currentSettings, signal)
    if ('reason' in gate) { holdChanges(ctx, record, gate.reason); return }
    if (!await verifiedBeforePlay(ctx, record, currentSettings, signal) || !await stillManual(ctx, record, currentSettings, signal)) return
    // Apply any limits changed while the fresh GitLab reads were in flight, before persisting play intent.
    const liveSettings = settingsOf(ctx)
    if (!decisionSettingsMatch(record, liveSettings)) { deliveryDisabled(ctx, record); return }
    const reason = changeLimitReason(gate, liveSettings)
    if (reason) { holdChanges(ctx, record, reason); return }
    if (ctx.processingPaused() || deliveryTimedOut(ctx, record, liveSettings)) return
  } catch (error) {
    if (signal?.aborted || error instanceof Error && error.name === 'AbortError') throw error
    const current = recordFor(ctx, before.mrIid)
    if (current?.state !== 'awaiting_decision' || current.mergeCommitSha !== before.mergeCommitSha || current.decision !== 'deploy') throw error
    terminal(ctx, current, 'manual', 'Cannot revalidate the target pipeline and deploy job', '部署前没能重新确认流水线和部署任务，麻烦手动处理一下。'); return
  }
  signal?.throwIfAborted()
  const deploying = advance(ctx, record, { state: 'deploying' })
  if (!deploying) return
  // An interrupted or ambiguous play is never replayed. The next poll reconciles the recorded job itself.
  try {
    await call(ctx.commands.withSignal(signal), gitlabTarget(ctx.deployment), `jobs/${deploying.deployJobId}/play`, { method: 'POST' })
  } catch (error) {
    if (!(error instanceof CliError) || error.code === undefined || error.code < 400 || error.code >= 500) throw error
    // Persist a definite refusal before the follow-up read, so restart cannot claim a human's deployment as ours.
    const rejected = advance(ctx, deploying, { state: 'play_rejected', playRejectionCode: error.code })
    if (rejected) await rejectedPlay(ctx, rejected, signal)
  }
}

function finalAttachment(ctx: SourceContext, record: PendingDeploy): StoredImageRef | undefined {
  const image = storedImages([record.afterAttachment])[0], storage = ctx.attachments
  if (!image || !record.channel || !storage || !['image/png', 'image/jpeg', 'image/gif'].includes(image.mediaType)) return undefined
  try {
    const bytes = storage.size(image.id)
    if (storage.has(image.id) && bytes !== undefined && Math.max(bytes, image.bytes) <= Math.min(storage.imageLimits.maxImageBytes, storage.imageLimits.maxMessageImageBytes)
      && ctx.supportsAttachments(record.channel, [image])) return image
  } catch { /* The success notice is still useful without its optional image. */ }
  return undefined
}
function reporting(ctx: SourceContext, record: PendingDeploy): void {
  ctx.atomic(() => {
    if (!same(recordFor(ctx, record.mrIid), record)) return
    const id = finalId(record), status = ctx.noticeStatus(id)
    if (status === 'sent') { advance(ctx, record, { state: 'reported' }); return }
    if (!record.channel || status === 'dropped') { advance(ctx, record, { state: 'failed', terminalReason: 'Deployment succeeded but its originating channel is unavailable' }); return }
    if (status === 'pending') return
    let summary: string
    try { summary = validateDeploySummary(record.mrIid, record.decisionSummary) } catch { summary = '' }
    const image = finalAttachment(ctx, record)
    ctx.notify({ id, channel: record.channel, kind: 'notice', text: deploySuccessText(record.mrIid, summary), ...(image ? { attachments: [image] } : {}) })
  })
}
async function trackDeployment(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings, signal?: AbortSignal): Promise<void> {
  if (!record.deployJobId) { jobTaken(ctx, record); return }
  const job = await readJob(ctx, record.deployJobId, signal)
  if (deliveryTimedOut(ctx, record, settings)) return
  if (job?.id !== record.deployJobId) { jobTaken(ctx, record); return }
  if (job.status === 'success') {
    const updated = advance(ctx, record, { state: 'reporting' })
    if (updated) reporting(ctx, updated)
  } else if (failed(job.status)) terminal(ctx, record, 'failed', 'The selected deploy job failed or was canceled', '测试部署没成功，麻烦手动处理一下。')
  else if (job.status === 'manual' || job.status === 'skipped') terminal(ctx, record, 'manual', 'The recorded play did not start the deploy job', '没能确认测试部署已启动，麻烦手动处理一下。')
}

const API_ERROR_LIMIT = 3, API_ERROR_TIMEOUT_MS = 180_000
function deliveryApiFailed(ctx: SourceContext, record: PendingDeploy, settings: DeliverySettings): void {
  if (record.state === 'merging') {
    if (mergeExpired(record)) mergeFailed(ctx, record, 'Could not confirm the merge within its time limit')
    return
  }
  if (record.state !== 'awaiting_pipeline' && record.state !== 'awaiting_decision' && record.state !== 'deploying') return
  if (deliveryTimedOut(ctx, record, settings)) return
  const count = (record.apiErrorCount ?? 0) + 1, since = record.apiErrorSince ?? now()
  if (count >= API_ERROR_LIMIT || !(Date.now() - Date.parse(since) < API_ERROR_TIMEOUT_MS)) {
    terminal(ctx, record, 'manual', 'Consecutive GitLab delivery API errors', '一直查不到 GitLab 的部署状态，麻烦手动确认一下。')
  } else advance(ctx, record, { apiErrorCount: count, apiErrorSince: since })
}

/** Continue delivery after ticket closure or a process restart. A bad MR does not hold up other records. */
export async function pollPendingDeploys(ctx: SourceContext, signal?: AbortSignal, observed = new Set<number>()): Promise<void> {
  const errors: number[] = []
  if (!ctx.config<GitlabConfig>(SOURCE)) { stopPendingDeploys(ctx); return }
  for (const name of ctx.state.keys(KV.gitlab.pendingDeploy)) {
    if (signal?.aborted) return
    if (!ctx.config<GitlabConfig>(SOURCE)) { stopPendingDeploys(ctx); return }
    const record = ctx.state.get(name)
    if (!record || !activeDeploy(record)) continue
    try {
      const settings = settingsOf(ctx)
      if (deliveryTimedOut(ctx, record, settings)) continue
      if (record.state === 'reporting') reporting(ctx, record)
      else if (record.state === 'play_rejected') await rejectedPlay(ctx, record, signal)
      else if (record.state === 'deploying') await trackDeployment(ctx, record, settings, signal)
      else if (record.state === 'merging') {
        if (mergeExpired(record)) { mergeFailed(ctx, record, 'Automatic merge timed out'); continue }
        if (observed.has(record.mrIid)) continue
        const mr = await readMr(ctx, record.mrIid, signal)
        if (mr.state !== 'opened') observeDeliveryMr(ctx, mr, settings)
        else await maybeAutoMerge(ctx, mr, settings, settings.autoMerge && mr.sha ? await pipelineForCommit(ctx, mr.source_branch, mr.sha, signal) : undefined, signal)
      } else if (!settings.autoDeploy || record.targetBranch !== settings.deployBranch) deliveryDisabled(ctx, record)
      else if (record.state === 'awaiting_pipeline') await awaitingPipeline(ctx, record, settings, signal)
      else if (record.state === 'awaiting_decision') await awaitingDecision(ctx, record, settings, signal)
      if (!ctx.config<GitlabConfig>(SOURCE)) { stopPendingDeploys(ctx); return }
      const current = recordFor(ctx, record.mrIid)
      if (current && activeDeploy(current) && !deliveryTimedOut(ctx, current, settingsOf(ctx)) && current.apiErrorCount) {
        advance(ctx, current, { apiErrorCount: undefined, apiErrorSince: undefined })
      }
    } catch {
      if (signal?.aborted) return
      if (!ctx.config<GitlabConfig>(SOURCE)) { stopPendingDeploys(ctx); return }
      const current = recordFor(ctx, record.mrIid)
      if (current && activeDeploy(current)) deliveryApiFailed(ctx, current, settingsOf(ctx))
      errors.push(record.mrIid)
    }
  }
  if (!ctx.config<GitlabConfig>(SOURCE)) stopPendingDeploys(ctx)
  if (errors.length) throw new Error(`Cannot advance GitLab delivery for ${errors.map(iid => `!${iid}`).join(', ')}`)
}
