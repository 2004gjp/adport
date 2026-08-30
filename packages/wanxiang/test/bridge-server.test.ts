import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BRIDGE_PROTOCOL,
  WanxiangBridgeServer,
  signEnvelope,
  verifyEnvelopeSignature,
  type BridgeCommandEnvelope,
  type BridgePhaseAckEnvelope,
} from '../src/index.js';

const SECRET = 'bridge-test-secret-with-at-least-32-characters';
const servers: WanxiangBridgeServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

async function startServer(secret = SECRET) {
  const server = new WanxiangBridgeServer({ secret, port: 0, requestTimeoutMs: 1000 });
  servers.push(server);
  const address = await server.start();
  expect(address.host).toBe('127.0.0.1');
  return { server, address };
}

function connectAgent(input: {
  url: string;
  secret?: string;
  writeExecution?: boolean;
  onCommand?: (command: BridgeCommandEnvelope, socket: WebSocket) => void;
  received?: BridgeCommandEnvelope[];
}) {
  const socket = new WebSocket(input.url);
  sockets.push(socket);
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw)) as Record<string, unknown>;
    if (message.type === 'challenge') {
      socket.send(JSON.stringify(signEnvelope({
        type: 'hello' as const,
        protocol: BRIDGE_PROTOCOL,
        challenge_id: String(message.challenge_id),
        nonce: String(message.nonce),
        agent_id: 'agent-test',
        sent_at: new Date().toISOString(),
        capabilities: {
          keywordReports: false,
          activeNavigation: true,
          writeExecution: input.writeExecution ?? false,
        },
      }, input.secret ?? SECRET)));
      return;
    }
    if (message.type === 'command') {
      const command = message as unknown as BridgeCommandEnvelope;
      expect(verifyEnvelopeSignature(command as unknown as Record<string, unknown>, input.secret ?? SECRET)).toBe(true);
      input.received?.push(command);
      input.onCommand?.(command, socket);
    }
  });
  return socket;
}

function sendResult(socket: WebSocket, command: BridgeCommandEnvelope, result: unknown) {
  socket.send(JSON.stringify(signEnvelope({
    type: 'result' as const,
    protocol: BRIDGE_PROTOCOL,
    request_id: command.request_id,
    operation_id: command.operation_id,
    ...(command.attempt_id ? { attempt_id: command.attempt_id } : {}),
    observed_at: new Date().toISOString(),
    status: 'ok' as const,
    result,
  }, SECRET)));
}

function sendPhase(socket: WebSocket, command: BridgeCommandEnvelope, phase: 'identity_verified' | 'pre_read_verified' | 'save_intent' | 'save_clicked' | 'post_read_verified') {
  socket.send(JSON.stringify(signEnvelope({
    type: 'phase' as const,
    protocol: BRIDGE_PROTOCOL,
    request_id: command.request_id,
    operation_id: command.operation_id,
    attempt_id: command.attempt_id!,
    phase,
    observed_at: new Date().toISOString(),
    evidence: { kind: 'browser', observedAt: new Date().toISOString(), facts: { phase } },
  }, SECRET)));
}

