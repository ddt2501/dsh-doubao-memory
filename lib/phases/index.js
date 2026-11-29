/**
 * phases 域 facade（2026-11-28 · P2 分层解耦）。
 *
 * 纯 re-export：wiring（lib/index.js）与其它域只经本文件取 phases 公开入口，
 * 不再直取 service/schedule/audit/normalize 内部文件。
 * 内部文件原地不动（测试与 RUNTIME 脚本的既有 import 不受影响）。
 */

export {
  mountPhaseService, collectApiKeyEnvNames, detectSkipped,
  writeCurrent, clearCurrent, detectInterrupted,
  taskOf, writeTaskSnapshot, PHASE_ENV_ALLOW, buildPhaseEnv, resolvePhaseCwd, fireIngestDone,
} from './service.js'
export { cronMatches, readPhaseState, lastDueAt, duePhases, markFailed, markRan } from './schedule.js'
export { recordRun, readRuns, lastRunByPhase } from './audit.js'
export { dedupeAssertionList, dedupeAssertions, dedupeLogs, normalizeAfterPhase } from './normalize.js'