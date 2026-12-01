/**
 * wiki · 宿主内管线编排（C2 第二步，2026-11-29）—— **代码确定性执行 + 裸 LLM 语义判断**。
 *
 * 设计：docs/DESIGN-C2-inhost-pipeline.md §2/§3/§6/§7。范式对照 lib/lint/*（C2 试点）。
 *
 * ## 哪些归代码、哪些归 LLM（§3）
 *   | 步 | 归属 |
 *   |---|---|
 *   | 读 SQLite 固化候选（fact-memory.enabled 闸门 + settle/degraded，复用 memory/export） | 代码 |
 *   | 读近 7 天 RAW + 现有 VAULT 页 | 代码 |
 *   | 事实→人格材料抽象、冲突三分类（ADD/MERGE/UPDATE/SKIP）、Gene 提取 | **LLM**（裸 ctx.llm，schema 约束） |
 *   | schema 校验 + 出处链核验 + 5 条/周上限 + path 白名单 + 防编造 | 代码（lib/wiki/schema.js） |
 *   | 写 VAULT 页（create/append/rewrite 按 conflictClass **确定性**应用） | 代码 |
 *   | frontmatter 规范（新建写全、编辑只改 wiki 字段） | 代码（lib/wiki/frontmatter.js） |
 *   | 07-INDEX（真实布局，add-only）+ 08-LOGS + last-wiki.json + 幂等 state | 代码 |
 *   | degraded 限流（只进 02-USER/04-INSIGHTS） | 代码 |
 *
 * ## 不弹 session、宿主内写不受沙箱 grant 限制
 *   本管线跑在**宿主进程**里，用 node:fs 直接写 paths.vault —— 不经 DSH 的 grantWrite
 *   传播（0.2.2-rc.1 缺陷只影响 headless **子进程**的 workspace-write 边界）。
 *   不弹 session（裸 ctx.llm，无 agent 回合、无工具循环）。
 *
 * ## 编排范式（照 memory/safety-net.js 与 lint/pipeline.js）
 *   - 幂等：模块级 inFlight + 日期级 state（wiki-inhost.json lastProcessedDate）⇒ 同日重跑跳过；
 *     冲突重写按 conflictClass 应用；同内容（断言/出处/基因都已存在）⇒ no-op 不写（不刷更新日期）；
 *   - best-effort：单页/单 action 失败不中断整次运行，记日志、留待下次；LLM 整体失败**抛出**
 *     让 phase 服务记失败 + 退避（避免模型故障时每分钟重试烧 token）；
 *   - 自开自关连接：SQLite readonly 自开自关，不依赖宿主句柄。
 *
 * ## 触发（见 lib/phases/service.js）
 *   phase 服务在 wiki 到期（cron 周日 22:00）且 wiki 宿主内开关开时调 `mountWikiInHost().run`，
 *   **不 spawn 子进程**；开关 = `phases.wikiInHost`（缺省跟随 `phases.inHost`，W11）。
 *   开关关/无 runner ⇒ headless 回退（行为零变化）。
 *   跳过的 reason（vault-missing/no-llm/no-candidates/missing-paths）由服务层记 `skipped:true`
 *   且**不刷 lastRunAt**（照 lint M4 口径，条件恢复后下一拍补跑）。
 *
 * ## 分层
 *   归 components（lib/wiki）。跨域只经 lint facade（frontmatter 解析）与 memory facade
 *   （openMemoryStore / makeFactLlmCall / export 纯函数）；core/time；根共享 log/statefile。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from '../statefile.js'
import { localDate, localStamp, hostOffset } from '../core/time.js'
import {
  openMemoryStore, makeFactLlmCall,
  resolveSolidify, selectSolidified, selectDegraded, exportRow, DEGRADED_LIMIT,
  DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT,
} from '../memory/index.js'
import { VAULT_DIRS, parseWikiPage, renderPage, applyPageUpdates, MAX_STORED_ASSERTION_CHARS } from './frontmatter.js'
import {
  buildWikiPrompt, parseWikiJson, buildRewriteReplacement,
  MAX_NEW_ENTRIES_PER_WEEK, MAX_ASSERTIONS_PER_PAGE, MAX_PAGE_BYTES,
} from './schema.js'

/** 日期级幂等状态文件 */
const STATE_FILE = 'wiki-inhost.json'
/** 读近几天 RAW（周提炼 = 7 天） */
const RAW_WINDOW_DAYS = 7
/** 单份 RAW 进 prompt 的字符上限（控 token；其余靠记忆候选/现有页摘要） */
const DEFAULT_RAW_CHARS_PER_FILE = 2500
/** 记忆候选上限 */
const DEFAULT_MAX_MEMORIES = 20
/** 现有页摘要进 prompt 上限 */
const DEFAULT_MAX_EXISTING_PAGES = 40

/** 当前是否有一次运行在途（防挂载/调度重复触发撞车） */
let inFlight = false
/** 测试/诊断用 */
export function isWikiInHostRunning() { return inFlight }

