/*
 * Modified for the Wanxiang AdPort fork on 2026-08-30:
 * use a stable cross-platform filename for finding ids.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { adportHome } from '../paths.js';
import type { AuditFinding, FindingStatus } from './types.js';

export interface FindingsRepository {
  list(filter?: { status?: FindingStatus; provider?: string }): Promise<AuditFinding[]>;
  get(id: string): Promise<AuditFinding | undefined>;
  save(finding: AuditFinding): Promise<void>;
  /** Compare status + monotonic revision atomically; null revision means insert-only. */
  saveIfStatus(
    finding: AuditFinding,
    expectedStatuses: readonly FindingStatus[],
    expectedRevision: number | null,
  ): Promise<boolean>;
  /** Merge authoritative execution/status fields into the latest stored revision. */
  mergeExecution(finding: AuditFinding, expectedStatuses: readonly FindingStatus[]): Promise<boolean>;
  setStatus(id: string, status: FindingStatus): Promise<AuditFinding>;
}

/**
 * Findings persist on disk with their approval lifecycle — the durable side of
 * the recommendation harness: a recommendation can wait for a human decision
 * across restarts, indefinitely, at zero cost.
 */
export class FindingsStore implements FindingsRepository {
  constructor(
    private readonly dir: string = path.join(adportHome(), 'findings'),
    private readonly lockStaleMs = 30_000,
    private readonly lockTimeoutMs = 5_000,
  ) {}

  private file(id: string): string {
    const digest = createHash('sha256').update(id).digest('hex');
    return path.join(this.dir, `${digest}.json`);
  }

