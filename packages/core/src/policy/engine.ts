import { createHash, randomUUID } from 'node:crypto';
import { AdportError } from '../errors.js';
import {
  assertExecutionEvidence,
  type AdProvider,
  type ExecutionEvidence,
  type ExecutionStatus,
  type WriteGuard,
  type WriteOperation,
  type WritePreview,
  type WriteResult,
} from '../provider.js';
import { AuditLog, type AuditEntryStore } from './audit.js';
import {
  SqliteOperationLedger,
  type AttemptClaim,
  type AttemptRecord,
  type OperationLedger,
  type OperationState,
} from './ledger.js';
import { PendingStore, type PendingOperationStore } from './pending.js';
import type { Policy } from './policy.js';

export interface ValidationOutcome {
  pendingOperationId: string;
  operationId: string;
  preview: WritePreview;
  expiresAt: string;
}

interface ApplyIdentity {
  operationId: string;
  attemptId: string;
  applyRequestId: string;
  preview: WritePreview;
}

export type ApplyOutcome =
  | (ApplyIdentity & { status: 'executing'; result?: undefined })
  | (ApplyIdentity & { status: ExecutionStatus; result: WriteResult });

export interface ApplyRequest {
  applyRequestId: string;
  retryOfAttemptId?: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonicalize(v)]),
    );
  }
  return value;
}

