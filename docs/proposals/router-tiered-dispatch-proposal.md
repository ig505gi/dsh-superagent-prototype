# Router 难易分级调度提案

状态为待实施。2026-12-08，在 `vion-platform` 钉钉全流程实测后提出，先作为待实施设计提案保留在仓库中，待双档执行策略与编排路径拍板后再启动编码。

本文供维护 Superagent 调度、执行器与部署的开发人员使用。

## 背景与问题

当前每个 Superagent 实例在 **设置 → 执行** 中只配置一个全局 Worker Profile（`settings.executor.model`）。在实际使用中，这会带来明显的两难：

- 若将实例统一配置为旗舰模型（如 `vion-platform` 此前配置的 `architect-astra` / `gpt-6.2-astra`），哪怕只有几行前端文案或界面元素删除的小需求，也会消耗旗舰模型额度并拉长推理与收尾耗时。
- 若将实例整体降级为主力编码模型（如 `builder-sol` / `gpt-6.2-sol`），常规小改动响应更快、成本更低；但遇到跨模块重构、复杂状态机或根因未明的系统级排障时，又缺少旗舰模型做多阶段拆解与独立评审的能力。

目标是由 **Router（主会话调度员）** 在受理请求时先评估任务难易度：

1. **简单 / 常规任务**：直接派给 `builder-sol` 单兵快速执行并交付 MR。
2. **困难 / 复杂任务**：派给 `architect-astra`，并按 `paseo-orchestrate` 纪律进行多阶段统筹、子任务委派与独立评审。

## 代码现状核查

对当前主分支基线（`gaoyuan/frontdesk-dingtalk-release-20261208`）的实际核查表明，底层运行时已具备大部分按会话绑定 Profile 与受管子会话的能力，缺口主要集中在上层配置、路由契约与工单模型：

| 层级 | 当前实现位置 | 现状与缺口 |
| --- | --- | --- |
| 执行器配置 | `src/policy.ts:116`、`src/app/settings.ts:161` | `ExecutorConfigSchema` 仅支持单一 `model` 字段，`Settings.save` 也只解析和校验一个执行器 Profile。 |
| 路由与评估入参 | `src/app/tools/main.ts:47`、`src/policy.ts:33` | `orchestrator_route` 与 `orchestrator_eval_decide` 的 `accept` 分支没有难度档位（`tier`）或升级理由字段。 |
| 工单执行模型 | `src/core/model.ts:327`、`src/executor/paseo.ts:118` | `Execution` 只持久化 `name`、`directory`、`assignment`，不记录工单所选档位与 Profile 快照。 |
| 会话与运行时绑定 | `src/app/sessions.ts:122`、`src/runtime/paseo.ts:246` | `Sessions.ensure` 只传 `WORKER_PRESET`；而底层 `runtime/paseo.ts:246` 实际已支持接收显式 `profile` 参数，并在 `src/runtime/paseo.ts:423` 中对已创建的 Worker 锁定 `binding.profile` 防止后续漂移。 |
| 子会话与回收 | `src/runtime/paseo.ts:1216-1265` | 运行时已内置受管子会话能力（`createChild` 支持指定 `profileId` 并继承父工单 `cwd` 与隔离环境，`stopOwnedChild` 支持级联取消、归档并清理作业），尚未按难度档位开放编排策略。 |

## 目标与非目标

### 目标

- 保持单一入口与现有 Policy 授权不变，由 Router 在 `accept` 时完成二元难度分流（`standard` vs `complex`）。
- 未配置高难档位时完全兼容现有单 Profile 行为，零破坏性迁移。
- 同一工单从创建、追问续做到重启恢复始终绑定同一档位与 Profile，不中途切换模型。
- 高难档位启用多阶段统筹时，严格守住工单隔离工作区、隔离 `glab`/Git 凭据与子会话回收边界。

### 非目标

