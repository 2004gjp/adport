export { AdportError, type AdportErrorCode } from './errors.js';
export { adportHome } from './paths.js';
export {
  METRICS,
  ENTITY_LEVELS,
  DATE_PRESETS,
  resolveDateRange,
  rangeDayCount,
  type MetricName,
  type EntityLevel,
  type DatePreset,
  type DateRange,
  type NormalizedQuery,
  type Report,
  type ReportRow,
} from './model.js';
export {
  ProviderRegistry,
  assertExecutionEvidence,
  assertReportLevelSupported,
  selectConnectedProviders,
  type Account,
  type AdProvider,
  type BudgetDelta,
  type ProviderCapabilities,
  type StandardAction,
  type StandardActions,
  type ExecutionEvidence,
  type ExecutionStatus,
  type WriteGuard,
  type WriteExecutionContext,
  type WritePermit,
  type WriteKind,
  type WriteOperation,
  type WritePreview,
  type WriteResult,
} from './provider.js';
export {
  type AuditFinding,
  type FindingExecution,
  type FindingSeverity,
  type FindingStatus,
  type Rule,
  type RuleContext,
  type RuleFinding,
  type RulePack,
} from './audit/types.js';
export { corePerformancePack } from './audit/packs/core-performance.js';
export { FindingsStore, type FindingsRepository } from './audit/store.js';
export { AuditRunner, type AuditRunOptions, type AuditRunResult } from './audit/runner.js';
export { auditTools } from './audit/tools.js';
export { CredentialStore, type CredentialRecord, type CredentialSource } from './credentials/store.js';
export { policySchema, loadPolicy, DEFAULT_POLICY, type Policy, type LoadedPolicy } from './policy/policy.js';
export { PendingStore, type PendingOperation, type PendingOperationStore } from './policy/pending.js';
export { AuditLog, type AuditEntry, type AuditEntryStore } from './policy/audit.js';
export {
  SqliteOperationLedger,
  type AttemptClaim,
  type AttemptRecord,
  type LedgerEvent,
  type OperationLedger,
  type OperationRecord,
  type OperationState,
} from './policy/ledger.js';
export {
  PolicyEngine,
  hashApproval,
  hashOperation,
  type ApplyOutcome,
  type ApplyRequest,
  type ValidationOutcome,
} from './policy/engine.js';
export {
  ToolRegistry,
  defineTool,
  type AnyToolDefinition,
  type ToolAnnotations,
  type ToolContext,
} from './tools/registry.js';
export { defaultTargetKeys, guardedWriteTool } from './tools/write.js';
export { builtinTools } from './tools/builtin.js';
export { MockProvider, mockTools } from './testing/mock-provider.js';
export {
  createContext,
  type AdportRuntime,
  type CreateContextOptions,
  type ProviderModule,
} from './context.js';
