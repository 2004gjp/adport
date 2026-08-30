import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  AdportError,
  assertExecutionEvidence,
  type AttemptClaim,
  type AttemptRecord,
  type ExecutionEvidence,
  type LedgerEvent,
  type OperationLedger,
  type OperationRecord,
  type OperationState,
  type WritePermit,
  type WriteResult,
} from '@adport/core';
import { db } from '@/lib/db';
import type { TenantPrincipal } from './types';

interface OperationRow {
  operationId: string;
  pendingId: string | null;
  provider: string;
  tool: string;
  accountId: string;
  targetKey: string;
  targetKeys: string[];
  approvalHash: string;
  operationHash: string;
  operation: OperationRecord['op'];
  guard: OperationRecord['guard'];
  preview: OperationRecord['preview'];
  status: OperationRecord['status'];
  fencingVersion: number;
  currentAttemptId: string | null;
  createdAt: Date;
  expiresAt: Date;
}

interface AttemptRow {
  attemptId: string;
  operationId: string;
  applyRequestId: string;
  retryOfAttemptId: string | null;
  fencingToken: number;
  phase: AttemptRecord['phase'];
  executorState: AttemptRecord['executorState'];
  status: AttemptRecord['status'];
  leaseExpiresAt: Date;
  result: WriteResult | null;
  createdAt: Date;
  settledAt: Date | null;
}

