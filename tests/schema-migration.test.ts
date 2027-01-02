import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { assertCertifiedCurrentPlan, verifyCurrentSchemaReadOnly, migrationStatements, runMigrationFile, runMigrationPlan } from '../src/schema-migration.ts';

import { buildCompanySchemaPlan } from '../src/database.ts';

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


test('同版只读：旧表可以存在，仅检查最终存活定义并返回，无历史 DDL/DML', async () => {
  const calls: string[] = [], lines: string[] = [];
  await verifyCurrentSchemaReadOnly([
    { file:'001-test.surql', sql:'UPDATE active SET n=1; DEFINE INDEX ix ON active FIELDS old; DEFINE INDEX historic ON goal FIELDS f;' },
    { file:'002-test.surql', sql:'REMOVE INDEX IF EXISTS ix ON active; REMOVE TABLE IF EXISTS goal;' },
    { file:'003-test.surql', sql:'DEFINE INDEX ix ON active FIELDS final;' },
  ], async s => {
    calls.push(s);
    if (s === 'RETURN object::keys((INFO FOR DB).tables);') return [['active','goal']];
    if (s === 'RETURN (INFO FOR TABLE active).indexes;') return [{ ix:'DEFINE INDEX ix ON active FIELDS final' }];
    throw new Error('unexpected call');
  }, ['active'], { log:l => lines.push(l) });
  expect(calls).toEqual(['RETURN object::keys((INFO FOR DB).tables);','RETURN (INFO FOR TABLE active).indexes;']);
  expect(lines.filter(s => s.includes('status=skip_match'))).toHaveLength(1);
  expect(lines.at(-1)).toContain('mutation_statements=0');
});

test('有旧表时不能掩盖存活索引缺失、漂移、发布所需表缺失或计划歧义', async () => {
  for (const state of ['absent', 'drift', 'table_reintroduced', 'required_table_absent']) {
    const steps = [
      { file:'001-one.surql', sql:'UPDATE task SET n=1; DEFINE TABLE alive SCHEMALESS; DEFINE INDEX ix ON alive FIELDS f;' },
      { file:'002-two.surql', sql:'REMOVE TABLE IF EXISTS goal;' },
      ...(state === 'table_reintroduced' ? [{ file:'003-back.surql', sql:'DEFINE TABLE goal SCHEMALESS; DEFINE INDEX ix ON goal FIELDS f;' }] : []),
    ];
    const calls: string[] = [];
    const run = verifyCurrentSchemaReadOnly(steps, async s => {
      calls.push(s);
      if (s === 'RETURN object::keys((INFO FOR DB).tables);') return [state === 'required_table_absent' ? ['goal'] : ['goal','alive']];
      return state === 'absent' ? [{}] : [{ ix:'DEFINE INDEX ix ON alive FIELDS wrong' }];
    }, ['alive']);
    await expect(run).rejects.toThrow({ absent:'historical_index_missing_manual_plan', drift:'index_drift',
      table_reintroduced:'historical_table_reintroduced_manual_plan', required_table_absent:'release_table_missing table=alive' }[state]);
    expect(calls.every(s => s.startsWith('RETURN '))).toBe(true);
  }
});

