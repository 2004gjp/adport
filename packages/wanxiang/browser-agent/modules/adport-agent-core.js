(() => {
  "use strict";

  const PROTOCOL = "wanxiang-bridge-v1";
  const WRITE_METHOD = "wanxiang.keyword.apply";
  const TERMINAL_OPERATION_STATUSES = new Set(["succeeded", "conflict", "unknown"]);

  function coded(code, message, details = {}) {
    return Object.assign(new Error(message), { code, details });
  }

  function canonicalJson(value) {
    if (value === null) return "null";
    if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw coded("INVALID_INPUT", "签名数据不能包含非有限数字");
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (typeof value === "object") {
      const entries = Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
      return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
    }
    throw coded("INVALID_INPUT", `签名数据包含不支持的类型：${typeof value}`);
  }

  function unsigned(envelope) {
    const { signature: _signature, ...body } = envelope;
    return body;
  }

  function toHex(bytes) {
    return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
  }

  async function hmacHex(value, secret) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
  }

  async function digestHex(value) {
    return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  }

  async function signEnvelope(envelope, secret) {
    return { ...envelope, signature: await hmacHex(canonicalJson(unsigned(envelope)), secret) };
  }

  async function verifyEnvelope(envelope, secret) {
    const actual = String(envelope?.signature || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(actual)) return false;
    const expected = await hmacHex(canonicalJson(unsigned(envelope)), secret);
    let difference = actual.length ^ expected.length;
    for (let index = 0; index < Math.max(actual.length, expected.length); index += 1) {
      difference |= (actual.charCodeAt(index) || 0) ^ (expected.charCodeAt(index) || 0);
    }
    return difference === 0;
  }

  function assertFresh(expiresAt, now = Date.now(), maxFutureMs = 120_000) {
    const expires = Date.parse(expiresAt);
    if (!Number.isFinite(expires) || expires <= now) throw coded("COMMAND_EXPIRED", "Bridge 指令已过期");
    if (expires - now > maxFutureMs) throw coded("INVALID_INPUT", "Bridge 指令有效期异常");
  }

  function createTombstoneStore(storage, { key = "adport_wanxiang_tombstones_v1", limit = 200 } = {}) {
    async function read() {
      const value = await storage.get(key);
      const data = value?.[key];
      return data && data.version === 1 && Array.isArray(data.attempts) && Array.isArray(data.operations)
        ? data
        : { version: 1, attempts: [], operations: [], requests: [] };
    }

    async function write(data) {
      const compact = {
        version: 1,
        attempts: data.attempts.slice(-limit),
        operations: data.operations.slice(-limit),
        requests: (data.requests || []).slice(-limit),
      };
      await storage.set({ [key]: compact });
      return compact;
    }

    return { read, write };
  }

  function createCommandProcessor({ secret, storage, writeEnabled = false, now = () => Date.now(), limit = 200 }) {
    if (!secret || secret.length < 32) throw coded("CONFIG_INVALID", "Browser Agent 共享密钥至少需要 32 个字符");
    const tombstones = createTombstoneStore(storage, { limit });
    const memoryResults = new Map();
    let serial = Promise.resolve();

    async function process(command, dispatch) {
      const run = serial.then(() => processSerial(command, dispatch));
      serial = run.catch(() => undefined);
      return run;
    }

    async function processSerial(command, dispatch) {
      if (command?.protocol !== PROTOCOL || command?.type !== "command") {
        throw coded("PROTOCOL_MISMATCH", "不是受支持的 Bridge 指令");
      }
      if (!await verifyEnvelope(command, secret)) throw coded("SIGNATURE_INVALID", "Bridge 指令签名无效");
      assertFresh(command.expires_at, now());
      if (!command.request_id || !command.operation_id || !command.method) {
        throw coded("INVALID_INPUT", "Bridge 指令缺少必要身份字段");
      }
      if (command.method !== WRITE_METHOD) return dispatch(command);
      if (!writeEnabled) throw coded("WRITE_DISABLED", "当前安装处于只读模式，写执行未启用");
      if (!command.attempt_id || !command.apply_request_id) {
        throw coded("INVALID_INPUT", "写指令缺少 attempt_id 或 apply_request_id");
      }

      let ledger = await tombstones.read();
      const priorRequest = (ledger.requests || []).find((item) => item.applyRequestId === command.apply_request_id);
      if (priorRequest) {
        if (priorRequest.operationId !== command.operation_id || priorRequest.attemptId !== command.attempt_id) {
          throw coded("APPLY_REQUEST_IDENTITY_MISMATCH", "apply_request_id 已绑定到其他 operation/attempt");
        }
        return receiptResult(priorRequest);
      }
      const priorAttempt = ledger.attempts.find((item) => item.attemptId === command.attempt_id);
      if (priorAttempt) {
        if (priorAttempt.operationId !== command.operation_id || priorAttempt.applyRequestId !== command.apply_request_id) {
          throw coded("ATTEMPT_IDENTITY_MISMATCH", "attempt_id 已绑定到其他 operation/apply_request");
        }
        return receiptResult(priorAttempt);
      }

      const targetPayload = { ...(command.payload || {}) };
      delete targetPayload.retry_of_attempt_id;
      const targetHash = await digestHex(canonicalJson(targetPayload));
      const operation = ledger.operations.find((item) => item.operationId === command.operation_id);
      if (operation?.targetHash && operation.targetHash !== targetHash) {
        throw coded("OPERATION_TARGET_MISMATCH", "同一 operation 的目标或业务参数已经变化，必须重新 preview");
      }
      if (operation && (TERMINAL_OPERATION_STATUSES.has(operation.status) || operation.status === "not_applied_after_intent")) {
        throw coded("OPERATION_TERMINAL", `operation 已进入 ${operation.status}，不能再次执行`);
      }
      if (operation?.status === "not_applied"
        && command.payload?.retry_of_attempt_id !== operation.latestAttemptId) {
        throw coded("EXPLICIT_RETRY_REQUIRED", "新 attempt 必须明确引用上一次 not_applied attempt");
      }

      const started = {
        attemptId: command.attempt_id,
        applyRequestId: command.apply_request_id,
        operationId: command.operation_id,
        status: "in_progress",
        observedAt: new Date(now()).toISOString(),
      };
      ledger.attempts.push(started);
      ledger.requests = ledger.requests || [];
      ledger.requests.push(started);
      if (operation) {
        operation.status = "in_progress";
        operation.latestAttemptId = command.attempt_id;
      } else {
        ledger.operations.push({
          operationId: command.operation_id,
          targetHash,
          latestAttemptId: command.attempt_id,
          status: "in_progress",
        });
      }
      ledger = await tombstones.write(ledger);

      let result;
      try {
        result = await dispatch(command);
      } catch (error) {
        result = {
          status: error?.saveIntentIssued === true ? "unknown" : "not_applied",
          saveIntentIssued: error?.saveIntentIssued === true,
          error: { code: error?.code || "CONTENT_UNAVAILABLE", message: error?.message || String(error) },
        };
      }
      const status = ["succeeded", "conflict", "not_applied", "unknown"].includes(result?.status)
        ? result.status
        : "unknown";
      ledger = await tombstones.read();
      const receipt = {
        attemptId: command.attempt_id,
        applyRequestId: command.apply_request_id,
        operationId: command.operation_id,
        status,
        observedAt: new Date(now()).toISOString(),
        saveIntentIssued: result?.saveIntentIssued === true,
        error: result?.error ? { code: result.error.code } : undefined,
      };
      const fullResult = { ...result, status };
      memoryResults.set(command.apply_request_id, fullResult);
      while (memoryResults.size > limit) memoryResults.delete(memoryResults.keys().next().value);
      ledger.attempts = ledger.attempts.filter((item) => item.attemptId !== command.attempt_id);
      ledger.attempts.push(receipt);
      ledger.requests = (ledger.requests || []).filter((item) => item.applyRequestId !== command.apply_request_id);
      ledger.requests.push(receipt);
      const currentOperation = ledger.operations.find((item) => item.operationId === command.operation_id);
      if (currentOperation) {
        currentOperation.status = status === "not_applied" && result?.saveIntentIssued
          ? "not_applied_after_intent"
          : status;
        currentOperation.latestAttemptId = command.attempt_id;
      }
      await tombstones.write(ledger);
      return fullResult;
    }

    function receiptResult(receipt) {
      if (receipt.status === "in_progress") {
        return {
          status: "unknown",
          error: { code: "ATTEMPT_ALREADY_STARTED", message: "该 attempt 已开始，禁止重复触发写入" },
        };
      }
      return memoryResults.get(receipt.applyRequestId) || {
        status: receipt.status,
        ...(receipt.saveIntentIssued ? { saveIntentIssued: true } : {}),
        ...(receipt.error ? { error: receipt.error } : {}),
      };
    }

    return { process };
  }

  globalThis.WanxiangAgentCore = Object.freeze({
    PROTOCOL,
    canonicalJson,
    signEnvelope,
    verifyEnvelope,
    assertFresh,
    createTombstoneStore,
    createCommandProcessor,
  });
})();
