/** GitLab Source: tracks ticket-bound merge requests, CI, and opted-in delivery after ticket closure. */
import type { Context } from '../runtime/context.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { GitlabProjectSchema } from '../deployment.ts'
import { KV } from '../kv.ts'
import { mergeRequestsOf, readMr, type GitlabMr } from './gitlab-mr.ts'
import { deliverySettings, maybeAutoMerge, observeDeliveryMr, pipelineForCommit, pollPendingDeploys, stopPendingDeploys } from './gitlab-deploy.ts'
import { SOURCE, pipelineTrigger, threadId } from './gitlab-trigger.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

const ConfigSchema = GitlabProjectSchema.extend({
  pollSeconds: z.number().int().min(10).max(3600).default(60),
  autoMerge: z.boolean().optional(),
  autoMergeJobs: z.string().optional(),
  autoDeploy: z.boolean().optional(),
  quietUntilDeployed: z.boolean().optional(),
  deployBranch: z.string().trim().min(1).optional(),
  deployVerifyJobs: z.string().optional(),
  deployJob: z.string().trim().min(1).optional(),
  deployMaxFiles: z.number().int().nonnegative().optional(),
  deployMaxLines: z.number().int().nonnegative().optional(),
  deployDecisionSeconds: z.number().int().positive().optional(),
  deployWaitSeconds: z.number().int().positive().optional(),
  deployForbiddenPatterns: z.string().optional(),
}).strict()
export type GitlabConfig = z.infer<typeof ConfigSchema>
export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '跟踪工单关联的 MR 和 CI。', en: 'Tracks merge requests and CI belonging to tickets.' },
  schema: ConfigSchema,
  fields: [
    { key: 'host', type: 'text', label: { zh: '实例地址', en: 'Instance host' }, hint: { zh: '不含 https://，例如 gitlab.example.com。', en: 'Without https://, for example gitlab.example.com.' } },
    { key: 'project', type: 'text', label: { zh: '项目路径', en: 'Project path' }, hint: { zh: '例如 group/project。', en: 'For example group/project.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 glab', en: 'Agent glab' } },
    { key: 'pollSeconds', type: 'number', min: 10, max: 3600, advanced: true, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'autoMerge', type: 'switch', label: { zh: '宿主自动合并', en: 'Host auto-merge' },
      hint: { zh: '工单 ready 且当前源分支必需 CI 全绿后合并。', en: 'Merge after the ticket is ready and required CI on the source head passes.' } },
    { key: 'autoDeploy', type: 'switch', label: { zh: '自动部署测试', en: 'Automatic test deployment' },
      hint: { zh: '合并后通过变更门禁，并经主会话裁决才触发部署。', en: 'Deploy after merge, change checks and the main Session decision.' } },
    { key: 'autoMergeJobs', type: 'text', advanced: true, label: { zh: '必需 MR 作业（逗号分隔）', en: 'Required MR jobs (comma separated)' } },
    { key: 'quietUntilDeployed', type: 'switch', default: true, advanced: true, label: { zh: '部署完成前保持静默', en: 'Stay quiet until deployed' },
      hint: { zh: '启用自动部署时，合并后只发最终部署通知或人工接手提醒。', en: 'With auto-deploy, send only the final deployment notice or handoff.' } },
    { key: 'deployBranch', type: 'text', default: 'main', advanced: true, label: { zh: '目标分支', en: 'Target branch' } },
    { key: 'deployVerifyJobs', type: 'text', default: 'verify', advanced: true, label: { zh: '部署前验证作业（逗号分隔）', en: 'Pre-deployment verification jobs (comma separated)' } },
    { key: 'deployJob', type: 'text', default: 'deploy_test', advanced: true, label: { zh: '测试部署作业', en: 'Test deployment job' } },
    { key: 'deployMaxFiles', type: 'number', min: 0, max: Number.MAX_SAFE_INTEGER, default: 5, advanced: true, label: { zh: '最多变更文件数', en: 'Maximum changed files' } },
    { key: 'deployMaxLines', type: 'number', min: 0, max: Number.MAX_SAFE_INTEGER, default: 200, advanced: true, label: { zh: '最多增删行数', en: 'Maximum added and deleted lines' } },
    { key: 'deployDecisionSeconds', type: 'number', min: 1, max: Number.MAX_SAFE_INTEGER, default: 300, advanced: true, label: { zh: '裁决时限 / 秒', en: 'Decision deadline / seconds' } },
    { key: 'deployWaitSeconds', type: 'number', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1800, advanced: true, label: { zh: '自动部署等待时限 / 秒', en: 'Deployment wait limit / seconds' } },
    { key: 'deployForbiddenPatterns', type: 'text', advanced: true, label: { zh: '额外禁区路径正则（逗号分隔）', en: 'Additional forbidden path regexes (comma separated)' } },
  ],
  health: ['gitlab'],
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_HOST', description: { zh: 'GitLab 实例地址', en: 'GitLab instance host' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT', description: { zh: 'GitLab 项目路径', en: 'GitLab project path' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ACCOUNT', description: { zh: '智能体的 GitLab 账号', en: 'Agent GitLab account' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL', description: { zh: '智能体的提交邮箱', en: 'Agent commit email' } },
      { key: 'DSH_SUPERAGENT_GITLAB_AUTO_MERGE', description: { zh: '是否由宿主自动合并', en: 'Whether the host owns automatic merges' } },
      { key: 'DSH_SUPERAGENT_GITLAB_AUTO_DEPLOY', description: { zh: '是否由宿主自动部署测试', en: 'Whether the host owns automatic test deployments' } },
      { key: 'DSH_SUPERAGENT_GITLAB_QUIET_UNTIL_DEPLOYED', description: { zh: '是否由宿主发送最终部署通知', en: 'Whether the host sends the final deployment notice' } },
      { key: 'DSH_SUPERAGENT_GITLAB_DEPLOY_BRANCH', description: { zh: '自动交付目标分支', en: 'Automatic delivery target branch' } },
    ],
    values: ({ deployment, config }) => {
      const settings = deliverySettings(config)
      return { DSH_SUPERAGENT_GITLAB_HOST: deployment.forge.host, DSH_SUPERAGENT_GITLAB_PROJECT: deployment.repository,
        DSH_SUPERAGENT_GITLAB_ACCOUNT: deployment.forge.login, DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: deployment.forge.noreply,
        DSH_SUPERAGENT_GITLAB_AUTO_MERGE: String(settings.autoMerge), DSH_SUPERAGENT_GITLAB_AUTO_DEPLOY: String(settings.autoDeploy),
        DSH_SUPERAGENT_GITLAB_QUIET_UNTIL_DEPLOYED: String(settings.quietUntilDeployed), DSH_SUPERAGENT_GITLAB_DEPLOY_BRANCH: settings.deployBranch }
    },
  },
}

