(() => {
  "use strict";

  function install({ onReadCurrentPage, onStatus }) {
    const flavor = globalThis.WxOpsBrowserFlavor;
    if (!flavor || document.getElementById(flavor.panelHostId)) return globalThis.WanxiangAgentPanel;
    const host = document.createElement("div");
    host.id = flavor.panelHostId;
    host.dataset.wxOpsBuild = flavor.buildMarker;
    const shadow = host.attachShadow({ mode: "open" });
    const stylesheet = document.createElement("link");
    stylesheet.rel = "stylesheet";
    stylesheet.href = globalThis.chrome?.runtime?.getURL?.("panel.css") || "panel.css";
    shadow.append(stylesheet);
    const root = document.createElement("div");
    root.innerHTML = `
      <button class="wx-launcher" type="button">AdPort Agent</button>
      <aside class="wx-panel" aria-label="万相台 Browser Agent">
        <header class="wx-header">
          <div><div class="wx-title">万相台 Browser Agent</div><div class="wx-subtitle">${flavor.displayName} · ${flavor.buildMarker}</div></div>
          <button class="wx-icon-button" data-close type="button" aria-label="关闭">×</button>
        </header>
        <main class="wx-body">
          <section class="wx-purpose-card">
            <strong>读取、定位、单字段执行与保存后回读</strong>
            <p>规则、建议、preview、人工批准和最终审计由 AdPort 控制面负责；浏览器插件不保存业务规则，也不编排批量修改。</p>
            <div class="wx-status-grid">
              <span><small>Bridge</small><strong data-bridge>检查中</strong></span>
              <span><small>页面</small><strong data-page>检查中</strong></span>
              <span><small>执行模式</small><strong data-mode>只读</strong></span>
            </div>
            <button class="wx-button wx-button-primary" data-read type="button">读取当前页面</button>
            <p class="wx-muted" data-message>当前版本默认禁止真实写入。</p>
          </section>
          <section class="wx-table-wrap" data-results hidden>
            <table class="wx-table"><thead><tr><th>关键词</th><th>ID</th><th>当前出价</th></tr></thead><tbody></tbody></table>
          </section>
        </main>
      </aside>`;
    shadow.append(root);
    const panel = shadow.querySelector(".wx-panel");
    const message = shadow.querySelector("[data-message]");
    const results = shadow.querySelector("[data-results]");
    const body = results.querySelector("tbody");
    shadow.querySelector(".wx-launcher").addEventListener("click", () => panel.classList.add("is-open"));
    shadow.querySelector("[data-close]").addEventListener("click", () => panel.classList.remove("is-open"));
    shadow.querySelector("[data-read]").addEventListener("click", async () => {
      message.textContent = "正在读取当前页面…";
      try {
        const snapshot = await onReadCurrentPage();
        body.replaceChildren(...snapshot.items.map((item) => {
          const row = document.createElement("tr");
          for (const value of [item.name || "（未命名）", item.targetId, Number(item.currentValue).toFixed(2)]) {
            const cell = document.createElement("td");
            cell.textContent = String(value);
            row.append(cell);
          }
          return row;
        }));
        results.hidden = false;
        message.textContent = `已从当前单元读取 ${snapshot.items.length} 个关键词；未执行修改。`;
      } catch (error) {
        results.hidden = true;
        message.textContent = `${error?.code || "READ_FAILED"}：${error?.message || String(error)}`;
      }
    });
    document.documentElement.append(host);

    const api = {
      toggle() { panel.classList.toggle("is-open"); },
      update(status = {}) {
        shadow.querySelector("[data-bridge]").textContent = status.connected ? "已连接" : "离线";
        shadow.querySelector("[data-page]").textContent = status.page || "未识别";
        shadow.querySelector("[data-mode]").textContent = status.writeEnabled ? "受控写入" : "只读";
      },
    };
    globalThis.WanxiangAgentPanel = api;
    void onStatus().then((status) => api.update(status)).catch(() => api.update({ connected: false }));
    return api;
  }

  globalThis.WanxiangAgentPanelInstaller = Object.freeze({ install });
})();
