import { afterEach, describe, expect, it } from 'vitest';
import type { WanxiangBridgeServer } from '@adport/provider-wanxiang';
import { assembleRuntime, startWanxiangBridge } from '../src/index.js';

const bridges: WanxiangBridgeServer[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close();
});

describe('Wanxiang MCP runtime assembly', () => {
  it('只在显式调用时绑定 127.0.0.1 并注册只读 Wanxiang tools', async () => {
    const wanxiang = await startWanxiangBridge({
      secret: 'mcp-wanxiang-test-secret-with-at-least-32-characters',
      port: 0,
    });
    bridges.push(wanxiang.bridge);
    const runtime = await assembleRuntime({ providerModules: [wanxiang.module] });

    expect(wanxiang.address.host).toBe('127.0.0.1');
    expect(runtime.ctx.providers.get('wanxiang').id).toBe('wanxiang');
    expect(runtime.registry.list().map((tool) => tool.name)).toEqual(expect.arrayContaining([
      'wanxiang_accounts_list',
      'wanxiang_plans_list',
      'wanxiang_keywords_list',
      'wanxiang_keyword_read',
      'wanxiang_keyword_report',
    ]));
  });
});
