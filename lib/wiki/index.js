/**
 * wiki 域 facade（C2 wiki 宿主内管线，2026-11-29）。
 *
 * 纯 re-export：wiring（lib/index.js）与测试只经本文件取 wiki 公开入口，
 * 不直取 pipeline/schema/frontmatter 内部文件（import-graph 护栏）。
 */

export { runWikiPipeline, mountWikiInHost, isWikiInHostRunning } from './pipeline.js'
export {
  parseWikiPage, readWikiMeta, renderPage, applyPageUpdates,
  VAULT_DIRS, CATEGORY_TTL, WIKI_OWNED_FIELDS, LINT_OWNED_FIELDS,
} from './frontmatter.js'
export {
  buildWikiPrompt, parseWikiJson, normalizeTargetPath,
  CONFLICT_CLASSES, ACTIONS_OPS,
  MAX_NEW_ENTRIES_PER_WEEK, MAX_ASSERTIONS_PER_PAGE,
} from './schema.js'
