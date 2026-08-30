import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { AdportError, adportHome } from '@adport/core';

export function defaultBridgeSecretPath(): string {
  return path.join(adportHome(), 'wanxiang', 'bridge-secret');
}

export async function readBridgeSecret(filename = defaultBridgeSecretPath()): Promise<string> {
  const secret = (await readFile(filename, 'utf8')).trim();
  if (secret.length < 32) {
    throw new AdportError('INVALID_INPUT', `Browser Bridge shared secret 无效：${filename}`);
  }
  return secret;
}

/**
 * 原子创建本机共享密钥。wx 保证并发安装不会覆盖已有密钥；任何日志都不应输出返回值。
 */
export async function loadOrCreateBridgeSecret(filename = defaultBridgeSecretPath()): Promise<string> {
  await mkdir(path.dirname(filename), { recursive: true });
  try {
    const handle = await open(filename, 'wx', 0o600);
    try {
      await handle.writeFile(`${randomBytes(32).toString('base64url')}\n`, 'utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return readBridgeSecret(filename);
}