export function hashOperation(op: WriteOperation): string {
  const canonical = canonicalize({
    tool: op.tool,
    provider: op.provider,
    accountId: op.accountId,
    kind: op.kind,
    targetKey: op.targetKey,
    targetKeys: op.targetKeys,
    payload: op.payload,
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function normalizeWriteOperation(providerId: string, op: WriteOperation): WriteOperation {
  const fallback = op.targetKey ?? `${providerId}:${op.accountId}:${op.tool}`;
  const targetKeys = [...new Set(op.targetKeys?.length ? op.targetKeys : [fallback])].sort();
  return {
    ...op,
    targetKey: op.targetKey ?? targetKeys[0]!,
    targetKeys,
  };
}

/** Hash the exact user-approved execution contract, including policy coercions and observed preview facts. */
export function hashApproval(op: WriteOperation, guard: WriteGuard, preview: WritePreview): string {
  const approvedOperation = {
    tool: op.tool,
    provider: op.provider,
    accountId: op.accountId,
    kind: op.kind,
    targetKey: op.targetKey,
    targetKeys: op.targetKeys,
    payload: op.payload,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonicalize({ op: approvedOperation, guard, preview })))
    .digest('hex');
}

/**
 * The single gate for all mutations. Enforces the two-step contract:
 * validate() dry-runs the operation and issues a pending-operation id;
 * apply() only executes an operation whose id, hash, and expiry check out.
 */
export class PolicyEngine {
  constructor(
    readonly policy: Policy,
    private readonly pending: PendingOperationStore = new PendingStore(),
    private readonly audit: AuditEntryStore = new AuditLog(),
    private readonly ledger: OperationLedger = new SqliteOperationLedger(),
  ) {}

  guard(): WriteGuard {
    return { forcePausedCreation: this.policy.paused_creation };
  }

  async readOperation(operationId: string): Promise<OperationState | undefined> {
    return this.ledger.findByOperation(operationId);
  }

  /** Recover expired attempts and retry durable ledger-to-audit projection. */
  async projectExecutionResults(now = new Date()): Promise<ApplyOutcome[]> {
    await this.ledger.recoverExpiredAttempts(now);
    const pendingExports = await this.ledger.listPendingAuditExports();
    const outcomes: ApplyOutcome[] = [];
    for (const claim of pendingExports) {
      const result = claim.attempt.result;
      if (!result) continue;
      outcomes.push(this.outcomeFromClaim(claim));
      try {
        await this.audit.append({
          event: 'execution_result',
          provider: claim.operation.provider,
          tool: claim.operation.tool,
          accountId: claim.operation.accountId,
          ...(claim.operation.pendingId ? { pendingId: claim.operation.pendingId } : {}),
          operationId: claim.operation.operationId,
          attemptId: claim.attempt.attemptId,
          applyRequestId: claim.attempt.applyRequestId,
          resultStatus: result.status,
          summary: claim.operation.preview.summary,
          details: {
            evidence: result.evidence,
            ...(result.status === 'succeeded' ? { resourceIds: result.resourceIds } : {}),
            providerDetails: result.details,
          },
        });
        await this.ledger.markAuditExported(
          claim.operation.operationId,
          claim.attempt.attemptId,
          now,
        );
      } catch {
        // The ledger remains authoritative. A later projector pass retries the
        // export without invoking the Provider again.
      }
    }
    return outcomes;
  }

  async validate(provider: AdProvider, op: WriteOperation): Promise<ValidationOutcome> {
    op = normalizeWriteOperation(provider.id, op);
    await this.projectExecutionResults();
    await this.pending.sweep(); // opportunistic cleanup of expired entries
    await this.checkStaticPolicy(op);
    const guard = this.guard();
    const preview = await provider.previewWrite(op, guard);
    await this.checkBudgetPolicy(op, preview);

    const id = randomUUID();
    const operationId = randomUUID();
    const now = Date.now();
    const expiresAt = new Date(now + this.policy.pending_ttl_minutes * 60_000).toISOString();
    const opHash = hashOperation(op);
    const approvalHash = hashApproval(op, guard, preview);
    await this.pending.put({
      id,
      operationId,
      provider: provider.id,
      approvalHash,
      opHash,
      op,
      guard,
      preview,
      createdAt: new Date(now).toISOString(),
      expiresAt,
    });
    const targetKeys = [...new Set(op.targetKeys?.length
      ? op.targetKeys
      : [op.targetKey ?? `${provider.id}:${op.accountId}:${op.tool}`])].sort();
    const registered = await this.ledger.registerOperation({
      operationId,
      pendingId: id,
      provider: provider.id,
      tool: op.tool,
      accountId: op.accountId,
      targetKey: op.targetKey ?? targetKeys[0]!,
      targetKeys,
      approvalHash,
      opHash,
      op,
      guard,
      preview,
      status: 'approved',
      createdAt: new Date(now).toISOString(),
      expiresAt,
    });
    if (registered.operationId !== operationId) {
      await this.pending.delete(id);
      return {
        pendingOperationId: registered.pendingId,
        operationId: registered.operationId,
        preview: registered.preview,
        expiresAt: registered.expiresAt,
      };
    }
    await this.audit.append({
      event: 'validated',
      provider: provider.id,
      tool: op.tool,
      accountId: op.accountId,
      pendingId: id,
      operationId,
      summary: preview.summary,
    });
    return { pendingOperationId: id, operationId, preview, expiresAt };
  }

  async apply(
    provider: AdProvider,
    op: WriteOperation,
    pendingId: string,
    request: ApplyRequest = { applyRequestId: `legacy:${pendingId}` },
  ): Promise<ApplyOutcome> {
    op = normalizeWriteOperation(provider.id, op);
    await this.projectExecutionResults();
    const replay = await this.ledger.findByApplyRequest(request.applyRequestId);
    if (replay) {
      if (
        // Hosted retention may remove the consumed approval token while the
        // durable operation/attempt remains. In that state the request id,
        // provider and frozen operation hash are the authoritative binding.
        (replay.operation.pendingId !== '' && replay.operation.pendingId !== pendingId) ||
        replay.operation.provider !== provider.id ||
        replay.operation.opHash !== hashOperation(op)
      ) {
        throw new AdportError(
          'PENDING_MISMATCH',
          'apply_request_id is already bound to a different approved operation.',
        );
      }
      return this.outcomeFromClaim(replay);
    }

    // No sweep here: an expired entry must still be readable so the caller
    // gets PENDING_EXPIRED (actionable) instead of PENDING_NOT_FOUND.
    let pending = await this.pending.get(pendingId);
    if (!pending && request.retryOfAttemptId) {
      const previous = await this.ledger.findByAttempt(request.retryOfAttemptId);
      if (!previous || previous.operation.pendingId !== pendingId) {
        throw new AdportError('PENDING_NOT_FOUND', `Retry attempt not found for pending operation ${pendingId}.`);
      }
      if (previous.attempt.status !== 'not_applied') {
        throw new AdportError(
          'PENDING_MISMATCH',
          `Attempt ${request.retryOfAttemptId} is ${previous.attempt.status} and cannot be retried.`,
        );
      }
      pending = {
        id: previous.operation.pendingId,
        operationId: previous.operation.operationId,
        provider: previous.operation.provider,
        approvalHash: previous.operation.approvalHash,
        opHash: previous.operation.opHash,
        op: previous.operation.op,
        guard: previous.operation.guard,
        preview: previous.operation.preview,
        createdAt: previous.operation.createdAt,
        expiresAt: previous.operation.expiresAt,
      };
    }
    if (!pending) {
      throw new AdportError(
        'PENDING_NOT_FOUND',
        `No pending operation "${pendingId}". Validate first: call the tool without pending_operation_id.`,
      );
    }
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      await this.pending.delete(pendingId);
      throw new AdportError(
        'PENDING_EXPIRED',
        `Pending operation ${pendingId} expired at ${pending.expiresAt}. Validate again.`,
      );
    }
    if (pending.provider !== provider.id || pending.opHash !== hashOperation(op)) {
      throw new AdportError(
        'PENDING_MISMATCH',
        'The operation differs from what was validated. Re-validate with the exact arguments you intend to apply.',
      );
    }
    // Policy may have changed between validate and apply. A stricter current
    // guard requires a new approval; a relaxed policy never relaxes the
    // already-approved guard.
    await this.checkStaticPolicy(op);
    const currentGuard = this.guard();
    if (currentGuard.forcePausedCreation && !pending.guard.forcePausedCreation) {
      throw new AdportError(
        'PENDING_MISMATCH',
        'Policy became stricter after approval. Validate again under the current policy.',
      );
    }
    await this.checkBudgetPolicy(op, pending.preview);

    const claim = await this.ledger.claimAttempt({
      operationId: pending.operationId,
      applyRequestId: request.applyRequestId,
      retryOfAttemptId: request.retryOfAttemptId,
    });
    if (!claim.created) return this.outcomeFromClaim(claim);

    let result: WriteResult;
    try {
      const freshPreview = await provider.previewWrite(op, pending.guard);
      const freshApprovalHash = hashApproval(op, pending.guard, freshPreview);
      if (freshApprovalHash !== pending.approvalHash) {
        result = {
          status: 'conflict',
          applied: false,
          evidence: {
            kind: 'approval_snapshot_conflict',
            observedAt: new Date().toISOString(),
            facts: {
              approvedHash: pending.approvalHash,
              observedHash: freshApprovalHash,
              approvedSummary: pending.preview.summary,
              observedSummary: freshPreview.summary,
            },
          },
        };
      } else {
        result = await provider.applyWrite(op, pending.guard, {
          operationId: claim.operation.operationId,
          attemptId: claim.attempt.attemptId,
          applyRequestId: claim.attempt.applyRequestId,
          fencingToken: claim.attempt.fencingToken,
          renewLease: async () => {
            const renewed = await this.ledger.renewAttemptLease({
              operationId: claim.operation.operationId,
              attemptId: claim.attempt.attemptId,
              fencingToken: claim.attempt.fencingToken,
            });
            return { leaseExpiresAt: renewed.leaseExpiresAt };
          },
          beforeWrite: (evidence) => {
            assertExecutionEvidence(evidence);
            return this.ledger.issueWritePermit({
              operationId: claim.operation.operationId,
              attemptId: claim.attempt.attemptId,
              fencingToken: claim.attempt.fencingToken,
              evidence,
            });
          },
        });
      }
    } catch (error) {
      const afterWriteIntent = await this.ledger.hasWriteIntent(claim.attempt.attemptId);
      result = this.failureResult(error, afterWriteIntent ? 'unknown' : 'not_applied');
    }

    const hasWriteIntent = await this.ledger.hasWriteIntent(claim.attempt.attemptId);
    if (result.status === 'succeeded' && !hasWriteIntent) {
      result = {
        status: 'unknown',
        applied: null,
        evidence: {
          kind: 'control_plane_contract_violation',
          observedAt: new Date().toISOString(),
          facts: {
            reason: 'provider_reported_success_without_durable_write_intent',
            providerStatus: 'succeeded',
          },
        },
      };
    }
    try {
      assertExecutionEvidence(result.evidence);
    } catch (error) {
      result = {
        status: 'unknown',
        applied: null,
        evidence: {
          kind: 'control_plane_contract_violation',
          observedAt: new Date().toISOString(),
          facts: {
            reason: 'provider_returned_unsafe_or_oversized_evidence',
            validationError: error instanceof Error ? error.message : String(error),
          },
        },
      };
    }

    let attempt: AttemptRecord;
    try {
      attempt = await this.ledger.settleAttempt({
        operationId: claim.operation.operationId,
        attemptId: claim.attempt.attemptId,
        fencingToken: claim.attempt.fencingToken,
        result,
      });
    } catch (error) {
      // A lease-recovery worker can durably settle the attempt between the
      // Provider return and this transaction. Its terminal result is
      // authoritative: never overwrite it and never turn the safe recovery
      // outcome into a transport error for the caller.
      const authoritative = await this.ledger.findByAttempt(claim.attempt.attemptId);
      if (!authoritative?.attempt.result) throw error;
      attempt = authoritative.attempt;
      result = authoritative.attempt.result;
    }
    await this.pending.delete(pendingId);
    try {
      await this.projectExecutionResults();
    } catch {
      // Settlement is already durable; projection will be retried later.
    }
    return {
      status: result.status,
      operationId: claim.operation.operationId,
      attemptId: attempt.attemptId,
      applyRequestId: attempt.applyRequestId,
      result,
      preview: pending.preview,
    };
  }

  private outcomeFromClaim(claim: AttemptClaim): ApplyOutcome {
    const identity: ApplyIdentity = {
      operationId: claim.operation.operationId,
      attemptId: claim.attempt.attemptId,
      applyRequestId: claim.attempt.applyRequestId,
      preview: claim.operation.preview,
    };
    if (!claim.attempt.result) return { ...identity, status: 'executing' };
    return { ...identity, status: claim.attempt.result.status, result: claim.attempt.result };
  }

  private failureResult(error: unknown, status: 'not_applied' | 'unknown'): WriteResult {
    const evidence: ExecutionEvidence = {
      kind: 'provider_exception',
      observedAt: new Date().toISOString(),
      facts: {
        name: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      },
    };
    return status === 'unknown'
      ? { status, applied: null, evidence }
      : { status, applied: false, evidence };
  }

  private async checkStaticPolicy(op: WriteOperation): Promise<void> {
    if (this.policy.protected_accounts.includes(op.accountId)) {
      await this.reject(op, `Account ${op.accountId} is protected by policy`);
    }
  }

  private async checkBudgetPolicy(op: WriteOperation, preview: WritePreview): Promise<void> {
    const pctCap = this.policy.max_budget_delta_pct;
    const absCap = this.policy.max_daily_budget_micros;
    for (const delta of preview.budgetDeltas) {
      if (absCap !== null && delta.toMicros > absCap) {
        await this.reject(
          op,
          `${delta.target}: ${delta.toMicros} micros exceeds the absolute budget cap (${absCap})`,
        );
      }
      if (pctCap !== null && delta.fromMicros !== undefined && delta.fromMicros > 0) {
        const pct = (Math.abs(delta.toMicros - delta.fromMicros) / delta.fromMicros) * 100;
        if (pct > pctCap) {
          await this.reject(
            op,
            `${delta.target}: ${pct.toFixed(1)}% change exceeds the ${pctCap}% budget-delta cap`,
          );
        }
      }
    }
  }

  private async reject(op: WriteOperation, reason: string): Promise<never> {
    await this.audit.append({
      event: 'rejected',
      provider: op.provider,
      tool: op.tool,
      accountId: op.accountId,
      summary: reason,
    });
    throw new AdportError('POLICY_VIOLATION', `Policy violation: ${reason}`, { policy: this.policy });
  }
}
