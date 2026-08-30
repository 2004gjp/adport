import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const SECRET = "agent-core-test-secret-with-32-characters";

async function loadCore() {
  const sandbox = { crypto: webcrypto, TextEncoder, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(await fs.readFile(path.join(root, "modules/adport-agent-core.js"), "utf8"), sandbox);
  return sandbox.WanxiangAgentCore;
}

function memoryStorage(seed = {}) {
  const values = structuredClone(seed);
  return {
    values,
    async get(key) { return { [key]: structuredClone(values[key]) }; },
    async set(input) { Object.assign(values, structuredClone(input)); },
  };
}

async function command(core, overrides = {}) {
  return core.signEnvelope({
    type: "command",
    protocol: core.PROTOCOL,
    request_id: overrides.request_id || crypto.randomUUID(),
    operation_id: overrides.operation_id || crypto.randomUUID(),
    attempt_id: overrides.attempt_id || crypto.randomUUID(),
    apply_request_id: overrides.apply_request_id || crypto.randomUUID(),
    expires_at: overrides.expires_at || new Date(Date.now() + 30_000).toISOString(),
    method: overrides.method || "wanxiang.keyword.apply",
    payload: overrides.payload || { accountId: "a1", planId: "p1", unitId: "u1", keywordId: "k1", expectedCurrentBid: 1, targetBid: 1.2 },
  }, SECRET);
}

test("只读安装拒绝写命令且不分派到页面", async () => {
  const core = await loadCore();
  const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: false });
  let dispatched = 0;
  await assert.rejects(processor.process(await command(core), async () => { dispatched += 1; }), (error) => error.code === "WRITE_DISABLED");
  assert.equal(dispatched, 0);
});

test("同一 attempt 和 apply_request 的网络重发只返回原结果", async () => {
  const core = await loadCore();
  const storage = memoryStorage();
  const processor = core.createCommandProcessor({ secret: SECRET, storage, writeEnabled: true });
  const input = await command(core);
  let writes = 0;
  const dispatch = async () => { writes += 1; return { status: "not_applied", retryable: true }; };
  assert.equal((await processor.process(input, dispatch)).status, "not_applied");
  assert.equal((await processor.process(input, dispatch)).status, "not_applied");
  assert.equal(writes, 1);
  const persisted = storage.values.adport_wanxiang_tombstones_v1;
  assert.equal(JSON.stringify(persisted).includes("evidence"), false);
  assert.equal(JSON.stringify(persisted).includes("targetBid"), false);
});

test("apply_request_id 和 attempt_id 不能被其他执行身份复用", async () => {
  const core = await loadCore();
  const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: true });
  const first = await command(core);
  await processor.process(first, async () => ({ status: "not_applied", retryable: true }));
  await assert.rejects(
    processor.process(await command(core, {
      apply_request_id: first.apply_request_id,
      operation_id: crypto.randomUUID(),
    }), async () => ({ status: "succeeded" })),
    (error) => error.code === "APPLY_REQUEST_IDENTITY_MISMATCH",
  );
  await assert.rejects(
    processor.process(await command(core, {
      attempt_id: first.attempt_id,
      apply_request_id: crypto.randomUUID(),
      operation_id: first.operation_id,
    }), async () => ({ status: "succeeded" })),
    (error) => error.code === "ATTEMPT_IDENTITY_MISMATCH",
  );
});

test("保存前 not_applied 只能显式创建新 attempt，且业务参数必须不变", async () => {
  const core = await loadCore();
  const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: true });
  const operationId = crypto.randomUUID();
  const firstAttempt = crypto.randomUUID();
  const first = await command(core, { operation_id: operationId, attempt_id: firstAttempt });
  await processor.process(first, async () => ({ status: "not_applied", retryable: true }));

  await assert.rejects(
    processor.process(await command(core, { operation_id: operationId }), async () => ({ status: "succeeded" })),
    (error) => error.code === "EXPLICIT_RETRY_REQUIRED",
  );
  await assert.rejects(
    processor.process(await command(core, {
      operation_id: operationId,
      payload: { ...first.payload, retry_of_attempt_id: firstAttempt, targetBid: 1.3 },
    }), async () => ({ status: "succeeded" })),
    (error) => error.code === "OPERATION_TARGET_MISMATCH",
  );
  let retries = 0;
  const retried = await processor.process(await command(core, {
    operation_id: operationId,
    payload: { ...first.payload, retry_of_attempt_id: firstAttempt },
  }), async () => { retries += 1; return { status: "succeeded" }; });
  assert.equal(retried.status, "succeeded");
  assert.equal(retries, 1);
});

test("unknown 和越过保存屏障后的 not_applied 都封存 operation", async () => {
  const core = await loadCore();
  for (const terminal of [
    { status: "unknown" },
    { status: "not_applied", saveIntentIssued: true, retryable: false },
  ]) {
    const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: true });
    const operationId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const first = await command(core, { operation_id: operationId, attempt_id: attemptId });
    await processor.process(first, async () => terminal);
    await assert.rejects(
      processor.process(await command(core, {
        operation_id: operationId,
        payload: { ...first.payload, retry_of_attempt_id: attemptId },
      }), async () => ({ status: "succeeded" })),
      (error) => error.code === "OPERATION_TERMINAL",
    );
  }
});

test("页面取得保存许可后通信失败只能结算 unknown", async () => {
  const core = await loadCore();
  const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: true });
  const result = await processor.process(await command(core), async () => {
    throw Object.assign(new Error("content reply lost"), { code: "CONTENT_UNAVAILABLE", saveIntentIssued: true });
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.saveIntentIssued, true);
});

test("插件重启后遇到 in_progress attempt 返回 unknown，绝不重放写入", async () => {
  const core = await loadCore();
  const storage = memoryStorage();
  const input = await command(core);
  const pendingDispatch = new Promise(() => {});
  const firstProcessor = core.createCommandProcessor({ secret: SECRET, storage, writeEnabled: true });
  void firstProcessor.process(input, () => pendingDispatch);
  await new Promise((resolve) => setTimeout(resolve, 10));

  const restarted = core.createCommandProcessor({ secret: SECRET, storage, writeEnabled: true });
  let replayed = 0;
  const result = await restarted.process(input, async () => { replayed += 1; return { status: "succeeded" }; });
  assert.equal(result.status, "unknown");
  assert.equal(result.error.code, "ATTEMPT_ALREADY_STARTED");
  assert.equal(replayed, 0);
});

test("过期或篡改后的指令在任何页面分派前被拒绝", async () => {
  const core = await loadCore();
  const processor = core.createCommandProcessor({ secret: SECRET, storage: memoryStorage(), writeEnabled: true });
  let dispatched = 0;
  const expired = await command(core, { expires_at: new Date(Date.now() - 1).toISOString() });
  await assert.rejects(processor.process(expired, async () => { dispatched += 1; }), (error) => error.code === "COMMAND_EXPIRED");
  const tampered = await command(core);
  tampered.payload.targetBid = 99;
  await assert.rejects(processor.process(tampered, async () => { dispatched += 1; }), (error) => error.code === "SIGNATURE_INVALID");
  assert.equal(dispatched, 0);
});
