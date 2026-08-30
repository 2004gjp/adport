import { DATE_PRESETS, defineTool, resolveDateRange, type AnyToolDefinition } from '@adport/core';
import { z } from 'zod';
import type { WanxiangProvider } from './provider.js';
import { dateRangeSchema } from './schemas.js';

const targetInput = {
  account_id: z.string().min(1),
  plan_id: z.string().min(1),
  unit_id: z.string().min(1),
  keyword_id: z.string().min(1),
};

export function wanxiangTools(provider: WanxiangProvider): AnyToolDefinition[] {
  return [
    defineTool({
      name: 'wanxiang_accounts_list',
      namespace: 'wanxiang',
      description: '列出万相台 Browser Agent 当前可读取的账号。',
      input: z.object({}),
      annotations: { readOnly: true, openWorld: true },
      async handler() {
        return { accounts: await provider.listAccounts() };
      },
    }),
    defineTool({
      name: 'wanxiang_plans_list',
      namespace: 'wanxiang',
      description: '按账号主动定位并列出万相台推广计划。',
      input: z.object({ account_id: z.string().min(1) }),
      annotations: { readOnly: true, openWorld: true },
      async handler(input) {
        return { plans: await provider.listPlans({ accountId: input.account_id }) };
      },
    }),
    defineTool({
      name: 'wanxiang_keywords_list',
      namespace: 'wanxiang',
      description: '按账号和计划列出关键词；可进一步限定单元。',
      input: z.object({
        account_id: z.string().min(1),
        plan_id: z.string().min(1),
        unit_id: z.string().min(1).optional(),
      }),
      annotations: { readOnly: true, openWorld: true },
      async handler(input) {
        return { keywords: await provider.listKeywords({
          accountId: input.account_id,
          planId: input.plan_id,
          unitId: input.unit_id,
        }) };
      },
    }),
    defineTool({
      name: 'wanxiang_keyword_read',
      namespace: 'wanxiang',
      description: '使用账号、计划、单元、关键词四层身份读取一个关键词及当前出价。',
      input: z.object(targetInput),
      annotations: { readOnly: true, openWorld: true },
      async handler(input) {
        return provider.readKeyword({
          accountId: input.account_id,
          planId: input.plan_id,
          unitId: input.unit_id,
          keywordId: input.keyword_id,
        });
      },
    }),
    defineTool({
      name: 'wanxiang_keyword_report',
      namespace: 'wanxiang',
      description: '读取一个精确关键词目标的效果报告；能力不可用时明确报错。',
      input: z.object({
        ...targetInput,
        date_range: z.union([z.enum(DATE_PRESETS), dateRangeSchema]).default('last_7_days'),
      }),
      annotations: { readOnly: true, openWorld: true },
      async handler(input) {
        return provider.getKeywordReport({
          accountId: input.account_id,
          planId: input.plan_id,
          unitId: input.unit_id,
          keywordId: input.keyword_id,
          dateRange: resolveDateRange(input.date_range),
        });
      },
    }),
  ];
}
