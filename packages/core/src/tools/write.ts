import { z } from 'zod';
import { AdportError } from '../errors.js';
import type { WriteKind, WriteOperation } from '../provider.js';
import { defineTool, type AnyToolDefinition } from './registry.js';

const TWO_STEP_NOTE =
  'Two-step write: call WITHOUT pending_operation_id to get a dry-run preview and a pending_operation_id; ' +
  'call again with IDENTICAL arguments plus that id to apply.';

function normalizeResource(value: string): string {
  const segments = value.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  const tail = segments.at(-1) ?? value;
  const segment = /^(?:(?:bulk[-_])?(?:create|update|delete|remove))$/i.test(tail) && segments.length > 1
    ? segments.at(-2)!
    : tail;
  const normalized = segment
    .replace(/(?:create|update|delete|remove)$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/s$/i, '')
    .replace(/^_+|_+$/g, '')
    .toLowerCase() || 'resource';
  const aliases: Record<string, string> = {
    adgroup: 'ad_group',
    adset: 'ad_set',
    ad_group_ad: 'ad',
    ad_group_criteria: 'criterion',
    responsive_search_ad: 'ad',
    campaign_criteria: 'criterion',
    campaign_criterion: 'criterion',
  };
  return aliases[normalized] ?? normalized;
}

function pathIdentity(value: string): { id: string; resource: string } | undefined {
  const segments = value.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
  if (segments.length < 2) return undefined;
  const candidate = segments.at(-1)!;
  if (/^(?:query|search|get|(?:bulk[-_])?(?:create|update|delete|remove))$/i.test(candidate)) return undefined;
  return { id: candidate, resource: normalizeResource(segments.at(-2)!) };
}

interface IdentityCandidate {
  id: string;
  key: string;
  resource: string;
}

function identitySpecificity(key: string): number {
  if (/^(?:path|resource_name)$/.test(key)) return 140;
  if (/(?:keyword|criterion|recommendation|shared_budget)/.test(key)) return 120;
  if (/^id$/.test(key) || /(?:object|resource)_id$/.test(key)) return 110;
  if (/(?:creative|asset|^ad_id$)/.test(key)) return 100;
  if (/(?:ad_group|adgroup)/.test(key)) return 90;
  if (/campaign/.test(key)) return 80;
  if (/promoted_object/.test(key)) return 20;
  return 60;
}

function collectIdentities(
  value: unknown,
  key: string,
  singles: IdentityCandidate[],
  plurals: IdentityCandidate[],
  parentKey = '',
): void {
  const normalizedKey = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (Array.isArray(value)) {
    if (/(?:^|_)(?:ids|resource_names)$/.test(normalizedKey)) {
      for (const item of value) {
        if (typeof item !== 'string') continue;
        const path = pathIdentity(item);
        plurals.push({
          id: path?.id ?? item,
          key: normalizedKey,
          resource: path?.resource ?? normalizeResource(normalizedKey.replace(/_(?:ids|resource_names)$/, '')),
        });
      }
    }
    value.forEach((item) => collectIdentities(item, key, singles, plurals, parentKey));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      collectIdentities(child, childKey, singles, plurals, normalizedKey);
    }
    return;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value);
  if (/(?:^|_)(?:resource_name|path)$/.test(normalizedKey)) {
    const identity = pathIdentity(text);
    if (identity) singles.push({ id: identity.id, key: normalizedKey, resource: identity.resource });
  } else if (/(?:^|_)id$/.test(normalizedKey) && !/(?:account|advertiser|customer)_id$/.test(normalizedKey)) {
    const resourceKey = normalizedKey === 'id' && parentKey
      ? parentKey
      : normalizedKey.replace(/_id$/, '');
    singles.push({ id: text, key: normalizedKey, resource: normalizeResource(resourceKey || 'entity') });
  }
}

export function defaultTargetKeys(input: {
  provider: string;
  tool: string;
  accountId: string;
  kind: WriteKind;
  payload: Record<string, unknown>;
  resourceHint?: string;
}): string[] {
  if (input.kind === 'create') {
    const genericResource = ['service', 'edge', 'resource', 'path']
      .map((key) => input.payload[key])
      .find((value): value is string => typeof value === 'string');
    const typedAliases: Record<string, string> = {
      google_add_keywords: 'criterion',
      apple_upload_asset: 'asset',
    };
    const typedResource = typedAliases[input.tool] ?? input.tool.match(/_create_(.+)$/)?.[1];
    const resource = normalizeResource(input.resourceHint ?? genericResource ?? typedResource ?? 'resource');
    return [`${input.provider}:${input.accountId}:create:${resource}`];
  }
  const singles: IdentityCandidate[] = [];
  const plurals: IdentityCandidate[] = [];
  collectIdentities(input.payload, '', singles, plurals);
  const candidates = plurals.length
    ? plurals
    : singles.filter((candidate) => {
        const mostSpecific = Math.max(...singles.map((item) => identitySpecificity(item.key)));
        return identitySpecificity(candidate.key) === mostSpecific;
      });
  const identities = [...new Set(candidates.map((candidate) => candidate.id).filter(Boolean))].sort();
  if (!identities.length) return [`${input.provider}:${input.accountId}:collection`];
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  return identities.map((identity) => {
    const candidate = byId.get(identity)!;
    const hintedResource = input.resourceHint
      ? normalizeResource(input.resourceHint)
      : candidate.resource === 'resource' && typeof input.payload.resource_type === 'string'
        ? normalizeResource(input.payload.resource_type)
        : candidate.resource;
    const resource = input.provider === 'meta' ? 'entity' : hintedResource;
    return `${input.provider}:${input.accountId}:${resource}:${identity}`;
  });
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
  targetKey?: (input: { accountId: string; payload: Record<string, unknown> }) => string | string[];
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
      const canonicalAccountId = provider.canonicalAccountId?.(account_id) ?? account_id.trim();
      const configuredTargets = def.targetKey
        ? def.targetKey({ accountId: canonicalAccountId, payload })
        : defaultTargetKeys({
            provider: def.provider,
            tool: def.name,
            accountId: canonicalAccountId,
            kind: def.kind,
            payload,
          });
      const canonicalTargetKeys = [...new Set(
        Array.isArray(configuredTargets) ? configuredTargets : [configuredTargets],
      )].sort();
      const op: WriteOperation = {
        tool: def.name,
        provider: def.provider,
        accountId: canonicalAccountId,
        kind: def.kind,
        targetKey: canonicalTargetKeys[0],
        targetKeys: canonicalTargetKeys,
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
