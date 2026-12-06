/**
 * lint · 宿主内管线编排（C2 试点，2026-11-29）—— **代码确定性执行 + 裸 LLM 语义判断**。
 *
 * 设计：docs/DESIGN-C2-inhost-pipeline.md §2/§4/§6/§7。
 * 把 lint 从"headless 子进程带工具照 prompt 跑"改成"宿主内代码编排 + 裸 ctx.llm 只做语义对齐"。
 *
 * ## 哪些归代码、哪些归 LLM（§4）
 *   | 步 | 归属 |
 *   |---|---|
 *   | 读 VAULT frontmatter + SQLite gists + REGISTRY/phase-runs | 代码 |
 *   | 老化/TTL/遗忘（half_life/exp(-days)、floor、状态机） | **代码**（aging.js，数学不需 LLM） |
 *   | 白名单字段改写（只改 5 个字段，其余字节不动） | 代码（frontmatter.js） |
 *   | 索引对齐（07-INDEX add/remove）+ 归档区 | 代码 |
 *   | SQLite decay（store.decayBatch）+ FTS 修复 | 代码 |
 *   | 语义对齐/冲突识别（需判断的少量） | **LLM**（裸调用，schema.js 约束，代码只落报告） |
 *   | 报告/08-LOGS/last-lint.json（带 +08:00，item7） | 代码 |
 *   | **观察项：孤立页 / 孤儿 Raw / Gene 候选**（lint.md 第 1 组 3-5） | **未实现**（L6） |
 *
 * ## 试点范围（L6：如实标注未实现项）
 *   C2 lint 试点只迁了**确定性项**（老化/TTL/遗忘/白名单/索引/SQLite decay/FTS/体积/
 *   陈旧页/phase 状态）。lint.md 第 1 组第 3-5 项——**孤立页、孤儿 Raw、Gene 候选**——
 *   需要语义判断或全库链接图分析，**本次未实现**：报告与 summary 会显式记
 *   `unimplemented`，绝不把这些观察项报成"齐全"。后续迁移见 design §11。
 *
 * ## 触发口径（L6 同步）
 *   触发 = **phase 服务 cron 到期**（lint：周日 22:30，按 REGISTRY.time_zone 墙钟）时调
 *   `mountLintInHost().run`；**不是** mount 事件、也**不是** ingest 完成事件（那是事实安全网的
 *   触发口径）。开机补偿由 phase 服务首拍 duePhases 承担，本模块不另设定时器。
 *
 * ## 宿主内写不受沙箱 grant 限制
 *   本管线跑在**宿主进程**里，用 node:fs 直接写 paths.vault —— 不经 DSH 的 grantWrite
 *   传播（0.2.2-rc.1 缺陷只影响 headless **子进程**的 workspace-write 边界）。
 *   不弹 session（裸 ctx.llm，无 agent 回合）。干跑验证见 test/lint-inhost.test.js。
 *
 * ## 编排范式（照 memory/safety-net.js）
 *   - 幂等：模块级 inFlight + 日期级 state（lint-inhost.json lastProcessedDate）⇒ 同日重跑跳过；
 *   - best-effort：单页/单步失败不中断整次运行，记日志、留待下次；任何异常不冒泡到主对话；
 *   - 自开/复用连接：SQLite 自开自关（openMemoryStore…close），不依赖宿主句柄。
 *
 * ## 分层
 *   归 components（lib/lint）。跨域只经 memory facade（openMemoryStore/makeFactLlmCall/常量）；
 *   core/time（时间基）；根共享 log/statefile。import-graph 护栏照旧。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { log } from '../log.js'
import { writeFileAtomicSync } from '../statefile.js'
import { localDate, localStamp, hostOffset } from '../core/time.js'
import {
  openMemoryStore, makeFactLlmCall,
  DEFAULT_FACT_MAX_TOKENS, DEFAULT_FACT_REASONING_EFFORT,
} from '../memory/index.js'
import { parseFrontmatter, readPageFields, applyWhitelistFields } from './frontmatter.js'
import { ageWikiPage } from './aging.js'
import { buildAlignPrompt, parseAlignJson } from './schema.js'

/** vault 五个知识分类（只有这些有 frontmatter；基础设施页 00/06/07/08 不老化） */
const VAULT_DIRS = ['01-IDENTITY', '02-USER', '03-RELATIONSHIP', '04-INSIGHTS', '05-PROJECTS']
/** 日期级幂等状态文件 */
const STATE_FILE = 'lint-inhost.json'
/** 语义对齐单次最多送多少页进 LLM（控 token；lint 几乎纯代码，LLM 只做少量判断） */
const DEFAULT_MAX_ALIGN_PAGES = 12
/**
 * lint.md 第 1 组第 3-5 项：C2 试点**未实现**的观察项（L6）。
 * 放进 summary/report，避免报告不提=默认读者以为"都做了"。
 */
