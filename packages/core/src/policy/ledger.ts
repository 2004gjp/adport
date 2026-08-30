import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncHandle } from 'node:sqlite';
import { AdportError } from '../errors.js';
import { adportHome } from '../paths.js';
import type {
  ExecutionEvidence,
  ExecutionStatus,
  WriteGuard,
  WriteOperation,
  WritePermit,
  WritePreview,
  WriteResult,
} from '../provider.js';
import { assertExecutionEvidence } from '../provider.js';

export type AttemptPhase = 'claimed' | 'write_intent' | 'settled';
export type ExecutorState = 'active' | 'exited' | 'isolated';

export interface OperationRecord {
  operationId: string;
  pendingId: string;
  provider: string;
  tool: string;
  accountId: string;
  targetKey: string;
  targetKeys?: string[];
  approvalHash: string;
  opHash: string;
  op: WriteOperation;
  guard: WriteGuard;
  preview: WritePreview;
  status: 'approved' | 'executing' | ExecutionStatus;
  createdAt: string;
  expiresAt: string;
}

export interface AttemptRecord {
  attemptId: string;
  operationId: string;
  applyRequestId: string;
  retryOfAttemptId?: string;
  fencingToken: number;
  phase: AttemptPhase;
  executorState: ExecutorState;
  status: 'executing' | ExecutionStatus;
  leaseExpiresAt: string;
  result?: WriteResult;
  createdAt: string;
  settledAt?: string;
}

export interface AttemptClaim {
  created: boolean;
  operation: OperationRecord;
  attempt: AttemptRecord;
}

export interface OperationState {
  operation: OperationRecord;
  attempt?: AttemptRecord;
}

export interface LedgerEvent {
  eventId: number;
  operationId: string;
  attemptId?: string;
  applyRequestId?: string;
  event: string;
  payload: unknown;
  createdAt: string;
}

export interface OperationLedger {
  registerOperation(operation: OperationRecord): Promise<OperationRecord>;
  findByOperation(operationId: string): Promise<OperationState | undefined>;
  findByApplyRequest(applyRequestId: string): Promise<AttemptClaim | undefined>;
  findByAttempt(attemptId: string): Promise<AttemptClaim | undefined>;
  claimAttempt(input: {
    operationId: string;
    applyRequestId: string;
    retryOfAttemptId?: string;
    now?: Date;
    leaseTtlMs?: number;
  }): Promise<AttemptClaim>;
  renewAttemptLease(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    leaseTtlMs?: number;
    now?: Date;
  }): Promise<AttemptRecord>;
  recoverExpiredAttempts(now?: Date): Promise<AttemptRecord[]>;
  listPendingAuditExports(): Promise<AttemptClaim[]>;
  markAuditExported(operationId: string, attemptId: string, now?: Date): Promise<void>;
  listEvents(operationId: string): Promise<LedgerEvent[]>;
  issueWritePermit(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    evidence: ExecutionEvidence;
    now?: Date;
  }): Promise<WritePermit>;
  settleAttempt(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    result: WriteResult;
    now?: Date;
  }): Promise<AttemptRecord>;
  hasWriteIntent(attemptId: string): Promise<boolean>;
}

type SqlRow = Record<string, unknown>;

