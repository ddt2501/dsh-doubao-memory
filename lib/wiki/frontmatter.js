/**
 * wiki · frontmatter 解析与**确定性渲染/外科手术改写**（C2 wiki 宿主内管线，2026-11-29）。
 *
 * ## 为什么这里要写 frontmatter（与 lint 的 frontmatter.js 分工）
 *   lint 的 frontmatter.js 只做**白名单标量**改写（重要度/强化次数/状态/遗忘阶段/遗忘起始），
 *   因为协议规定 lint 不许动别的字段。wiki 的职责恰好相反：**新建页要写全套 frontmatter**，
 *   编辑已有页要改 `主题/更新/断言/基因/来源`——而 `重要度/强化次数/状态/遗忘阶段` 是 lint 的
 *   职责，wiki **一个都不许碰**（RUNTIME/prompts/wiki.md「编辑已有页时」）。
 *
 *   ⇒ 解析/引号处理/标量读取/FM_RE/TTL 全部复用 lint 的同一份实现（W12：不再各写一份，
 *     防两处口径漂移）；渲染/改写是本文件自己的（wiki 专属字段集），仍是**逐行外科手术**：
 *     只替换目标键的那几行，其余字节（正文、用户手写、lint 字段、CRLF、空行）原样保留。
 *
 * ## 分层
 *   纯函数、无 IO。只 import lint facade（解析/共享助手）与本域常量。测试直接喂字符串。
 */

import {
  parseFrontmatter, FM_RE, stripYamlQuotes as stripQuotes,
  fmScalar as scalar, fmArray as arrayOf, fmDate as dateOf, DEFAULT_TTL,
} from '../lint/index.js'

/** vault 五个知识分类（只有这些有 frontmatter；基础设施页 00/06/07/08 不碰） */
export const VAULT_DIRS = ['01-IDENTITY', '02-USER', '03-RELATIONSHIP', '04-INSIGHTS', '05-PROJECTS']

/**
 * 各分类默认 TTL（天）—— 与 docs/WikiMeta-Schema.md §3 一致。
 * W12：不再复制一份常量，直接复用 lint/aging.js 的 DEFAULT_TTL（同一份实现/同一对象）。
 */
export const CATEGORY_TTL = DEFAULT_TTL

/** 各分类语义（给 LLM prompt 用） */
export const CATEGORY_LABELS = {
  '01-IDENTITY': '人设/性格/进化',
  '02-USER': '用户信息',
  '03-RELATIONSHIP': '我们之间',
  '04-INSIGHTS': '学到的洞察',
  '05-PROJECTS': '项目工作',
}

/** wiki 自己拥有的 frontmatter 字段（新建页写全；编辑已有页只改这几项） */
export const WIKI_OWNED_FIELDS = ['主题', '更新', '断言', '基因', '来源']

/** lint 拥有、wiki 绝不改写的字段（硬守卫，编辑已有页时） */
export const LINT_OWNED_FIELDS = ['重要度', '强化次数', '状态', '遗忘阶段', '遗忘起始', '最后强化', '生存天数']

/**
 * 单条 frontmatter 数组项（断言/基因/来源）落盘的最大字符。
 *
 * 必须容纳冲突重写的「原断言；新结论（日期 修正）」——旧实现用默认 300 会把 390 字的
 * 替换串**静默截断**、尾部新结论丢失（W3）。这里明确放宽；超过此上限由 schema/管线
 * **显式拒收并记 failed**，绝不在这里悄悄砍。
 */
export const MAX_STORED_ASSERTION_CHARS = 1000

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 找出**重复的 wiki 自有 frontmatter 键**（W4）。
 *
 * lint 的 parseFields 对重复键取**第一处**（L1 已与改写 findIndex 同口径），而这里的
 * 数组改写也只动**第一处**——即便如此，重复的 `断言:` 仍意味着第二块内容会被读侧忽略/写侧
 * 不更新（用户手写的那块"隐身"）。因此 wiki 拥有的键（主题/更新/断言/基因/来源）出现 >1 次时
 * **整条拒收**（返回键名，管线记 failed 报告），交给人工收敛，绝不猜哪块算数。
 *
 * @param {string} text - 整份页面文本
 * @returns {string|null} 重复的键名；无重复 ⇒ null
 */