const UNIMPLEMENTED_OBSERVATIONS = ['孤立页', '孤儿 Raw', 'Gene 候选']
/** lint.md item7 要求 REGISTRY 里齐全的 phase 定义（缺任一 ⇒ 定义为缺失并警告） */
const EXPECTED_PHASES = ['ingest', 'wiki', 'lint', 'reflect']

/** 当前是否有一次运行在途（mount/调度重复触发防撞车） */
let inFlight = false
/** 测试/诊断用 */
export function isLintInHostRunning() { return inFlight }

const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s)

/** 人类日历 ISO 8601 带宿主偏移（last-lint.json lastRun 用，item7：不写裸 Z/无偏移） */
function isoLocal(now) {
  const p = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T`
    + `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}${hostOffset(now)}`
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
    logFn('error', { where: 'lint-inhost-state', message: String(err?.message ?? err) })
  }
}

/**
 * 跑一次宿主内 lint（幂等、best-effort）。
 *
 * @param {object} opts
 * @param {object} opts.paths - resolvePaths()（要 vault / state / memoryDb / registry）
 * @param {(prompt:string)=>Promise<string>|null} [opts.llmCall] - 裸 LLM（语义对齐用；null ⇒ 跳过语义步，确定性照跑）
 * @param {Date|number} [opts.now]
 * @param {(event:string,data?:object)=>void} [opts.log]
 * @param {string} [opts.statePath] - 状态目录（默认 paths.state）
 * @param {boolean} [opts.semanticAlign=true] - 是否做 LLM 语义对齐
 * @param {number} [opts.maxAlignPages=12]
 * @param {boolean} [opts.force=false] - 绕过日期级幂等（测试/手动重跑用）
 * @returns {Promise<object>} summary（含 skippedRun 标记）
 */
export async function runLintPipeline(opts = {}) {
  const logFn = typeof opts.log === 'function' ? opts.log : () => {}
  if (inFlight) {
    logFn('lint-inhost-skip', { reason: 'already-running' })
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
  semanticAlign = true,
  maxAlignPages = DEFAULT_MAX_ALIGN_PAGES,
  force = false,
}, logFn) {
  const nowObj = now instanceof Date ? now : new Date(Number(now) || Date.now())
  const nowTs = nowObj.getTime()
  const today = localDate(nowObj)
  const stateDir = statePath || paths?.state
  const vaultDir = paths?.vault

  const summary = {
    today,
    wikiTotal: 0,
    aged: 0,
    manualSkipped: 0,
    importance: { min: null, max: null },
    activeToDormant: 0,
    dormantToArchived: 0,
    stageAdvanced: 0,
    protected: 0,
    whitelistWrites: 0,
    index: { removed: 0, added: 0, removedKeys: [], addedKeys: [] },
    archived: [],
    sqlite: { gated: true, processed: 0 },
    fts: null,
    semantic: { ran: false, conflicts: [], rejected: [] },
    stale: [],
    volume: { totalMB: 0, maxPageKB: 0, maxCategoryPages: 0, warnings: [] },
    phaseStatus: { defined: 0, expected: EXPECTED_PHASES.length, missingDefined: [], missingRuns: [], error: null },
    // L6：如实标注 lint.md 第 1 组 3-5 未实现（报告里也写，不只藏在代码注释）
    unimplemented: [...UNIMPLEMENTED_OBSERVATIONS],
    failed: [],
    pendingReview: [],
  }

  if (!vaultDir || !stateDir) {
    logFn('error', { where: 'lint-inhost', message: '缺少必需路径（vault / state）' })
    return { ...summary, skippedRun: true, reason: 'missing-paths' }
  }
  const stateFile = join(stateDir, STATE_FILE)
  const state = readState(stateFile)
  if (!force && state.lastProcessedDate === today) {
    logFn('lint-inhost-skip', { reason: 'already-today', today })
    return { ...summary, skippedRun: true, reason: 'already-today' }
  }
  if (!existsSync(vaultDir)) {
    logFn('lint-inhost-skip', { reason: 'vault-missing', vaultDir })
    return { ...summary, skippedRun: true, reason: 'vault-missing' }
  }

  logFn('lint-inhost-start', { today, vault: vaultDir, semanticAlign: Boolean(semanticAlign && llmCall) })

  // ── 1. 读 VAULT 知识页（代码）──────────────────────────────────────
  const pages = []   // {key, file, category, fields, parsed}
  for (const dir of VAULT_DIRS) {
    const abs = join(vaultDir, dir)
    for (const file of listMd(abs)) {
      let raw
      try { raw = stripBom(readFileSync(file, 'utf8')) } catch (err) {
        summary.failed.push({ page: `${dir}/${file.split(/[\\/]/).pop()}`, reason: `read: ${String(err?.message ?? err)}` })
        continue
      }
      const parsed = parseFrontmatter(raw)
      const name = file.split(/[\\/]/).pop().replace(/\.md$/, '')
      const key = `${dir}/${name}`
      pages.push({ key, file, category: dir, parsed, fields: parsed.hasFm ? readPageFields(parsed.fields, dir) : null })
    }
  }
  summary.wikiTotal = pages.length

  // ── 2+3. 老化计算 + 白名单改写（代码，确定性）──────────────────────
  for (const p of pages) {
    if (!p.parsed.hasFm || !p.fields) continue          // 无 frontmatter 不老化
    if (p.fields.manual) { summary.manualSkipped++; continue }   // 手改优先：跳过全部老化
    try {
      const { changes, transitions, importance } = ageWikiPage(p.fields, p.category, today)
      const { text, changed } = applyWhitelistFields(p.parsed.raw, changes)
      if (changed) {
        writeFileAtomicSync(p.file, text)
        summary.whitelistWrites++
      }
      if (transitions.decayed) {
        summary.aged++
        summary.importance.min = summary.importance.min == null ? importance.to : Math.min(summary.importance.min, importance.to)
        summary.importance.max = summary.importance.max == null ? importance.to : Math.max(summary.importance.max, importance.to)
      }
      if (transitions.activeToDormant) summary.activeToDormant++
      if (transitions.dormantToArchived) { summary.dormantToArchived++; summary.archived.push(p.key) }
      if (transitions.stageAdvanced) summary.stageAdvanced++
      if (transitions.protected) summary.protected++
      // 陈旧观察（>14 天未更新）
      const upd = p.fields.updated || p.fields.created
      if (upd) {
        const ageDays = Math.max(0, (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${upd}T00:00:00Z`)) / 86_400_000)
        if (Number.isFinite(ageDays) && ageDays > 14) summary.stale.push(p.key)
      }
    } catch (err) {
      summary.failed.push({ page: p.key, reason: `age: ${String(err?.message ?? err)}` })
      logFn('error', { where: 'lint-inhost-age', page: p.key, message: String(err?.message ?? err) })
    }
  }

  // ── 4. 索引对齐 + 归档区（代码，delta，保留用户手写）────────────────
  try {
    summary.index = alignIndex(vaultDir, pages)
  } catch (err) {
    logFn('error', { where: 'lint-inhost-index', message: String(err?.message ?? err) })
  }
  try {
    if (summary.archived.length) appendArchiveRows(vaultDir, summary.archived, today)
  } catch (err) {
    logFn('error', { where: 'lint-inhost-archive', message: String(err?.message ?? err) })
  }

  // ── 5. SQLite 事实老化 + FTS 修复（代码，闸门同 decay 脚本）─────────
  const factFlag = join(stateDir, 'fact-memory.enabled')
  if (existsSync(factFlag) && paths?.memoryDb) {
    let store = null
    try {
      store = openMemoryStore(paths.memoryDb)
      const processed = store.decayBatch(nowTs)
      summary.sqlite = { gated: false, processed, count: store.count() }
      summary.fts = ftsRepair(store)
    } catch (err) {
      summary.sqlite = { gated: false, error: String(err?.message ?? err) }
      logFn('error', { where: 'lint-inhost-sqlite', message: String(err?.message ?? err) })
    } finally {
      try { store?.close() } catch { /* ignore */ }
    }
  } else {
    summary.sqlite = { gated: true, reason: '事实记忆未启用' }
  }

  // ── 6. 语义对齐/冲突识别（LLM，结构化输出，代码只落报告）───────────
  if (semanticAlign && typeof llmCall === 'function') {
    const candidates = pages
      .filter((p) => p.fields && p.fields.assertions.length > 0)
      .slice(0, Math.max(0, Number(maxAlignPages) || 0))
      .map((p) => ({ path: `${p.key}.md`, topic: p.fields.topic, assertions: p.fields.assertions }))
    if (candidates.length) {
      try {
        const reply = await llmCall(buildAlignPrompt(candidates))
        const validPaths = new Set(candidates.map((c) => c.path))
        const { conflicts, rejected } = parseAlignJson(reply, validPaths)
        summary.semantic = { ran: true, conflicts, rejected }
        for (const c of conflicts) {
          summary.pendingReview.push(`[${c.kind}] ${c.pages.join(' / ')}：${c.reason}${c.suggestion ? `（建议：${c.suggestion}）` : ''}`)
        }
      } catch (err) {
        summary.semantic = { ran: true, conflicts: [], rejected: [], error: String(err?.message ?? err) }
        logFn('error', { where: 'lint-inhost-semantic', message: String(err?.message ?? err) })
      }
    } else {
      summary.semantic = { ran: false, conflicts: [], rejected: [], reason: 'no-candidates' }
    }
  } else {
    summary.semantic = { ran: false, conflicts: [], rejected: [], reason: llmCall ? 'disabled' : 'no-llm' }
  }

  // ── 7. 体积 + phase 状态（代码，观察项）────────────────────────────
  try { summary.volume = volumeCheck(vaultDir, pages) } catch { /* 观察项失败不阻断 */ }
  try { summary.phaseStatus = phaseStatusCheck(paths, stateDir) } catch { /* 同上 */ }
  for (const w of summary.volume.warnings) summary.pendingReview.push(`体积：${w}`)
  // L3：观察项报忧——registry 读失败/定义缺失必须进警告，不能 defined:0 还写"齐全"
  if (summary.phaseStatus.error) {
    summary.pendingReview.push(`Phase 状态：${summary.phaseStatus.error}`)
  }
  if (summary.phaseStatus.missingDefined.length) {
    summary.pendingReview.push(`Phase 状态：定义缺失 ${summary.phaseStatus.missingDefined.length} 个（${summary.phaseStatus.missingDefined.join('、')}）`)
  }
  if (summary.phaseStatus.missingRuns.length) {
    summary.pendingReview.push(`Phase 状态：${summary.phaseStatus.missingRuns.join('、')} 近期无运行记录`)
  }
  for (const k of summary.archived) summary.pendingReview.push(`新归档（待用户确认清理）：${k}`)

  // ── 8. 报告 / 08-LOGS / last-lint.json（代码，带 +08:00）───────────
  const resultLine = `Lint done · ${today} · ${summary.failed.length + summary.pendingReview.length} issues · `
    + `${summary.whitelistWrites + summary.index.removed + summary.index.added} auto-fixed · `
    + `${summary.activeToDormant} dormant · ${summary.dormantToArchived} archived · ${summary.pendingReview.length} pending review`
  try {
    const report = buildReport(summary, nowObj, resultLine)
    appendLog(vaultDir, report)
  } catch (err) {
    logFn('error', { where: 'lint-inhost-report', message: String(err?.message ?? err) })
  }
  try {
    writeFileAtomicSync(join(stateDir, 'last-lint.json'), JSON.stringify({
      phase: 'lint', lastRun: isoLocal(nowObj), result: resultLine, inHost: true,
    }, null, 2))
  } catch (err) {
    logFn('error', { where: 'lint-inhost-last', message: String(err?.message ?? err) })
  }

  // ── 9. 记日期级幂等（成功才记 ⇒ 失败下次重试）──────────────────────
  state.lastProcessedDate = today
  writeState(stateFile, state, nowObj, logFn)

  logFn('lint-inhost-done', {
    today,
    aged: summary.aged,
    whitelistWrites: summary.whitelistWrites,
    indexRemoved: summary.index.removed,
    indexAdded: summary.index.added,
    activeToDormant: summary.activeToDormant,
    dormantToArchived: summary.dormantToArchived,
    sqliteProcessed: summary.sqlite.processed ?? 0,
    semanticConflicts: summary.semantic.conflicts.length,
    failed: summary.failed.length,
    pendingReview: summary.pendingReview.length,
  })
  return { ...summary, result: resultLine }
}

