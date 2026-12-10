import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { migrationStatements, runMigrationFile, runMigrationPlan } from '../src/schema-migration.ts';

const file = '066-agent-activity.surql';
const wanted = 'DEFINE INDEX OVERWRITE runtime_execution_turn ON task FIELDS runtime_execution.agent, runtime_execution.turn;';
const info = 'RETURN (INFO FOR TABLE task).indexes;';
const canonical = 'DEFINE INDEX runtime_execution_turn ON task FIELDS runtime_execution.agent, runtime_execution.turn';
const row = (ddl: string) => [{ runtime_execution_turn: ddl }];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('现存匹配定义严格零 DDL；普通和 UNIQUE 两种、IF NOT EXISTS/OVERWRITE、保留字段顺序', async () => {
  for (const [input, stored] of [[wanted, canonical], [wanted.replace('OVERWRITE', 'IF NOT EXISTS').replace(';', ' UNIQUE;'), canonical + ' UNIQUE']]) {
    const sent: string[] = [], logs: string[] = [];
    await runMigrationFile(file, input, async s => { sent.push(s); return row(stored); }, { log: l => logs.push(l) });
    expect(sent).toEqual([info]);
    expect(logs).toContainEqual(expect.stringMatching(/statement=1 table=task index=runtime_execution_turn status=skip_match ms=\d+/));
    expect(logs.at(-1)).toMatch(/status=ok ms=\d+/);
  }
});

test('现存漂移拒绝，未知格式、字段次序、嵌套路径、大小写、唯一性有区别；不带出远端定义/凭证', async () => {
  for (const [actual, reason] of [
    [canonical.replace('agent, runtime_execution.turn', 'turn, runtime_execution.agent'), 'field_1:expected_runtime_execution.agent'],
    [canonical.replace('runtime_execution.agent', 'runtime_execution_agent'), 'field_1:expected_runtime_execution.agent'],
    [canonical.replace('runtime_execution.agent', 'Runtime_Execution.agent'), 'field_1:expected_runtime_execution.agent'],
    [canonical + ' UNIQUE', 'unique:0->1'],
    [canonical + " COMMENT 'FAKE_SECRET_NEVER_LOG_THIS'", 'unsupported_definition'],
    [canonical.replace('runtime_execution.agent, runtime_execution.turn', 'FAKE_SECRET_NEVER_LOG_THIS'), 'field_count:2->1'],
  ]) {
    const sent: string[] = [], logs: string[] = [];
    const run = runMigrationFile(file, wanted + ' UPDATE later SET n = 1;', async s => { sent.push(s); return row(actual); }, { log: l => logs.push(l) });
    await expect(run).rejects.toThrow(reason);
    expect(sent).toEqual([info]);
    expect(logs.join('\n')).not.toContain('FAKE_SECRET');
  }
});

test('缺索引只发送不覆盖的创建并回读；同时出现的错误定义/回读缺失阻断发布', async () => {
  for (const state of ['ok','race_drift','absent']) {
    const calls: string[] = []; let reads = 0;
    const run = runMigrationFile(file, wanted, async s => {
      calls.push(s);
      if (s !== info) return [null];
      return ++reads === 1 || state === 'absent' ? [{}] : row(state === 'ok' ? canonical : canonical + ' UNIQUE');
    });
    if (state === 'ok') await run;
    else await expect(run).rejects.toThrow(state === 'absent' ? 'index_create_unverified' : 'index_drift');
    expect(calls).toEqual([info, canonical.replace('DEFINE INDEX ', 'DEFINE INDEX IF NOT EXISTS ') + ';', info]);
  }
});

test('INFO 不明确、INFO 失败与驱动异常均不误判为索引缺失，不泄漏数据库错误', async () => {
  for (const invalid of [undefined, [], [null], [[]], ['invalid'], row('')]) {
    const sent: string[] = [];
    await expect(runMigrationFile(file, wanted, async s => { sent.push(s); return invalid; })).rejects.toThrow();
    expect(sent).toEqual([info]);
  }
  const logs: string[] = [];
  const op = runMigrationFile(file, wanted, async () => { throw new Error('secret://FAKE standalone token in driver output'); }, { log: l => logs.push(l) });
  await expect(op).rejects.toThrow('query_failed');
  expect(logs.join('\n')).not.toMatch(/secret:|FAKE|standalone token/);
});

test('超时终止；迟到的只读结果不触发 CREATE；迟到的写确认不重试、不进后继语句', async () => {
  for (const sql of [wanted, 'UPDATE task SET n = 1; UPDATE later SET n = 2;']) {
    const calls: string[] = [];
    let observedAbort = false;
    const run = runMigrationFile(file, sql, async (s, _v, signal) => {
      calls.push(s); signal?.addEventListener('abort', () => { observedAbort = true; });
      await pause(55); return [{}];
    }, { timeoutMs: 12 });
    await expect(run).rejects.toThrow('timeout_outcome_unknown');
    await pause(70);
    expect(calls).toHaveLength(1);
    expect(observedAbort).toBe(true);
  }
});

