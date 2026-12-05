import { parseArgs } from 'node:util';
import { BoundExcluded, RecordId, RecordIdRange, Surreal } from 'surrealdb';
import { readSecretFile } from '../src/cloud/secret.ts';
import type { FeedbackInput } from '../src/iteration/feedback.ts';
import { isTrialApplication, TRIAL_PROJECT } from '../src/iteration/trial-application.ts';

const PAGE_SIZE = 100;
const REDACTED = '[官网申请信息已脱敏]';
const REQUIREMENT_FIELDS = { title: 200, problem: 6000, acceptance: 3000 };
const PLAN_FIELDS = { title: 160, context: 1000, acceptance: 500 };
const TASK_FIELDS = { title: 200, context: 20000, requirement: 20000, resources: Infinity, acceptance_text: Infinity };
const MESSAGE_FIELDS = ['body', 'sent_body', 'translated_text', 'dispatch_body', 'answer_lead', 'analysis_lead'];
const DERIVATIVE_TABLES = [
  'product_feedback', 'product_requirement', 'requirement_approval', 'requirement_plan', 'task',
  'outbound_message', 'planned_message', 'owner_style_memory', 'idempotency',
] as const;

type Row = Record<string, unknown> & { id: RecordId };
interface SourceFragments {
  identities: Set<string>;
  scenes: Set<string>;
  generated: boolean;
}
type Replacement = (text: string, max?: number) => string;
type TextRedactor = { identity: Replacement; complete: Replacement; generated: boolean };
const totals = () => ({
  applications: 0,
  matched: Object.fromEntries(DERIVATIVE_TABLES.map(table => [table, 0])),
  updated: 0,
  deferred: 0,
  needsReview: 0,
  failed: 0,
});

/** 原文中的字段用固定标签拼装。完整正文和字段值都可能被历史模型原样带入。 */
function fragmentsOf(body: FeedbackInput) {
  const sceneStart = body.text.lastIndexOf('\n场景：');
  const contactStart = body.contact.lastIndexOf('\n联系方式：');
  const organization = body.text.slice('官网试用申请\n机构：'.length, sceneStart);
  const scenes = body.text.slice(sceneStart + '\n场景：'.length);
  const name = body.contact.slice('联系人：'.length, contactStart);
  const contact = body.contact.slice(contactStart + '\n联系方式：'.length);
  return {
    identities: [
      body.text, body.contact, `机构：${organization}`, `联系人：${name}`, `联系方式：${contact}`,
      organization, name, contact,
    ],
    scenes: [`场景：${scenes}`, scenes, ...scenes.split('、')],
  };
}

function replacement(fragments: Iterable<string>): Replacement {
  const phrases = [...new Set([...fragments].map(value => value.trim()).filter(Boolean))];
  if (!phrases.length) return text => text;
  const alternatives = phrases.sort((a, b) => b.length - a.length).map(value => {
    const literal = value.replace(/[|\\{}()[\]^$+*?.]/gu, '\\$&');
    if (value.length === 1) return `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`;
    const start = /^[a-z0-9]/iu.test(value) ? '(?<![a-z0-9_])' : '';
    const end = /[a-z0-9]$/iu.test(value) ? '(?![a-z0-9_])' : '';
    return start + literal + end;
  });
  const pattern = new RegExp(alternatives.join('|'), 'giu');
  return (text, max = Infinity) => {
    // 跳过已经脱敏的片段，避免重复运行时缩短或改写占位说明。
    const segments = text.split(REDACTED);
    const cleaned = segments.map(part => part.replace(pattern, REDACTED)).join(REDACTED);
    return cleaned.length <= max
      ? cleaned
      : segments.map(part => part.replace(pattern, match => '…'.repeat(Math.min(3, match.length)))).join(REDACTED);
  };
}

function redactor({ identities, scenes, generated }: SourceFragments): TextRedactor {
  return { identity: replacement(identities), complete: replacement([...identities, ...scenes]), generated };
}