// ── 索引对齐（07-INDEX delta：只删"文件不存在"行 + 补"未列"页，保留用户手写）──

/**
 * 归一链接目标：反斜杠→/、剥 `|别名` 与 `#锚点`、去前导 ./。
 * 别名/锚点不改变指向的文件（M3）：[[02-USER/页|别名]] 与 [[02-USER/页#锚点]]
 * 都指向 02-USER/页.md，判存在/判已列必须先剥掉，否则真实页被当"文件不存在"误删。
 */
function normalizeTarget(target) {
  let t = String(target ?? '').trim().replace(/\\/g, '/')
  t = t.split('|')[0].split('#')[0].trim()
  return t.replace(/^\.\//, '')
}

/** 从 [[target]] 提取页键（cat/name，去 .md/别名/锚点；分类目录链接 cat/ 返回 null） */
function pageKeyOf(target) {
  let t = normalizeTarget(target)
  if (!t || t.endsWith('/')) return null
  t = t.replace(/\.md$/, '')
  return /^0\d-[A-Z]+\/.+/.test(t) ? t : null
}

/**
 * 07-INDEX 对齐（保守 delta）。
 * remove：首个页链接指向的文件不存在 ⇒ 删该 bullet 行（别名/锚点先剥离再判，M3）。
 * add：有 frontmatter 的知识页未被任何 [[cat/name]]（含别名/锚点写法）引用 ⇒ 补行。
 *   位置按真实布局（templates/VAULT/07-INDEX.md，M2）：
 *   ① 旧式独立 `## cat` 段（在归档区之前）⇒ 段内最后一个 bullet 后；
 *   ② 真实布局 `## 分类索引` 以 [[cat/]] 目录链接列分类 ⇒ 补在该分类目录链接
 *      （及其后连续的同分类页行）之后——**永远在归档区之前**；
 *   ③ 分类索引段缺该分类目录链接 ⇒ 分类索引段末尾；
 *   ④ 无分类索引段但有归档区 ⇒ 归档区标题前新建 `## cat` 段；
 *   ⑤ 都没有 ⇒ 文末新建（旧式兜底）。
 * 其余行（说明/表格/稳定页/用户手写）一律不动。
 */
export function alignIndex(vaultDir, pages) {
  const out = { removed: 0, added: 0, removedKeys: [], addedKeys: [] }
  const file = join(vaultDir, '07-INDEX.md')
  if (!existsSync(file)) return out
  let text
  try { text = stripBom(readFileSync(file, 'utf8')) } catch { return out }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  let lines = text.split(/\r?\n/)

  const fileExists = (key) => existsSync(join(vaultDir, `${key}.md`))
  const linkRe = /\[\[([^\]]+)\]\]/g

  // remove：bullet 行首个页链接文件不存在
  const kept = []
  for (const line of lines) {
    const bullet = /^\s*-\s*\[\[([^\]]+)\]\]/.exec(line)
    if (bullet) {
      const key = pageKeyOf(bullet[1])
      if (key && !fileExists(key)) { out.removed++; out.removedKeys.push(key); continue }
    }
    kept.push(line)
  }
  lines = kept

  // 现有页键集合（remove 后）
  const listed = new Set()
  for (const line of lines) {
    let m
    linkRe.lastIndex = 0
    while ((m = linkRe.exec(line)) !== null) {
      const key = pageKeyOf(m[1])
      if (key) listed.add(key)
    }
  }

  // add：未列的知识页（有 frontmatter），按分类分组
  const toAdd = new Map()
  for (const p of pages) {
    if (!p.parsed.hasFm) continue
    if (listed.has(p.key)) continue
    if (!toAdd.has(p.category)) toAdd.set(p.category, [])
    toAdd.get(p.category).push(p.key)
  }
  /** 段尾（下一个 ## 标题或文末） */
  const sectionEnd = (from) => {
    let i = from
    while (i < lines.length && !/^##\s+/.test(lines[i])) i++
    return i
  }
  /** [from, end) 内最后一个 bullet 行之后（无 bullet ⇒ from） */
  const afterLastBullet = (from, end) => {
    let at = from
    for (let i = from; i < end; i++) {
      if (/^\s*-\s+/.test(lines[i])) at = i + 1
    }
    return at
  }
  /** bullet 行的首个页键（非 bullet / 目录链接 ⇒ null） */
  const bulletKey = (line) => {
    const m = /^\s*-\s*\[\[([^\]]+)\]\]/.exec(line)
    return m ? pageKeyOf(m[1]) : null
  }

  for (const [cat, keys] of toAdd) {
    const newLines = keys.map((k) => `- [[${k}]] — （lint 补行）`)
    const archiveIdx = lines.findIndex((l) => /^##\s+归档区/.test(l))
    const hIdx = lines.findIndex((l) => new RegExp(`^##\\s+${cat}\\s*$`).test(l))
    const catIdx = lines.findIndex((l) => /^##\s+分类索引/.test(l))
    let insertAt
    let block = newLines
    if (hIdx >= 0 && (archiveIdx < 0 || hIdx < archiveIdx)) {
      // ① 旧式独立 `## cat` 段 ⇒ 段内最后一个 bullet 后
      insertAt = afterLastBullet(hIdx + 1, sectionEnd(hIdx + 1))
    } else if (catIdx >= 0 && (archiveIdx < 0 || catIdx < archiveIdx)) {
      // ② 真实布局（templates/VAULT/07-INDEX.md）：`## 分类索引` 以 [[cat/]] 目录链接列分类。
      //    补行落该分类目录链接（及其后连续的同分类页行）之后，永远在归档区之前（M2）。
      const end = sectionEnd(catIdx + 1)
      let dirIdx = -1
      for (let i = catIdx + 1; i < end; i++) {
        const m = /^\s*-\s*\[\[([^\]]+)\]\]/.exec(lines[i])
        if (!m) continue
        if (normalizeTarget(m[1]).replace(/\.md$/, '').replace(/\/$/, '') === cat) { dirIdx = i; break }
      }
      if (dirIdx >= 0) {
        insertAt = dirIdx + 1
        while (insertAt < end && bulletKey(lines[insertAt])?.startsWith(`${cat}/`)) insertAt++
      } else {
        // ③ 分类索引段缺该分类目录链接 ⇒ 段末尾（仍在归档区之前）
        insertAt = afterLastBullet(catIdx + 1, end)
      }
    } else if (archiveIdx >= 0) {
      // ④ 无分类索引段但有归档区 ⇒ 归档区标题前新建段（绝不落归档区之后）
      insertAt = archiveIdx
      block = [`## ${cat}`, '', ...newLines, '']
    } else {
      // ⑤ 段缺且无归档区 ⇒ 文末新建（不动既有内容）
      while (lines.length && lines[lines.length - 1].trim() === '') lines.pop()
      insertAt = lines.length
      block = ['', `## ${cat}`, '', ...newLines]
    }
    lines.splice(insertAt, 0, ...block)
    out.added += keys.length
    out.addedKeys.push(...keys)
  }

  if (out.removed || out.added) {
    try { writeFileAtomicSync(file, lines.join(eol)) } catch { return out }
  }
  return out
}