test('中途断线（包括会话切换）不重发 DDL、不推进 schema version、日志只给安全类别', async () => {
  const sent: string[] = [], logs: string[] = [];
  await expect(runMigrationFile(file, 'DEFINE TABLE example SCHEMALESS; UPDATE company_meta:installation SET schema_version = 99;',
    async sql => { sent.push(sql); throw new Error('The call has been terminated because the connection was closed private-message'); },
    { log: l => logs.push(l) })).rejects.toThrow('connection_lost_outcome_unknown');
  expect(sent).toHaveLength(1);
  expect(logs.join('\n')).not.toContain('private-message');
});

test('嵌套字面量、注释、函数、正则、花括号不会拆散；不能拆分的主体/事务作用域拒绝', () => {
  const parts = migrationStatements(`/* ; */ DEFINE FUNCTION fn::gate() { LET $x = "a;b"; RETURN { x: $x }; }; -- ;\nDEFINE FIELD v ON t ASSERT $value = /[};]/; RETURN 'x;';`);
  expect(parts).toHaveLength(3);
  expect(parts[0]).toContain('RETURN { x: $x };');
  expect(parts[1]).toContain('/[};]/');
  for (const s of ['LET $x=1; RETURN $x;', 'BEGIN; RETURN 1; COMMIT;', 'RETURN (1;', 'RETURN "unclosed']) {
    expect(() => migrationStatements(s)).toThrow();
  }
});

test('扫描所有当前 schema，全部索引均经匹配路径，保守拒绝任何不理解的新索引语义', async () => {
  const dir = join(import.meta.dir, '../schema');
  let count = 0;
  for (const f of readdirSync(dir).filter(x => x.endsWith('.surql'))) {
    const statements = migrationStatements(readFileSync(join(dir, f), 'utf8'));
    for (const stmt of statements.filter(s => /^DEFINE\s+INDEX\b/i.test(s))) {
      const normalized = stmt.replace(/\s+/g, ' ').replace(/\b(IF NOT EXISTS|OVERWRITE) /, '');
      const name = normalized.split(' ')[2];
      let probes = 0;
      await runMigrationFile(f, stmt, async sql => {
        expect(sql).toMatch(/^RETURN \(INFO FOR TABLE/); probes++;
        return [{ [name]: normalized }];
      });
      expect(probes).toBe(1); count++;
    }
  }
  expect(count).toBeGreaterThanOrEqual(101);
  const sent: string[] = [];
  await expect(runMigrationFile(file, 'DEFINE INDEX special ON test FIELDS v HNSW DIMENSION 3;', async s => { sent.push(s); })).rejects.toThrow('unsupported_expected_index');
  expect(sent).toBeEmpty();
});


test('当前库：删除后同名索引按最后定义验证，绝不先 REMOVE/重建；落在退休表的旧索引不创建', async () => {
  const calls: string[] = [], lines: string[] = [];
  await runMigrationPlan([
    { file:'001-test.surql', sql:'DEFINE INDEX ix ON active FIELDS old; DEFINE INDEX historic ON gone FIELDS f;' },
    { file:'002-test.surql', sql:'REMOVE INDEX IF EXISTS ix ON active; REMOVE TABLE IF EXISTS gone;' },
    { file:'003-test.surql', sql:'DEFINE INDEX ix ON active FIELDS final;' },
  ], async s => {
    calls.push(s);
    if (s === 'RETURN object::keys((INFO FOR DB).tables);') return [['active']];
    if (s === 'RETURN (INFO FOR TABLE active).indexes;') return [{ ix:'DEFINE INDEX ix ON active FIELDS final' }];
    if (s === 'REMOVE TABLE IF EXISTS gone;') return [null];
    throw new Error('unexpected call');
  }, { currentSchema:true, log:l => lines.push(l) });
  expect(calls.some(s => /^(?:DEFINE|REMOVE) INDEX/.test(s))).toBe(false);
  expect(lines.filter(s => s.includes('status=skip_retired'))).toHaveLength(2);
  expect(lines.filter(s => s.includes('status=skip_removal'))).toHaveLength(1);
  expect(lines.filter(s => s.includes('status=skip_match'))).toHaveLength(2);
});

test('当前库任一存活索引缺失、漂移、或历史删表后来重新引入：不发任何修改，需人工方案', async () => {
  for (const state of ['absent', 'drift', 'table_reintroduced', 'retired_table_present']) {
    const steps = [
      { file:'001-one.surql', sql:'UPDATE task SET n=1; DEFINE TABLE alive SCHEMALESS; DEFINE INDEX ix ON alive FIELDS f;' },
      { file:'002-two.surql', sql:'REMOVE TABLE IF EXISTS gone;' },
      ...(state === 'table_reintroduced' ? [{ file:'003-back.surql', sql:'DEFINE TABLE gone SCHEMALESS; DEFINE INDEX ix ON gone FIELDS f;' }] : []),
    ];
    const calls: string[] = [];
    const run = runMigrationPlan(steps, async s => {
      calls.push(s);
      if (s === 'RETURN object::keys((INFO FOR DB).tables);') return [state === 'retired_table_present' ? ['alive','gone'] : ['alive']];
      return state === 'absent' ? [{}] : [{ ix:'DEFINE INDEX ix ON alive FIELDS wrong' }];
    }, { currentSchema:true });
    await expect(run).rejects.toThrow({ absent:'historical_index_missing_manual_plan', drift:'index_drift',
      table_reintroduced:'historical_table_reintroduced_manual_plan', retired_table_present:'retired_table_present_manual_plan' }[state]);
    expect(calls.every(s => s.startsWith('RETURN '))).toBe(true);
  }
});
