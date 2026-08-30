#!/usr/bin/env node
import { assembleRuntime, runStdioServer } from './index.js';
import { startWanxiangBridge } from './index.js';

const wanxiang = process.env.ADPORT_WANXIANG_BRIDGE === 'true'
  ? await startWanxiangBridge({
      secretPath: process.env.ADPORT_WANXIANG_SECRET_PATH,
      port: process.env.ADPORT_WANXIANG_BRIDGE_PORT
        ? Number(process.env.ADPORT_WANXIANG_BRIDGE_PORT)
        : 17772,
    })
  : undefined;
if (wanxiang) {
  console.error(`Wanxiang Browser Bridge listening on ${wanxiang.address.url} (PR3 provider writes are disabled).`);
  const close = () => { void wanxiang.bridge.close(); };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
const runtime = await assembleRuntime({
  includeMock: process.argv.includes('--demo'),
  providerModules: wanxiang ? [wanxiang.module] : [],
});
await runStdioServer(runtime);
