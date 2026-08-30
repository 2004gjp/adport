import { AdportError } from './errors.js';
import type { EntityLevel, NormalizedQuery, Report } from './model.js';

export interface Account {
  provider: string;
  id: string;
  name: string;
  currency?: string;
  status?: string;
}

export type WriteKind = 'create' | 'update' | 'remove';

export interface WriteOperation {
  /** Tool name that produced this operation — part of the audit trail. */
  tool: string;
  provider: string;
  accountId: string;
  kind: WriteKind;
  /** Stable provider/account/entity/field scope used for target-scoped fencing. */
  targetKey?: string;
  /** Every independently fenced target. Batch operations must list each entity separately. */
  targetKeys?: string[];
  payload: Record<string, unknown>;
}

export interface BudgetDelta {
  /** Human-readable target, e.g. "campaign c1 daily budget". */
  target: string;
  fromMicros?: number;
  toMicros: number;
}

export interface WritePreview {
  summary: string;
  changes: string[];
  /** Adjustments the guard forced (e.g. "status coerced to PAUSED"). Never silent. */
  coercions: string[];
  budgetDeltas: BudgetDelta[];
  /** True when the platform validated the operation server-side (dry run). */
  serverValidated: boolean;
}

/** Provider-neutral facts retained for every execution attempt. */
export interface ExecutionEvidence {
  /** Evidence source, for example `provider_response` or `browser`. */
  kind: string;
  observedAt: string;
  /** Structured, secret-free facts. Browser providers may use a richer subtype. */
  facts: Record<string, unknown>;
}

const FORBIDDEN_EVIDENCE_KEY = /^(?:cookie|set-cookie|authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|password|secret)$/i;
const MAX_EVIDENCE_BYTES = 256 * 1024;

/** Reject secret-bearing or unbounded evidence before it reaches durable audit. */
export function assertExecutionEvidence(evidence: ExecutionEvidence): void {
  const encoded = JSON.stringify(evidence);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_EVIDENCE_BYTES) {
    throw new AdportError('INVALID_INPUT', `Execution evidence exceeds ${MAX_EVIDENCE_BYTES} bytes.`);
  }
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_EVIDENCE_KEY.test(key)) {
        throw new AdportError('INVALID_INPUT', `Execution evidence contains forbidden secret field: ${key}`);
      }
      visit(child);
    }
  };
  visit(evidence);
}

export type ExecutionStatus = 'succeeded' | 'conflict' | 'not_applied' | 'unknown';

export type WriteResult =
  | {
      status: 'succeeded';
      applied: true;
      resourceIds: string[];
      evidence: ExecutionEvidence;
      details?: unknown;
    }
  | {
      status: 'conflict' | 'not_applied';
      applied: false;
      resourceIds?: string[];
      evidence: ExecutionEvidence;
      details?: unknown;
    }
  | {
      status: 'unknown';
      applied: null;
      resourceIds?: string[];
      evidence: ExecutionEvidence;
      details?: unknown;
    };

export interface WritePermit {
  permitId: string;
  operationId: string;
  attemptId: string;
  fencingToken: number;
  issuedAt: string;
}

/** Attempt-scoped execution contract supplied by the control plane. */
export interface WriteExecutionContext {
  operationId: string;
  attemptId: string;
  applyRequestId: string;
  fencingToken: number;
  renewLease(): Promise<{ leaseExpiresAt: string }>;
  /** Persist the earliest possible platform-write intent before mutating the platform. */
  beforeWrite(evidence: ExecutionEvidence): Promise<WritePermit>;
}

/** Policy-derived constraints handed to providers on every preview/apply. */
export interface WriteGuard {
  forcePausedCreation: boolean;
}

export interface ProviderCapabilities {
  serverDryRun: boolean;
  /** Provider 能以真实数据返回的标准化报告层级。 */
  reportLevels: readonly EntityLevel[];
}

/** A ready-to-call tool invocation (flows through the normal validate→apply gate). */
export interface StandardAction {
  tool: string;
  input: Record<string, unknown>;
}

/**
 * Provider-declared mappings for cross-platform actions the audit harness can
 * propose (each provider knows its own tool names and native status values).
 */
export interface StandardActions {
  pauseCampaign?: (accountId: string, campaignId: string) => StandardAction;
}

export interface AdProvider {
  readonly id: string;
  /** Canonical account identity used by approval hashes and target fences. */
  canonicalAccountId?(accountId: string): string;
  capabilities(): ProviderCapabilities;
  listAccounts(): Promise<Account[]>;
  report(query: NormalizedQuery): Promise<Report>;
  /** Dry-run the operation (server-side where supported, client-side diff otherwise). */
  previewWrite(op: WriteOperation, guard: WriteGuard): Promise<WritePreview>;
  /** Execute the operation for real. Only the policy engine may call this. */
  applyWrite(op: WriteOperation, guard: WriteGuard, execution?: WriteExecutionContext): Promise<WriteResult>;
  /** Optional cross-platform action mappings used by the recommendation harness. */
  standardActions?(): StandardActions;
}

/** Provider 不具备所需报告能力时，在发起读取前明确失败。 */
export function assertReportLevelSupported(provider: AdProvider, level: EntityLevel): void {
  const supported = provider.capabilities().reportLevels;
  if (!supported.includes(level)) {
    throw new AdportError(
      'CAPABILITY_UNAVAILABLE',
      `${provider.id}: normalized ${level} reports are not available.`,
      { provider: provider.id, capability: `report:${level}`, supportedReportLevels: supported },
    );
  }
}

export class ProviderRegistry {
  private providers = new Map<string, AdProvider>();

  register(provider: AdProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: string): AdProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new AdportError(
        'NOT_CONNECTED',
        `Provider "${id}" is not connected. Run \`adport connect ${id}\` first.`,
      );
    }
    return provider;
  }

  list(): AdProvider[] {
    return [...this.providers.values()];
  }
}

/** Select providers for a read operation and fail clearly when none exist. */
export function selectConnectedProviders(registry: ProviderRegistry, providerId?: string): AdProvider[] {
  if (providerId) return [registry.get(providerId)];
  const providers = registry.list();
  if (providers.length === 0) {
    throw new AdportError(
      'NOT_CONNECTED',
      'No ad providers are connected. Run `adport connect <provider>` first, configure provider environment variables, or use `--demo` for synthetic mock data.',
    );
  }
  return providers;
}