- 暂不引入超过两档的复杂模型路由矩阵或按文件数自动硬编码打分规则。
- 不支持在单个工单执行中途自动升降级模型（如常规工单执行中发现远超预期，由 Worker 上报 `blocked` 或 `attention`，交由人工决定是否另开高难工单）。
- 不绕过既有 Policy 门禁、只读调查规则（`read-only-investigation`）或 MR 安全护栏。

## 拟议设计

### 1. 执行器配置双档化（兼容单档）

在 `ExecutorConfigSchema`（`src/policy.ts:116`）中保留现有 `model` 作为默认常规档，新增可选高难档与编排模式字段：

```ts
// 示意结构（具体字段名以实施时为准）
model: RoleModelSchema.nullable().default(null),              // 常规档，例如 builder-sol
complexModel: RoleModelSchema.nullable().default(null),       // 高难档，例如 architect-astra
complexOrchestration: z.enum(['off', 'managed-children']).default('managed-children'),
```

兼容与校验规则：

- 现有 SQLite 设置缺少新字段时，经 Zod 默认值平滑解析，不需要破坏性数据库迁移。
- `Settings.save`（`src/app/settings.ts:161`）在 `block === 'executor'` 时，同时对 `model` 与 `complexModel`（若非空）调用 `resolveRoleModel` 校验其对应 Paseo Profile 在目标主机上真实可用。
- 若部署未配置 `complexModel`，或目标主机该 Profile 不可用，受理阶段自动回落至常规档 `model`，并在工单元数据中记录实际回落原因，不阻塞接单。

### 2. Router 分级路由契约

在 `orchestrator_route`（`src/app/tools/main.ts:47`）和 `orchestrator_eval_decide`（`src/policy.ts:33`、`src/app/assessment.ts`）的 `accept` 分支新增两个可选字段：

- `tier?: 'standard' | 'complex'`：省略时默认 `'standard'`。
- `tier_reason?: string`：当 `tier === 'complex'` 时必填（限制在 160 字符内），写明触发升级的客观依据；`standard` 时可省略。

在 `prompts/dispatch.md` 中补充精炼的分级指引（实施时须同步检查 `tests/model-surface.spec.ts` 的字符预算，避免超出主会话提示词上限）：

- **常规档（`standard`，默认 → `builder-sol`）**：单模块或少量文件改动、文案/样式/配置微调、定位明确的小缺陷修复、常规单测补充，以及只读调查工单。
- **高难档（`complex` → `architect-astra`）**：跨多个模块或前后端联动的结构改动、复杂并发/状态机/数据库迁移、根因未明的系统级疑难排障，或需要明确拆阶段、并行探索与独立评审的高风险任务。
- **严控升级门槛**：需求描述模糊或信息不足时，应先澄清或走常规处理，不得仅因“描述简短”或“看起来重要”就盲目升级到 `complex`；只读调查类工单即使触发也强制留在 `standard` 或独立配置，不消耗高难编排资源。

### 3. 工单级持久化与会话绑定

1. **持久化快照**：扩展 `Execution`（`src/core/model.ts:327`），增加 `tier?: 'standard' | 'complex'`、`tierReason?: string` 与冻结后的执行角色信息（如 `profile?: RoleModel` 或 `profileId`）。
2. **受理即冻结**：在 `ticketExecution`（`src/executor/paseo.ts:118`）中根据 `outcome.tier` 与当前 `settings.executor` 解析最终档位与目标 Profile，连同 `worktree` 信息一起写入 `Ticket.execution`。
3. **透传到会话创建**：扩展 `Sessions.ensure`（`src/app/sessions.ts:122`）和 `sessionController.create` 参数，将工单冻结的 `profile` 传入 `src/runtime/paseo.ts:246`（该处已具备 `const selection = profile ?? parent?.profile ?? this.roleProfile(role)` 的优先选择逻辑）。
4. **运行期不漂移**：借助 `src/runtime/paseo.ts:423` 既有的 Worker Profile 锁定逻辑，已建工单在服务重启、追问续做（`attach`）、或操作者在面板调整全局执行配置后，仍保持原档位与原会话身份。

