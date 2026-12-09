/**
 * **设置页视图**（人格清单 / 事实记忆浏览）—— 2026-11-28 · P1-1 隔离加固。
 *
 * ## 为什么改到这里（旧实现的坑）
 *
 * 旧实现把视图写到 `cfg.memory.targetCwd`（= **活的工作区根**，本机 `D:\dsh`）：
 *   - `.doubao-personas.json` 被 git 跟踪，HEAD 里还存着测试污染（`%TEMP%` 路径）；
 *   - 每个测试/每个实例都会往用户工作区写文件 ⇒ 工作区不再是用户的；
 *   - 双开 DSH 时两个进程往同一文件写，互相覆盖。
 *
 * ⇒ 现在视图**只写实例状态目录**：`<stateDir>/views/personas.json`、
 *   `<stateDir>/views/facts.json`。**一个字节都不写工作区**。
 *
 * ## 客户端怎么找到它（浏览器读不到 Host 的绝对路径）
 *
 * 浏览器只能读**工作区相对路径**（`remote.workspaceFiles.read(sid, rel)`），
 * 而 stateDir 是 Host 侧绝对路径（可能由配置/persona 选择动态决定）。
 * ⇒ Host 写一份**指针索引**（只含 stateDir 与两个视图的绝对路径，不含视图数据本身）。
 *   客户端从 `remote.$host.home` 推出索引路径，读索引后再用**绝对路径**读视图
 *   （DSH 的 workspaceFiles.read 明确允许读工作区外的绝对路径）。
 *
 * ## ⚠️ 索引落点 = `os.homedir()`，**不是** `$DSH_HOME`（2026-11-28 P1-1 真回归修复）
 *
 * 真实 DSH 契约（安装版源码核对）：
 *   - `@deepseek-ai/dsh-api-remotes/src/index.ts:43`
 *       `ctx.typertGateway.registerRemoteEvents(remoteEventSource(ctx), { home: homedir() })`
 *   - `@deepseek-ai/dsh-api-gateway/src/index.ts:344`
 *       `registration = { …, host: { home: host.home } }`（ready 帧只带这一个 home）
 *   - `@deepseek-ai/dsh-api-gateway/src/client/index.ts:204-213`
 *       `get $host() { return { home: <ready 帧 host.home>, isLoopback } }`
 *
 * ⇒ 客户端 `ctx.remote.$host.home` === **Host 进程的 `os.homedir()`**（本机
 *   `C:\Users\ddt`），而 `profileContext.home` === `$DSH_HOME`（`C:\Users\ddt\.dsh`）。
 *   两者差一层！旧实现把索引写到 `profileContext.home` ⇒ 客户端去 `os.homedir()`
 *   读 ⇒ ENOENT ⇒ 设置页人格下拉/事实浏览静默失效。
 *   `$host` **没有**任何暴露 `$DSH_HOME` 的字段（只有 home / isLoopback）。
 *
 * ⇒ 索引必须写到 **`os.homedir()/.doubao-memory/views.json`**，与 `$host.home` 同源。
 *   落点由调用方（index.js）用 `os.homedir()` 计算并传入；本模块只负责按给定 home 写。
 *
 * ## 多实例 / 多 profile（索引是 map，不是单文件互相覆盖）
 *
 * 双开 DSH（Desktop + Web / 两份 Desktop）共用同一个 `os.homedir()`。若索引是
 * 单文件，两个实例会互相覆盖 ⇒ 客户端可能读到**别的实例**的视图。
 * ⇒ 索引 v2 是**按 dataRoot 建键的 map**：每个实例只更新自己那条 entry，
 *   保留别人的。客户端读到 map 后，按**自己宿主的配置**（configForms 快照，
 *   天然 host 专属）选出对应 entry（见 client.js 的 pickDiscoveryEntry）。
 *   无法区分时退回唯一 entry / 最新 entry（单实例永远正确）。
 *
 * ⚠️ 索引是**插件运行时状态**，不是用户配置/工作区；没有真实宿主上下文
 *    （profileContext）的测试双打自动跳过，绝不污染真实用户 home。
 */

import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomicSync } from './statefile.js'

/** 视图目录名（相对 stateDir） */
export const VIEWS_DIR = 'views'
/** 人格清单视图文件名（不含扩展名） */
export const PERSONA_VIEW = 'personas'
/** 事实记忆视图文件名（不含扩展名） */
export const FACT_VIEW = 'facts'
/** home 下的指针索引（**相对 os.homedir()**，与客户端 $host.home 同源） */
export const DISCOVERY_REL = join('.doubao-memory', 'views.json')
/** 索引格式版本（v2 = 按 dataRoot 建键的 map） */
export const DISCOVERY_VERSION = 2

