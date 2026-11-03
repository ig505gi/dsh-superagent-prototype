# PLAN: GitLab + 钉钉版

从 `deepseek-ai/dsh-superagent-prototype` 分出的长期分支，目标是做出只用**自建 GitLab** 和**钉钉**的完整版本。上游保持 `origin` 只读，核心逻辑（Engine、Policy、Outbox、面板）的修复按需 cherry-pick。

## 目标与非目标

- **做**：把代码托管侧从 GitHub 换成自建 GitLab（Issue、MR、notes、pipeline），把 IM 侧从飞书换成钉钉（群机器人收消息、群内回复）。
- **不做**：不保留 GitHub 与飞书的运行时支持，不追求与上游双向同步，不引入新的领域概念。

## 先钉死的 ID

这些字符串会落库（`store` 里的 Trigger、Thread、settings block、KV 记录），改了会断开已有记录，所以先在代码里定死。

| 概念 | 取值 | 出现的地方 |
| --- | --- | --- |
| Source kind | `gitlab` | `Trigger.source`、Thread key 前缀 `gitlab:`、settings block `source:gitlab`、`policy.sources.gitlab` |
| Source kind | `dingtalk` | 同上，`dingtalk:`、`source:dingtalk`、`policy.sources.dingtalk` |
| 部署凭证块 | `forge` | `Deployment.forge`，取代 `Deployment.github` |
| 执行器环境变量 | `DSH_SUPERAGENT_GITLAB_*`、`DSH_SUPERAGENT_DINGTALK_*` | `src/sources/*.ts` 的 `environment.variables` |
| shim 命令名 | `glab`、`dingtalk` | `<stateDir>/worker-bin/` |
| 插件 id | `dsh-superagent-gitlab`、`dsh-superagent-dingtalk` | `cordis.patch.yml`、`package.json` 的 `exports` |
| 构建入口 | `gitlab-watch`、`dingtalk-watch` | `tsdown.config.ts` |

## 架构切口

上游把「代码托管」写进了核心的部署层，不止写在 Source 里。改造分两层：

1. **部署层抽象成 forge**：`Deployment.github: {cli, login, noreply}` 变成 `Deployment.forge: {kind, host, cli, login, noreply}`。git 凭据、shim、`Commands` 都按 `forge.host` / `forge.cli` 工作，不再出现 `github.com` 字面量。
2. **Source 层替换**：`src/sources/gitlab*.ts` 与 `src/sources/dingtalk*.ts` 按 `docs/008-cookbook.md` 的 `SourceKind` 契约实现，上游的 `github*`、`feishu*` 模块随之移除。

## 阶段

### P1 部署层 forge 化（本阶段）

- `Deployment.forge`，含 `kind`、`host`、`cli`、`login`、`noreply`。
- `resolveDeployment` 按已启用的 Source 块分派到 `resolveGithub` / `resolveGitlab`，两者都没有时报告 `repositoryUnset`。
- `writeEnvironment` 按 forge 写 shim 与 `worker-gitconfig`（`credential."https://<host>"`、SSH 重写），`verifyEnvironment` 按同样规则校验。
- `agentVariables` 追加清掉 `GITLAB_TOKEN`。
- 验收：`pnpm check` 全绿；GitLab 形态的 deployment 能写出正确 gitconfig（新增测试覆盖）。

### P2 GitLab Source

- `src/sources/gitlab.ts` + `gitlab-trigger.ts` / `gitlab-read.ts` / `gitlab-mr.ts` / `gitlab-channel.ts`。
- 映射：Issue → Trigger；MR 承担 PR 角色，`bindThread` / `threadClosed` 语义不变；MR 的 discussions 做评论线程；pipeline 状态对应 `observeCi`。
- 认证走 `glab api`，自建实例的 base URL 来自 `forge.host`。
- 验收：`tests/gitlab.spec.ts` 覆盖翻译、轮询游标、发送幂等、scope、policy 行。

### P3 钉钉 Source

- 形态与现有 Source 不同：钉钉是 push，不是 pull。计划用 Stream 模式（WebSocket，无需公网）建一条常驻连接，事件直接翻译成 Trigger，健康检查改为「连接在线」。
- 白名单同步（`policy.sync`）走通讯录接口。
- 验收：本地假 Stream 服务端跑通端到端；断线重连与去重有测试。

### P4 提示词、技能与面板

- `prompts/*.md`：`gh` → `glab`、PR → MR、删掉 auto-merge 段落。
- `skills/dsh-superagent-gitlab`、`skills/dsh-superagent-dingtalk` 取代现有两份。
- `src/app/resources.ts` 的 `github/` 资源前缀换成 `gitlab/`。
- 面板文案与 `locale/*.json` 同步。

### P5 部署与验证

- `scripts/dsh-superagent`、`examples/profile.cordis.patch.yml`、`docs/006-deployment.md`、`SETUP.md` 按新 forge / IM 改写。
- 真机联调：自建 GitLab + 钉钉群，跑通「群里 @ 它 → 开 Issue/MR → 群里收到结果」。

## 风险

- **上游漂移**：核心文件改动越大，cherry-pick 越贵。缓解：先做 P1 的机械重命名，之后的 Source 改动集中在新文件里。
- **GitLab 版本差异**：只依赖 v4 API，先把目标实例版本写进部署文档。
- **钉钉 push 形态**：Source 契约里没有「常驻连接」的先例，P3 可能反过来需要给 `SourceKind` 加一点东西（`host.ts` 的 health 已够用，主要风险在重连与游标）。
- **自签证书**：git、glab、Node 三方都要信任内网 CA，属于部署步骤，写进 006。
