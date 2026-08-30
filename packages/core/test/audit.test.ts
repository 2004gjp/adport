import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditRunner } from '../src/audit/runner.js';
import { FindingsStore } from '../src/audit/store.js';
import { createContext } from '../src/context.js';
import { AuditLog } from '../src/policy/audit.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { SqliteOperationLedger } from '../src/policy/ledger.js';
import { PendingStore } from '../src/policy/pending.js';
import { policySchema } from '../src/policy/policy.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'adport-audit-test-'));
  process.env.ADPORT_HOME = home;
});

afterEach(() => {
  delete process.env.ADPORT_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('AuditRunner + core-performance pack', () => {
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
