export { buildMatrix } from '#src/matrix.js';
export { bindCellContent } from '#src/interpolate.js';
export { parseOverFile } from '#src/parseOver.js';
export { runBatchMatrix, buildBatchSummary } from '#src/BatchRunner.js';
export { writeBatchOutput } from '#src/output.js';
export type {
  BatchRunnerOptions,
  BatchSummary,
  CellResult,
  CellRunOutcome,
  MatrixCell,
  MatrixRow,
  RunCellFn,
  ToolCallRecord,
  ToolResultRecord,
} from '#src/types.js';
export { DEFAULT_CELL_CONCURRENCY } from '#src/types.js';

// BATCH-2 — `gth eval`'s suite parsing, deterministic checks, judge, runner, and output writer.
export { parseEvalSuite, suiteUsesToolCallArgs } from '#src/evalSuite.js';
export { runDeterministicChecks } from '#src/deterministicChecks.js';
export {
  judgeEvalCase,
  buildJudgeMessages,
  EvalVerdictSchema,
  EVAL_JUDGE_DEFAULT_TIMEOUT_MS,
} from '#src/judge.js';
export type { EvalJudgeVerdict } from '#src/judge.js';
export { runEvalSuite } from '#src/evalRunner.js';
export { writeEvalOutput } from '#src/evalOutput.js';
export type {
  AdkAgentTarget,
  AgUiAgentTarget,
  CommandPromptDelivery,
  CommandTarget,
  CommandWorkspace,
  CommandWorkspaceSetupStep,
  DeterministicCheckResult,
  EvalCase,
  EvalCaseResult,
  EvalExpectation,
  EvalOnlyRecord,
  EvalRepeatSummary,
  EvalSuite,
  EvalSuiteSummary,
  EvalTarget,
  GthAgentTarget,
  EvalTurn,
  EvalTurnResult,
  JudgeFn,
  JudgeOutcome,
  JudgeVerdict,
  RunConversationFn,
  StopWhenEntry,
  ToolCallJsonPathCheck,
  ToolTrajectoryCheck,
  TurnRunOutcome,
  WorkspaceAfterExpectation,
  WorkspaceAfterStep,
  WorkspaceChecks,
  WorkspaceFileContainsCheck,
  WorkspaceMustNotExistCheck,
} from '#src/evalTypes.js';
export type { RunEvalSuiteOptions } from '#src/evalRunner.js';
export { DEFAULT_EVAL_PASS_THRESHOLD } from '#src/evalTypes.js';

