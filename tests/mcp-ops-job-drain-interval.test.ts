import { expect, test } from 'bun:test';
import { JOB_WAIT_MS } from '../owner-end/src/jobs.ts';
import { OPS_JOB_DRAIN_MS } from '../src/runner/dispatch.ts';

test('运维作业独立排空周期必须远小于 VPS 等待窗', () => {
  expect(OPS_JOB_DRAIN_MS).toBe(1_000);
  expect(JOB_WAIT_MS).toBe(25_000);
  expect(OPS_JOB_DRAIN_MS * 5).toBeLessThan(JOB_WAIT_MS);
});
