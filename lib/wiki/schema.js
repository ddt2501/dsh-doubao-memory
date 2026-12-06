/**
 * wiki · 裸 LLM 结构化判断的 prompt + schema 校验（C2 wiki 宿主内管线，2026-11-29）。
 *
 * ## 判断归 LLM，落盘归代码（设计 §2/§3）
 *   wiki 里**真正需要语义判断**的只有三件事：事实→人格材料抽象、冲突三分类、Gene 提取。
 *   它们交给**裸 ctx.llm**（无 agent 回合、不弹 session），LLM **不碰文件系统**，只输出
 *   受 schema 约束的 JSON；代码校验后**确定性落盘**（pipeline.js）。
 *
 *   LLM 输出形状（2026-11-29 定稿）：
 *   ```
 *   {"actions":[{op,path,title,frontmatter,body,conflictClass,gene,sourceRefs,
 *                targetAssertion?}]}
 *   ```
 *
 * ## 防编造铁律（复用 memory/extract 与 lint/schema 的同款思路）
 *   - `path` 必须在五分类白名单内（01…05），且分类与路径前缀一致；不得含 `..`/分隔符/链接符；
 *   - `append/rewrite` 的目标页必须**逐字**来自代码给出的现有页集合；
 *   - `rewrite` 的 `targetAssertion` 必须**逐字**等于目标页现有断言之一（否则拒收）；
 *   - `sourceRefs` 必填：memory#id 必须在本次候选里、RAW 日期必须在近 7 天窗口内；
 *     代码把出处**规范化**成 `memory#<id> · <source_ref>` / `[[RAW/conversations/<date>]]`；
 *   - `conflictClass` 只能是 ADD/MERGE/UPDATE/SKIP，且与 `op` 一致；
 *   - 断言/标题/正文有长度上限；单页断言 ≤ 8 条；每周新建页 ≤ 5（超限拒收）。
 *   - 容忍 ```json 围栏与前后 prose（取第一个 `{` 到最后一个 `}`），坏 JSON 拒收不抛。
 *
 * ## degraded 限流（F3 规则，代码强制）
 *   `solidified:false` 的记忆只能进 `02-USER` / `04-INSIGHTS`。只要 action 引用了
 *   degraded 记忆 id 而路径在 01/03/05 ⇒ 整条拒收（不靠 prompt「请注意」）。
 *
 * ## 分层
 *   纯函数、无 IO。只 import 本域 frontmatter 的 sanitize/常量。测试直接喂字符串 + opts。
 */

import { VAULT_DIRS, CATEGORY_LABELS, sanitizeFmText, MAX_STORED_ASSERTION_CHARS } from './frontmatter.js'

/** 冲突三分类（语义判断的合法 class；SKIP 表示不值得写） */
export const CONFLICT_CLASSES = new Set(['ADD', 'MERGE', 'UPDATE', 'SKIP'])

/** LLM 允许的 op（create/append/rewrite/skip） */
export const ACTIONS_OPS = new Set(['create', 'append', 'rewrite', 'skip'])

/** 每周新建 Wiki 页上限（RUNTIME/prompts/wiki.md 关键约束 4） */
export const MAX_NEW_ENTRIES_PER_WEEK = 5
/** 单页断言上限（docs/WikiMeta-Schema.md §1.3） */
export const MAX_ASSERTIONS_PER_PAGE = 8
/** 单页 30KB 上限（Obsidian 卡顿阈值） */
export const MAX_PAGE_BYTES = 30 * 1024
/** 一次 LLM 输出最多接受多少 action（控写入面） */
export const MAX_ACTIONS = 20
/** 单条断言最长字符 */
export const MAX_ASSERTION_CHARS = 200
/** 新建页正文最长字符 */
export const MAX_BODY_CHARS = 4000
/** degraded 候选允许进入的分类 */
export const DEGRADED_CATEGORIES = new Set(['02-USER', '04-INSIGHTS'])

