import { AdportError } from '../errors.js';
import { resolveDateRange, type DatePreset, type DateRange, type ReportRow } from '../model.js';
import { assertReportLevelSupported, selectConnectedProviders, type ProviderRegistry } from '../provider.js';
import { corePerformancePack } from './packs/core-performance.js';
import { FindingsStore, type FindingsRepository } from './store.js';
import type { AuditFinding, RulePack } from './types.js';

export interface AuditRunOptions {
  provider?: string;
  accountIds?: string[];
  dateRange?: DateRange | DatePreset;
  packs?: RulePack[];
  configOverrides?: Record<string, number>;
  /** Set false for a read-only preview that evaluates rules without saving findings. */
  persist?: boolean;
}

export interface AuditRunResult {
  findings: AuditFinding[];
  counts: { critical: number; warn: number; info: number };
  evaluatedAccounts: number;
  range: DateRange;
}

/**
 * The audit engine (OPA pattern): providers supply normalized state as input,
 * rule packs supply the checks, the runner evaluates and returns structured
 * findings. Rules never call provider APIs directly.
 */
export class AuditRunner {
  constructor(
    private readonly providers: ProviderRegistry,
    private readonly store: FindingsRepository = new FindingsStore(),
  ) {}

  async run(options: AuditRunOptions = {}): Promise<AuditRunResult> {
    const range = resolveDateRange(options.dateRange ?? 'last_30_days');
    const packs = options.packs ?? [corePerformancePack];
    const providers = selectConnectedProviders(this.providers, options.provider);

    const findings: AuditFinding[] = [];
    const evaluatedAccountKeys = new Set<string>();

    for (const provider of providers) {
      const actions = provider.standardActions?.() ?? {};
      for (const pack of packs) {
        assertReportLevelSupported(provider, pack.requirements.level);
        const report = await provider.report({
          accountIds: options.accountIds,
          level: pack.requirements.level,
          metrics: pack.requirements.metrics,
          dateRange: range,
          limit: 1000,
        });
        const mismatched = report.rows.find((row) => row.entity.level !== pack.requirements.level);
        if (mismatched) {
          throw new AdportError(
            'PROVIDER_ERROR',
            `${provider.id}: returned ${mismatched.entity.level} data for a ${pack.requirements.level} rule pack.`,
            { provider: provider.id, expectedLevel: pack.requirements.level, actualLevel: mismatched.entity.level },
          );
        }
        const byAccount = new Map<string, ReportRow[]>();
        for (const row of report.rows) {
          const rows = byAccount.get(row.accountId) ?? [];
          rows.push(row);
          byAccount.set(row.accountId, rows);
        }

        for (const [accountId, rows] of byAccount) {
          evaluatedAccountKeys.add(`${provider.id}:${accountId}`);
          const config = { ...pack.defaults, ...options.configOverrides };
          for (const rule of pack.rules) {
            for (const ruleFinding of rule.evaluate({
              provider: provider.id,
              accountId,
              level: pack.requirements.level,
              rows,
              range,
              actions,
              config,
            })) {
              const id = `${rule.id}:${provider.id}:${accountId}:${ruleFinding.entity.id}`;
              const existing = await this.store.get(id);
              // Respect terminal or quarantined decisions: don't reopen dismissed,
              // applied, or manual-review findings.
              if (existing && existing.status !== 'open') continue;
              const now = new Date().toISOString();
              const finding: AuditFinding = {
                id,
                ruleId: rule.id,
                severity: ruleFinding.severity,
                provider: provider.id,
                accountId,
                entity: ruleFinding.entity,
                title: ruleFinding.title,
                detail: ruleFinding.detail,
                recommendation: ruleFinding.recommendation,
                proposedAction: ruleFinding.proposedAction,
                ...(existing?.execution ? { execution: existing.execution } : {}),
                metrics: ruleFinding.metrics,
                dateRange: range,
                status: 'open',
                createdAt: existing?.createdAt ?? now,
                updatedAt: now,
              };
              if (options.persist !== false) {
                const saved = await this.store.saveIfStatus(
                  finding,
                  ['open'],
                  existing ? (existing.revision ?? 0) : null,
                );
                if (!saved) continue;
              }
              findings.push(finding);
            }
          }
        }
      }
    }

    return {
      findings,
      counts: {
        critical: findings.filter((f) => f.severity === 'critical').length,
        warn: findings.filter((f) => f.severity === 'warn').length,
        info: findings.filter((f) => f.severity === 'info').length,
      },
      evaluatedAccounts: evaluatedAccountKeys.size,
      range,
    };
  }
}
