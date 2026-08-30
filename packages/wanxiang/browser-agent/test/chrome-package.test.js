import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

test("发布包身份、权限和内容脚本均属于 AdPort Browser Agent", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "AdPort 万相台 Browser Agent");
  assert.equal(manifest.version, "0.4.0");
  assert.equal(manifest.minimum_chrome_version, "116");
  assert.deepEqual(manifest.host_permissions, ["https://one.alimama.com/*", "http://127.0.0.1:17772/*"]);
  assert.deepEqual(manifest.content_scripts[0].js, [
    "modules/browser-flavor.js",
    "modules/page-mode.js",
    "modules/current-page-keyword-adapter.js",
    "modules/agent-panel.js",
    "modules/adport-content-agent.js",
  ]);
});

test("发布目录不再包含旧控制器、规则、工作台和业务状态模块", async () => {
  const forbidden = [
    "content.js",
    "modules/controller-client.js",
    "modules/keyword-execution.js",
    "modules/keyword-workspace.js",
    "modules/state.js",
  ];
  for (const filename of forbidden) {
    await assert.rejects(fs.access(path.join(root, filename)));
  }
  const background = await fs.readFile(path.join(root, "background.js"), "utf8");
  assert.doesNotMatch(background, /fetch\(|127\.0\.0\.1:17771|localStorage/);
  assert.match(background, /WebSocket/);
  assert.match(background, /20_000/);
});

test("Chrome 身份模块使用新的 Agent 挂窗标记", async () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(await fs.readFile(path.join(root, "modules/browser-flavor.js"), "utf8"), sandbox);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.WxOpsBrowserFlavor)), {
    family: "chrome",
    displayName: "Google Chrome",
    panelHostId: "adport-wanxiang-agent-host",
    buildMarker: "adport-wanxiang-agent-0.4.0",
  });
});

test("保存屏障在任何出价输入和保存点击之前", async () => {
  const source = await fs.readFile(path.join(root, "modules/current-page-keyword-adapter.js"), "utf8");
  const barrier = source.indexOf('await onPhase("save_intent")');
  const input = source.indexOf("setDialogBid(dialog, target.requestedAfter)");
  const save = source.indexOf("save.click()");
  assert.ok(barrier > 0 && barrier < input && input < save);
  assert.match(source, /savePermit\?\.permitId/);
});
