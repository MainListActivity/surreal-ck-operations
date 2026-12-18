# SYS02：结构化验收与关键运行证据门禁

本文件是实现腿的设计与验收映射。门禁由代码维护，不靠请求员工记住；48 KiB 应答预算、租约 fence、权限/写权与既有审计不变。

## 1. 数据契约（AC01）

- `task.acceptance_criteria` 是版本化数组，每项 `{ id, kind, required, layer, evidence, verify, description?, risk?, legs?, environment? }`。`id` 唯一（`AC-…`），`kind` 为 `machine`/`human`；`machine` 不能用 `review-signoff`，`human` 只能用 `review-signoff`。`environment` 是受控 AC 声明的目标环境（如 `production`），只能由建单/AC 写入，执行者不能在 submit 时引入或改写。
- `create_delivery` 按 `legs` 把同一组 criteria 分到实现/上线申请/部署三腿；没有匹配项的腿使用该腿默认 criteria（实现：CI + 独立复核；上线申请：CI；部署：CI + QA 生产签署）。`create_task` 也可显式携带 criteria。`create_task`/`create_delivery` 还可携带受控的 `acceptanceEnvironment`；它与 criteria 的 `environment` 必须一致，冲突在建单时拒绝。
- **legacy 先于 criteria 判定**：`acceptance_legacy === true` 或 `createdAt < enabledAt` 的行无论 criteria 是否为空都保留旧路径，且 legacy 不写 SYS02 证据；停用期间创建的交付三腿在启用后可继续 submit→独立 accept，启用后新建交付仍必须补机器证据。
- 启用门禁后，每个新代码交付及其三腿由服务端合并**不可移除基线**（如 `AC-BASE-IMPL-1` required 机器 CI、`AC-BASE-IMPL-2` 真实独立签署；release/deploy 各有对应腿基线）；自定义 criteria 只能补充，同 ID、`required:false`、仅 human、全 optional 或 legs 过滤都不能移除/降级基线。`create_task`、`create_delivery` 与统一评估器同源合并，缺基线/降级/非法变更在创建或放行拒绝；门禁关闭期间创建的任务在创建时标 legacy，启用后保留旧路径，只读保留，不能伪造已满足。
- `acceptance_version`、`acceptance_legacy`、`acceptance_head`、`acceptance_environment`、`acceptance_attempt`、`acceptance_chain` 均新增可选字段；旧行不需要迁移。

## 2. 证据（AC02）

