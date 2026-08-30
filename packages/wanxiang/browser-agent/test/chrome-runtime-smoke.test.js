import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(here, "..");
const chromeExecutable = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const chromeAvailable = await fs.access(chromeExecutable).then(() => true, () => false);

function listen(server) { return new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address())); }); }
async function until(deadline, probe) { let last; while (Date.now() < deadline) { try { const value = await probe(); if (value) return value; } catch (error) { last = error; } await new Promise((resolve) => setTimeout(resolve, 50)); } throw last || new Error("等待 Chrome 测试状态超时"); }
async function evaluate(url, expression) { return new Promise((resolve, reject) => { const ws = new WebSocket(url); ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }))); ws.addEventListener("message", (event) => { const message = JSON.parse(String(event.data)); if (message.id !== 1) return; ws.close(); if (message.error) reject(new Error(message.error.message)); else if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.text)); else resolve(message.result?.result?.value); }); ws.addEventListener("error", reject); }); }

test("真实 Chrome 内核加载精简 Agent UI，默认明确只读", { timeout: 30_000, skip: !chromeAvailable }, async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "adport-wanxiang-smoke-"));
  const profileDir = path.join(tempRoot, "profile");
  const server = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end("<!doctype html><html><head><title>万相台测试页</title></head><body data-account-id='acct-1'><h1>数据汇总</h1></body></html>"); });
  const address = await listen(server);
  const pageUrl = `http://127.0.0.1:${address.port}/`;
  const chrome = spawn(chromeExecutable, ["--headless=new", "--no-first-run", "--disable-gpu", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, pageUrl], { stdio: "ignore", windowsHide: true });
  t.after(async () => { chrome.kill(); server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const debugPort = await until(Date.now() + 10_000, async () => Number((await fs.readFile(path.join(profileDir, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]) || null);
  const target = await until(Date.now() + 15_000, async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((entry) => entry.type === "page" && entry.url === pageUrl));
  await until(Date.now() + 15_000, async () => evaluate(target.webSocketDebuggerUrl, "document.readyState === 'complete'"));
  const manifest = JSON.parse(await fs.readFile(path.join(sourceRoot, "manifest.json"), "utf8"));
  const sources = [];
  for (const scriptName of manifest.content_scripts[0].js) {
    const source = await fs.readFile(path.join(sourceRoot, scriptName), "utf8");
    sources.push(`${source}\n//# sourceURL=${scriptName}`);
  }
  const observed = await until(Date.now() + 15_000, async () => evaluate(target.webSocketDebuggerUrl, `(() => {
    ${sources.join("\n")}
    const host = document.getElementById("adport-wanxiang-agent-host");
    return {
      build: host?.dataset.wxOpsBuild || null,
      text: host?.shadowRoot?.textContent || "",
      diagnostics: {
        flavor: Boolean(globalThis.WxOpsBrowserFlavor),
        adapter: Boolean(globalThis.WxOpsKeywordPageAdapter),
        installer: Boolean(globalThis.WanxiangAgentPanelInstaller),
        contentAgent: Boolean(globalThis.WanxiangContentAgent),
        panel: Boolean(globalThis.WanxiangAgentPanel),
      },
    };
  })()`));
  assert.ok(observed.build, JSON.stringify(observed.diagnostics));
  assert.equal(observed.build, "adport-wanxiang-agent-0.4.0");
  assert.match(observed.text, /万相台 Browser Agent/);
  assert.match(observed.text, /规则、建议、preview、人工批准和最终审计由 AdPort 控制面负责/);
  assert.match(observed.text, /只读/);
  assert.match(observed.text, /不编排批量修改/);
  assert.doesNotMatch(observed.text, /规则设置|批量执行/);
});