/** 归档区表追加新归档页行（best-effort，只动归档区表，保留其余） */
function appendArchiveRows(vaultDir, keys, today) {
  const file = join(vaultDir, '07-INDEX.md')
  if (!existsSync(file)) return
  let text
  try { text = stripBom(readFileSync(file, 'utf8')) } catch { return }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const hIdx = lines.findIndex((l) => /^##\s+归档区/.test(l))
  if (hIdx < 0) return
  // 找归档区表的分隔行 |---|---|---|
  let sepIdx = -1
  for (let i = hIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break
    if (/^\|[\s-|]+\|$/.test(lines[i]) && lines[i].includes('-')) { sepIdx = i; break }
  }
  if (sepIdx < 0) return
  // 去掉占位行 | （暂无） | … |
  const rows = keys.map((k) => `| ${k} | ${today} | 3 |`)
  let insertAt = sepIdx + 1
  if (insertAt < lines.length && /（暂无）/.test(lines[insertAt])) {
    lines.splice(insertAt, 1, ...rows)
  } else {
    lines.splice(insertAt, 0, ...rows)
  }
  try { writeFileAtomicSync(file, lines.join(eol)) } catch { /* best-effort */ }
}

// ── SQLite FTS 修复（代码，best-effort）──────────────────────────────

/** FTS5 integrity-check；损坏则 rebuild（只重建索引，不动数据） */
function ftsRepair(store) {
  try {
    store.db.exec("INSERT INTO memory_fts(memory_fts, rank) VALUES('integrity-check', 1)")
    return { ok: true, rebuilt: false }
  } catch {
    try {
      store.db.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')")
      return { ok: true, rebuilt: true }
    } catch (err) {
      return { ok: false, error: String(err?.message ?? err) }
    }
  }
}

// ── 观察项：体积 / phase 状态 ────────────────────────────────────────

function volumeCheck(vaultDir, pages) {
  const out = { totalMB: 0, maxPageKB: 0, maxCategoryPages: 0, warnings: [] }
  let total = 0
  const catCount = {}
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.md')) {
        try { total += statSync(p).size } catch { /* ignore */ }
      }
    }
  }
  walk(vaultDir)
  for (const p of pages) {
    catCount[p.category] = (catCount[p.category] ?? 0) + 1
    try {
      const kb = statSync(p.file).size / 1024
      if (kb > out.maxPageKB) out.maxPageKB = kb
      if (kb > 30) out.warnings.push(`单页超 30KB：${p.key}（${kb.toFixed(1)}KB）`)
    } catch { /* ignore */ }
  }
  out.totalMB = total / (1024 * 1024)
  out.maxCategoryPages = Math.max(0, ...Object.values(catCount))
  if (out.totalMB > 30) out.warnings.push(`vault 总体积超 30MB（${out.totalMB.toFixed(2)}MB）`)
  for (const [cat, n] of Object.entries(catCount)) {
    if (n > 15) out.warnings.push(`单分类超 15 页：${cat}（${n}）`)
  }
  out.maxPageKB = Math.round(out.maxPageKB * 10) / 10
  out.totalMB = Math.round(out.totalMB * 100) / 100
  return out
}

