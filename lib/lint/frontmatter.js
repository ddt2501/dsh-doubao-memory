/**
 * lint · frontmatter 解析与**白名单字段改写**（C2 宿主内管线，2026-11-29）。
 *
 * ## 为什么是纯字符串外科手术，不是 YAML 往返
 *   lint 协议铁律（RUNTIME/prompts/lint.md §关键约束 5）：frontmatter 里除
 *   `重要度/强化次数/状态/遗忘阶段/遗忘起始` 外的字段**一个都不许动**
 *   （`断言/来源/基因/作用域/手改` 等是 wiki phase / 用户的职责）。
 *   用 YAML 库 parse→stringify 往返会重排键序、改写引号/缩进、丢注释 ⇒ 等于动了别的字段。
 *   ⇒ 这里**逐行定位白名单键、只替换那一行的值**，其余行（含数组块、用户手写补充、
 *   空行、CRLF）原样保留。非白名单键即使传进来也被硬挡（WHITELIST_FIELDS 守卫）。
 *
 * ## 分层
 *   纯函数、无 IO、不依赖 cordis/DSH。只 import 本域（无）。测试可直接喂字符串。
 *   读字段给 aging.js 算老化；改写由 pipeline.js 落盘（原子写）。
 */

/** lint 唯一允许改写的 frontmatter 字段（白名单，硬守卫） */
export const WHITELIST_FIELDS = ['重要度', '强化次数', '状态', '遗忘阶段', '遗忘起始']

/**
 * frontmatter 块：开头 `---\n` … `\n---`（与 normalize.js 同口径，兼容 CRLF）。
 * 导出给 wiki/frontmatter.js 复用（W12：同一份实现，不再各写一份）。
 */
export const FM_RE = /^(---\r?\n)([\s\S]*?)(\r?\n---)/

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const round3 = (x) => Math.round(x * 1000) / 1000

/**
 * 解析 frontmatter 块为字段表（只读，供老化计算）。
 * 标量取 `key: value` 的 value 字符串；数组块（`断言:\n  - …`）与内联 `[]` 取字符串数组。
 *
 * **重复键口径（L1）**：同一键出现多次时**取第一处**。改写（applyWhitelistFields）
 * 用 findIndex 只动第一处 ⇒ 读若取最后一处，老化按 A 计算、写却落在 B，两轮后数值漂移。
 * 现在读/写都锁第一处（重复键不再有"读到的是没被改的那份"的错觉）。
 *
 * @param {string} fm - frontmatter 内部文本（不含 --- 围栏）
 * @returns {Record<string, {raw:string, value:string|string[], line:number}>}
 */
export function parseFields(fm) {
  const lines = String(fm ?? '').split(/\r?\n/)
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const m = /^([^\s:][^:]*?)\s*:\s*(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].trim()
    if (Object.prototype.hasOwnProperty.call(fields, key)) continue   // L1：重复键取第一处（与改写同口径）
    const raw = m[2].trim()
    if (raw === '') {
      // 可能是数组块：收集后续缩进 `- ` 行，直到碰到下一个顶格键
      const arr = []
      let j = i + 1
      while (j < lines.length) {
        const item = /^\s+-\s+(.*)$/.exec(lines[j])
        if (item) { arr.push(stripYamlQuotes(item[1].trim())); j++; continue }
        if (!lines[j].trim()) { j++; continue }   // 块内空行
        break
      }
      fields[key] = { raw, value: arr, line: i }
      continue
    }
    if (raw.startsWith('[') && raw.endsWith(']')) {
      const inner = raw.slice(1, -1).trim()
      const arr = inner ? inner.split(',').map((s) => stripYamlQuotes(s.trim())).filter(Boolean) : []
      fields[key] = { raw, value: arr, line: i }
      continue
    }
    fields[key] = { raw, value: stripYamlQuotes(raw), line: i }
  }
  return fields
}

/**
 * 去掉 YAML 标量两端的成对引号（单/双），并解码双引号内的 `\\` / `\"` 转义。
 *
 * 必须解码：wiki 渲染同时含单双引号的标量时会输出 `"…\"…"`（标准 YAML），
 * 旧解析只剥外层引号、把 `\"` 原样留下 ⇒ 读回值 ≠ 写入值（W7 往返断裂）。
 * 单引号标量按 YAML 只把成对的 `''` 还原成 `'`；本插件渲染器不产出该形式，解析兼容即可。
 *
 * @param {string} s
 * @returns {string}
 */
