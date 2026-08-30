import type { ExecutionEvidence } from '@adport/core';

/** 为 PR3 执行桥预留的浏览器证据结构。 */
export interface BrowserEvidence extends ExecutionEvidence {
  kind: 'browser';
  facts: {
    route?: string;
    pageIdentity?: Record<string, string>;
    observedValue?: unknown;
    phase?: string;
    [key: string]: unknown;
  };
}