  private async clearStaleWriterLock(lockFile: string): Promise<void> {
    try {
      const stat = await fs.stat(lockFile);
      if (Date.now() - stat.mtimeMs <= this.lockStaleMs) return;
      let recordedOwner: { pid?: number } = {};
      try {
        recordedOwner = JSON.parse(await fs.readFile(lockFile, 'utf8')) as { pid?: number };
      } catch {
        // Legacy/partial lock files have no provable live owner.
      }
      let ownerAlive = false;
      if (typeof recordedOwner.pid === 'number') {
        try {
          process.kill(recordedOwner.pid, 0);
          ownerAlive = true;
        } catch (ownerError: unknown) {
          ownerAlive = (ownerError as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      if (!ownerAlive) await fs.unlink(lockFile);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async waitForWriter(target: string, label: string): Promise<void> {
    const lockFile = `${target}.lock`;
    const deadline = Date.now() + Math.max(this.lockTimeoutMs, 30_000);
    while (true) {
      await this.clearStaleWriterLock(lockFile);
      try {
        await fs.access(lockFile);
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        // Windows can report a sharing violation while the writer still has
        // the lock handle open. Treat it as "lock exists" and keep waiting.
        if (code !== 'EPERM' && code !== 'EACCES') throw error;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for finding writer: ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async withLock<T>(id: string, action: (assertOwned: () => Promise<void>) => Promise<T>): Promise<T> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const lockFile = `${this.file(id)}.lock`;
    const deadline = Date.now() + this.lockTimeoutMs;
    const owner = { token: randomUUID(), pid: process.pid };
    let lock: Awaited<ReturnType<typeof fs.open>> | undefined;
    while (!lock) {
      try {
        lock = await fs.open(lockFile, 'wx', 0o600);
        await lock.writeFile(JSON.stringify(owner), 'utf8');
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        await this.clearStaleWriterLock(lockFile);
        if (Date.now() >= deadline) throw new Error(`Timed out acquiring finding lock: ${id}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    const assertOwned = async (): Promise<void> => {
      try {
        const recorded = JSON.parse(await fs.readFile(lockFile, 'utf8')) as { token?: string };
        if (recorded.token !== owner.token) throw new Error(`Finding lock ownership lost: ${id}`);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`Finding lock ownership lost: ${id}`);
        }
        throw error;
      }
    };
    try {
      return await action(assertOwned);
    } finally {
      await lock.close();
      try {
        await assertOwned();
        await fs.unlink(lockFile);
      } catch (error: unknown) {
        if (!(error instanceof Error && error.message.startsWith('Finding lock ownership lost:'))) throw error;
      }
    }
  }

  private async writeUnlocked(finding: AuditFinding, assertOwned: () => Promise<void>): Promise<void> {
    const target = this.file(finding.id);
    const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    await assertOwned();
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(finding, null, 2), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;

      // The lock may have been replaced while the large payload was being
      // flushed. Never publish a revision after losing ownership.
      await assertOwned();
      await this.replaceAtomically(temporary, target, assertOwned);
      await this.syncDirectoryBestEffort();
    } finally {
      if (handle) await handle.close().catch(() => undefined);
      await fs.unlink(temporary).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    }
  }

  private async replaceAtomically(
    temporary: string,
    target: string,
    assertOwned: () => Promise<void>,
  ): Promise<void> {
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        await fs.rename(temporary, target);
        return;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        const transientWindowsShareViolation = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
        if (!transientWindowsShareViolation || Date.now() >= deadline) throw error;
        await assertOwned();
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
  }

  private async syncDirectoryBestEffort(): Promise<void> {
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(this.dir, 'r');
      await handle.sync();
    } catch {
      // Directory fsync is unsupported by some Windows/filesystem pairs. The
      // finding file itself is already fsynced before the atomic rename.
    } finally {
      if (handle) await handle.close().catch(() => undefined);
    }
  }

  private async readUnlocked(target: string): Promise<AuditFinding | undefined> {
    try {
      return JSON.parse(await fs.readFile(target, 'utf8')) as AuditFinding;
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async list(filter: { status?: FindingStatus; provider?: string } = {}): Promise<AuditFinding[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch {
      return [];
    }
    const findings: AuditFinding[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const target = path.join(this.dir, name);
      await this.waitForWriter(target, name);
      const finding = await this.readUnlocked(target);
      if (!finding) continue;
      if (filter.status && finding.status !== filter.status) continue;
      if (filter.provider && finding.provider !== filter.provider) continue;
      findings.push(finding);
    }
    const order: Record<string, number> = { critical: 0, warn: 1, info: 2 };
    return findings.sort((a, b) => (order[a.severity] ?? 3) - (order[b.severity] ?? 3));
  }

  async get(id: string): Promise<AuditFinding | undefined> {
    const target = this.file(id);
    await this.waitForWriter(target, id);
    return this.readUnlocked(target);
  }

  async save(finding: AuditFinding): Promise<void> {
    await this.withLock(finding.id, async (assertOwned) => {
      const current = await this.readUnlocked(this.file(finding.id));
      await this.writeUnlocked({ ...finding, revision: (current?.revision ?? 0) + 1 }, assertOwned);
    });
  }

  async saveIfStatus(
    finding: AuditFinding,
    expectedStatuses: readonly FindingStatus[],
    expectedRevision: number | null,
  ): Promise<boolean> {
    return this.withLock(finding.id, async (assertOwned) => {
      const current = await this.readUnlocked(this.file(finding.id));
      if (expectedRevision === null) {
        if (current) return false;
      } else if (!current || (current.revision ?? 0) !== expectedRevision) {
        return false;
      }
      if (current && !expectedStatuses.includes(current.status)) return false;
      await this.writeUnlocked({ ...finding, revision: (current?.revision ?? 0) + 1 }, assertOwned);
      return true;
    });
  }

  async mergeExecution(finding: AuditFinding, expectedStatuses: readonly FindingStatus[]): Promise<boolean> {
    return this.withLock(finding.id, async (assertOwned) => {
      const current = await this.readUnlocked(this.file(finding.id));
      if (!current || !expectedStatuses.includes(current.status) || !finding.execution) return false;
      await this.writeUnlocked(
        {
          ...current,
          status: finding.status,
          execution: finding.execution,
          updatedAt: finding.updatedAt,
          revision: (current.revision ?? 0) + 1,
        },
        assertOwned,
      );
      return true;
    });
  }

  async setStatus(id: string, status: FindingStatus): Promise<AuditFinding> {
    return this.withLock(id, async (assertOwned) => {
      const finding = await this.readUnlocked(this.file(id));
      if (!finding) throw new Error(`Finding not found: ${id}`);
      if (finding.status !== 'open' && finding.status !== status) {
        throw new Error(`Finding ${id} is ${finding.status}, not open`);
      }
      const updated = {
        ...finding,
        status,
        updatedAt: new Date().toISOString(),
        revision: (finding.revision ?? 0) + 1,
      };
      await this.writeUnlocked(updated, assertOwned);
      return updated;
    });
  }
}
