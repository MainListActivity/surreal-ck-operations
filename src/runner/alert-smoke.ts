// One explicitly invoked, fixed-signature operator smoke. No servers, listeners,
// workers, node update or fake dispatch failures are started by this entry point.
import { RecordId, type Surreal } from 'surrealdb';
import { loadDatabaseConfig } from '../config.ts';
import { CompanyDatabase } from '../database.ts';
import { dispatchCategory, publishRunnerAlert, runnerAlertKey } from './health-alert.ts';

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
  `, { aggregate, key, marker, stamp: new Date(openedAt).toISOString() }).retry(false).signal(AbortSignal.timeout(15_000));
  return { routeEnabled: route === true, exerciseStarted: Number.isSafeInteger(cursor?.opened_ms), emitted: cursor?.opened_ms === openedAt,
    recovered: cursor?.opened_ms === openedAt && cursor?.recovered === true, incident: alert?.incidentType === 'incident',
    severity: alert?.severity === 'warning' || alert?.severity === 'info' ? alert.severity : null,
    recoveryRecords: Number.isSafeInteger(recoveryCount) ? recoveryCount : null };
}

type SmokeFailure = 'connect_timeout' | 'route_or_exercise_exists' | 'no_routed_exercise' | 'query';
type SmokeConnection = Pick<CompanyDatabase, 'connect' | 'db' | 'close'>;

function createSmokeConnection() {
  const config = loadDatabaseConfig();
  if (!config.cloud || config.namespace !== 'company' || config.database !== 'main') throw new Error('scope');
  return new CompanyDatabase(config, { role: 'runner' });
}

export async function runRunnerAlertSmoke(
  input: NonNullable<ReturnType<typeof parseRunnerAlertSmoke>>,
  now: number,
  create: () => SmokeConnection = createSmokeConnection,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<{ reason: SmokeFailure } | { exercise: string; key: string } & Awaited<ReturnType<typeof runnerAlertSmokeReceipt>>> {
  const event = { ...probe, openedAt: input.openedAt };
  const key = runnerAlertKey(event);
  let connection: SmokeConnection | undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      connection = create();
      try {
        // Cloud connect already authenticates and selects the database within 15 s.
        await connection.connect();
        break;
      } catch (error) {
        const category = dispatchCategory(error);
        if (attempt >= 2 || (category !== 'timeout' && category !== 'transport')) {
          return { reason: category === 'timeout' ? 'connect_timeout' : 'query' };
        }
        await connection.close().catch(() => undefined);
        connection = undefined;
        await sleep(500 * 2 ** attempt);
      }
    }
    // No automatic retries past connection setup: a lost publish ACK is ambiguous.
    const db = connection.db;
    const before = await runnerAlertSmokeReceipt(db, key, input.openedAt);
    if (input.action === 'status') return { exercise: 'runner_alert_channel', key, ...before };
    if (input.action === 'open') {
      if (!before.routeEnabled || ((before.incident || before.exerciseStarted) && !before.emitted)) {
        return { reason: 'route_or_exercise_exists' };
      }
      await publishRunnerAlert(db, event);
    } else {
      if (!before.routeEnabled || !before.emitted || !before.incident) return { reason: 'no_routed_exercise' };
      await publishRunnerAlert(db, { ...event, recoveredAt: now });
    }
    return { exercise: 'runner_alert_channel', key, ...await runnerAlertSmokeReceipt(db, key, input.openedAt) };
  } catch {
    return { reason: 'query' };
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

if (import.meta.main) {
  const now = Date.now();
  const input = parseRunnerAlertSmoke(process.argv.slice(2), now);
  if (!input) {
    console.error('usage: alert-smoke.ts <open|status|recover> <one immutable UTC timestamp> company-incident-smoke');
    process.exitCode = 2;
  } else {
    const result = await runRunnerAlertSmoke(input, now);
    if ('reason' in result) {
      console.error(`runner_alert_smoke_failed reason=${result.reason}`);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(result));
    }
  }
}