- `acceptance_evidence` 表保存 `task/ac_id/kind/sha/environment/attempt/evidence_type/source/verified/verifier/actor/at/criteria_version/task_version/digest`，`digest` 唯一。digest 包含目标 attempt、环境与 criteria 版本，因此同一来源为新 attempt 重新记录会产生新的行，不会被幂等回放成旧 attempt 的证据。
- **环境绑定（N1）**：所需环境只来自建单/AC 的受控声明，并且只挂在**部署腿**（`kind=deploy`）；实现腿与上线申请腿在合入前不存在 deployment，带环境要求会被建单拒绝（`acceptance environment requirements apply to the deploy leg only`）。submit 使用本次提交的目标环境（不是旧任务行）与受控声明严格比较，accept 使用持久化的同一值；缺失、未知、错误环境一律拒绝。机器证据的 `environment` 必须与目标环境精确相等，`undefined` 只表示「通用 CI」，不能通配 `production`。适配器必须返回核验过的环境。**N1-R 来源关联**：`src/deployment-source.ts` 判定，规则是两道独立的门，缺一不可。①**授权**：只有受信的部署 workflow（`TRUSTED_DEPLOYMENT_WORKFLOWS`：`Deploy production` / `Deploy origin` / `Deploy origin (manual)`，可用 `SCK_TRUSTED_DEPLOYMENT_WORKFLOWS` 追加，**只增不减**）能证明环境；通用 CI（quality gate、channel build）只能证明「这次提交能构建」，永远不能升级为 production 事实，它没有环境事实。②**因果**：deployment 记录或其状态必须**指名本次证据 run** —— 真实 GitHub 形状里 deployment 记录本身不带 run 引用（`payload` 为空），链接在状态的 `log_url`/`target_url`（`…/actions/runs/<runId>/job/<jobId>`）里；同 SHA、同环境名、时间接近**都不是**证明，因为一次成功的通用 CI 与另一 run 的同提交失败 deployment 这三样全都一样。同时 deployment 必须与 run 同 head（**缺 sha 是未知不是通配**）、同环境、创建在 run 时间窗内，并且其状态里必须读到**成功终态**（`success`/`active`）且该状态也指向本次 run；状态缺失/未知/失败/未完成/指向别的 run 一律失败关闭。`source` 不再只写 environment 字符串，而是保留 `deployment{id,status,runId,jobId}`、workflowName 与 sha，可追溯。
- **attempt 绑定（N2）**：机器证据在记录时绑定目标 attempt（`doing` 时为当前 attempt+1，`review` 时为当前 attempt）和当时的 gate criteria 版本。submit/accept 只接受 attempt 与 criteria 版本都匹配的证据；退回后的新 attempt 必须重新记录，旧 attempt 记录被拒绝并返回对应 AC。heartbeat/checkpoint 只推进任务版本、不推进 attempt，因此不会让已有证据失效；`task_version` 仅作审计。
- 机器证据只由服务端适配器写入：`record_acceptance_evidence` 让适配器只读调用 `gh run view`、`gh api .../artifacts/<id>`、`gh api .../deployments` 与 target run/job/status API，要求 run 的 `headSha` 等于提交 SHA、`conclusion=success`。**基础设施拒绝**：GitHub 因账户付款失败或触及支出上限而拒绝启动作业时，run 的 `conclusion` 是 `failure` 而它一个步骤都没跑——这样的 run 没有评判过任何代码，不构成交付失败。适配器读该 run 的作业列表与 check run 注解，只有**全部**作业 `steps` 为空、且至少一条注解确为 GitHub 的拒绝文案（account payments / spending limit / Billing & plans）时才认；跑过步骤的作业、读不到作业列表、读不到注解、无 job 链接的检查一律照旧按失败拒绝。豁免只覆盖**未声明 environment**的通用 CI criteria：声明了环境的 criteria 是部署事实，从未启动的 run 证明不了任何部署，仍按失败拒绝；豁免事实写入证据 `source.infrastructure{reason,message,jobs}` 供复核追溯。probe 必须是受信版本 `acceptance-probe/2` 的 CI artifact 记录：运行中通道由 target 作业开始即创建的 commit status 承载，适配器核验 producer run、target run/job 的 in-progress 窗口（`started_at <= readAt <= completed_at`）与 status 创建时刻/哈希；Node 打包模板由 Node 实际执行构建 bundle 的 default 请求路径并记录 Node 版本/bundle hash；`criterion.verify`（如 `probe:running-channel`/`probe:node-packed`）与 `risk` 绑定 probe kind/target。任意 2xx URL、Fake adapter、自传 `RUN_ID`、作业完成后读取或记录不符一律拒绝；artifact 类证据要求未过期且属于同一 head。模型文本或自写 `passed` 不会进入 `verified=true`。
- 人工证据由获授权的独立签署写入：实现腿由另一位工程师在 `accept` 时签署，上线申请由运营，部署由 QA，老板关口由 `owner.decide`。Jev 是机器 actor，永远不能签署人工 AC。

### 执行者自测覆盖（实现任务，可选启用）

派工时，要让某一项必须出现在执行者的浏览器或客户端自测报告，使用现有结构化 AC，例如：
`{"id":"AC-SEARCH","kind":"machine","required":true,"layer":"runtime","evidence":"artifact","verify":"executor-self-test","legs":["implement"]}`。
报告按该 ID 逐项给出操作、预期、实际和证据；漏报退回补证，已失败按原规则返工。旧单、可选项、CI 和独立签署不需要执行者补签。
报告完整只会送独立复核，不能替代服务端对制品、提交版本的验证或独立 QA、生产验收。已裁决的同一送审仍然幂等重放，不追溯改判。

### 员工阻塞入口

GitHub CI 计费判定属于系统能力。普通 `report_blocker`（到老板）以及 `wait` 不能把 CI 账单问题变成任务等待；核心在写入状态、租约、故障预算之前拒绝，返回 `invalid` / `github_ci_system_owned`。对含必需 CI 项的任务，核心从本次证据、任务上下文及最近五条进展/提交/阻塞记录提取 PR/run 来源，读取当前 PR head，再复用 GitHub 适配器读取零步骤与原始计费注释；不依赖员工在这次请求里写出“账单”二字。短写 `PR #编号` 只在仓库 remote 已验证时补全；缺少可核来源不会被猜成豁免。交互式来源读取总预算 8 秒，来源判定与后续状态写入分别重核租约。

直接以 CI 计费为理由的请求，即使未提供来源也会被拒绝；这只是限制员工阻塞能力，不能签发豁免。真实来源检查只处理本次与 CI/检查未执行有关的理由；历史“已完成”或其他分句提到 GitHub，不会单凭关键词与客户账单审批混为一谈，也不禁止后续真实依赖等待。多个 run 中有真实或未知失败时，不凭另一个 run 的 billing 禁止员工报修。员工应调用 `record_acceptance_evidence`，提供 `taskId`、机器 `acId`、当前 `sha` 和 `source{provider:"github-actions",runUrl}`，再正常提交；缺少来源、读取失败、错误 SHA 和真实测试失败都不会获得豁免。