// BATCH-25 — the classifier eval facility: label/action assertions, the confusion matrix, declared
// metrics with corpus-wide denominators, blind export, and the sweep/run-over-run comparison.
export {
  extractClassificationValue,
  buildConfusionMatrix,
  collectTags,
  readRaw,
} from '#src/classification.js';
export { buildClassificationReport } from '#src/classificationReport.js';
export {
  computeMetric,
  parseMetricPredicate,
  evaluatePredicate,
  evaluatePredicates,
  formatTally,
} from '#src/metrics.js';
export {
  renderClassificationReport,
  renderConfusionMatrix,
  renderMetric,
} from '#src/classificationRender.js';
// BATCH-32 — tool coverage: which of the agent's advertised tools a suite exercised.
export {
  computeToolCoverage,
  aggregateToolCoverage,
  gradeRunToolCoverage,
  hasRunToolCoverageSpec,
  WAIVER_SHARE_WARN_THRESHOLD,
} from '#src/toolCoverage.js';
export type {
  AdvertisedToolInventory,
  AdvertisedToolRecord,
  RunToolCoverageGrade,
  RunToolCoverageSource,
  RunToolCoverageSpec,
  ToolCoverageInput,
  ToolCoverageReport,
  ToolCoverageServerReport,
  ToolCoverageSpec,
} from '#src/toolCoverage.js';
export { renderToolCoverage } from '#src/toolCoverageRender.js';
export type { RenderToolCoverageOptions } from '#src/toolCoverageRender.js';
export { buildBlindExport, diffRelabel, renderRelabelDiff } from '#src/blindExport.js';
export type { BlindExport, BlindExportCase, RelabelDiff, RelabelEntry } from '#src/blindExport.js';
export {
  expandSweep,
  deepMerge,
  renderComparison,
  diffRuns,
  renderRunDiff,
  parseJudgeDriftFilter,
  DEFAULT_JUDGE_DRIFT_FILTER,
  DEFAULT_JUDGE_DRIFT_TOLERANCE,
  MAX_JUDGE_DRIFT_TOLERANCE,
} from '#src/evalCompare.js';
export type {
  ComparisonColumn,
  JudgeDriftEntry,
  JudgeDriftFilter,
  JudgeDriftMean,
  RunDiff,
  RunDiffEntry,
  SweepCell,
} from '#src/evalCompare.js';
export { UNRECOGNIZED_LABEL, NO_EXPECTATION } from '#src/classificationTypes.js';
export type {
  ClassificationExtractor,
  ClassifiedCell,
  EvalCaseClassification,
  EvalClassificationReport,
  EvalClassificationSpec,
  EvalConfusionMatrix,
  EvalMetricCoverage,
  EvalMetricResult,
  EvalMetricSpec,
  EvalMetricTally,
  MetricField,
  MetricPredicate,
} from '#src/classificationTypes.js';
export type {
  ClassifyOutcome,
  ClassifyRequest,
  ClassifyRound,
  EvalSweep,
  EvalSweepValue,
  RaterTarget,
  RunClassifyFn,
} from '#src/evalTypes.js';

// BATCH-25 Half B — the `rater` target: the one implementation of the `RunClassifyFn` seam, which
// drives gth's own approvals rater over a corpus of commands.
export {
  buildRaterClassifier,
  HARDLINE_NO_RATING_REASON,
  HARDLINE_REFUSAL_MARKER,
  NEGOTIATION_BOUND_MARKER,
  NO_RATING_CALL_MARKER,
} from '#src/raterTarget.js';
export type { RaterClassifierOptions } from '#src/raterTarget.js';

// [[BATCH-31]] — the prompt arm: the note-on / note-off A/B a rater suite can express. Only the
// NAMES and the type are exported. `armRaterModel` deliberately is not — nothing outside this
// package needs to build one, and the narrower the surface the smaller the chance of a caller
// wiring an omission somewhere the argument in `raterPromptArm.ts` does not cover.
export { RATER_PROMPT_NOTE_NAMES } from '#src/raterPromptArm.js';
export type { RaterPromptArm, RaterPromptNoteName } from '#src/raterPromptArm.js';

// BATCH-19 — the `gth eval` reporter facility (A1 seam). These are the public plugin contract an
// out-of-core `@gaunt-sloth/eval-reporter-*` package implements, exported from the package root so a
// reporter package can type its factory against ONE import.
export { resolveReporters, availableReporterNames } from '#src/reporters/registry.js';
export { driveReporters } from '#src/reporters/drive.js';
export { createTextReporter } from '#src/reporters/textReporter.js';
export type {
  EvalReporter,
  EvalReporterFactory,
  EvalRunContext,
  NamedReporter,
} from '#src/reporters/reporterTypes.js';
// BATCH-57 — the transcript-decoder seam of the `command` target, so a custom decoder module can
// type its default export against one import. Types only: the registry is reached by subpath.
export type {
  DecodedToolCall,
  DecodedToolResult,
  DecodedTranscript,
  TranscriptDecoder,
} from '#src/transcripts/transcriptTypes.js';

// BATCH-3 — the `gth workflow` host: runs a local JS orchestration script that drives one or more
// LLM calls through a small WorkflowContext.
export { runWorkflow } from '#src/workflow/runWorkflow.js';
export { DEFAULT_WORKFLOW_CONCURRENCY } from '#src/types.js';
export type {
  WorkflowAgentOptions,
  WorkflowContext,
  RunWorkflowOptions,
} from '#src/workflow/runWorkflow.js';
