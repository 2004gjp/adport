import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

  it('真实旧 schema 升级时保住跨工具、批拆单和旧 executing 所有权', async () => {
    const legacyPath = path.join(root, 'legacy.sqlite');
    const db = new DatabaseSync(legacyPath);
    db.exec(`
      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY, pending_id TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
        tool TEXT NOT NULL, account_id TEXT NOT NULL, target_key TEXT NOT NULL,
        approval_hash TEXT NOT NULL, active_approval_hash TEXT, op_hash TEXT NOT NULL,
        op_json TEXT NOT NULL, guard_json TEXT NOT NULL, preview_json TEXT NOT NULL,
        status TEXT NOT NULL, fencing_version INTEGER NOT NULL DEFAULT 0, current_attempt_id TEXT,
        created_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE TABLE target_fences (
        target_key TEXT PRIMARY KEY, operation_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        reason TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    const insertOperation = db.prepare(`INSERT INTO operations VALUES
      (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insertFence = db.prepare('INSERT INTO target_fences VALUES (?,?,?,?,?)');
    const guard = JSON.stringify({ forcePausedCreation: true });
    const preview = JSON.stringify({ summary: 'old', changes: [], coercions: [], budgetDeltas: [], serverValidated: false });
    const createdAt = '2026-08-30T00:00:00.000Z';
    const expiresAt = '2099-08-31T00:00:00.000Z';
    const oldRows = [
      {
        id: 'old-google-unknown', provider: 'google', tool: 'google_set_keyword_status',
        account: 'customers/123-456-7890', key: 'google:customers/123-456-7890:google_set_keyword_status:[["criterion_id","K1"]]',
        status: 'unknown', payload: { ad_group_id: 'A', criterion_id: 'K1', status: 'PAUSED' },
      },
      {
        id: 'old-tiktok-unknown', provider: 'tiktok', tool: 'tiktok_set_campaign_status',
        account: 'tt-1', key: 'tiktok:tt-1:tiktok_set_campaign_status:[["campaign_ids",["c1","c2"]]]',
        status: 'unknown', payload: { campaign_ids: ['c1', 'c2'], operation_status: 'DISABLE' },
      },
      {
        id: 'old-apple-executing', provider: 'apple', tool: 'apple_set_campaign_status',
        account: 'apple-1', key: 'apple:apple-1:apple_set_campaign_status:[["campaign_id","c1"]]',
        status: 'executing', payload: { campaign_id: 'c1', status: 'PAUSED' },
      },
      {
        id: 'old-microsoft-approved', provider: 'microsoft', tool: 'microsoft_set_campaign_status',
        account: 'ms-1', key: 'microsoft:ms-1:microsoft_set_campaign_status:[["campaign_id","c1"]]',
        status: 'approved', payload: { campaign_id: 'c1', status: 'Paused' },
      },
      {
        id: 'old-tiktok-approved', provider: 'tiktok', tool: 'tiktok_set_campaign_status',
        account: 'tt-2', key: 'tiktok:tt-2:tiktok_set_campaign_status:[["campaign_ids",["c1","c2"]]]',
        status: 'approved', payload: { campaign_ids: ['c1', 'c2'], operation_status: 'DISABLE' },
      },
    ];
    for (const row of oldRows) {
      insertOperation.run(
        row.id, `pending-${row.id}`, row.provider, row.tool, row.account, row.key,
        `approval-${row.id}`, row.status === 'unknown' ? null : `approval-${row.id}`,
        `hash-${row.id}`, JSON.stringify({
          tool: row.tool, provider: row.provider, accountId: row.account, kind: 'update',
          targetKey: row.key, payload: row.payload,
        }), guard, preview, row.status, 1, row.status === 'executing' ? `attempt-${row.id}` : null,
        createdAt, expiresAt,
      );
      if (row.status === 'unknown') {
        insertFence.run(row.key, row.id, `attempt-${row.id}`, 'unknown', createdAt);
      }
    }
    db.close();
    const upgraded = new SqliteOperationLedger(legacyPath);
    const newOperations = [
      operation({
        operationId: 'new-google', pendingId: 'pending-new-google', provider: 'google', tool: 'google_api_update',
        accountId: '1234567890', targetKey: 'google:1234567890:criterion:K1',
        targetKeys: ['google:1234567890:criterion:K1'], approvalHash: 'new-approval-google', opHash: 'new-hash-google',
      }),
      operation({
        operationId: 'new-tiktok', pendingId: 'pending-new-tiktok', provider: 'tiktok',
        tool: 'tiktok_set_campaign_status', accountId: 'tt-1', targetKey: 'tiktok:tt-1:campaign:c2',
        targetKeys: ['tiktok:tt-1:campaign:c2'], approvalHash: 'new-approval-tiktok', opHash: 'new-hash-tiktok',
      }),
      operation({
        operationId: 'new-apple', pendingId: 'pending-new-apple', provider: 'apple', tool: 'apple_api_update',
        accountId: 'apple-1', targetKey: 'apple:apple-1:campaign:c1',
        targetKeys: ['apple:apple-1:campaign:c1'], approvalHash: 'new-approval-apple', opHash: 'new-hash-apple',
      }),
      operation({
        operationId: 'new-microsoft', pendingId: 'pending-new-microsoft', provider: 'microsoft',
        tool: 'microsoft_api_update', accountId: 'ms-1', targetKey: 'microsoft:ms-1:campaign:c1',
        targetKeys: ['microsoft:ms-1:campaign:c1'], approvalHash: 'new-approval-microsoft', opHash: 'new-hash-microsoft',
        op: {
          tool: 'microsoft_api_update', provider: 'microsoft', accountId: 'ms-1', kind: 'update',
          targetKey: 'microsoft:ms-1:campaign:c1', targetKeys: ['microsoft:ms-1:campaign:c1'],
          payload: { resource: 'Campaigns', body: { CampaignId: 'c1' } },
        },
      }),
    ];
    for (const candidate of newOperations) await upgraded.registerOperation(candidate);

    const legacyClaim = await upgraded.claimAttempt({
      operationId: 'old-tiktok-approved', applyRequestId: 'old-request-tiktok-approved',
    });
    await upgraded.issueWritePermit({
      operationId: 'old-tiktok-approved',
      attemptId: legacyClaim.attempt.attemptId,
      fencingToken: legacyClaim.attempt.fencingToken,
      evidence: { kind: 'provider_request_intent', observedAt: createdAt, facts: {} },
    });
    await upgraded.settleAttempt({
      operationId: 'old-tiktok-approved',
      attemptId: legacyClaim.attempt.attemptId,
      fencingToken: legacyClaim.attempt.fencingToken,
      result: {
        status: 'unknown', applied: null,
        evidence: { kind: 'provider_response', observedAt: createdAt, facts: { disconnected: true } },
      },
    });
    await upgraded.registerOperation(operation({
      operationId: 'new-tiktok-after-unknown', pendingId: 'pending-new-tiktok-after-unknown',
      provider: 'tiktok', tool: 'tiktok_set_campaign_status', accountId: 'tt-2',
      targetKey: 'tiktok:tt-2:campaign:c2', targetKeys: ['tiktok:tt-2:campaign:c2'],
      approvalHash: 'new-approval-tiktok-after-unknown', opHash: 'new-hash-tiktok-after-unknown',
      op: {
        tool: 'tiktok_set_campaign_status', provider: 'tiktok', accountId: 'tt-2', kind: 'update',
        targetKey: 'tiktok:tt-2:campaign:c2', targetKeys: ['tiktok:tt-2:campaign:c2'],
        payload: { campaign_ids: ['c2'], operation_status: 'DISABLE' },
      },
    }));
    await expect(upgraded.claimAttempt({
      operationId: 'new-tiktok-after-unknown', applyRequestId: 'new-request-tiktok-after-unknown',
    })).rejects.toThrow(/isolated/);

    await expect(upgraded.claimAttempt({ operationId: 'new-google', applyRequestId: 'new-request-google' }))
      .rejects.toThrow(/isolated/);
    await expect(upgraded.claimAttempt({ operationId: 'new-tiktok', applyRequestId: 'new-request-tiktok' }))
      .rejects.toThrow(/isolated/);
    await expect(upgraded.claimAttempt({ operationId: 'new-apple', applyRequestId: 'new-request-apple' }))
      .rejects.toThrow(/executing/);
    await upgraded.claimAttempt({ operationId: 'new-microsoft', applyRequestId: 'new-request-microsoft' });
    await expect(upgraded.claimAttempt({
      operationId: 'old-microsoft-approved', applyRequestId: 'old-request-microsoft',
    })).rejects.toThrow(/executing/);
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
