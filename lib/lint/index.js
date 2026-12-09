/**
 * lint 域 facade（C2 宿主内管线，2026-11-29）。
 *
 * 纯 re-export：wiring（lib/index.js）与其它域只经本文件取 lint 公开入口，
 * 不直取 pipeline/frontmatter/aging/schema 内部文件（import-graph 护栏）。
 */

export { runLintPipeline, mountLintInHost, isLintInHostRunning, alignIndex } from './pipeline.js'
export {
  parseFrontmatter, readPageFields, applyWhitelistFields, parseFields, WHITELIST_FIELDS,
  FM_RE, stripYamlQuotes, fmScalar, fmArray, fmDate,
} from './frontmatter.js'
export { ageWikiPage, HALF_LIFE, DEFAULT_TTL } from './aging.js'
export { buildAlignPrompt, parseAlignJson, ALIGN_KINDS } from './schema.js'