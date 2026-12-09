/**
 * memory 域 facade（2026-11-28 · P2 分层解耦）。
 *
 * 纯 re-export：wiring（lib/index.js）与其它域只经本文件取 memory 公开入口，
 * 不再直取 store/export/tools/idle-extract/safety-net 等内部文件。
 * 内部文件原地不动（测试与 RUNTIME 脚本的既有 import 不受影响）。
 */

export { openMemoryStore, setFactMemoryStore, getFactMemoryStore, SCHEMA_VERSION } from './store.js'
// 动力学语义常量（C2 lint 宿主内管线复用，避免魔数漂移）：store.js 已 re-export 自 dynamics.js
export { IMPORTANCE_FLOOR, ACTIVE_R_THRESHOLD, PROTECT_IMPORTANCE } from './store.js'
export {
  buildFactView, SOLIDIFY_CONFIG_DEFAULTS, SOLIDIFIED_DEFAULTS, DEGRADED_LIMIT,
  resolveSolidify, selectSolidified, selectDegraded, exportRow,
} from './export.js'
export { mountFactMemoryTools } from './tools.js'
export { mountFactExtract } from './idle-extract.js'
export { mountDailySafetyNet, runSafetyNet, isSafetyNetRunning } from './safety-net.js'
export { recallMemories, recallFacts, rankFacts, selectPool, packGists, factDesc, R_THRESHOLD, FACT_WEIGHTS } from './recall.js'
// 检索策略扩展点（P2.5）：wiring 经 facade 取 resolveRetriever/createRetrieverSelector，
// 不直取 memory/retrieval.js 内部。编排器（recall.js）只依赖 Retriever 接口。
export { LexicalRetriever, SemanticRetriever, defaultRetriever, resolveRetriever, createRetrieverSelector } from './retrieval.js'
export { upsertMemories } from './upsert.js'
export { extractFactsFromText, extractFactsFromMessages, buildExtractPrompt, buildTranscript, parseFactsJson } from './extract.js'
export { makeFactLlmCall, callOnce, DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT } from './llm-call.js'