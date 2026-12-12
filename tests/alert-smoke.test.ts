import { expect, test } from 'bun:test';
import { parseRunnerAlertSmoke } from '../src/runner/alert-smoke.ts';

test('runner alert smoke requires one exact action, immutable UTC time and explicit confirmation', () => {
  const stamp = '2026-02-25T04:00:00Z';
  const time = Date.parse(stamp);
  const confirmation = 'company-incident-smoke';
  for (const action of ['open','status','recover']) {
    expect(parseRunnerAlertSmoke([action, stamp, confirmation], time)).toEqual({ action, openedAt: time });
  }
  expect(parseRunnerAlertSmoke(['open', stamp], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation, 'other'], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['alertAll', stamp, confirmation], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', '2026-02-30T04:00:00Z', confirmation], time)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation], time - 1)).toBeUndefined();
  expect(parseRunnerAlertSmoke(['open', stamp, confirmation], time + 86_400_000)).toBeUndefined();
});
