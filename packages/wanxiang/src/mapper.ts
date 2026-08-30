import type { Account, MetricName, ReportRow } from '@adport/core';
import type { WanxiangAccount, WanxiangKeyword, WanxiangKeywordReport } from './schemas.js';

export function toAdportAccount(account: WanxiangAccount): Account {
  return {
    provider: 'wanxiang',
    id: account.accountId,
    name: account.name,
    currency: account.currency,
    status: account.status,
  };
}

export function toKeywordReportRow(
  keyword: WanxiangKeyword,
  report: WanxiangKeywordReport,
  metrics: MetricName[],
): ReportRow {
  return {
    provider: 'wanxiang',
    accountId: keyword.accountId,
    entity: {
      level: 'keyword',
      id: keyword.keywordId,
      name: keyword.text,
      status: keyword.status,
    },
    metrics: Object.fromEntries(
      metrics.flatMap((metric) => report.metrics[metric] === undefined ? [] : [[metric, report.metrics[metric]]]),
    ),
  };
}
