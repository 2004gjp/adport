import { AdportError, type DateRange } from '@adport/core';
import type { WanxiangBrowserTransport } from './browser-transport.js';
import {
  wanxiangAccountListSchema,
  wanxiangKeywordListSchema,
  wanxiangKeywordReportSchema,
  wanxiangKeywordSchema,
  wanxiangPlanListSchema,
  type WanxiangAccount,
  type WanxiangClientCapabilities,
  type WanxiangKeyword,
  type WanxiangKeywordReport,
  type WanxiangKeywordTarget,
  type WanxiangPlan,
} from './schemas.js';

export interface WanxiangReadClient {
  capabilities(): WanxiangClientCapabilities;
  listAccounts(): Promise<WanxiangAccount[]>;
  listPlans(input: { accountId: string }): Promise<WanxiangPlan[]>;
  listKeywords(input: { accountId: string; planId: string; unitId?: string }): Promise<WanxiangKeyword[]>;
  readKeyword(target: WanxiangKeywordTarget): Promise<WanxiangKeyword>;
  getKeywordReport(target: WanxiangKeywordTarget & { dateRange: DateRange }): Promise<WanxiangKeywordReport>;
}

/** 在后续 Browser Bridge 只读通道上执行 schema 和目标身份校验的客户端。 */
export class WanxiangBrowserClient implements WanxiangReadClient {
  constructor(
    private readonly transport: WanxiangBrowserTransport,
    private readonly negotiatedCapabilities: WanxiangClientCapabilities | (() => WanxiangClientCapabilities),
  ) {}

  capabilities(): WanxiangClientCapabilities {
    const capabilities = typeof this.negotiatedCapabilities === 'function'
      ? this.negotiatedCapabilities()
      : this.negotiatedCapabilities;
    return { ...capabilities };
  }

  async listAccounts(): Promise<WanxiangAccount[]> {
    return wanxiangAccountListSchema.parse(await this.transport.request('wanxiang.accounts.list', {}));
  }

  async listPlans(input: { accountId: string }): Promise<WanxiangPlan[]> {
    const plans = wanxiangPlanListSchema.parse(await this.transport.request('wanxiang.plans.list', input));
    for (const plan of plans) assertIdentity(input, plan, ['accountId']);
    return plans;
  }

  async listKeywords(input: { accountId: string; planId: string; unitId?: string }): Promise<WanxiangKeyword[]> {
    const keywords = wanxiangKeywordListSchema.parse(await this.transport.request('wanxiang.keywords.list', input));
    const fields = input.unitId ? ['accountId', 'planId', 'unitId'] as const : ['accountId', 'planId'] as const;
    for (const keyword of keywords) assertIdentity(input, keyword, fields);
    return keywords;
  }

  async readKeyword(target: WanxiangKeywordTarget): Promise<WanxiangKeyword> {
    const keyword = wanxiangKeywordSchema.parse(await this.transport.request('wanxiang.keyword.read', target));
    assertIdentity(target, keyword, ['accountId', 'planId', 'unitId', 'keywordId']);
    return keyword;
  }

  async getKeywordReport(target: WanxiangKeywordTarget & { dateRange: DateRange }): Promise<WanxiangKeywordReport> {
    if (!this.capabilities().keywordReports) {
      throw new AdportError('CAPABILITY_UNAVAILABLE', 'Wanxiang Browser Agent cannot read keyword reports on this page version.');
    }
    const report = wanxiangKeywordReportSchema.parse(
      await this.transport.request('wanxiang.keyword.report', target),
    ) as WanxiangKeywordReport;
    assertIdentity(target, report, ['accountId', 'planId', 'unitId', 'keywordId']);
    return report;
  }
}

function assertIdentity(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  fields: readonly string[],
): void {
  const mismatches = fields.filter((field) => expected[field] !== actual[field]);
  if (mismatches.length > 0) {
    throw new AdportError(
      'PROVIDER_ERROR',
      `Wanxiang Browser Agent returned a mismatched target identity: ${mismatches.join(', ')}.`,
      { expected, actual, mismatches },
    );
  }
}