function textPatch(
  row: Record<string, unknown>, fields: readonly string[] | Record<string, number>, redact: TextRedactor,
): Record<string, string> {
  const entries = Array.isArray(fields) ? fields.map(key => [key, Infinity] as const) : Object.entries(fields);
  const texts = entries.map(([key, max]) => ({ key, max, value: row[key] }))
    .filter((entry): entry is { key: string; max: number; value: string } => typeof entry.value === 'string');
  // 已有需求可能同时关联普通反馈。纯场景词与业务主题重合时，须有同条记录的申请内容佐证。
  const clean = redact.generated || texts.some(({ value }) => redact.identity(value) !== value) ? redact.complete : redact.identity;
  const patch: Record<string, string> = {};
  for (const { key, max, value } of texts) {
    const cleaned = clean(value, max);
    if (cleaned !== value) patch[key] = cleaned;
  }
  return patch;
}

function bodyObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效的历史对象');
  return value as Record<string, unknown>;
}

async function redactDerivatives(db: Surreal, apply: boolean, result: ReturnType<typeof totals>): Promise<void> {
  const matched = new Set<string>();
  const updated = new Set<string>();
  const byRequirement = new Map<string, SourceFragments>();

  async function save(row: Row, patch: Record<string, unknown>): Promise<void> {
    const fields = Object.keys(patch);
    if (!fields.length) return;
    const id = row.id.toString();
    const table = row.id.table.name;
    if (!matched.has(id)) {
      result.matched[table] = (result.matched[table] ?? 0) + 1;
      matched.add(id);
    }
    const dispatchable = table === 'task' || table === 'outbound_message';
    if (dispatchable && row.dispatch_attempt != null) {
      result.deferred++;
      return;
    }
    if (!apply) return;
    // 逐条提交，以原字段作比较。并发改写或进入派工冻结的行留给下一次核对。
    const conditions = fields.map(field => `${field} = $before.${field}`);
    if (dispatchable) conditions.push('dispatch_attempt = NONE');
    const before = Object.fromEntries(fields.map(field => [field, row[field]]));
    try {
      const [changed] = await db.query<[unknown[]]>(`UPDATE $id MERGE $patch WHERE ${conditions.join(' AND ')} RETURN id;`,
        { id: row.id, before, patch }).retry();
      if (changed.length) {
        updated.add(id);
        result.updated = updated.size;
      } else {
        result.deferred++;
      }
    } catch {
      result.failed++;
    }
  }

  async function saveJson(
    row: Row, field: 'snapshot' | 'body', clean: (value: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    let patch: Record<string, unknown>;
    try {
      const value = bodyObject(JSON.parse(String(row[field])));
      const before = JSON.stringify(value);
      const after = JSON.stringify(clean(value));
      patch = before === after ? {} : { [field]: after };
    } catch {
      result.needsReview++;
      return;
    }
    await save(row, patch);
  }

  let after: RecordId | undefined;
  for (;;) {
    const range = new RecordIdRange('product_feedback', after && new BoundExcluded(after.id), undefined);
    const [rows] = await db.query<[Row[]]>(
      'SELECT id, body, reason, requirement FROM $range WHERE project = $project ORDER BY id LIMIT $limit;',
      { range, project: TRIAL_PROJECT, limit: PAGE_SIZE },
    );
    for (const row of rows) {
      let body: unknown;
      try { body = JSON.parse(String(row.body)); } catch { continue; }
      if (!isTrialApplication(TRIAL_PROJECT, body)) continue;
      result.applications++;
      const fragments = fragmentsOf(body);
      const original = { identities: new Set(fragments.identities), scenes: new Set(fragments.scenes), generated: true };
      await save(row, textPatch(row, { reason: 1200 }, redactor(original)));
      const generated = `feedback-${String(row.id.id)}`;
      const linked = row.requirement instanceof RecordId && row.requirement.table.name === 'product_requirement'
        ? String(row.requirement.id) : row.requirement;
      const keys = new Set([generated]);
      if (typeof linked === 'string' && linked) keys.add(linked);
      for (const key of keys) {
        const originals = byRequirement.get(key) ?? { identities: new Set<string>(), scenes: new Set<string>(), generated: false };
        for (const fragment of original.identities) originals.identities.add(fragment);
        for (const scene of original.scenes) originals.scenes.add(scene);
        originals.generated ||= key === generated;
        byRequirement.set(key, originals);
      }
    }
    if (rows.length < PAGE_SIZE) break;
    after = rows.at(-1)?.id;
  }

  for (const [key, fragments] of byRequirement) {
    const [requirements] = await db.query<[Row[]]>('SELECT * FROM $id;', { id: new RecordId('product_requirement', key) });
    const requirement = requirements[0];
    if (requirement && requirement.project !== TRIAL_PROJECT) continue;
    const redact = redactor(fragments);
    if (requirement) await save(requirement, textPatch(requirement, REQUIREMENT_FIELDS, redact));
    const [approvals, plans, executions, planned] = await db.query<[Row[], Row[], Row[], Row[]]>(`
      SELECT id, snapshot FROM requirement_approval WHERE requirement = $key;
      SELECT id, body FROM requirement_plan WHERE requirement = $key;
      SELECT tasks FROM requirement_execution WHERE requirement = $key;
      SELECT id, body FROM planned_message WHERE requirement = $key;`, { key });
    for (const row of approvals) await saveJson(row, 'snapshot', value => {
      const content = bodyObject(value.content);
      return { ...value, content: { ...content, ...textPatch(content, REQUIREMENT_FIELDS, redact) } };
    });
    for (const row of plans) await saveJson(row, 'body', value => {
      if (!Array.isArray(value.steps)) throw new Error('无效的历史计划');
      const steps = value.steps.map(item => {
        const step = bodyObject(item);
        return { ...step, ...textPatch(step, PLAN_FIELDS, redact) };
      });
      return { ...value, steps };
    });
    for (const row of planned) await save(row, textPatch(row, ['body'], redact));

    const taskKeys = new Set([requirement?.root_task, ...executions.flatMap(run => Array.isArray(run.tasks) ? run.tasks : [])]);
    const taskIds = [...taskKeys].filter((id): id is string => typeof id === 'string').map(id => new RecordId('task', id));
    const [tasks] = await db.query<[Row[]]>(
      'SELECT * FROM task WHERE id IN $ids OR (project = $project AND tag = $tag);',
      { ids: taskIds, project: new RecordId('project', TRIAL_PROJECT), tag: `requirement:${key}` },
    );
    if (!tasks.length) continue;
    for (const row of tasks) await save(row, textPatch(row, TASK_FIELDS, redact));
    const [outbound, style, replays] = await db.query<[Row[], Row[], Row[]]>(`
      SELECT * FROM outbound_message WHERE task IN $ids;
      SELECT id, before_body, after_body FROM owner_style_memory WHERE task IN $ids;
      SELECT id, result FROM idempotency WHERE result.id IN $ids;`, { ids: tasks.map(row => row.id) });
    for (const row of outbound) await save(row, textPatch(row, MESSAGE_FIELDS, redact));
    for (const row of style) await save(row, textPatch(row, ['before_body', 'after_body'], redact));
    for (const row of replays) {
      const cached = bodyObject(row.result);
      const patch = textPatch(cached, TASK_FIELDS, redact);
      if (Object.keys(patch).length) await save(row, { result: { ...cached, ...patch } });
    }
  }
}

if (import.meta.main) {
  const result = totals();
  const db = new Surreal({ streaming: false });
  try {
    const { values } = parseArgs({
      options: { url: { type: 'string' }, namespace: { type: 'string' }, database: { type: 'string' },
        credentials: { type: 'string' }, apply: { type: 'boolean' } },
    });
    const { url, namespace, database, credentials } = values;
    if (!url || !namespace || !database || !credentials) throw new Error('需要显式指定目标和凭证文件');
    const endpoint = new URL(url);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || (endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && loopback))) {
      throw new Error('数据库地址无效');
    }
    const { username, password } = bodyObject(JSON.parse(readSecretFile(credentials)));
    if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) throw new Error('凭证格式无效');
    // 使用显式指定库的系统用户。应用 JWT 对确认快照和计划的不可变规则保持生效。
    await db.connect(endpoint.href, { reconnect: false, authentication: { namespace, database, username, password } });
    await db.use({ namespace, database });
    await redactDerivatives(db, values.apply === true, result);
  } catch {
    // 数据库错误可能包含原文及连接信息。输出固定结构的计数。
    result.failed++;
  } finally {
    await db.close().catch(() => undefined);
  }
  console.log(JSON.stringify(result));
  if (result.failed) process.exitCode = 1;
}
