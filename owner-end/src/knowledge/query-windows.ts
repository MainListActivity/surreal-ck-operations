// Only pass returned terms as bound data. Never log raw input or terms.
export function queryWindows(raw: string): string[] {
  if (typeof raw !== 'string' || raw.length > 256) throw new Error('invalid_query');
  const result = new Set<string>();
  for (const run of raw.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (/^[a-z0-9]+$/.test(run)) result.add(run);
    else {
      const points = [...run];
      for (let i=1; i<points.length; i++) result.add(points[i-1]+points[i]);
    }
  }
  if (!result.size || result.size > 64) throw new Error('invalid_query');
  return [...result];
}