0.6.0 已删除结构化 `companyUpgrade` 升级卡，升级不再是 block 的豁免理由：每次 block 都先经过 CI 计费来源检查。独立上线签核和部署事实不能由此替代。

## 3. 统一评估器（AC03）

`src/acceptance.ts` 的 `evaluateAcceptance` 是唯一判定；以下入口都调用它：

| 入口 | 位置 | 阶段 |
| --- | --- | --- |
| submit | `core.transitionRecord` | `submit`：以 PR 门禁核验的实际 head 为权威。**声明**的 head 与 PR head 不一致一律 `conflict`；**未声明** head 只有在门禁开启且该行不是 legacy 时才拒绝。门禁关闭或 legacy 行保留旧路径：只附 PR 链接的提交不被 head 检查挡住。机器 AC 必须已有 verified 证据并绑定该 head；人工 AC 待复核 |
| review accept | `core.transitionRecord` | `accept`：机器证据匹配已提交 head；复核人签署人工 AC，同事务写证据 |
| Jev 自动批准 | `workforce.jevAccept` | `release`：机器证据通过且无人工 AC；否则拒绝并写 `jev_acceptance_blocked` |
| 运营上线 accept | `core.transitionRecord`（release 腿） | `accept`：运营签署人工 AC |
| 部署/生产实测 | `core.transitionRecord`（deploy 腿） | `accept`：QA 签署；机器证据绑定部署 head |
| 老板关口 | `owner.decide`（approve） | `owner`：机器证据 + 老板签署；老板关口不自动批准 |
| 目标完成 | 验收锚点任务的 accept/owner approve | 上述门禁通过后目标才关闭；部署与目标完成都经 accept/owner approve 传递，不设独立旁路 |

拒绝返回 `invalid`/`conflict`，消息与 `details.unmet` 列出每个未满足 AC 及原因（`machine-evidence-missing-or-untrusted`、`machine-evidence-wrong-attempt`、`machine-evidence-wrong-environment`、`machine-evidence-stale-criteria-version`、`environment-mismatch`、`submission-head-missing`、`self-review`、`reviewer-role-mismatch`、`human-signoff-required`、`structured-acceptance-criteria-required` 等）。旧 head 的证据、旧 attempt、失效 criteria 版本、错误环境、失效 artifact、越权作者和自验都会被拒；新 head 必须重新验证。

## 4. 运行探针（AC04）

`.github/workflows/acceptance-target.yml` 在真实 CI target 作业开始时创建 commit status `acceptance-barrier=target-ready` 并保持作业 in progress；`scripts/acceptance-target-probe.ts` 由 producer 作业在 target 仍 in_progress 时读取该 status，记录 producer/target run 与 job、读取时刻、当时状态、status 创建时刻与哈希；`.github/workflows/acceptance-probe.yml` 的 Node 作业用 Bun 构建 `scripts/acceptance-pack-fixture.ts`，再用 Node 实际执行 bundle 的 default 请求路径并断言响应，记录 Node 版本与 bundle hash。调用方必须把承载记录的 artifact id 传给 `record_acceptance_evidence`；服务端下载 artifact 并核验其 JSON 记录属于同一 run/head、读取时刻在 target run/job 窗口内且与调用方记录一致。作业完成后下载、手写记录、只有 Bun 通过而 Node 失败、或 target/kind 不符均不能满足 AC。

## 5. 存量与治理（AC06）

`company_meta:acceptance_gate` 是版本化记录 `{version, enabled, enabled_at, scope, criteria_version}`，安装时 `enabled=false`。只有 owner（老板）能通过 `set_acceptance_gate` 修改，必须带 `expectedVersion` 与理由，前后值与理由写入审计；执行者不能自批豁免。启用时记录 `enabledAt`，之前创建的任务为 legacy；新强制范围在上线申请列明。老板关口不自动批准，旧历史只读。

## 6. 回滚隔离（RB01）

新增状态只有可选字段、新表 `acceptance_evidence` 与 `company_meta:acceptance_gate`，没有新增 task 状态。回滚到 SYS02 之前的 release 时：