### 4. 高难档启用 `paseo-orchestrate` 的隔离与回收边界

高难工单需要多阶段统筹能力，但 Superagent 的 Worker 运行在受控的隔离环境内（独立 worktree、`SUPERAGENT_CONTROL_FILE`、隔离 `glab`/Git 包装器），因此不能简单把外部自由会话的编排方式直接照搬进来。设计上存在两条路径：

| 方案 | 机制 | 优势 | 风险与限制 |
| --- | --- | --- | --- |
| **方案 A（推荐）：受管子会话承载 `paseo-orchestrate` 纪律** | 仅对 `tier === 'complex'` 的 Worker 注入多阶段统筹指令（阶段拆解、独立只读 Reviewer 会话、80% 上下文交接），子任务全部通过 Superagent 已内置的 `createChild` / `messageChild` / `interruptChild`（`src/runtime/paseo.ts:1216`）派发并指定 `builder-sol` / `worker-terra` 等 Profile。 | 所有子会话自动继承父工单隔离 `cwd` 与 `glab`/Git 凭据包装器；工单完成、异常中断或人工 `stop` 时，`stopOwnedChild` 自动级联取消、归档并清理子作业，无孤儿会话与越界修改风险。 | 需确认受管子会话工具已对 `complex` Worker 开放合理的 Profile 白名单（禁止自动路由到 `chief-fable`、`architect-opus`、`architect-neo`、`chief-carbon` 等稀缺手动档）。 |
| **方案 B（备选）：直接调用外部 Paseo MCP `paseo-orchestrate` 技能** | 为 `complex` Worker 注入 `/paseo-orchestrate` 指令并允许直接调原生 Paseo MCP `create_agent`。 | 直接复用主机现成的技能文件与提示词。 | 原生 `create_agent` 脱离了 Superagent 的 `OwnedExecution` 账本与隔离包装器，可能导致子会话丢失工单 `glab`/Git 隔离环境、误改共享仓库，且工单 `stop` 时无法自动回收派生子会话；同时强依赖目标主机 `skill_eligibility.py` 身份匹配。 |

提案**推荐采用方案 A**：把 `paseo-orchestrate` 的核心工程纪律（阶段拆分、独立只读 Reviewer 防自我合理化、80% 上下文交接、低成本工作马池轮换）映射到 Superagent 既有的受管子会话原语上，既满足复杂任务的多 Agent 统筹效果，又保留完整的隔离与回收保障。

无论选型如何，均须遵守以下安全护栏：

- **禁止稀缺档自动路由**：高难 Worker 派生子会话时，服务端或工具层应限制可用子 Profile 集合（例如允许 `builder-sol`、`worker-terra`、`worker-deepseek`，拒绝自动创建 `chief-*` / `architect-opus` / `architect-neo`）。
- **常规档零额外开销**：`standard` 档 Worker 不注入多阶段统筹提示词，也不鼓励拆分多余子会话，保证小需求端到端响应时间最短。

### 5. 面板与可观测性

- **设置 → 执行**：在现有 `Paseo Agent Profile` 下拉框旁拆分或扩展为「常规执行 Profile（默认）」与「高难统筹 Profile（可选）」两项，复用 `src/client/settings-kit.tsx:83` 的 Profile 选择组件与可用性校验，变更继续写入配置历史。
- **工单与评估视图**：在工单卡片与详情页展示本次工单的 `tier` 标签（`常规` / `高难`）、`tier_reason` 及实际绑定的 `profile.name` / `model`，便于后续按档位统计耗时、一次通过率与额度消耗。

## 验收标准

