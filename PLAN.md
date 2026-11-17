# PLAN: GitLab + 钉钉版

从 `deepseek-ai/dsh-superagent-prototype` 分出的长期分支，目标是做出只用**自建 GitLab** 和**钉钉**的完整版本。上游保持 `origin` 只读，核心逻辑（Engine、Policy、Outbox、面板）的修复按需 cherry-pick。

## 目标与非目标

- **做**：钉钉群 @ 机器人发起工单，执行器在自建 GitLab 开 MR，跟踪工单关联的 MR 与 CI，按项目规则设置自动合并。人工问题和结果沿原会话回复。
- **不做**：不采集全项目 Issue、评论和讨论；不另做通知渠道或 CD 调度。CD 由目标项目已有流水线执行。
- **兼容**：默认禁用 GitHub 与飞书插件，保留其文件，避免为清理旧代码扩大改动。

## 先钉死的 ID

这些字符串会落库（`store` 里的 Trigger、Thread、settings block、KV 记录），改了会断开已有记录，所以先在代码里定死。

| 概念 | 取值 | 出现的地方 |
| --- | --- | --- |
| Source kind | `gitlab` | `Trigger.source`、Thread key 前缀 `gitlab:`、settings block `source:gitlab`、`policy.sources.gitlab` |
| Source kind | `dingtalk` | 同上，`dingtalk:`、`source:dingtalk`、`policy.sources.dingtalk` |
| 部署凭证块 | `forge` | `Deployment.forge`，取代 `Deployment.github` |
| 执行器环境变量 | `DSH_SUPERAGENT_GITLAB_*` | GitLab Source 的 `environment.variables` |
| 钉钉进程凭据 | `DINGTALK_CLIENT_ID`、`DINGTALK_CLIENT_SECRET` | 机器人 Stream 和发送接口使用，不放入项目文件 |
| shim 命令名 | `glab` | `<stateDir>/worker-bin/`；钉钉使用 SDK，不提供 CLI shim |
| 插件 id | `dsh-superagent-gitlab`、`dsh-superagent-dingtalk` | `cordis.patch.yml`、`package.json` 的 `exports` |
| 构建入口 | `gitlab-watch`、`dingtalk-watch` | `tsdown.config.ts` |

## 架构切口

上游把「代码托管」写进了核心的部署层，不止写在 Source 里。改造分两层：

1. **部署层抽象成 forge**：`Deployment.github: {cli, login, noreply}` 变成 `Deployment.forge: {kind, host, cli, login, noreply}`。git 凭据、shim、`Commands` 都按 `forge.host` / `forge.cli` 工作，不再出现 `github.com` 字面量。
2. **Source 层适配**：`src/sources/gitlab*.ts` 与 `src/sources/dingtalk*.ts` 按 `docs/008-cookbook.md` 的 `SourceKind` 契约实现；原有 Source 文件暂时保留。

## 阶段

### P1 部署层 forge 化（原有基础）

- `Deployment.forge`，含 `kind`、`host`、`cli`、`login`、`noreply`。
- `resolveDeployment` 按已启用的 Source 块分派到 `resolveGithub` / `resolveGitlab`，两者都没有时报告 `repositoryUnset`。
- `writeEnvironment` 按 forge 写 shim 与 `worker-gitconfig`（`credential."https://<host>"`、SSH 重写），`verifyEnvironment` 按同样规则校验。
- `agentVariables` 追加清掉 `GITLAB_TOKEN`。
- 验收：GitLab 形态的 deployment 能写出正确 gitconfig；还需在目标实例验证账号和权限。

### P2 GitLab Source

- `src/sources/gitlab.ts` + `gitlab-trigger.ts` / `gitlab-mr.ts` / `gitlab-api.ts`。
- MR 承担 PR 角色，使用 `bindThread` / `threadClosed`；只轮询已关联工单的 MR 和 pipeline，不采集 Issue 或评论。
- 认证走 `glab api`，自建实例的 base URL 来自 `forge.host`。
- 验收：覆盖 MR 绑定、CI 状态变化、合并及关闭通知，并在目标实例验证 API 和权限。

### P3 钉钉 Source

- 形态与现有 Source 不同：钉钉是 push，不是 pull。计划用 Stream 模式（WebSocket，无需公网）建一条常驻连接，事件直接翻译成 Trigger，健康检查改为「连接在线」。
- 在面板配置群和发起人白名单；机器人凭据从进程环境变量读取。问题和结果回原群。
- 验收：覆盖消息翻译、去重、问题和回答的工单关联、发送；还需用真实 Stream 验证连接和重连。

### P4 提示词、技能与面板

- 根据当前 forge 选用 GitLab 提示词与技能，并保留原型工单和面板。
- 工单报告可绑定 GitLab MR；面板显示 Source、工单和 CI 状态。

### P5 部署与验证

- 部署说明补充 GitLab、钉钉应用、CI 和环境变量的前提。
- 真机联调：自建 GitLab + 钉钉群，跑通「群里 @ 它 → 提问与回答 → 开 MR → CI → 自动合并 → 群里收到结果」。

## 风险

- **上游漂移**：核心文件改动越大，cherry-pick 越贵。缓解：先做 P1 的机械重命名，之后的 Source 改动集中在新文件里。
- **GitLab 版本差异**：只依赖 v4 API，先把目标实例版本写进部署文档。
- **钉钉 push 形态**：机器人消息在断线时可能丢失；重连不能补回消息，需要用户重发。机器人发送在超时结果不明时可能重复。
- **自签证书**：git 和 glab 需要信任 GitLab 的内网 CA；钉钉连接也需要信任其服务端证书。