- 旧版按 schemaless 行读取，忽略 `acceptance_*` 字段与新表；它不会崩溃，也不会把任务认领到不存在的新状态（任务仍只在 ready/doing/review/blocked 中）。
- 旧版没有评估器，会绕过新门禁直接 accept。因此**在存在已启用 criteria 的在办任务时不得回滚**；上线申请必须列出该边界，部署腿的回滚演练要覆盖「新版写入 → 回滚旧版 → 调度若干轮」并证明没有误认领/误拉起，且回滚计划包含排空或保留新 release。
- `tests/acceptance-gate.fork.test.ts` 的 RB01 用例用隔离 fork 记录旧阅读器忽略新字段、任务状态不变、旧门禁关闭时可通过（即回滚边界）。当前仓库已没有 `scripts/review-wait-guard.sh`，也没有与之对应的部署前目标能力守卫。0.7.0 的节点只通过节点更新器切换插件，回滚边界改由插件回退承担（见 [company-upgrades.md](company-upgrades.md)）。待确认：是否需要为 gated 任务重新建立部署前守卫，由老板或复核人决定。

## 7. 工具与字段

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `record_acceptance_evidence` | `taskId`、`acId`、`sha`、`environment?`（只用于与受控声明比对，不能新增要求）、`source{provider,runUrl,artifactId,probe?}`、`idempotencyKey` | probe 必须带 artifactId；声明的环境由 Deployments API 核验；服务端写入本次 attempt 与 criteria 版本 |
| `acceptance_status` | `taskId` | 读 gate、criteria、证据与当前未满足清单 |
| `acceptance_gate` | 无 | owner 读 gate 记录 |
| `set_acceptance_gate` | `enabled`、`reason`、`expectedVersion`、`idempotencyKey` | owner 版本化启停，审计理由 |

`create_task`/`create_delivery` 的工具 schema 携带 `acceptanceCriteria`、`acceptanceEnvironment`；`submit`/`review` 携带 `acceptance{sha,environment}`。`submit` 的声明 head 必须等于 PR 门禁实际 head，声明的环境必须等于受控声明；`accept` 使用提交时持久化的环境与 attempt。

通道（中继）边界：**sidecar 只做转发，不做判定**。它把调用方声明的 `acceptance{sha,environment}` 原样转给 core；格式非法时中继直接拒绝，不会静默丢弃（被丢弃的 head 到门禁会变成“未声明”）；字段缺失时不转发，由门禁按门禁状态判断。判定一律在 core 的统一评估器里完成，所以 sidecar 与 core 是同源判定、不是两套规则。由 report.md 文件触发的提交没有结构化 acceptance：门禁关闭时走旧路径（只附 PR 链接不会被 head 检查挡住），门禁开启且该行不是 legacy 时被拒（有 PR 链接时是缺 head 的 head 检查，没有链接时是缺 head 的机器 AC），这是 AC05 的预期行为。

## 8. 回归

- `tests/acceptance.test.ts`：criteria 校验、三腿默认、机器/人工判定、Jev 不能签人工、拒绝清单、签署摘要唯一性；GitHub adapter 的 artifact 记录核验。
- `tests/acceptance-gate.fork.test.ts`：隔离 fork 上的建单/提交/复核/owner/Jev/证据适配器/真实 sck 拒绝→补证据→独立 accept。
- `tests/acceptance.test.ts` 的 adapter 负例：不受信 probeVersion、target workflow 不符、缺 `commit-status` 通道均拒绝；`Node` 执行失败时 `acceptance-node-probe` 不写记录。服务端核验 artifact 与 producer/target run/job/status 的绑定；`nodeVersion`/`bundleHash` 是受信探针自报，Node 执行保证来自 CI 作业退出码，信任锚是受信 `acceptance-probe/2` 与 run/artifact provenance。
- `tests/acceptance-gate.fork.test.ts`：RB01 旧版读取与回滚边界，以及 probe artifact 伪造与 PR head 绑定的负例。
- `tests/acceptance-gate.fork.test.ts` 的 N1/N2 用例：声明 production 的任务只有在适配器核验环境后才能 submit/accept；通用任务不能由提交方引入 production；退回后的新 attempt 不补证据会被拒，补录本 attempt 证据后非作者 accept；checkpoint 只改版本不使证据失效。
- `tests/acceptance-gate.fork.test.ts` 的通道回归：门禁关闭时只附 PR 链接的提交必须通过（不再被 head 检查挡住）；门禁开启时未声明 head 仍被拒；声明了与 PR head 不一致的 head 仍被拒；`acceptanceEnvironment` 只落在部署腿，实现腿与上线申请腿带它时建单被拒；任务进入 done 后 `acceptance_status` 与证据行的 attempt 口径一致。
- `tests/sidecar.test.ts`：中继把声明的 `acceptance{sha,environment}` 转发给 core，非法字段被中继拒绝。
- 根与 plugin typecheck；相关既有套件。