/**
 * 视图目录：`<stateDir>/views`。
 * @param {object} paths - resolvePaths 的结果
 * @returns {string}
 */
export function viewsDirOf(paths) {
  return join(paths.state, VIEWS_DIR)
}

/**
 * 某个视图文件的绝对路径。
 * @param {object} paths
 * @param {string} name - 视图名（`personas` / `facts`）
 * @returns {string}
 */
export function viewPathOf(paths, name) {
  return join(viewsDirOf(paths), `${name}.json`)
}

/**
 * 读已有索引（坏文件 / 不存在 / 非 v2 ⇒ 返回空 entries）。
 * 只用于 writeDiscovery 的**合并**（保留别的实例的 entry）。
 * @param {string} file
 * @returns {{version:number, entries:Record<string,object>}}
 */
export function readDiscovery(file) {
  try {
    if (!file || !existsSync(file)) return { version: DISCOVERY_VERSION, entries: {} }
    let raw = readFileSync(file, 'utf8')
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)   // BOM 会让 JSON.parse 抛
    const parsed = JSON.parse(raw)
    if (parsed && parsed.version === DISCOVERY_VERSION && parsed.entries && typeof parsed.entries === 'object') {
      return { version: DISCOVERY_VERSION, entries: parsed.entries }
    }
    // 旧 v1 单实例索引：升级后直接以 v2 map 重建（不保留无 dataRoot 键的旧条目）
    return { version: DISCOVERY_VERSION, entries: {} }
  } catch {
    return { version: DISCOVERY_VERSION, entries: {} }
  }
}

/**
 * 写指针索引（`os.homedir()/.doubao-memory/views.json`，v2 map）。
 *
 * 内容只有路径和生成时间；**视图数据仍在 stateDir**。
 * 按 dataRoot 建键，**合并**已有 entry（不覆盖别的实例）。
 * 失败静默返回 null（客户端读不到就退回输入框，不影响任何功能）。
 *
 * @param {string} home - 索引落点 home（调用方传 `os.homedir()`，与 $host.home 同源）
 * @param {object} paths
 * @param {object} [meta] - 客户端选 entry 用的匹配键（来自本实例配置）
 * @param {string} [meta.configDataRoot] - 原始 cfg.dataRoot（未配 = ''）
 * @param {string} [meta.configStateDir] - 原始 cfg.stateDir（未配 = ''）
 * @param {string} [meta.assistantName]
 * @param {string} [meta.activeId]
 * @param {string} [meta.profile] - profileContext.name
 * @returns {string|null} 索引文件路径（没写成为 null）
 */
export function writeDiscovery(home, paths, meta = {}) {
  if (!home || !paths?.state || !paths?.dataRoot) return null
  try {
    const file = join(String(home), DISCOVERY_REL)
    // 合并：读已有 map → 只更新自己这条（dataRoot 键）→ 原子写回。
    // ⚠️ read-modify-write 在两个实例**同时**写时仍有极小竞态窗口；原子 rename
    //    保证单次写不半截，丢的 entry 会在下次刷新（人格挂载 / 事实每 10 分钟）补回。
    const { entries } = readDiscovery(file)
    const key = String(paths.dataRoot)
    entries[key] = {
      stateDir: paths.state,
      views: {
        [PERSONA_VIEW]: viewPathOf(paths, PERSONA_VIEW),
        [FACT_VIEW]: viewPathOf(paths, FACT_VIEW),
      },
      generatedAt: new Date().toISOString(),
      configDataRoot: String(meta.configDataRoot ?? ''),
      configStateDir: String(meta.configStateDir ?? ''),
      assistantName: String(meta.assistantName ?? ''),
      activeId: String(meta.activeId ?? ''),
      profile: String(meta.profile ?? ''),
    }
    writeFileAtomicSync(file, JSON.stringify({
      version: DISCOVERY_VERSION,
      generatedAt: new Date().toISOString(),
      entries,
    }, null, 2))
    return file
  } catch {
    return null
  }
}

/**
 * 写一个视图 + 刷新指针索引。
 *
 * @param {object} paths
 * @param {string} name - 视图名（`personas` / `facts`）
 * @param {object} payload - 视图数据
 * @param {string} [home] - 索引落点 home（有就顺带刷新索引；= os.homedir()）
 * @param {object} [meta] - 见 writeDiscovery
 * @returns {string} 视图文件路径（写失败会抛）
 */
export function writeView(paths, name, payload, home = '', meta = {}) {
  const file = viewPathOf(paths, name)
  writeFileAtomicSync(file, JSON.stringify(payload, null, 2))
  writeDiscovery(home, paths, meta)
  return file
}