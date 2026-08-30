import { createHash } from 'node:crypto';
import { promises as fsPromises, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditRunner } from '../src/audit/runner.js';
import { FindingsStore, type FindingsRepository } from '../src/audit/store.js';
import type { RulePack } from '../src/audit/types.js';
import { createContext } from '../src/context.js';
import { AuditLog } from '../src/policy/audit.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { SqliteOperationLedger } from '../src/policy/ledger.js';
import { PendingStore } from '../src/policy/pending.js';
import { policySchema } from '../src/policy/policy.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(process.cwd(), '.adport-audit-test-'));
  process.env.ADPORT_HOME = home;
});

afterEach(() => {
  delete process.env.ADPORT_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('AuditRunner + core-performance pack', () => {
  it('uses each rule pack declared entity level and metrics instead of a campaign query', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const provider = ctx.providers.get('mock');
    const report = vi.fn(async () => ({
      rows: [{
        provider: 'mock',
        accountId: 'mock-1',
        entity: { level: 'keyword' as const, id: 'kw-1', name: '连衣裙', status: 'ENABLED' },
        metrics: { spend: 12, clicks: 4 },
      }],
    }));
    provider.capabilities = () => ({ serverDryRun: false, reportLevels: ['campaign', 'keyword'] });
    provider.report = report;
    const keywordPack: RulePack = {
      name: 'keyword-test',
      version: '1.0.0',
      requirements: { level: 'keyword', metrics: ['spend', 'clicks'] },
      defaults: {},
      rules: [{
        id: 'keyword-spend',
        title: 'keyword spend',
        description: 'test',
        evaluate(context) {
          expect(context.level).toBe('keyword');
          return context.rows.map((row) => ({
            entity: row.entity,
            severity: 'info' as const,
            title: row.entity.name,
            detail: 'test',
            recommendation: 'review',
            metrics: row.metrics,
          }));
        },
      }],
    };

    const result = await new AuditRunner(ctx.providers).run({ packs: [keywordPack], persist: false });

    expect(report).toHaveBeenCalledWith(expect.objectContaining({
      level: 'keyword',
      metrics: ['spend', 'clicks'],
    }));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.entity.level).toBe('keyword');
  });

  it('fails explicitly when a provider cannot produce the rule pack report level', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const provider = ctx.providers.get('mock');
    const report = vi.spyOn(provider, 'report');
    provider.capabilities = () => ({ serverDryRun: false, reportLevels: ['campaign'] });
    const keywordPack: RulePack = {
      name: 'keyword-test',
      version: '1.0.0',
      requirements: { level: 'keyword', metrics: ['spend'] },
      defaults: {},
      rules: [],
    };

    await expect(new AuditRunner(ctx.providers).run({ packs: [keywordPack], persist: false })).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(report).not.toHaveBeenCalled();
  });

  it('rejects provider rows whose entity level violates the rule pack contract', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const provider = ctx.providers.get('mock');
    provider.capabilities = () => ({ serverDryRun: false, reportLevels: ['keyword'] });
    provider.report = async () => ({
      rows: [{
        provider: 'mock',
        accountId: 'mock-1',
        entity: { level: 'campaign', id: 'c1', name: '错误层级' },
        metrics: { spend: 1 },
      }],
    });
    const keywordPack: RulePack = {
      name: 'keyword-test',
      version: '1.0.0',
      requirements: { level: 'keyword', metrics: ['spend'] },
      defaults: {},
      rules: [],
    };

    await expect(new AuditRunner(ctx.providers).run({ packs: [keywordPack], persist: false })).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });

  it('finds the zero-conversion campaign and proposes a pause action', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const runner = new AuditRunner(ctx.providers);
    const result = await runner.run({ dateRange: 'last_30_days' });

    const zombie = result.findings.find((f) => f.ruleId === 'zero-conversion-spend');
    expect(zombie).toBeDefined();
    expect(zombie!.entity.name).toBe('Legacy Retargeting');
    expect(zombie!.severity).toBe('critical'); // ~8.64/day * 30 days >> 3x threshold
    expect(zombie!.proposedAction).toEqual({
      tool: 'mock_set_campaign_status',
      input: { account_id: 'mock-1', campaign_id: 'c4', status: 'PAUSED' },
    });
    // Findings persist to disk (durable across restarts).
    const stored = await new FindingsStore().get(zombie!.id);
    expect(stored?.status).toBe('open');
    expect(result.counts.critical).toBeGreaterThanOrEqual(1);
  });

  it('does not reopen dismissed findings on later runs', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    const first = await new AuditRunner(ctx.providers).run({});
    const finding = first.findings.find((f) => f.ruleId === 'zero-conversion-spend')!;

    await registry.call('recommendation_dismiss', { finding_id: finding.id }, ctx);
    const second = await new AuditRunner(ctx.providers).run({});
    expect(second.findings.find((f) => f.id === finding.id)).toBeUndefined();
    expect((await new FindingsStore().get(finding.id))!.status).toBe('dismissed');
  });

  it('并发执行结果投影后，审计刷新不能用旧 open 快照重开建议', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const baseline = await new AuditRunner(ctx.providers).run({ persist: false });
    const target = baseline.findings.find((finding) => finding.ruleId === 'zero-conversion-spend')!;
    let current = target;
    let injectedRace = false;
    const store: FindingsRepository & {
      saveIfStatus(finding: typeof target, expected: readonly string[], expectedRevision: number | null): Promise<boolean>;
      mergeExecution(finding: typeof target, expected: readonly string[]): Promise<boolean>;
    } = {
      async list() { return [current]; },
      async get(id) {
        if (id !== target.id) return undefined;
        const staleOpen = current;
        if (!injectedRace) {
          injectedRace = true;
          current = {
            ...current,
            status: 'manual_review',
            updatedAt: new Date().toISOString(),
            revision: (current.revision ?? 0) + 1,
          };
        }
        return staleOpen;
      },
      async save(finding) {
        if (finding.id === target.id) current = finding;
      },
      async saveIfStatus(finding, expected, expectedRevision) {
        if (expectedRevision !== (current.revision ?? 0)) return false;
        if (!expected.includes(current.status)) return false;
        current = { ...finding, revision: (current.revision ?? 0) + 1 };
        return true;
      },
      async mergeExecution(finding, expected) {
        if (!expected.includes(current.status) || !finding.execution) return false;
        current = {
          ...current,
          status: finding.status,
          execution: finding.execution,
          updatedAt: finding.updatedAt,
          revision: (current.revision ?? 0) + 1,
        };
        return true;
      },
      async setStatus(_id, status) {
        current = { ...current, status, updatedAt: new Date().toISOString() };
        return current;
      },
    };

    const refreshed = await new AuditRunner(ctx.providers, store).run({});

    expect(current.status).toBe('manual_review');
    expect(refreshed.findings.some((finding) => finding.id === target.id)).toBe(false);
  });

  it('旧 audit refresh 先赢得 CAS 后，执行结果仍原子合并为终态', async () => {
    const { ctx } = await createContext({ includeMock: true });
    const run = await new AuditRunner(ctx.providers).run({});
    const target = run.findings.find((finding) => finding.ruleId === 'zero-conversion-spend')!;
    const store = new FindingsStore();
    const staleOpen = (await store.get(target.id))!;
    const terminal = {
      ...staleOpen,
      status: 'manual_review' as const,
      updatedAt: new Date().toISOString(),
    };

    expect(await store.saveIfStatus(
      { ...staleOpen, updatedAt: '2026-08-30T00:00:03.000Z' },
      ['open'],
      staleOpen.revision ?? 0,
    )).toBe(true);
    expect(await store.mergeExecution({
      ...terminal,
      execution: { pendingOperationId: 'pending-terminal', operationId: 'operation-terminal' },
    }, ['open', 'manual_review'])).toBe(true);

    expect((await store.get(target.id))?.status).toBe('manual_review');
  });

  it('状态仍为 open 时，旧 revision 也不能清除新的 operation 绑定', async () => {
    const store = new FindingsStore();
    const createdAt = '2026-08-30T00:00:00.000Z';
    const initial = {
      id: 'revision-race:mock:a1:c1',
      ruleId: 'revision-race',
      severity: 'warn' as const,
      provider: 'mock',
      accountId: 'a1',
      entity: { level: 'campaign' as const, id: 'c1', name: 'Campaign' },
      title: 'revision',
      detail: 'revision',
      recommendation: 'review',
      metrics: {},
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
      status: 'open' as const,
      createdAt,
      updatedAt: createdAt,
    };
    await store.save(initial);
    const storedInitial = (await store.get(initial.id))!;
    const bound = {
      ...initial,
      execution: {
        pendingOperationId: 'pending-1',
        operationId: 'operation-1',
      },
      updatedAt: createdAt,
    };
    expect(await store.saveIfStatus(bound, ['open'], storedInitial.revision ?? 0)).toBe(true);

    const staleSaved = await store.saveIfStatus(
      { ...initial, detail: 'stale audit refresh', updatedAt: createdAt },
      ['open'],
      storedInitial.revision ?? 0,
    );

    expect(staleSaved).toBe(false);
    expect((await store.get(initial.id))?.execution?.operationId).toBe('operation-1');
  });

  it('大对象原子替换期间，无锁读取只能看到完整旧版本或完整新版本', async () => {
    const dir = path.join(home, 'atomic-findings');
    const store = new FindingsStore(dir);
    const id = 'atomic-read-write';
    const createdAt = '2026-08-30T00:00:00.000Z';
    const base = {
      id,
      ruleId: 'atomic',
      severity: 'warn' as const,
      provider: 'mock',
      accountId: 'a1',
      entity: { level: 'campaign' as const, id: 'c1', name: 'Campaign' },
      title: 'atomic',
      detail: 'A'.repeat(8 * 1024 * 1024),
      recommendation: 'review',
      metrics: {},
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
      status: 'open' as const,
      createdAt,
      updatedAt: createdAt,
    };
    await store.save(base);

    const writer = (async () => {
      for (let revision = 1; revision <= 8; revision += 1) {
        await store.save({
          ...base,
          title: `atomic-${revision}`,
          detail: String(revision).repeat(8 * 1024 * 1024),
        });
      }
    })();
    const readers = Array.from({ length: 6 }, async () => {
      for (let read = 0; read < 30; read += 1) {
        const finding = await store.get(id);
        expect(finding?.id).toBe(id);
        expect(finding?.detail.length).toBe(8 * 1024 * 1024);
      }
    });

    await Promise.all([writer, ...readers]);
  }, 20_000);

  it('临时文件落盘后替换失败时保留原 finding，并清理临时文件', async () => {
    const dir = path.join(home, 'atomic-failure');
    const store = new FindingsStore(dir);
    const id = 'atomic-failure';
    const createdAt = '2026-08-30T00:00:00.000Z';
    const base = {
      id,
      ruleId: 'atomic',
      severity: 'warn' as const,
      provider: 'mock',
      accountId: 'a1',
      entity: { level: 'campaign' as const, id: 'c1', name: 'Campaign' },
      title: 'before',
      detail: 'before',
      recommendation: 'review',
      metrics: {},
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
      status: 'open' as const,
      createdAt,
      updatedAt: createdAt,
    };
    await store.save(base);
    const rename = vi.spyOn(fsPromises, 'rename').mockRejectedValueOnce(new Error('injected rename failure'));

    try {
      await expect(store.save({ ...base, title: 'after' })).rejects.toThrow(/injected rename failure/);
    } finally {
      rename.mockRestore();
    }

    expect(await store.get(id)).toMatchObject({ title: 'before', revision: 1 });
    expect((await fsPromises.readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('超过 stale 阈值但持有进程仍存活时不能窃取文件锁', async () => {
    const dir = path.join(home, 'owned-findings');
    const id = 'live-owner-lock';
    mkdirSync(dir, { recursive: true });
    const digest = createHash('sha256').update(id).digest('hex');
    const lockFile = path.join(dir, `${digest}.json.lock`);
    writeFileSync(lockFile, JSON.stringify({ token: 'live-owner', pid: process.pid }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockFile, old, old);
    const store = new FindingsStore(dir, 1, 30);

    await expect(store.save({
      id,
      ruleId: 'lock',
      severity: 'info',
      provider: 'mock',
      accountId: 'a1',
      entity: { level: 'campaign', id: 'c1', name: 'Campaign' },
      title: 'lock',
      detail: 'lock',
      recommendation: 'lock',
      metrics: {},
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
      status: 'open',
      createdAt: old.toISOString(),
      updatedAt: old.toISOString(),
    })).rejects.toThrow(/Timed out acquiring finding lock/);
  });
});

describe('recommendation tools', () => {
  it('previews audit findings without persisting them', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    const result = (await registry.call('audit_preview', {}, ctx)) as { findings: Array<{ id: string }> };
    expect(result.findings.length).toBeGreaterThan(0);
    expect(await new FindingsStore().get(result.findings[0]!.id)).toBeUndefined();
  });

  it('applies a proposed action through the two-step policy gate and marks the finding applied', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    await registry.call('audit_run', {}, ctx);

    const listed = (await registry.call('recommendations_list', {}, ctx)) as {
      findings: Array<{ id: string; ruleId: string }>;
    };
    const finding = listed.findings.find((f) => f.ruleId === 'zero-conversion-spend')!;

    // Step 1: validate — returns the dry-run preview + pending token.
    const first = (await registry.call('recommendation_apply', { finding_id: finding.id }, ctx)) as {
      result: { status: string; pending_operation_id: string };
    };
    expect(first.result.status).toBe('pending_validation');

    // Step 2: apply with the token — campaign pauses, finding flips to applied.
    const second = (await registry.call(
      'recommendation_apply',
      {
        finding_id: finding.id,
        pending_operation_id: first.result.pending_operation_id,
        apply_request_id: 'finding-success-request',
      },
      ctx,
    )) as { result: { status: string } };
    expect(second.result.status).toBe('succeeded');
    expect((await new FindingsStore().get(finding.id))!.status).toBe('applied');
    const replay = (await registry.call(
      'recommendation_apply',
      {
        finding_id: finding.id,
        pending_operation_id: first.result.pending_operation_id,
        apply_request_id: 'finding-success-request',
      },
      ctx,
    )) as { result: { status: string } };
    expect(replay.result.status).toBe('succeeded');

    const campaigns = (await registry.call('mock_list_campaigns', { account_id: 'mock-1' }, ctx)) as {
      campaigns: Array<{ id: string; status: string }>;
    };
    expect(campaigns.campaigns.find((c) => c.id === 'c4')!.status).toBe('PAUSED');
  });

  it('refuses to apply findings without a proposed action', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    const store = new FindingsStore();
    await store.save({
      id: 'manual:mock:mock-1:c1',
      ruleId: 'low-ctr',
      severity: 'warn',
      provider: 'mock',
      accountId: 'mock-1',
      entity: { level: 'campaign', id: 'c1', name: 'Brand Search' },
      title: 't',
      detail: 'd',
      recommendation: 'Review creative',
      metrics: {},
      dateRange: { start: '2026-07-01', end: '2026-07-31' },
      status: 'open',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await expect(registry.call('recommendation_apply', { finding_id: 'manual:mock:mock-1:c1' }, ctx)).rejects.toThrow(
      /human judgment/,
    );
  });

  it('UNKNOWN 将建议标记为待核对而不是已执行', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    await registry.call('audit_run', {}, ctx);
    const listed = (await registry.call('recommendations_list', {}, ctx)) as {
      findings: Array<{ id: string; ruleId: string }>;
    };
    const finding = listed.findings.find((item) => item.ruleId === 'zero-conversion-spend')!;
    const preview = (await registry.call('recommendation_apply', { finding_id: finding.id }, ctx)) as {
      result: { pending_operation_id: string };
    };
    const provider = ctx.providers.get('mock');
    provider.applyWrite = async () => ({
      status: 'unknown',
      applied: null,
      evidence: {
        kind: 'browser',
        observedAt: '2026-08-30T00:05:00.000Z',
        facts: { phase: 'save_intent', readback: 'unavailable' },
      },
    });

    const result = (await registry.call(
      'recommendation_apply',
      {
        finding_id: finding.id,
        pending_operation_id: preview.result.pending_operation_id,
        apply_request_id: 'apply-request-unknown',
      },
      ctx,
    )) as { result: { status: string } };

    expect(result.result.status).toBe('unknown');
    expect((await new FindingsStore().get(finding.id))!.status).toBe('manual_review');
    const replay = (await registry.call(
      'recommendation_apply',
      {
        finding_id: finding.id,
        pending_operation_id: preview.result.pending_operation_id,
        apply_request_id: 'apply-request-unknown',
      },
      ctx,
    )) as { result: { status: string } };
    expect(replay.result.status).toBe('unknown');
    await expect(registry.call('recommendation_apply', { finding_id: finding.id }, ctx)).rejects.toThrow(
      /manual_review/,
    );
  });

  it('write_intent 后崩溃恢复会补投审计并把关联建议投影为待核对', async () => {
    const ledger = new SqliteOperationLedger(path.join(home, 'recovery-projection.sqlite'));
    const audit = new AuditLog();
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), audit, ledger);
    const { ctx, registry } = await createContext({ includeMock: true, engine });
    await registry.call('audit_run', {}, ctx);
    const listed = (await registry.call('recommendations_list', {}, ctx)) as {
      findings: Array<{ id: string; ruleId: string }>;
    };
    const finding = listed.findings.find((item) => item.ruleId === 'zero-conversion-spend')!;
    await registry.call('recommendation_apply', { finding_id: finding.id }, ctx);
    const bound = (await new FindingsStore().get(finding.id))!.execution!;
    const startedAt = new Date(Date.now() - 5_000);
    const claim = await ledger.claimAttempt({
      operationId: bound.operationId,
      applyRequestId: 'crashed-finding-request',
      now: startedAt,
      leaseTtlMs: 1_000,
    });
    await ledger.issueWritePermit({
      operationId: bound.operationId,
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      evidence: {
        kind: 'browser',
        observedAt: new Date(startedAt.getTime() + 500).toISOString(),
        facts: { phase: 'pre_read_verified', currentBid: 0.23 },
      },
      now: new Date(startedAt.getTime() + 500),
    });

    const projected = (await registry.call(
      'recommendations_list',
      { status: 'manual_review' },
      ctx,
    )) as { findings: Array<{ id: string; execution?: { resultStatus?: string } }> };

    expect(projected.findings).toContainEqual(
      expect.objectContaining({
        id: finding.id,
        execution: expect.objectContaining({ resultStatus: 'unknown' }),
      }),
    );
    expect(await audit.read()).toContainEqual(
      expect.objectContaining({
        event: 'execution_result',
        operationId: bound.operationId,
        resultStatus: 'unknown',
      }),
    );
    await registry.call('recommendations_list', { status: 'manual_review' }, ctx);
    expect((await audit.read()).filter((entry) => entry.operationId === bound.operationId)).toHaveLength(2);
  });
});
