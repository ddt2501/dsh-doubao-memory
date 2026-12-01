/**
 * reflect 域 facade（C2 reflect 宿主内管线，2026-11-29）。
 *
 * 纯 re-export：wiring（lib/index.js）与测试只经本文件取 reflect 公开入口，
 * 不直取 pipeline/schema 内部文件（import-graph 护栏）。
 */

export {
  runReflectPipeline, mountReflectInHost, isReflectInHostRunning,
  readReflectMaterials, DEFAULT_MIN_INTERVAL_DAYS,
} from './pipeline.js'
export {
  buildReflectPrompt, parseReflectJson, renderSnapshotLatest, extractJsonObject,
  SIX_QUESTIONS, FORBIDDEN_WORDS,
  MAX_ANSWER_CHARS, MAX_DWELLING_CHARS, MAX_OBSERVATION_CHARS, MAX_ANCHOR_CHARS,
} from './schema.js'
