/**
 * 派工消息的纯渲染：模板、占位替换、工作目录行与反向渲染。不读数据库，也不读宿主状态。
 * 派工投递与老板看板共用这里的函数，员工收到的文本与看板上显示的文本逐字相等。
 */
export type MessageStep = 'execute' | 'review' | 'rework' | 'nudge' | 'notice';

/** The concrete values a stored body renders with. A preview and the real send use the same context, so they match. */
export interface RenderContext {
  sckBin: string;
  commDir: string;
  findingsFile?: string;
  taskId: string;
  acId?: string;
}

/** The deploy-leg machine criterion id every code dispatch may name when the task carries no readable criteria. */
export const DEFAULT_MACHINE_CRITERION = 'AC-BASE-DEPLOY-1';

/** 任务卡上决定派工正文的字段。任务字段是事实来源：没被老板改过的草稿随这些字段重算。 */
export interface PromptTask {
  title?: string;
  /** 做什么。 */
  requirement?: string;
  /** 可以用什么：老板在任务卡上写的工具、账号、资料、参考实现。 */
  resources?: string;
  /** 如何验证。 */
  acceptance?: string;
  /** 这一步必须守的流程约束（如“不要合并 PR”），紧跟在“做什么”后面；需求再长也留在消息里。 */
  note?: string;
  /** 上一轮受阻后老板给的答复，还没被下一次工作结果消化：放在消息最前面，原话带给员工。 */
  answer?: OwnerAnswer;
  /** 老板在上一轮进行中插的话，还没有随任何消息发出：放在消息最前面（老板答复之后），原话带给员工。 */
  notes?: string[];
  /** 返工消息里的上一轮复盘（完工分析起草，已带说明行）：跟在“先修复退回意见”之后。只有返工用。 */
  analysisLead?: string;
}

/** 一次受阻与老板的答复。 */
export interface OwnerAnswer { blocker?: string; reply: string; source?: 'coordination' }