function legacyAccountFenceKey(provider: string, accountId: string): string {
  const trimmed = accountId.trim();
  const canonical = provider === 'google'
    ? trimmed.replace(/^customers\//i, '').replace(/-/g, '')
    : provider === 'meta'
      ? trimmed.replace(/^act_/i, '')
      : trimmed;
  return `__legacy_account__:${provider}:${canonical}`;
}

function unknownFenceKeys(row: {
  provider: string;
  accountId: string;
  operation: OperationRecord['op'];
  targetKeys: string[];
}): string[] {
  return [...new Set([
    ...row.targetKeys,
    ...(!row.operation.targetKeys?.length ? [legacyAccountFenceKey(row.provider, row.accountId)] : []),
  ])];
}

function operationFromRow(row: OperationRow): OperationRecord {
  return {
    operationId: row.operationId,
    pendingId: row.pendingId ?? '',
    provider: row.provider,
    tool: row.tool,
    accountId: row.accountId,
    targetKey: row.targetKey,
    targetKeys: row.targetKeys,
    approvalHash: row.approvalHash,
    opHash: row.operationHash,
    op: row.operation,
    guard: row.guard,
    preview: row.preview,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

function attemptFromRow(row: AttemptRow): AttemptRecord {
  return {
    attemptId: row.attemptId,
    operationId: row.operationId,
    applyRequestId: row.applyRequestId,
    ...(row.retryOfAttemptId ? { retryOfAttemptId: row.retryOfAttemptId } : {}),
    fencingToken: Number(row.fencingToken),
    phase: row.phase,
    executorState: row.executorState,
    status: row.status,
    leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    ...(row.result ? { result: row.result } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(row.settledAt ? { settledAt: row.settledAt.toISOString() } : {}),
  };
}

/** Tenant-scoped hosted implementation of the same authoritative ledger contract. */
export class PostgresOperationLedger implements OperationLedger {
  constructor(private readonly principal: TenantPrincipal) {}

  async registerOperation(operation: OperationRecord): Promise<OperationRecord> {
    return db().begin(async (sql) => {
      const targetKeys = operation.targetKeys?.length ? [...new Set(operation.targetKeys)].sort() : [operation.targetKey];
      await sql`
        update public.operation_ledger set active_approval_hash=null
        where organization_id=${this.principal.organizationId}
          and active_approval_hash is not null and status in ('approved','not_applied')
          and expires_at<=${operation.createdAt}
      `;
      const rows = await sql<OperationRow[]>`
        insert into public.operation_ledger
          (operation_id, organization_id, pending_id, provider, tool, account_id, target_key, target_keys,
           approval_hash, active_approval_hash, operation_hash, operation, guard, preview,
           status, created_at, expires_at)
        values
          (${operation.operationId}, ${this.principal.organizationId}, ${operation.pendingId},
           ${operation.provider}, ${operation.tool}, ${operation.accountId}, ${operation.targetKey}, ${targetKeys},
           ${operation.approvalHash}, ${operation.approvalHash}, ${operation.opHash},
           ${sql.json(operation.op as never)}, ${sql.json(operation.guard as never)},
           ${sql.json(operation.preview as never)}, 'approved', ${operation.createdAt}, ${operation.expiresAt})
        on conflict do nothing
        returning *
      `;
      if (rows[0]) {
        await sql`
          insert into public.operation_events
            (organization_id, operation_id, event, payload, created_at)
          values (${this.principal.organizationId}, ${operation.operationId}, 'approved',
            ${sql.json({
              pendingId: operation.pendingId,
              opHash: operation.opHash,
              approvalHash: operation.approvalHash,
            })}, ${operation.createdAt})
        `;
        return operationFromRow(rows[0]);
      }
      const equivalent = await sql<OperationRow[]>`
        select * from public.operation_ledger
        where organization_id=${this.principal.organizationId}
          and active_approval_hash=${operation.approvalHash}
          and status in ('approved','executing','not_applied')
        limit 1
      `;
      if (!equivalent[0]) {
        throw new AdportError('PENDING_MISMATCH', 'operation_id is already bound to different arguments');
      }
      return operationFromRow(equivalent[0]);
    });
  }

  private async readClaim(where: 'request' | 'attempt', id: string): Promise<AttemptClaim | undefined> {
    const rows = where === 'request'
      ? await db()<Array<AttemptRow & OperationRow>>`
          select attempt.*, operation.pending_id, operation.provider, operation.tool, operation.account_id,
            operation.target_key, operation.target_keys, operation.approval_hash, operation.operation_hash, operation.operation,
            operation.guard, operation.preview,
            operation.status as operation_status, operation.fencing_version, operation.current_attempt_id,
            operation.created_at as operation_created_at, operation.expires_at
          from public.operation_attempts attempt
          join public.operation_ledger operation
            on operation.operation_id=attempt.operation_id
            and operation.organization_id=attempt.organization_id
          where attempt.organization_id=${this.principal.organizationId}
            and attempt.apply_request_id=${id}
          limit 1
        `
      : await db()<Array<AttemptRow & OperationRow>>`
          select attempt.*, operation.pending_id, operation.provider, operation.tool, operation.account_id,
            operation.target_key, operation.target_keys, operation.approval_hash, operation.operation_hash, operation.operation,
            operation.guard, operation.preview,
            operation.status as operation_status, operation.fencing_version, operation.current_attempt_id,
            operation.created_at as operation_created_at, operation.expires_at
          from public.operation_attempts attempt
          join public.operation_ledger operation
            on operation.operation_id=attempt.operation_id
            and operation.organization_id=attempt.organization_id
          where attempt.organization_id=${this.principal.organizationId}
            and attempt.attempt_id=${id}
          limit 1
        `;
    const row = rows[0] as (AttemptRow & OperationRow & { operationStatus: OperationRecord['status']; operationCreatedAt: Date }) | undefined;
    if (!row) return undefined;
    return {
      created: false,
      attempt: attemptFromRow(row),
      operation: operationFromRow({
        ...row,
        status: row.operationStatus,
        createdAt: row.operationCreatedAt,
      }),
    };
  }

  findByApplyRequest(applyRequestId: string): Promise<AttemptClaim | undefined> {
    return this.readClaim('request', applyRequestId);
  }

  async findByOperation(operationId: string): Promise<OperationState | undefined> {
    const operations = await db()<OperationRow[]>`
      select * from public.operation_ledger
      where organization_id=${this.principal.organizationId} and operation_id=${operationId}
      limit 1
    `;
    const operation = operations[0];
    if (!operation) return undefined;
    if (!operation.currentAttemptId) return { operation: operationFromRow(operation) };
    const attempts = await db()<AttemptRow[]>`
      select * from public.operation_attempts
      where organization_id=${this.principal.organizationId} and attempt_id=${operation.currentAttemptId}
      limit 1
    `;
    return {
      operation: operationFromRow(operation),
      ...(attempts[0] ? { attempt: attemptFromRow(attempts[0]) } : {}),
    };
  }

  findByAttempt(attemptId: string): Promise<AttemptClaim | undefined> {
    return this.readClaim('attempt', attemptId);
  }

  async claimAttempt(input: {
    operationId: string;
    applyRequestId: string;
    retryOfAttemptId?: string;
    now?: Date;
    leaseTtlMs?: number;
  }): Promise<AttemptClaim> {
    return db().begin(async (sql) => {
      // An absent unique-key row cannot be locked. Serialize creation by the
      // tenant/request identity so concurrent network replays observe the
      // first attempt instead of racing into a unique-constraint failure.
      await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        this.principal.organizationId,
        input.applyRequestId,
      ])}, 0))`;
      const duplicates = await sql<AttemptRow[]>`
        select * from public.operation_attempts
        where organization_id=${this.principal.organizationId} and apply_request_id=${input.applyRequestId}
        limit 1
      `;
      if (duplicates[0]) {
        if (
          duplicates[0].operationId !== input.operationId ||
          (duplicates[0].retryOfAttemptId ?? undefined) !== input.retryOfAttemptId
        ) {
          throw new AdportError(
            'PENDING_MISMATCH',
            'apply_request_id is already bound to a different operation or retry request',
          );
        }
        const operationRows = await sql<OperationRow[]>`
          select * from public.operation_ledger
          where organization_id=${this.principal.organizationId} and operation_id=${duplicates[0].operationId}
        `;
        return {
          created: false,
          operation: operationFromRow(operationRows[0]!),
          attempt: attemptFromRow(duplicates[0]),
        };
      }
      const operationRows = await sql<OperationRow[]>`
        select * from public.operation_ledger
        where organization_id=${this.principal.organizationId} and operation_id=${input.operationId}
        for update
      `;
      const operation = operationRows[0];
      if (!operation) throw new AdportError('PENDING_NOT_FOUND', `Operation not found: ${input.operationId}`);
      await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        this.principal.organizationId,
        'legacy-account',
        legacyAccountFenceKey(operation.provider, operation.accountId),
      ])}, 0))`;
      for (const targetKey of [...operation.targetKeys].sort()) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
          this.principal.organizationId,
          'target',
          targetKey,
        ])}, 0))`;
      }
      const now = input.now ?? new Date();
      if (operation.expiresAt <= now) {
        throw new AdportError('PENDING_EXPIRED', `Operation ${input.operationId} approval has expired.`);
      }
      const fences = await sql<Array<{ targetKey: string }>>`
        select target_key from public.operation_target_fences
        where organization_id=${this.principal.organizationId}
          and (target_key=any(${operation.targetKeys})
            or target_key=${legacyAccountFenceKey(operation.provider, operation.accountId)})
      `;
      if (fences.length) {
        throw new AdportError('POLICY_VIOLATION', 'Target is isolated after an UNKNOWN result; reconcile it first.');
      }
      const targetOwners = await sql<Array<{ operationId: string }>>`
        select operation_id from public.operation_ledger
        where organization_id=${this.principal.organizationId}
          and (target_keys && ${operation.targetKeys}
            or ((${!operation.operation.targetKeys?.length} or not (operation ? 'targetKeys')) and
              '__legacy_account__:' || provider || ':' ||
                case
                  when provider='google' then replace(regexp_replace(account_id, '^customers/', '', 'i'), '-', '')
                  when provider='meta' then regexp_replace(account_id, '^act_', '', 'i')
                  else btrim(account_id)
                end = ${legacyAccountFenceKey(operation.provider, operation.accountId)}))
          and operation_id<>${input.operationId}
          and status='executing'
        limit 1
      `;
      if (targetOwners.length) {
        throw new AdportError('POLICY_VIOLATION', 'Another operation for this target is already executing.');
      }
      if (operation.status === 'approved' && input.retryOfAttemptId) {
        throw new AdportError('PENDING_MISMATCH', 'A first attempt cannot declare retry_of_attempt_id');
      }
      if (operation.status === 'not_applied') {
        if (!input.retryOfAttemptId) {
          throw new AdportError('PENDING_MISMATCH', 'Retry requires retry_of_attempt_id and a new apply_request_id');
        }
        const previousRows = await sql<Array<AttemptRow & { crossedWriteBoundary: boolean }>>`
          select attempt.*, exists(
            select 1 from public.operation_write_permits permit where permit.attempt_id=attempt.attempt_id
          ) as crossed_write_boundary
          from public.operation_attempts attempt
          where attempt.organization_id=${this.principal.organizationId}
            and attempt.attempt_id=${input.retryOfAttemptId} and attempt.operation_id=${input.operationId}
        `;
        const previous = previousRows[0];
        if (
          !previous || previous.status !== 'not_applied' || previous.phase !== 'settled' ||
          !['exited', 'isolated'].includes(previous.executorState) || previous.crossedWriteBoundary ||
          operation.currentAttemptId !== input.retryOfAttemptId
        ) {
          throw new AdportError('PENDING_MISMATCH', 'Retry proof or executor isolation is insufficient.');
        }
      } else if (operation.status !== 'approved') {
        throw new AdportError('PENDING_MISMATCH', `Operation ${input.operationId} is already ${operation.status}`);
      }

      const attemptId = randomUUID();
      const fencingToken = Number(operation.fencingVersion) + 1;
      const leaseExpiresAt = new Date(now.getTime() + (input.leaseTtlMs ?? 5 * 60_000));
      const attempts = await sql<AttemptRow[]>`
        insert into public.operation_attempts
          (attempt_id,organization_id,operation_id,apply_request_id,retry_of_attempt_id,fencing_token,
           phase,executor_state,status,lease_expires_at,created_at)
        values (${attemptId},${this.principal.organizationId},${input.operationId},${input.applyRequestId},
          ${input.retryOfAttemptId ?? null},${fencingToken},'claimed','active','executing',${leaseExpiresAt},${now})
        returning *
      `;
      const updated = await sql<OperationRow[]>`
        update public.operation_ledger set status='executing',fencing_version=${fencingToken},
          current_attempt_id=${attemptId}
        where organization_id=${this.principal.organizationId} and operation_id=${input.operationId}
          and status in ('approved','not_applied')
        returning *
      `;
      await sql`
        insert into public.operation_events
          (organization_id,operation_id,attempt_id,apply_request_id,event,payload,created_at)
        values (${this.principal.organizationId},${input.operationId},${attemptId},${input.applyRequestId},
          'attempt_claimed',${sql.json({ fencingToken })},${now})
      `;
      return { created: true, operation: operationFromRow(updated[0]!), attempt: attemptFromRow(attempts[0]!) };
    });
  }

  async renewAttemptLease(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    leaseTtlMs?: number;
    now?: Date;
  }): Promise<AttemptRecord> {
    const now = input.now ?? new Date();
    const rows = await db()<AttemptRow[]>`
      update public.operation_attempts attempt
      set lease_expires_at=${new Date(now.getTime() + (input.leaseTtlMs ?? 5 * 60_000))}
      from public.operation_ledger operation
      where attempt.organization_id=${this.principal.organizationId}
        and attempt.attempt_id=${input.attemptId} and attempt.operation_id=${input.operationId}
        and attempt.fencing_token=${input.fencingToken} and attempt.status='executing'
        and attempt.executor_state='active' and operation.operation_id=attempt.operation_id
        and operation.current_attempt_id=attempt.attempt_id
        and operation.fencing_version=attempt.fencing_token and operation.status='executing'
      returning attempt.*
    `;
    if (!rows[0]) throw new AdportError('POLICY_VIOLATION', 'Cannot renew an inactive or stale attempt lease');
    return attemptFromRow(rows[0]);
  }

  async issueWritePermit(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    evidence: ExecutionEvidence;
    now?: Date;
  }): Promise<WritePermit> {
    assertExecutionEvidence(input.evidence);
    return db().begin(async (sql) => {
      // Lock and validate the active attempt before replaying an existing
      // permit. Once recovery or settlement fences an executor, an old permit
      // must never become usable again.
      const now = input.now ?? new Date();
      const rows = await sql<Array<AttemptRow & {
        operationStatus: string;
        operationFencingVersion: number;
        currentAttemptId: string;
        provider: string;
        accountId: string;
        operation: OperationRecord['op'];
        targetKey: string;
        targetKeys: string[];
      }>>`
        select attempt.*, operation.status as operation_status,
          operation.fencing_version as operation_fencing_version, operation.current_attempt_id,
          operation.provider, operation.account_id, operation.operation, operation.target_key, operation.target_keys
        from public.operation_attempts attempt
        join public.operation_ledger operation
          on operation.operation_id=attempt.operation_id
          and operation.organization_id=attempt.organization_id
        where attempt.organization_id=${this.principal.organizationId}
          and attempt.attempt_id=${input.attemptId} and attempt.operation_id=${input.operationId}
        for update
      `;
      const row = rows[0];
      if (
        !row || row.status !== 'executing' || row.executorState !== 'active' ||
        row.operationStatus !== 'executing' || row.currentAttemptId !== input.attemptId ||
        Number(row.fencingToken) !== input.fencingToken ||
        Number(row.operationFencingVersion) !== input.fencingToken || row.leaseExpiresAt <= now
      ) {
        throw new AdportError('POLICY_VIOLATION', 'Write permit rejected for inactive, expired or stale attempt');
      }
      await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        this.principal.organizationId,
        'legacy-account',
        legacyAccountFenceKey(row.provider, row.accountId),
      ])}, 0))`;
      for (const targetKey of [...row.targetKeys].sort()) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
          this.principal.organizationId,
          'target',
          targetKey,
        ])}, 0))`;
      }
      const targetOwners = await sql<Array<{ operationId: string }>>`
        select operation_id from public.operation_ledger
        where organization_id=${this.principal.organizationId}
          and (target_keys && ${row.targetKeys}
            or ((${!row.operation.targetKeys?.length} or not (operation ? 'targetKeys')) and
              '__legacy_account__:' || provider || ':' ||
                case
                  when provider='google' then replace(regexp_replace(account_id, '^customers/', '', 'i'), '-', '')
                  when provider='meta' then regexp_replace(account_id, '^act_', '', 'i')
                  else btrim(account_id)
                end = ${legacyAccountFenceKey(row.provider, row.accountId)}))
          and operation_id<>${input.operationId}
          and status='executing'
        limit 1
      `;
      if (targetOwners.length) {
        throw new AdportError('POLICY_VIOLATION', 'Write permit rejected because another operation owns the target');
      }
      const existing = await sql<Array<{
        permitId: string;
        operationId: string;
        fencingToken: number;
        issuedAt: Date;
      }>>`
        select permit.permit_id,attempt.operation_id,permit.fencing_token,permit.issued_at
        from public.operation_write_permits permit
        join public.operation_attempts attempt
          on attempt.attempt_id=permit.attempt_id
          and attempt.organization_id=permit.organization_id
        where permit.organization_id=${this.principal.organizationId} and permit.attempt_id=${input.attemptId}
      `;
      if (existing[0]) {
        if (
          existing[0].operationId !== input.operationId ||
          Number(existing[0].fencingToken) !== input.fencingToken
        ) {
          throw new AdportError('POLICY_VIOLATION', 'Write permit is bound to a different operation or fencing token');
        }
        return {
          permitId: existing[0].permitId,
          operationId: input.operationId,
          attemptId: input.attemptId,
          fencingToken: input.fencingToken,
          issuedAt: existing[0].issuedAt.toISOString(),
        };
      }
      const permitId = randomUUID();
      await sql`
        insert into public.operation_write_permits
          (attempt_id,organization_id,permit_id,fencing_token,evidence,issued_at)
        values (${input.attemptId},${this.principal.organizationId},${permitId},${input.fencingToken},
          ${sql.json(input.evidence as never)},${now})
      `;
      await sql`update public.operation_attempts set phase='write_intent' where attempt_id=${input.attemptId}`;
      await sql`
        insert into public.operation_events
          (organization_id,operation_id,attempt_id,apply_request_id,event,payload,created_at)
        values (${this.principal.organizationId},${input.operationId},${input.attemptId},${row.applyRequestId},
          'write_intent',${sql.json({ permitId, fencingToken: input.fencingToken, evidence: input.evidence } as never)},${now})
      `;
      return { permitId, operationId: input.operationId, attemptId: input.attemptId, fencingToken: input.fencingToken, issuedAt: now.toISOString() };
    });
  }

  async settleAttempt(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    result: WriteResult;
    now?: Date;
  }): Promise<AttemptRecord> {
    assertExecutionEvidence(input.result.evidence);
    return db().begin(async (sql) => {
      const rows = await sql<Array<AttemptRow & {
        operationFencingVersion: number;
        currentAttemptId: string;
        provider: string;
        accountId: string;
        operation: OperationRecord['op'];
        targetKey: string;
        targetKeys: string[];
      }>>`
        select attempt.*, operation.fencing_version as operation_fencing_version,
          operation.current_attempt_id, operation.provider, operation.account_id, operation.operation,
          operation.target_key, operation.target_keys
        from public.operation_attempts attempt
        join public.operation_ledger operation
          on operation.operation_id=attempt.operation_id
          and operation.organization_id=attempt.organization_id
        where attempt.organization_id=${this.principal.organizationId}
          and attempt.attempt_id=${input.attemptId} and attempt.operation_id=${input.operationId}
        for update
      `;
      const row = rows[0];
      if (!row) throw new AdportError('PENDING_NOT_FOUND', `Attempt not found: ${input.attemptId}`);
      if (row.status !== 'executing') {
        if (JSON.stringify(row.result) !== JSON.stringify(input.result)) {
          throw new AdportError('PENDING_MISMATCH', 'Attempt already has a different terminal result');
        }
        return attemptFromRow(row);
      }
      if (
        row.currentAttemptId !== input.attemptId || Number(row.fencingToken) !== input.fencingToken ||
        Number(row.operationFencingVersion) !== input.fencingToken
      ) {
        throw new AdportError('POLICY_VIOLATION', 'Stale attempt cannot settle the current operation');
      }
      const now = input.now ?? new Date();
      const attempts = await sql<AttemptRow[]>`
        update public.operation_attempts set phase='settled',executor_state='exited',status=${input.result.status},
          result=${sql.json(input.result as never)},settled_at=${now}
        where attempt_id=${input.attemptId} and status='executing'
        returning *
      `;
      await sql`
        update public.operation_ledger set status=${input.result.status},
          active_approval_hash=case when ${input.result.status}='not_applied'
            then active_approval_hash else null end
        where organization_id=${this.principal.organizationId} and operation_id=${input.operationId}
          and current_attempt_id=${input.attemptId}
      `;
      if (input.result.status === 'unknown') {
        for (const targetKey of unknownFenceKeys(row)) {
          await sql`
            insert into public.operation_target_fences
              (organization_id,target_key,operation_id,attempt_id,reason,created_at)
            values (${this.principal.organizationId},${targetKey},${input.operationId},${input.attemptId},'unknown',${now})
            on conflict (organization_id,target_key) do nothing
          `;
        }
      }
      await sql`
        insert into public.operation_events
          (organization_id,operation_id,attempt_id,apply_request_id,event,payload,created_at)
        values (${this.principal.organizationId},${input.operationId},${input.attemptId},${row.applyRequestId},
          'execution_result',${sql.json(input.result as never)},${now})
      `;
      return attemptFromRow(attempts[0]!);
    });
  }

  async hasWriteIntent(attemptId: string): Promise<boolean> {
    const rows = await db()<Array<{ attemptId: string }>>`
      select attempt_id from public.operation_write_permits
      where organization_id=${this.principal.organizationId} and attempt_id=${attemptId}
    `;
    return rows.length > 0;
  }

  async listPendingAuditExports(): Promise<AttemptClaim[]> {
    const rows = await db()<Array<AttemptRow & OperationRow & {
      operationStatus: OperationRecord['status'];
      operationCreatedAt: Date;
    }>>`
      select attempt.*, operation.pending_id, operation.provider, operation.tool, operation.account_id,
        operation.target_key, operation.target_keys, operation.approval_hash, operation.operation_hash, operation.operation,
        operation.guard, operation.preview, operation.status as operation_status,
        operation.fencing_version, operation.current_attempt_id,
        operation.created_at as operation_created_at, operation.expires_at
      from public.operation_attempts attempt
      join public.operation_ledger operation
        on operation.operation_id=attempt.operation_id
        and operation.organization_id=attempt.organization_id
      where attempt.organization_id=${this.principal.organizationId}
        and attempt.status<>'executing' and attempt.result is not null
        and not exists (
          select 1 from public.operation_events exported
          where exported.organization_id=attempt.organization_id
            and exported.attempt_id=attempt.attempt_id and exported.event='audit_exported'
        )
      order by attempt.created_at
    `;
    return rows.map((row) => ({
      created: false,
      attempt: attemptFromRow(row),
      operation: operationFromRow({
        ...row,
        status: row.operationStatus,
        createdAt: row.operationCreatedAt,
      }),
    }));
  }

  async markAuditExported(operationId: string, attemptId: string, now = new Date()): Promise<void> {
    await db().begin(async (sql) => {
      const attempts = await sql<Array<{ applyRequestId: string }>>`
        select apply_request_id from public.operation_attempts
        where organization_id=${this.principal.organizationId}
          and operation_id=${operationId} and attempt_id=${attemptId}
      `;
      if (!attempts[0]) throw new AdportError('PENDING_NOT_FOUND', `Attempt not found: ${attemptId}`);
      await sql`
        insert into public.operation_events
          (organization_id,operation_id,attempt_id,apply_request_id,event,payload,created_at)
        select ${this.principal.organizationId},${operationId},${attemptId},${attempts[0].applyRequestId},
          'audit_exported','{}'::jsonb,${now}
        where not exists (
          select 1 from public.operation_events
          where organization_id=${this.principal.organizationId}
            and attempt_id=${attemptId} and event='audit_exported'
        )
        on conflict do nothing
      `;
    });
  }

  async recoverExpiredAttempts(now = new Date()): Promise<AttemptRecord[]> {
    return db().begin(async (sql) => {
      const rows = await sql<Array<AttemptRow & {
        provider: string;
        accountId: string;
        operation: OperationRecord['op'];
        targetKey: string;
        targetKeys: string[];
        crossedWriteBoundary: boolean;
      }>>`
        select attempt.*, operation.provider, operation.account_id, operation.operation,
          operation.target_key, operation.target_keys, exists(
          select 1 from public.operation_write_permits permit where permit.attempt_id=attempt.attempt_id
        ) as crossed_write_boundary
        from public.operation_attempts attempt
        join public.operation_ledger operation
          on operation.operation_id=attempt.operation_id
          and operation.organization_id=attempt.organization_id
        where attempt.organization_id=${this.principal.organizationId}
          and attempt.status='executing' and attempt.executor_state='active'
          and attempt.lease_expires_at<=${now}
        for update
      `;
      const recovered: AttemptRecord[] = [];
      for (const row of rows) {
        const status = row.crossedWriteBoundary ? 'unknown' : 'not_applied';
        const evidence = {
          kind: 'control_plane_recovery',
          observedAt: now.toISOString(),
          facts: { previousPhase: row.phase, leaseExpiredAt: row.leaseExpiresAt.toISOString(), oldExecutorIsolated: true },
        };
        const result: WriteResult = status === 'unknown'
          ? { status, applied: null, evidence }
          : { status, applied: false, evidence };
        const updated = await sql<AttemptRow[]>`
          update public.operation_attempts
          set phase='settled',executor_state='isolated',status=${status},result=${sql.json(result as never)},settled_at=${now}
          where attempt_id=${row.attemptId} and status='executing'
          returning *
        `;
        await sql`
          update public.operation_ledger set status=${status},fencing_version=fencing_version+1,
            active_approval_hash=case when ${status}='not_applied'
              then active_approval_hash else null end
          where organization_id=${this.principal.organizationId} and operation_id=${row.operationId}
            and current_attempt_id=${row.attemptId} and status='executing'
        `;
        if (status === 'unknown') {
          for (const targetKey of unknownFenceKeys(row)) {
            await sql`
              insert into public.operation_target_fences
                (organization_id,target_key,operation_id,attempt_id,reason,created_at)
              values (${this.principal.organizationId},${targetKey},${row.operationId},${row.attemptId},'unknown',${now})
              on conflict (organization_id,target_key) do nothing
            `;
          }
        }
        await sql`
          insert into public.operation_events
            (organization_id,operation_id,attempt_id,apply_request_id,event,payload,created_at)
          values (${this.principal.organizationId},${row.operationId},${row.attemptId},${row.applyRequestId},
            'attempt_recovered',${sql.json(result as never)},${now})
        `;
        recovered.push(attemptFromRow(updated[0]!));
      }
      return recovered;
    });
  }

  async listEvents(operationId: string): Promise<LedgerEvent[]> {
    const rows = await db()<Array<{
      eventId: number;
      operationId: string;
      attemptId: string | null;
      applyRequestId: string | null;
      event: string;
      payload: unknown;
      createdAt: Date;
    }>>`
      select * from public.operation_events
      where organization_id=${this.principal.organizationId} and operation_id=${operationId}
      order by event_id
    `;
    return rows.map((row) => ({
      eventId: Number(row.eventId),
      operationId: row.operationId,
      ...(row.attemptId ? { attemptId: row.attemptId } : {}),
      ...(row.applyRequestId ? { applyRequestId: row.applyRequestId } : {}),
      event: row.event,
      payload: row.payload,
      createdAt: row.createdAt.toISOString(),
    }));
  }
}
