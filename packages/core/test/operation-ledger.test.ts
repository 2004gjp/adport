import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteOperationLedger, type OperationRecord } from '../src/policy/ledger.js';

let root: string;
let ledger: SqliteOperationLedger;

function operation(overrides: Partial<OperationRecord> = {}): OperationRecord {
  return {
    operationId: 'operation-1',
    pendingId: 'pending-1',
    provider: 'wanxiang',
    tool: 'wanxiang_update_keyword_bid',
    accountId: 'account-1',
    targetKey: 'wanxiang:account-1:plan-1:unit-1:keyword-1:bid',
    approvalHash: 'approval-hash-1',
    opHash: 'hash-1',
    op: {
      tool: 'wanxiang_update_keyword_bid',
      provider: 'wanxiang',
      accountId: 'account-1',
      kind: 'update',
      targetKey: 'wanxiang:account-1:plan-1:unit-1:keyword-1:bid',
      payload: { keyword_id: 'keyword-1', expected_bid: 0.23, target_bid: 0.31 },
    },
    guard: { forcePausedCreation: true },
    preview: {
      summary: '关键词出价 0.23 → 0.31',
      changes: ['bid 0.23 → 0.31'],
      coercions: [],
      budgetDeltas: [],
      serverValidated: false,
    },
    status: 'approved',
    createdAt: '2026-08-30T00:00:00.000Z',
    expiresAt: '2026-08-31T01:00:00.000Z',
    ...overrides,
  };
}

