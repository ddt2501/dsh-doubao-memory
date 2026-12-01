/**
 * ingest 域 facade（C2 ingest 宿主内管线，2026-11-29）。
 *
 * 纯 re-export：wiring（lib/index.js）与测试只经本文件取 ingest 公开入口，
 * 不直取 pipeline/schema/sessions 内部文件（import-graph 护栏）。
 */

export { runIngestPipeline, mountIngestInHost, isIngestInHostRunning } from './pipeline.js'
export {
  buildIngestPrompt, parseIngestJson, renderRawReport, extractJsonObject,
  MAX_SUMMARY_CHARS, MAX_TOPICS, MAX_MOMENTS, MAX_LIST_ITEMS, MAX_ITEM_CHARS,
} from './schema.js'
export {
  collectDayConversations, sessionServicesOf, safeService,
  contentText, messageOfEvent, isHumanMessage, isDerivedSession, isInsideDir,
} from './sessions.js'
