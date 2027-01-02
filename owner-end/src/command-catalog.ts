/**
 * 老板端命令目录：每条命令的中文用途与参数说明。员工的 company_cmd_catalog（网关 cmd.catalog 按身份过滤后返回）
 * 与老板端运维页的命令面板共用这一份，改说明只改这里。
 * 纯数据，不引入任何服务端模块：前端会把它打包进页面。参数名与网关 input 的字段一致；可选参数以 ? 标记。
 * tests/command-catalog.test.ts 核对：目录与网关实际可调用的命令一一对应。
 */

export type CommandGroup =
  | '看板与状态'
  | '任务'
  | '产品与需求'
  | '决策与消息'
  | '笔记'
  | '路由'
  | '员工与权限'
  | '身份与云端'
  | '数据与审计'
  | '主机与发布'
  | '翻译';

export interface CommandSpec {
  command: string;
  group: CommandGroup;
  /** 一句话中文用途。 */
  title: string;
  /** 参数：必填直接写名字，可选加 ?；没有参数写“无”。 */
  params: string;
  /** 高危：可能改变生产、主机或外部状态，或替老板作决定。员工调用前，老板应确认是否加入保护清单。 */
  risk?: 'high';
  /** 由执行端完成：网关排队为作业，最多等 25 秒，超时返回 pending。 */
  runner?: true;
  /** 只读，不改变状态。 */
  readOnly?: true;
}

type Flags = Pick<CommandSpec, 'risk' | 'runner' | 'readOnly'>;

const c = (command: string, group: CommandGroup, title: string, params: string, flags: Flags = {}): CommandSpec =>
  ({ command, group, title, params, ...flags });

