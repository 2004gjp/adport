import { createHmac, timingSafeEqual } from 'node:crypto';
import { AdportError, type ExecutionEvidence, type WritePermit } from '@adport/core';
import type { WanxiangReadMethod } from './browser-transport.js';

export const BRIDGE_PROTOCOL = 'wanxiang-bridge-v1' as const;

export type BridgeCommandMethod = WanxiangReadMethod | 'wanxiang.keyword.apply';
export type BridgeExecutionPhase =
  | 'identity_verified'
  | 'pre_read_verified'
  | 'save_intent'
  | 'save_clicked'
  | 'post_read_verified';

export interface BridgeAgentCapabilities {
  keywordReports: boolean;
  activeNavigation: boolean;
  writeExecution: boolean;
}

export interface BridgeChallengeEnvelope {
  type: 'challenge';
  protocol: typeof BRIDGE_PROTOCOL;
  challenge_id: string;
  nonce: string;
  expires_at: string;
}

export interface BridgeHelloEnvelope {
  type: 'hello';
  protocol: typeof BRIDGE_PROTOCOL;
  challenge_id: string;
  nonce: string;
  agent_id: string;
  sent_at: string;
  capabilities: BridgeAgentCapabilities;
  signature: string;
}

export interface BridgeCommandEnvelope {
  type: 'command';
  protocol: typeof BRIDGE_PROTOCOL;
  request_id: string;
  operation_id: string;
  attempt_id?: string;
  apply_request_id?: string;
  expires_at: string;
  method: BridgeCommandMethod;
  payload: Record<string, unknown>;
  signature: string;
}

export interface BridgeResultEnvelope {
  type: 'result';
  protocol: typeof BRIDGE_PROTOCOL;
  request_id: string;
  operation_id: string;
  attempt_id?: string;
  observed_at: string;
  status: 'ok' | 'error';
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
  signature: string;
}

export interface BridgePhaseEnvelope {
  type: 'phase';
  protocol: typeof BRIDGE_PROTOCOL;
  request_id: string;
  operation_id: string;
  attempt_id: string;
  phase: BridgeExecutionPhase;
  observed_at: string;
  evidence: ExecutionEvidence;
  signature: string;
}

export interface BridgePhaseAckEnvelope {
  type: 'phase_ack';
  protocol: typeof BRIDGE_PROTOCOL;
  request_id: string;
  operation_id: string;
  attempt_id: string;
  phase: BridgeExecutionPhase;
  status: 'ok' | 'error';
  permit?: WritePermit;
  error?: { code: string; message: string };
  signature: string;
}

export interface BridgeHeartbeatEnvelope {
  type: 'heartbeat';
  protocol: typeof BRIDGE_PROTOCOL;
  agent_id: string;
  sent_at: string;
  signature: string;
}

export type SignedBridgeEnvelope =
  | BridgeHelloEnvelope
  | BridgeCommandEnvelope
  | BridgeResultEnvelope
  | BridgePhaseEnvelope
  | BridgePhaseAckEnvelope
  | BridgeHeartbeatEnvelope;

/** 生成跨 Node 和 Chrome 一致的、按键排序的 JSON 文本。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new AdportError('INVALID_INPUT', 'Bridge 签名数据不能包含非有限数字。');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
  }
  throw new AdportError('INVALID_INPUT', `Bridge 签名数据包含不支持的类型：${typeof value}`);
}

function unsigned<T extends Record<string, unknown>>(envelope: T): Omit<T, 'signature'> {
  const { signature: _signature, ...body } = envelope;
  return body as Omit<T, 'signature'>;
}

export function signEnvelope<T extends Record<string, unknown>>(
  envelope: T,
  secret: string,
): T & { signature: string } {
  const signature = createHmac('sha256', secret).update(canonicalJson(unsigned(envelope))).digest('hex');
  return { ...envelope, signature };
}

export function verifyEnvelopeSignature(envelope: Record<string, unknown>, secret: string): boolean {
  const actual = typeof envelope.signature === 'string' ? envelope.signature : '';
  if (!/^[a-f0-9]{64}$/i.test(actual)) return false;
  const expected = createHmac('sha256', secret).update(canonicalJson(unsigned(envelope))).digest('hex');
  const left = Buffer.from(actual, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function assertEnvelopeFresh(
  expiresAt: string,
  now = new Date(),
  maxFutureMs = 120_000,
): void {
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(expires)) throw new AdportError('INVALID_INPUT', 'Bridge expires_at 不是有效时间。');
  if (expires <= now.getTime()) throw new AdportError('INVALID_INPUT', 'Bridge command expired.');
  if (expires - now.getTime() > maxFutureMs) {
    throw new AdportError('INVALID_INPUT', 'Bridge expires_at is too far in the future.');
  }
}
