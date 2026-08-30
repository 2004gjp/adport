(() => {
  "use strict";

  try { importScripts("generated-config.js"); } catch { /* 未安装时保持安全离线 */ }
  importScripts("modules/adport-agent-core.js");

  const core = globalThis.WanxiangAgentCore;
  const config = globalThis.ADPORT_WANXIANG_AGENT_CONFIG || {};
  const actionApi = chrome.action || chrome.browserAction;
  const phaseWaiters = new Map();
  const saveIntentRequests = new Set();
  const status = { connected: false, authenticated: false, writeEnabled: config.writeEnabled === true };
  let socket;
  let reconnectTimer;
  let heartbeatTimer;
  let reconnectDelay = 500;

  const storage = {
    async get(key) { return chrome.storage.local.get(key); },
    async set(value) { await chrome.storage.local.set(value); },
  };
  let processor;
  try {
    processor = core.createCommandProcessor({
      secret: String(config.sharedSecret || ""),
      storage,
      writeEnabled: config.writeEnabled === true,
    });
  } catch (error) {
    console.warn("AdPort 万相台 Browser Agent 尚未安装共享密钥", error);
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    if (!processor || !config.bridgeUrl) return;
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
  }

  function rejectPhaseWaiters(code, message) {
    for (const waiter of phaseWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: { code, message } });
    }
    phaseWaiters.clear();
  }

  async function broadcastStatus() {
    const tabs = await chrome.tabs.query({ url: "https://one.alimama.com/*" });
    await Promise.all(tabs.filter((tab) => tab.id).map((tab) => chrome.tabs.sendMessage(tab.id, {
      type: "WX_ADPORT_BRIDGE_STATUS",
      status: { ...status, connected: status.authenticated, page: "万相台" },
    }).catch(() => undefined)));
  }

  function connect() {
    if (!processor || socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) return;
    const current = new WebSocket(config.bridgeUrl);
    socket = current;
    current.addEventListener("open", () => {
      status.connected = true;
      status.authenticated = false;
      reconnectDelay = 500;
    });
    current.addEventListener("message", (event) => {
      try {
        const message = JSON.parse(String(event.data));
        void handleSocketMessage(current, message).catch(() => current.close(4003, "protocol error"));
      } catch {
        current.close(4003, "invalid json");
      }
    });
    current.addEventListener("close", () => {
      if (socket === current) socket = undefined;
      status.connected = false;
      status.authenticated = false;
      clearInterval(heartbeatTimer);
      rejectPhaseWaiters("BRIDGE_DISCONNECTED", "Bridge 已断线；写命令不会自动重放");
      void broadcastStatus();
      scheduleReconnect();
    });
    current.addEventListener("error", () => current.close());
  }

  async function handleSocketMessage(current, message) {
    if (current !== socket) return;
    if (message.type === "challenge") {
      core.assertFresh(message.expires_at, Date.now(), 10_000);
      current.send(JSON.stringify(await core.signEnvelope({
        type: "hello",
        protocol: core.PROTOCOL,
        challenge_id: message.challenge_id,
        nonce: message.nonce,
        agent_id: config.agentId || "wanxiang-chrome-local",
        sent_at: new Date().toISOString(),
        capabilities: {
          keywordReports: false,
          activeNavigation: true,
          writeExecution: config.writeEnabled === true,
        },
      }, config.sharedSecret)));
      return;
    }
    if (!await core.verifyEnvelope(message, config.sharedSecret)) {
      current.close(4003, "invalid signature");
      return;
    }
    if (message.type === "hello_ack") {
      status.authenticated = true;
      void broadcastStatus();
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        void sendSigned({
          type: "heartbeat",
          protocol: core.PROTOCOL,
          agent_id: config.agentId || "wanxiang-chrome-local",
          sent_at: new Date().toISOString(),
        }).catch(() => current.close());
      }, 20_000);
      return;
    }
    if (message.type === "phase_ack") {
      const key = `${message.request_id}:${message.attempt_id}:${message.phase}`;
      const waiter = phaseWaiters.get(key);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      phaseWaiters.delete(key);
      if (message.status === "ok" && message.phase === "save_intent") {
        saveIntentRequests.add(message.request_id);
      }
      waiter.resolve(message.status === "ok"
        ? { ok: true, permit: message.permit }
        : { ok: false, error: message.error });
      return;
    }
    if (message.type !== "command") return;
    try {
      const result = await processor.process(message, dispatchToContent);
      await sendResult(message, { status: "ok", result });
    } catch (error) {
      await sendResult(message, {
        status: "error",
        error: { code: error?.code || "AGENT_ERROR", message: error?.message || String(error), details: error?.details },
      });
    } finally {
      saveIntentRequests.delete(message.request_id);
    }
  }

  async function sendSigned(body) {
    if (!socket || socket.readyState !== WebSocket.OPEN || !status.authenticated) {
      throw Object.assign(new Error("Bridge 未认证"), { code: "BRIDGE_DISCONNECTED" });
    }
    socket.send(JSON.stringify(await core.signEnvelope(body, config.sharedSecret)));
  }

  async function sendResult(command, outcome) {
    await sendSigned({
      type: "result",
      protocol: core.PROTOCOL,
      request_id: command.request_id,
      operation_id: command.operation_id,
      ...(command.attempt_id ? { attempt_id: command.attempt_id } : {}),
      observed_at: new Date().toISOString(),
      ...outcome,
    });
  }

  async function dispatchToContent(command) {
    const tabs = await chrome.tabs.query({ url: "https://one.alimama.com/*" });
    const active = tabs.filter((tab) => tab.active && tab.id);
    const candidates = active.length === 1 ? active : tabs.filter((tab) => tab.id);
    if (candidates.length !== 1) {
      throw Object.assign(new Error("无法唯一确定万相台标签页，请只保留一个活动目标页"), { code: "PAGE_IDENTITY_AMBIGUOUS" });
    }
    try {
      const response = await chrome.tabs.sendMessage(candidates[0].id, { type: "WX_ADPORT_COMMAND", command });
      if (!response?.ok) throw Object.assign(new Error(response?.error?.message || "页面 Agent 执行失败"), response?.error || {});
      return response.result;
    } catch (error) {
      const tagged = error instanceof Error ? error : new Error(String(error));
      if (saveIntentRequests.has(command.request_id)) tagged.saveIntentIssued = true;
      throw tagged;
    }
  }

  function relayPhase(phase) {
    if (!socket || !status.authenticated) {
      return Promise.resolve({ ok: false, error: { code: "BRIDGE_DISCONNECTED", message: "Bridge 未连接" } });
    }
    const key = `${phase.request_id}:${phase.attempt_id}:${phase.phase}`;
    if (phaseWaiters.has(key)) return Promise.resolve({ ok: false, error: { code: "PHASE_DUPLICATE", message: "阶段消息重复" } });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        phaseWaiters.delete(key);
        resolve({ ok: false, error: { code: "PHASE_TIMEOUT", message: "等待控制面阶段确认超时" } });
      }, 10_000);
      phaseWaiters.set(key, { resolve, timer });
      void sendSigned({ type: "phase", protocol: core.PROTOCOL, ...phase }).catch((error) => {
        clearTimeout(timer);
        phaseWaiters.delete(key);
        resolve({ ok: false, error: { code: error?.code || "BRIDGE_DISCONNECTED", message: error?.message || String(error) } });
      });
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "WX_ADPORT_STATUS") {
      sendResponse({ ...status, connected: status.authenticated, page: "万相台" });
      return undefined;
    }
    if (message?.type !== "WX_ADPORT_PHASE") return undefined;
    void relayPhase(message.phase).then(sendResponse);
    return true;
  });

  actionApi?.onClicked.addListener(async (tab) => {
    if (!tab.id || !tab.url?.startsWith("https://one.alimama.com/")) return;
    try { await chrome.tabs.sendMessage(tab.id, { type: "WX_ADPORT_TOGGLE" }); }
    catch (error) { console.warn("万相台 Browser Agent 尚未在当前页面就绪", error); }
  });

  connect();
})();
