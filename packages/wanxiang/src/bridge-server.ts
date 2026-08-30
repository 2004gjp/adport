import { randomBytes, randomUUID } from 'node:crypto';
import { AdportError, type ExecutionEvidence, type WritePermit } from '@adport/core';
import { WebSocket, WebSocketServer } from 'ws';
import type { WanxiangBrowserTransport, WanxiangReadMethod } from './browser-transport.js';
import {
  BRIDGE_PROTOCOL,
  assertEnvelopeFresh,
  signEnvelope,
  verifyEnvelopeSignature,
  type BridgeAgentCapabilities,
  type BridgeChallengeEnvelope,
  type BridgeCommandEnvelope,
  type BridgeExecutionPhase,
  type BridgeHelloEnvelope,
  type BridgePhaseAckEnvelope,
  type BridgePhaseEnvelope,
  type BridgeResultEnvelope,
} from './bridge-protocol.js';
import type { BrowserEvidence } from './operation-result.js';

const MAX_MESSAGE_BYTES = 256 * 1024;
const PHASE_ORDER: BridgeExecutionPhase[] = [
  'identity_verified',
  'pre_read_verified',
  'save_intent',
  'save_clicked',
  'post_read_verified',
];

interface AgentSession {
  id: string;
  socket: WebSocket;
  agentId: string;
  capabilities: BridgeAgentCapabilities;
  lastSeenAt: string;
}

interface PendingBase {
  requestId: string;
  operationId: string;
  sessionId: string;
  timer: NodeJS.Timeout;
}

interface PendingRead extends PendingBase {
  kind: 'read';
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

export interface BridgeExecutionResult {
  status: 'succeeded' | 'conflict' | 'not_applied' | 'unknown';
  evidence: BrowserEvidence;
  details?: unknown;
}

export interface ExecuteKeywordCommand {
  requestId: string;
  operationId: string;
  attemptId: string;
  applyRequestId: string;
  expiresAt: string;
  payload: Record<string, unknown>;
  beforeWrite(evidence: ExecutionEvidence): Promise<WritePermit>;
  onPhase?(phase: BridgeExecutionPhase, evidence: ExecutionEvidence): Promise<void> | void;
}

interface PendingWrite extends PendingBase {
  kind: 'write';
  attemptId: string;
  lastPhase?: BridgeExecutionPhase;
  savePermitIssued: boolean;
  beforeWrite: ExecuteKeywordCommand['beforeWrite'];
  onPhase?: ExecuteKeywordCommand['onPhase'];
  resolve(value: BridgeExecutionResult): void;
}

type Pending = PendingRead | PendingWrite;

export interface WanxiangBridgeServerOptions {
  secret: string;
  port?: number;
  requestTimeoutMs?: number;
  commandTtlMs?: number;
  now?: () => Date;
}

export interface WanxiangBridgeAddress {
  host: '127.0.0.1';
  port: number;
  url: string;
}

export class WanxiangBridgeServer implements WanxiangBrowserTransport {
  private server?: WebSocketServer;
  private active?: AgentSession;
  private readonly sockets = new Set<WebSocket>();
  private readonly pending = new Map<string, Pending>();
  private readonly agentWaiters = new Set<{ resolve(): void; reject(error: unknown): void; timer: NodeJS.Timeout }>();
  private addressValue?: WanxiangBridgeAddress;

  constructor(private readonly options: WanxiangBridgeServerOptions) {
    if (!options.secret || options.secret.length < 32) {
      throw new AdportError('INVALID_INPUT', 'Browser Bridge shared secret 至少需要 32 个字符。');
    }
  }

