// SQL analysis
export * from './sql/index.js';

// Data model (schemas and types)
export * from './model/index.js';

// Runtime: scopes, recording and inline budgets
export {
  configureRuntime,
  isCaptureEnabled,
  resetRuntime,
  getState as getRuntimeState,
  type RuntimeOptions,
} from './runtime/state.js';
export {
  currentScope,
  runInScope,
  runInOpenScope,
  trackQueries,
  ignoreQueries,
  withCallSiteHint,
  beginTestScope,
  endTestScope,
  type Tracked,
} from './runtime/api.js';
export {
  ActiveScope,
  type ScopeInit,
  type ScopeOutcome,
  type CapturedQuery,
} from './runtime/scope.js';
export {
  beginQuery,
  endQuery,
  recordQuery,
  type QueryHandle,
  type QueryOutcome,
} from './runtime/record.js';
export {
  registerInternalPath,
  registerInternalPackage,
  parseCallSite,
} from './runtime/call-site.js';
export { sanitizeErrorMessage } from './runtime/values.js';
export {
  queryBudget,
  assertNoNPlusOne,
  checkScope,
  describeScope,
  QueryBudgetError,
  type QueryBudgetOptions,
} from './runtime/budget.js';
export { queryBudgetMiddleware, requestName, type RequestScopeOptions } from './runtime/http.js';

// Analysis
export { analyze, type AnalyzeInput } from './analysis/analyze.js';
export { detectNPlusOne, N_PLUS_ONE_KINDS } from './analysis/nplusone.js';
export {
  evaluateBudget,
  configuredBudget,
  countedQueries,
  mergeBudgets,
} from './analysis/budget.js';
export { buildBaseline, compareQueryCounts } from './analysis/baseline.js';
export {
  tracesFromCapture,
  traceFromScope,
  scopeKey,
  isUtility,
  type ScopeTrace,
  type TraceQuery,
} from './analysis/trace.js';
export { globMatch, isIgnored } from './analysis/ignore.js';

// Plans
export * from './plans/index.js';

// Files
export {
  buildCapture,
  serializeCapture,
  flushCapture,
  readCapture,
  loadCaptures,
  readJsonFile,
  type FlushOptions,
} from './io/capture.js';
export { loadConfig, findConfigFile, CONFIG_FILES, type LoadedConfig } from './io/config.js';
export { stableStringify, writeFileAtomic } from './io/json.js';
export { QueryBudgetFileError } from './io/errors.js';

// Reporting
export * from './report/index.js';

export { VERSION } from './version.js';

// Test-runner support (used by @querybudget/vitest and @querybudget/jest)
export { installTestHooks, type TestRunnerAdapter, type TestInfo } from './testing/runner.js';
export { queryBudgetMatchers, type MatcherResult } from './testing/matchers.js';
