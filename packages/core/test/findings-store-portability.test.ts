/*
 * Modified for the Wanxiang AdPort fork on 2026-08-30:
 * adds cross-platform persistence coverage for filesystem-reserved finding ids.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FindingsStore } from '../src/audit/store.js';
import type { AuditFinding } from '../src/audit/types.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'adport-findings-portability-test-'));
  process.env.ADPORT_HOME = home;
});

afterEach(() => {
  delete process.env.ADPORT_HOME;
  rmSync(home, { recursive: true, force: true });
});

function finding(id: string, title: string): AuditFinding {
  const now = '2026-08-30T00:00:00.000Z';
  return {
    id,
    ruleId: 'portable-filename',
    severity: 'warn',
    provider: 'mock',
    accountId: 'mock-1',
    entity: { level: 'campaign', id, name: title },
    title,
    detail: 'd',
    recommendation: 'r',
    metrics: {},
    dateRange: { start: '2026-08-01', end: '2026-08-30' },
    status: 'open',
    createdAt: now,
    updatedAt: now,
  };
}

describe('FindingsStore filesystem identity', () => {
  it('keeps distinct findings when reserved characters would sanitize to the same filename', async () => {
    const store = new FindingsStore();
    await store.save(finding('rule/a', 'slash'));
    await store.save(finding('rule?a', 'question'));

    expect((await store.get('rule/a'))?.title).toBe('slash');
    expect((await store.get('rule?a'))?.title).toBe('question');
  });
});