export function stripYamlQuotes(s) {
  const t = String(s ?? '').trim()
  if (t.length < 2) return t
  if (t[0] === '"' && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  if (t[0] === "'" && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/**
 * 拆整份页面文本为 frontmatter + 正文（保留原始字节，供外科手术改写）。
 * @param {string} text
 * @returns {{hasFm:boolean, open?:string, fm?:string, close?:string, body:string,
 *            fields:object, raw:string}}
 */
export function parseFrontmatter(text) {
  const raw = String(text ?? '')
  const m = raw.match(FM_RE)
  if (!m) return { hasFm: false, body: raw, fields: {}, raw }
  return {
    hasFm: true,
    open: m[1],
    fm: m[2],
    close: m[3],
    body: raw.slice(m[0].length),
    fields: parseFields(m[2]),
    raw,
  }
}

/**
 * 取标量字段字符串（数组 / 缺失给 fallback）。
 * 导出给 wiki/frontmatter.js 复用（W12：同一实现）。
 */
export function fmScalar(fields, key, fallback = '') {
  const f = fields?.[key]
  if (!f) return fallback
  return Array.isArray(f.value) ? fallback : String(f.value ?? fallback)
}

/** 取数组字段（缺失 / 标量字符串都归一成数组）。导出给 wiki 复用（W12）。 */
export function fmArray(fields, key) {
  const f = fields?.[key]
  if (!f) return []
  if (Array.isArray(f.value)) return f.value.map((x) => String(x)).filter(Boolean)
  const one = String(f.value ?? '').trim()
  return one ? [one] : []
}

/** 取日期字段 `YYYY-MM-DD`（非法 ⇒ null）。导出给 wiki 复用（W12）。 */
export function fmDate(fields, key) {
  const v = fmScalar(fields, key, '').trim()
  return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null
}

/**
 * 把字段表归一成老化计算用的结构（数值/日期/布尔）。
 * @param {object} fields - parseFields 结果
 * @param {string} [category] - 目录分类（frontmatter 缺 `分类` 时回退）
 * @returns {object}
 */
export function readPageFields(fields, category = '') {
  const num = (key, d) => {
    const v = Number(fmScalar(fields, key, ''))
    return Number.isFinite(v) ? v : d
  }
  const date = (key) => fmDate(fields, key)
  const manualRaw = fmScalar(fields, '手改', '').toLowerCase()
  return {
    category: fmScalar(fields, '分类', '') || category,
    topic: fmScalar(fields, '主题', ''),
    importance: num('重要度', 0.5),
    reinforcedCount: num('强化次数', 0),
    status: fmScalar(fields, '状态', 'active') || 'active',
    forgetStage: num('遗忘阶段', 0),
    forgetSince: date('遗忘起始'),
    forgetSincePresent: Boolean(fields?.['遗忘起始']),
    ttlDays: num('生存天数', NaN),
    updated: date('更新'),
    created: date('创建'),
    lastReinforced: date('最后强化'),
    manual: manualRaw === 'true' || manualRaw === 'yes' || manualRaw === '1',
    assertions: Array.isArray(fields?.['断言']?.value) ? fields['断言'].value : [],
  }
}

/** 白名单字段值格式化（重要度 round3、计数取整、日期/状态原样、null→空） */
function formatValue(key, val) {
  if (val == null) return ''
  if (key === '重要度') return String(round3(Number(val)))
  if (key === '强化次数' || key === '遗忘阶段') return String(Math.floor(Number(val) || 0))
  return String(val)
}

/**
 * **只改白名单字段**，其余字节原样保留。无 frontmatter ⇒ 不动（lint 只老化有 fm 的页）。
 *
 * @param {string} text - 整份页面文本
 * @param {Record<string, any>} changes - 想改的字段（非白名单键被硬挡）
 * @returns {{text:string, changed:boolean}}
 */
export function applyWhitelistFields(text, changes) {
  const raw = String(text ?? '')
  const m = raw.match(FM_RE)
  if (!m) return { text: raw, changed: false }
  const [whole, open, fm, close] = m
  const eol = open.includes('\r\n') ? '\r\n' : '\n'
  const lines = fm.split(/\r?\n/)
  let changed = false
  for (const [key, val] of Object.entries(changes ?? {})) {
    if (!WHITELIST_FIELDS.includes(key)) continue   // 硬守卫：非白名单一个都不动
    const formatted = formatValue(key, val)
    const re = new RegExp(`^\\s*${escapeRe(key)}\\s*:`)
    const idx = lines.findIndex((l) => re.test(l))
    const render = (indent) => (formatted === '' ? `${indent}${key}:` : `${indent}${key}: ${formatted}`)
    if (idx >= 0) {
      const indent = /^(\s*)/.exec(lines[idx])[1]
      const next = render(indent)
      if (lines[idx] !== next) { lines[idx] = next; changed = true }
    } else {
      lines.push(render(''))
      changed = true
    }
  }
  if (!changed) return { text: raw, changed: false }
  return { text: `${open}${lines.join(eol)}${close}${raw.slice(whole.length)}`, changed: true }
}