describe('WanxiangBridgeServer', () => {
  it('authenticates an agent and sends signed, expiring read commands', async () => {
    const { server, address } = await startServer();
    let observed: BridgeCommandEnvelope | undefined;
    connectAgent({
      url: address.url,
      onCommand(command, socket) {
        observed = command;
        sendResult(socket, command, { accountId: 'acct-1', planId: 'plan-1' });
      },
    });
    await server.waitForAgent();

    const result = await server.request('wanxiang.plans.list', { accountId: 'acct-1' });

    expect(result).toEqual({ accountId: 'acct-1', planId: 'plan-1' });
    expect(observed).toMatchObject({
      protocol: BRIDGE_PROTOCOL,
      type: 'command',
      method: 'wanxiang.plans.list',
      request_id: expect.any(String),
      operation_id: expect.any(String),
      expires_at: expect.any(String),
      signature: expect.any(String),
    });
  });

  it('rejects a hello signed with the wrong secret', async () => {
    const { server, address } = await startServer();
    connectAgent({ url: address.url, secret: 'wrong-secret-that-will-not-authenticate' });

    await expect(server.waitForAgent(250)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(server.agent()).toBeUndefined();
  });

  it('never replays a disconnected read command to a newly connected agent', async () => {
    const { server, address } = await startServer();
    connectAgent({ url: address.url, onCommand(_command, socket) { socket.close(); } });
    await server.waitForAgent();
    await expect(server.request('wanxiang.accounts.list', {})).rejects.toMatchObject({ code: 'NOT_CONNECTED' });

    const replayed: BridgeCommandEnvelope[] = [];
    connectAgent({ url: address.url, received: replayed });
    await server.waitForAgent();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(replayed).toEqual([]);
  });

  it('returns not_applied when the agent disconnects before a durable save permit', async () => {
    const { server, address } = await startServer();
    connectAgent({ url: address.url, writeExecution: true, onCommand(_command, socket) { socket.close(); } });
    await server.waitForAgent();

    const result = await server.executeKeyword({
      requestId: randomUUID(),
      operationId: randomUUID(),
      attemptId: randomUUID(),
      applyRequestId: randomUUID(),
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      payload: { keywordId: 'kw-1' },
      beforeWrite: async () => { throw new Error('不应调用'); },
    });

    expect(result.status).toBe('not_applied');
  });

  it('persists save intent before granting a permit and returns unknown after later disconnect', async () => {
    const { server, address } = await startServer();
    const events: string[] = [];
    let activeCommand: BridgeCommandEnvelope | undefined;
    const sendPhase = (socket: WebSocket, command: BridgeCommandEnvelope, phase: 'identity_verified' | 'pre_read_verified' | 'save_intent') => {
      socket.send(JSON.stringify(signEnvelope({
        type: 'phase' as const,
        protocol: BRIDGE_PROTOCOL,
        request_id: command.request_id,
        operation_id: command.operation_id,
        attempt_id: command.attempt_id!,
        phase,
        observed_at: new Date().toISOString(),
        evidence: { kind: 'browser', observedAt: new Date().toISOString(), facts: { currentBid: 1.2 } },
      }, SECRET)));
    };
    connectAgent({
      url: address.url,
      writeExecution: true,
      onCommand(command, socket) {
        activeCommand = command;
        sendPhase(socket, command, 'identity_verified');
      },
    });
    const phaseAcks: BridgePhaseAckEnvelope[] = [];
    sockets[0]!.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as Record<string, unknown>;
      if (message.type !== 'phase_ack') return;
      phaseAcks.push(message as unknown as BridgePhaseAckEnvelope);
      if (message.phase === 'identity_verified') {
        sendPhase(sockets[0]!, activeCommand!, 'pre_read_verified');
        return;
      }
      if (message.phase === 'pre_read_verified') {
        sendPhase(sockets[0]!, activeCommand!, 'save_intent');
        return;
      }
      expect(events).toEqual(['save_intent_persisted']);
      sockets[0]!.close();
    });
    await server.waitForAgent();

    const operationId = randomUUID();
    const attemptId = randomUUID();
    const result = await server.executeKeyword({
      requestId: randomUUID(),
      operationId,
      attemptId,
      applyRequestId: randomUUID(),
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      payload: { keywordId: 'kw-1' },
      beforeWrite: async () => {
        events.push('save_intent_persisted');
        return {
          permitId: 'permit-1',
          operationId,
          attemptId,
          fencingToken: 7,
          issuedAt: new Date().toISOString(),
        };
      },
    });

    expect(phaseAcks).toHaveLength(3);
    expect(phaseAcks[2]).toMatchObject({ status: 'ok', permit: { permitId: 'permit-1' } });
    expect(result.status).toBe('unknown');
    expect(result.evidence.facts).toMatchObject({ phase: 'save_intent', disconnected: true });
  });

  it('never treats save click as success without post-read evidence', async () => {
    const { server, address } = await startServer();
    let activeCommand: BridgeCommandEnvelope | undefined;
    connectAgent({
      url: address.url,
      writeExecution: true,
      onCommand(command, socket) {
        activeCommand = command;
        sendPhase(socket, command, 'identity_verified');
      },
    });
    sockets[0]!.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as Record<string, unknown>;
      if (message.type !== 'phase_ack') return;
      const next = {
        identity_verified: 'pre_read_verified',
        pre_read_verified: 'save_intent',
        save_intent: 'save_clicked',
      }[String(message.phase)] as 'pre_read_verified' | 'save_intent' | 'save_clicked' | undefined;
      if (next) {
        sendPhase(sockets[0]!, activeCommand!, next);
      } else if (message.phase === 'save_clicked') {
        sendResult(sockets[0]!, activeCommand!, {
          status: 'succeeded',
          evidence: { kind: 'browser', observedAt: new Date().toISOString(), facts: { clicked: true } },
        });
      }
    });
    await server.waitForAgent();
    const operationId = randomUUID();
    const attemptId = randomUUID();
    const result = await server.executeKeyword({
      requestId: randomUUID(),
      operationId,
      attemptId,
      applyRequestId: randomUUID(),
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      payload: { keywordId: 'kw-1' },
      beforeWrite: async () => ({
        permitId: 'permit-clicked', operationId, attemptId, fencingToken: 8, issuedAt: new Date().toISOString(),
      }),
    });
    expect(result.status).toBe('unknown');
    expect(result.evidence.facts).toMatchObject({ invalidSuccess: true });
  });

  it('marks a proven rejection after save intent as terminal and non-retryable', async () => {
    const { server, address } = await startServer();
    let activeCommand: BridgeCommandEnvelope | undefined;
    connectAgent({
      url: address.url,
      writeExecution: true,
      onCommand(command, socket) {
        activeCommand = command;
        sendPhase(socket, command, 'identity_verified');
      },
    });
    sockets[0]!.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as Record<string, unknown>;
      if (message.type !== 'phase_ack') return;
      if (message.phase === 'identity_verified') sendPhase(sockets[0]!, activeCommand!, 'pre_read_verified');
      else if (message.phase === 'pre_read_verified') sendPhase(sockets[0]!, activeCommand!, 'save_intent');
      else if (message.phase === 'save_intent') {
        sendResult(sockets[0]!, activeCommand!, {
          status: 'not_applied',
          evidence: { kind: 'browser', observedAt: new Date().toISOString(), facts: { platformRejected: true } },
        });
      }
    });
    await server.waitForAgent();
    const operationId = randomUUID();
    const attemptId = randomUUID();
    const result = await server.executeKeyword({
      requestId: randomUUID(), operationId, attemptId, applyRequestId: randomUUID(),
      expiresAt: new Date(Date.now() + 10_000).toISOString(), payload: { keywordId: 'kw-1' },
      beforeWrite: async () => ({
        permitId: 'permit-rejected', operationId, attemptId, fencingToken: 9, issuedAt: new Date().toISOString(),
      }),
    });
    expect(result.status).toBe('not_applied');
    expect(result.details).toMatchObject({ saveIntentIssued: true, retryable: false });
  });
});
