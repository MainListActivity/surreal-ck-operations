/**
 * 模型调用（magpie，OpenAI 兼容的 chat completions）：译文与笔记整理的改写。只把结果交给调用方，不保存。
 * 失败时抛 upstream_error；调用方保留原文，老板可以手工写译文或稍后重试。
 */
import { CompanyError } from '../../src/core-errors.ts';
import type { RewriteNotes } from '../../src/lane-notes-consolidate.ts';
import type { Config } from './env.ts';

export const MAX_TRANSLATION = 20_000;
/** 语言代码：如 en、ja、zh-TW。 */
export const LANG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

export type Magpie = NonNullable<Config['magpie']>;

/** 短任务快通道：MAGPIE_FAST_MODEL 缺省回落主模型；MAGPIE_FAST_REASONING_EFFORT 配置后透传 reasoning_effort。
 * 推理档位只作用于快通道，规划与完工分析等长任务仍按主模型默认行为。 */
export function fastLane(cfg: Magpie): Magpie & { reasoningEffort?: string } {
  return { ...cfg, model: cfg.fastModel ?? cfg.model, reasoningEffort: cfg.fastReasoningEffort, fastReasoningEffort: undefined };
}

/** 一次 chat completions 调用，返回助手的文字内容（去首尾空白后非空，且不超过 MAX_TRANSLATION）。 */
export async function chatText(
  cfg: Magpie & { reasoningEffort?: string },
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model: cfg.model, temperature: 0, messages,
        ...(cfg.reasoningEffort ? { reasoning_effort: cfg.reasoningEffort } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // 超时与其它网络失败分开：推理模型的挂起是超时，回退只针对它（见 chatTextWithFallback）。
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    const failure = new CompanyError('upstream_error', timedOut ? '译文服务超时' : '译文服务不可达');
    if (timedOut) (failure as { timedOut?: boolean }).timedOut = true;
    throw failure;
  }
  if (!response.ok) throw new CompanyError('upstream_error', `译文服务返回 ${response.status}`);
  let body: { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    throw new CompanyError('upstream_error', '译文服务返回了无法解析的响应');
  }
  const choice = body.choices?.[0];
  const content = choice?.message?.content;
  // 推理模型在长度截断时 content 可为 null：必须视为失败，不能当空结果咽下。
  if (content === null && choice?.finish_reason === 'length') {
    throw new CompanyError('upstream_error', '译文服务返回被长度截断');
  }
  if (typeof content !== 'string' || content.trim().length === 0 || content.length > MAX_TRANSLATION) {
    throw new CompanyError('upstream_error', '译文服务没有返回可用的译文');
  }
  return content.trim();
}

/** 主模型超时后回退一次（MAGPIE_FALLBACK_MODEL，可选）：只针对超时——间歇性挂起的推理模型
 * 由非推理模型兜底；非超时失败（拒绝、限流、解析错误）语义不同，不回退。返回是否走了回退，
 * 调用方把它写进诊断，之后按真实回退率决定主模型方向。回退自身失败时错误照常抛出并标记 fallbackAttempted。 */
export async function chatTextWithFallback(
  cfg: Magpie & { reasoningEffort?: string },
  messages: Array<{ role: 'system' | 'user'; content: string }>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<{ text: string; fallback: boolean }> {
  try {
    return { text: await chatText(cfg, messages, fetchImpl, timeoutMs), fallback: false };
  } catch (error) {
    const timedOut = error instanceof CompanyError && (error as { timedOut?: boolean }).timedOut === true;
    if (!timedOut || !cfg.fallbackModel || cfg.fallbackModel === cfg.model) throw error;
    try {
      return { text: await chatText({ ...cfg, model: cfg.fallbackModel }, messages, fetchImpl, timeoutMs), fallback: true };
    } catch (fallbackError) {
      if (fallbackError instanceof CompanyError) (fallbackError as { fallbackAttempted?: boolean }).fallbackAttempted = true;
      throw fallbackError;
    }
  }
}

/** 把消息正文译成目标语言。文件名、路径、命令、代码与标识符保持原样。 */
export async function translateText(
  cfg: Magpie,
  input: { text: string; lang: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (!LANG.test(input.lang)) throw new CompanyError('invalid', 'lang invalid');
  if (input.text.trim().length === 0 || input.text.length > MAX_TRANSLATION) throw new CompanyError('invalid', 'text invalid');
  const system = `把用户消息翻译成语言代码 ${input.lang} 对应的语言。`
    + '文件名、路径、命令、代码、数字和标识符保持原样，不翻译。只输出译文，不加解释。';
  return chatText(fastLane(cfg), [{ role: 'system', content: system }, { role: 'user', content: input.text }], fetchImpl);
}

const NOTE_SYSTEM = '把下面几条同一条线的工作笔记合并成一条经验教训。保留关键事实、数字、文件名和命令，'
  + '不加入新内容，不超过一百字。只输出合并后的这一条笔记。';

/** 笔记整理的改写：把一组笔记合成一条。失败由整理流程回退为最新的原文。 */
export function rewriteNotesWith(cfg: Magpie, fetchImpl: typeof fetch = fetch): RewriteNotes {
  return (texts) => chatText(fastLane(cfg), [
    { role: 'system', content: NOTE_SYSTEM },
    { role: 'user', content: texts.map((text, index) => `${index + 1}. ${text}`).join('\n') },
  ], fetchImpl);
}
