import { z } from 'zod';
import { AdportError } from '../errors.js';
import type { WriteKind, WriteOperation } from '../provider.js';
import { defineTool, type AnyToolDefinition } from './registry.js';

const TWO_STEP_NOTE =
  'Two-step write: call WITHOUT pending_operation_id to get a dry-run preview and a pending_operation_id; ' +
  'call again with IDENTICAL arguments plus that id to apply.';

function defaultTargetKey(input: {
  provider: string;
  tool: string;
  accountId: string;
  payload: Record<string, unknown>;
}): string {
  const identities = Object.entries(input.payload)
    .filter(([key]) => /(?:^|_)ids?$/i.test(key))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [
      key,
      Array.isArray(value) ? [...value].map(String).sort() : String(value),
    ]);
  // Creates commonly have no entity id yet. Tool scope is deliberately
  // conservative there; updates/removals resolve to entity + field because
  // each guarded tool represents one mutation kind.
  const scope = identities.length ? JSON.stringify(identities) : 'collection';
  return `${input.provider}:${input.accountId}:${input.tool}:${scope}`;
}

/**
 * Wrap a provider mutation as a two-step (validate → apply) tool.
 * This is the only sanctioned way to expose a write; the handler always goes
 * through the policy engine, so rails and audit logging cannot be skipped.
 */
export function guardedWriteTool<S extends z.ZodObject<z.ZodRawShape>>(def: {
  name: string;
  namespace: string;
  description: string;
  provider: string;
  kind: WriteKind;
  payload: S;
  targetKey?: (input: { accountId: string; payload: Record<string, unknown> }) => string;
  destructive?: boolean;
}): AnyToolDefinition {
  const input = def.payload.extend({
    account_id: z.string().min(1).describe('Target account id'),
    pending_operation_id: z
      .string()
      .optional()
      .describe('Omit to get a dry-run preview; pass the returned id to apply.'),
    apply_request_id: z
      .string()
      .min(1)
      .optional()
      .describe('Stable id for one apply request. Network retries must reuse it.'),
    retry_of_attempt_id: z
      .string()
      .min(1)
      .optional()
      .describe('Required only for an explicit, policy-authorized retry of a proven pre-write failure.'),
  });

  return defineTool({
    name: def.name,
    namespace: def.namespace,
    description: `${def.description}\n\n${TWO_STEP_NOTE}`,
    input,
    annotations: { readOnly: false, destructive: def.destructive ?? false },
    async handler(raw, ctx) {
      const {
        account_id,
        pending_operation_id,
        apply_request_id,
        retry_of_attempt_id,
        ...payload
      } = raw as Record<string, unknown> & {
        account_id: string;
        pending_operation_id?: string;
        apply_request_id?: string;
        retry_of_attempt_id?: string;
      };
      const provider = ctx.providers.get(def.provider);
      const op: WriteOperation = {
        tool: def.name,
        provider: def.provider,
        accountId: account_id,
        kind: def.kind,
        targetKey: def.targetKey
          ? def.targetKey({ accountId: account_id, payload })
          : defaultTargetKey({ provider: def.provider, tool: def.name, accountId: account_id, payload }),
        payload,
      };
      if (!pending_operation_id) {
        const outcome = await ctx.engine.validate(provider, op);
        return {
          status: 'pending_validation',
          applied: false,
          pending_operation_id: outcome.pendingOperationId,
          operation_id: outcome.operationId,
          expires_at: outcome.expiresAt,
          preview: outcome.preview,
          next_step:
            'Review the preview. To apply, call this tool again with the same arguments plus pending_operation_id.',
        };
      }
      if (retry_of_attempt_id && !apply_request_id) {
        throw new AdportError('INVALID_INPUT', 'Explicit retry requires a new apply_request_id.');
      }
      const outcome = await ctx.engine.apply(provider, op, pending_operation_id, {
        applyRequestId: apply_request_id ?? `initial:${pending_operation_id}`,
        ...(retry_of_attempt_id ? { retryOfAttemptId: retry_of_attempt_id } : {}),
      });
      if (outcome.status === 'executing') {
        return {
          status: 'executing',
          applied: null,
          operation_id: outcome.operationId,
          attempt_id: outcome.attemptId,
          apply_request_id: outcome.applyRequestId,
          preview: outcome.preview,
        };
      }
      return {
        status: outcome.result.status,
        applied: outcome.result.applied,
        operation_id: outcome.operationId,
        attempt_id: outcome.attemptId,
        apply_request_id: outcome.applyRequestId,
        result: outcome.result,
        preview: outcome.preview,
      };
    },
  });
}
