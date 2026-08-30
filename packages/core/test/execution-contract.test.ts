import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../src/context.js';
import { AuditLog } from '../src/policy/audit.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { SqliteOperationLedger } from '../src/policy/ledger.js';
import { PendingStore } from '../src/policy/pending.js';
import { policySchema } from '../src/policy/policy.js';
import type { AdProvider, WriteExecutionContext, WriteOperation } from '../src/provider.js';
import { MockProvider } from '../src/testing/mock-provider.js';

let home: string;

function operation(): WriteOperation {
  return {
    tool: 'mock_set_budget',
    provider: 'mock',
    accountId: 'mock-1',
    kind: 'update',
    payload: { campaign_id: 'c1', daily_budget_micros: 12_000_000 },
  };
}

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'adport-execution-contract-'));
  process.env.ADPORT_HOME = home;
});

afterEach(() => {
  delete process.env.ADPORT_HOME;
  rmSync(home, { recursive: true, force: true });
});

describe('可靠执行结果传播', () => {
  it('相同批准快照的重复预览复用一个 operation', async () => {
    const provider = new MockProvider();
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op = { ...operation(), targetKey: 'mock:mock-1:campaign:c1:budget' };

    const first = await engine.validate(provider, op);
    const duplicate = await engine.validate(provider, op);

    expect(duplicate.operationId).toBe(first.operationId);
    expect(duplicate.pendingOperationId).toBe(first.pendingOperationId);
    expect(duplicate.preview).toEqual(first.preview);
  });

  it('apply 使用用户批准时冻结的 guard，不因策略放宽而改变实际写入', async () => {
    const provider = new MockProvider();
    const policy = policySchema.parse({ paused_creation: true });
    const engine = new PolicyEngine(policy, new PendingStore(), new AuditLog());
    const op: WriteOperation = {
      tool: 'mock_create_campaign',
      provider: 'mock',
      accountId: 'mock-1',
      kind: 'create',
      targetKey: 'mock:mock-1:campaign:create:guard-freeze',
      payload: { name: 'Guard Freeze', daily_budget_micros: 1_000_000, status: 'ENABLED' },
    };
    const preview = await engine.validate(provider, op);
    policy.paused_creation = false;

    const applied = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-guard-freeze',
    });

    expect(applied.status).toBe('succeeded');
    expect(provider.listCampaigns('mock-1').find((campaign) => campaign.name === 'Guard Freeze')?.status).toBe(
      'PAUSED',
    );
  });

  it('显式重试先重新读取批准快照，当前值漂移则 conflict 且不再次写入', async () => {
    const base = new MockProvider();
    let drifted = false;
    const approvedPreview = {
      summary: '关键词出价 0.23 → 0.31',
      changes: ['bid 0.23 → 0.31'],
      coercions: [],
      budgetDeltas: [],
      serverValidated: false,
    };
    const previewWrite = vi.fn(async () => drifted
      ? { ...approvedPreview, summary: '关键词出价 0.27 → 0.31', changes: ['bid 0.27 → 0.31'] }
      : approvedPreview);
    const applyWrite = vi
      .fn()
      .mockRejectedValueOnce(new Error('editor missing before write'))
      .mockImplementationOnce(async (_op, _guard, execution: WriteExecutionContext) => {
        await execution.beforeWrite({
          kind: 'browser',
          observedAt: '2026-08-30T00:02:00.000Z',
          facts: { phase: 'pre_read_verified', currentBid: 0.27 },
        });
        return {
          status: 'succeeded',
          applied: true,
          resourceIds: ['keyword-1'],
          evidence: {
            kind: 'browser',
            observedAt: '2026-08-30T00:02:01.000Z',
            facts: { phase: 'post_read_verified', currentBid: 0.31 },
          },
        };
      });
    const provider = Object.assign(base, { previewWrite, applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op: WriteOperation = {
      tool: 'wanxiang_update_keyword_bid',
      provider: 'mock',
      accountId: 'mock-1',
      kind: 'update',
      targetKey: 'wanxiang:account-1:plan-1:unit-1:keyword-1:bid',
      payload: { keyword_id: 'keyword-1', expected_bid: 0.23, target_bid: 0.31 },
    };
    const preview = await engine.validate(provider, op);
    const first = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-prewrite-failure',
    });
    expect(first.status).toBe('not_applied');
    drifted = true;

    const retry = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-retry-after-drift',
      retryOfAttemptId: first.attemptId,
    });

    expect(retry).toMatchObject({ status: 'conflict', result: { status: 'conflict', applied: false } });
    expect(applyWrite).toHaveBeenCalledTimes(1);
    expect(previewWrite).toHaveBeenCalledTimes(3);
  });

  it('同一目标同时只能有一个 executing operation', async () => {
    const base = new MockProvider();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const applyWrite = vi.fn(async (op: WriteOperation, _guard, execution: WriteExecutionContext) => {
      if (op.payload.daily_budget_micros === 12_000_000) {
        entered();
        await blocked;
      }
      await execution.beforeWrite({
        kind: 'provider_request_intent',
        observedAt: new Date().toISOString(),
        facts: { provider: 'mock', tool: op.tool },
      });
      return {
        status: 'succeeded' as const,
        applied: true as const,
        resourceIds: ['c1'],
        evidence: {
          kind: 'provider_response',
          observedAt: new Date().toISOString(),
          facts: { resourceIds: ['c1'] },
        },
      };
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const firstOp = {
      ...operation(),
      targetKey: 'mock:mock-1:campaign:c1:budget',
    };
    const secondOp = {
      ...firstOp,
      payload: { campaign_id: 'c1', daily_budget_micros: 12_400_000 },
    };
    const firstPreview = await engine.validate(provider, firstOp);
    const secondPreview = await engine.validate(provider, secondOp);
    const firstPromise = engine.apply(provider, firstOp, firstPreview.pendingOperationId, {
      applyRequestId: 'target-owner-first',
    });
    await firstEntered;

    await expect(
      engine.apply(provider, secondOp, secondPreview.pendingOperationId, {
        applyRequestId: 'target-owner-second',
      }),
    ).rejects.toThrow(/target.*executing/i);
    expect(applyWrite).toHaveBeenCalledTimes(1);

    release();
    await expect(firstPromise).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('默认 targetKey 隔离到实体字段，不扩散到同账户的其他实体', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    const provider = ctx.providers.get('mock');
    const applyWrite = provider.applyWrite.bind(provider);
    provider.applyWrite = async (_op, _guard, execution) => {
      await execution?.beforeWrite({
        kind: 'provider_request_intent',
        observedAt: new Date().toISOString(),
        facts: { provider: 'mock', tool: 'mock_set_budget' },
      });
      return {
        status: 'unknown',
        applied: null,
        evidence: {
          kind: 'provider_response',
          observedAt: new Date().toISOString(),
          facts: { outcome: 'timeout_after_request' },
        },
      };
    };
    const firstInput = { account_id: 'mock-1', campaign_id: 'c1', daily_budget_micros: 12_000_000 };
    const firstPreview = (await registry.call('mock_set_budget', firstInput, ctx)) as {
      pending_operation_id: string;
    };
    const first = (await registry.call(
      'mock_set_budget',
      { ...firstInput, pending_operation_id: firstPreview.pending_operation_id },
      ctx,
    )) as { status: string };
    expect(first.status).toBe('unknown');

    provider.applyWrite = applyWrite;
    const secondInput = { account_id: 'mock-1', campaign_id: 'c2', daily_budget_micros: 24_000_000 };
    const secondPreview = (await registry.call('mock_set_budget', secondInput, ctx)) as {
      pending_operation_id: string;
    };
    const second = (await registry.call(
      'mock_set_budget',
      { ...secondInput, pending_operation_id: secondPreview.pending_operation_id },
      ctx,
    )) as { status: string };

    expect(second.status).toBe('succeeded');
  });

  it('UNKNOWN 保留证据且重复 apply_request_id 不会再次调用 Provider', async () => {
    const base = new MockProvider();
    const evidence = {
      kind: 'browser',
      observedAt: '2026-08-30T00:00:00.000Z',
      facts: { phase: 'connection_lost_after_write_boundary' },
    };
    const applyWrite = vi.fn().mockResolvedValue({
      status: 'unknown',
      applied: null,
      evidence,
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const pending = new PendingStore();
    const audit = new AuditLog();
    const engine = new PolicyEngine(policySchema.parse({}), pending, audit);
    const op = operation();
    const preview = await engine.validate(provider, op);

    const apply = engine.apply.bind(engine) as unknown as (
      provider: AdProvider,
      op: WriteOperation,
      pendingId: string,
      request: { applyRequestId: string },
    ) => Promise<{
      operationId: string;
      attemptId: string;
      applyRequestId: string;
      result: { status: string; applied: boolean | null; evidence: unknown };
    }>;
    const first = await apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });
    const replay = await apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });

    expect(first).toMatchObject({
      operationId: preview.operationId,
      applyRequestId: 'apply-request-1',
      result: { status: 'unknown', applied: null, evidence },
    });
    expect(first.attemptId).toMatch(/[0-9a-f-]{36}/);
    expect(replay).toEqual(first);
    expect(applyWrite).toHaveBeenCalledTimes(1);

    const entries = await audit.read();
    expect(entries.at(-1)).toMatchObject({
      event: 'execution_result',
      operationId: first.operationId,
      attemptId: first.attemptId,
      applyRequestId: 'apply-request-1',
      resultStatus: 'unknown',
      details: { evidence },
    });
  });

  it('保存前明确失败只能通过新请求和 retry_of_attempt_id 创建下一 attempt', async () => {
    const base = new MockProvider();
    const applyWrite = vi
      .fn()
      .mockRejectedValueOnce(new Error('editor not found before write'))
      .mockImplementationOnce(async (_op, _guard, execution: WriteExecutionContext) => {
        await execution.beforeWrite({
          kind: 'provider_request_intent',
          observedAt: '2026-08-30T00:01:30.000Z',
          facts: { provider: 'mock', tool: 'mock_set_budget' },
        });
        return {
          status: 'succeeded',
          applied: true,
          resourceIds: ['c1'],
          evidence: {
            kind: 'provider_response',
            observedAt: '2026-08-30T00:02:00.000Z',
            facts: { resourceIds: ['c1'] },
          },
        };
      });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op = operation();
    const preview = await engine.validate(provider, op);
    const first = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });

    expect(first).toMatchObject({ status: 'not_applied', result: { status: 'not_applied', applied: false } });
    const retry = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-2',
      retryOfAttemptId: first.attemptId,
    });

    expect(retry).toMatchObject({
      operationId: first.operationId,
      status: 'succeeded',
      applyRequestId: 'apply-request-2',
    });
    expect(retry.attemptId).not.toBe(first.attemptId);
    expect(applyWrite).toHaveBeenCalledTimes(2);
  });

  it('持久 write_intent 后异常必须结算 UNKNOWN 且禁止重试', async () => {
    const base = new MockProvider();
    const applyWrite = vi.fn(async (_op, _guard, execution) => {
      await execution.beforeWrite({
        kind: 'browser',
        observedAt: '2026-08-30T00:03:00.000Z',
        facts: { phase: 'pre_read_verified', currentBid: 0.23 },
      });
      throw new Error('connection lost after durable write intent');
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op = operation();
    const preview = await engine.validate(provider, op);
    const first = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });

    expect(first).toMatchObject({ status: 'unknown', result: { status: 'unknown', applied: null } });
    await expect(
      engine.apply(provider, op, preview.pendingOperationId, {
        applyRequestId: 'apply-request-2',
        retryOfAttemptId: first.attemptId,
      }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
    expect(applyWrite).toHaveBeenCalledTimes(1);
  });

  it('执行中的网络重发只返回原 attempt 进度', async () => {
    const base = new MockProvider();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const providerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const applyWrite = vi.fn(async (_op, _guard, execution: WriteExecutionContext) => {
      entered();
      await blocked;
      await execution.beforeWrite({
        kind: 'provider_request_intent',
        observedAt: '2026-08-30T00:03:30.000Z',
        facts: { provider: 'mock', tool: 'mock_set_budget' },
      });
      return {
        status: 'succeeded' as const,
        applied: true as const,
        resourceIds: ['c1'],
        evidence: {
          kind: 'provider_response',
          observedAt: '2026-08-30T00:04:00.000Z',
          facts: { resourceIds: ['c1'] },
        },
      };
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op = operation();
    const preview = await engine.validate(provider, op);
    const firstPromise = engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });
    await providerEntered;

    const replay = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });
    expect(replay).toMatchObject({
      status: 'executing',
      operationId: preview.operationId,
      applyRequestId: 'apply-request-1',
    });
    expect(applyWrite).toHaveBeenCalledTimes(1);

    release();
    const first = await firstPromise;
    expect(first.status).toBe('succeeded');
    expect(first.attemptId).toBe(replay.attemptId);
  });

  it('JSONL 审计导出失败不会把已完成写入变成可重试失败', async () => {
    const base = new MockProvider();
    const applyWrite = vi.fn(async (_op, _guard, execution: WriteExecutionContext) => {
      await execution.beforeWrite({
        kind: 'provider_request_intent',
        observedAt: '2026-08-30T00:05:30.000Z',
        facts: { provider: 'mock', tool: 'mock_set_budget' },
      });
      return {
        status: 'succeeded',
        applied: true,
        resourceIds: ['c1'],
        evidence: {
          kind: 'provider_response',
          observedAt: '2026-08-30T00:06:00.000Z',
          facts: { resourceIds: ['c1'] },
        },
      };
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const audit = {
      append: vi.fn(async (entry: { event: string }) => {
        if (entry.event === 'execution_result') throw new Error('disk full');
      }),
    };
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), audit);
    const op = operation();
    const preview = await engine.validate(provider, op);

    const first = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });
    const replay = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });

    expect(first.status).toBe('succeeded');
    expect(replay).toEqual(first);
    expect(applyWrite).toHaveBeenCalledTimes(1);
    // validated + failed initial export + failed replay-time export retry
    expect(audit.append).toHaveBeenCalledTimes(3);
  });

  it('apply_request_id 重放时仍核对原 operation，不能借旧请求改参数', async () => {
    const provider = new MockProvider();
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const firstOp = operation();
    const firstPreview = await engine.validate(provider, firstOp);
    await engine.apply(provider, firstOp, firstPreview.pendingOperationId, {
      applyRequestId: 'apply-request-1',
    });
    const changedOp = {
      ...operation(),
      payload: { campaign_id: 'c1', daily_budget_micros: 12_400_000 },
    };
    const changedPreview = await engine.validate(provider, changedOp);

    await expect(
      engine.apply(provider, changedOp, changedPreview.pendingOperationId, {
        applyRequestId: 'apply-request-1',
      }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
  });

  it('Provider 未取得持久写许可时不得仅凭 succeeded 声称成功', async () => {
    const base = new MockProvider();
    const applyWrite = vi.fn().mockResolvedValue({
      status: 'succeeded',
      applied: true,
      resourceIds: ['c1'],
      evidence: {
        kind: 'provider_response',
        observedAt: '2026-08-30T00:07:00.000Z',
        facts: { resourceIds: ['c1'] },
      },
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const op = operation();
    const preview = await engine.validate(provider, op);

    const result = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-without-permit',
    });

    expect(result).toMatchObject({
      status: 'unknown',
      result: {
        status: 'unknown',
        applied: null,
        evidence: { kind: 'control_plane_contract_violation' },
      },
    });
  });

  it('含密钥字段的 Provider 证据不得进入审计，并将结果降级为 UNKNOWN', async () => {
    const base = new MockProvider();
    const applyWrite = vi.fn(async (_op, _guard, execution: WriteExecutionContext) => {
      await execution.beforeWrite({
        kind: 'provider_request_intent',
        observedAt: '2026-08-30T00:08:00.000Z',
        facts: { provider: 'mock', tool: 'mock_set_budget' },
      });
      return {
        status: 'succeeded' as const,
        applied: true as const,
        resourceIds: ['c1'],
        evidence: {
          kind: 'provider_response',
          observedAt: '2026-08-30T00:08:01.000Z',
          facts: { authorization: 'Bearer must-not-persist' },
        },
      };
    });
    const provider = Object.assign(base, { applyWrite }) as unknown as AdProvider;
    const audit = new AuditLog();
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), audit);
    const op = operation();
    const preview = await engine.validate(provider, op);

    const result = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-unsafe-evidence',
    });

    expect(result.status).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain('must-not-persist');
    expect(JSON.stringify(await audit.read())).not.toContain('must-not-persist');
  });

  it('租约恢复先结算时返回账本终态，不让旧执行结果覆盖或冒泡失败', async () => {
    const base = new MockProvider();
    const provider = Object.assign(base, {
      applyWrite: vi.fn(async (_op, _guard, execution: WriteExecutionContext) => {
        await execution.beforeWrite({
          kind: 'browser',
          observedAt: '2026-08-30T00:09:00.000Z',
          facts: { phase: 'pre_read_verified', currentBid: 0.23 },
        });
        return {
          status: 'succeeded' as const,
          applied: true as const,
          resourceIds: ['c1'],
          evidence: {
            kind: 'browser',
            observedAt: '2026-08-30T00:09:01.000Z',
            facts: { phase: 'post_read_verified', currentBid: 0.31 },
          },
        };
      }),
    }) as unknown as AdProvider;
    const ledger = new SqliteOperationLedger(path.join(home, 'race-ledger.sqlite'));
    const settle = ledger.settleAttempt.bind(ledger);
    vi.spyOn(ledger, 'settleAttempt').mockImplementationOnce(async (input) => {
      await settle({
        ...input,
        result: {
          status: 'unknown',
          applied: null,
          evidence: {
            kind: 'control_plane_recovery',
            observedAt: '2026-08-30T00:09:00.500Z',
            facts: { previousPhase: 'write_intent', oldExecutorIsolated: true },
          },
        },
      });
      return settle(input);
    });
    const engine = new PolicyEngine(
      policySchema.parse({}),
      new PendingStore(),
      new AuditLog(),
      ledger,
    );
    const op = operation();
    const preview = await engine.validate(provider, op);

    const result = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'apply-request-raced-by-recovery',
    });

    expect(result).toMatchObject({
      status: 'unknown',
      result: {
        status: 'unknown',
        applied: null,
        evidence: { kind: 'control_plane_recovery' },
      },
    });
  });
});