export async function pollMr(ctx: SourceContext, mr: GitlabMr, signal?: AbortSignal): Promise<void> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  if (!config) { stopPendingDeploys(ctx); return }
  const settings = deliverySettings(config)
  if (mr.state !== 'opened') { observeDeliveryMr(ctx, mr, settings); return }
  ctx.threads.patch(`${SOURCE}:${threadId('mr', mr.iid)}`, { targetBranch: mr.target_branch ?? undefined })
  const automatic = settings.autoMerge || settings.autoDeploy
  const pipeline = automatic && mr.sha ? await pipelineForCommit(ctx, mr.source_branch, mr.sha, signal) : undefined
  // Preserve the old observation-only source when automatic delivery is disabled.
  const matching = automatic ? pipeline : mr.head_pipeline?.sha === mr.sha ? mr.head_pipeline : undefined
  const status = matching?.status ?? 'unknown'
  const fingerprint = key(mr.sha ?? '', String(matching?.id ?? ''), status)
  const previous = ctx.state.get(KV.gitlab.ci(mr.iid))
  const revision = previous ? previous.revision + 1 : 0
  if (previous?.fingerprint !== fingerprint) {
    if (previous || status === 'failed' || status === 'canceled') {
      const summary = `GitLab MR !${mr.iid} pipeline: ${status}${matching?.web_url ? ` (${matching.web_url})` : ''}.`
      await ctx.receive(pipelineTrigger({ kind: 'mr', iid: mr.iid, host: ctx.deployment.forge.host, project: ctx.deployment.repository },
        revision, summary, mr.author?.username ?? ctx.deployment.forge.login))
    }
    ctx.state.set(KV.gitlab.ci(mr.iid), { fingerprint, revision })
  }
  ctx.threads.describe(`${SOURCE}:${threadId('mr', mr.iid)}`, { facts: {
    ci: { label: 'CI', value: status, ...status === 'failed' || status === 'canceled' ? { problem: true } : {} },
    autoMerge: mr.auto_merge_enabled || mr.merge_when_pipeline_succeeds ? { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } } : null,
  } })
  if (settings.autoMerge || ctx.state.get(KV.gitlab.pendingDeploy(mr.iid))?.state === 'merging') await maybeAutoMerge(ctx, mr, settings, pipeline, signal)
}

const sourceOff = (ctx: SourceContext): boolean => !ctx.config<GitlabConfig>(SOURCE) || ctx.configured() && ctx.deployment.forge.kind !== 'gitlab'
export async function pollGitlab(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  if (sourceOff(ctx)) { stopPendingDeploys(ctx); return }
  const ids = [...new Set(ctx.tickets.open().flatMap(ticket => mergeRequestsOf(ticket, true)))]
  const errors: string[] = []
  const observed = new Set<number>()
  for (const iid of ids) {
    if (signal?.aborted) return
    if (sourceOff(ctx)) { stopPendingDeploys(ctx); return }
    try { await pollMr(ctx, await readMr(ctx, iid, signal), signal); observed.add(iid) }
    catch { if (!signal?.aborted) errors.push(`!${iid}`) }
  }
  try { await pollPendingDeploys(ctx, signal, observed) }
  catch (error) {
    if (!signal?.aborted) {
      if (!errors.length) throw error
      errors.push(String(error))
    }
  }
  if (errors.length) throw new Error(`Cannot read merge requests ${errors.join(', ')}`)
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  try {
    if (!ctx.configured()) { ctx.report('gitlab', health('paused', 'setupPending')); return }
    while (!signal.aborted) {
      const config = ctx.config<GitlabConfig>(SOURCE)
      if (!config || ctx.deployment.forge.kind !== 'gitlab') {
        stopPendingDeploys(ctx)
        ctx.report('gitlab', health('paused', 'sourceOff'))
      } else {
        try { await pollGitlab(ctx, signal); if (!signal.aborted) ctx.report('gitlab', { state: 'ready', detail: 'Merge requests and CI checked', at: new Date().toISOString() }) }
        catch (error) { if (!signal.aborted) ctx.report('gitlab', { state: 'error', detail: String(error) }) }
      }
      await delay((config?.pollSeconds ?? 60) * 1000, undefined, { signal }).catch(() => {})
    }
  } finally {
    // Preserve work across ordinary host restarts, but settle it if the Source was switched off during a poll or sleep.
    if (sourceOff(ctx)) stopPendingDeploys(ctx)
  }
}
export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind), controller = new AbortController()
    const running = watch(source, controller.signal).catch((error: unknown) => { source.report('gitlab', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
