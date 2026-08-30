import test from "node:test";
import assert from "node:assert/strict";

await import("../modules/page-mode.js");

const { isSearchDetailRoute, isUnitListRoute, buildUnitListHash, preferredTabForMode } = globalThis.WxOpsPageMode;

test("recognizes hash-bang search detail route", () => {
  assert.equal(isSearchDetailRoute({
    hash: "#!/manage/search-detail?campaignId=81760687955&adgroupId=82095356017",
    href: "https://one.alimama.com/index.html#!/manage/search-detail?tab=crowd"
  }), true);
});

test("recognizes normalized hash route and encoded href", () => {
  assert.equal(isSearchDetailRoute({ hash: "#/manage/search-detail?tab=keyword" }), true);
  assert.equal(isSearchDetailRoute({ href: "https://one.alimama.com/%23!/manage/search-detail%3Ftab%3Dkeyword" }), true);
});

test("does not classify dashboard search route as detail", () => {
  assert.equal(isSearchDetailRoute({ hash: "#!/manage/search?tab=campaign" }), false);
  assert.equal(isSearchDetailRoute({ href: "https://one.alimama.com/index.html#!/manage/search" }), false);
});

test("does not match a similarly named route without a boundary", () => {
  assert.equal(isSearchDetailRoute({ hash: "#!/manage/search-details?tab=keyword" }), false);
  assert.equal(isSearchDetailRoute({ hash: "#!/manage/search-detail-extra" }), false);
});

test("recognizes the explicit unit-list tab route", () => {
  assert.equal(isUnitListRoute({ hash: "#!/manage/search?campaignId=81760687955&tab=adgroup" }), true);
  assert.equal(isUnitListRoute({ href: "https://one.alimama.com/index.html#!/manage/search?tab=crowd" }), false);
});

test("detail identity wins even when the page also exposes a data-summary heading", () => {
  assert.equal(isSearchDetailRoute({
    href: "https://one.alimama.com/index.html?campaignId=81760687955&adgroupId=82095356017#!/manage/search-detail?tab=crowd"
  }), true);
});

test("builds a same-tab unit-list route without carrying the detail unit id", () => {
  assert.equal(buildUnitListHash({
    hash: "#!/manage/search-detail?mx_bizCode=onebpSearch&bizCode=onebpSearch&campaignId=81760687955&adgroupId=82095356017&tab=crowd&startTime=2026-08-28",
    campaignId: "81760687955",
  }), "#!/manage/search?mx_bizCode=onebpSearch&bizCode=onebpSearch&campaignId=81760687955&tab=adgroup&startTime=2026-08-28");
});

test("detail pages prefer the actionable batch tab", () => {
  assert.equal(preferredTabForMode("unit-detail", "plans"), "batch");
  assert.equal(preferredTabForMode("unit-detail", "products"), "batch");
  assert.equal(preferredTabForMode("products-loading", "plans"), "batch");
  assert.equal(preferredTabForMode("unit-detail", "batch-preview"), "batch-preview");
  assert.equal(preferredTabForMode("products", "products"), "products");
});