export function findDuplicateOwnedKey(text) {
  const m = String(text ?? '').match(FM_RE)
  if (!m) return null
  const lines = m[2].split(/\r?\n/)
  for (const key of WIKI_OWNED_FIELDS) {
    const re = new RegExp(`^\\s*${escapeRe(key)}\\s*:`)
    let count = 0
    for (const line of lines) if (re.test(line)) count += 1
    if (count > 1) return key
  }
  return null
}

/**
 * 把 parseFrontmatter 的字段表归一成 wiki 关心的结构。
 *
 * @param {object} fields - parseFrontmatter(text).fields
 * @param {string} [category] - 目录分类（frontmatter 缺 `分类` 时回退）
 * @returns {{category:string, topic:string, status:string, importance:number,
 *            manual:boolean, created:string|null, updated:string|null,
 *            assertions:string[], genes:string[], sources:string[]}}
 */
export function readWikiMeta(fields, category = '') {
  const imp = Number(scalar(fields, '重要度', ''))
  const manualRaw = scalar(fields, '手改', '').toLowerCase()
  return {
    category: scalar(fields, '分类', '') || category,
    topic: scalar(fields, '主题', ''),
    status: scalar(fields, '状态', 'active') || 'active',
    importance: Number.isFinite(imp) ? imp : 0.5,
    manual: manualRaw === 'true' || manualRaw === 'yes' || manualRaw === '1',
    created: dateOf(fields, '创建'),
    updated: dateOf(fields, '更新'),
    assertions: arrayOf(fields, '断言'),
    genes: arrayOf(fields, '基因'),
    sources: arrayOf(fields, '来源'),
  }
}

/** 一行 frontmatter 值的合法化：去换行、去前导 `- `、trim（防多行破坏 YAML） */
export function sanitizeFmText(v, max = 300) {
  let s = String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/^\s*-\s+/, '').trim()
  if (s.length > max) s = s.slice(0, max).trim()
  return s
}

/**
 * YAML 标量什么时候必须加引号（尽量少加：plain scalar 里**中段**的引号/冒号是合法的，
 * 只有首字符是指示符、出现 `: ` / ` #`、首尾空白时才必须引）。
 * 这样已有断言里的 `他说的"好了"` 之类不会被我们重编码（保持原样）。
 */
