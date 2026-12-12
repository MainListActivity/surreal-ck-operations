// One explicitly invoked, fixed-signature operator smoke. No servers, listeners,
// workers, node update or fake dispatch failures are started by this entry point.
import { RecordId, type Surreal } from 'surrealdb';
import { loadDatabaseConfig } from '../config.ts';
import { CompanyDatabase } from '../database.ts';
import { publishRunnerAlert, runnerAlertKey } from './health-alert.ts';

const probe = { nodeId: 'fixture:runner-alert-0.13.105', phase: 'tick', category: 'synthetic' } as const;
const source = 'surreal-ck-host';

export function parseRunnerAlertSmoke(args: string[], now: number) {
  const [action, stamp, confirmation] = args;
  if (args.length !== 3 || (action !== 'open' && action !== 'recover' && action !== 'status') ||
    confirmation !== 'company-incident-smoke' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(stamp ?? '')) return;
  const openedAt = Date.parse(stamp!);
  if (!Number.isFinite(openedAt) || new Date(openedAt).toISOString().replace('.000Z', 'Z') !== stamp
    || openedAt > now || now - openedAt >= 86_400_000) return;
  return { action, openedAt };
}

export async function runnerAlertSmokeReceipt(db: Surreal, key: string, openedAt: number) {
  const aggregate = new RecordId('ops_alert', [source, key]);
  const marker = new RecordId('company_meta', ['runner-alert', key]);
  const [route, cursor, alert, recoveryCount] = await db.query<[boolean, {opened_ms?: number; recovered?: boolean}|undefined,
    { severity?: string; incidentType?: string; recovered?: boolean }|undefined, number]>(`
    RETURN array::len((SELECT VALUE id FROM route:incident WHERE enabled = true
      AND executor_role != NONE AND executor_role != 'owner' AND reviewer_role != NONE AND reviewer_role != 'owner')) = 1;
    SELECT opened_ms,recovered FROM ONLY $marker;
    SELECT severity,task.type AS incidentType,detail.status AS recovered FROM ONLY $aggregate;
    RETURN array::len((SELECT VALUE id FROM audit WHERE action='incident_recovered' AND alert_key=$key AND at>=<datetime>$stamp));
  `, { aggregate, key, marker, stamp: new Date(openedAt).toISOString() });
  return { routeEnabled: route === true, exerciseStarted: Number.isSafeInteger(cursor?.opened_ms), emitted: cursor?.opened_ms === openedAt,
    recovered: cursor?.opened_ms === openedAt && cursor?.recovered === true, incident: alert?.incidentType === 'incident',
    severity: alert?.severity === 'warning' || alert?.severity === 'info' ? alert.severity : null,
    recoveryRecords: Number.isSafeInteger(recoveryCount) ? recoveryCount : null };
}

if (import.meta.main) {
  const now = Date.now();
  const input = parseRunnerAlertSmoke(process.argv.slice(2), now);
  if (!input) {
    console.error('usage: alert-smoke.ts <open|status|recover> <one immutable UTC timestamp> company-incident-smoke');
    process.exitCode = 2;
  } else {
    let db: CompanyDatabase | undefined;
    try {
      const config = loadDatabaseConfig();
      if (!config.cloud || config.namespace !== 'company' || config.database !== 'main') throw new Error('scope');
      db = new CompanyDatabase(config, { role: 'runner' });
      await db.connect();
      await db.useDatabase();
      const event = { ...probe, openedAt: input.openedAt };
      const key = runnerAlertKey(event);
      const before = await runnerAlertSmokeReceipt(db.db, key, input.openedAt);
      if (input.action === 'open') {
        // Once per release signature. A status retry cannot create a second exercise.
        if (!before.routeEnabled || ((before.incident || before.exerciseStarted) && !before.emitted)) throw new Error('route_or_exercise_exists');
        await publishRunnerAlert(db.db, event);
      } else if (input.action === 'recover') {
        // Verify the existing incident path before generating its recovery.
        if (!before.routeEnabled || !before.emitted || !before.incident) throw new Error('no_routed_exercise');
        await publishRunnerAlert(db.db, { ...event, recoveredAt: now });
      }
      console.log(JSON.stringify({ exercise: 'runner_alert_channel', key, ...await runnerAlertSmokeReceipt(db.db, key, input.openedAt) }));
    } catch {
      console.error('runner_alert_smoke_failed');
      process.exitCode = 1;
    } finally {
      await db?.close().catch(() => undefined);
    }
  }
}
