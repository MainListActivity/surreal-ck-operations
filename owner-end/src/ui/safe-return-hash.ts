/** Round-trip only application route IDs and the filters our own hrefOf() produces.
 * Never decode a path, construct an absolute URL, or accept an arbitrary query. */
const ID = /^[A-Za-z0-9_-]+$/;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const WORDS = /^[\p{L}\p{N} _-]{1,100}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FILTERS: Record<string, Record<string, RegExp>> = {
  'daily-reports': { dateFrom: DATE, dateTo: DATE, coordinatorSub: ID, project: ID, keyword: WORDS, version: /^[1-9]\d{0,8}$/ },
  'coordination-tasks': { coordinatorId: SEAT, view: /^(?:playbook|session-history)$/, sessionId: /^(?:cloud:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}|paseo:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/, layer: /^(scene|project)$/, scope: /^(company\.self_upgrade|product\.iterate|product\.ops)$/, projectKey: ID, project: ID, coordinatorSub: ID, executorSub: ID, keyword: WORDS, state: /^(all|open|queued|claimed|blocked|awaiting_reply|done)$/ },
  overview: { project: ID },
  requirements: { p: ID, s: /^(all|confirm|active|release|released|paused|closed)$/, settings: /^1$/, view: /^feedback$/ },
  tasks: { s: /^(all|active|waiting|blocked|done|void)$/ },
};

export function safeReturnHash(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 256 || /[^#A-Za-z0-9/._?&=%+-]/.test(raw)) return undefined;
  const [path, query, extra] = raw.split('?');
  if (!path || extra !== undefined || !/^#(?:(?:today|overview|coordination|messages|notes|staff|ops)|(?:projects|coordination-tasks|coord-tasks|daily-reports|requirements|tasks)(?:\/[A-Za-z0-9_-]+)?)$/.test(path)) return undefined;
  if (query === undefined) return raw;
  const route = path.slice(1).split('/')[0]!;
  const keys = FILTERS[route==='coord-tasks'?'coordination-tasks':route];
  if (!keys || !query) return undefined;
  const params = new URLSearchParams(query), seen = new Set<string>();
  if (params.toString() !== query) return undefined;
  for (const [key, value] of params) {
    if (!Object.hasOwn(keys, key) || seen.has(key) || !keys[key]!.test(value)
        || /[\r\n\u2028\u2029]/u.test(value) || (key === 'version' && !path.includes('/'))) return undefined;
    seen.add(key);
  }
  return raw;
}
