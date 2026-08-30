import { METRICS, type DateRange, type MetricName } from '@adport/core';
import { z } from 'zod';

const id = z.string().trim().min(1);

export const wanxiangCapabilitiesSchema = z.object({
  keywordReports: z.boolean(),
});

export const wanxiangAccountSchema = z.object({
  accountId: id,
  name: z.string().min(1),
  currency: z.string().optional(),
  status: z.string().optional(),
});

export const wanxiangPlanSchema = z.object({
  accountId: id,
  planId: id,
  name: z.string().min(1),
  status: z.string().optional(),
});

export const wanxiangKeywordTargetSchema = z.object({
  accountId: id,
  planId: id,
  unitId: id,
  keywordId: id,
});

export const wanxiangKeywordSchema = wanxiangKeywordTargetSchema.extend({
  unitName: z.string().optional(),
  text: z.string().min(1),
  bid: z.number().nonnegative(),
  status: z.string().optional(),
});

export const dateRangeSchema = z.object({
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const metricShape = Object.fromEntries(METRICS.map((metric) => [metric, z.number().optional()])) as {
  [K in MetricName]: z.ZodOptional<z.ZodNumber>;
};

export const wanxiangKeywordReportSchema = wanxiangKeywordTargetSchema.extend({
  text: z.string().min(1),
  dateRange: dateRangeSchema,
  metrics: z.object(metricShape),
});

export const wanxiangAccountListSchema = z.array(wanxiangAccountSchema);
export const wanxiangPlanListSchema = z.array(wanxiangPlanSchema);
export const wanxiangKeywordListSchema = z.array(wanxiangKeywordSchema);

export type WanxiangClientCapabilities = z.infer<typeof wanxiangCapabilitiesSchema>;
export type WanxiangAccount = z.infer<typeof wanxiangAccountSchema>;
export type WanxiangPlan = z.infer<typeof wanxiangPlanSchema>;
export type WanxiangKeywordTarget = z.infer<typeof wanxiangKeywordTargetSchema>;
export type WanxiangKeyword = z.infer<typeof wanxiangKeywordSchema>;
export type WanxiangKeywordReport = z.infer<typeof wanxiangKeywordReportSchema> & { dateRange: DateRange };
