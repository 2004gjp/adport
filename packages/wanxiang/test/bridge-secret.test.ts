import { access, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadOrCreateBridgeSecret, readBridgeSecret } from '../src/index.js';

const TEST_TEMP = os.tmpdir();

describe('Browser Bridge shared secret', () => {
  it('在调用方指定的临时目录原子创建并复用同一个密钥', async () => {
    await access(TEST_TEMP);
    const filename = path.join(TEST_TEMP, `bridge-secret-${process.pid}-${Date.now()}`);
    try {
      const first = await loadOrCreateBridgeSecret(filename);
      const second = await loadOrCreateBridgeSecret(filename);

      expect(first).toBe(second);
      expect(first.length).toBeGreaterThanOrEqual(32);
      expect((await readFile(filename, 'utf8')).trim()).toBe(first);
      expect(await readBridgeSecret(filename)).toBe(first);
      expect((await stat(filename)).isFile()).toBe(true);
    } finally {
      await rm(filename, { force: true });
    }
  });
});
