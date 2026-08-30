import { createContext, type NormalizedQuery } from '@adport/core';
import { describe, expect, it, vi } from 'vitest';
import {
  WanxiangBrowserClient,
  WanxiangProvider,
  createWanxiangModule,
  type WanxiangReadClient,
} from '../src/index.js';

function fixtureClient(keywordReports = true): WanxiangReadClient {
  return {
    capabilities: () => ({ keywordReports }),
    listAccounts: vi.fn(async () => [{
      accountId: 'acct-1',
      name: '脱敏测试店铺',
      currency: 'CNY',
      status: 'ACTIVE',
    }]),
    listPlans: vi.fn(async ({ accountId }) => [{
      accountId,
      planId: 'plan-1',
      name: '秋季计划',
      status: 'ACTIVE',
    }]),
    listKeywords: vi.fn(async ({ accountId, planId, unitId }) => [{
      accountId,
      planId,
      unitId: unitId ?? 'unit-1',
      unitName: '核心单元',
      keywordId: 'kw-1',
      text: '连衣裙',
      bid: 1.2,
      status: 'ACTIVE',
    }]),
    readKeyword: vi.fn(async (target) => ({
      ...target,
      unitName: '核心单元',
      text: '连衣裙',
      bid: 1.2,
      status: 'ACTIVE',
    })),
    getKeywordReport: vi.fn(async (target) => {
      if (!keywordReports) {
        throw Object.assign(new Error('关键词报告能力不可用'), { code: 'CAPABILITY_UNAVAILABLE' });
      }
      return {
        ...target,
        text: '连衣裙',
        metrics: { spend: 12, impressions: 1000, clicks: 40, conversions: 3, cpc: 0.3 },
      };
    }),
  };
}

describe('WanxiangProvider readonly contract', () => {
  it('actively locates account, plan, unit and keyword without relying on the current page', async () => {
    const client = fixtureClient();
    const provider = new WanxiangProvider(client);

    expect(await provider.listAccounts()).toEqual([expect.objectContaining({
      provider: 'wanxiang',
      id: 'acct-1',
      name: '脱敏测试店铺',
    })]);

    const report = await provider.report({
      accountIds: ['acct-1'],
      level: 'keyword',
      metrics: ['spend', 'clicks', 'cpc'],
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
    });

    expect(client.listPlans).toHaveBeenCalledWith({ accountId: 'acct-1' });
    expect(client.listKeywords).toHaveBeenCalledWith({ accountId: 'acct-1', planId: 'plan-1' });
    expect(client.getKeywordReport).toHaveBeenCalledWith({
      accountId: 'acct-1',
      planId: 'plan-1',
      unitId: 'unit-1',
      keywordId: 'kw-1',
      dateRange: { start: '2026-08-01', end: '2026-08-30' },
    });
    expect(report.rows).toEqual([expect.objectContaining({
      accountId: 'acct-1',
      entity: expect.objectContaining({ level: 'keyword', id: 'kw-1', name: '连衣裙' }),
      metrics: { spend: 12, clicks: 40, cpc: 0.3 },
    })]);
  });

  it('exposes precise read tools using the full target identity', async () => {
    const client = fixtureClient();
    const runtime = await createContext({ providerModules: [createWanxiangModule(client)] });

    const keyword = await runtime.registry.call('wanxiang_keyword_read', {
      account_id: 'acct-1',
      plan_id: 'plan-1',
      unit_id: 'unit-1',
      keyword_id: 'kw-1',
    }, runtime.ctx);
    const report = await runtime.registry.call('wanxiang_keyword_report', {
      account_id: 'acct-1',
      plan_id: 'plan-1',
      unit_id: 'unit-1',
      keyword_id: 'kw-1',
      date_range: 'last_7_days',
    }, runtime.ctx);

    expect(keyword).toEqual(expect.objectContaining({ keywordId: 'kw-1', bid: 1.2 }));
    expect(report).toEqual(expect.objectContaining({ keywordId: 'kw-1', text: '连衣裙' }));
    expect(client.readKeyword).toHaveBeenCalledWith({
      accountId: 'acct-1', planId: 'plan-1', unitId: 'unit-1', keywordId: 'kw-1',
    });
  });

  it('reports unavailable keyword metrics explicitly instead of returning an empty or zero report', async () => {
    const client = fixtureClient(false);
    const provider = new WanxiangProvider(client);
    const query: NormalizedQuery = {
      accountIds: ['acct-1'],
      level: 'keyword',
      metrics: ['spend'],
      dateRange: 'last_7_days',
    };

    expect(provider.capabilities().reportLevels).toEqual([]);
    await expect(provider.report(query)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    expect(client.getKeywordReport).not.toHaveBeenCalled();
  });

  it('does not silently omit a requested metric that the page cannot provide', async () => {
    const provider = new WanxiangProvider(fixtureClient());
    await expect(provider.report({
      accountIds: ['acct-1'],
      level: 'keyword',
      metrics: ['roas'],
      dateRange: 'last_7_days',
    })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });

  it('rejects a Browser Agent response whose page identity differs from the requested target', async () => {
    const transport = {
      request: vi.fn(async () => ({
        accountId: 'acct-1',
        planId: 'plan-other',
        unitId: 'unit-1',
        keywordId: 'kw-1',
        text: '连衣裙',
        bid: 1.2,
      })),
    };
    const client = new WanxiangBrowserClient(transport, { keywordReports: true });

    await expect(client.readKeyword({
      accountId: 'acct-1', planId: 'plan-1', unitId: 'unit-1', keywordId: 'kw-1',
    })).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });

  it('does not expose a write path before the bridge execution contract exists', async () => {
    const provider = new WanxiangProvider(fixtureClient());
    await expect(provider.previewWrite({
      tool: 'wanxiang_update_keyword_bid',
      provider: 'wanxiang',
      accountId: 'acct-1',
      kind: 'update',
      payload: {},
    }, { forcePausedCreation: true })).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
  });
});