function needsYamlQuote(t) {
  if (!t) return false
  if (/^[\s'":;,?[\]{}#&*!|>%@`+-]/.test(t)) return true   // 首字符是指示符/空白
  if (/:\s/.test(t)) return true                             // `: ` 会被当映射
  if (/\s#/.test(t)) return true                             // ` #` 会被当注释
  if (/\s$/.test(t)) return true
  return false
}

/** YAML 标量按需加引号；含 `"` 时用单引号（本插件 parseFields 剥成对引号，可往返） */
function yamlScalar(s) {
  const t = String(s ?? '')
  if (!needsYamlQuote(t)) return t
  if (!t.includes('"')) return `"${t}"`
  if (!t.includes("'")) return `'${t}'`
  // 同时含两种引号且必须引号：仅极端情况；用标准 YAML 双引号转义（不丢字符优先）
  return `"${t.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** 单条数组项渲染（来源始终带双引号；断言/基因按需转义） */
function renderItem(key, v) {
  // W3：上限用 MAX_STORED_ASSERTION_CHARS（1000），不再用 300 默认值静默截断冲突重写历史
  const s = sanitizeFmText(v, MAX_STORED_ASSERTION_CHARS)
  if (key === '来源') return `  - "${s.replace(/"/g, '')}"`
  return `  - ${yamlScalar(s)}`
}

/** 渲染一个 frontmatter 块（键值对 + 数组），返回行数组（不含围栏） */
function renderFieldBlock(key, value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${key}: []`]
    return [`${key}:`, ...value.map((v) => renderItem(key, v))]
  }
  const s = sanitizeFmText(value)
  return [s === '' ? `${key}:` : `${key}: ${yamlScalar(s)}`]
}

/**
 * 渲染一个**新建页**（确定性：frontmatter 由代码补齐，LLM 只给主题/摘要/断言/正文）。
 *
 * @param {object} p
 * @param {string} p.category - 五分类之一
 * @param {string} p.title - 页面标题（`# ` 一级标题）
 * @param {string} [p.topic] - 主题（缺省 = title）
 * @param {string} [p.summary] - 一句话核心观点（`>` 引用）
 * @param {string[]} [p.assertions] - 断言（≥1）
 * @param {string[]} [p.genes] - Gene 标签
 * @param {string[]} [p.sources] - 出处（RAW/memory 链）
 * @param {string} p.body - 2-3 句洞察正文
 * @param {string} p.today - 当天 `YYYY-MM-DD`
 * @returns {string} 整份页面文本
 */
export function renderPage({ category, title, topic, summary, assertions = [], genes = [], sources = [], body, today }) {
  const cat = VAULT_DIRS.includes(category) ? category : '02-USER'
  const ttl = CATEGORY_TTL[cat] ?? 365
  const topicText = sanitizeFmText(topic || title, 120) || '未命名主题'
  const fm = [
    '---',
    '类型: wiki',
    `分类: ${cat}`,
    `主题: ${yamlScalar(topicText)}`,
    '状态: active',
    '重要度: 0.5',
    `创建: ${today}`,
    `更新: ${today}`,
    `最后强化: ${today}`,
    '强化次数: 0',
    `生存天数: ${ttl}`,
    '遗忘阶段: 0',
    '作用域: global',
    '手改: false',
    ...renderFieldBlock('基因', genes),
    ...renderFieldBlock('断言', assertions),
    ...renderFieldBlock('来源', sources),
    '---',
    '',
  ]
  const out = [...fm]
  out.push(`# ${sanitizeFmText(title, 120) || topicText}`, '')
  const sum = sanitizeFmText(summary, 200)
  if (sum) out.push(`> ${sum}`, '')
  const rawLinks = sources.filter((s) => /RAW\/conversations\/\d{4}-\d{2}-\d{2}/.test(String(s)))
  if (rawLinks.length) {
    const links = rawLinks.map((s) => {
      const m = /RAW\/conversations\/(\d{4}-\d{2}-\d{2})/.exec(String(s))
      return `![[RAW/conversations/${m[1]}]]`
    })
    out.push(`**Raw 来源**：${[...new Set(links)].join('、')}`, '')
  }
  const bodyText = String(body ?? '').trim()
  if (bodyText) out.push(bodyText, '')
  return out.join('\n')
}

/** 收集 [from,to) 内的数组项行（{line, text}，text 为剥引号后的值） */
function collectItemLines(lines, from, to) {
  const items = []
  for (let i = from; i < to; i++) {
    const m = /^\s+-\s+(.*)$/.exec(lines[i])
    if (m) items.push({ line: lines[i], text: stripQuotes(m[1].trim()) })
  }
  return items
}

/**
 * 在 frontmatter 行数组中**替换/插入**一个字段块，只动该字段的行。
 *
 * 数组字段：与旧值**逐字相同**的前缀项**复用原行**（不重新编码引号/空格），
 * 只有新增/改写的项才按规范渲染 ⇒ 既保证 YAML 合法，又绝不因重编码而漂移既有数据。
 *
 * @returns {{lines:string[], changed:boolean}}
 */
function replaceField(lines, key, value) {
  const re = new RegExp(`^\\s*${escapeRe(key)}\\s*:`)
  const idx = lines.findIndex((l) => re.test(l))
  if (idx < 0) {
    const block = renderFieldBlock(key, value)
    lines.push(...block)
    return { lines, changed: true }
  }
  // 该字段块的范围：键行 + 紧随的 `- ` 项行（块内空行/`# 注释` 只有后面还有 `- ` 时才算）
  // W4：数组块内注释不按块截断——否则注释后的 `- ` 项会孤儿化（写回时留在块外、读不回）。
  const comments = []
  let end = idx + 1
  while (end < lines.length) {
    const line = lines[end]
    if (/^\s+-\s+/.test(line)) { end++; continue }
    if (/^\s*#/.test(line)) {
      let j = end + 1
      while (j < lines.length && (!lines[j].trim() || /^\s*#/.test(lines[j]))) j++
      if (j < lines.length && /^\s+-\s+/.test(lines[j])) { comments.push(line); end++; continue }
      break
    }
    if (!line.trim()) {
      let j = end + 1
      while (j < lines.length && (!lines[j].trim() || /^\s*#/.test(lines[j]))) {
        if (/^\s*#/.test(lines[j])) comments.push(lines[j])
        j++
      }
      if (j < lines.length && /^\s+-\s+/.test(lines[j])) { end = j; continue }
    }
    break
  }
  let block
  if (Array.isArray(value) && value.length) {
    const oldItems = collectItemLines(lines, idx + 1, end)
    block = [`${key}:`]
    value.forEach((v, i) => {
      const text = sanitizeFmText(v, MAX_STORED_ASSERTION_CHARS)
      const old = oldItems[i]
      // 未改动的既有项逐字保留原行（引号/写法不重编码，防数据漂移）
      if (old && old.text === text) block.push(old.line)
      else block.push(renderItem(key, text))
    })
  } else {
    block = renderFieldBlock(key, value)
  }
  // 块内注释原样保留，放在数组项之后（仍在本字段块内 ⇒ 不再孤儿化用户备注）
  block.push(...comments)
  const next = [...lines.slice(0, idx), ...block, ...lines.slice(end)]
  const changed = next.length !== lines.length || next.some((l, i) => l !== lines[i])
  return { lines: next, changed }
}

/**
 * 编辑已有页：只改 wiki 拥有的字段（主题/更新/断言/基因/来源），其余字节原样。
 *
 * - 已有 frontmatter：逐字段外科手术；`重要度/强化次数/状态/遗忘阶段/最后强化/生存天数`
 *   即使传进来也被**硬挡**（LINT_OWNED_FIELDS 守卫）。
 * - 无 frontmatter（存量页）：按元数据规范**补一套** frontmatter 放在正文前（一次性可追溯），
 *   正文逐字保留。
 *
 * @param {string} text - 整份页面文本
 * @param {object} u
 * @param {string} u.category - 分类（无 fm 时补默认用）
 * @param {string} u.today - `YYYY-MM-DD`
 * @param {string} [u.topic]
 * @param {string[]} [u.assertions]
 * @param {string[]} [u.genes]
 * @param {string[]} [u.sources]
 * @returns {{text:string, changed:boolean, addedFrontmatter:boolean, rejected?:string}}
 *   `rejected` 有值 ⇒ 该页 frontmatter 结构异常（重复的 wiki 键），**未改写**、由管线记 failed。
 */
export function applyPageUpdates(text, { category, today, topic, assertions, genes, sources } = {}) {
  const raw = String(text ?? '')
  const m = raw.match(FM_RE)
  // W4：重复的 wiki 键拒绝写入（改写只动第一块、读侧取最后一块 ⇒ 新断言会"隐身"）
  if (m) {
    const dup = findDuplicateOwnedKey(raw)
    if (dup) {
      return {
        text: raw, changed: false, addedFrontmatter: false,
        rejected: `frontmatter 重复键「${dup}」（改写只动第一块、读侧取最后一块，会静默丢断言；拒收待人工收敛）`,
      }
    }
  }
  const updates = {}
  if (topic !== undefined) updates['主题'] = topic
  if (assertions !== undefined) updates['断言'] = assertions
  if (genes !== undefined) updates['基因'] = genes
  if (sources !== undefined) updates['来源'] = sources
  // 硬挡 lint 字段（调用方误传也不写）
  for (const k of LINT_OWNED_FIELDS) delete updates[k]
  updates['更新'] = today

  if (!m) {
    // 存量页无 frontmatter ⇒ 补一套（正文原样保留在围栏之后）
    const cat = VAULT_DIRS.includes(category) ? category : '02-USER'
    const ttl = CATEGORY_TTL[cat] ?? 365
    const fm = [
      '---',
      '类型: wiki',
      `分类: ${cat}`,
      ...renderFieldBlock('主题', topic || ''),
      '状态: active',
      '重要度: 0.5',
      `创建: ${today}`,
      `更新: ${today}`,
      `最后强化: ${today}`,
      '强化次数: 0',
      `生存天数: ${ttl}`,
      '遗忘阶段: 0',
      '作用域: global',
      '手改: false',
      ...renderFieldBlock('基因', genes ?? []),
      ...renderFieldBlock('断言', assertions ?? []),
      ...renderFieldBlock('来源', sources ?? []),
      '---',
      '',
    ]
    const body = raw.startsWith('\n') ? raw.slice(1) : raw
    return { text: `${fm.join('\n')}${body}`, changed: true, addedFrontmatter: true }
  }

  const [whole, open, fmText, close] = m
  const eol = open.includes('\r\n') ? '\r\n' : '\n'
  let lines = fmText.split(/\r?\n/)
  let changed = false
  for (const key of ['主题', '更新', '断言', '基因', '来源']) {
    if (!(key in updates)) continue
    const r = replaceField(lines, key, updates[key])
    lines = r.lines
    if (r.changed) changed = true
  }
  if (!changed) return { text: raw, changed: false, addedFrontmatter: false }
  return { text: `${open}${lines.join(eol)}${close}${raw.slice(whole.length)}`, changed: true, addedFrontmatter: false }
}

/**
 * 注释容忍的数组字段读取（W4）：`断言:` 块里的 `# 注释` 行**不截断块**，其后的 `- ` 项
 * 照常收集（lint 的 parseFields 遇到注释会提前结束块 ⇒ 后面项被孤儿化、读不回）。
 * 只给 wiki 自有的 断言/基因/来源 补读，lint 字段口径不变。
 *
 * @param {string} fmText - frontmatter 内部文本（不含 --- 围栏）
 * @param {string} key
 * @returns {string[]|undefined} 字段不存在 ⇒ undefined
 */
function readArrayFieldCommentTolerant(fmText, key) {
  const lines = String(fmText ?? '').split(/\r?\n/)
  const re = new RegExp(`^\\s*${escapeRe(key)}\\s*:\\s*(.*)$`)
  let idx = -1
  let inline = ''
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i])
    if (m) { idx = i; inline = m[1].trim(); break }
  }
  if (idx < 0) return undefined
  if (inline === '[]') return []
  if (inline.startsWith('[') && inline.endsWith(']')) {
    const inner = inline.slice(1, -1).trim()
    return inner ? inner.split(',').map((s) => stripQuotes(s.trim())).filter(Boolean) : []
  }
  if (inline) return [stripQuotes(inline)]
  const items = []
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i]
    const item = /^\s+-\s+(.*)$/.exec(line)
    if (item) { items.push(stripQuotes(item[1].trim())); continue }
    if (/^\s*#/.test(line)) continue          // 块内注释：跳过但继续收后续项（不截断）
    if (!line.trim()) continue                // 块内空行
    if (/^\S/.test(line)) break               // 顶格 ⇒ 下一个 key，块结束
    break                                      // 其它缩进行 ⇒ 不再属于本数组块
  }
  return items
}

/**
 * 便捷：解析整份页面为 {hasFm, parsed, meta}。
 * @param {string} text
 * @param {string} [category] - 目录分类（回退用）
 */
export function parseWikiPage(text, category = '') {
  const parsed = parseFrontmatter(String(text ?? ''))
  if (parsed.hasFm) {
    // 只对 wiki 自有的数组字段做注释容忍补读（其余字段保持 lint 解析口径）
    const fields = { ...parsed.fields }
    for (const key of ['断言', '基因', '来源']) {
      const value = readArrayFieldCommentTolerant(parsed.fm, key)
      if (value === undefined) continue
      fields[key] = { ...(fields[key] ?? {}), value }
    }
    parsed.fields = fields
  }
  const meta = parsed.hasFm ? readWikiMeta(parsed.fields, category) : null
  return { hasFm: parsed.hasFm, parsed, meta, body: parsed.body }
}
