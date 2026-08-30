import { z } from 'zod';
import { AdportError } from '../errors.js';
import { DATE_PRESETS } from '../model.js';
import { defineTool, type AnyToolDefinition } from '../tools/registry.js';
import type { PolicyEngine } from '../policy/engine.js';
import { AuditRunner } from './runner.js';
import { FindingsStore, type FindingsRepository } from './store.js';

const dateRangeSchema = z.union([
  z.enum(DATE_PRESETS),
  z.object({
    start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }),
]);

async function projectFindingExecutions(store: FindingsRepository, engine: PolicyEngine): Promise<void> {
  await engine.projectExecutionResults();
  for (const finding of await store.list()) {
    if (!finding.execution) continue;
    const state = await engine.readOperation(finding.execution.operationId);
    const result = state?.attempt?.result;
    if (!state?.attempt || !result) continue;
    const status = result.status === 'succeeded'
      ? 'applied'
      : result.status === 'unknown'
        ? 'manual_review'
        : finding.status;
    const execution = {
      ...finding.execution,
      attemptId: state.attempt.attemptId,
      applyRequestId: state.attempt.applyRequestId,
      resultStatus: result.status,
    };
    if (status !== finding.status || JSON.stringify(execution) !== JSON.stringify(finding.execution)) {
      const expectedStatuses = result.status === 'succeeded'
        ? (['open', 'dismissed', 'applied'] as const)
        : result.status === 'unknown'
          ? (['open', 'dismissed', 'manual_review'] as const)
          : ([finding.status] as const);
      await store.mergeExecution(
        { ...finding, status, execution, updatedAt: new Date().toISOString() },
        expectedStatuses,
      );
    }
  }
}

