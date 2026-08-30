(() => {
  "use strict";

  function coded(code, message, details = {}) {
    return Object.assign(new Error(message), { code, details });
  }

  function queryId(...names) {
    const source = `${location.search}&${location.hash}`;
    for (const name of names) {
      const match = source.match(new RegExp(`[?&#]${name}=([^&#]+)`, "i"));
      if (match) {
        try { return decodeURIComponent(match[1]); } catch { return match[1]; }
      }
    }
    return "";
  }

  function accountIdentity() {
    const accountId = String(
      queryId("accountId", "memberId", "customerId")
      || document.body?.dataset.accountId
      || document.documentElement?.dataset.accountId
      || ""
    ).trim();
    if (!accountId) {
      throw coded("CAPABILITY_UNAVAILABLE", "当前页面未暴露可验证的万相台账号 ID，拒绝猜测账号身份");
    }
    const name = String(
      document.querySelector("[data-account-name]")?.getAttribute("data-account-name")
      || document.querySelector("[data-account-name]")?.textContent
      || `万相台账号 ${accountId}`
    ).trim();
    return { accountId, name };
  }

  function assertAccount(expected) {
    const account = accountIdentity();
    if (String(expected) !== account.accountId) {
      throw coded("ACCOUNT_IDENTITY_MISMATCH", "当前页面账号与目标账号不一致", { expected, actual: account.accountId });
    }
    return account;
  }

  function waitFor(probe, timeoutMs = 12_000) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        try {
          const value = probe();
          if (value) return resolve(value);
        } catch (error) {
          return reject(error);
        }
        if (Date.now() >= deadline) return reject(coded("PAGE_TIMEOUT", "等待万相台页面定位超时"));
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  async function navigateToUnit(input) {
    assertAccount(input.accountId);
    const currentCampaign = queryId("campaignId");
    const currentUnit = queryId("adgroupId", "unitId");
    if (currentCampaign !== String(input.planId) || currentUnit !== String(input.unitId)
      || !globalThis.WxOpsPageMode?.isSearchDetailRoute({ hash: location.hash, href: location.href })) {
      const params = new URLSearchParams(location.hash.includes("?") ? location.hash.slice(location.hash.indexOf("?") + 1) : "");
      params.set("campaignId", String(input.planId));
      params.set("adgroupId", String(input.unitId));
      params.delete("unitId");
      location.hash = `!/manage/search-detail?${params.toString()}`;
    }
    await waitFor(() => {
      const snapshot = globalThis.WxOpsKeywordPageAdapter?.readSnapshot();
      return snapshot?.campaignId === String(input.planId)
        && snapshot?.adgroupId === String(input.unitId)
        ? snapshot
        : null;
    });
    assertAccount(input.accountId);
  }

  function readPlans(input) {
    assertAccount(input.accountId);
    const plans = new Map();
    for (const anchor of document.querySelectorAll("a[href*='campaignId='], [data-campaign-id]")) {
      const href = anchor.getAttribute("href") || "";
      const match = href.match(/[?&#]campaignId=([^&#]+)/i);
      const planId = String(anchor.getAttribute("data-campaign-id") || (match ? decodeURIComponent(match[1]) : "")).trim();
      if (!planId) continue;
      const name = String(anchor.getAttribute("data-campaign-name") || anchor.textContent || "").replace(/\s+/g, " ").trim();
      if (!name) continue;
      const prior = plans.get(planId);
      if (prior && prior.name !== name) throw coded("PLAN_IDENTITY_UNTRUSTED", `计划 ${planId} 出现不一致名称`);
      plans.set(planId, { accountId: input.accountId, planId, name });
    }
    if (plans.size === 0) throw coded("CAPABILITY_UNAVAILABLE", "当前页面没有可验证的计划 ID 列表");
    return [...plans.values()];
  }

  async function listPlans(input) {
    assertAccount(input.accountId);
    const onPlanRoute = /(?:^|[#/])manage\/+search(?:[?&#]|$)/i.test(location.hash);
    if (!onPlanRoute
      || globalThis.WxOpsPageMode?.isSearchDetailRoute({ hash: location.hash, href: location.href })
      || queryId("adgroupId", "unitId")) {
      const params = new URLSearchParams(location.hash.includes("?") ? location.hash.slice(location.hash.indexOf("?") + 1) : "");
      params.delete("campaignId");
      params.delete("adgroupId");
      params.delete("unitId");
      params.set("tab", "campaign");
      location.hash = `!/manage/search?${params.toString()}`;
    }
    return waitFor(() => {
      try { return readPlans(input); }
      catch (error) { if (error?.code === "CAPABILITY_UNAVAILABLE") return null; throw error; }
    });
  }

  function mapSnapshot(input, snapshot) {
    if (snapshot.campaignId !== String(input.planId) || snapshot.adgroupId !== String(input.unitId)) {
      throw coded("UNIT_IDENTITY_MISMATCH", "页面计划或单元身份不匹配");
    }
    return snapshot.items.map((item) => ({
      accountId: String(input.accountId),
      planId: String(input.planId),
      unitId: String(input.unitId),
      keywordId: String(item.targetId),
      text: item.name || `关键词 ${item.targetId}`,
      bid: Number(item.currentValue),
    }));
  }

  async function handleRead(method, input) {
    if (method === "wanxiang.accounts.list") {
      const account = accountIdentity();
      return [{ ...account, status: "active" }];
    }
    if (method === "wanxiang.plans.list") return listPlans(input);
    if (method === "wanxiang.keywords.list") {
      if (!input.unitId) throw coded("CAPABILITY_UNAVAILABLE", "真实页面读取关键词必须明确指定 unitId");
      await navigateToUnit(input);
      return mapSnapshot(input, globalThis.WxOpsKeywordPageAdapter.readSnapshot());
    }
    if (method === "wanxiang.keyword.read") {
      await navigateToUnit(input);
      const found = mapSnapshot(input, globalThis.WxOpsKeywordPageAdapter.readSnapshot())
        .filter((item) => item.keywordId === String(input.keywordId));
      if (found.length !== 1) throw coded("TARGET_NOT_FOUND", "目标关键词不存在或不唯一");
      return found[0];
    }
    if (method === "wanxiang.keyword.report") {
      throw coded("CAPABILITY_UNAVAILABLE", "当前万相台页面版本未验证关键词报表能力");
    }
    throw coded("METHOD_UNSUPPORTED", `不支持的方法：${method}`);
  }

  async function sendPhase(command, phase, facts = {}) {
    if (!globalThis.chrome?.runtime?.sendMessage) throw coded("BRIDGE_UNAVAILABLE", "扩展后台未连接");
    const response = await chrome.runtime.sendMessage({
      type: "WX_ADPORT_PHASE",
      phase: {
        request_id: command.request_id,
        operation_id: command.operation_id,
        attempt_id: command.attempt_id,
        phase,
        observed_at: new Date().toISOString(),
        evidence: { kind: "browser", observedAt: new Date().toISOString(), facts },
      },
    });
    if (!response?.ok) throw coded(response?.error?.code || "PHASE_REJECTED", response?.error?.message || "控制面拒绝执行阶段");
    return response.permit;
  }

  async function applyKeyword(command) {
    const input = command.payload || {};
    let permitIssued = false;
    try {
      await navigateToUnit(input);
      const result = await globalThis.WxOpsKeywordPageAdapter.executeTarget({
        target: {
          campaignId: String(input.planId),
          adgroupId: String(input.unitId),
          targetId: String(input.keywordId),
          before: Number(input.expectedCurrentBid),
          requestedAfter: Number(input.targetBid),
        },
        taskId: command.operation_id,
        attemptId: command.attempt_id,
        onPhase: async (phase) => {
          const permit = await sendPhase(command, phase, {
            accountId: input.accountId,
            planId: input.planId,
            unitId: input.unitId,
            keywordId: input.keywordId,
            expectedCurrentBid: input.expectedCurrentBid,
            targetBid: input.targetBid,
          });
          if (phase === "save_intent") {
            permitIssued = true;
            return permit;
          }
          return undefined;
        },
      });
      if (result.status === "succeeded") {
        return {
          status: "succeeded",
          evidence: { kind: "browser", observedAt: result.observedAt, facts: { verifiedValue: result.verifiedValue } },
        };
      }
      return {
        status: permitIssued ? "not_applied" : "not_applied",
        retryable: false,
        saveIntentIssued: permitIssued,
        evidence: { kind: "browser", observedAt: result.observedAt, facts: { errorCode: result.errorCode, verifiedValue: result.verifiedValue } },
      };
    } catch (error) {
      const conflict = ["ACCOUNT_IDENTITY_MISMATCH", "UNIT_IDENTITY_MISMATCH", "SNAPSHOT_MISMATCH", "TARGET_NOT_FOUND", "TARGET_ROW_UNTRUSTED"].includes(error?.code);
      return {
        status: conflict ? "conflict" : (permitIssued ? "unknown" : "not_applied"),
        retryable: !permitIssued && !conflict,
        saveIntentIssued: permitIssued,
        evidence: {
          kind: "browser",
          observedAt: new Date().toISOString(),
          facts: { errorCode: error?.code || "BROWSER_EXECUTION_FAILED", message: error?.message || String(error) },
        },
      };
    }
  }

  async function handleCommand(command) {
    if (command.method === "wanxiang.keyword.apply") return applyKeyword(command);
    return handleRead(command.method, command.payload || {});
  }

  function status() {
    if (!globalThis.chrome?.runtime?.sendMessage) return Promise.resolve({ connected: false, writeEnabled: false, page: document.title });
    return chrome.runtime.sendMessage({ type: "WX_ADPORT_STATUS" });
  }

  if (globalThis.chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "WX_ADPORT_BRIDGE_STATUS") {
        globalThis.WanxiangAgentPanel?.update(message.status);
        sendResponse({ ok: true });
        return undefined;
      }
      if (message?.type === "WX_ADPORT_TOGGLE") {
        globalThis.WanxiangAgentPanel?.toggle();
        sendResponse({ ok: true });
        return undefined;
      }
      if (message?.type !== "WX_ADPORT_COMMAND") return undefined;
      void handleCommand(message.command)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: { code: error?.code || "BROWSER_ERROR", message: error?.message || String(error) } }));
      return true;
    });
  }

  globalThis.WanxiangContentAgent = Object.freeze({ handleCommand, handleRead, accountIdentity });
  globalThis.WanxiangAgentPanelInstaller?.install({
    onReadCurrentPage: async () => globalThis.WxOpsKeywordPageAdapter.readSnapshot(),
    onStatus: status,
  });
})();