/**
 * phase 状态观察项（lint.md item7；L3：报喜也报忧）。
 *
 * 输出形状固定含 `error` / `missingDefined` / `missingRuns`：
 *   - `error`：REGISTRY 不存在 / 读失败 / 结构不对（**读取失败**，不是"0 个定义也算齐全"）；
 *   - `missingDefined`：REGISTRY 里缺哪个**预期 phase 定义**（协议要求 4 个 phase 齐全）；
 *   - `missingRuns`：有定义但 phase-runs 里近期没有运行记录。
 * 三者任一非空，报告都不许写"（齐全）"（旧实现 registry 读失败返回 defined:0 仍报齐全）。
 */
function phaseStatusCheck(paths, stateDir) {
  const out = {
    defined: 0,
    expected: EXPECTED_PHASES.length,
    missingDefined: [],
    missingRuns: [],
    error: null,
  }
  const registry = paths?.registry
  if (!registry) {
    out.error = 'REGISTRY 路径未配置（无法核验 phase 定义）'
    return out
  }
  if (!existsSync(registry)) {
    out.error = `REGISTRY.json 不存在（${registry}）`
    return out
  }
  let registryPhases = []
  try {
    const reg = JSON.parse(stripBom(readFileSync(registry, 'utf8')))
    if (!Array.isArray(reg?.phases)) {
      out.error = 'REGISTRY.json 缺少 phases 数组（定义读取失败）'
      return out
    }
    registryPhases = reg.phases
    out.defined = registryPhases.length
  } catch (err) {
    out.error = `REGISTRY 读取/解析失败：${String(err?.message ?? err)}`
    return out
  }
  const definedNames = new Set(registryPhases.map((p) => p?.phase).filter(Boolean))
  for (const name of EXPECTED_PHASES) {
    if (!definedNames.has(name)) out.missingDefined.push(name)
  }
  let runs = []
  try {
    const r = JSON.parse(stripBom(readFileSync(join(stateDir, 'phase-runs.json'), 'utf8')))
    runs = Array.isArray(r?.runs) ? r.runs : []
  } catch { /* 无运行记录 */ }
  const ranPhases = new Set(runs.map((r) => r?.phase).filter(Boolean))
  for (const p of registryPhases) {
    if (p?.phase && !ranPhases.has(p.phase)) out.missingRuns.push(p.phase)
  }
  return out
}

