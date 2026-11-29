/**
 * persona 域 facade（2026-11-28 · P2 分层解耦）。
 *
 * 纯 re-export：persona 域的公开入口（persona-generate / persona-prompt /
 * persona-registry，位于 lib 根）统一经本文件暴露；wiring（lib/index.js）
 * 只经本 facade 取用，不再直取 persona-* 内部文件。
 * 内部文件原地不动（测试与既有 import 不受影响）。
 */

export { generatePersonaFiles, hasPersonaContent, GENERATED_MARK } from '../persona-generate.js'
export { mountPersonaPrompt, loadPersonaIdentity, renderPersonaSection, SOUL_EXCERPT_LIMIT, TOTAL_LIMIT, SNAPSHOT_EXCERPT_LIMIT } from '../persona-prompt.js'
export {
  classifyPersonaDir, listPersonas, resolveActivePersona, writeOrigin, readOrigin,
  personasRoot, personasRoots, ORIGIN_FILE, MANAGED_FILES,
} from '../persona-registry.js'