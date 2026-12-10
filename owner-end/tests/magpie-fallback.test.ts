import { expect, test } from 'bun:test';
import { chatText, chatTextWithFallback } from '../src/translate.ts';
import { planRequirementWith } from '../src/iteration-planner.ts';

const base = { baseUrl: 'https://model.example/v1', model: 'main-model', apiKey: 'test' };

const timeoutFetch = (async () => {
  const error = new Error('The operation timed out');
  error.name = 'TimeoutError';
  throw error;
}) as unknown as typeof fetch;

const okFetch = (content: unknown) => (async (_url: unknown, init?: RequestInit) =>
  Response.json({ choices: [{ message: { content } }], model: JSON.parse(String(init?.body)).model })) as unknown as typeof fetch;

test('主模型超时且配置回退：回退模型重试一次并标记 fallback', async () => {
  const seen: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string;
    seen.push(model);
    if (model === 'main-model') {
      const error = new Error('The operation timed out');
      error.name = 'TimeoutError';
      throw error;
    }
    return Response.json({ choices: [{ message: { content: '回退结果' } }] });
  }) as unknown as typeof fetch;
  const result = await chatTextWithFallback({ ...base, fallbackModel: 'fallback-model' }, [{ role: 'user', content: 'x' }], fetchImpl);
  expect(result).toEqual({ text: '回退结果', fallback: true });
  expect(seen).toEqual(['main-model', 'fallback-model']);
});

test('未配置回退或回退与主模型相同：超时直接抛出不重试', async () => {
  const error = await chatTextWithFallback(base, [{ role: 'user', content: 'x' }], timeoutFetch).then(() => undefined, (e: unknown) => e);
  expect(String(error)).toContain('超时');
  const same = await chatTextWithFallback({ ...base, fallbackModel: 'main-model' }, [{ role: 'user', content: 'x' }], timeoutFetch).then(() => undefined, (e: unknown) => e);
  expect(String(same)).toContain('超时');
});

test('非超时失败（HTTP 拒绝、网络不可达）不回退', async () => {
  const reject = (async () => new Response('no', { status: 500 })) as unknown as typeof fetch;
  const error = await chatTextWithFallback({ ...base, fallbackModel: 'fallback-model' }, [{ role: 'user', content: 'x' }], reject).then(() => undefined, (e: unknown) => e);
  expect(String(error)).toContain('500');
  const network = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const netError = await chatTextWithFallback({ ...base, fallbackModel: 'fallback-model' }, [{ role: 'user', content: 'x' }], network).then(() => undefined, (e: unknown) => e);
  expect(String(netError)).toContain('不可达');
  expect(String(netError)).not.toContain('超时');
});

test('回退自身失败：错误照常抛出并标记 fallbackAttempted', async () => {
  const both = (async () => {
    const error = new Error('The operation timed out');
    error.name = 'TimeoutError';
    throw error;
  }) as unknown as typeof fetch;
  const error = await chatTextWithFallback({ ...base, fallbackModel: 'fallback-model' }, [{ role: 'user', content: 'x' }], both)
    .then(() => undefined, (e: unknown) => e);
  expect((error as { fallbackAttempted?: boolean }).fallbackAttempted).toBe(true);
});

test('主模型直接成功：不走回退，fallback=false', async () => {
  const result = await chatTextWithFallback({ ...base, fallbackModel: 'fallback-model' }, [{ role: 'user', content: 'x' }], okFetch('正解'));
  expect(result).toEqual({ text: '正解', fallback: false });
});

test('规划输出携带 fallbackUsed 标记供诊断持久化，且不影响 steps 校验', async () => {
  const plan = { steps: [{ title: '步骤一', context: '范围', acceptance: '验收' }] };
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string;
    if (model === 'main-model') {
      const error = new Error('The operation timed out');
      error.name = 'TimeoutError';
      throw error;
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
  }) as unknown as typeof fetch;
  const output = await planRequirementWith({ ...base, fallbackModel: 'fallback-model' }, fetchImpl)({ content: {} } as never) as { fallbackUsed?: boolean; steps: unknown[] };
  expect(output.fallbackUsed).toBe(true);
  expect(Array.isArray(output.steps)).toBe(true);
});

test('chatText 超时与不可达区分：超时带 timedOut 标记', async () => {
  const timeout = await chatText(base, [{ role: 'user', content: 'x' }], timeoutFetch).then(() => undefined, (e: unknown) => e);
  expect((timeout as { timedOut?: boolean }).timedOut).toBe(true);
  const network = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const netError = await chatText(base, [{ role: 'user', content: 'x' }], network).then(() => undefined, (e: unknown) => e);
  expect((netError as { timedOut?: boolean }).timedOut).toBeUndefined();
});

test('环境解析：MAGPIE_FALLBACK_MODEL 进入配置', async () => {
  const { testConfig } = await import('./_support.ts');
  const env = {
    MAGPIE_BASE_URL: 'https://magpie.test.invalid/v1', MAGPIE_MODEL: 'm', MAGPIE_API_KEY: 'k',
    MAGPIE_FALLBACK_MODEL: 'group/sck-opus',
  };
  const config = testConfig(env);
  expect(config.magpie?.fallbackModel).toBe('group/sck-opus');
  const bare = testConfig({ MAGPIE_BASE_URL: 'https://magpie.test.invalid/v1', MAGPIE_MODEL: 'm', MAGPIE_API_KEY: 'k' });
  expect(bare.magpie?.fallbackModel).toBeUndefined();
});