  async start(): Promise<WanxiangBridgeAddress> {
    if (this.addressValue) return this.addressValue;
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port: this.options.port ?? 17772,
      maxPayload: MAX_MESSAGE_BYTES,
      perMessageDeflate: false,
    });
    this.server = server;
    server.on('connection', (socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new AdportError('PROVIDER_ERROR', 'Browser Bridge 未取得 TCP 地址。');
    this.addressValue = { host: '127.0.0.1', port: address.port, url: `ws://127.0.0.1:${address.port}` };
    return this.addressValue;
  }

  agent(): Omit<AgentSession, 'socket'> | undefined {
    if (!this.active) return undefined;
    const { socket: _socket, ...agent } = this.active;
    return agent;
  }

  async waitForAgent(timeoutMs = 2000): Promise<void> {
    if (this.active?.socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.agentWaiters.delete(waiter);
          resolve();
        },
        reject: (error: unknown) => {
          clearTimeout(waiter.timer);
          this.agentWaiters.delete(waiter);
          reject(error);
        },
        timer: setTimeout(() => {}, 0),
      };
      clearTimeout(waiter.timer);
      waiter.timer = setTimeout(() => waiter.reject(new AdportError('NOT_CONNECTED', 'Wanxiang Browser Agent 未完成认证。')), timeoutMs);
      this.agentWaiters.add(waiter);
    });
  }

  async request(method: WanxiangReadMethod, payload: Record<string, unknown>): Promise<unknown> {
    const now = this.now();
    const requestId = randomUUID();
    const operationId = randomUUID();
    const expiresAt = new Date(now.getTime() + (this.options.commandTtlMs ?? 30_000)).toISOString();
    return this.dispatchRead({ requestId, operationId, expiresAt, method, payload });
  }

  async executeKeyword(input: ExecuteKeywordCommand): Promise<BridgeExecutionResult> {
    assertEnvelopeFresh(input.expiresAt, this.now());
    const session = this.requireAgent();
    if (!session.capabilities.writeExecution) {
      throw new AdportError('CAPABILITY_UNAVAILABLE', '当前 Browser Agent 未启用写执行能力。');
    }
    if (this.pending.has(input.requestId)) {
      throw new AdportError('INVALID_INPUT', `重复的 request_id：${input.requestId}`);
    }
    return new Promise<BridgeExecutionResult>((resolve) => {
      const pending: PendingWrite = {
        kind: 'write',
        requestId: input.requestId,
        operationId: input.operationId,
        attemptId: input.attemptId,
        sessionId: session.id,
        savePermitIssued: false,
        beforeWrite: input.beforeWrite,
        onPhase: input.onPhase,
        resolve,
        timer: setTimeout(() => this.finishDisconnectedWrite(input.requestId, 'timeout'), this.options.requestTimeoutMs ?? 15_000),
      };
      this.pending.set(input.requestId, pending);
      this.send(session.socket, signEnvelope({
        type: 'command' as const,
        protocol: BRIDGE_PROTOCOL,
        request_id: input.requestId,
        operation_id: input.operationId,
        attempt_id: input.attemptId,
        apply_request_id: input.applyRequestId,
        expires_at: input.expiresAt,
        method: 'wanxiang.keyword.apply' as const,
        payload: input.payload,
      }, this.options.secret));
    });
  }

  async close(): Promise<void> {
    for (const pending of [...this.pending.values()]) {
      if (pending.kind === 'read') this.finishReadError(pending, new AdportError('NOT_CONNECTED', 'Browser Bridge 已关闭。'));
      else this.finishDisconnectedWrite(pending.requestId, 'bridge_closed');
    }
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
    this.active = undefined;
    for (const waiter of this.agentWaiters) waiter.reject(new AdportError('NOT_CONNECTED', 'Browser Bridge 已关闭。'));
    if (!this.server) return;
    const server = this.server;
    this.server = undefined;
    this.addressValue = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private dispatchRead(input: {
    requestId: string;
    operationId: string;
    expiresAt: string;
    method: WanxiangReadMethod;
    payload: Record<string, unknown>;
  }): Promise<unknown> {
    const session = this.requireAgent();
    return new Promise((resolve, reject) => {
      const pending: PendingRead = {
        kind: 'read',
        requestId: input.requestId,
        operationId: input.operationId,
        sessionId: session.id,
        resolve,
        reject,
        timer: setTimeout(() => this.finishReadError(
          pending,
          new AdportError('PROVIDER_ERROR', `Browser Agent 读取超时：${input.method}`),
        ), this.options.requestTimeoutMs ?? 15_000),
      };
      this.pending.set(input.requestId, pending);
      this.send(session.socket, signEnvelope({
        type: 'command' as const,
        protocol: BRIDGE_PROTOCOL,
        request_id: input.requestId,
        operation_id: input.operationId,
        expires_at: input.expiresAt,
        method: input.method,
        payload: input.payload,
      }, this.options.secret));
    });
  }

  private accept(socket: WebSocket): void {
    this.sockets.add(socket);
    const now = this.now();
    const challenge: BridgeChallengeEnvelope = {
      type: 'challenge',
      protocol: BRIDGE_PROTOCOL,
      challenge_id: randomUUID(),
      nonce: randomBytes(32).toString('base64url'),
      expires_at: new Date(now.getTime() + 10_000).toISOString(),
    };
    let authenticatedSession: AgentSession | undefined;
    let authenticationStarted = false;
    const authenticationTimer = setTimeout(() => {
      if (!authenticatedSession) socket.close(4003, 'authentication timeout');
    }, 10_500);
    this.send(socket, challenge);
    socket.on('message', (raw) => {
      if (!authenticatedSession && authenticationStarted) {
        socket.close(4003, 'duplicate authentication');
        return;
      }
      if (!authenticatedSession) authenticationStarted = true;
      void this.handleMessage(socket, challenge, raw).then((session) => {
        if (session) {
          authenticatedSession = session;
          clearTimeout(authenticationTimer);
        }
      }).catch(() => socket.close(4003, 'protocol error'));
    });
    socket.on('close', () => {
      clearTimeout(authenticationTimer);
      this.sockets.delete(socket);
      if (!authenticatedSession) return;
      if (this.active?.id === authenticatedSession.id) this.active = undefined;
      for (const pending of [...this.pending.values()].filter((item) => item.sessionId === authenticatedSession!.id)) {
        if (pending.kind === 'read') {
          this.finishReadError(pending, new AdportError('NOT_CONNECTED', 'Browser Agent 在读取期间断线。'));
        } else {
          this.finishDisconnectedWrite(pending.requestId, 'agent_disconnected');
        }
      }
    });
  }

  private async handleMessage(
    socket: WebSocket,
    challenge: BridgeChallengeEnvelope,
    raw: WebSocket.RawData,
  ): Promise<AgentSession | undefined> {
    const bytes = normalizeRawData(raw);
    if (bytes.byteLength > MAX_MESSAGE_BYTES) throw new Error('message too large');
    const message = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (message.protocol !== BRIDGE_PROTOCOL) throw new Error('protocol mismatch');
    if (message.type === 'hello') return this.authenticate(socket, challenge, message as unknown as BridgeHelloEnvelope);
    const session = this.active;
    if (!session || session.socket !== socket) throw new Error('not authenticated');
    if (!verifyEnvelopeSignature(message, this.options.secret)) throw new Error('invalid signature');
    session.lastSeenAt = this.now().toISOString();
    if (message.type === 'heartbeat') return undefined;
    if (message.type === 'result') {
      this.handleResult(message as unknown as BridgeResultEnvelope);
      return undefined;
    }
    if (message.type === 'phase') {
      await this.handlePhase(socket, message as unknown as BridgePhaseEnvelope);
      return undefined;
    }
    throw new Error('unknown message');
  }

  private authenticate(
    socket: WebSocket,
    challenge: BridgeChallengeEnvelope,
    hello: BridgeHelloEnvelope,
  ): AgentSession {
    assertEnvelopeFresh(challenge.expires_at, this.now(), 10_000);
    if (hello.challenge_id !== challenge.challenge_id || hello.nonce !== challenge.nonce) throw new Error('challenge mismatch');
    if (!verifyEnvelopeSignature(hello as unknown as Record<string, unknown>, this.options.secret)) throw new Error('invalid signature');
    const sentAt = Date.parse(hello.sent_at);
    if (!Number.isFinite(sentAt) || Math.abs(sentAt - this.now().getTime()) > 30_000) throw new Error('stale hello');
    if (!hello.agent_id
      || !hello.capabilities
      || typeof hello.capabilities.keywordReports !== 'boolean'
      || typeof hello.capabilities.activeNavigation !== 'boolean'
      || typeof hello.capabilities.writeExecution !== 'boolean') throw new Error('invalid hello');
    const session: AgentSession = {
      id: randomUUID(),
      socket,
      agentId: hello.agent_id,
      capabilities: hello.capabilities,
      lastSeenAt: this.now().toISOString(),
    };
    const previous = this.active;
    this.active = session;
    if (previous && previous.socket !== socket) previous.socket.close(4001, 'agent replaced');
    this.send(socket, signEnvelope({
      type: 'hello_ack' as const,
      protocol: BRIDGE_PROTOCOL,
      agent_id: hello.agent_id,
      session_id: session.id,
      accepted_at: this.now().toISOString(),
    }, this.options.secret));
    for (const waiter of [...this.agentWaiters]) waiter.resolve();
    return session;
  }

  private handleResult(message: BridgeResultEnvelope): void {
    const pending = this.pending.get(message.request_id);
    if (!pending || pending.operationId !== message.operation_id) return;
    if (pending.kind === 'read') {
      if (message.status === 'error') {
        this.finishReadError(pending, remoteError(message.error));
      } else {
        clearTimeout(pending.timer);
        this.pending.delete(pending.requestId);
        pending.resolve(message.result);
      }
      return;
    }
    if (message.attempt_id !== pending.attemptId) return;
    clearTimeout(pending.timer);
    this.pending.delete(pending.requestId);
    const result = message.result as Partial<BridgeExecutionResult> | undefined;
    const status = result?.status;
    if (message.status === 'error' || !status || !['succeeded', 'conflict', 'not_applied', 'unknown'].includes(status)) {
      pending.resolve(this.writeOutcome(pending, pending.savePermitIssued ? 'unknown' : 'not_applied', { remoteError: message.error }));
      return;
    }
    if (status === 'succeeded' && pending.lastPhase !== 'post_read_verified') {
      pending.resolve(this.writeOutcome(pending, 'unknown', { invalidSuccess: true }));
      return;
    }
    pending.resolve({
      status,
      evidence: result.evidence ?? this.writeOutcome(pending, status, {}).evidence,
      details: pending.savePermitIssued
        ? { ...objectDetails(result.details), saveIntentIssued: true, retryable: false }
        : result.details,
    });
  }

  private async handlePhase(socket: WebSocket, message: BridgePhaseEnvelope): Promise<void> {
    const pending = this.pending.get(message.request_id);
    if (!pending || pending.kind !== 'write' || pending.operationId !== message.operation_id || pending.attemptId !== message.attempt_id) {
      throw new Error('phase does not match an active write');
    }
    const priorIndex = pending.lastPhase ? PHASE_ORDER.indexOf(pending.lastPhase) : -1;
    const nextIndex = PHASE_ORDER.indexOf(message.phase);
    if (nextIndex < 0 || nextIndex !== priorIndex + 1) throw new Error('phase order violation');
    if (message.phase === 'save_clicked' && !pending.savePermitIssued) {
      throw new Error('save clicked without permit');
    }

    let permit: WritePermit | undefined;
    try {
      if (message.phase === 'save_intent') {
        permit = await pending.beforeWrite(message.evidence);
        if (permit.operationId !== pending.operationId || permit.attemptId !== pending.attemptId) {
          throw new AdportError('PENDING_MISMATCH', '保存许可与当前 operation/attempt 不匹配。');
        }
        pending.savePermitIssued = true;
      }
      await pending.onPhase?.(message.phase, message.evidence);
      pending.lastPhase = message.phase;
      const ack: Omit<BridgePhaseAckEnvelope, 'signature'> = {
        type: 'phase_ack',
        protocol: BRIDGE_PROTOCOL,
        request_id: pending.requestId,
        operation_id: pending.operationId,
        attempt_id: pending.attemptId,
        phase: message.phase,
        status: 'ok',
        ...(permit ? { permit } : {}),
      };
      this.send(socket, signEnvelope(ack, this.options.secret));
    } catch (error) {
      const ack: Omit<BridgePhaseAckEnvelope, 'signature'> = {
        type: 'phase_ack',
        protocol: BRIDGE_PROTOCOL,
        request_id: pending.requestId,
        operation_id: pending.operationId,
        attempt_id: pending.attemptId,
        phase: message.phase,
        status: 'error',
        error: { code: error instanceof AdportError ? error.code : 'PROVIDER_ERROR', message: error instanceof Error ? error.message : String(error) },
      };
      this.send(socket, signEnvelope(ack, this.options.secret));
      clearTimeout(pending.timer);
      this.pending.delete(pending.requestId);
      pending.resolve(this.writeOutcome(pending, pending.savePermitIssued ? 'unknown' : 'not_applied', { phaseError: ack.error }));
    }
  }

  private finishReadError(pending: PendingRead, error: unknown): void {
    if (!this.pending.has(pending.requestId)) return;
    clearTimeout(pending.timer);
    this.pending.delete(pending.requestId);
    pending.reject(error);
  }

  private finishDisconnectedWrite(requestId: string, reason: string): void {
    const pending = this.pending.get(requestId);
    if (!pending || pending.kind !== 'write') return;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.resolve(this.writeOutcome(
      pending,
      pending.savePermitIssued ? 'unknown' : 'not_applied',
      { disconnected: true, reason },
    ));
  }

  private writeOutcome(
    pending: PendingWrite,
    status: BridgeExecutionResult['status'],
    facts: Record<string, unknown>,
  ): BridgeExecutionResult {
    return {
      status,
      evidence: {
        kind: 'browser',
        observedAt: this.now().toISOString(),
        facts: { phase: pending.lastPhase ?? 'command_dispatched', ...facts },
      },
    };
  }

  private requireAgent(): AgentSession {
    if (!this.active || this.active.socket.readyState !== WebSocket.OPEN) {
      throw new AdportError('NOT_CONNECTED', 'Wanxiang Browser Agent 未连接或未完成认证。');
    }
    return this.active;
  }

  private send(socket: WebSocket, message: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) throw new AdportError('NOT_CONNECTED', 'Browser Agent socket 已断开。');
    socket.send(JSON.stringify(message));
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

function remoteError(error?: BridgeResultEnvelope['error']): AdportError {
  const code = error?.code;
  if (code === 'CAPABILITY_UNAVAILABLE' || code === 'NOT_CONNECTED' || code === 'INVALID_INPUT') {
    return new AdportError(code, error?.message ?? code, error?.details);
  }
  return new AdportError('PROVIDER_ERROR', error?.message ?? code ?? 'Browser Agent 返回错误。', error?.details);
}

function objectDetails(details: unknown): Record<string, unknown> {
  return details !== null && typeof details === 'object' && !Array.isArray(details)
    ? details as Record<string, unknown>
    : details === undefined ? {} : { remoteDetails: details };
}

function normalizeRawData(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  throw new Error('unsupported websocket payload');
}
