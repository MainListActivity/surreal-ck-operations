import { expect, test } from 'bun:test';
import { chatText, fastLane } from '../src/translate.ts';
import { classifyFeedbackWith } from '../src/feedback-triage.ts';
import { planRequirementWith } from '../src/iteration-planner.ts';

type SeenRequest = { model?: string; reasoning_effort?: string };
const capture = (content: unknown, finishReason?: string) => {
  const seen: SeenRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as SeenRequest);
    return Response.json({ choices: [{ message: { content }, ...(finishReason ? { finish_reason: finishReason } : {}) }] });
  }) as unknown as typeof fetch;
  return { seen, fetchImpl };
};
const config = {
  baseUrl: 'https://model.example/v1', model: 'main-model', apiKey: 'test',
  fastModel: 'fast-model', fastReasoningEffort: 'none',
};

test('快通道换用 fastModel 并透传 reasoning_effort，慢通道保持主模型且不带推理参数', async () => {
  const decision = { disposition: 'dismiss', category: 'noise', reason: '无诉求' };
  const triage = capture(JSON.stringify(decision));
  await classifyFeedbackWith(config, triage.fetchImpl)({ feedback: {} as never, candidates: [] });
  expect(triage.seen[0]).toMatchObject({ model: 'fast-model', reasoning_effort: 'none' });

  const plan = { steps: [{ title: '步骤', context: '范围', acceptance: '验收' }] };
  const planning = capture(JSON.stringify(plan));
  await planRequirementWith(config, planning.fetchImpl)({ content: {} } as never);
  expect(planning.seen[0]?.model).toBe('main-model');
  expect('reasoning_effort' in (planning.seen[0] ?? {})).toBe(false);
});

test('fastModel 缺省时快通道回落主模型，未配置推理档位不透传参数', async () => {
  const bare = { baseUrl: 'https://model.example/v1', model: 'main-model', apiKey: 'test' };
  expect(fastLane(bare).model).toBe('main-model');
  expect(fastLane(bare).reasoningEffort).toBeUndefined();
  const lane = fastLane(config);
  expect(lane.model).toBe('fast-model');
  expect(lane.fastReasoningEffort).toBeUndefined();
});

test('content 为 null 且 finish_reason=length 视为失败而不是空结果', async () => {
  const { fetchImpl } = capture(null, 'length');
  const error = await chatText({ baseUrl: 'https://model.example/v1', model: 'm', apiKey: 'k' }, [{ role: 'user', content: 'x' }], fetchImpl)
    .then(() => undefined, (e: unknown) => e);
  expect(error).toBeDefined();
  expect(String(error)).toContain('截断');
});

test('content 为 null 即使无 finish_reason 也不当空结果咽下', async () => {
  const { fetchImpl } = capture(null);
  const error = await chatText({ baseUrl: 'https://model.example/v1', model: 'm', apiKey: 'k' }, [{ role: 'user', content: 'x' }], fetchImpl)
    .then(() => undefined, (e: unknown) => e);
  expect(error).toBeDefined();
});

test('环境解析：快模型与推理档位进入配置，非法档位拒绝启动', async () => {
  const { testConfig } = await import('./_support.ts');
  const env = {
    MAGPIE_BASE_URL: 'https://magpie.test.invalid/v1', MAGPIE_MODEL: 'm', MAGPIE_API_KEY: 'k',
    MAGPIE_FAST_MODEL: 'fm', MAGPIE_FAST_REASONING_EFFORT: 'none',
  };
  const cfg = testConfig(env);
  expect(cfg.magpie).toMatchObject({ model: 'm', fastModel: 'fm', fastReasoningEffort: 'none' });
  const bare = testConfig({ MAGPIE_BASE_URL: 'https://magpie.test.invalid/v1', MAGPIE_MODEL: 'm', MAGPIE_API_KEY: 'k' });
  expect(bare.magpie?.fastModel).toBeUndefined();
  expect(bare.magpie?.fastReasoningEffort).toBeUndefined();
  expect(() => testConfig({ ...env, MAGPIE_FAST_REASONING_EFFORT: 'turbo' })).toThrow('none/low/medium/high');
});
