import {
  AdportError,
  resolveDateRange,
  type Account,
  type AdProvider,
  type NormalizedQuery,
  type ProviderCapabilities,
  type Report,
  type WriteExecutionContext,
  type WriteGuard,
  type WriteOperation,
  type WritePreview,
  type WriteResult,
} from '@adport/core';
import type { WanxiangReadClient } from './client.js';
import { toAdportAccount, toKeywordReportRow } from './mapper.js';
import type { WanxiangKeywordReport, WanxiangKeywordTarget, WanxiangPlan } from './schemas.js';

export class WanxiangProvider implements AdProvider {
  readonly id = 'wanxiang';

  constructor(private readonly client: WanxiangReadClient) {}

  capabilities(): ProviderCapabilities {
    return {
      serverDryRun: false,
      reportLevels: this.client.capabilities().keywordReports ? ['keyword'] : [],
    };
  }

  async listAccounts(): Promise<Account[]> {
    return (await this.client.listAccounts()).map(toAdportAccount);
  }

  listPlans(input: { accountId: string }): Promise<WanxiangPlan[]> {
    return this.client.listPlans(input);
  }

  listKeywords(input: { accountId: string; planId: string; unitId?: string }) {
    return this.client.listKeywords(input);
  }

  readKeyword(target: WanxiangKeywordTarget) {
    return this.client.readKeyword(target);
  }

  getKeywordReport(target: WanxiangKeywordTarget & { dateRange: ReturnType<typeof resolveDateRange> }): Promise<WanxiangKeywordReport> {
    this.assertKeywordReports();
    return this.client.getKeywordReport(target);
  }

  async report(query: NormalizedQuery): Promise<Report> {
    if (query.level !== 'keyword') {
      throw new AdportError('CAPABILITY_UNAVAILABLE', 'wanxiang: only keyword reports are available in the PR2 provider.');
    }
    this.assertKeywordReports();
    const range = resolveDateRange(query.dateRange);
    const accountIds = query.accountIds ?? (await this.listAccounts()).map((account) => account.id);
    const rows: Report['rows'] = [];
    const limit = query.limit ?? 1000;

    for (const accountId of accountIds) {
      const plans = await this.client.listPlans({ accountId });
      for (const plan of plans) {
        const keywords = await this.client.listKeywords({ accountId, planId: plan.planId });
        for (const keyword of keywords) {
          const report = await this.client.getKeywordReport({
            accountId,
            planId: plan.planId,
            unitId: keyword.unitId,
            keywordId: keyword.keywordId,
            dateRange: range,
          });
          const missingMetrics = query.metrics.filter((metric) => report.metrics[metric] === undefined);
          if (missingMetrics.length > 0) {
            throw new AdportError(
              'CAPABILITY_UNAVAILABLE',
              `wanxiang: keyword report does not provide requested metrics: ${missingMetrics.join(', ')}.`,
              { accountId, planId: plan.planId, unitId: keyword.unitId, keywordId: keyword.keywordId, missingMetrics },
            );
          }
          rows.push(toKeywordReportRow(keyword, report, query.metrics));
          if (rows.length > limit) return { rows: rows.slice(0, limit), truncated: true };
        }
      }
    }
    return { rows };
  }

  async previewWrite(_op: WriteOperation, _guard: WriteGuard): Promise<WritePreview> {
    throw this.writeUnavailable();
  }

  async applyWrite(
    _op: WriteOperation,
    _guard: WriteGuard,
    _execution?: WriteExecutionContext,
  ): Promise<WriteResult> {
    throw this.writeUnavailable();
  }

  private assertKeywordReports(): void {
    if (!this.client.capabilities().keywordReports) {
      throw new AdportError(
        'CAPABILITY_UNAVAILABLE',
        'wanxiang: keyword report capability is unavailable; no empty or zero report was substituted.',
      );
    }
  }

  private writeUnavailable(): AdportError {
    return new AdportError(
      'CAPABILITY_UNAVAILABLE',
      'wanxiang: write execution remains intentionally unavailable in PR3; the first approved keyword write is a PR4-only capability.',
    );
  }
}