function canonicalLegacyAccountId(provider: string, accountId: string): string {
  const trimmed = accountId.trim();
  if (provider === 'google') return trimmed.replace(/^customers\//i, '').replace(/-/g, '');
  if (provider === 'meta') return trimmed.replace(/^act_/i, '');
  return trimmed;
}

function legacyAccountFenceKey(provider: string, accountId: string): string {
  return `__legacy_account__:${provider}:${canonicalLegacyAccountId(provider, accountId)}`;
}

function hasLegacyAccountConflict(
  db: DatabaseSyncHandle,
  operation: Pick<OperationRecord, 'operationId' | 'provider' | 'accountId' | 'op'>,
): boolean {
  const owners = db.prepare(`SELECT operation_id,provider,account_id,op_json FROM operations
    WHERE operation_id<>? AND status='executing'`).all(
    operation.operationId,
  ) as SqlRow[];
  const accountFence = legacyAccountFenceKey(operation.provider, operation.accountId);
  const candidateIsLegacy = !operation.op.targetKeys?.length;
  return owners.some((owner) => {
    if (legacyAccountFenceKey(String(owner.provider), String(owner.account_id)) !== accountFence) return false;
    const ownerOp = parse<WriteOperation>(owner.op_json);
    return candidateIsLegacy || !ownerOp.targetKeys?.length;
  });
}

function parse<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function targetKeysFromRow(row: SqlRow): string[] {
  const parsed = row.target_keys_json ? parse<string[]>(row.target_keys_json) : [];
  return parsed.length ? parsed : [String(row.target_key)];
}

function unknownFenceKeysFromRow(row: SqlRow): string[] {
  const keys = targetKeysFromRow(row);
  const operation = parse<WriteOperation>(row.op_json);
  if (!operation.targetKeys?.length) {
    keys.push(legacyAccountFenceKey(String(row.provider), String(row.account_id)));
  }
  return [...new Set(keys)];
}

function operationFromRow(row: SqlRow): OperationRecord {
  const targetKey = String(row.target_key);
  return {
    operationId: String(row.operation_id),
    pendingId: String(row.pending_id),
    provider: String(row.provider),
    tool: String(row.tool),
    accountId: String(row.account_id),
    targetKey,
    targetKeys: targetKeysFromRow(row),
    approvalHash: String(row.approval_hash),
    opHash: String(row.op_hash),
    op: parse<WriteOperation>(row.op_json),
    guard: parse<WriteGuard>(row.guard_json),
    preview: parse<WritePreview>(row.preview_json),
    status: String(row.status) as OperationRecord['status'],
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
  };
}

function attemptFromRow(row: SqlRow): AttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    operationId: String(row.operation_id),
    applyRequestId: String(row.apply_request_id),
    ...(row.retry_of_attempt_id ? { retryOfAttemptId: String(row.retry_of_attempt_id) } : {}),
    fencingToken: Number(row.fencing_token),
    phase: String(row.phase) as AttemptPhase,
    executorState: String(row.executor_state) as ExecutorState,
    status: String(row.status) as AttemptRecord['status'],
    leaseExpiresAt: String(row.lease_expires_at),
    ...(row.result_json ? { result: parse<WriteResult>(row.result_json) } : {}),
    createdAt: String(row.created_at),
    ...(row.settled_at ? { settledAt: String(row.settled_at) } : {}),
  };
}

/**
 * Authoritative local operation ledger. Every mutating transition is enclosed
 * in `BEGIN IMMEDIATE`; JSONL audit is only an export/read model.
 */
export class SqliteOperationLedger implements OperationLedger {
  constructor(private readonly filename: string = path.join(adportHome(), 'operations.sqlite')) {}