const CATEGORY_BY_PREFIX = new Map(VAULT_DIRS.map((c) => [c.split('-')[0], c]))
const NAME_FORBIDDEN = /[\\/:*?"<>|#[\]^]/

/**
 * 把字符串编码成 JSON 字符串字面量**内部**的转义文本（不含外层双引号）。
 *
 * prompt 里的 ```json 输出示例会被模型照抄；若把称呼直接拼进 `"…"` 里，名字含
 * `"` / `\` / 控制字符时示例就不是合法 JSON（模型照抄 ⇒ parse 失败 ⇒ 该周 wiki 落空）。
 * `JSON.stringify` 负责 `"` `\` 换行/制表/控制字符与孤立代理项的转义；默认名渲染不变。
 * 只有进 JSON 示例的插值需要它；prose 里的称呼保持原样（markdown，不转义）。
 */
function jsonStringBody(value) {
  return JSON.stringify(String(value ?? '')).slice(1, -1)
}

/**
 * 归一 + 校验 action 的 `path`（防路径穿越/越界/链接符）。
 *
 * @param {string} raw
 * @returns {{ok:true, key:string, category:string, name:string}|{ok:false, reason:string}}
 */
export function normalizeTargetPath(raw) {
  let t = String(raw ?? '').trim().replace(/\\/g, '/')
  t = t.replace(/^\.\//, '').replace(/\.md$/i, '').trim()
  if (!t) return { ok: false, reason: 'path 为空' }
  if (t.includes('..')) return { ok: false, reason: `path 含 ..（越界）：${t}` }
  const parts = t.split('/')
  if (parts.length !== 2) return { ok: false, reason: `path 必须是「0N-分类/页面名」：${t}` }
  const [prefix, name] = parts
  const m = /^0([1-5])-([A-Z]+)$/.exec(prefix)
  if (!m) return { ok: false, reason: `分类不在白名单（01-IDENTITY…05-PROJECTS）：${prefix}` }
  const category = CATEGORY_BY_PREFIX.get(`0${m[1]}`)
  if (!category || category !== prefix) return { ok: false, reason: `分类名非法：${prefix}` }
  const nm = name.trim()
  if (!nm || nm.length > 80) return { ok: false, reason: `页面名长度非法（1-80）：${nm}` }
  if (nm.startsWith('.')) return { ok: false, reason: `页面名不可以 . 开头：${nm}` }
  if (NAME_FORBIDDEN.test(nm)) return { ok: false, reason: `页面名含非法字符：${nm}` }
  return { ok: true, key: `${category}/${nm}`, category, name: nm }
}

/** 取数组（支持 camelCase / snake_case 两种来源，容错 string 单值） */
function asArray(v) {
  if (v == null) return []
  if (Array.isArray(v)) return v
  if (typeof v === 'string') return v.split(/[；;]/).map((s) => s.trim()).filter(Boolean)
  return [v]
}

/** 断言合法化：去换行/前导 `- `、长度上限；返回去重后的数组 */
function normalizeAssertions(raw) {
  const out = []
  for (const item of asArray(raw)) {
    const s = sanitizeFmText(item, MAX_ASSERTION_CHARS)
    if (!s) continue
    if (!out.includes(s)) out.push(s)
  }
  return out
}

/** Gene 合法化：`#gene:a-b-c`（≥3 段），最多 max 个 */
function normalizeGenes(raw, max = 3) {
  const out = []
  for (const item of asArray(raw)) {
    let t = String(item ?? '').trim()
    if (!t) continue
    if (!t.startsWith('#gene:')) t = `#gene:${t.replace(/^#?gene:?/, '')}`
    const body = t.slice(6)
    if (!/^[^\s#-]+(-[^\s#-]+){2,}$/.test(body)) continue
    if (body.length > 80) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= max) break
  }
  return out
}

/** 出处规范化（memory#id / RAW 日期白名单 + 防编造） */
function normalizeRefs(rawRefs, { memoryById, rawDates }) {
  const refs = []
  const kinds = []
  for (const item of asArray(rawRefs)) {
    const s = String(item ?? '').trim()
    if (!s) continue
    let m = /^memory#(\d+)(?:\b[\s\S]*)?$/.exec(s)
    if (m) {
      const id = m[1]
      const rec = memoryById.get(id)
      if (!rec) return { error: `编造记忆出处 memory#${id}（不在本次候选）` }
      const text = rec.source_ref ? `memory#${id} · ${rec.source_ref}` : `memory#${id}`
      if (!refs.includes(text)) { refs.push(text); kinds.push({ kind: 'memory', id }) }
      continue
    }
    m = /^(?:\[\[)?\s*RAW\/conversations\/(\d{4}-\d{2}-\d{2})\s*(?:\]\])?$/.exec(s)
    if (m) {
      const date = m[1]
      if (!rawDates.has(date)) return { error: `RAW 日期不在本周窗口：${date}` }
      const text = `[[RAW/conversations/${date}]]`
      if (!refs.includes(text)) { refs.push(text); kinds.push({ kind: 'raw', date }) }
      continue
    }
    return { error: `出处格式非法（只认 memory#id / RAW 日期）：${s}` }
  }
  return { refs, kinds }
}

/** 从 LLM 原始输出里抠 JSON（容忍围栏/前后 prose）；失败返回 null */
function extractJson(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  let body = raw
  const fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)```/i)
  if (fence) body = fence[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try { return JSON.parse(body.slice(start, end + 1)) } catch { return null }
}

/** op 缺省时由 conflictClass 推断 */
function inferOp(cc) {
  if (cc === 'ADD') return 'create'
  if (cc === 'MERGE') return 'append'
  if (cc === 'UPDATE') return 'rewrite'
  if (cc === 'SKIP') return 'skip'
  return ''
}

/** op ↔ conflictClass 一致性（语义单一，不接受含糊组合） */
function opClassConsistent(op, cc) {
  if (op === 'create') return cc === 'ADD'
  if (op === 'append') return cc === 'ADD' || cc === 'MERGE'
  if (op === 'rewrite') return cc === 'UPDATE'
  if (op === 'skip') return cc === 'SKIP'
  return false
}

/**
 * 冲突重写替换串（保留历史）：`原断言；新结论（日期 修正）`。
 * schema 校验与 pipeline 落盘用**同一个函数**拼串，保证长度校验口径一致（W3）。
 */
export function buildRewriteReplacement(targetAssertion, assertions, today = '') {
  return `${targetAssertion}；${(assertions ?? []).join('；')}（${today} 修正）`
}

/**
 * 解析 + schema 校验 LLM 输出。
 *
 * @param {string} text - LLM 原始输出
 * @param {object} opts
 * @param {Map<string, {assertions:string[], genes:string[], status:string}>} opts.existing
 *   现有页（key → 元信息），append/rewrite 目标必须在此（防编造）
 * @param {Map<string, {source_ref?:string}>} opts.memoryById - 本次候选记忆 id → 行
 * @param {Set<string>} opts.rawDates - 本次传入的近 7 天 RAW 日期集合
 * @param {Set<string>} [opts.degradedIds] - 未固化（degraded）记忆 id 集合
 * @param {string} opts.today - `YYYY-MM-DD`（冲突重写标记用）
 * @param {number} [opts.maxNewEntries=5]
 * @param {number} [opts.maxAssertionsPerPage=8]
 * @param {number} [opts.maxActions=20]
 * @returns {{actions:Array<object>, rejected:Array<{index:number,reason:string}>,
 *            ignoredFrontmatterKeys:number}}
 */
export function parseWikiJson(text, opts = {}) {
  const {
    existing = new Map(),
    memoryById = new Map(),
    rawDates = new Set(),
    degradedIds = new Set(),
    today = '',
    maxNewEntries = MAX_NEW_ENTRIES_PER_WEEK,
    maxAssertionsPerPage = MAX_ASSERTIONS_PER_PAGE,
    maxActions = MAX_ACTIONS,
  } = opts
  const out = { actions: [], rejected: [], ignoredFrontmatterKeys: 0 }
  const obj = extractJson(text)
  if (!obj) {
    out.rejected.push({ index: -1, reason: 'no-json' })
    return out
  }
  // W1：合法 JSON 但**形状不对**（{} / {"result":"ok"} / {"actions":{}} / {"pages":"x"} …）
  // 既不是 actions 数组也不是 pages 数组 ⇒ 不能当 items=[] 静默成功（否则该周材料被标
  // 已处理、永久丢失）。与 no-json 同口径记 index:-1，由 pipeline 抛出交给服务层退避。
  // 只有**空数组**才是合法的「无可提炼」。
  if (!Array.isArray(obj?.actions) && !Array.isArray(obj?.pages)) {
    out.rejected.push({ index: -1, reason: 'no-shape' })
    return out
  }
  // 兼容设计文档 §3 的 pages 形状与定稿 actions 形状
  let items = Array.isArray(obj?.actions) ? obj.actions
    : (Array.isArray(obj?.pages) ? obj.pages : [])
  if (items.length > maxActions) {
    out.rejected.push({ index: -1, reason: `actions 超上限（>${maxActions}）` })
    items = items.slice(0, maxActions)
  }
  let newEntries = 0
  const seenCreate = new Set()

  items.forEach((a, index) => {
    const reject = (reason) => out.rejected.push({ index, reason })
    if (!a || typeof a !== 'object') return reject('not-object')

    const cc = String(a.conflictClass ?? a.conflict_class ?? '').trim().toUpperCase()
    const opRaw = String(a.op ?? '').trim().toLowerCase()
    const op = opRaw || inferOp(cc)
    if (!ACTIONS_OPS.has(op)) return reject(`op 非法：${opRaw || '(空)'}`)
    if (!CONFLICT_CLASSES.has(cc)) return reject(`conflictClass 非法：${cc || '(空)'}`)

    // ── skip：不落盘，只记原因 ────────────────────────────────────
    if (op === 'skip') {
      const p = a.path ?? a.page ?? ''
      const norm = p ? normalizeTargetPath(p) : { ok: false }
      out.actions.push({
        index, op, conflictClass: 'SKIP',
        path: norm.ok ? norm.key : '',
        reason: sanitizeFmText(a.reason ?? a.note ?? '不值得写', 120),
      })
      return
    }

    // ── path（白名单 + 前缀分类一致）─────────────────────────────
    const norm = normalizeTargetPath(a.path ?? a.page ?? '')
    if (!norm.ok) return reject(norm.reason)
    const { key, category, name } = norm
    let effectiveOp = op
    let downgraded = false
    const existed = existing.get(key)

    // create 撞已有页 ⇒ 确定性降级为 append（不覆盖既有内容）
    if (effectiveOp === 'create' && existed) {
      effectiveOp = 'append'
      downgraded = true
    }
    if (effectiveOp === 'create') {
      if (seenCreate.has(key)) return reject(`同一响应重复 create：${key}`)
      if (newEntries >= maxNewEntries) return reject(`超每周新建页上限（${maxNewEntries}）`)
    }
    if (effectiveOp === 'append' && !existed) return reject(`append 目标页不存在：${key}`)
    if (effectiveOp === 'rewrite' && !existed) return reject(`rewrite 目标页不存在：${key}`)
    if (existed && ['archived', 'forgotten'].includes(String(existed.status))) {
      return reject(`目标页状态=${existed.status}，wiki 不误改归档页：${key}`)
    }
    if (!opClassConsistent(effectiveOp, cc)) {
      return reject(`op/conflictClass 不一致：${effectiveOp}/${cc}`)
    }

    // ── 出处链（必填 + 防编造）───────────────────────────────────
    const refResult = normalizeRefs(a.sourceRefs ?? a.source_refs, { memoryById, rawDates })
    if (refResult.error) return reject(refResult.error)
    if (!refResult.refs.length) return reject('sourceRefs 必填（出处链）')
    // degraded 限流：引用未固化记忆 ⇒ 只准 02-USER / 04-INSIGHTS
    const usesDegraded = refResult.kinds.some((k) => k.kind === 'memory' && degradedIds.has(k.id))
    if (usesDegraded && !DEGRADED_CATEGORIES.has(category)) {
      return reject(`degraded 记忆只能进 02-USER/04-INSIGHTS：${key}`)
    }

    // ── frontmatter（只认 主题/摘要/断言；其余键忽略，lint 字段永不接纳）──
    const fm = (a.frontmatter && typeof a.frontmatter === 'object') ? a.frontmatter : {}
    const allowedFmKeys = new Set(['主题', '摘要', '断言'])
    for (const k of Object.keys(fm)) if (!allowedFmKeys.has(k)) out.ignoredFrontmatterKeys++
    const topic = sanitizeFmText(fm.主题 ?? a.topic ?? '', 120)
    const summary = sanitizeFmText(fm.摘要 ?? a.summary ?? '', 200)
    const assertions = normalizeAssertions(fm.断言 ?? a.assertions ?? a.claims)
    const genes = normalizeGenes(a.gene ?? a.genes)
    const title = sanitizeFmText(a.title ?? '', 120)
    const body = String(a.body ?? '').trim()

    if (!assertions.length) return reject('缺少断言（frontmatter.断言 必填）')

    // ── rewrite：目标断言必须逐字存在（防编造）────────────────────
    let targetAssertion = ''
    if (effectiveOp === 'rewrite') {
      targetAssertion = String(a.targetAssertion ?? a.target_assertion ?? '').trim()
      if (!targetAssertion) return reject('rewrite 缺 targetAssertion')
      const pool = (existed.assertions ?? []).map((s) => String(s).trim())
      if (!pool.includes(targetAssertion)) {
        return reject(`targetAssertion 不在目标页现有断言里（防编造）：${targetAssertion.slice(0, 40)}`)
      }
      // W3：替换串 `原断言；新结论（日期 修正）` 必须先验长度——旧实现落盘时被 300 字
      // 上限静默截断，尾部新结论丢失。超限明确拒收（记报告），绝不静默砍历史。
      const replacement = buildRewriteReplacement(targetAssertion, assertions, today)
      if (replacement.length > MAX_STORED_ASSERTION_CHARS) {
        return reject(`rewrite 替换串超长（${replacement.length}>${MAX_STORED_ASSERTION_CHARS} 字，保留历史会超单条上限）`)
      }
    }

    // ── 断言上限（合并后 ≤ 8 条；超了该拆页）─────────────────────
    if (effectiveOp === 'create' && assertions.length > maxAssertionsPerPage) {
      return reject(`新建页断言超 ${maxAssertionsPerPage} 条上限（应拆页）`)
    }
    if (effectiveOp === 'append') {
      const merged = new Set((existed.assertions ?? []).map((s) => String(s).trim()))
      for (const s of assertions) merged.add(s)
      if (merged.size > maxAssertionsPerPage) {
        return reject(`合并后断言超 ${maxAssertionsPerPage} 条上限（应拆页）`)
      }
    }

    // ── create 额外要求：标题/正文 ───────────────────────────────
    if (effectiveOp === 'create') {
      if (!title) return reject('create 缺 title')
      if (!body) return reject('create 缺 body')
      if (body.length > MAX_BODY_CHARS) return reject(`body 超长（>${MAX_BODY_CHARS} 字）`)
      newEntries += 1
      seenCreate.add(key)
    }

    out.actions.push({
      index, op: effectiveOp, conflictClass: cc, path: key, category, name,
      title, topic, summary, assertions, body,
      targetAssertion, genes,
      sources: refResult.refs,
      sourceKinds: refResult.kinds,
      downgraded,
    })
  })
  return out
}

/**
 * 构造 wiki 结构化判断 prompt（控 token：材料由 pipeline 预裁剪后塞进来）。
 *
 * @param {object} p
 * @param {string} [p.assistantName]
 * @param {string} [p.userName]
 * @param {string} p.today
 * @param {Array<{date:string, content:string, truncated?:boolean}>} p.rawFiles
 * @param {Array<object>} p.memories - exportRow 行 + solidified
 * @param {boolean} [p.degraded] - 本次记忆候选是否走降级出口
 * @param {Array<{key:string,status:string,topic:string,assertions:string[],genes:string[]}>} p.existingPages
 * @param {number} [p.maxNewEntries]
 * @param {number} [p.maxAssertionsPerPage]
 * @returns {string}
 */
export function buildWikiPrompt({
  assistantName = '助手',
  userName = '用户',
  today,
  rawFiles = [],
  memories = [],
  degraded = false,
  existingPages = [],
  maxNewEntries = MAX_NEW_ENTRIES_PER_WEEK,
  maxAssertionsPerPage = MAX_ASSERTIONS_PER_PAGE,
}) {
  const cats = VAULT_DIRS.map((c) => `  - ${c}（${CATEGORY_LABELS[c]}）`).join('\n')
  // 只有进 ```json 示例的称呼需要转义（上面正文/prose 里的称呼是 markdown，保持原样）
  const userJson = jsonStringBody(userName)
  const rawBlocks = rawFiles.length
    ? rawFiles.map((r) => `### [[RAW/conversations/${r.date}]]${r.truncated ? '（已截断）' : ''}\n${r.content || '(空)'}`)
    : ['（本周没有 RAW 日报）']
  const memLines = memories.length
    ? memories.map((m) => {
      const tag = m.solidified === false ? '[DEGRADED·只准 02-USER/04-INSIGHTS]' : '[固化]'
      const quote = m.quote ? ` ｜quote：${sanitizeFmText(m.quote, 120)}` : ''
      return `- memory#${m.id} ${tag} ${m.subject ?? ''}｜${m.predicate ?? ''}｜${m.object ?? ''} ｜出处：${m.source_ref ?? '(无)'}${quote}`
    })
    : ['（事实记忆闸门未开 / 无候选）']
  const pageLines = existingPages.length
    ? existingPages.flatMap((p) => {
      const as = (p.assertions ?? [])
      const assertions = as.length
        ? as.map((a, i) => `  ${i + 1}. ${a}`)   // W6：完整逐字，不截断（targetAssertion 要能整条复制）
        : ['  （无断言）']
      const gs = (p.genes ?? []).join('、') || '(无)'
      const legacyTag = p.legacy ? '（存量页·无 frontmatter，append 时由代码补规范 frontmatter）' : ''
      return [
        `- ${p.key}${legacyTag} ｜ 状态:${p.status || 'active'} ｜ 主题:${p.topic || '(无)'} ｜ 基因：${gs}`,
        '  断言（rewrite 的 targetAssertion 必须**复制整条原文**，不含序号/列表符号）：',
        ...assertions,
      ]
    })
    : ['（VAULT 暂无带 frontmatter 的知识页）']

  return [
    `你是「${assistantName}」的 Wiki 周提炼器（phase=wiki，对象「${userName}」）。只输出 JSON，不要解释、不要前缀。`,
    '',
    '## 任务',
    '把本周 RAW 与事实记忆候选抽象成人格材料，归并进 VAULT 知识页。**只提炼洞察，不抄原话**；',
    '不写流水账、不写每日问候、不写一次性技术状态。没有值得写的就输出 {"actions":[]}。',
    '',
    '## 输出 JSON',
    '{"actions":[{"op","conflictClass","path","title","frontmatter","body","targetAssertion","gene","sourceRefs"}]}',
    '',
    '## action 字段',
    '- op: create（新建页）| append（向已有页追加断言）| rewrite（冲突重写已有页的一条断言）| skip（不值得写）',
    '- conflictClass: ADD（无关：新事实）| MERGE（重复：同一件事换措辞）| UPDATE（冲突：同一件事结论相反）| SKIP',
    '  ⚠️ op 与 conflictClass 必须一致：create⇒ADD；append⇒ADD/MERGE；rewrite⇒UPDATE；skip⇒SKIP',
    `- path: 「0N-分类/页面名」（不带 .md）。分类只能是：\n${cats}`,
    '  create 用新路径；append/rewrite 必须逐字使用下面列出的现有页 path。',
    '- title: 页面标题（create 必填）',
    '- frontmatter: {"主题":"…","摘要":"一句话核心观点（可选）","断言":["可验证的事实", …]}',
    '  create 必须 ≥1 条断言；append/rewrite 给**新增**断言（rewrite 给重写后的新结论）',
    '- body: 2-3 句精炼洞察（create 必填；append/rewrite 忽略）',
    '- targetAssertion: rewrite 必填，必须**逐字**等于目标页现有断言之一——从下面「现有 VAULT 页」'
      + '的断言列表里**复制整条原文**（不含序号/列表符号，一个字都不许改；超长断言也整条复制）',
    '- gene: ["#gene:关系维度-核心需求-边界感"]（可选；同一模式 ≥3 处出现才抽，最多 3 个）',
    '- sourceRefs: 必填 ≥1 条。记忆写 "memory#<id>"；RAW 写 "[[RAW/conversations/YYYY-MM-DD]]"',
    '  **只许引用下面给出的 memory id 与 RAW 日期**，编造会被代码拒收。',
    '',
    '## 冲突三分类（落笔前必做）',
    '| 判定 | 条件 | 动作 |',
    '|---|---|---|',
    '| 无关 | 跟已有断言不是一回事 | 新建页(create/ADD) 或追加断言(append/ADD) |',
    '| 重复 | 跟已有断言同一件事、只是措辞不同 | 合并进已有页断言(append/MERGE)，不新建页 |',
    '| 冲突 | 跟已有断言同一件事但结论相反 | 重写该条断言(rewrite/UPDATE)，不新建页 |',
    '',
    `冲突重写做法：把原断言改写成「原断言；新结论（${today} 修正）」——保留历史信息，不直接覆盖。`,
    '',
    '## 硬规则（代码会校验，违反即拒收）',
    `1. 单页断言 ≤ ${maxAssertionsPerPage} 条；超了应拆页。`,
    `2. 每周最多新建 ${maxNewEntries} 个页面；超出的 create 会被拒收。`,
    '3. degraded 记忆（标了 DEGRADED）只准进 02-USER / 04-INSIGHTS，不许进 01-IDENTITY。',
    '4. append/rewrite 的目标页、targetAssertion、sourceRefs 必须逐字来自下面的列表，不得编造；'
      + 'targetAssertion 从断言列表**复制整条原文**（不含序号），不得改写/截断。',
    '5. 正文/断言不写对话原话堆砌；断言一条一个可验证事实、主谓完整。',
    '',
    '输出示例：',
    '```json',
    `{"actions":[{"op":"create","path":"02-USER/用户画像","title":"用户画像","frontmatter":{"主题":"沟通偏好","摘要":"偏好直接、轻快的表达","断言":["${userJson}偏好轻快直接的表达"]},"body":"多次场合都指向同一倾向……","conflictClass":"ADD","sourceRefs":["memory#12","[[RAW/conversations/${today}]]"]}]}`,
    '```',
    '',
    '## 本周 RAW（近 7 天）',
    ...rawBlocks,
    '',
    `## 事实记忆候选（SQLite${degraded ? '；本次为 degraded 降级出口' : ''}）`,
    ...memLines,
    '',
    '## 现有 VAULT 页（冲突检测基准；append/rewrite 只能选这里的 path）',
    ...pageLines,
  ].join('\n')
}