test('077/078 固定证书覆盖真实有序条目（含 0.13.195），不是动态自签；任何文件或 inline DML 更改须新裁决', () => {
  const configured = buildCompanySchemaPlan(false, {companyJwksUrl:'https://fixture.invalid/jwks', companyIssuer:'fixture-issuer', ownerSubjects:['fixture-owner']});
  const unconfigured = buildCompanySchemaPlan(false, {});
  expect(configured).toHaveLength(127);
  for (const plan of [configured, unconfigured]) {
    for (const release of ['0.13.104', '0.13.105', '0.13.106', '0.13.107', '0.13.108', '0.13.109', '0.13.110', '0.13.111', '0.13.112', '0.13.113', '0.13.114', '0.13.115', '0.13.116', '0.13.117', '0.13.118', '0.13.119', '0.13.120', '0.13.121', '0.13.122', '0.13.123', '0.13.124', '0.13.125', '0.13.126', '0.13.127', '0.13.128', '0.13.129', '0.13.130', '0.13.131', '0.13.132', '0.13.133', '0.13.134', '0.13.135', '0.13.136', '0.13.137', '0.13.138', '0.13.139', '0.13.140', '0.13.141', '0.13.142', '0.13.143', '0.13.144', '0.13.145', '0.13.146', '0.13.147', '0.13.148', '0.13.149', '0.13.150', '0.13.151', '0.13.152', '0.13.153', '0.13.154', '0.13.155', '0.13.156', '0.13.157', '0.13.158', '0.13.159', '0.13.160', '0.13.161', '0.13.162', '0.13.163', '0.13.164', '0.13.165', '0.13.166', '0.13.167', '0.13.168', '0.13.169', '0.13.170', '0.13.171', '0.13.172', '0.13.173', '0.13.174', '0.13.175', '0.13.176', '0.13.177', '0.13.178', '0.13.179', '0.13.180', '0.13.181', '0.13.182', '0.13.183', '0.13.184', '0.13.185', '0.13.186', '0.13.187', '0.13.188', '0.13.189', '0.13.190', '0.13.191', '0.13.192', '0.13.193', '0.13.194', '0.13.195']) {
      expect(() => assertCertifiedCurrentPlan(plan, release, 78, 78)).not.toThrow();
      expect(() => assertCertifiedCurrentPlan(plan.slice(0, -1), release, 78, 78)).toThrow('current_schema_plan_not_certified');
    }
    expect(() => assertCertifiedCurrentPlan(plan.slice(0, -1), '0.13.103', 77, 77)).not.toThrow();
  }
  // 0.13.103 安全裁决后：当前计划（收紧模板）只在新版本摘要下通过；旧发布摘要钉的是收紧前模板，
  // 与当前计划逐位不符、按设计拒绝——旧发布二进制用其内嵌的旧模板与旧摘要自证，与本仓新码无关。
  for (const release of ['0.13.97', '0.13.98', '0.13.99', '0.13.100', '0.13.101', '0.13.102']) {
    expect(() => assertCertifiedCurrentPlan(configured, release, 77, 77)).toThrow('current_schema_plan_not_certified');
  }
  expect(() => assertCertifiedCurrentPlan(configured, '0.14.0',77,77)).toThrow('current_schema_release_not_certified');
  const altered = (name: string) => configured.map(s => s.file === name ? {...s,sql:s.sql+'; UPDATE task SET n=0;'} : s);
  for (const modified of [altered('078-retire-score-fields.surql'), altered('066-agent-activity.surql'), altered('inline-1'), [...configured].reverse(),
    configured.filter(s => s.file!=='055-access.surql'), altered('055-access.surql'),
    configured.map(s => s.file==='055-access.surql' ? {...s, accessTemplate:'different trusted template'} : s)]) {
    expect(() => assertCertifiedCurrentPlan(modified, '0.13.104', 78,78)).toThrow('current_schema_plan_not_certified');
    expect(() => assertCertifiedCurrentPlan(modified, '0.13.103', 77,77)).toThrow('current_schema_plan_not_certified');
    expect(() => assertCertifiedCurrentPlan(modified, '0.13.102', 77, 77)).toThrow('current_schema_plan_not_certified');
  }
  // 未认证版本 / 错误 schema 组合：下一版在明确认证前仍须拒绝。
  for (const [version, installed, target] of [['0.13.96',76,76],['0.13.97',76,76],['0.13.97',76,77],['0.13.97',77,76],['0.13.136',77,78],['0.13.196',78,78],['toString',78,78],['0.14.0',77,77]] as const) {
    expect(() => assertCertifiedCurrentPlan(configured,version,installed,target)).toThrow('current_schema_release_not_certified');
  }
});

test('旧版升级：marker 已越过 DROP 时意外仍存的表必须人工处置，不能清理其数据', async () => {
  const calls: string[] = [];
  const plan = [{file:'051-test.surql', sql:'UPDATE task SET n=9;'}, {file:'052-test.surql',sql:'REMOVE TABLE IF EXISTS goal;'}];
  await expect(runMigrationPlan(plan, async s => { calls.push(s); return [['task','goal']]; }, {mode:'upgrade'} as never))
    .rejects.toThrow('bootstrap_requires_pristine_database');
  expect(calls).toEqual([]);
});