export const COMMAND_CATALOG: readonly CommandSpec[] = [
  c('docs.list_drafts', '数据与审计', '老板查看内部文档草稿', 'draftId? 或 limit?', { readOnly: true }),
  c('docs.publish', '数据与审计', '老板发布已复核的文档草稿', 'draftId, baseVersion', { risk: 'high' }),
  c('docs.retract', '数据与审计', '老板撤回当前文档版本', 'docId, version', { risk: 'high' }),
  c('feedback.list', '产品与需求', '查看反馈原文、整理理由与关联需求', 'project, offset?, requirement?', { readOnly: true }),
  c('feedback.retry', '产品与需求', '重新整理失败或已忽略的反馈', 'id'),
  c('requirement.control', '产品与需求', '暂停后续推进、恢复、拒绝或重试规划', 'id, revision, action'),
  c('requirement.execution', '产品与需求', '需求计划、执行任务与发布结果', 'id', { readOnly: true }),
  c('product.iteration.list', '产品与需求', '已登记产品列表', '无', { readOnly: true }),
  c('product.iteration.get', '产品与需求', '产品反馈及发布策略', 'project', { readOnly: true }),
  c('product.iteration.configure', '产品与需求', '配置产品反馈来源、GitHub 流水线及验证说明（仅老板）', 'project, enabled, feedbackOrigins, releaseInstructions, verifyInstructions, rollbackInstructions', { risk: 'high' }),
  c('requirement.list', '产品与需求', '需求池，每页最多 100 项', 'project?, offset?', { readOnly: true }),
  c('requirement.get', '产品与需求', '需求详情', 'id', { readOnly: true }),
  c('requirement.create', '产品与需求', '创建待确认需求，不启动开发', 'project, title, problem, acceptance?, priority?'),
  c('requirement.edit', '产品与需求', '按修订号编辑尚未开工的需求', 'id, revision, title?, problem?, acceptance?, priority?'),
  c('requirement.approve', '产品与需求', '老板确认需求修订并开始实施', 'id, revision, expectedPolicy?', { risk: 'high' }),
  c('status', '看板与状态', '公司状态摘要（任务数、是否暂停、草稿数）', '无', { readOnly: true }),
  c('progress', '看板与状态', '公司进度概览', '无', { readOnly: true }),
  c('coordination.snapshot', '看板与状态', '协调席事实进度（仅老板视图；默认全部项目）', 'projects?', { readOnly: true }),
  c('coordination.seats.list', '看板与状态', '协调席当前负责会话与交接（仅老板视图）', '无', { readOnly: true }),
  c('coordination.resolutions.list', '看板与状态', '任务实际解阻的只读复盘（仅老板视图）', 'taskId', { readOnly: true }),
  c('brief', '看板与状态', '老板简报', '无', { readOnly: true }),
  c('board.snapshot', '看板与状态', '老板看板快照（线、卡片与待发消息）', 'now?', { readOnly: true }),
  c('cmd.catalog', '看板与状态', '列出可调用的命令（员工只看到自己能用的）', '无', { readOnly: true }),
  c('quota.list', '看板与状态', '各订阅额度快照与耗尽冷却（含云端通道）', '无', { readOnly: true }),
  c('landscape.get', '看板与状态', '公司服务全景：仓库、服务、主机、部署与回滚，以及最近一次实机核对', 'host?', { readOnly: true }),
  c('mcp.principal.list', '员工与权限', '公司 MCP 主体登记清单（哪些授权主体可用 MCP 工具及允许的员工 provider）', '无', { readOnly: true }),
  c('mcp.principal.set', '员工与权限', '登记公司主体；专用协调身份可一次绑定全部范围授权，停用时同时撤销', 'sub, providers, label, enabled, coordination?（projects, tasks, roles）', { risk: 'high' }),
  c('mcp.principal.pending', '员工与权限', '近 7 天令牌有效但主体未登记/已停用的 MCP 尝试（按 sub 聚合，供老板决定是否登记）', '无', { readOnly: true }),
  c('mcp.agent.onboard', '员工与权限', '无密码云 Agent 入职/重发一次性浏览器登录地址（仅一次回执）', 'identityKey, label?, scope, projects, identity? (coordinator/executor), coordinatorSub?, lanes?, roles?, codeProjects?, wakeChannel?（仅老板为 executor 设置，null 清除）', { risk: 'high' }),
  c('mcp.agent.set_enabled', '员工与权限', '启停本租户云 Agent；停用会先封锁本地权限并撤销所有活跃会话，启用不恢复旧会话', 'sub, enabled, requestKey', { risk: 'high' }),
  c('mcp.coordination.cancel', '员工与权限', '仅取消未领取且无租约的开放任务；保留审计与历史', 'taskId, expectedVersion, requestKey, reason', { risk: 'high' }),
  c('mcp.agent.update', '员工与权限', '老板调整已有云 Agent 身份与授权范围；不重新签发会话或登录地址', 'identityKey 或 sub, requestKey, expectedRevision?, identity?, scope?, defaultScope?, allowedScopes?, projects?, codeProjects?, roles?, coordinatorSub?, lanes?, executorDelegation?, wakeChannel?（仅老板，null 回到 pull_only）', { risk: 'high' }),
  c('mcp.agent.audit', '员工与权限', '查看指定云 Agent 的不可变权限变更审计', 'identityKey 或 sub, limit?, after?', { readOnly: true }),
  c('mcp.coordination.open', '员工与权限', '向协调者交付任务或新建协调者并交付任务', 'coordinatorSub 或 coordinator, project, title, message, requestKey, taskId?', { risk: 'high' }),
  c('mcp.daily_report.list', '看板与状态', '协调者日报只读分页、指定版本全文及待催报状态', 'action=list|get|requests, dateFrom?, dateTo?, coordinatorSub?, project?, keyword?, reportId?, version?, limit?, after?', { readOnly: true }),
  c('mcp.daily_report.request', '看板与状态', '请求已授权主笔更新今天的全公司日报；无真实活动则静默跳过', 'note?, requestKey', { risk: 'high' }),
  c('mcp.daily_report.config.get','看板与状态','查看本租户主笔及固定 PST 出报时间，无配置时为关闭','无参数',{readOnly:true}),
  c('mcp.daily_report.config.set','看板与状态','指定/收回独立主笔、调整每天固定 PST 分钟；不改变项目或代码权限','reporterIdentityKey? 或 reporterSub?(null 撤销), minuteOfDay?(0..1439), expectedRevision, requestKey',{risk:'high'}),
  c('mcp.coordination.seat.list','看板与状态','查看协调者席位和未结案数','coordinatorSub, includeClosed?, cursor?, limit?', {readOnly:true}),
  c('mcp.coordination.seat.rebind','员工与权限','交接未结任务到同一主体的新席位','coordinatorSub, fromCoordinatorId, coordinatorId, requestKey',{risk:'high'}),
  c('mcp.coordination.seat.close','员工与权限','显式关闭空闲协调席位','coordinatorSub, coordinatorId, requestKey',{risk:'high'}),
  c('mcp.session_roster.history','看板与状态','只读查看本租户公司发给一个执行会话的指令，不含会话聊天','sessionId, project?, eventAction?, cursor?, limit?；或 sessionId, eventKey',{readOnly:true}),
  c('mcp.session_roster.list','看板与状态','只读查看本租户已启用云执行者与获准且确认未归档的本机会话','无',{readOnly:true}),
  c('mcp.session_roster.register','员工与权限','登记或停用对已有 Paseo 会话的观测许可；不会创建或启动会话','sessionId, enabled, runnerId/projects/scopes（启用必填）, title?, expectedRevision?',{risk:'high'}),
  c('mcp.session_roster.set_draining','员工与权限','按本租户逻辑会话停接或恢复新单；保留在途指令与租约','sessionId, draining, drainReason?（manual/quota_low/maintenance）',{risk:'high'}),
  c('mcp.session_roster.force_release','员工与权限','老板解除指定会话的空闲团队归属；不撤活跃任务租约','sessionId',{risk:'high'}),
  c('mcp.playbook.get','看板与状态','查看协调者/执行者规范、默认层与有效文案指纹','identity?, scope?, projects?',{readOnly:true}),
  c('mcp.playbook.set','员工与权限','按版本编辑一层规范或恢复默认，不改变授权','identity?, layer, key?, value, expectedVersion, requestKey, scope?, projects?',{risk:'high'}),
  c('mcp.coordination.list', '看板与状态', '双身份协调任务（有界分页、状态计数与最后动作摘要）', 'project?, coordinatorSub?, coordinatorId?, executorSub?, keyword?, taskId?, state?, limit?, after?', { readOnly: true }),
  c('mcp.coordination.audit', '员工与权限', '回放双身份协同审计完整正文', 'coordinatorSub?, executorSub?, project?, taskId?, limit?, after?', { readOnly: true }),
  c('mcp.session.list', '员工与权限', '列出已入职云 Agent 的脱敏活跃 OAuth 会话', 'sub?', { readOnly: true }),
  c('mcp.session.revoke', '员工与权限', '按会话 ID 或主体立即吊销云 Agent OAuth 凭据', 'sessionId 或 sub', { risk: 'high' }),
  c('mcp.budget.set', '员工与权限', '设置某任务的 company_ops 次数预算覆盖（{ <tool>: 0..20 }，空对象清除）', 'taskId, budget', { risk: 'high' }),
  c('mcp.verify_auth.get', '员工与权限', '查看各项目隔离合成验证账号映射（仅别名；不含密码）', '无', { readOnly: true }),
  c('mcp.verify_auth.set', '员工与权限', '设置某项目的隔离合成验证账号别名（须 MCP_SYNTH_ 前缀；clear=true 清除）', 'project, alias?, env?, clear?', { risk: 'high' }),
  c('mcp.device_verify.get', '员工与权限', '查看各项目隔离设备验证配置（发布源版本/摘要、隔离设备标识；不含凭据）', '无', { readOnly: true }),
  c('mcp.device_verify.set', '员工与权限', '设置某项目的隔离设备验证配置（https 发布源 + 64 位摘要 + dedicated_test 设备；clear=true 清除）', 'project, release?, device?, env?, clear?', { risk: 'high' }),
  c('github.app.configure', '员工与权限', '配置 GitHub App（App ID、Installation ID、私钥绝对路径；私钥正文不入库，文件须 600）', 'appId, installationId, privateKeyFile', { risk: 'high' }),
  c('github.app.status', '员工与权限', '查看 GitHub App 配置状态（不含私钥；列出待配置项）', '无', { readOnly: true }),
  c('github.app.clear', '员工与权限', '清除 GitHub App 配置（不删除私钥文件）', '无', { risk: 'high' }),
  c('github.repo_map.set', '员工与权限', '为项目设置追加的确切 GitHub 仓库白名单（owner/repo；空数组清除该项目追加；禁止通配/组织级）', 'project, repositories', { risk: 'high' }),
  c('github.repo_map.get', '员工与权限', '读取项目已批准仓库（landscape ∪ 追加映射）；不带 project 时只看映射表', 'project?', { readOnly: true }),
  c('github.repo_map.clear', '员工与权限', '清除项目追加映射或整表；landscape 绑定不受影响', 'project?', { risk: 'high' }),
  c('owner.settings.get', '翻译', '老板设置：常用语言', '无', { readOnly: true }),
  c('owner.settings.set', '翻译', '设置老板常用语言（员工回报译成这种语言）', 'lang'),

  c('task.list', '任务', '最近 300 个任务', '无', { readOnly: true }),
  c('task.detail', '任务', '任务详情、审计记录与消息', 'taskId', { readOnly: true }),
  c('task.plan', '任务', '任务所在的整条链（父子任务与消息）', 'taskId', { readOnly: true }),
  c('task.cost', '任务', '任务成本；不带 taskId 时看近期成本', 'taskId?, days?', { readOnly: true }),
  c('task.create', '任务', '新建任务（由执行端签发）', 'title, requirement, acceptanceText, resources?, type?, executorRole?, reviewerRole?, parent?, project?, tag?, discipline?, codeRepoPath?, workIntent?, acceptanceCriteria?, hold?', { runner: true }),
  c('task.update', '任务', '修改任务的标题、需求、可用资源或验收文本；未发出且未改过的派工草稿随之重算', 'taskId, title?, requirement?, resources?, acceptanceText?'),
  c('task.reassign', '任务', '改派执行或复核角色', 'taskId, executorRole?, reviewerRole?, note'),
  c('task.revoke', '任务', '终止在途执行（收回当前租约）', 'taskId, note?'),
  c('task.stop', '任务', '中止这一轮（收回租约并停掉会话）；hold=true 即暂停，下一条消息先扣住', 'taskId, note?, hold?'),
  c('task.interject', '任务', '插话：随下一条消息带给员工；interrupt=true 时立即中止并重派', 'taskId, text, interrupt?'),
  c('task.void', '任务', '作废任务', 'taskId, note'),
  c('task.delete', '任务', '删除（退役）任务', 'taskId, note'),
  c('task.pause', '任务', '暂停全部派工', '无'),
  c('task.resume', '任务', '恢复派工', '无'),
  c('fault.grant', '任务', '为已耗尽的恢复预算授权一次新窗口（窗口从员工的下一次真实尝试开始计时；同一事件只授权一次）', 'taskId, target, phase, incident, note, idempotencyKey', { risk: 'high' }),

  c('decide', '决策与消息', '对任务作决定（decision 为 approve、reject 或 reply）', 'taskId, decision, note?', { risk: 'high' }),
  c('approve', '决策与消息', '通过（验收或决定）', 'taskId, note?', { risk: 'high' }),
  c('reject', '决策与消息', '驳回', 'taskId, note', { risk: 'high' }),
  c('reply', '决策与消息', '回复任务', 'taskId, note'),
  c('inbox', '决策与消息', '老板收件箱（待决定与提示）', '无', { readOnly: true }),
  c('notice.list', '决策与消息', '未处理的提示', '无', { readOnly: true }),
  c('notice.resolve', '决策与消息', '标记提示已处理', 'key'),
  c('instruct', '决策与消息', '向员工下达老板指示', 'text', { risk: 'high' }),
  c('direction.add', '决策与消息', '记入公司方向', 'text', { risk: 'high' }),
  c('message.list', '决策与消息', '待发消息（可按任务筛选）', 'taskId?, includeSent?', { readOnly: true }),
  c('message.records', '决策与消息', '已发送消息记录', '无', { readOnly: true }),
  c('message.chains', '决策与消息', '消息链：按任务链排好的已发、待发与后续步骤的派工消息', '无', { readOnly: true }),
  c('message.plan', '决策与消息', '提前安排流水线后续步骤的消息（改写或先扣住）', 'requirement, revision, index, step, body?, hold?'),
  c('message.edit', '决策与消息', '修改待发消息的正文', 'messageId, body'),
  c('message.draft', '决策与消息', '参考老板最近改稿偏好起草派工消息，保留原扣住状态', 'taskId, step?, channel?', { runner: true }),
  c('message.edit_rendered', '决策与消息', '按员工看到的样子修改待发消息', 'messageId, employeeId, rendered'),
  c('message.hold', '决策与消息', '暂存待发消息', 'messageId'),
  c('message.release', '决策与消息', '放行待发消息（取消暂存）', 'messageId', { risk: 'high' }),
  c('message.send', '决策与消息', '放行消息，由调度器下一轮派工', 'messageId', { risk: 'high' }),

  c('note.list', '笔记', '列出笔记（可按线筛选）', 'lane?', { readOnly: true }),
  c('note.preview', '笔记', '预览某条线的笔记正文', 'lane', { readOnly: true }),
  c('note.add', '笔记', '添加笔记', 'lane, text, pinned?, proposed?'),
  c('note.edit', '笔记', '修改笔记', 'noteId, text'),
  c('note.pin', '笔记', '置顶或取消置顶', 'noteId, pinned'),
  c('note.activate', '笔记', '启用待定笔记', 'noteId'),
  c('note.remove', '笔记', '删除笔记', 'noteId'),
  c('note.consolidate', '笔记', '合并整理笔记（dryRun 只预览）', 'lane?, dryRun?'),
  c('note.consolidations', '笔记', '整理记录', 'limit?', { readOnly: true }),
  c('note.consolidation.undo', '笔记', '撤销一次整理', 'id'),

  c('route.list', '路由', '任务路由（任务类型）列表', '无', { readOnly: true }),
  c('route.save', '路由', '新增或修改任务路由', 'type, label, executorRole, reviewerRole, code?, executeBody?, reviewBody?, next?, hold?', { risk: 'high' }),
  c('route.disable', '路由', '停用任务路由', 'type', { risk: 'high' }),

  c('agent.list', '员工与权限', '职能列表（员工定义、在岗实例与职能策略）', '无', { readOnly: true }),
  c('agent.policy.list', '员工与权限', '职能策略列表', '无', { readOnly: true }),
  c('agent.policy.set', '员工与权限', '设置职能策略（停用、允许、禁止、语言），对该职能的所有员工生效', 'role, disabled?, allow?, deny?, lang?'),
  c('guard.list', '员工与权限', '保护清单与锁定说明', '无', { readOnly: true }),
  c('guard.protect', '员工与权限', '把命令加入保护清单（ownerOnly 缺省为仅老板可调用）', 'command, ownerOnly?'),
  c('guard.set', '员工与权限', '同 guard.protect（别名）', 'command, ownerOnly?'),
  c('guard.unprotect', '员工与权限', '移出保护清单', 'command'),
  c('def.list', '员工与权限', '员工定义（能力）列表', '无', { readOnly: true }),
  c('def.ensure', '员工与权限', '新建或修改员工定义', 'id, role, provider, model, thinking?, maxInstances?, priority?, weight?, enabled?'),
  c('def.enable', '员工与权限', '启用员工定义', 'id'),
  c('def.disable', '员工与权限', '停用员工定义', 'id, reason?'),
  c('session.policy', '员工与权限', '读取或设置会话策略（reuse 或 oneshot）', 'policy?'),
  c('dispatch.preference', '员工与权限', '读取或设置优先订阅（"" 表示不设优先）与通道偏好（按工种、路线类型或岗位定先用哪条通道）', 'provider?, lanePreference?'),

  c('idp.status', '身份与云端', '身份服务状态', '无', { readOnly: true }),
  c('idp.user.list_agents', '身份与云端', '员工身份用户列表', '无', { readOnly: true }),
  c('idp.tenant.create', '身份与云端', '开通身份租户', 'slug, displayName', { risk: 'high' }),
  c('idp.client.ensure', '身份与云端', '确保客户端存在（按角色）', 'role, clientName?, ttlSeconds?', { risk: 'high' }),
  c('idp.client.create', '身份与云端', '新建客户端（按角色）', 'role, clientName?, ttlSeconds?', { risk: 'high' }),
  c('idp.client.reset', '身份与云端', '重置客户端', 'clientId', { risk: 'high' }),
  c('idp.client.reset_secret', '身份与云端', '重置客户端密钥', 'clientId', { risk: 'high' }),
  c('idp.client.claims.set', '身份与云端', '设置客户端的角色声明', 'clientId, role', { risk: 'high' }),
  c('idp.request', '身份与云端', '调用身份服务管理接口（path 以 /admin/ 开头）', 'method, path, body?', { risk: 'high' }),
  c('agent.identity.ensure', '身份与云端', '确保员工身份用户存在', 'employee, displayName?'),
  c('agent.create', '身份与云端', '同 agent.identity.ensure（别名）', 'employee, displayName?'),
  c('cf.api', '身份与云端', '调用 Cloudflare 接口（path 以 /accounts/<账号>/ 开头）', 'method, path, body?', { risk: 'high' }),

  c('db.read', '数据与审计', '只读查询（单条 SELECT）', 'sql, vars?', { readOnly: true }),
  c('db.write', '数据与审计', '任意写入（SurrealQL）', 'sql, vars?', { risk: 'high' }),
  c('incident.drill', '数据与审计', '严重故障单升级演练（固定演练键，只动演练单；at 为测试时钟）', 'action, at?, taskId?', { risk: 'high' }),
  c('ops.job.list', '数据与审计', '执行端作业列表', 'state?, limit?', { readOnly: true }),
  c('ops.job.get', '数据与审计', '执行端作业详情', 'id', { readOnly: true }),
  c('audit.list', '数据与审计', '审计记录（可按员工、任务、命令筛选）', 'limit?, agent?, task?, command?', { readOnly: true }),

  c('host.exec', '主机与发布', '在主机上执行命令（以受限用户身份）', 'host, command, timeoutSec?', { risk: 'high', runner: true }),

  c('translate.preview', '翻译', '预览译文', 'lang, text', { readOnly: true }),
  c('translate.message', '翻译', '为待发消息补译（lang 为 null 时清除）', 'messageId, lang'),
];
