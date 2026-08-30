import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const chromeExecutable = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const chromeAvailable = await fs.access(chromeExecutable).then(() => true, () => false);
function listen(server) { return new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address())); }); }
async function until(deadline, probe) { let last; while (Date.now() < deadline) { try { const value = await probe(); if (value) return value; } catch (error) { last = error; } await new Promise((resolve) => setTimeout(resolve, 40)); } throw last || new Error("等待 Chrome Adapter 超时"); }
async function evaluate(url, expression) { return new Promise((resolve, reject) => { const ws = new WebSocket(url); ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }))); ws.addEventListener("message", (event) => { const message = JSON.parse(String(event.data)); if (message.id !== 1) return; ws.close(); if (message.error) reject(new Error(message.error.message)); else if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.exception?.description || message.result.exceptionDetails.text)); else resolve(message.result?.result?.value); }); ws.addEventListener("error", reject); }); }

const fixture = `<!doctype html><html><head><style>
  table,tr,td,button,input,[role=dialog]{display:revert}[hidden]{display:none!important}
  [role=dialog]{position:fixed;inset:20px;background:white}
</style></head><body data-campaign-id="p1" data-adgroup-id="u1">
<table><tr data-keyword-id="k1" data-campaign-id="p1" data-adgroup-id="u1">
<td id="bidword_k1_word">测试关键词</td><td id="bidword_k1_bid_price" data-current-value="1.00">1.00</td>
<td><button mx-click="editPrice">编辑</button></td></tr></table>
<section role="dialog" hidden><input type="radio" name="price" value="-1"><input data-bid-input name="bidPrice"><button data-save>确定</button></section>
<script>
  window.inputCount=0;window.saveCount=0;const dialog=document.querySelector('[role=dialog]');const bid=document.querySelector('[data-bid-input]');const price=document.querySelector('[data-current-value]');
  document.querySelector('[mx-click]').onclick=()=>{dialog.hidden=false};
  bid.addEventListener('input',()=>inputCount++);bid.addEventListener('change',()=>inputCount++);
  document.querySelector('[data-save]').onclick=()=>{saveCount++;setTimeout(()=>{price.dataset.currentValue=bid.value;price.textContent=bid.value;dialog.hidden=true},20)};
  window.reset=()=>{inputCount=0;saveCount=0;dialog.hidden=true;bid.value='';price.dataset.currentValue='1.00';price.textContent='1.00'};
  window.target=()=>({campaignId:'p1',adgroupId:'u1',targetId:'k1',before:1,targeted:1.2,requestedAfter:1.2});
</script></body></html>`;

test("真实 Chrome DOM 中持久保存屏障早于输入，并保持单次保存与回读", { timeout: 30_000, skip: !chromeAvailable }, async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "adport-adapter-"));
  const profile = path.join(tempRoot, "profile");
  const server = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(fixture); });
  const address = await listen(server);
  const pageUrl = `http://127.0.0.1:${address.port}/?campaignId=p1&adgroupId=u1`;
  const chrome = spawn(chromeExecutable, ["--headless=new", "--no-first-run", "--disable-gpu", "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, pageUrl], { stdio: "ignore", windowsHide: true });
  t.after(async () => { chrome.kill(); server.closeAllConnections?.(); await new Promise((resolve) => server.close(resolve)); await fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const port = await until(Date.now() + 10_000, async () => Number((await fs.readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]) || null);
  const page = await until(Date.now() + 15_000, async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((entry) => entry.type === "page" && entry.url === pageUrl));
  await until(Date.now() + 15_000, async () => evaluate(page.webSocketDebuggerUrl, "document.readyState === 'complete'"));
  const adapterSource = await fs.readFile(path.join(root, "modules/current-page-keyword-adapter.js"), "utf8");
  const observed = await until(Date.now() + 15_000, async () => evaluate(page.webSocketDebuggerUrl, `(async()=>{
    document.body.dataset.campaignId='p1';
    document.body.dataset.adgroupId='u1';
    document.body.innerHTML='<table><tr data-keyword-id="k1" data-campaign-id="p1" data-adgroup-id="u1"><td id="bidword_k1_word">测试关键词</td><td id="bidword_k1_bid_price" data-current-value="1.00">1.00</td><td><button mx-click="editPrice">编辑</button></td></tr></table><section role="dialog" hidden><input type="radio" name="price" value="-1"><input data-bid-input name="bidPrice"><button data-save>确定</button></section>';
    let inputCount=0;
    let saveCount=0;
    const dialog=document.querySelector('[role=dialog]');
    const bid=document.querySelector('[data-bid-input]');
    const price=document.querySelector('[data-current-value]');
    document.querySelector('[mx-click]').onclick=()=>{dialog.hidden=false};
    bid.oninput=()=>{inputCount+=1};
    bid.onchange=()=>{inputCount+=1};
    document.querySelector('[data-save]').onclick=()=>{saveCount+=1;setTimeout(()=>{price.dataset.currentValue=bid.value;price.textContent=bid.value;dialog.hidden=true},20)};
    const resetState=()=>{inputCount=0;saveCount=0;dialog.hidden=true;bid.value='';price.dataset.currentValue='1.00';price.textContent='1.00'};
    const targetValue=()=>({campaignId:'p1',adgroupId:'u1',targetId:'k1',before:1,requestedAfter:1.2});
    ${adapterSource}
    resetState();
    const deniedPhases=[];
    let denied;
    try { await WxOpsKeywordPageAdapter.executeTarget({target:targetValue(),taskId:'op1',attemptId:'attempt1',onPhase:async(p)=>{deniedPhases.push(p);return undefined},timeoutMs:500}); }
    catch(e) { denied={code:e.code,phases:deniedPhases,inputCount,saveCount}; }
    resetState();
    const succeededPhases=[];
    const succeededResult=await WxOpsKeywordPageAdapter.executeTarget({target:targetValue(),taskId:'op1',attemptId:'attempt1',onPhase:async(p)=>{succeededPhases.push(p);return p==='save_intent'?{permitId:'durable-permit'}:undefined},timeoutMs:500});
    const succeeded={phases:succeededPhases,result:succeededResult,inputCount,saveCount};
    resetState();
    const conflictPhases=[];
    let conflict;
    try { await WxOpsKeywordPageAdapter.executeTarget({target:{...targetValue(),before:9},taskId:'op2',attemptId:'attempt2',onPhase:async(p)=>{conflictPhases.push(p);return{permitId:'x'}},timeoutMs:500}); }
    catch(e) { conflict={code:e.code,phases:conflictPhases,inputCount,saveCount}; }
    return {denied,succeeded,conflict};
  })()`));
  assert.deepEqual(observed.denied, { code: "EXECUTION_PERMIT_REQUIRED", phases: ["identity_verified", "pre_read_verified", "save_intent"], inputCount: 0, saveCount: 0 });
  assert.deepEqual(observed.succeeded.phases, ["identity_verified", "pre_read_verified", "save_intent", "save_clicked", "post_read_verified"]);
  assert.equal(observed.succeeded.inputCount, 2);
  assert.equal(observed.succeeded.saveCount, 1);
  assert.equal(observed.succeeded.result.status, "succeeded");
  assert.equal(observed.succeeded.result.verifiedValue, 1.2);
  assert.equal(observed.conflict.code, "SNAPSHOT_MISMATCH");
  assert.deepEqual(observed.conflict.phases, []);
  assert.equal(observed.conflict.inputCount, 0);
  assert.equal(observed.conflict.saveCount, 0);
});
