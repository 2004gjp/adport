(() => {
  "use strict";

  function decode(value) {
    try {
      return decodeURIComponent(String(value || ""));
    } catch {
      return String(value || "");
    }
  }

  // 万相台 SPA 可能把同一路由暴露为 `#!/…`、
  // `#/…`, and normalized href strings. Keep the boundary around the route
  // name so `search-detail` cannot be confused with the dashboard `search`.
  function isSearchDetailRoute(input = {}) {
    const hash = decode(input.hash);
    const href = decode(input.href);
    const pattern = /(?:^|[#/])manage\/+search-detail(?:[/?#&]|$)/i;
    return pattern.test(hash) || pattern.test(href);
  }

  function isUnitListRoute(input = {}) {
    const hash = decode(input.hash);
    const href = decode(input.href);
    const pattern = /(?:[?&#])tab\s*=\s*adgroup(?:[&#]|$)/i;
    return pattern.test(hash) || pattern.test(href);
  }

  // Build the list route without carrying the current unit id forward.  This
  // is used only as a same-tab fallback when the detail page does not expose a
  // trustworthy "单元" link.  Preserve the platform's existing route
  // parameters (business code and date range) and change only the route and
  // tab identity.
  function buildUnitListHash(input = {}) {
    const hash = decode(input.hash);
    const queryIndex = hash.indexOf("?");
    const params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : "");
    const campaignId = String(input.campaignId || "").trim();
    if (campaignId) params.set("campaignId", campaignId);
    params.delete("adgroupId");
    params.delete("unitId");
    params.set("tab", "adgroup");
    const query = params.toString();
    return `#!/manage/search${query ? `?${query}` : ""}`;
  }

  function preferredTabForMode(mode, currentTab) {
    const tab = String(currentTab || "");
    return (mode === "unit-detail" || mode === "products-loading") && (tab === "plans" || tab === "products") ? "batch" : tab;
  }

  globalThis.WxOpsPageMode = { isSearchDetailRoute, isUnitListRoute, buildUnitListHash, preferredTabForMode };
})();
