(() => {
  "use strict";

  const ROW_SELECTOR = "tr[data-keyword-id]";
  const WORD_ANCHOR_SELECTOR = "[id^='bidword_'][id$='_word']";
  const DIALOG_SELECTOR = "[role='dialog'], .mx-dialog, .ant-modal";
  const VALUE_EPSILON = 0.001;

  function coded(code, message, details = {}) {
    return Object.assign(new Error(message), { code, ...details });
  }

  function cleanText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function parseNumber(value) {
    const normalized = String(value ?? "").replace(/,/g, "");
    const match = normalized.match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : NaN;
  }

  function nearlyEqual(left, right) {
    return Number.isFinite(Number(left))
      && Number.isFinite(Number(right))
      && Math.abs(Number(left) - Number(right)) <= VALUE_EPSILON;
  }

  function isVisible(element) {
    if (!element || element.hidden) return false;
    const style = getComputedStyle(element);
    return style.display !== "none"
      && style.visibility !== "hidden"
      && style.opacity !== "0"
      && element.getClientRects().length > 0;
  }

  function readQueryId(name) {
    const source = `${location.search}&${location.hash}`;
    const match = source.match(new RegExp(`[?&#]${name}=([^&#]+)`));
    if (!match) return "";
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
  }

  function pageIdentity() {
    return {
      campaignId: String(readQueryId("campaignId") || document.body?.dataset.campaignId || ""),
      adgroupId: String(readQueryId("adgroupId") || document.body?.dataset.adgroupId || "")
    };
  }

  function anchorTargetId(anchor) {
    const match = String(anchor?.id || "").match(/^bidword_(.+)_word$/);
    return match ? match[1] : "";
  }

  function rowTargetId(row) {
    const attributeId = String(row?.getAttribute("data-keyword-id") || "");
    const anchorIds = [...(row?.querySelectorAll(WORD_ANCHOR_SELECTOR) || [])]
      .map(anchorTargetId)
      .filter(Boolean);
    const uniqueAnchorIds = [...new Set(anchorIds)];
    if (uniqueAnchorIds.length > 1) {
      throw coded("TARGET_ID_UNTRUSTED", "同一关键词行包含多个不一致的关键词标识");
    }
    const anchorId = uniqueAnchorIds[0] || "";
    if (attributeId && anchorId && attributeId !== anchorId) {
      throw coded("TARGET_ID_UNTRUSTED", "关键词行属性与名称锚点标识不一致");
    }
    return attributeId || anchorId;
  }

  function candidateRows() {
    const rows = [...document.querySelectorAll(ROW_SELECTOR)];
    for (const anchor of document.querySelectorAll(WORD_ANCHOR_SELECTOR)) {
      const row = anchor.closest("tr");
      if (row && !rows.includes(row)) rows.push(row);
    }
    return rows.filter(isVisible);
  }

  function uniqueTargetRow(targetId) {
    const expected = String(targetId || "");
    const matches = candidateRows().filter((row) => rowTargetId(row) === expected);
    if (matches.length === 0) {
      throw coded("TARGET_NOT_FOUND", `未找到关键词 ${expected} 的唯一页面行`);
    }
    if (matches.length !== 1) {
      throw coded("TARGET_ROW_UNTRUSTED", `关键词 ${expected} 匹配到 ${matches.length} 个页面行`);
    }
    return matches[0];
  }

  function rowPriceNode(row, targetId) {
    const escaped = CSS.escape(String(targetId));
    const exact = row.querySelector(`#bidword_${escaped}_bid_price`);
    if (exact) return exact;
    const candidates = [...row.querySelectorAll("[data-current-value], [id$='_bid_price']")]
      .filter(isVisible);
    if (candidates.length !== 1) {
      throw coded("BID_VALUE_UNTRUSTED", `关键词 ${targetId} 的当前出价节点不唯一`);
    }
    return candidates[0];
  }

  function readRowValue(row, targetId = rowTargetId(row)) {
    const node = rowPriceNode(row, targetId);
    const value = parseNumber(node.getAttribute("data-current-value") || node.textContent);
    if (!Number.isFinite(value)) {
      throw coded("BID_VALUE_UNREADABLE", `关键词 ${targetId} 的当前出价不可读`);
    }
    return value;
  }

  function readRow(row) {
    const targetId = rowTargetId(row);
    if (!targetId) throw coded("TARGET_ID_UNTRUSTED", "关键词行缺少稳定关键词标识");
    const anchors = [...row.querySelectorAll(WORD_ANCHOR_SELECTOR)]
      .filter((anchor) => anchorTargetId(anchor) === targetId);
    const name = cleanText(anchors[0]?.textContent || row.getAttribute("data-keyword-name"));
    const identity = pageIdentity();
    return {
      campaignId: String(row.getAttribute("data-campaign-id") || identity.campaignId),
      adgroupId: String(row.getAttribute("data-adgroup-id") || identity.adgroupId),
      targetId,
      name,
      currentValue: readRowValue(row, targetId)
    };
  }

  function readSnapshot() {
    const identity = pageIdentity();
    const items = candidateRows().map(readRow);
    const seen = new Set();
    for (const item of items) {
      if (seen.has(item.targetId)) {
        throw coded("TARGET_ROW_UNTRUSTED", `关键词 ${item.targetId} 在页面中重复出现`);
      }
      seen.add(item.targetId);
      if (item.campaignId !== identity.campaignId || item.adgroupId !== identity.adgroupId) {
        throw coded("UNIT_IDENTITY_MISMATCH", `关键词 ${item.targetId} 不属于当前页面单元`);
      }
    }
    return {
      url: location.href,
      title: document.title,
      ...identity,
      items
    };
  }

  function waitForCondition(probe, { root = document.body, timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let observer;
      let interval;
      let timeout;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        observer?.disconnect();
        clearInterval(interval);
        clearTimeout(timeout);
        callback(value);
      };
      const check = () => {
        try {
          const value = probe();
          if (value) finish(resolve, value);
        } catch (error) {
          finish(reject, error);
        }
      };
      observer = new MutationObserver(check);
      observer.observe(root || document.documentElement, {
        subtree: true, childList: true, attributes: true, characterData: true
      });
      interval = setInterval(check, 40);
      timeout = setTimeout(() => finish(reject,
        coded("CONDITION_TIMEOUT", "等待页面状态变化超时")), timeoutMs);
      check();
    });
  }

  async function openUniqueEditor(row, timeoutMs) {
    const edits = [...row.querySelectorAll(
      "[mx-click*='editPrice'], [data-action='edit-bid'], [data-edit-bid]"
    )].filter(isVisible);
    if (edits.length === 0) {
      throw coded("EDIT_CONTROL_NOT_FOUND", "当前关键词行没有可见编辑入口");
    }
    if (edits.length !== 1) {
      throw coded("EDIT_CONTROL_UNTRUSTED", "当前关键词行的编辑入口不唯一");
    }
    const visibleBefore = new Set([...document.querySelectorAll(DIALOG_SELECTOR)].filter(isVisible));
    edits[0].click();
    try {
      return await waitForCondition(() => {
        const active = [...document.querySelectorAll(DIALOG_SELECTOR)]
          .filter((dialog) => isVisible(dialog) && !visibleBefore.has(dialog));
        if (active.length > 1) {
          throw coded("EDITOR_DIALOG_UNTRUSTED", "点击编辑后出现多个活动对话框");
        }
        return active.length === 1 ? active[0] : null;
      }, { timeoutMs });
    } catch (error) {
      if (error.code === "CONDITION_TIMEOUT") {
        throw coded("EDITOR_DIALOG_TIMEOUT", "点击编辑后未出现唯一活动对话框");
      }
      throw error;
    }
  }

  function setNativeInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, String(value));
    else input.value = String(value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setDialogBid(dialog, requestedAfter) {
    const manualControls = [...dialog.querySelectorAll(
      "input[name='price'][value='-1'], [data-manual-bid]"
    )].filter(isVisible);
    if (manualControls.length !== 1) {
      throw coded("MANUAL_BID_CONTROL_UNTRUSTED", "手动出价选项不存在或不唯一");
    }
    if (!manualControls[0].checked) manualControls[0].click();

    const explicit = [...dialog.querySelectorAll("input[data-bid-input]")].filter(isVisible);
    const semantic = [...dialog.querySelectorAll("input")].filter((input) => {
      if (!isVisible(input) || ["radio", "checkbox", "hidden"].includes(input.type)) return false;
      return /price|bid|出价/i.test(`${input.id} ${input.name} ${input.placeholder}`);
    });
    const candidates = explicit.length ? explicit : semantic;
    if (candidates.length !== 1) {
      throw coded("PRICE_INPUT_UNTRUSTED", "出价输入框不存在或不唯一");
    }
    setNativeInputValue(candidates[0], Number(requestedAfter).toFixed(2));
  }

  function uniqueEnabledSave(dialog) {
    const candidates = [...new Set([...dialog.querySelectorAll("button, [role='button'], [data-save]")])]
      .filter((element) => isVisible(element)
        && (element.hasAttribute("data-save") || /^(确定|保存)$/.test(cleanText(element.textContent))));
    if (candidates.length !== 1) {
      throw coded("SAVE_CONTROL_UNTRUSTED", "保存按钮不存在或不唯一");
    }
    const button = candidates[0];
    if (button.disabled || button.getAttribute("aria-disabled") === "true") {
      throw coded("SAVE_CONTROL_DISABLED", "保存按钮当前不可用");
    }
    return button;
  }

  function visibleDialogError(dialog) {
    const errors = [...dialog.querySelectorAll(
      "[role='alert'], .error, .mx-form-error, .ant-form-item-explain-error"
    )].filter(isVisible).map((element) => cleanText(element.textContent)).filter(Boolean);
    return errors.join("；");
  }

  async function waitForSaveOutcome({ row, targetId, dialog, before, expected, timeoutMs }) {
    return waitForCondition(() => {
      let committedRow = row;
      try {
        committedRow = uniqueTargetRow(targetId);
      } catch (error) {
        if (error.code === "TARGET_NOT_FOUND") return null;
        throw error;
      }
      const committed = readRowValue(committedRow, targetId);
      if (!isVisible(dialog) && nearlyEqual(committed, expected)) {
        return { kind: "committed", verifiedValue: committed };
      }
      const errorText = visibleDialogError(dialog);
      if (isVisible(dialog) && errorText && nearlyEqual(committed, before)) {
        return { kind: "rejected", errorText, verifiedValue: committed };
      }
      return null;
    }, { root: document.body, timeoutMs });
  }

  function assertExecutionIdentity(taskId, attemptId) {
    if (!String(taskId || "").trim()) {
      throw coded("TASK_ID_REQUIRED", "执行关键词修改必须绑定已检查任务");
    }
    if (!String(attemptId || "").trim()) {
      throw coded("ATTEMPT_ID_REQUIRED", "执行关键词修改必须绑定独立 attempt");
    }
  }

  function assertIdentityAndBefore(row, target) {
    const identity = pageIdentity();
    if (String(target.campaignId) !== identity.campaignId
      || String(target.adgroupId) !== identity.adgroupId) {
      throw coded("UNIT_IDENTITY_MISMATCH", "当前页面不是确认时读取的计划和单元");
    }
    const rowIdentity = readRow(row);
    if (rowIdentity.campaignId !== identity.campaignId
      || rowIdentity.adgroupId !== identity.adgroupId) {
      throw coded("UNIT_IDENTITY_MISMATCH", "目标关键词行不属于当前计划和单元");
    }
    if (!nearlyEqual(rowIdentity.currentValue, target.before)) {
      throw coded("SNAPSHOT_MISMATCH", "页面当前出价已变化，已拒绝覆盖", {
        expectedBefore: Number(target.before), observedBefore: rowIdentity.currentValue
      });
    }
  }

  async function executeTarget({
    target,
    taskId,
    attemptId,
    onPhase = async () => {},
    timeoutMs = 8000
  }) {
    assertExecutionIdentity(taskId, attemptId);
    const row = uniqueTargetRow(target?.targetId);
    assertIdentityAndBefore(row, target || {});
    await onPhase("identity_verified");
    await onPhase("pre_read_verified");
    const dialog = await openUniqueEditor(row, timeoutMs);

    // input/change/blur 都可能被平台实现成自动提交，因此保存屏障必须早于
    // 任何表单值变更，而不能只放在“保存”按钮之前。
    const savePermit = await onPhase("save_intent");
    if (!savePermit?.permitId) {
      throw coded("EXECUTION_PERMIT_REQUIRED", "控制面尚未持久确认保存许可");
    }
    setDialogBid(dialog, target.requestedAfter);
    const save = uniqueEnabledSave(dialog);
    save.click();
    await onPhase("save_clicked");

    let outcome;
    try {
      outcome = await waitForSaveOutcome({
        row,
        targetId: String(target.targetId),
        dialog,
        before: Number(target.before),
        expected: Number(target.requestedAfter),
        timeoutMs
      });
    } catch (cause) {
      throw coded("VERIFY_TIMEOUT", "保存后无法确认真实回读", {
        stateUnknown: true,
        cause
      });
    }

    const observedAt = new Date().toISOString();
    if (outcome.kind === "rejected") {
      return {
        status: "failed",
        errorCode: "SAVE_REJECTED",
        platformRejected: true,
        errorMessage: outcome.errorText,
        observedAt,
        before: Number(target.before),
        submittedValue: Number(target.requestedAfter),
        verifiedValue: Number(outcome.verifiedValue)
      };
    }

    await onPhase("post_read_verified");
    return {
      status: "succeeded",
      observedAt,
      before: Number(target.before),
      submittedValue: Number(target.requestedAfter),
      verifiedValue: Number(outcome.verifiedValue)
    };
  }

  globalThis.WxOpsKeywordPageAdapter = Object.freeze({
    readSnapshot,
    executeTarget
  });
})();