const preWriteFailure = {
  status: 'not_applied' as const,
  applied: false as const,
  evidence: {
    kind: 'browser',
    observedAt: '2026-08-30T00:01:00.000Z',
    facts: { phase: 'identity_verified', oldExecutorExited: true },
  },
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'adport-ledger-'));
  ledger = new SqliteOperationLedger(path.join(root, 'ledger.sqlite'));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('SQLite Operation Ledger', () => {
  it('相同 apply_request_id 只领取同一个 attempt', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    const replay = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });

    expect(first.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(replay.attempt.attemptId).toBe(first.attempt.attemptId);
    expect(replay.attempt.fencingToken).toBe(first.attempt.fencingToken);
  });

  it('apply_request_id 一经领取就绑定原 operation 和重试参数', async () => {
    await ledger.registerOperation(operation());
    await ledger.registerOperation(
      operation({
        operationId: 'operation-2',
        pendingId: 'pending-2',
        approvalHash: 'approval-hash-2',
        opHash: 'hash-2',
      }),
    );
    await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });

    await expect(
      ledger.claimAttempt({ operationId: 'operation-2', applyRequestId: 'request-1' }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
    await expect(
      ledger.claimAttempt({
        operationId: 'operation-1',
        applyRequestId: 'request-1',
        retryOfAttemptId: 'invented-retry',
      }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
  });

  it('保存许可先持久化并拒绝过期 fencing token', async () => {
    await ledger.registerOperation(operation());
    const claim = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    const evidence = {
      kind: 'browser',
      observedAt: '2026-08-30T00:01:00.000Z',
      facts: { phase: 'pre_read_verified', currentBid: 0.23 },
    };

    await expect(
      ledger.issueWritePermit({
        operationId: 'operation-1',
        attemptId: claim.attempt.attemptId,
        fencingToken: claim.attempt.fencingToken + 1,
        evidence,
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    const permit = await ledger.issueWritePermit({
      operationId: 'operation-1',
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      evidence,
    });
    const replay = await ledger.issueWritePermit({
      operationId: 'operation-1',
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      evidence,
    });

    expect(await ledger.hasWriteIntent(claim.attempt.attemptId)).toBe(true);
    expect(replay).toEqual(permit);
  });

  it('已签发的保存许可仍绑定原 operation，不能借 attempt_id 串用', async () => {
    await ledger.registerOperation(operation());
    const claim = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    const evidence = {
      kind: 'browser',
      observedAt: '2026-08-30T00:01:00.000Z',
      facts: { phase: 'pre_read_verified', currentBid: 0.23 },
    };
    await ledger.issueWritePermit({
      operationId: 'operation-1',
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      evidence,
    });

    await expect(
      ledger.issueWritePermit({
        operationId: 'operation-2',
        attemptId: claim.attempt.attemptId,
        fencingToken: claim.attempt.fencingToken,
        evidence,
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
  });

  it('只有明确的保存前 not_applied 才能用新请求显式重试', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    await ledger.settleAttempt({
      operationId: 'operation-1',
      attemptId: first.attempt.attemptId,
      fencingToken: first.attempt.fencingToken,
      result: preWriteFailure,
    });

    await expect(
      ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-2' }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
    await expect(
      ledger.claimAttempt({
        operationId: 'operation-1',
        applyRequestId: 'request-2',
        retryOfAttemptId: 'wrong-attempt',
      }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });

    const retry = await ledger.claimAttempt({
      operationId: 'operation-1',
      applyRequestId: 'request-2',
      retryOfAttemptId: first.attempt.attemptId,
    });
    expect(retry.created).toBe(true);
    expect(retry.attempt.retryOfAttemptId).toBe(first.attempt.attemptId);
    expect(retry.attempt.fencingToken).toBe(first.attempt.fencingToken + 1);
  });

  it('越过 write_intent 后即使 not_applied 也禁止在原 operation 重试', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    await ledger.issueWritePermit({
      operationId: 'operation-1',
      attemptId: first.attempt.attemptId,
      fencingToken: first.attempt.fencingToken,
      evidence: preWriteFailure.evidence,
    });
    await ledger.settleAttempt({
      operationId: 'operation-1',
      attemptId: first.attempt.attemptId,
      fencingToken: first.attempt.fencingToken,
      result: preWriteFailure,
    });

    await expect(
      ledger.claimAttempt({
        operationId: 'operation-1',
        applyRequestId: 'request-2',
        retryOfAttemptId: first.attempt.attemptId,
      }),
    ).rejects.toMatchObject({ code: 'PENDING_MISMATCH' });
  });

  it('UNKNOWN 隔离目标，新的 operation_id 也不能绕过', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    await ledger.settleAttempt({
      operationId: 'operation-1',
      attemptId: first.attempt.attemptId,
      fencingToken: first.attempt.fencingToken,
      result: {
        status: 'unknown',
        applied: null,
        evidence: {
          kind: 'browser',
          observedAt: '2026-08-30T00:02:00.000Z',
          facts: { phase: 'save_intent', connectionLost: true },
        },
      },
    });

    await ledger.registerOperation(
      operation({
        operationId: 'operation-2',
        pendingId: 'pending-2',
        approvalHash: 'approval-hash-2',
        opHash: 'hash-2',
      }),
    );
    await expect(
      ledger.claimAttempt({ operationId: 'operation-2', applyRequestId: 'request-2' }),
    ).rejects.toThrow(/isolated/);
  });

  it('租约过期先隔离旧执行；保存前恢复为 not_applied 后才允许重试', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({
      operationId: 'operation-1',
      applyRequestId: 'request-1',
      now: new Date('2026-08-30T00:00:00.000Z'),
      leaseTtlMs: 1_000,
    });

    const recovered = await ledger.recoverExpiredAttempts(new Date('2026-08-30T00:00:02.000Z'));
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toMatchObject({
      attemptId: first.attempt.attemptId,
      status: 'not_applied',
      executorState: 'isolated',
    });
    await expect(
      ledger.issueWritePermit({
        operationId: 'operation-1',
        attemptId: first.attempt.attemptId,
        fencingToken: first.attempt.fencingToken,
        evidence: preWriteFailure.evidence,
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });

    const retry = await ledger.claimAttempt({
      operationId: 'operation-1',
      applyRequestId: 'request-2',
      retryOfAttemptId: first.attempt.attemptId,
      now: new Date('2026-08-30T00:00:03.000Z'),
    });
    expect(retry.attempt.fencingToken).toBeGreaterThan(first.attempt.fencingToken);
  });

  it('租约在 write_intent 后过期必须恢复为 UNKNOWN', async () => {
    await ledger.registerOperation(operation());
    const first = await ledger.claimAttempt({
      operationId: 'operation-1',
      applyRequestId: 'request-1',
      now: new Date('2026-08-30T00:00:00.000Z'),
      leaseTtlMs: 1_000,
    });
    await ledger.issueWritePermit({
      operationId: 'operation-1',
      attemptId: first.attempt.attemptId,
      fencingToken: first.attempt.fencingToken,
      evidence: preWriteFailure.evidence,
      now: new Date('2026-08-30T00:00:00.500Z'),
    });

    const recovered = await ledger.recoverExpiredAttempts(new Date('2026-08-30T00:00:02.000Z'));
    expect(recovered[0]).toMatchObject({ status: 'unknown', executorState: 'isolated' });
    await expect(
      ledger.issueWritePermit({
        operationId: 'operation-1',
        attemptId: first.attempt.attemptId,
        fencingToken: first.attempt.fencingToken,
        evidence: preWriteFailure.evidence,
        now: new Date('2026-08-30T00:00:03.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION' });
    await expect(
      ledger.claimAttempt({
        operationId: 'operation-1',
        applyRequestId: 'request-2',
        retryOfAttemptId: first.attempt.attemptId,
      }),
    ).rejects.toThrow();
  });

  it('账本审计只追加且终态重放不覆盖原事件', async () => {
    await ledger.registerOperation(operation());
    const claim = await ledger.claimAttempt({ operationId: 'operation-1', applyRequestId: 'request-1' });
    const result = {
      status: 'succeeded' as const,
      applied: true as const,
      resourceIds: ['keyword-1'],
      evidence: {
        kind: 'provider_response',
        observedAt: '2026-08-30T00:10:00.000Z',
        facts: { resourceIds: ['keyword-1'] },
      },
    };
    await ledger.settleAttempt({
      operationId: 'operation-1',
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      result,
    });
    await ledger.settleAttempt({
      operationId: 'operation-1',
      attemptId: claim.attempt.attemptId,
      fencingToken: claim.attempt.fencingToken,
      result,
    });

    const events = await ledger.listEvents('operation-1');
    expect(events.map((event) => event.event)).toEqual(['approved', 'attempt_claimed', 'execution_result']);
    expect(events.at(-1)).toMatchObject({
      attemptId: claim.attempt.attemptId,
      applyRequestId: 'request-1',
      payload: result,
    });
  });
});
