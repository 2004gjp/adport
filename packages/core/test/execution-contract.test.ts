import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createContext } from '../src/context.js';
import { AuditLog } from '../src/policy/audit.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { SqliteOperationLedger, type OperationLedger } from '../src/policy/ledger.js';
import { PendingStore } from '../src/policy/pending.js';
import { policySchema } from '../src/policy/policy.js';
import type { AdProvider, WriteExecutionContext, WriteOperation } from '../src/provider.js';
import { MockProvider } from '../src/testing/mock-provider.js';
import { defaultTargetKeys, guardedWriteTool } from '../src/tools/write.js';
import { z } from 'zod';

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
  it('typed 与 generic 工具为同一实体生成相同目标键，批次按实体展开', () => {
    const typed = defaultTargetKeys({
      provider: 'apple', tool: 'apple_set_campaign_status', accountId: 'a1', kind: 'update',
      payload: { campaign_id: '123', status: 'PAUSED' },
    });
    const generic = defaultTargetKeys({
      provider: 'apple', tool: 'apple_api_update', accountId: 'a1', kind: 'update',
      payload: { path: 'campaigns/123', body: { status: 'PAUSED' } },
    });
    const batch = defaultTargetKeys({
      provider: 'tiktok', tool: 'tiktok_set_campaign_status', accountId: 'a1', kind: 'update',
      payload: { campaign_ids: ['c2', 'c1'], operation_status: 'DISABLE' },
    });

    expect(generic).toEqual(typed);
    expect(batch).toEqual([
      'tiktok:a1:campaign:c1',
      'tiktok:a1:campaign:c2',
    ]);

    const genericUpdates = [
      ['google', { updates: [{ update: { resourceName: 'customers/a1/campaigns/123' }, update_mask: 'status' }] }],
      ['meta', { object_id: '123', fields: { status: 'PAUSED' } }],
      ['microsoft', { resource: 'Campaigns', body: { CampaignId: '123', Status: 'Paused' } }],
      ['reddit', { path: 'campaigns/123', body: { configured_status: 'PAUSED' } }],
      ['tiktok', { path: 'campaign/update', body: { campaign_id: '123', operation_status: 'DISABLE' } }],
      ['apple', { path: 'campaigns/123', body: { status: 'PAUSED' } }],
    ] as const;
    for (const [provider, payload] of genericUpdates) {
      expect(defaultTargetKeys({
        provider, tool: `${provider}_api_update`, accountId: 'a1', kind: 'update', payload,
      })).toEqual([`${provider}:a1:${provider === 'meta' ? 'entity' : 'campaign'}:123`]);
    }

    const genericCreates = [
      ['google', { service: 'campaigns', creates: [{}] }],
      ['meta', { edge: 'campaigns', fields: {} }],
      ['microsoft', { resource: 'Campaigns', body: {} }],
      ['reddit', { path: 'ad_accounts/a1/campaigns', body: {} }],
      ['tiktok', { path: 'campaign/create', body: {} }],
      ['apple', { path: 'campaigns', body: {} }],
    ] as const;
    for (const [provider, payload] of genericCreates) {
      const genericCreate = defaultTargetKeys({
        provider, tool: `${provider}_api_create`, accountId: 'a1', kind: 'create', payload,
      });
      const typedCreate = defaultTargetKeys({
        provider, tool: `${provider}_create_campaign`, accountId: 'a1', kind: 'create', payload: {},
      });
      expect(genericCreate).toEqual(typedCreate);
    }
    expect(defaultTargetKeys({
      provider: 'apple', tool: 'apple_api_create', accountId: 'a1', kind: 'create',
      payload: { path: 'adgroups', body: {} },
    })).toEqual(defaultTargetKeys({
      provider: 'apple', tool: 'apple_create_ad_group', accountId: 'a1', kind: 'create', payload: {},
    }));
    expect(defaultTargetKeys({
      provider: 'meta', tool: 'meta_api_create', accountId: 'a1', kind: 'create',
      payload: { edge: 'adsets', fields: {} },
    })).toEqual(defaultTargetKeys({
      provider: 'meta', tool: 'meta_create_ad_set', accountId: 'a1', kind: 'create', payload: {},
    }));
    expect(defaultTargetKeys({
      provider: 'google', tool: 'google_set_keyword_status', accountId: 'a1', kind: 'update',
      payload: { ad_group_id: 'A', criterion_id: 'K1', status: 'PAUSED' },
    })).toEqual(['google:a1:criterion:K1']);
    expect(defaultTargetKeys({
      provider: 'google', tool: 'google_set_keyword_status', accountId: 'a1', kind: 'update',
      payload: { ad_group_id: 'A', criterion_id: 'K2', status: 'PAUSED' },
    })).toEqual(['google:a1:criterion:K2']);
    expect(defaultTargetKeys({
      provider: 'google', tool: 'google_api_update', accountId: 'a1', kind: 'update',
      resourceHint: 'adGroupCriteria',
      payload: {
        service: 'adGroupCriteria',
        updates: [{ update: { resourceName: 'customers/a1/adGroupCriteria/A~K1' }, update_mask: 'status' }],
      },
    })).toEqual(['google:a1:criterion:A~K1']);
    expect(defaultTargetKeys({
      provider: 'google', tool: 'google_api_remove', accountId: 'a1', kind: 'remove',
      resourceHint: 'adGroupCriteria',
      payload: { service: 'adGroupCriteria', resource_names: ['customers/a1/adGroupCriteria/A~K1'] },
    })).toEqual(['google:a1:criterion:A~K1']);
    expect(defaultTargetKeys({
      provider: 'google', tool: 'google_api_create', accountId: 'a1', kind: 'create',
      resourceHint: 'campaignCriteria', payload: { service: 'campaignCriteria', creates: [{}] },
    })).toEqual(defaultTargetKeys({
      provider: 'google', tool: 'google_add_keywords', accountId: 'a1', kind: 'create', payload: {},
    }));
    expect(defaultTargetKeys({
      provider: 'apple', tool: 'apple_api_update', accountId: 'a1', kind: 'update',
      resourceHint: 'keywords',
      payload: {
        path: 'keywords/bulk-update',
        body: { items: [{ correlationId: 'a', data: { id: 77, status: 'PAUSED' } }] },
      },
    })).toEqual(defaultTargetKeys({
      provider: 'apple', tool: 'apple_set_bid', accountId: 'a1', kind: 'update',
      payload: { resource_type: 'keyword', resource_id: '77', amount: 1 },
    }));
    expect(defaultTargetKeys({
      provider: 'apple', tool: 'apple_api_create', accountId: 'a1', kind: 'create',
      resourceHint: 'keywords', payload: { path: 'keywords/bulk-create', body: { items: [] } },
    })).toEqual(defaultTargetKeys({
      provider: 'apple', tool: 'apple_create_keyword', accountId: 'a1', kind: 'create', payload: {},
    }));
  });

  it('Provider 账号别名先规范化，再参与 operation 去重和目标隔离', async () => {
    const { ctx, registry } = await createContext({ includeMock: true });
    ctx.providers.get('mock').canonicalAccountId = (accountId) => accountId.replace(/^alias:/, '');
    const input = { campaign_id: 'c1', status: 'PAUSED' };

    const alias = (await registry.call('mock_set_campaign_status', {
      account_id: 'alias:mock-1',
      ...input,
    }, ctx)) as { operation_id: string };
    const canonical = (await registry.call('mock_set_campaign_status', {
      account_id: 'mock-1',
      ...input,
    }, ctx)) as { operation_id: string };

    expect(alias.operation_id).toBe(canonical.operation_id);
  });

  it('显式 targetKey builder 同样只接收规范化账号', async () => {
    const { ctx } = await createContext({ includeMock: true });
    ctx.providers.get('mock').canonicalAccountId = (accountId) => accountId.replace(/^alias:/, '');
    const tool = guardedWriteTool({
      name: 'mock_set_campaign_status',
      namespace: 'mock',
      description: '测试显式目标构造器的账号规范化',
      provider: 'mock',
      kind: 'update',
      targetKey: ({ accountId, payload }) => defaultTargetKeys({
        provider: 'mock', tool: 'mock_set_campaign_status', accountId, kind: 'update', payload,
      }),
      payload: z.object({ campaign_id: z.string(), status: z.string() }),
    });

    const aliasInput = tool.input.parse({
      account_id: 'alias:mock-1', campaign_id: 'c1', status: 'PAUSED',
    });
    const canonicalInput = tool.input.parse({
      account_id: 'mock-1', campaign_id: 'c1', status: 'PAUSED',
    });
    const alias = (await tool.handler(aliasInput as never, ctx)) as { operation_id: string };
    const canonical = (await tool.handler(canonicalInput as never, ctx)) as { operation_id: string };

    expect(alias.operation_id).toBe(canonical.operation_id);
  });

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

  it('重叠批次必须按每个目标互斥，不能把整组 ID 当成一个隔离键', async () => {
    const base = new MockProvider();
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const providerEntered = new Promise<void>((resolve) => { entered = resolve; });
    const provider = Object.assign(base, {
      previewWrite: vi.fn(async () => ({
        summary: 'batch update', changes: [], coercions: [], budgetDeltas: [], serverValidated: false,
      })),
      applyWrite: vi.fn(async (op: WriteOperation, _guard: unknown, execution: WriteExecutionContext) => {
        if (op.tool === 'batch-a') {
          entered();
          await blocked;
        }
        await execution.beforeWrite({
          kind: 'provider_request_intent',
          observedAt: new Date().toISOString(),
          facts: { tool: op.tool },
        });
        return {
          status: 'succeeded' as const,
          applied: true as const,
          resourceIds: [],
          evidence: { kind: 'provider_response', observedAt: new Date().toISOString(), facts: {} },
        };
      }),
    }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const firstOp = {
      ...operation(),
      tool: 'batch-a',
      targetKeys: ['mock:mock-1:entity:c1', 'mock:mock-1:entity:c2'],
    };
    const secondOp = {
      ...operation(),
      tool: 'batch-b',
      targetKeys: ['mock:mock-1:entity:c2', 'mock:mock-1:entity:c3'],
    };
    const firstPreview = await engine.validate(provider, firstOp);
    const secondPreview = await engine.validate(provider, secondOp);
    const firstApply = engine.apply(provider, firstOp, firstPreview.pendingOperationId, {
      applyRequestId: 'overlap-first',
    });
    await providerEntered;

    await expect(engine.apply(provider, secondOp, secondPreview.pendingOperationId, {
      applyRequestId: 'overlap-second',
    })).rejects.toThrow(/target.*executing/i);

    release();
    await expect(firstApply).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('批次 UNKNOWN 会逐目标隔离，后续单目标 operation 不能绕过 fence', async () => {
    const base = new MockProvider();
    const provider = Object.assign(base, {
      previewWrite: vi.fn(async () => ({
        summary: 'batch update', changes: [], coercions: [], budgetDeltas: [], serverValidated: false,
      })),
      applyWrite: vi.fn(async (_op: WriteOperation, _guard: unknown, execution: WriteExecutionContext) => {
        await execution.beforeWrite({
          kind: 'provider_request_intent',
          observedAt: new Date().toISOString(),
          facts: { phase: 'request_sent' },
        });
        return {
          status: 'unknown' as const,
          applied: null,
          evidence: { kind: 'provider_response', observedAt: new Date().toISOString(), facts: { timeout: true } },
        };
      }),
    }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const batch = {
      ...operation(),
      tool: 'batch',
      targetKeys: ['mock:mock-1:entity:c1', 'mock:mock-1:entity:c2'],
    };
    const singleton = {
      ...operation(),
      tool: 'single',
      targetKeys: ['mock:mock-1:entity:c2'],
    };
    const batchPreview = await engine.validate(provider, batch);
    const first = await engine.apply(provider, batch, batchPreview.pendingOperationId, {
      applyRequestId: 'unknown-batch',
    });
    expect(first.status).toBe('unknown');
    const singlePreview = await engine.validate(provider, singleton);

    await expect(engine.apply(provider, singleton, singlePreview.pendingOperationId, {
      applyRequestId: 'singleton-after-unknown',
    })).rejects.toThrow(/isolated/i);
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

  it('旧 API 调用方只传 targetKey 时会规范成精确 targetKeys，不被误判为 legacy', async () => {
    const base = new MockProvider();
    const provider = Object.assign(base, {
      previewWrite: vi.fn(async () => ({
        summary: 'legacy public API', changes: [], coercions: [], budgetDeltas: [], serverValidated: false,
      })),
      applyWrite: vi.fn(async (op: WriteOperation, _guard: unknown, execution: WriteExecutionContext) => {
        await execution.beforeWrite({
          kind: 'provider_request_intent', observedAt: new Date().toISOString(), facts: { target: op.targetKey },
        });
        return op.targetKey?.endsWith(':c1')
          ? {
              status: 'unknown' as const, applied: null,
              evidence: { kind: 'provider_response', observedAt: new Date().toISOString(), facts: {} },
            }
          : {
              status: 'succeeded' as const, applied: true as const, resourceIds: ['c2'],
              evidence: { kind: 'provider_response', observedAt: new Date().toISOString(), facts: {} },
            };
      }),
    }) as unknown as AdProvider;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog());
    const firstOp = { ...operation(), targetKey: 'mock:mock-1:campaign:c1' };
    const firstPreview = await engine.validate(provider, firstOp);
    expect((await engine.readOperation(firstPreview.operationId))?.operation.op.targetKeys)
      .toEqual(['mock:mock-1:campaign:c1']);
    expect((await engine.apply(provider, firstOp, firstPreview.pendingOperationId, {
      applyRequestId: 'legacy-api-c1',
    })).status).toBe('unknown');

    const secondOp = {
      ...operation(),
      payload: { campaign_id: 'c2', daily_budget_micros: 12_000_000 },
      targetKey: 'mock:mock-1:campaign:c2',
    };
    const secondPreview = await engine.validate(provider, secondOp);
    expect((await engine.apply(provider, secondOp, secondPreview.pendingOperationId, {
      applyRequestId: 'legacy-api-c2',
    })).status).toBe('succeeded');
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

  it('账本保留 attempt 但 approval token 已清理时，原 apply_request_id 仍返回原结果', async () => {
    const provider = new MockProvider();
    const applyWrite = vi.spyOn(provider, 'applyWrite');
    const baseLedger = new SqliteOperationLedger(path.join(home, 'retained-attempt.sqlite'));
    const ledger = new Proxy(baseLedger, {
      get(target, property, receiver) {
        if (property === 'findByApplyRequest') {
          return async (applyRequestId: string) => {
            const replay = await target.findByApplyRequest(applyRequestId);
            return replay
              ? { ...replay, operation: { ...replay.operation, pendingId: '' } }
              : undefined;
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as OperationLedger;
    const engine = new PolicyEngine(policySchema.parse({}), new PendingStore(), new AuditLog(), ledger);
    const op = operation();
    const preview = await engine.validate(provider, op);
    const first = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'retained-request',
    });

    const replay = await engine.apply(provider, op, preview.pendingOperationId, {
      applyRequestId: 'retained-request',
    });

    expect(replay).toEqual(first);
    expect(applyWrite).toHaveBeenCalledTimes(1);
    await expect(engine.apply(provider, { ...op, payload: { ...op.payload, campaign_id: 'c2' } }, preview.pendingOperationId, {
      applyRequestId: 'retained-request',
    })).rejects.toThrow(/different approved operation/);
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