export function auditTools(): AnyToolDefinition[] {
  return [
    defineTool({
      name: 'audit_preview',
      namespace: 'audit',
      description:
        'Evaluate the cross-platform audit rule packs over connected accounts and return structured findings ' +
        'without persisting them. Use this read-only audit in Reader workspaces or for one-off analysis.',
      input: z.object({
        provider: z.string().optional(),
        account_ids: z.array(z.string()).optional(),
        date_range: dateRangeSchema.default('last_30_days'),
      }),
      annotations: { readOnly: true, openWorld: true },
      async handler(input, ctx) {
        const runner = new AuditRunner(ctx.providers, ctx.findings ?? new FindingsStore());
        return runner.run({
          provider: input.provider,
          accountIds: input.account_ids,
          dateRange: input.date_range,
          persist: false,
        });
      },
    }),
    defineTool({
      name: 'audit_run',
      namespace: 'audit',
      description:
        'Run the cross-platform audit rule packs over connected accounts (campaign level). ' +
        'Persists structured findings for recommendation lifecycle management; some carry a ready-to-apply proposed action.',
      input: z.object({
        provider: z.string().optional(),
        account_ids: z.array(z.string()).optional(),
        date_range: dateRangeSchema.default('last_30_days'),
      }),
      annotations: { readOnly: false, openWorld: false },
      async handler(input, ctx) {
        const runner = new AuditRunner(ctx.providers, ctx.findings ?? new FindingsStore());
        const result = await runner.run({
          provider: input.provider,
          accountIds: input.account_ids,
          dateRange: input.date_range,
        });
        return result;
      },
    }),
    defineTool({
      name: 'recommendations_list',
      namespace: 'audit',
      description: 'List persisted audit findings/recommendations (default: open ones), most severe first.',
      input: z.object({
        status: z.enum(['open', 'dismissed', 'applied', 'manual_review']).default('open'),
        provider: z.string().optional(),
      }),
      annotations: { readOnly: true },
      async handler(input, ctx) {
        const store = ctx.findings ?? new FindingsStore();
        await projectFindingExecutions(store, ctx.engine);
        const findings = await store.list(input);
        return { findings, count: findings.length };
      },
    }),
    defineTool({
      name: 'recommendation_dismiss',
      namespace: 'audit',
      description: 'Dismiss a finding (it will not be re-opened by future audit runs).',
      input: z.object({ finding_id: z.string() }),
      annotations: { readOnly: false },
      async handler(input, ctx) {
        const finding = await (ctx.findings ?? new FindingsStore()).setStatus(input.finding_id, 'dismissed');
        return { finding };
      },
    }),
    defineTool({
      name: 'recommendation_apply',
      namespace: 'audit',
      description:
        "Execute a finding's proposed action through the normal two-step write flow: first call returns the dry-run " +
        'preview and pending_operation_id; only a succeeded result marks the finding applied. UNKNOWN is quarantined for manual review.',
      input: z.object({
        finding_id: z.string(),
        pending_operation_id: z.string().optional(),
        apply_request_id: z.string().min(1).optional(),
        retry_of_attempt_id: z.string().min(1).optional(),
      }),
      annotations: { readOnly: false, openWorld: true },
      async handler(input, ctx) {
        if (!ctx.registry) {
          throw new AdportError('PROVIDER_ERROR', 'recommendation_apply requires a tool registry in context');
        }
        const store = ctx.findings ?? new FindingsStore();
        await projectFindingExecutions(store, ctx.engine);
        const finding = await store.get(input.finding_id);
        if (!finding) throw new AdportError('INVALID_INPUT', `Finding not found: ${input.finding_id}`);
        const effectiveApplyRequestId = input.pending_operation_id
          ? input.apply_request_id ?? `initial:${input.pending_operation_id}`
          : undefined;
        const exactTerminalReplay = Boolean(
          finding.execution &&
          input.pending_operation_id === finding.execution.pendingOperationId &&
          effectiveApplyRequestId === finding.execution.applyRequestId,
        );
        if (finding.status !== 'open' && !exactTerminalReplay) {
          throw new AdportError('INVALID_INPUT', `Finding ${input.finding_id} is ${finding.status}, not open`);
        }
        if (
          finding.execution && input.pending_operation_id &&
          input.pending_operation_id !== finding.execution.pendingOperationId
        ) {
          throw new AdportError('PENDING_MISMATCH', 'Finding is already bound to a different approved operation.');
        }
        if (!finding.proposedAction) {
          throw new AdportError(
            'INVALID_INPUT',
            `Finding ${input.finding_id} has no proposed action — it needs human judgment (${finding.recommendation})`,
          );
        }
        const result = (await ctx.registry.call(
          finding.proposedAction.tool,
          {
            ...finding.proposedAction.input,
            ...(input.pending_operation_id ? { pending_operation_id: input.pending_operation_id } : {}),
            ...(input.apply_request_id ? { apply_request_id: input.apply_request_id } : {}),
            ...(input.retry_of_attempt_id ? { retry_of_attempt_id: input.retry_of_attempt_id } : {}),
          },
          ctx,
        )) as {
          status?: string;
          pending_operation_id?: string;
          operation_id?: string;
          attempt_id?: string;
          apply_request_id?: string;
        };
        const pendingOperationId = result.pending_operation_id ?? input.pending_operation_id;
        const operationId = result.operation_id ?? finding.execution?.operationId;
        const execution = pendingOperationId && operationId
          ? {
              pendingOperationId,
              operationId,
              ...(result.attempt_id ? { attemptId: result.attempt_id } : {}),
              ...(result.apply_request_id ? { applyRequestId: result.apply_request_id } : {}),
              ...(['succeeded', 'conflict', 'not_applied', 'unknown'].includes(result.status ?? '')
                ? { resultStatus: result.status as 'succeeded' | 'conflict' | 'not_applied' | 'unknown' }
                : {}),
            }
          : finding.execution;
        const status = result.status === 'succeeded'
          ? 'applied'
          : result.status === 'unknown'
            ? 'manual_review'
            : finding.status;
        if (execution || status !== finding.status) {
          const expectedStatuses = result.status === 'succeeded'
            ? (['open', 'dismissed', 'applied'] as const)
            : result.status === 'unknown'
              ? (['open', 'dismissed', 'manual_review'] as const)
              : ([finding.status] as const);
          await store.mergeExecution(
            {
              ...finding,
              status,
              ...(execution ? { execution } : {}),
              updatedAt: new Date().toISOString(),
            },
            expectedStatuses,
          );
        }
        return { finding_id: finding.id, action: finding.proposedAction, result };
      },
    }),
  ];
}