/** phase 状态一行摘要（buildReport 用；任何缺失/失败都显式写出，不写"齐全"） */
function phaseStatusLine(ps) {
  if (!ps) return '未采集'
  const parts = [`定义 ${ps.defined}/${ps.expected ?? EXPECTED_PHASES.length} 个`]
  if (ps.error) parts.push(`读取失败：${ps.error}`)
  if (ps.missingDefined?.length) parts.push(`定义缺失 ${ps.missingDefined.length} 个（${ps.missingDefined.join('、')}）`)
  if (ps.missingRuns?.length) parts.push(`漂移 ${ps.missingRuns.length} 个（${ps.missingRuns.join('、')}）`)
  const complete = !ps.error && !(ps.missingDefined?.length) && !(ps.missingRuns?.length)
  return parts.join(' / ') + (complete ? '（齐全）' : '')
}

// ── 报告 / 08-LOGS ───────────────────────────────────────────────────

function buildReport(s, now, resultLine) {
  const imp = s.importance.min == null ? '—' : `${s.importance.min}→${s.importance.max}`
  const sqlite = s.sqlite.gated ? 'gated/skipped'
    : (s.sqlite.error ? `error: ${s.sqlite.error}` : `processed ${s.sqlite.processed} 条`)
  const fts = s.fts ? (s.fts.ok ? (s.fts.rebuilt ? 'rebuild' : 'ok') : `error: ${s.fts.error}`) : '—'
  const fixes = [
    `白名单改写 ${s.whitelistWrites} 页`,
    `索引删行 ${s.index.removed}${s.index.removedKeys.length ? `（${s.index.removedKeys.join('、')}）` : ''}`,
    `索引补行 ${s.index.added}${s.index.addedKeys.length ? `（${s.index.addedKeys.join('、')}）` : ''}`,
    `FTS ${fts}`,
  ]
  const review = s.pendingReview.length ? s.pendingReview.map((r) => `  - ${r}`).join('\n') : '  - （无）'
  const semanticNote = s.semantic.ran
    ? `语义对齐：冲突 ${s.semantic.conflicts.length} / 拒收 ${s.semantic.rejected.length}${s.semantic.error ? ` / error ${s.semantic.error}` : ''}`
    : `语义对齐：跳过（${s.semantic.reason ?? 'n/a'}）`
  return [
    `## [${localStamp(now)}] lint`,
    '',
    '### 对齐',
    `- Wiki 总数: ${s.wikiTotal}`,
    `- 14 天未更新: ${s.stale.length ? s.stale.join('、') : '（无）'}`,
    `- 体积: ${s.volume.totalMB}MB / 单页最大 ${s.volume.maxPageKB}KB / 单分类最多 ${s.volume.maxCategoryPages} 页`,
    `- Phase 状态: ${phaseStatusLine(s.phaseStatus)}`,
    `- 未实现观察项（L6）: ${(s.unimplemented ?? UNIMPLEMENTED_OBSERVATIONS).join(' / ')} —— C2 试点未迁，本报告不产出这些观察`,
    `- 时间戳偏移: 新增段带 +08:00（宿主内代码写，item7）`,
    `- 手改跳过: ${s.manualSkipped} 页`,
    '',
    '### 老化',
    `- 衰减页数: ${s.aged}（重要度变化：${imp}）`,
    `- 状态变化: active→dormant ${s.activeToDormant} / dormant→archived ${s.dormantToArchived}`,
    `- 遗忘阶段推进: ${s.stageAdvanced} 页`,
    `- 免删保护命中: ${s.protected} 页（重要度 ≥ 0.9）`,
    `- SQLite 事实老化: ${sqlite}`,
    '',
    '### 修复',
    `- 修复操作: ${fixes.join('；')}`,
    `- ${semanticNote}`,
    `- 待用户复查:`,
    review,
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

// ── 宿主侧挂载（照 mountDailySafetyNet 范式）──────────────────────────

/**
 * 挂载宿主内 lint runner（wiring 见 lib/index.js）。
 *
 * 触发：**phase 服务**在 lint 到期（cron 周日 22:30）且 lint 宿主内开关开时调 `run()`，
 * 不 spawn 子进程。开关由 wiring 用 `resolveInHost(phases,'lint')` 解析（W11：
 * `phases.lintInHost` 覆盖、缺省跟随 `phases.inHost`）。开机补偿由 phase 服务的首拍
 * duePhases 承担（与 headless 同），故**不另设 mount 定时器**，避免与调度器双跑
 * （lint 是周 cron，非 ingest 那种事件触发）。
 *
 * 开关**现读**（volatile）；裸 ctx.llm 仅供语义对齐，缺 llm 时确定性照跑。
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
 * @param {boolean} [opts.semanticAlign=true]
 * @param {number} [opts.maxAlignPages]
 * @returns {{run:(phase?:object,opts?:object)=>Promise<object>, dispose:()=>void}}
 */
export function mountLintInHost(scope, opts = {}) {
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
    semanticAlign = true,
    maxAlignPages = DEFAULT_MAX_ALIGN_PAGES,
  } = opts

  const run = async (phase, runOpts = {}) => {
    const trigger = phase?.phase ?? 'lint'
    if (isEnabled() !== true) {
      logFn('lint-inhost-skip', { trigger, reason: 'disabled' })
      return { skippedRun: true, reason: 'disabled' }
    }
    if (typeof canWrite === 'function' && !canWrite()) {
      logFn('lint-inhost-skip', { trigger, reason: 'instance-lock-not-owner' })
      return { skippedRun: true, reason: 'instance-lock-not-owner' }
    }
    // 裸 ctx.llm（无 agent 回合、不弹 session）；缺 llm ⇒ llmCall=null，确定性部分照跑
    const llmCall = scope?.llm
      ? makeFactLlmCall(scope, {
        getModel, getFallbackModels, timeoutMs, maxTokens, reasoningEffort,
        log: (event, data) => logFn(event, data),
        label: 'lint-inhost llm failed',
      })
      : null
    try {
      const summary = await runLintPipeline({
        paths,
        llmCall,
        now: runOpts.startedAt ?? now(),
        statePath,
        log: logFn,
        semanticAlign,
        maxAlignPages,
        force: runOpts.force === true,
      })
      logFn('lint-inhost-run', { trigger, ...summary })
      return summary
    } catch (err) {
      logFn('error', { where: 'lint-inhost', trigger, message: String(err?.message ?? err) })
      throw err   // 让 phase 服务审计记失败 + 退避（不冒泡到主对话：service 已 catch）
    }
  }

  return { run, dispose: () => {} }
}