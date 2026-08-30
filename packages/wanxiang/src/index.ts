import type { ProviderModule } from '@adport/core';
import type { WanxiangReadClient } from './client.js';
import { WanxiangProvider } from './provider.js';
import { wanxiangTools } from './tools.js';

export { DisconnectedWanxiangTransport, type WanxiangBrowserTransport, type WanxiangReadMethod } from './browser-transport.js';
export { WanxiangBrowserClient, type WanxiangReadClient } from './client.js';
export { toAdportAccount, toKeywordReportRow } from './mapper.js';
export { type BrowserEvidence } from './operation-result.js';
export { WanxiangProvider } from './provider.js';
export {
  dateRangeSchema,
  wanxiangAccountListSchema,
  wanxiangAccountSchema,
  wanxiangCapabilitiesSchema,
  wanxiangKeywordListSchema,
  wanxiangKeywordReportSchema,
  wanxiangKeywordSchema,
  wanxiangKeywordTargetSchema,
  wanxiangPlanListSchema,
  wanxiangPlanSchema,
  type WanxiangAccount,
  type WanxiangClientCapabilities,
  type WanxiangKeyword,
  type WanxiangKeywordReport,
  type WanxiangKeywordTarget,
  type WanxiangPlan,
} from './schemas.js';
export { wanxiangTools } from './tools.js';

export function createWanxiangModule(client: WanxiangReadClient): ProviderModule {
  const provider = new WanxiangProvider(client);
  return { provider, tools: wanxiangTools(provider) };
}
