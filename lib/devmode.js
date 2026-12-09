/**
 * dev 协调模式 —— 主 agent 只写文档，代码写入强制派发子代理。
 *
 * 设计共识（2026-11-24，见 PROGRESS.md）：
 *  - 主 agent 只对接协调；代码工作按风险分级派给**干净上下文**的子代理（无人格、有 memory call）。
 *  - 强制手段在**工具层**（guard），不靠提示词自觉 ⇒ 模型无关。
 *  - **pwsh 保留给主 agent**：它有上下文、懂用户电脑；让无上下文子代理拿宽 shell 更危险。
 *    子代理的 shell 应收进紧沙箱（workspace-write），能 dev/test 但越不了界。
 *  - edit/write 只写文本；白名单放行文档(.md)，挡代码。office(.docx/.xlsx/.pdf/.pptx) 是二进制，
 *    走 office_render/脚本，不经 edit/write，天然放行。
 *  - 诚实边界：pwsh 是合法残留旁路（为安全主动保留），故非 airtight 100%；edit/write 主路径是硬挡。
 *
 * 本模块是**纯决策 + 状态**，便于单测；guard 注册在 index.js。
 */

import { readFileSync } from 'node:fs'

/** edit/write 放行的文本扩展名（文档/进度/人格）。office 二进制不经此工具。 */
const DOC_EXT = new Set(['.md', '.markdown'])

let enabled = false

/**
 * 最近一次**真正发生的**切换（从 != 到）。null = 尚未切换过。
 * host 侧（index.js）据此写审计行；测试也读它。
 * @type {{at: string, from: boolean, to: boolean, source: string}|null}
 */
let lastToggleRecord = null

/**
 * 开/关 dev 协调模式（UI 开关 / 斜杠命令 / 配置都调它）。
 *
 * @param {boolean} on - 目标状态
 * @param {string} [source='unknown'] - 谁触发的：mount / ui / command / unknown
 * @returns {{at: string, from: boolean, to: boolean, source: string}|null}
 *   发生了切换 ⇒ 本次记录；值没变 ⇒ null（不刷新 lastToggle，避免 mount 每次覆盖审计）
 */
export function setDevMode(on, source = 'unknown') {
  const next = Boolean(on)
  const prev = enabled
  enabled = next
  if (next === prev) return null
  lastToggleRecord = {
    at: new Date().toISOString(),
    from: prev,
    to: next,
    source: String(source ?? 'unknown'),
  }
  return { ...lastToggleRecord }
}

export function isDevMode() {
  return enabled
}

/** 最近一次真正发生的切换记录（副本；没切换过返回 null） */
export function lastToggle() {
  return lastToggleRecord ? { ...lastToggleRecord } : null
}

/**
 * **复位模块级单例**（2026-11-28 · P2 热重载正确性）。
 *
 * `enabled` / `lastToggleRecord` 是跨挂载的模块级状态：插件 dispose 后如果
 * 不复位，重载时 `applyDevMode(on,'mount')` 会读到"已经是这个值"⇒ 不记审计；
 * 测试之间也会互相污染。⇒ 挂载清理里调用本函数。
 *
 * 注意：只复位**运行时态**，不写任何文件；持久值在配置里，下次 apply 会重新读。
 */
export function resetDevMode() {
  enabled = false
  lastToggleRecord = null
}

/** 取小写扩展名（含点）；无扩展名返回 '' */
export function extOf(filePath) {
  const m = String(filePath ?? '').match(/\.([a-z0-9]+)$/i)
  return m ? '.' + m[1].toLowerCase() : ''
}

/**
 * 纯决策：主 agent 的这次写入该不该被挡。
 * @returns {string|null} 拒绝理由（string）或放行（null）
 */
export function writeDenial({ devMode, isRoot, toolName, filePath }) {
  if (!devMode) return null                          // 模式关 ⇒ 全放行
  if (!isRoot) return null                           // 子代理不受影响（它们负责写代码）
  if (toolName !== 'edit' && toolName !== 'write') return null  // pwsh/其它工具保留
  if (DOC_EXT.has(extOf(filePath))) return null      // 文档放行
  return (
    `dev 协调模式：主 agent 只写文档(.md)，代码/其它文件请派发子代理执行` +
    `（目标 ${filePath || '(未知)'}）。如需亲自写，请关闭 dev 模式。`
  )
}

/**
 * dev 协调模式 · 协调者 SOP（devMode ON 时注入主 agent 的 system section）。
 * 按改动风险分级派发干净上下文独立子代理：常规开发自测 + 主 agent 复跑验收，
 * 高危改动增派独立只读 Diff 审计。做进插件，不用 skill。
 * 有界（~500 tok），只在 devMode + 顶层注入。
 *
 * 文案外置在同目录 devmode-coordinator.md：prose 归 .md，dev 模式下主 agent 可直接维护，
 * 不与代码写入互相挡。路径相对本模块（import.meta.url），不依赖 cwd。
 * **每次调用都读**（文件 ~690 字符，开销可忽略）⇒ .md 编辑后无需重启即生效，无缓存失效问题。
 * 读失败 / 内容为空 ⇒ 返回兜底文案（不抛错，不崩注入），并 console.error 一次性日志（同错去重）。
 */
const COORDINATOR_SOP_FALLBACK =
  '【dev 协调模式 · 你的角色：协调者】你不亲自写代码，代码工作派发干净上下文的独立子代理，' +
  '按风险分级，拿不准一律按高危：常规改动由开发子代理实现并自测，你用 pwsh 独立复跑验收' +
  '（不轻信自述）并过一遍 diff，Bug 尽量走原始复现路径；高危改动先对比既定基线（已知红单列），' +
  '派审计前你跑 git status + diff 并附需求与验收标准，再派独立只读审计子代理（不复用开发上下文）' +
  '按需读关键不变量、禁止无差别重读全仓，协议/安全与存储迁移改动由你真实实跑、输出交给审计。' +
  '你保留 pwsh、写文档(.md)、recall_memory。'

/** 已日志过的失败签名：同一错误只报一次（避免每次注入刷屏）；读成功后复位。 */
let sopErrorLogged = null

export function renderCoordinatorSection() {
  try {
    const text = readFileSync(new URL('./devmode-coordinator.md', import.meta.url), 'utf8')
    if (!text.trim()) throw new Error('devmode-coordinator.md 内容为空')  // 空文件视为异常：走兜底，下次重读
    sopErrorLogged = null
    return text
  } catch (err) {
    const sig = String(err?.message ?? err)
    if (sopErrorLogged !== sig) {
      sopErrorLogged = sig
      console.error(`[dsh-doubao-memory] 协调者 SOP 读取失败，暂用兜底文案：${sig}`)
    }
    return COORDINATOR_SOP_FALLBACK
  }
}