  private open(): DatabaseSyncHandle {
    // Keep node:sqlite lazy: hosted runtimes inject a Postgres ledger and must
    // be able to import @adport/core without evaluating the native local store.
    // require also prevents esbuild from rewriting node:sqlite to bare sqlite.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    mkdirSync(path.dirname(path.resolve(this.filename)), { recursive: true });
    const db = new DatabaseSync(this.filename);
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        pending_id TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        tool TEXT NOT NULL,
        account_id TEXT NOT NULL,
        target_key TEXT NOT NULL,
        target_keys_json TEXT NOT NULL DEFAULT '[]',
        approval_hash TEXT NOT NULL,
        active_approval_hash TEXT,
        op_hash TEXT NOT NULL,
        op_json TEXT NOT NULL,
        guard_json TEXT NOT NULL,
        preview_json TEXT NOT NULL,
        status TEXT NOT NULL,
        fencing_version INTEGER NOT NULL DEFAULT 0,
        current_attempt_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL REFERENCES operations(operation_id),
        apply_request_id TEXT NOT NULL UNIQUE,
        retry_of_attempt_id TEXT,
        fencing_token INTEGER NOT NULL,
        phase TEXT NOT NULL,
        executor_state TEXT NOT NULL,
        status TEXT NOT NULL,
        lease_expires_at TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT
      );
      CREATE TABLE IF NOT EXISTS write_permits (
        attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
        permit_id TEXT NOT NULL UNIQUE,
        fencing_token INTEGER NOT NULL,
        evidence_json TEXT NOT NULL,
        issued_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS target_fences (
        target_key TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ledger_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL,
        attempt_id TEXT,
        apply_request_id TEXT,
        event TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    const operationColumns = (db.prepare('PRAGMA table_info(operations)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    if (!operationColumns.includes('approval_hash')) {
      db.exec('ALTER TABLE operations ADD COLUMN approval_hash TEXT');
      db.exec('UPDATE operations SET approval_hash=op_hash WHERE approval_hash IS NULL');
    }
    if (!operationColumns.includes('active_approval_hash')) {
      db.exec('ALTER TABLE operations ADD COLUMN active_approval_hash TEXT');
      db.exec("UPDATE operations SET active_approval_hash=approval_hash WHERE status IN ('approved','executing','not_applied')");
    }
    if (!operationColumns.includes('guard_json')) {
      db.exec('ALTER TABLE operations ADD COLUMN guard_json TEXT');
      db.exec(`UPDATE operations SET guard_json='{"forcePausedCreation":false}' WHERE guard_json IS NULL`);
    }
    if (!operationColumns.includes('target_keys_json')) {
      db.exec("ALTER TABLE operations ADD COLUMN target_keys_json TEXT NOT NULL DEFAULT '[]'");
      db.exec('UPDATE operations SET target_keys_json=json_array(target_key)');
    }
    // Pre-multi-target UNKNOWN rows cannot be mapped safely across renamed tools
    // or batch/singleton shapes. Quarantine only their provider/account until a
    // human reconciliation clears the legacy fence.
    const legacyFences = db.prepare(`SELECT DISTINCT operations.provider, operations.account_id,
        target_fences.operation_id, target_fences.attempt_id, target_fences.reason, target_fences.created_at
      FROM target_fences JOIN operations USING(operation_id)
      WHERE json_type(operations.op_json, '$.targetKeys') IS NULL`).all() as SqlRow[];
    const insertLegacyFence = db.prepare(`INSERT OR IGNORE INTO target_fences
      (target_key,operation_id,attempt_id,reason,created_at) VALUES (?,?,?,?,?)`);
    for (const fence of legacyFences) {
      insertLegacyFence.run(
        legacyAccountFenceKey(String(fence.provider), String(fence.account_id)),
        String(fence.operation_id),
        String(fence.attempt_id),
        String(fence.reason),
        String(fence.created_at),
      );
    }
    db.exec(`UPDATE operations AS candidate SET active_approval_hash=NULL
      WHERE active_approval_hash IS NOT NULL AND EXISTS (
        SELECT 1 FROM operations AS retained
        WHERE retained.active_approval_hash=candidate.active_approval_hash
          AND (retained.created_at<candidate.created_at OR
            (retained.created_at=candidate.created_at AND retained.operation_id<candidate.operation_id))
      )`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS operations_active_approval_idx ON operations(active_approval_hash)');
    const attemptColumns = (db.prepare('PRAGMA table_info(attempts)').all() as Array<{ name: string }>).map(
      (column) => column.name,
    );
    if (!attemptColumns.includes('lease_expires_at')) {
      db.exec("ALTER TABLE attempts ADD COLUMN lease_expires_at TEXT");
      // Existing active rows predate leasing. Expire them so recovery fences
      // the old executor before any retry can be admitted.
      db.exec("UPDATE attempts SET lease_expires_at='1970-01-01T00:00:00.000Z' WHERE lease_expires_at IS NULL");
    }
    db.exec('CREATE INDEX IF NOT EXISTS attempts_expiry_idx ON attempts(status, executor_state, lease_expires_at)');
    return db;
  }

  private transaction<T>(fn: (db: DatabaseSyncHandle) => T): T {
    const db = this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn(db);
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    } finally {
      db.close();
    }
  }

  private read<T>(fn: (db: DatabaseSyncHandle) => T): T {
    const db = this.open();
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  async registerOperation(operation: OperationRecord): Promise<OperationRecord> {
    return this.transaction((db) => {
      const targetKeys = operation.targetKeys?.length ? [...new Set(operation.targetKeys)].sort() : [operation.targetKey];
      const existing = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(operation.operationId) as
        | SqlRow
        | undefined;
      if (existing) {
        if (
          String(existing.op_hash) !== operation.opHash ||
          String(existing.approval_hash) !== operation.approvalHash
        ) {
          throw new AdportError('PENDING_MISMATCH', 'operation_id is already bound to different arguments');
        }
        return operationFromRow(existing);
      }
      db.prepare(`UPDATE operations SET active_approval_hash=NULL
        WHERE active_approval_hash IS NOT NULL AND status IN ('approved','not_applied') AND expires_at<=?`).run(
        operation.createdAt,
      );
      const equivalent = db.prepare(`SELECT * FROM operations
        WHERE active_approval_hash=? AND status IN ('approved','executing','not_applied')`).get(
        operation.approvalHash,
      ) as SqlRow | undefined;
      if (equivalent) return operationFromRow(equivalent);
      db.prepare(`
        INSERT INTO operations(operation_id,pending_id,provider,tool,account_id,target_key,target_keys_json,approval_hash,
          active_approval_hash,op_hash,op_json,guard_json,preview_json,status,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?)
      `).run(
        operation.operationId,
        operation.pendingId,
        operation.provider,
        operation.tool,
        operation.accountId,
        operation.targetKey,
        JSON.stringify(targetKeys),
        operation.approvalHash,
        operation.approvalHash,
        operation.opHash,
        JSON.stringify(operation.op),
        JSON.stringify(operation.guard),
        JSON.stringify(operation.preview),
        operation.createdAt,
        operation.expiresAt,
      );
      db.prepare(`INSERT INTO ledger_events(operation_id,event,payload_json,created_at)
        VALUES (?,'approved',?,?)`).run(
        operation.operationId,
        JSON.stringify({
          pendingId: operation.pendingId,
          opHash: operation.opHash,
          approvalHash: operation.approvalHash,
        }),
        operation.createdAt,
      );
      return { ...operation, targetKeys };
    });
  }

  async findByApplyRequest(applyRequestId: string): Promise<AttemptClaim | undefined> {
    return this.read((db) => {
      const attemptRow = db.prepare('SELECT * FROM attempts WHERE apply_request_id=?').get(applyRequestId) as
        | SqlRow
        | undefined;
      if (!attemptRow) return undefined;
      const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(
        String(attemptRow.operation_id),
      ) as SqlRow;
      return { created: false, operation: operationFromRow(operationRow), attempt: attemptFromRow(attemptRow) };
    });
  }

  async findByOperation(operationId: string): Promise<OperationState | undefined> {
    return this.read((db) => {
      const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(operationId) as
        | SqlRow
        | undefined;
      if (!operationRow) return undefined;
      const attemptRow = operationRow.current_attempt_id
        ? db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(String(operationRow.current_attempt_id)) as
            | SqlRow
            | undefined
        : undefined;
      return {
        operation: operationFromRow(operationRow),
        ...(attemptRow ? { attempt: attemptFromRow(attemptRow) } : {}),
      };
    });
  }

  async findByAttempt(attemptId: string): Promise<AttemptClaim | undefined> {
    return this.read((db) => {
      const attemptRow = db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(attemptId) as
        | SqlRow
        | undefined;
      if (!attemptRow) return undefined;
      const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(
        String(attemptRow.operation_id),
      ) as SqlRow;
      return { created: false, operation: operationFromRow(operationRow), attempt: attemptFromRow(attemptRow) };
    });
  }

  async claimAttempt(input: {
    operationId: string;
    applyRequestId: string;
    retryOfAttemptId?: string;
    now?: Date;
    leaseTtlMs?: number;
  }): Promise<AttemptClaim> {
    return this.transaction((db) => {
      const duplicate = db.prepare('SELECT * FROM attempts WHERE apply_request_id=?').get(input.applyRequestId) as
        | SqlRow
        | undefined;
      if (duplicate) {
        const boundRetry = duplicate.retry_of_attempt_id ? String(duplicate.retry_of_attempt_id) : undefined;
        if (String(duplicate.operation_id) !== input.operationId || boundRetry !== input.retryOfAttemptId) {
          throw new AdportError(
            'PENDING_MISMATCH',
            'apply_request_id is already bound to a different operation or retry request',
          );
        }
        const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(
          String(duplicate.operation_id),
        ) as SqlRow;
        return { created: false, operation: operationFromRow(operationRow), attempt: attemptFromRow(duplicate) };
      }

      const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(input.operationId) as
        | SqlRow
        | undefined;
      if (!operationRow) throw new AdportError('PENDING_NOT_FOUND', `Operation not found: ${input.operationId}`);
      const operation = operationFromRow(operationRow);
      const now = input.now ?? new Date();
      if (Date.parse(operation.expiresAt) <= now.getTime()) {
        throw new AdportError('PENDING_EXPIRED', `Operation ${input.operationId} approval has expired.`);
      }
      const targetKeysJson = JSON.stringify(operation.targetKeys?.length ? operation.targetKeys : [operation.targetKey]);
      const fence = db.prepare(`SELECT target_key FROM target_fences
        WHERE target_key IN (SELECT value FROM json_each(?)) OR target_key=? LIMIT 1`).get(
        targetKeysJson,
        legacyAccountFenceKey(operation.provider, operation.accountId),
      );
      if (fence) {
        throw new AdportError('POLICY_VIOLATION', 'Target is isolated after an UNKNOWN result; reconcile it first.');
      }
      const targetOwner = db.prepare(`SELECT DISTINCT owner.operation_id FROM operations owner,
          json_each(owner.target_keys_json) owner_target
        WHERE owner_target.value IN (SELECT value FROM json_each(?))
          AND owner.operation_id<>? AND owner.status='executing' LIMIT 1`).get(
        targetKeysJson,
        input.operationId,
      );
      if (targetOwner || hasLegacyAccountConflict(db, operation)) {
        throw new AdportError('POLICY_VIOLATION', 'Another operation for this target is already executing.');
      }
      if (operation.status === 'approved' && input.retryOfAttemptId) {
        throw new AdportError('PENDING_MISMATCH', 'A first attempt cannot declare retry_of_attempt_id');
      }
      if (operation.status === 'not_applied') {
        if (!input.retryOfAttemptId) {
          throw new AdportError('PENDING_MISMATCH', 'Retry requires retry_of_attempt_id and a new apply_request_id');
        }
        const previous = db.prepare(`
          SELECT attempts.*,
            EXISTS(SELECT 1 FROM write_permits WHERE write_permits.attempt_id=attempts.attempt_id) AS crossed_write_boundary
          FROM attempts
          WHERE attempts.attempt_id=? AND attempts.operation_id=?
        `).get(input.retryOfAttemptId, input.operationId) as SqlRow | undefined;
        if (
          !previous ||
          previous.status !== 'not_applied' ||
          previous.phase !== 'settled' ||
          !['exited', 'isolated'].includes(String(previous.executor_state)) ||
          Number(previous.crossed_write_boundary) !== 0 ||
          operationRow.current_attempt_id !== input.retryOfAttemptId
        ) {
          throw new AdportError(
            'PENDING_MISMATCH',
            'Retry is allowed only after the named attempt is durably proven not_applied before the write boundary and its executor exited.',
          );
        }
      } else if (operation.status !== 'approved') {
        throw new AdportError('PENDING_MISMATCH', `Operation ${input.operationId} is already ${operation.status}`);
      }

      const attemptId = randomUUID();
      const fencingToken = Number(operationRow.fencing_version) + 1;
      const createdAt = now.toISOString();
      const leaseExpiresAt = new Date(now.getTime() + (input.leaseTtlMs ?? 5 * 60_000)).toISOString();
      db.prepare(`
        INSERT INTO attempts(attempt_id,operation_id,apply_request_id,retry_of_attempt_id,fencing_token,
          phase,executor_state,status,lease_expires_at,created_at)
        VALUES (?,?,?,?,?,'claimed','active','executing',?,?)
      `).run(
        attemptId,
        input.operationId,
        input.applyRequestId,
        input.retryOfAttemptId ?? null,
        fencingToken,
        leaseExpiresAt,
        createdAt,
      );
      db.prepare(`UPDATE operations SET status='executing',fencing_version=?,current_attempt_id=?
        WHERE operation_id=? AND status IN ('approved','not_applied')`).run(
        fencingToken,
        attemptId,
        input.operationId,
      );
      db.prepare(`INSERT INTO ledger_events(operation_id,attempt_id,apply_request_id,event,payload_json,created_at)
        VALUES (?,?,?,'attempt_claimed',?,?)`).run(
        input.operationId,
        attemptId,
        input.applyRequestId,
        JSON.stringify({ fencingToken }),
        createdAt,
      );
      const attemptRow = db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(attemptId) as SqlRow;
      const updatedOperation = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(input.operationId) as SqlRow;
      return { created: true, operation: operationFromRow(updatedOperation), attempt: attemptFromRow(attemptRow) };
    });
  }

  async renewAttemptLease(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    leaseTtlMs?: number;
    now?: Date;
  }): Promise<AttemptRecord> {
    return this.transaction((db) => {
      const now = input.now ?? new Date();
      const leaseExpiresAt = new Date(now.getTime() + (input.leaseTtlMs ?? 5 * 60_000)).toISOString();
      const updated = db.prepare(`
        UPDATE attempts
        SET lease_expires_at=?
        WHERE attempt_id=? AND operation_id=? AND fencing_token=?
          AND status='executing' AND executor_state='active'
          AND EXISTS (
            SELECT 1 FROM operations
            WHERE operations.operation_id=attempts.operation_id
              AND operations.current_attempt_id=attempts.attempt_id
              AND operations.fencing_version=attempts.fencing_token
              AND operations.status='executing'
          )
      `).run(leaseExpiresAt, input.attemptId, input.operationId, input.fencingToken);
      if (updated.changes !== 1) {
        throw new AdportError('POLICY_VIOLATION', 'Cannot renew an inactive or stale attempt lease');
      }
      const row = db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(input.attemptId) as SqlRow;
      return attemptFromRow(row);
    });
  }

  async recoverExpiredAttempts(now = new Date()): Promise<AttemptRecord[]> {
    return this.transaction((db) => {
      const rows = db.prepare(`
        SELECT attempts.*, operations.provider, operations.account_id, operations.op_json,
          operations.target_key, operations.target_keys_json
        FROM attempts JOIN operations USING(operation_id)
        WHERE attempts.status='executing' AND attempts.executor_state='active'
          AND attempts.lease_expires_at<=?
        ORDER BY attempts.created_at
      `).all(now.toISOString()) as SqlRow[];
      const recovered: AttemptRecord[] = [];
      for (const row of rows) {
        const crossedWriteBoundary = Boolean(
          db.prepare('SELECT attempt_id FROM write_permits WHERE attempt_id=?').get(String(row.attempt_id)),
        );
        const status: 'not_applied' | 'unknown' = crossedWriteBoundary ? 'unknown' : 'not_applied';
        const result: WriteResult =
          status === 'unknown'
            ? {
                status,
                applied: null,
                evidence: {
                  kind: 'control_plane_recovery',
                  observedAt: now.toISOString(),
                  facts: {
                    previousPhase: String(row.phase),
                    leaseExpiredAt: String(row.lease_expires_at),
                    oldExecutorIsolated: true,
                  },
                },
              }
            : {
                status,
                applied: false,
                evidence: {
                  kind: 'control_plane_recovery',
                  observedAt: now.toISOString(),
                  facts: {
                    previousPhase: String(row.phase),
                    leaseExpiredAt: String(row.lease_expires_at),
                    oldExecutorIsolated: true,
                  },
                },
              };
        db.prepare(`UPDATE attempts
          SET phase='settled',executor_state='isolated',status=?,result_json=?,settled_at=?
          WHERE attempt_id=? AND status='executing'`).run(
          status,
          JSON.stringify(result),
          now.toISOString(),
          String(row.attempt_id),
        );
        db.prepare(`UPDATE operations
          SET status=?,fencing_version=fencing_version+1,
            active_approval_hash=CASE WHEN ?='not_applied' THEN active_approval_hash ELSE NULL END
          WHERE operation_id=? AND current_attempt_id=? AND status='executing'`).run(
          status,
          status,
          String(row.operation_id),
          String(row.attempt_id),
        );
        if (status === 'unknown') {
          const targetKeys = unknownFenceKeysFromRow(row);
          for (const targetKey of targetKeys) {
            db.prepare(`INSERT OR IGNORE INTO target_fences(target_key,operation_id,attempt_id,reason,created_at)
              VALUES (?,?,?,'unknown',?)`).run(
              targetKey,
              String(row.operation_id),
              String(row.attempt_id),
              now.toISOString(),
            );
          }
        }
        db.prepare(`INSERT INTO ledger_events(operation_id,attempt_id,apply_request_id,event,payload_json,created_at)
          VALUES (?,?,?,'attempt_recovered',?,?)`).run(
          String(row.operation_id),
          String(row.attempt_id),
          String(row.apply_request_id),
          JSON.stringify(result),
          now.toISOString(),
        );
        const updated = db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(String(row.attempt_id)) as SqlRow;
        recovered.push(attemptFromRow(updated));
      }
      return recovered;
    });
  }

  async issueWritePermit(input: {
    operationId: string;
    attemptId: string;
    fencingToken: number;
    evidence: ExecutionEvidence;
    now?: Date;
  }): Promise<WritePermit> {
    assertExecutionEvidence(input.evidence);
    return this.transaction((db) => {
      const row = db.prepare(`
        SELECT attempts.*, operations.current_attempt_id, operations.status AS operation_status,
          operations.provider, operations.account_id, operations.op_json, operations.target_key, operations.target_keys_json,
          operations.fencing_version AS operation_fencing_version
        FROM attempts JOIN operations USING(operation_id)
        WHERE attempts.attempt_id=? AND attempts.operation_id=?
      `).get(input.attemptId, input.operationId) as SqlRow | undefined;
      if (
        !row ||
        row.status !== 'executing' ||
        row.executor_state !== 'active' ||
        row.operation_status !== 'executing' ||
        row.current_attempt_id !== input.attemptId ||
        Number(row.fencing_token) !== input.fencingToken ||
        Number(row.operation_fencing_version) !== input.fencingToken ||
        Date.parse(String(row.lease_expires_at)) <= (input.now ?? new Date()).getTime()
      ) {
        throw new AdportError('POLICY_VIOLATION', 'Write permit rejected for inactive or stale attempt');
      }
      const targetKeys = targetKeysFromRow(row);
      const targetOwner = db.prepare(`SELECT DISTINCT owner.operation_id FROM operations owner,
          json_each(owner.target_keys_json) owner_target
        WHERE owner_target.value IN (SELECT value FROM json_each(?))
          AND owner.operation_id<>? AND owner.status='executing' LIMIT 1`).get(
        JSON.stringify(targetKeys),
        input.operationId,
      );
      if (targetOwner || hasLegacyAccountConflict(db, {
        operationId: input.operationId,
        provider: String(row.provider),
        accountId: String(row.account_id),
        op: parse<WriteOperation>(row.op_json),
      })) {
        throw new AdportError('POLICY_VIOLATION', 'Write permit rejected because another operation owns the target');
      }
      const existing = db.prepare(`
        SELECT write_permits.*, attempts.operation_id
        FROM write_permits JOIN attempts USING(attempt_id)
        WHERE write_permits.attempt_id=?
      `).get(input.attemptId) as
        | SqlRow
        | undefined;
      if (existing) {
        if (
          String(existing.operation_id) !== input.operationId ||
          Number(existing.fencing_token) !== input.fencingToken
        ) {
          throw new AdportError('POLICY_VIOLATION', 'Write permit is bound to a different operation or fencing token');
        }
        return {
          permitId: String(existing.permit_id),
          operationId: input.operationId,
          attemptId: input.attemptId,
          fencingToken: input.fencingToken,
          issuedAt: String(existing.issued_at),
        };
      }
      const permitId = randomUUID();
      const issuedAt = (input.now ?? new Date()).toISOString();
      db.prepare(`INSERT INTO write_permits(attempt_id,permit_id,fencing_token,evidence_json,issued_at)
        VALUES (?,?,?,?,?)`).run(
        input.attemptId,
        permitId,
        input.fencingToken,
        JSON.stringify(input.evidence),
        issuedAt,
      );
      db.prepare(`UPDATE attempts SET phase='write_intent' WHERE attempt_id=? AND phase='claimed'`).run(
        input.attemptId,
      );
      db.prepare(`INSERT INTO ledger_events(operation_id,attempt_id,apply_request_id,event,payload_json,created_at)
        VALUES (?,?,?,'write_intent',?,?)`).run(
        input.operationId,
        input.attemptId,
        String(row.apply_request_id),
        JSON.stringify({ permitId, fencingToken: input.fencingToken, evidence: input.evidence }),
        issuedAt,
      );
      return { permitId, operationId: input.operationId, attemptId: input.attemptId, fencingToken: input.fencingToken, issuedAt };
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
    return this.transaction((db) => {
      const row = db.prepare(`
        SELECT attempts.*, operations.current_attempt_id, operations.provider, operations.account_id,
          operations.op_json, operations.target_key, operations.target_keys_json,
          operations.fencing_version AS operation_fencing_version
        FROM attempts JOIN operations USING(operation_id)
        WHERE attempts.attempt_id=? AND attempts.operation_id=?
      `).get(input.attemptId, input.operationId) as SqlRow | undefined;
      if (!row) throw new AdportError('PENDING_NOT_FOUND', `Attempt not found: ${input.attemptId}`);
      if (row.status !== 'executing') {
        const existing = attemptFromRow(row);
        if (JSON.stringify(existing.result) !== JSON.stringify(input.result)) {
          throw new AdportError('PENDING_MISMATCH', 'Attempt already has a different terminal result');
        }
        return existing;
      }
      if (
        row.current_attempt_id !== input.attemptId ||
        Number(row.fencing_token) !== input.fencingToken ||
        Number(row.operation_fencing_version) !== input.fencingToken
      ) {
        throw new AdportError('POLICY_VIOLATION', 'Stale attempt cannot settle the current operation');
      }
      const settledAt = (input.now ?? new Date()).toISOString();
      db.prepare(`UPDATE attempts SET phase='settled',executor_state='exited',status=?,result_json=?,settled_at=?
        WHERE attempt_id=? AND status='executing'`).run(
        input.result.status,
        JSON.stringify(input.result),
        settledAt,
        input.attemptId,
      );
      db.prepare(`UPDATE operations SET status=?,
        active_approval_hash=CASE WHEN ?='not_applied' THEN active_approval_hash ELSE NULL END
        WHERE operation_id=? AND current_attempt_id=?`).run(
        input.result.status,
        input.result.status,
        input.operationId,
        input.attemptId,
      );
      if (input.result.status === 'unknown') {
        const targetKeys = unknownFenceKeysFromRow(row);
        for (const targetKey of targetKeys) {
          db.prepare(`INSERT OR IGNORE INTO target_fences(target_key,operation_id,attempt_id,reason,created_at)
            VALUES (?,?,?,'unknown',?)`).run(targetKey, input.operationId, input.attemptId, settledAt);
        }
      }
      db.prepare(`INSERT INTO ledger_events(operation_id,attempt_id,apply_request_id,event,payload_json,created_at)
        VALUES (?,?,?,'execution_result',?,?)`).run(
        input.operationId,
        input.attemptId,
        String(row.apply_request_id),
        JSON.stringify(input.result),
        settledAt,
      );
      const settled = db.prepare('SELECT * FROM attempts WHERE attempt_id=?').get(input.attemptId) as SqlRow;
      return attemptFromRow(settled);
    });
  }

  async hasWriteIntent(attemptId: string): Promise<boolean> {
    return this.read((db) => Boolean(db.prepare('SELECT attempt_id FROM write_permits WHERE attempt_id=?').get(attemptId)));
  }

  async listPendingAuditExports(): Promise<AttemptClaim[]> {
    return this.read((db) => {
      const rows = db.prepare(`
        SELECT attempts.* FROM attempts
        WHERE attempts.status<>'executing' AND attempts.result_json IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM ledger_events exported
            WHERE exported.attempt_id=attempts.attempt_id AND exported.event='audit_exported'
          )
        ORDER BY attempts.created_at
      `).all() as SqlRow[];
      return rows.map((attemptRow) => {
        const operationRow = db.prepare('SELECT * FROM operations WHERE operation_id=?').get(
          String(attemptRow.operation_id),
        ) as SqlRow;
        return {
          created: false,
          operation: operationFromRow(operationRow),
          attempt: attemptFromRow(attemptRow),
        };
      });
    });
  }

  async markAuditExported(operationId: string, attemptId: string, now = new Date()): Promise<void> {
    this.transaction((db) => {
      const attempt = db.prepare('SELECT apply_request_id FROM attempts WHERE attempt_id=? AND operation_id=?').get(
        attemptId,
        operationId,
      ) as SqlRow | undefined;
      if (!attempt) throw new AdportError('PENDING_NOT_FOUND', `Attempt not found: ${attemptId}`);
      const exported = db.prepare(`SELECT event_id FROM ledger_events
        WHERE attempt_id=? AND event='audit_exported'`).get(attemptId);
      if (exported) return;
      db.prepare(`INSERT INTO ledger_events(operation_id,attempt_id,apply_request_id,event,payload_json,created_at)
        VALUES (?,?,?,'audit_exported','{}',?)`).run(
        operationId,
        attemptId,
        String(attempt.apply_request_id),
        now.toISOString(),
      );
    });
  }

  async listEvents(operationId: string): Promise<LedgerEvent[]> {
    return this.read((db) =>
      (db.prepare('SELECT * FROM ledger_events WHERE operation_id=? ORDER BY event_id').all(operationId) as SqlRow[]).map(
        (row) => ({
          eventId: Number(row.event_id),
          operationId: String(row.operation_id),
          ...(row.attempt_id ? { attemptId: String(row.attempt_id) } : {}),
          ...(row.apply_request_id ? { applyRequestId: String(row.apply_request_id) } : {}),
          event: String(row.event),
          payload: parse<unknown>(row.payload_json),
          createdAt: String(row.created_at),
        }),
      ),
    );
  }
}
