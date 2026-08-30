import { AdportError } from '@adport/core';

export type WanxiangReadMethod =
  | 'wanxiang.accounts.list'
  | 'wanxiang.plans.list'
  | 'wanxiang.keywords.list'
  | 'wanxiang.keyword.read'
  | 'wanxiang.keyword.report';

/** PR2 只定义只读传输接缝；带认证的 localhost WebSocket 和写入消息留到 PR3。 */
export interface WanxiangBrowserTransport {
  request(method: WanxiangReadMethod, payload: Record<string, unknown>): Promise<unknown>;
}

/** Browser Agent 完成握手前使用的安全默认实现。 */
export class DisconnectedWanxiangTransport implements WanxiangBrowserTransport {
  async request(method: WanxiangReadMethod): Promise<never> {
    throw new AdportError(
      'NOT_CONNECTED',
      `Wanxiang Browser Agent is not connected; cannot call ${method}.`,
    );
  }
}