const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** 人类日历 ISO 8601 带宿主偏移（last-wiki.json lastRun 用，item7：不写裸 Z/无偏移） */
function isoLocal(now) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T`
    + `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}${hostOffset(now)}`
}

/** 日期平移（YYYY-MM-DD ± 天，纯日历） */
function shiftDate(dateStr, deltaDays) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

/** 列目录下所有 .md（扁平，不递归） */
function listMd(dir) {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => join(dir, f))
  } catch { return [] }
}

/** 读日期级幂等状态（缺失/损坏当空） */
function readState(stateFile) {
  try {
    if (!existsSync(stateFile)) return { lastProcessedDate: null }
    const obj = JSON.parse(stripBom(readFileSync(stateFile, 'utf8')))
    return { lastProcessedDate: typeof obj?.lastProcessedDate === 'string' ? obj.lastProcessedDate : null }
  } catch { return { lastProcessedDate: null } }
}

function writeState(stateFile, state, now, logFn) {
  try {
    mkdirSync(join(stateFile, '..'), { recursive: true })
    writeFileAtomicSync(stateFile, JSON.stringify({
      lastProcessedDate: state.lastProcessedDate,
      updatedAt: now.toISOString(),
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'wiki-inhost-state', message: String(err?.message ?? err) })
  }
}

// ── 材料读取（代码）──────────────────────────────────────────────────

/** 近 7 天 RAW 文件清单（只 readdir，不读内容） */
function listRawDates(rawDir, today) {
  const from = shiftDate(today, -(RAW_WINDOW_DAYS - 1))
  const out = []
  let files = []
  try { files = readdirSync(rawDir) } catch { return out }
  for (const f of files) {
    const m = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
    if (!m) continue
    if (m[1] >= from && m[1] <= today) out.push(m[1])
  }
  return out.sort()
}

/** 读 RAW 内容（逐份截断，控 prompt token） */
function readRawFiles(rawDir, dates, maxChars, logFn) {
  const out = []
  for (const date of dates) {
    const file = join(rawDir, `${date}.md`)
    let text = ''
    try { text = stripBom(readFileSync(file, 'utf8')) } catch (err) {
      logFn('error', { where: 'wiki-inhost-raw', date, message: String(err?.message ?? err) })
      continue
    }
    const truncated = text.length > maxChars
    out.push({ date, content: truncated ? text.slice(0, maxChars) : text, truncated })
  }
  return out
}

/** 读宿主写的固化闸门配置（缺失/坏 JSON ⇒ {}，回落库级默认；绝不抛） */
function readConfigSolidify(stateDir) {
  try {
    const raw = JSON.parse(stripBom(readFileSync(join(stateDir, 'fact-memory.config.json'), 'utf8')))
    return (raw && typeof raw.solidify === 'object' && raw.solidify) || {}
  } catch { return {} }
}

/**
 * 读 SQLite 固化候选（复用 memory/export 纯函数；degraded 出口标记 solidified:false）。
 * best-effort：库打不开 ⇒ gated:false + error，不让整次 wiki 失败。
 */
function loadMemoryCandidates({ paths, stateDir, nowTs, maxMemories, logFn }) {
  const out = { gated: true, reason: '事实记忆未启用', degraded: false, solidify: null, rows: [], ids: new Set() }
  const flag = join(stateDir, 'fact-memory.enabled')
  const dbPath = paths?.memoryDb
  if (!existsSync(flag)) return out
  if (!dbPath || !existsSync(dbPath)) { out.reason = '记忆库不存在'; return out }

  let store = null
  try {
    store = openMemoryStore(dbPath, { readonly: true })
    const active = store.list({ status: 'active' })
    const gate = resolveSolidify(readConfigSolidify(stateDir))
    out.solidify = gate
    let picked = selectSolidified(active, gate, nowTs)
    if (picked.length) {
      out.degraded = false
    } else {
      // 降级出口（P2-F3）：严格闸门 0 候选 ⇒ 按重要度 top-N，标 solidified:false。
      // 只准进 02-USER/04-INSIGHTS（schema.js 强制）。
      out.degraded = true
      picked = selectDegraded(active, { limit: Math.min(DEGRADED_LIMIT, maxMemories) })
    }
    // W10：固化候选按重要度降序再截断（selectSolidified 保留库内 id 序；直接 slice 会取到
    // id 最小而非最重要）。与 selectDegraded 同一口径，避免两条出口拿到的候选质量不一致。
    picked = [...picked]
      .sort((a, b) => Number(b.importance) - Number(a.importance))
      .slice(0, maxMemories)
    out.gated = false
    out.rows = picked.map((m) => ({ ...exportRow(m), solidified: !out.degraded }))
    out.ids = new Set(out.rows.map((r) => String(r.id)))
  } catch (err) {
    out.gated = false
    out.error = String(err?.message ?? err)
    logFn('error', { where: 'wiki-inhost-sqlite', message: out.error })
  } finally {
    try { store?.close() } catch { /* ignore */ }
  }
  return out
}

/** 读现有 VAULT 知识页（key → {key,category,file,text,meta}） */
function loadExistingPages(vaultDir, logFn) {
  const map = new Map()
  for (const cat of VAULT_DIRS) {
    for (const file of listMd(join(vaultDir, cat))) {
      let text
      try { text = stripBom(readFileSync(file, 'utf8')) } catch (err) {
        logFn('error', { where: 'wiki-inhost-read', file, message: String(err?.message ?? err) })
        continue
      }
      const name = file.split(/[\\/]/).pop().replace(/\.md$/, '')
      const key = `${cat}/${name}`
      const { hasFm, meta } = parseWikiPage(text, cat)
      map.set(key, { key, category: cat, file, text, meta: hasFm ? meta : null })
    }
  }
  return map
}

// ── 落盘（代码，确定性）──────────────────────────────────────────────

/** 断言去重（精确，去首尾空白后逐字相同；不做模糊匹配——删错断言 = 丢事实） */
function mergeUnique(base, add) {
  const out = [...base]
  const seen = new Set(out.map((s) => String(s).trim()))
  for (const item of add) {
    const t = String(item).trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

/**
 * W4 写前回读校验：改写后的页面用 parseWikiPage 读回，断言/基因/来源必须与要写的完全
 * 一致；否则说明 frontmatter 结构异常（重复键/块内注释孤儿/转义），新断言会"隐身"或被
 * 截断。宁可记 failed 让人看见，也不静默落盘丢数据。
 *
 * @returns {string} 不一致的字段名（'' = 一致）
 */
function readbackMismatch(text, category, expected = {}) {
  const { hasFm, meta } = parseWikiPage(text, category)
  if (!hasFm || !meta) return 'frontmatter 读不回'
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  if (expected.assertions && !same(meta.assertions, expected.assertions)) return '断言'
  if (expected.genes && !same(meta.genes, expected.genes)) return '基因'
  if (expected.sources && !same(meta.sources, expected.sources)) return '来源'
  return ''
}

/**
 * 应用 LLM actions（create / append / rewrite / skip），逐条确定性落盘。
 * 单条失败不中断整次运行（记 failed，留待下次）。
 */
function applyActions({ actions, map, vaultDir, today, logFn }) {
  const out = {
    created: [], appended: [], rewritten: [], skipped: [], noop: [], failed: [],
    genePairs: [],
  }
  const write = (entry, text) => {
    writeFileAtomicSync(entry.file, text)
    const { hasFm, meta } = parseWikiPage(text, entry.category)
    entry.text = text
    entry.meta = hasFm ? meta : null
  }

  for (const action of actions) {
    try {
      if (action.op === 'skip') {
        out.skipped.push({ path: action.path || '—', reason: action.reason || '不值得写' })
        continue
      }
      const key = action.path
      const entry = map.get(key)

      if (action.op === 'create') {
        const file = join(vaultDir, `${key}.md`)
        if (existsSync(file)) {
          out.failed.push({ action: key, reason: 'create 撞已有文件（已加载页缺失，跳过以防覆盖）' })
          continue
        }
        const text = renderPage({
          category: action.category,
          title: action.title,
          topic: action.topic || action.title,
          summary: action.summary,
          assertions: action.assertions,
          genes: action.genes,
          sources: action.sources,
          body: action.body,
          today,
        })
        if (Buffer.byteLength(text, 'utf8') > MAX_PAGE_BYTES) {
          out.failed.push({ action: key, reason: '新页超 30KB' })
          continue
        }
        mkdirSync(join(vaultDir, action.category), { recursive: true })
        const fresh = { key, category: action.category, file, text: '', meta: null }
        write(fresh, text)
        map.set(key, fresh)
        out.created.push({ path: key, assertions: action.assertions.length })
        for (const g of (action.genes ?? [])) out.genePairs.push({ gene: g, path: key })
        continue
      }

      // append / rewrite 必须有已加载目标页
      if (!entry) {
        out.failed.push({ action: key, reason: `${action.op} 目标页未加载` })
        continue
      }
      if (entry.meta && ['archived', 'forgotten'].includes(entry.meta.status)) {
        // 二次守卫（schema 已挡）：归档页不误改
        out.failed.push({ action: key, reason: `目标页状态=${entry.meta.status}，不误改` })
        continue
      }
      const base = entry.meta ?? { topic: '', assertions: [], genes: [], sources: [], status: 'active' }
      const baseGeneSet = new Set((base.genes ?? []).map((g) => String(g).trim()).filter(Boolean))

      let mergedAssertions = mergeUnique(base.assertions, action.assertions)
      let rewriteDetail = null
      if (action.op === 'rewrite') {
        const target = action.targetAssertion
        const pool = base.assertions.map((s) => String(s).trim())
        const idx = pool.indexOf(target)
        if (idx < 0) {
          out.failed.push({ action: key, reason: `targetAssertion 不在现有断言：${target.slice(0, 40)}` })
          continue
        }
        // W3：与 schema 同一拼串口径；超限**明确失败**，绝不落盘截断尾部历史
        const replacement = buildRewriteReplacement(target, action.assertions, today)
        if (replacement.length > MAX_STORED_ASSERTION_CHARS) {
          out.failed.push({
            action: key,
            reason: `冲突重写替换串超长（${replacement.length}>${MAX_STORED_ASSERTION_CHARS} 字），拒绝静默截断历史`,
          })
          continue
        }
        const merged = [...base.assertions]
        merged[idx] = replacement
        mergedAssertions = mergeUnique(merged, [])
        rewriteDetail = { path: key, from: target, to: replacement }
      }
      if (mergedAssertions.length > MAX_ASSERTIONS_PER_PAGE) {
        out.failed.push({ action: key, reason: `合并后断言超 ${MAX_ASSERTIONS_PER_PAGE} 条` })
        continue
      }
      const mergedGenes = mergeUnique(base.genes ?? [], action.genes)
      const mergedSources = mergeUnique(
        (base.sources ?? []).map((s) => String(s).trim()),
        action.sources.map((s) => String(s).trim()),
      )
      const newAssertions = action.op === 'rewrite'
        ? 1
        : mergedAssertions.length - base.assertions.length
      const newSources = mergedSources.length - (base.sources ?? []).length
      const newGenes = mergedGenes.length - (base.genes ?? []).length
      // W2：只登记本次**新进页**的基因。newGenes=0（基因已写在页上）时再推 genePairs，
      // 07-INDEX 基因表（真实布局用裸路径）去重认不出就会每周重复加行。
      const addedGenes = newGenes > 0
        ? (action.genes ?? []).filter((g) => !baseGeneSet.has(String(g).trim()))
        : []
      if (action.op === 'append' && !newAssertions && !newSources && !newGenes) {
        out.noop.push({ path: key, reason: '同内容已存在（幂等 skip）' })
        continue
      }
      const updates = {
        category: entry.category,
        today,
        assertions: mergedAssertions,
        genes: mergedGenes,
        sources: mergedSources,
      }
      if (!base.topic && action.topic) updates.topic = action.topic
      const r = applyPageUpdates(entry.text, updates)
      // W4：重复的 wiki 键 ⇒ frontmatter 结构异常，拒收（记 failed 报告），不写
      if (r.rejected) {
        out.failed.push({ action: key, reason: r.rejected })
        continue
      }
      if (!r.changed) {
        out.noop.push({ path: key, reason: '同内容已存在（幂等 skip）' })
        continue
      }
      if (Buffer.byteLength(r.text, 'utf8') > MAX_PAGE_BYTES) {
        out.failed.push({ action: key, reason: '页面超 30KB（Obsidian 卡顿阈值）' })
        continue
      }
      // W4：写前回读校验——读回必须与要写的一致，否则新断言会"隐身"/被截断；宁可 failed
      const mismatch = readbackMismatch(r.text, entry.category, {
        assertions: mergedAssertions, genes: mergedGenes, sources: mergedSources,
      })
      if (mismatch) {
        out.failed.push({ action: key, reason: `回读不一致（${mismatch}），拒绝写入防静默丢数据` })
        continue
      }
      write(entry, r.text)
      if (rewriteDetail) out.rewritten.push(rewriteDetail)
      else out.appended.push({ path: key, assertions: newAssertions, sources: newSources, genes: newGenes, addedFrontmatter: r.addedFrontmatter })
      for (const g of addedGenes) out.genePairs.push({ gene: g, path: key })
    } catch (err) {
      out.failed.push({ action: action?.path ?? '?', reason: String(err?.message ?? err) })
      logFn('error', { where: 'wiki-inhost-apply', action: action?.path, message: String(err?.message ?? err) })
    }
  }
  return out
}

// ── 07-INDEX 维护（add-only，真实布局）───────────────────────────────

/** 归一链接目标：反斜杠→/、剥 `|别名`/`#锚点`、去前导 ./、去 .md */
function normalizeTarget(target) {
  let t = String(target ?? '').trim().replace(/\\/g, '/')
  t = t.split('|')[0].split('#')[0].trim()
  return t.replace(/^\.\//, '').replace(/\.md$/, '')
}

/** `[[cat/name]]` → `cat/name`（目录链接 cat/ 返回 null） */
function pageKeyOf(target) {
  const t = normalizeTarget(target)
  if (!t || t.endsWith('/')) return null
  return /^0\d-[A-Z]+\/.+/.test(t) ? t : null
}

/**
 * 行内是否以「页路径」出现（W2 索引行归一）。
 *   - 先剥 `[[ ]]`：真实 07-INDEX 的基因表用**裸路径**（`| #gene:x | 说明 | 02-USER/x |`）；
 *   - 表格/列表两种格式都容忍（不去拆行结构，纯文本包含 + 词边界）；
 *   - 词边界防止 `02-USER/用户` 命中 `02-USER/用户画像`。
 */
function lineHasPath(line, path) {
  const flat = String(line ?? '').replace(/\[\[|\]\]/g, '')
  const p = String(path ?? '')
  if (!p) return false
  const word = /[0-9A-Za-z_\u3400-\u9FFF\uF900-\uFAFF]/
  for (let i = flat.indexOf(p); i >= 0; i = flat.indexOf(p, i + 1)) {
    const before = i > 0 ? flat[i - 1] : ''
    const after = flat[i + p.length] ?? ''
    if (!word.test(before) && !word.test(after)) return true
  }
  return false
}

/** 07-INDEX 缺失时建一份最小真实布局（分类索引 + 归档区） */
function minimalIndex() {
  const cats = [
    ['01-IDENTITY', '我是谁'], ['02-USER', '对方是谁'], ['03-RELATIONSHIP', '我们之间'],
    ['04-INSIGHTS', '学到了什么'], ['05-PROJECTS', '在做什么'],
  ]
  return [
    '# 07-INDEX · Wiki 当前主题目录',
    '',
    '## 分类索引',
    '',
    ...cats.map(([c, label]) => `- [[${c}/]] — ${label}`),
    '',
    '## 主题热度',
    '',
    '| 主题 | 本周提炼 | 累计 |',
    '|---|---|---|',
    '',
    '## 归档区',
    '',
    '> 状态 = `archived` 的页面——**文件仍在原处**，不注入主对话，也不自动删除。',
    '',
    '| 页面 | 归档日期 | 遗忘阶段 |',
    '|---|---|---|',
    '',
  ].join('\n')
}

/**
 * 07-INDEX 维护（**只补不删**，保留用户手写/别名/锚点行）。
 *   - 页链接：有 frontmatter 且未被任何 [[cat/name]]（含别名/锚点写法）引用 ⇒ 补行；
 *     位置按真实布局：分类索引 `[[cat/]]` 目录链接（及随后同分类页行）之后，永远在归档区之前；
 *   - Gene：`## 基因索引` 区登记 `#gene:x-y-z — [[cat/page]]`（存在则去重追加）；
 *   - 不删除任何行（删漂移是 lint 的职责，wiki 不越权）。
 */
function maintainIndex(vaultDir, map, genePairs, logFn) {
  const out = { added: 0, addedKeys: [], geneAdded: 0 }
  const file = join(vaultDir, '07-INDEX.md')
  let text
  try {
    text = existsSync(file) ? stripBom(readFileSync(file, 'utf8')) : minimalIndex()
  } catch (err) {
    logFn('error', { where: 'wiki-inhost-index-read', message: String(err?.message ?? err) })
    return out
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let lines = text.split(/\r?\n/)
  const linkRe = /\[\[([^\]]+)\]\]/g
  const listed = new Set()
  for (const line of lines) {
    let m
    linkRe.lastIndex = 0
    while ((m = linkRe.exec(line)) !== null) {
      const key = pageKeyOf(m[1])
      if (key) listed.add(key)
    }
  }
  // 未列的知识页（有 frontmatter）
  const toAdd = new Map()
  for (const p of map.values()) {
    if (!p.meta) continue                        // 无 frontmatter 的存量页不补（先迁移）
    if (listed.has(p.key)) continue
    if (!toAdd.has(p.category)) toAdd.set(p.category, [])
    toAdd.get(p.category).push(p.key)
  }
  const sectionEnd = (from) => {
    let i = from
    while (i < lines.length && !/^##\s+/.test(lines[i])) i++
    return i
  }
  const afterLastBullet = (from, end) => {
    let at = from
    for (let i = from; i < end; i++) if (/^\s*-\s+/.test(lines[i])) at = i + 1
    return at
  }
  const bulletKey = (line) => {
    const m = /^\s*-\s*\[\[([^\]]+)\]\]/.exec(line)
    return m ? pageKeyOf(m[1]) : null
  }
  for (const [cat, keys] of toAdd) {
    const newLines = keys.map((k) => `- [[${k}]] — （wiki 补行）`)
    const archiveIdx = lines.findIndex((l) => /^##\s+归档区/.test(l))
    const hIdx = lines.findIndex((l) => new RegExp(`^##\\s+${cat}\\s*$`).test(l))
    const catIdx = lines.findIndex((l) => /^##\s+分类索引/.test(l))
    let insertAt
    let block = newLines
    if (hIdx >= 0 && (archiveIdx < 0 || hIdx < archiveIdx)) {
      insertAt = afterLastBullet(hIdx + 1, sectionEnd(hIdx + 1))
    } else if (catIdx >= 0 && (archiveIdx < 0 || catIdx < archiveIdx)) {
      const end = sectionEnd(catIdx + 1)
      let dirIdx = -1
      for (let i = catIdx + 1; i < end; i++) {
        const m = /^\s*-\s*\[\[([^\]]+)\]\]/.exec(lines[i])
        if (!m) continue
        if (normalizeTarget(m[1]).replace(/\/$/, '') === cat) { dirIdx = i; break }
      }
      if (dirIdx >= 0) {
        insertAt = dirIdx + 1
        while (insertAt < end && bulletKey(lines[insertAt])?.startsWith(`${cat}/`)) insertAt++
      } else {
        insertAt = afterLastBullet(catIdx + 1, end)
      }
    } else if (archiveIdx >= 0) {
      insertAt = archiveIdx
      block = [`## ${cat}`, '', ...newLines, '']
    } else {
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
      insertAt = lines.length
      block = ['', `## ${cat}`, '', ...newLines]
    }
    lines.splice(insertAt, 0, ...block)
    out.added += keys.length
    out.addedKeys.push(...keys)
    for (const k of keys) listed.add(k)
  }

  // Gene 索引（去重追加；section 缺失则在归档区之前建）
  if (genePairs.length) {
    const uniq = []
    const seen = new Set()
    for (const { gene, path } of genePairs) {
      const k = `${gene}|${path}`
      if (seen.has(k)) continue
      seen.add(k)
      uniq.push({ gene, path })
    }
    const already = (gene, path) => lines.some((l) => l.includes(gene) && lineHasPath(l, path))
    const rows = uniq.filter((x) => listed.has(x.path) && !already(x.gene, x.path))
      .map((x) => `- \`${x.gene}\` — [[${x.path}]]`)
    if (rows.length) {
      const gIdx = lines.findIndex((l) => /^##\s+基因索引/.test(l))
      if (gIdx >= 0) {
        // 已存在基因索引段（真实 vault 里是「说明 + 表格」布局）⇒ 追加到段**末尾**，
        // 不拆开标题与其说明/表格（只补不删，保留用户维护的表格）。
        const end = sectionEnd(gIdx + 1)
        let at = end
        while (at > gIdx + 1 && !lines[at - 1].trim()) at--
        const block = (at > gIdx + 1 && lines[at - 1].trim() !== '') ? ['', ...rows] : rows
        lines.splice(at, 0, ...block)
      } else {
        const archiveIdx = lines.findIndex((l) => /^##\s+归档区/.test(l))
        const block = [`## 基因索引`, '', ...rows, '']
        if (archiveIdx >= 0) lines.splice(archiveIdx, 0, ...block)
        else { while (lines.length && lines[lines.length - 1].trim() === '') lines.pop(); lines.push('', ...block) }
      }
      out.geneAdded = rows.length
    }
  }

  if (out.added || out.geneAdded || !existsSync(file)) {
    try { writeFileAtomicSync(file, lines.join(eol)) } catch (err) {
      logFn('error', { where: 'wiki-inhost-index', message: String(err?.message ?? err) })
    }
  }
  return out
}

// ── 报告 / 08-LOGS / last-wiki.json ──────────────────────────────────

function buildReport(s, now, resultLine) {
  const m = s.materials
  const raw = m.rawDates.length ? `近 ${RAW_WINDOW_DAYS} 天 ${m.rawDates.length} 份（${m.rawDates[0]} … ${m.rawDates[m.rawDates.length - 1]}）` : '（无）'
  const mem = m.memories.gated
    ? `gated（${m.memories.reason || '事实记忆未启用'}）`
    : `固化 ${m.memories.degraded ? 0 : m.memories.count} / degraded ${m.memories.degraded ? m.memories.count : 0}`
  const rewriteLines = s.rewritten.length
    ? s.rewritten.map((r) => `  - ${r.path}：\`${r.from}\` → \`${r.to}\``).join('\n')
    : '  - （无）'
  const rejLines = s.rejected.length
    ? s.rejected.map((r) => `  - [${r.index}] ${r.reason}`).join('\n')
    : '  - （无）'
  const failedLines = s.failed.length
    ? s.failed.map((r) => `  - ${r.action}：${r.reason}`).join('\n')
    : '  - （无）'
  const geneList = s.genes.length ? s.genes.join('、') : '（无）'
  return [
    `## [${localStamp(now)}] wiki`,
    '',
    '### 材料',
    `- RAW: ${raw}`,
    `- 事实记忆: ${mem}`,
    `- 现有 VAULT 页: ${m.existingPages}`,
    `- 存量页（无 frontmatter，append 时补 fm）: ${m.legacyPages?.length ?? 0}${m.legacyPages?.length ? `（${m.legacyPages.join('、')}）` : ''}`,
    '',
    '### 落盘',
    `- 新建页: ${s.created.length}${s.created.length ? `（${s.created.map((x) => x.path).join('、')}）` : ''}`,
    `- 追加断言: ${s.appended.length}${s.appended.length ? `（${s.appended.map((x) => x.path).join('、')}）` : ''}`,
    `- 冲突重写: ${s.rewritten.length}`,
    rewriteLines,
    `- 跳过: ${s.skipped.length}${s.skipped.length ? `（${s.skipped.map((x) => x.path).join('、')}）` : ''}`,
    `- 同内容未改: ${s.noop.length}`,
    `- 拒收: ${s.rejected.length}`,
    rejLines,
    `- 失败: ${s.failed.length}`,
    failedLines,
    '',
    '### Gene',
    `- 新增/登记: ${geneList}`,
    '',
    '### 索引 / 日志',
    `- 07-INDEX 补页行 ${s.index.added} / 基因索引 ${s.index.geneAdded}`,
    '- 08-LOGS 已追加；last-wiki.json 已写（lastRun 带宿主偏移）',
    '',
    `> ${resultLine}`,
    '',
    '---',
    '',
  ].join('\n')
}

/** 追加报告段到 08-LOGS.md（append-only；不存在则建） */
function appendLog(vaultDir, report) {
  const file = join(vaultDir, '08-LOGS.md')
  let prev = ''
  try { if (existsSync(file)) prev = stripBom(readFileSync(file, 'utf8')) } catch { prev = '' }
  const sep = prev && !prev.endsWith('\n') ? '\n' : ''
  writeFileAtomicSync(file, `${prev}${sep}${report}`)
}

// ── 主流程 ───────────────────────────────────────────────────────────

/**
 * 跑一次宿主内 wiki（幂等、best-effort；LLM 失败抛出交给 phase 服务退避）。
 *
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths()（要 vault / state / rawConversations / memoryDb）
 * @param {(prompt:string)=>Promise<string>|null} [opts.llmCall] - 裸 LLM（结构化判断；缺 ⇒ 跳过并标记 no-llm）
 * @param {Date|number} [opts.now]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {string} [opts.statePath] - 状态目录（默认 paths.state）
 * @param {boolean} [opts.force=false] - 绕过日期级幂等（测试/手动重跑用）
 * @param {number} [opts.rawCharsPerFile]
 * @param {number} [opts.maxMemories]
 * @param {number} [opts.maxExistingPages]
 * @returns {Promise<object>} summary（含 skippedRun 标记）
 */
export async function runWikiPipeline(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : () => {}
  if (inFlight) {
    logFn('wiki-inhost-skip', { reason: 'already-running' })
    return { skippedRun: true, reason: 'already-running' }
  }
  inFlight = true
  try {
    return await runOnce(opts, logFn)
  } finally {
    inFlight = false
  }
}

async function runOnce({
  paths,
  llmCall = null,
  now = new Date(),
  statePath,
  force = false,
  rawCharsPerFile = DEFAULT_RAW_CHARS_PER_FILE,
  maxMemories = DEFAULT_MAX_MEMORIES,
  maxExistingPages = DEFAULT_MAX_EXISTING_PAGES,
}, logFn) {
  const nowObj = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const nowTs = nowObj.getTime()
  const today = localDate(nowObj)
  const stateDir = statePath || paths?.state
  const vaultDir = paths?.vault

  const summary = {
    today,
    materials: {
      rawDates: [],
      memories: { gated: true, degraded: false, count: 0, ids: [] },
      existingPages: 0,
      legacyPages: [],
    },
    created: [], appended: [], rewritten: [], skipped: [], noop: [],
    rejected: [], failed: [],
    genes: [],
    index: { added: 0, addedKeys: [], geneAdded: 0 },
    llm: { called: false },
  }

  if (!vaultDir || !stateDir) {
    logFn('error', { where: 'wiki-inhost', message: '缺少必需路径（vault / state）' })
    return { ...summary, skippedRun: true, reason: 'missing-paths' }
  }
  if (!force && readState(join(stateDir, STATE_FILE)).lastProcessedDate === today) {
    logFn('wiki-inhost-skip', { reason: 'already-today', today })
    return { ...summary, skippedRun: true, reason: 'already-today' }
  }
  if (!existsSync(vaultDir)) {
    logFn('wiki-inhost-skip', { reason: 'vault-missing', vaultDir })
    return { ...summary, skippedRun: true, reason: 'vault-missing' }
  }
  if (typeof llmCall !== 'function') {
    // wiki 的落盘全部来自 LLM 的结构化判断——没有裸 LLM 就没有材料可写。
    // 不记日期级 state（否则本周被跳过骗过），由调度下一拍重试。
    logFn('wiki-inhost-skip', { reason: 'no-llm' })
    return { ...summary, skippedRun: true, reason: 'no-llm' }
  }

  logFn('wiki-inhost-start', { today, vault: vaultDir })

  // ── 1. 读材料（代码）────────────────────────────────────────────
  const rawDir = paths?.rawConversations || (paths?.raw ? join(paths.raw, 'conversations') : '')
  const rawDates = rawDir ? listRawDates(rawDir, today) : []
  // 便宜预检：RAW 没有 + 事实记忆闸门/库不存在 ⇒ 本周没材料，跳过（不记 state，条件恢复后补跑）
  const factFlag = join(stateDir, 'fact-memory.enabled')
  const memoryPossible = existsSync(factFlag) && Boolean(paths?.memoryDb) && existsSync(paths.memoryDb)
  if (!rawDates.length && !memoryPossible) {
    logFn('wiki-inhost-skip', { reason: 'no-candidates', today })
    return { ...summary, skippedRun: true, reason: 'no-candidates' }
  }

  const memories = loadMemoryCandidates({ paths, stateDir, nowTs, maxMemories, logFn })
  const rawFiles = readRawFiles(rawDir, rawDates, rawCharsPerFile, logFn)
  summary.materials = {
    rawDates: rawFiles.map((r) => r.date),
    memories: {
      gated: memories.gated,
      reason: memories.reason,
      degraded: memories.degraded,
      solidify: memories.solidify,
      count: memories.rows.length,
      ids: [...memories.ids],
    },
    existingPages: 0,
    legacyPages: [],
  }
  const pageMap = loadExistingPages(vaultDir, logFn)
  summary.materials.existingPages = pageMap.size

  if (!rawFiles.length && !memories.rows.length) {
    logFn('wiki-inhost-skip', { reason: 'no-candidates', today })
    return { ...summary, skippedRun: true, reason: 'no-candidates' }
  }

  // ── 2. LLM 结构化判断（裸调用；schema 约束；防编造）──────────────
  // W5：无 frontmatter 的存量页也视为 existing——否则 append/rewrite 目标不存在、
  // 「补 fm」分支成死代码，存量页在 in-host 永不可达。LLM 看到空断言列表，
  // 首次 append 时由 applyPageUpdates 在正文前补一套规范 frontmatter。
  const existingForKey = new Map()
  for (const [k, p] of pageMap) {
    existingForKey.set(k, {
      assertions: p.meta?.assertions ?? [],
      genes: p.meta?.genes ?? [],
      status: p.meta?.status ?? 'active',
    })
  }
  const legacyKeys = [...pageMap.values()].filter((p) => !p.meta).map((p) => p.key)
  summary.materials.legacyPages = legacyKeys
  const promptPages = [
    // 存量页优先入 prompt：LLM 得先看见它们的存在才能选 append（其断言为空属正常）
    ...[...pageMap.values()].filter((p) => !p.meta).map((p) => ({
      key: p.key, status: 'active', topic: '', assertions: [], genes: [], legacy: true,
    })),
    ...[...pageMap.values()]
      .filter((p) => p.meta)
      .sort((a, b) => String(b.meta.updated ?? '').localeCompare(String(a.meta.updated ?? '')))
      .map((p) => ({
        key: p.key, status: p.meta.status, topic: p.meta.topic,
        assertions: p.meta.assertions, genes: p.meta.genes,
      })),
  ].slice(0, maxExistingPages)
  const memoryById = new Map(memories.rows.map((r) => [String(r.id), r]))
  const degradedIds = new Set(memories.rows.filter((r) => r.solidified === false).map((r) => String(r.id)))
  const prompt = buildWikiPrompt({
    today,
    rawFiles,
    memories: memories.rows,
    degraded: memories.degraded,
    existingPages: promptPages,
    maxNewEntries: MAX_NEW_ENTRIES_PER_WEEK,
    maxAssertionsPerPage: MAX_ASSERTIONS_PER_PAGE,
  })
  summary.llm.called = true
  const reply = await llmCall(prompt)   // 失败抛出 ⇒ phase 服务记失败 + 退避（不吞）
  const parsed = parseWikiJson(reply, {
    existing: existingForKey,
    memoryById,
    rawDates: new Set(rawFiles.map((r) => r.date)),
    degradedIds,
    today,
    maxNewEntries: MAX_NEW_ENTRIES_PER_WEEK,
    maxAssertionsPerPage: MAX_ASSERTIONS_PER_PAGE,
  })
  // 坏 JSON / 形状不对 ≠ "没有值得写的"：不能记成功把本周材料吞掉。抛出 ⇒ 服务层退避重试。
  // W1：{} / {"result":"ok"} / {"actions":{}} / {"pages":"x"} 这类**合法 JSON 但形状不对**
  // 以前被当成 items=[] 静默成功（随后写 wiki-inhost.json + last-wiki.json + markRan ⇒ 该周
  // 材料永久丢失）；现在与 no-json 同口径抛出，不写 state/last-wiki/INDEX/LOGS。
  const unusable = parsed.rejected.some((r) => r.index === -1 && (r.reason === 'no-json' || r.reason === 'no-shape'))
  if (parsed.actions.length === 0 && unusable) {
    throw new Error('wiki-inhost llm 输出不可用（no-json/no-shape：需 actions 或 pages 数组）')
  }
  summary.rejected = parsed.rejected

  // ── 3. 确定性落盘（create/append/rewrite/skip）────────────────────
  const applied = applyActions({ actions: parsed.actions, map: pageMap, vaultDir, today, logFn })
  summary.created = applied.created
  summary.appended = applied.appended
  summary.rewritten = applied.rewritten
  summary.skipped = applied.skipped
  summary.noop = applied.noop
  summary.failed = applied.failed
  summary.genes = [...new Set(applied.genePairs.map((x) => x.gene))]

  // ── 4. 07-INDEX（真实布局，add-only）+ 08-LOGS + last-wiki（代码）──
  try {
    summary.index = maintainIndex(vaultDir, pageMap, applied.genePairs, logFn)
  } catch (err) {
    logFn('error', { where: 'wiki-inhost-index-fatal', message: String(err?.message ?? err) })
  }

  const touched = summary.created.length + summary.appended.length + summary.rewritten.length
  let resultLine = `Wiki done · ${today} · read ${summary.materials.rawDates.length} raw · `
    + `${touched} pages touched · ${summary.created.length} new · append LOG`
  if (!touched && !summary.skipped.length && !summary.rejected.length) {
    resultLine = `Wiki done · ${today} · read ${summary.materials.rawDates.length} raw · 0 actions（无可提炼）`
  }
  try {
    appendLog(vaultDir, buildReport({ ...summary, created: summary.created, materials: summary.materials }, nowObj, resultLine))
  } catch (err) {
    logFn('error', { where: 'wiki-inhost-log', message: String(err?.message ?? err) })
  }
  try {
    writeFileAtomicSync(join(stateDir, 'last-wiki.json'), JSON.stringify({
      phase: 'wiki', lastRun: isoLocal(nowObj), result: resultLine, inHost: true,
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'wiki-inhost-last', message: String(err?.message ?? err) })
  }

  // ── 5. 记日期级幂等（成功才记 ⇒ 失败下次重试）─────────────────────
  writeState(join(stateDir, STATE_FILE), { lastProcessedDate: today }, nowObj, logFn)

  logFn('wiki-inhost-done', {
    today,
    created: summary.created.length,
    appended: summary.appended.length,
    rewritten: summary.rewritten.length,
    skipped: summary.skipped.length,
    noop: summary.noop.length,
    rejected: summary.rejected.length,
    failed: summary.failed.length,
    indexAdded: summary.index.added,
  })
  return { ...summary, result: resultLine }
}

// ── 宿主侧挂载（照 mountLintInHost 范式）──────────────────────────────

/**
 * 挂载宿主内 wiki runner（wiring 见 lib/index.js）。
 *
 * 触发：**phase 服务**在 wiki 到期（cron 周日 22:00）且 wiki 宿主内开关开时调 `run()`，
 * 不 spawn 子进程，不弹 session。开关由 wiring 用 `resolveInHost(phases,'wiki')` 解析
 * （W11：`phases.wikiInHost` 覆盖、缺省跟随 `phases.inHost`）。裸 ctx.llm 只做结构化判断；
 * 缺 llm ⇒ 跳过（reason no-llm，不记 state，条件恢复后下一拍补跑）。
 * best-effort：失败记日志并**抛出**让 phase 服务审计记失败 + 退避（truthful，不伪装成功）。
 *
 * @param {object} scope - 已 inject ['agents','llm'] 的 cordis scope
 * @param {object} opts
 * @param {object} opts.paths
 * @param {string} [opts.statePath]
 * @param {()=>boolean} [opts.isEnabled]
 * @param {()=>boolean} [opts.canWrite] - 锁所有权 gate
 * @param {()=>object|null} [opts.getModel]
 * @param {()=>Array} [opts.getFallbackModels]
 * @param {string|(()=>string)} [opts.reasoningEffort]
 * @param {number} [opts.timeoutMs=30000]
 * @param {number} [opts.maxTokens=DEFAULT_FACT_MAX_TOKENS]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {()=>Date} [opts.now]
 * @returns {{run:(phase?:object,opts?:object)=>Promise<object>, dispose:()=>void}}
 */
export function mountWikiInHost(scope, opts = {}) {
  const {
    paths,
    statePath,
    isEnabled = () => true,
    canWrite,
    getModel = () => null,
    getFallbackModels = () => [],
    reasoningEffort = DEFAULT_FACT_REASONING_EFFORT,
    timeoutMs = 30000,
    maxTokens = DEFAULT_FACT_MAX_TOKENS,
    log: logFn = () => {},
    now = () => new Date(),
  } = opts

  const run = async (phase, runOpts = {}) => {
    const trigger = phase?.phase ?? 'wiki'
    if (isEnabled() !== true) {
      logFn('wiki-inhost-skip', { trigger, reason: 'disabled' })
      return { skippedRun: true, reason: 'disabled' }
    }
    if (typeof canWrite === 'function' && !canWrite()) {
      // W12：reason 命名与 lint/phase 服务统一为 `instance-lock-not-owner`（旧 wiki 用 `not-owner`）
      logFn('wiki-inhost-skip', { trigger, reason: 'instance-lock-not-owner' })
      return { skippedRun: true, reason: 'instance-lock-not-owner' }
    }
    // 裸 ctx.llm（无 agent 回合、不弹 session）
    const llmCall = scope?.llm
      ? makeFactLlmCall(scope, {
        getModel, getFallbackModels, timeoutMs, maxTokens, reasoningEffort,
        log: (event, data) => logFn(event, data),
        label: 'wiki-inhost llm failed',
      })
      : null
    try {
      const summary = await runWikiPipeline({
        paths,
        llmCall,
        now: runOpts.startedAt ?? now(),
        statePath,
        log: logFn,
        force: runOpts.force === true,
      })
      logFn('wiki-inhost-run', { trigger, ...summary })
      return summary
    } catch (err) {
      logFn('error', { where: 'wiki-inhost', trigger, message: String(err?.message ?? err) })
      throw err   // 让 phase 服务审计记失败 + 退避（不冒泡到主对话：service 已 catch）
    }
  }

  return { run, dispose: () => {} }
}
