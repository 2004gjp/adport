import { describe, expect, it } from 'vitest';
import {
  assertEnvelopeFresh,
  canonicalJson,
  signEnvelope,
  verifyEnvelopeSignature,
} from '../src/bridge-protocol.js';

describe('Wanxiang Browser Bridge protocol', () => {
  it('signs the same semantic object deterministically and rejects tampering', () => {
    const secret = 'test-secret-with-enough-entropy-123456';
    expect(canonicalJson({ z: 1, a: { y: 2, x: 3 } })).toBe('{"a":{"x":3,"y":2},"z":1}');
    expect(canonicalJson({ '中': 1, a: 2, '阿': 3 })).toBe('{"a":2,"中":1,"阿":3}');
    const signed = signEnvelope({
      type: 'command' as const,
      protocol: 'wanxiang-bridge-v1' as const,
      request_id: 'request-1',
      operation_id: 'operation-1',
      expires_at: '2026-08-30T08:00:00.000Z',
      method: 'wanxiang.keyword.read' as const,
      payload: { unitId: 'unit-1', keywordId: 'kw-1' },
    }, secret);

    expect(verifyEnvelopeSignature(signed, secret)).toBe(true);
    expect(verifyEnvelopeSignature({ ...signed, operation_id: 'operation-other' }, secret)).toBe(false);
  });

  it('rejects expired commands and timestamps too far in the future', () => {
    const now = new Date('2026-08-30T08:00:00.000Z');
    expect(() => assertEnvelopeFresh('2026-08-30T07:59:59.999Z', now)).toThrow(/expired/i);
    expect(() => assertEnvelopeFresh('2026-08-30T08:02:01.000Z', now, 120_000)).toThrow(/future/i);
    expect(() => assertEnvelopeFresh('2026-08-30T08:00:30.000Z', now, 120_000)).not.toThrow();
  });
});