/** 答复内联进消息的上限；更长的指向 answer.md（执行端领取时落盘，云端与网页通道内联）。 */
export const ANSWER_LIMIT = 2000;
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}…` : text;
/** 恢复受阻任务的开头：员工上轮缺什么、老板怎么答的。 */
export function answerLead(answer: OwnerAnswer | undefined): string | undefined {
  const reply = answer?.reply.trim();
  if (!reply) return undefined;
  const who = answer?.source === 'coordination' ? '协调席补充' : '老板答复';
  return [answer!.blocker?.trim() ? `上一轮你报告受阻：${clip(answer!.blocker.trim().replace(/\s+/g, ' '), 300)}` : '上一轮你报告受阻。',
    reply.length <= ANSWER_LIMIT ? `${who}：\n${reply}`
      : answer?.source === 'coordination' ? '协调席补充较长，全文在 answer.md，先读。' : '老板已答复，答复较长，全文在 answer.md，先读。', '按答复接着做。'].join('\n');
}

/**
 * 返工消息里的复盘段。文字是模型读退回意见后起草的，不是老板的原话：写明来源，并以退回意见原文为准。
 * 没有建议就没有这一段。
 */
export function analysisLead(next: string | undefined): string | undefined {
  const text = next?.trim();
  return text ? `上一轮的情况（系统读退回意见后整理的，与退回意见原文不一致时以原文为准）：\n${text}` : undefined;
}

/** 老板插话的开头：原话逐条列出。 */
export function noteLead(notes: readonly string[] | undefined): string | undefined {
  const lines = (notes ?? []).map(note => note.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  return ['老板补充（上一轮进行中说的，按这个调整）：', ...lines.map(note => clip(note, ANSWER_LIMIT))].join('\n');
}

/** 消息最前面由老板的话组成的那一段：对受阻的答复，加上进行中的插话。存下原文，重派照抄时据此去掉旧的。 */
export const ownerLead = (task: Pick<PromptTask, 'answer' | 'notes'>): string | undefined =>
  [answerLead(task.answer), noteLead(task.notes)].filter(Boolean).join('\n\n') || undefined;

/** 超过这个长度的需求或验收不内联进消息，改为指向 task.md：长文档放文件里，消息只说要点。 */
export const INLINE_LIMIT = 6000;

const fits = (text?: string): boolean => !!text?.trim() && text.trim().length <= INLINE_LIMIT;
const titled = (task: PromptTask) => task.title?.trim() ? `《${task.title.trim()}》` : '这项任务';

/** 每条线都有的两样：线的笔记与公司工作能力目录。 */
const COMMON_RESOURCES = `notes.md 是这条线积累的经验，先读。公司工具直接调用：task_context 读任务全貌，company_landscape 查仓库、服务与部署方式，company_ops 调运维能力；其余能力用 sck list 查看。`;
/** 收尾约定：执行端靠首行结论给任务收尾（runner/lifecycle.ts 的 workResult），完工分析上线前必须留在消息里。 */
const CLOSE_EXECUTE = `做完后用 task_submit 交卷，写清完成情况、验证结果和产物位置，然后结束本轮；缺前置条件做不下去时用 task_block 说明缺什么。没有这些工具时，在最终答复里写清同样内容，受阻时首行写“工作结果：受阻”。`;
const CLOSE_REVIEW = `复核完用 task_review 给出结论（verdict：pass 通过、return 退回），findings 逐条写证据，然后结束本轮；无法复核时用 task_block 说明缺什么。没有这些工具时，最终答复首行写“复核结论：通过”或“复核结论：退回”（受阻写“工作结果：受阻”），随后逐条给出证据。`;
const REVIEW_FIRST = `先查第 1 条（老板视角的结果），不成立就说明原因并退回；成立后再逐条复验其余标准。`;

/** 资源清单内联的上限：三段都顶格时整条消息仍在补译上限（20000 字）之内。 */
export const RESOURCES_LIMIT = 3000;
const resourcesSection = (task: PromptTask): string =>
  ['可以用：', (task.resources?.trim().length ?? 0) > RESOURCES_LIMIT ? '任务卡列的资源见 task.md 的“可以用”一节。' : task.resources?.trim(),
    COMMON_RESOURCES].filter(Boolean).join('\n');

function executeMessage(task: PromptTask, code: boolean): string {
  const what = fits(task.requirement) ? task.requirement!.trim() : `完成${titled(task)}，完整需求在 task.md。`;
  const verify = ['验证：',
    fits(task.acceptance) ? task.acceptance!.trim() : task.acceptance?.trim() ? '按 task.md 的验收标准逐条自验。' : '自己验证结果成立，并说明是怎么验证的。',
    // 提交行留着：上线核验要的是实际合并提交，执行端从工作树取的 HEAD 可能还是合并前的 PR head。
    code ? '在最终提交上逐条自验，交卷时在 sha 填被验证的完整 40 位提交（不用工具时在最终答复单独一行写“提交：<完整40位SHA>”）。' : undefined, CLOSE_EXECUTE].filter(Boolean).join('\n');
  return [what, task.note?.trim() ? `注意：${task.note.trim()}` : undefined, resourcesSection(task), verify].filter(Boolean).join('\n\n');
}

function reviewMessage(task: PromptTask, code: boolean): string {
  const what = [`独立复验${titled(task)}的交付，提交的成果在 task.md 的“待复核成果”一节。`,
    fits(task.requirement) ? `原需求：\n${task.requirement!.trim()}` : '原需求见 task.md。'].join('\n\n');
  const verify = ['验证：', fits(task.acceptance) ? task.acceptance!.trim() : '按 task.md 的验收标准逐条复验。',
    REVIEW_FIRST, code ? '代码任务在最终合入提交上核对。' : undefined, CLOSE_REVIEW].filter(Boolean).join('\n');
  return [what, task.note?.trim() ? `注意：${task.note.trim()}` : undefined, resourcesSection(task), verify].filter(Boolean).join('\n\n');
}

/**
 * 派工正文：做什么、可以用什么、如何验证三段，内容取自任务卡。存进表里的就是完整正文，老板看到、改到的与员工收到的是同一段话。
 * 返工在前面加一句指向退回意见；催办在前面加一句说明上一轮没有结果。
 */
export function composeMessage(step: MessageStep, task: PromptTask, code = false, phase = 'doing'): string {
  const body = step === 'review' ? reviewMessage(task, code)
    : step === 'rework' ? ['上一轮被退回，先修复 findings/round-NN.md 里的问题。', task.analysisLead?.trim(), executeMessage(task, code)].filter(Boolean).join('\n\n')
      : step === 'execute' ? executeMessage(task, code)
        : `上一轮结束时没有给出工作结果，请接着做完。\n\n${phase === 'review' ? reviewMessage(task, code) : executeMessage(task, code)}`;
  return [ownerLead(task), body].filter(Boolean).join('\n\n');
}

/** A route's own template still has to point the session at its notes; the stored draft is the full text the owner previews. */
export const routeBody = (body?: string): string | undefined =>
  body?.trim() ? (body.includes('notes.md') ? body : `先读 notes.md。${body}`) : undefined;

/**
 * Pure send-time rewriting of the stored short body. The owner edits the short form; the employee receives
 * concrete absolute paths and a tool binary that is actually on disk. No database or host state is read here.
 */
export function renderMessage(body: string, opts: RenderContext): string {
  const { sckBin, commDir, findingsFile, taskId, acId } = opts;
  const taskFile = `${commDir.replace(/\/+$/, '')}/task.md`;
  const findings = findingsFile ? `${commDir.replace(/\/+$/, '')}/${findingsFile.replace(/^\/+/, '')}` : undefined;
  return body
    .replaceAll('{taskId}', taskId)
    .replaceAll('{acId}', acId ?? DEFAULT_MACHINE_CRITERION)
    .replaceAll('sck call', `'${sckBin}' call`)
    .replaceAll(/(?<![\w./-])task\.md/g, () => taskFile)
    .replaceAll(/(?<![\w./-])notes\.md/g, () => `${commDir.replace(/\/+$/, '')}/notes.md`)
    .replaceAll(/(?<![\w./-])answer\.md/g, () => `${commDir.replace(/\/+$/, '')}/answer.md`)
    .replaceAll(/findings\/round-(?:\d+|NN)\.md/g, findings ?? 'findings/round-NN.md');
}

/**
 * The body to send: an unedited template still gets its path variables substituted; a body the owner wrote
 * (body_edited) is sent verbatim, exactly as the board showed it.
 */
export function renderDispatchBody(body: string, message: { bodyVerbatim?: boolean }, ctx: RenderContext): string {
  return message.bodyVerbatim ? body : renderMessage(body, ctx);
}

/** Head of the workdir line a dispatch appends after the rendered body. The line is absent when the claim names no worktree. */
const WORKDIR_HEAD = '工作目录：';

/** What the employee receives: the rendered body, then the workdir line when the dispatch names one. */
export function dispatchText(body: string, workdir?: string): string {
  return workdir ? `${body}\n${WORKDIR_HEAD}${workdir}` : body;
}

/**
 * The rendered body without the workdir line a dispatch appends. The owner edits the text the employee will read; the workdir line
 * is the claim's to name, so an edit takes it off before the body is reversed, and the dispatch appends it again.
 */
export function bodyOfDispatch(text: string): string {
  return text.replace(/\r?\n工作目录：[^\r\n]*(?:\r?\n)*$/, '');
}

/** The step a task's next dispatch sends: review while the task is in review, rework after any return, otherwise execute. */
export function stepOfTask(state: string | undefined, returned: boolean): MessageStep {
  return state === 'review' ? 'review' : returned ? 'rework' : 'execute';
}

/** The first required machine criterion of a task's acceptance list; the default leg id when none is readable. */
export function machineCriterionOf(criteria: unknown): string {
  if (Array.isArray(criteria)) {
    for (const item of criteria) {
      if (item && typeof item === 'object' && (item as { kind?: unknown }).kind === 'machine' &&
        (item as { required?: unknown }).required === true && typeof (item as { id?: unknown }).id === 'string') {
        return (item as { id: string }).id;
      }
    }
  }
  return DEFAULT_MACHINE_CRITERION;
}

/** Code steps name the task's machine criterion; plain steps carry no {acId} placeholder. */
export function acIdOf(step: MessageStep, criteria: unknown): string | undefined {
  return step === 'execute' || step === 'rework' ? machineCriterionOf(criteria) : undefined;
}

/**
 * The stored body that renders back to exactly `rendered` under `ctx`, or undefined when no such body exists. The owner edits
 * the text the employee will receive. The edit is kept only when rendering the stored body reproduces the edited text, so a path or
 * a command typed by hand can never reach the employee differently from what the board showed.
 */
export function unrenderMessage(rendered: string, ctx: RenderContext): string | undefined {
  const commDir = ctx.commDir.replace(/\/+$/, '');
  const swap = (source: string, from: string, to: string) => from ? source.split(from).join(to) : source;
  let body = rendered;
  if (ctx.findingsFile) body = swap(body, `${commDir}/${ctx.findingsFile.replace(/^\/+/, '')}`, 'findings/round-NN.md');
  body = swap(body, `'${ctx.sckBin}' call`, 'sck call');
  body = swap(body, `${commDir}/notes.md`, 'notes.md');
  body = swap(body, `${commDir}/answer.md`, 'answer.md');
  body = swap(body, `${commDir}/task.md`, 'task.md');
  body = swap(body, ctx.taskId, '{taskId}');
  body = swap(body, ctx.acId ?? DEFAULT_MACHINE_CRITERION, '{acId}');
  return renderMessage(body, ctx) === rendered ? body : undefined;
}