1. **常规小单分流**：在双档已配置（常规 `builder-sol`、高难 `architect-astra`）的实例中，发起明确的小范围代码修改，Router 判定 `tier=standard`，新工单实际绑定并运行 `builder-sol`，不触发高难编排指令。
2. **高难需求分流**：发起明确的跨模块重构或高风险改造需求，Router 判定 `tier=complex` 并填写 `tier_reason`，新工单实际绑定并运行 `architect-astra`，并进入多阶段统筹流程。
3. **无高难配置兼容**：仅配置常规档、`complexModel=null` 时，即使 Router 输出 `complex`，系统也能安全回落至常规档并记录回落说明，不报错、不丢单。
4. **生命周期稳定**：服务重启、同一工单收到人类追问续做（`attach`）、或中途修改全局执行设置，均不会改变既有工单已绑定的 Profile。
5. **隔离与回收**：高难工单派生子会话时，子会话严格运行在工单隔离目录并沿用隔离凭据；工单完成或收到人类 `stop` 后，所有派生子会话均被取消并归档，不残留后台进程或孤儿会话。
6. **回归与预算**：`pnpm check`（含 `tests/model-surface.spec.ts` 提示词字符预算测试、类型检查、单测与前后端构建）全部通过。

## 风险、待决策项与分阶段实施建议

### 待确认决策项

1. **编排执行路径**：确认采用推荐的**方案 A（受管子会话承载 `paseo-orchestrate` 纪律）**，还是必须直接调用外部 Paseo MCP 的 `paseo-orchestrate` 技能（若选后者需额外增加外部子会话追踪与环境继承机制）。
2. **高难并发限额**：是否在全局 `maxWorkers`（当前为 3）内额外限制同时运行的 `complex` 工单数（例如默认最多 1 个并发高难工单），防止多张高难单叠加派生子会话导致主机负载与模型额度峰值过高。
3. **人工显式覆盖**：是否允许授权人员在钉钉或 Paseo 消息中显式声明“用 Astra 复杂模式做”或“简单改一下就行”，由 Router 作为显式人类约束纳入 `tier` 判定。

### 建议分阶段实施顺序

1. **阶段 1（核心双档路由 MVP）**：扩展 `ExecutorConfigSchema`、`Execution`、`orchestrator_route` / `orchestrator_eval_decide` 与 `Sessions.ensure` → `runtime/paseo.ts` 的工单级 Profile 透传；更新 `prompts/dispatch.md` 分级准则并补齐单测。
2. **阶段 2（高难编排与回收验证）**：为 `complex` Worker 注入受管编排指令与子 Profile 白名单，补齐 `stop` / 完成 / 异常场景的子会话级联回收回归测试。
3. **阶段 3（管理面板与线上灰度）**：补齐 `设置 → 执行` 双档 UI 与工单档位展示，在 `vion-platform` 灰度验证一条常规单（`builder-sol`）与一条高难单（`architect-astra`）。

## 证据定位

本提案核查的源码基线为本地分支 `gaoyuan/frontdesk-dingtalk-release-20261208`：

- `src/policy.ts:33-125`（评估模型、角色模型与 `ExecutorConfigSchema`）
- `src/app/settings.ts:149-195`（执行器设置保存与 `resolveRoleModel` 校验）
- `src/app/tools/main.ts:47-120`（`orchestrator_route` 入参与 `accept` 路由）
- `src/core/model.ts:289-330`（`Ticket` 与 `Execution` 领域模型）
- `src/executor/paseo.ts:118-136`（`ticketExecution` 工单执行元数据构造）
- `src/app/sessions.ts:122-137`（`Sessions.ensure` 与 `WORKER_PRESET` 绑定）
- `src/runtime/paseo.ts:240-266`、`src/runtime/paseo.ts:422-426`、`src/runtime/paseo.ts:1212-1265`（会话按 Profile 创建、Worker 绑定锁定及受管子会话创建与级联回收）
- `prompts/dispatch.md:1-68` 与 `tests/model-surface.spec.ts:391`（主会话路由提示词与字符预算约束）
- `src/client/settings-kit.tsx:83-102`（面板 Profile 下拉选择组件）
