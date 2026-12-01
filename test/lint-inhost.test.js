/**
 * C2 lint 宿主内管线单测（2026-11-29 试点）。
 *
 * 覆盖验收要求：
 *   1. 确定性老化（§8 衰减 half_life/exp、§9 TTL、§10 三阶段遗忘）数学正确；
 *   2. 白名单字段改写：只改 5 个字段，其余字节（断言/来源/基因/主题/手改/正文）原样保留；
 *   3. 手改优先：手改:true 跳过全部老化；
 *   4. SQLite decay（store.decayBatch）+ 闸门（fact-memory.enabled）+ FTS 修复；
 *   5. 语义对齐 LLM 结构化输出经 schema 校验（防编造路径/非法 kind/坏 JSON 拒收），代码只落报告；
 *   6. 幂等：同日重跑跳过（日期级 state）；force 绕过；
 *   7. 索引对齐 delta（删缺失行/补未列页，保留用户手写）；
 *   8. 报告/08-LOGS/last-lint.json 带 +08:00（item7）；
 *   9. inHost=false ⇒ 仍 headless（回退）；inHost=true + runner ⇒ 宿主内不 spawn；runner reject ⇒ 审计失败+退避；
 *  10. 干跑论证：宿主内写 VAULT 经 node:fs（临时目录模拟 dataRoot），不经 grantWrite/sandbox 传播；
 *  11. 不弹 session：裸 scope.llm（无 agents/schedule），管线照跑。
 *
 * LLM 一律 mock；SQLite 用真库（临时目录）；写操作只落 mkdtemp，绝不碰活目录。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  runLintPipeline, mountLintInHost, alignIndex,
  parseFrontmatter, readPageFields, applyWhitelistFields,
  ageWikiPage, HALF_LIFE,
  buildAlignPrompt, parseAlignJson,
} from '../lib/lint/index.js'
import { openMemoryStore } from '../lib/memory/store.js'
import { mountPhaseService, detectInterrupted } from '../lib/phases/service.js'
import { readRuns } from '../lib/phases/audit.js'
import { readPhaseState, duePhases } from '../lib/phases/schedule.js'
import { localDate } from '../lib/core/time.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

// ── 夹具 ─────────────────────────────────────────────────────────────

/** 固定一个 +08:00 的 now（宿主 TZ 无关：日期运算走 UTC 容器） */
const NOW = new Date('2026-11-29T22:30:00+08:00')
const TODAY = localDate(NOW)

/** 日期平移（YYYY-MM-DD ± 天，纯日历，TZ 无关） */
function shiftDate(dateStr, deltaDays) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10)
}

/** 临时实例：VAULT 五分类 + state + memoryDb + registry（全在 mkdtemp，模拟 dataRoot≠workspace） */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'lint-inhost-'))
  const vault = join(dir, 'VAULT')
  const state = join(dir, 'RUNTIME', 'state')
  for (const c of ['01-IDENTITY', '02-USER', '03-RELATIONSHIP', '04-INSIGHTS', '05-PROJECTS']) {
    mkdirSync(join(vault, c), { recursive: true })
  }
  mkdirSync(state, { recursive: true })
  const paths = {
    vault,
    state,
    memoryDb: join(dir, 'RUNTIME', 'memory', 'memory.db'),
    registry: join(dir, 'REGISTRY.json'),
  }
  // 临时 REGISTRY（4 phase 定义齐全，供 phase 状态观察项）
  writeFileSync(paths.registry, JSON.stringify({
    phases: [{ phase: 'ingest' }, { phase: 'wiki' }, { phase: 'lint' }, { phase: 'reflect' }],
  }), 'utf8')
  return { dir, vault, state, paths }
}

/** 渲染 frontmatter（数组按块/内联），拼正文 */
function renderPage(fm, body = '# 标题\n\n正文不动（lint 永不改正文）。\n') {
  const lines = ['---']
  for (const [k, v] of Object.entries(fm)) {
    if (Array.isArray(v)) {
      if (v.length === 0) { lines.push(`${k}: []`); continue }
      lines.push(`${k}:`)
      for (const item of v) lines.push(`  - ${item}`)
    } else {
      lines.push(`${k}: ${v}`)
    }
  }
  lines.push('---', '')
  return lines.join('\n') + body
}

/** 默认知识页 frontmatter（02-USER，importance 0.8，强化次数 4，今天强化） */
function baseFm(over = {}) {
  return {
    类型: 'wiki', 分类: '02-USER', 主题: '测试页', 状态: 'active', 重要度: 0.8,
    创建: TODAY, 更新: TODAY, 最后强化: TODAY, 强化次数: 4, 生存天数: 365,
    遗忘阶段: 0, 基因: [], 断言: ['用户喜欢反套路黑暗流网文', '用户早上七点起床'],
    来源: ['[[RAW/conversations/2026-11-01]]'],
    ...over,
  }
}

function writePage(vault, cat, name, fm, body) {
  const file = join(vault, cat, `${name}.md`)
  writeFileSync(file, renderPage(fm, body), 'utf8')
  return file
}

/** mock llmCall：记录 prompt，按 responder 回包 */
function makeLlm(responder) {
  const prompts = []
  const fn = async (prompt) => {
    prompts.push(prompt)
    return typeof responder === 'function' ? responder(prompts.length, prompt) : responder
  }
  fn.prompts = prompts
  return fn
}

/** scope 双打：只有 llm.stream（块优先），无 agents/schedule ⇒ 证明不弹 session */
function makeScope(reply) {
  const state = { calls: 0 }
  return {
    state,
    llm: {
      stream() {
        state.calls++
        return (async function* () {
          yield { type: 'block-end', block: { type: 'text', text: reply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
  }
}

/** 另开连接读库 */
function readRows(paths) {
  const store = openMemoryStore(paths.memoryDb)
  try { return store.list() } finally { store.close() }
}

const fmOf = (file) => parseFrontmatter(readFileSync(file, 'utf8'))
const fieldsOf = (file) => {
  const p = fmOf(file)
  return readPageFields(p.fields, '')
}

// ── 1. 确定性老化：§8 衰减数学 ───────────────────────────────────────

test('C2 lint: §8 衰减 exp(-days/half_life) + 地板 0.05 + 强化次数折半（确定性，不用 LLM）', async () => {
  const { dir, vault, paths } = setup()
  try {
    // 02-USER half_life=90；最后强化 90 天前 ⇒ factor=exp(-1)≈0.3679；0.8×0.3679≈0.294
    const file = writePage(vault, '02-USER', '衰减页', baseFm({ 最后强化: shiftDate(TODAY, -90), 重要度: 0.8, 强化次数: 4 }))
    const llm = makeLlm('{"conflicts":[]}')
    const s = await runLintPipeline({ paths, llmCall: llm, now: NOW, semanticAlign: false })
    assert.equal(s.skippedRun, undefined)
    assert.equal(s.aged, 1)
    const f = fieldsOf(file)
    const expected = Math.round(0.8 * Math.exp(-90 / HALF_LIFE['02-USER']) * 1000) / 1000
    assert.equal(f.importance, expected, `重要度应=0.8×exp(-1) round3=${expected}`)
    assert.equal(f.reinforcedCount, 2, '强化次数 floor(4×0.5)=2')
    assert.equal(f.status, 'active', 'TTL 剩余>0 ⇒ 仍 active')
    assert.equal(llm.prompts.length, 0, '确定性老化不调 LLM')
    // 地板：importance 极低 + 极老 ⇒ 不低于 0.05
    const file2 = writePage(vault, '04-INSIGHTS', '地板页', baseFm({ 分类: '04-INSIGHTS', 最后强化: shiftDate(TODAY, -3650), 重要度: 0.06, 强化次数: 0 }))
    await runLintPipeline({ paths, llmCall: llm, now: NOW, semanticAlign: false, force: true })
    assert.equal(fieldsOf(file2).importance, 0.05, '衰减地板 0.05')
  } finally { cleanup(dir) }
})

// ── 2. §9 TTL 到期降级 ───────────────────────────────────────────────

test('C2 lint: §9 TTL 到期 + 重要度<0.3 ⇒ dormant，进入遗忘阶段 1（遗忘起始=今天）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '05-PROJECTS', 'TTL页', baseFm({
      分类: '05-PROJECTS', 生存天数: 10, 更新: shiftDate(TODAY, -20), 最后强化: TODAY, 重要度: 0.2, 强化次数: 0,
    }))
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    const f = fieldsOf(file)
    assert.equal(f.status, 'dormant')
    assert.equal(f.forgetStage, 1)
    assert.equal(f.forgetSince, TODAY)
    assert.equal(s.activeToDormant, 1)
    assert.equal(s.stageAdvanced, 1)
  } finally { cleanup(dir) }
})

test('C2 lint: §9 重要度≥0.3 即使 TTL 到期仍 active（重要内容不过期）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '重要页', baseFm({
      生存天数: 10, 更新: shiftDate(TODAY, -20), 最后强化: TODAY, 重要度: 0.5, 强化次数: 0,
    }))
    await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(fieldsOf(file).status, 'active')
  } finally { cleanup(dir) }
})

// ── 3. §10 三阶段遗忘 ────────────────────────────────────────────────

test('C2 lint: §10 dormant 阶段1→2（≥7天）、阶段2→3+archived（≥14天），不物理删除', async () => {
  const { dir, vault, paths } = setup()
  try {
    const f1 = writePage(vault, '04-INSIGHTS', '观察一期', baseFm({
      分类: '04-INSIGHTS', 状态: 'dormant', 遗忘阶段: 1, 遗忘起始: shiftDate(TODAY, -8),
      生存天数: 10, 更新: shiftDate(TODAY, -40), 最后强化: TODAY, 重要度: 0.1, 强化次数: 0,
    }))
    const f2 = writePage(vault, '04-INSIGHTS', '观察二期', baseFm({
      分类: '04-INSIGHTS', 状态: 'dormant', 遗忘阶段: 2, 遗忘起始: shiftDate(TODAY, -15),
      生存天数: 10, 更新: shiftDate(TODAY, -40), 最后强化: TODAY, 重要度: 0.1, 强化次数: 0,
    }))
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(fieldsOf(f1).forgetStage, 2)
    assert.equal(fieldsOf(f1).status, 'dormant')
    assert.equal(fieldsOf(f2).forgetStage, 3)
    assert.equal(fieldsOf(f2).status, 'archived')
    assert.equal(s.dormantToArchived, 1)
    assert.ok(existsSync(f2), 'archived 不物理删除（文件仍在）')
    assert.deepEqual(s.archived, ['04-INSIGHTS/观察二期'])
  } finally { cleanup(dir) }
})

// ── 4. 手改优先 + 白名单保字节 ───────────────────────────────────────

test('C2 lint: 手改:true 跳过全部老化（文件字节不动）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '手改页', baseFm({ 手改: true, 最后强化: shiftDate(TODAY, -200), 重要度: 0.8 }))
    const before = readFileSync(file, 'utf8')
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(readFileSync(file, 'utf8'), before, '手改页一个字节都不动')
    assert.equal(s.manualSkipped, 1)
    assert.equal(s.whitelistWrites, 0)
  } finally { cleanup(dir) }
})

test('C2 lint: 白名单改写只动 5 字段，断言/来源/基因/主题/正文原样保留', async () => {
  const { dir, vault, paths } = setup()
  try {
    const fm = baseFm({ 最后强化: shiftDate(TODAY, -90), 重要度: 0.8, 强化次数: 4 })
    const body = '# 标题\n\n用户手写正文，含 [[双链]] 与补充说明。\n'
    const file = writePage(vault, '02-USER', '保字节页', fm, body)
    const beforeRaw = readFileSync(file, 'utf8')
    const before = fmOf(file)
    await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    const afterRaw = readFileSync(file, 'utf8')
    const after = fmOf(file)
    // 非白名单字段 raw 逐字不变
    for (const key of ['类型', '分类', '主题', '创建', '更新', '最后强化', '生存天数', '基因', '断言', '来源']) {
      assert.deepEqual(after.fields[key]?.value, before.fields[key]?.value, `字段 ${key} 不该被改`)
    }
    // **字节级**保证：非白名单的原始行（含带引号的来源项）逐字仍在输出里
    for (const line of beforeRaw.split(/\r?\n/)) {
      if (/^\s*(重要度|强化次数|状态|遗忘阶段|遗忘起始)\s*:/.test(line)) continue  // 白名单行允许变
      if (line.trim() === '') continue
      assert.ok(afterRaw.includes(line), `非白名单行应逐字保留：${line}`)
    }
    // 正文逐字不变
    assert.equal(after.body, before.body, '正文永不改')
    // 白名单字段确实变了
    assert.notEqual(after.fields['重要度'].value, before.fields['重要度'].value)
    assert.equal(after.fields['强化次数'].value, '2')
  } finally { cleanup(dir) }
})

test('C2 lint: applyWhitelistFields 保留带引号来源项与内联基因（字节级，非 YAML 往返）', () => {
  const text = ['---', '类型: wiki', '重要度: 0.8', '强化次数: 4', '断言:', '  - 用户喜欢X',
    '来源:', '  - "[[RAW/conversations/2026-11-01]]"', '基因: ["#gene:a"]', '---', '', '正文'].join('\n')
  const { text: out } = applyWhitelistFields(text, { 重要度: 0.294, 强化次数: 2, 状态: 'active', 遗忘阶段: 0 })
  assert.ok(out.includes('  - "[[RAW/conversations/2026-11-01]]"'), '带引号来源项逐字保留')
  assert.ok(out.includes('基因: ["#gene:a"]'), '内联基因逐字保留')
  assert.ok(out.includes('  - 用户喜欢X'), '断言项逐字保留')
  assert.ok(out.includes('重要度: 0.294') && out.includes('强化次数: 2'))
})

test('C2 lint: applyWhitelistFields 硬挡非白名单键（即使传进来也不动）', () => {
  const text = renderPage(baseFm())
  const { text: out, changed } = applyWhitelistFields(text, { 断言: ['被篡改'], 来源: ['x'], 主题: ' hacked', 重要度: 0.3 })
  assert.equal(changed, true)
  const f = parseFrontmatter(out).fields
  assert.deepEqual(f['断言'].value, ['用户喜欢反套路黑暗流网文', '用户早上七点起床'], '断言不许动')
  assert.deepEqual(f['来源'].value, ['[[RAW/conversations/2026-11-01]]'], '来源不许动')
  assert.equal(f['主题'].value, '测试页', '主题不许动')
  assert.equal(f['重要度'].value, '0.3', '白名单重要度可改')
})

// ── 5. SQLite decay + 闸门 + FTS ─────────────────────────────────────

test('C2 lint: SQLite decay（decayBatch）推进遗忘+折半 recall_count；闸门关⇒gated', async () => {
  const { dir, state, paths } = setup()
  try {
    // 建库 + 一条低重要度、老、recall_count=4 的非 pinned 记忆
    const store = openMemoryStore(paths.memoryDb)
    const old = shiftDate(TODAY, -100)
    const id = store.insert({
      subject: '用户', predicate: 'p1', object: 'o1', type: 'episode',
      source_ref: 'RAW/conversations/2026-08-01', quote: '原话', importance: 0.1,
    }, Date.parse(`${old}T00:00:00Z`))
    store.db.prepare('UPDATE memory_gist SET recall_count=4, created_at=? WHERE id=?').run(`${old}T00:00:00.000Z`, id)
    store.close()

    // 闸门关（无 fact-memory.enabled）⇒ gated，不碰库
    const gated = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(gated.sqlite.gated, true)

    // 开闸门 ⇒ decayBatch 跑
    writeFileSync(join(state, 'fact-memory.enabled'), new Date().toISOString(), 'utf8')
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false, force: true })
    assert.equal(s.sqlite.gated, false)
    assert.equal(s.sqlite.processed, 1)
    assert.ok(s.fts && s.fts.ok, 'FTS integrity-check/rebuild 应 ok')
    const rows = readRows(paths)
    assert.equal(rows[0].recall_count, 2, 'recall_count floor(4×0.5)=2')
    assert.equal(rows[0].status, 'dormant', 'R=0.1×exp(-100/30)<0.3 ⇒ dormant')
    assert.equal(rows[0].forget_stage, 1)
  } finally { cleanup(dir) }
})

// ── 6. 语义对齐 LLM 结构化输出 + schema 校验 ─────────────────────────

test('C2 lint: 语义对齐 LLM 输出经 schema 校验，代码只落报告（不改正文）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '语义页', baseFm({ 最后强化: TODAY }))
    const bodyBefore = fmOf(file).body
    const reply = JSON.stringify({
      conflicts: [{ pages: ['02-USER/语义页.md'], kind: 'stale', reason: '断言可能过时', suggestion: '人工复核' }],
    })
    const llm = makeLlm(reply)
    const s = await runLintPipeline({ paths, llmCall: llm, now: NOW, semanticAlign: true })
    assert.equal(s.semantic.ran, true)
    assert.equal(s.semantic.conflicts.length, 1)
    assert.equal(s.semantic.conflicts[0].kind, 'stale')
    assert.ok(s.pendingReview.some((r) => r.includes('断言可能过时')), '冲突结论应进待复查报告')
    assert.equal(llm.prompts.length, 1)
    assert.ok(llm.prompts[0].includes('02-USER/语义页.md'), 'prompt 应含候选页路径')
    assert.equal(fmOf(file).body, bodyBefore, '语义判断不改正文')
  } finally { cleanup(dir) }
})

test('C2 lint: parseAlignJson 防编造路径 / 非法 kind / 坏 JSON 拒收', () => {
  const valid = new Set(['02-USER/a.md', '02-USER/b.md'])
  // 编造路径
  const fab = parseAlignJson(JSON.stringify({ conflicts: [{ pages: ['02-USER/不存在.md'], kind: 'conflict', reason: 'x' }] }), valid)
  assert.equal(fab.conflicts.length, 0)
  assert.ok(fab.rejected.some((r) => /编造/.test(r.reason)))
  // 非法 kind
  const badKind = parseAlignJson(JSON.stringify({ conflicts: [{ pages: ['02-USER/a.md'], kind: 'merge', reason: 'x' }] }), valid)
  assert.equal(badKind.conflicts.length, 0)
  assert.ok(badKind.rejected.some((r) => /kind/.test(r.reason)))
  // 坏 JSON
  const badJson = parseAlignJson('这不是 JSON', valid)
  assert.equal(badJson.conflicts.length, 0)
  assert.ok(badJson.rejected.length > 0)
  // 合法（含围栏 + prose）
  const ok = parseAlignJson('前言\n```json\n{"conflicts":[{"pages":["02-USER/a.md","02-USER/b.md"],"kind":"duplicate","reason":"重复"}]}\n```\n后语', valid)
  assert.equal(ok.conflicts.length, 1)
  assert.equal(ok.conflicts[0].kind, 'duplicate')
  // 空发现
  assert.deepEqual(parseAlignJson('{"conflicts":[]}', valid).conflicts, [])
})

test('C2 lint: 缺 llmCall ⇒ 语义步跳过，确定性部分照跑（lint 几乎纯代码）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '无LLM页', baseFm({ 最后强化: shiftDate(TODAY, -90) }))
    const s = await runLintPipeline({ paths, llmCall: null, now: NOW })
    assert.equal(s.semantic.ran, false)
    assert.equal(s.aged, 1, '无 LLM 仍确定性老化')
    assert.ok(fieldsOf(file).importance < 0.8)
  } finally { cleanup(dir) }
})

// ── 7. 幂等 ──────────────────────────────────────────────────────────

test('C2 lint: 同日重跑跳过（日期级幂等）；force 绕过；跨日再跑', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '幂等页', baseFm({ 最后强化: shiftDate(TODAY, -90), 强化次数: 8 }))
    const first = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(first.whitelistWrites, 1)
    const afterFirst = readFileSync(file, 'utf8')
    // 同日重跑 ⇒ 跳过，文件不动（不会二次折半强化次数）
    const second = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(second.skippedRun, true)
    assert.equal(second.reason, 'already-today')
    assert.equal(readFileSync(file, 'utf8'), afterFirst, '同日重跑不改文件')
    assert.equal(fieldsOf(file).reinforcedCount, 4, '强化次数只折半一次（8→4），不二次折半')
    // force 绕过幂等
    const forced = await runLintPipeline({ paths, now: NOW, semanticAlign: false, force: true })
    assert.equal(forced.skippedRun, undefined)
    // 跨日（下一周）再跑 ⇒ 处理
    const nextWeek = new Date(NOW.getTime() + 7 * 86_400_000)
    const third = await runLintPipeline({ paths, now: nextWeek, semanticAlign: false })
    assert.equal(third.skippedRun, undefined)
    assert.equal(third.today, localDate(nextWeek))
  } finally { cleanup(dir) }
})

// ── 8. 索引对齐 delta ────────────────────────────────────────────────

test('C2 lint: 07-INDEX 删缺失行 + 补未列页，保留用户手写说明', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '已列页', baseFm({ 最后强化: TODAY }))
    writePage(vault, '02-USER', '未列页', baseFm({ 最后强化: TODAY }))
    const index = [
      '# 07-INDEX', '',
      '## 02-USER', '',
      '- [[02-USER/已列页]] — 用户手写说明（必须保留）',
      '- [[02-USER/已删页]] — 文件不存在（该删）',
      '',
      '## 主题热度', '', '| 主题 | 本周 |', '|---|---|',
    ].join('\n')
    writeFileSync(join(vault, '07-INDEX.md'), index, 'utf8')
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(s.index.removed, 1)
    assert.deepEqual(s.index.removedKeys, ['02-USER/已删页'])
    assert.equal(s.index.added, 1)
    assert.deepEqual(s.index.addedKeys, ['02-USER/未列页'])
    const after = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
    assert.ok(after.includes('用户手写说明（必须保留）'), '用户手写说明保留')
    assert.ok(!after.includes('已删页'), '缺失文件行已删')
    assert.ok(after.includes('[[02-USER/未列页]]'), '未列页已补')
    assert.ok(after.includes('## 主题热度'), '其它段不动')
  } finally { cleanup(dir) }
})

// ── 9. 报告 / 08-LOGS / last-lint.json 时间基（item7）─────────────────

test('C2 lint: 08-LOGS 段标题带 +08:00；last-lint.json lastRun 带偏移（不写裸 Z）', async () => {
  const { dir, vault, state, paths } = setup()
  try {
    writePage(vault, '02-USER', '报告页', baseFm({ 最后强化: TODAY }))
    await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    const logs = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.ok(/## \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\+08:00\] lint/.test(logs), `段标题应带 +08:00：${logs.slice(0, 80)}`)
    assert.ok(logs.includes('### 老化') && logs.includes('### 对齐') && logs.includes('### 修复'))
    const last = JSON.parse(readFileSync(join(state, 'last-lint.json'), 'utf8'))
    assert.equal(last.phase, 'lint')
    assert.equal(last.inHost, true)
    assert.ok(/T\d{2}:\d{2}:\d{2}\+08:00$/.test(last.lastRun), `lastRun 应带 +08:00：${last.lastRun}`)
    assert.ok(!last.lastRun.endsWith('Z'), '不写裸 Z')
  } finally { cleanup(dir) }
})

// ── 10. 干跑论证：宿主内写不经 grantWrite/sandbox 传播 ───────────────

test('C2 干跑: 宿主内写 VAULT 经 node:fs（临时目录模拟 dataRoot），源码不经 grantWrite/sandbox', async () => {
  const { dir, vault, paths } = setup()
  try {
    // 深层嵌套临时目录（模拟 dataRoot≠workspace 根，headless 子进程在此会被沙箱挡）
    const deep = join(dir, 'a', 'b', 'c', 'VAULT', '02-USER')
    mkdirSync(deep, { recursive: true })
    const deepPaths = { ...paths, vault: join(dir, 'a', 'b', 'c', 'VAULT') }
    const file = join(deep, '深页.md')
    writeFileSync(file, renderPage(baseFm({ 最后强化: shiftDate(TODAY, -90) })), 'utf8')
    const s = await runLintPipeline({ paths: deepPaths, now: NOW, semanticAlign: false })
    assert.equal(s.whitelistWrites, 1, '宿主进程在临时深层目录写 VAULT 成功（无 grant 传播）')
    assert.ok(fieldsOf(file).importance < 0.8)
    // 静态论证：管线只 import node:fs/path + 本域/core/根共享/memory facade，
    // 不 import 任何 DSH 沙箱模块、不调 grantWrite（注释里提到 bug 名不算调用）。
    const src = readFileSync(join(PKG_ROOT, 'lib', 'lint', 'pipeline.js'), 'utf8')
    assert.ok(src.includes("from 'node:fs'"), '用 node:fs 直接写')
    const importSpecs = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    assert.ok(!importSpecs.some((s) => /sandbox|grant|permission/i.test(s)), '不 import 沙箱/grant 模块')
    assert.ok(!/grantWrite\s*\(|\.grant\s*\(|sandboxPolicy|resolvePhaseCwd/.test(src), '不调 grantWrite/沙箱 API')
  } finally { cleanup(dir) }
})

// ── 11. 不弹 session：裸 scope.llm，无 agents/schedule ───────────────

test('C2 lint: mountLintInHost 用裸 scope.llm（无 agents/schedule）⇒ 不弹 session', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '会话页', baseFm({ 最后强化: TODAY }))
    const reply = JSON.stringify({ conflicts: [{ pages: ['02-USER/会话页.md'], kind: 'stale', reason: 'r' }] })
    const scope = makeScope(reply)   // 只有 llm，没有 agents/schedule/session
    const events = []
    const hook = mountLintInHost(scope, {
      paths,
      isEnabled: () => true,
      getModel: () => ({ provider: 'deepseek-test', model: 'm' }),
      log: (e, d) => events.push({ e, ...d }),
    })
    const s = await hook.run({ phase: 'lint' }, { startedAt: NOW })
    assert.equal(s.skippedRun, undefined)
    assert.equal(scope.state.calls, 1, '只调裸 llm.stream 一次（语义对齐）')
    assert.equal(s.semantic.ran, true)
    assert.ok(events.some((x) => x.e === 'lint-inhost-run'))
    hook.dispose()
  } finally { cleanup(dir) }
})

test('C2 lint: mountLintInHost 开关关 / 非锁持有 ⇒ 跳过（不跑、不调 LLM）', async () => {
  const { dir, paths } = setup()
  try {
    const scope = makeScope('{"conflicts":[]}')
    const off = mountLintInHost(scope, { paths, isEnabled: () => false })
    const r1 = await off.run({ phase: 'lint' }, { startedAt: NOW })
    assert.equal(r1.skippedRun, true)
    assert.equal(r1.reason, 'disabled')
    assert.equal(scope.state.calls, 0)
    const notOwner = mountLintInHost(scope, { paths, isEnabled: () => true, canWrite: () => false })
    const r2 = await notOwner.run({ phase: 'lint' }, { startedAt: NOW })
    assert.equal(r2.reason, 'instance-lock-not-owner')
    assert.equal(scope.state.calls, 0)
    off.dispose(); notOwner.dispose()
  } finally { cleanup(dir) }
})

// ── 12. phase 服务路由：inHost=false⇒headless；true⇒宿主内不 spawn ───

/** 假 dshBin 跑真实 headless（回退路径），与 phase-audit-fields 同款 */
async function runFakeHeadlessLint({ root, state, hooks }) {
  const dshBin = join(root, 'fake-dsh.js')
  writeFileSync(dshBin, "console.log('Lint done · headless'); process.exit(0)", 'utf8')
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const cfg = {
    statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin,
    list: [{ phase: 'lint', cron: '0 4 * * *', task: 'lint 任务' }],
  }
  const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, logPath, {
    canWrite: () => gate, ...hooks,
  })
  try {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const runs = readRuns(state, 5)
      if (runs.length) return runs[0]
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('超时：无审计记录')
  } finally { gate = false; dispose() }
}

test('C2 路由: inHost 关（无 runner）⇒ lint 仍 headless spawn（回退保留）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-route-off-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  try {
    const run = await runFakeHeadlessLint({ root: dir, state, hooks: {} })
    assert.equal(run.exitCode, 0)
    assert.equal(run.ok, true)
    assert.ok(!run.inHost, '回退路径不是 in-host')
  } finally { cleanup(dir) }
})

test('C2 路由: inHost 关（有 runner 但 enabled=false）⇒ 仍 headless', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-route-disabled-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  try {
    let called = false
    const run = await runFakeHeadlessLint({
      root: dir, state,
      hooks: { lintInHostEnabled: () => false, runLintInHost: async () => { called = true; return {} } },
    })
    assert.equal(run.exitCode, 0)
    assert.ok(!run.inHost)
    assert.equal(called, false, 'enabled=false 不该调 in-host runner')
  } finally { cleanup(dir) }
})

test('C2 路由: inHost 开 + runner ⇒ 宿主内执行，不 spawn，审计 inHost:true + summary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-route-on-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  let spawned = false
  try {
    const cfg = {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath,
      dshBin: join(dir, 'nonexistent-dsh.js'),   // 不存在 ⇒ 若走 headless 会 spawn 失败
      list: [{ phase: 'lint', cron: '0 4 * * *', task: 'lint 任务' }],
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, logPath, {
      canWrite: () => gate,
      lintInHostEnabled: () => true,
      runLintInHost: async (phase, opts) => {
        spawned = true
        assert.equal(phase.phase, 'lint')
        assert.ok(opts.startedAt instanceof Date)
        return { aged: 3, whitelistWrites: 3, sqlite: { processed: 2 } }
      },
    })
    try {
      const deadline = Date.now() + 10_000
      let run = null
      while (Date.now() < deadline) {
        const runs = readRuns(state, 5)
        if (runs.length) { run = runs[0]; break }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(run, '应有审计记录')
      assert.equal(run.inHost, true)
      assert.equal(run.ok, true)
      assert.equal(run.exitCode, 0)
      assert.equal(run.summary.aged, 3)
      assert.equal(spawned, true, 'in-host runner 被调')
      // 调度状态 markRan（lastRunAt 刷新）
      const st = readPhaseState(state)
      assert.ok(st.phases.lint?.lastRunAt, 'in-host 成功应 markRan')
      assert.ok(!existsSync(join(state, 'phase-current.json')), '在途记录应清')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }
})

test('C2 路由: in-host runner reject ⇒ 审计 ok=false + 退避（markFailed），不冒泡', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-route-fail-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  try {
    const cfg = {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath,
      list: [{ phase: 'lint', cron: '0 4 * * *', task: 'lint 任务' }],
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, logPath, {
      canWrite: () => gate,
      lintInHostEnabled: () => true,
      runLintInHost: async () => { throw new Error('in-host boom') },
    })
    try {
      const deadline = Date.now() + 10_000
      let run = null
      while (Date.now() < deadline) {
        const runs = readRuns(state, 5)
        if (runs.length) { run = runs[0]; break }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(run)
      assert.equal(run.inHost, true)
      assert.equal(run.ok, false)
      assert.equal(run.exitCode, -1)
      assert.match(run.error, /in-host boom/)
      const st = readPhaseState(state)
      assert.equal(st.phases.lint?.failCount, 1, '失败应 markFailed 触发退避')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }
})

// ── 13. 优雅降级：缺路径 / 无 vault ──────────────────────────────────

test('C2 lint: 无 vault 目录 / 缺路径 ⇒ 安静跳过（不抛、不建库）', async () => {
  const { dir, paths } = setup()
  try {
    rmSync(paths.vault, { recursive: true, force: true })
    const s = await runLintPipeline({ paths, now: NOW })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'vault-missing')
    const s2 = await runLintPipeline({ paths: {}, now: NOW })
    assert.equal(s2.reason, 'missing-paths')
  } finally { cleanup(dir) }
})

// ── 14. M1-M4 回归（独立审计实证的中危确定性 bug）─────────────────────

test('C2 lint M1: archived 页冻结不回退 dormant；回 active 清遗忘阶段/起始', async () => {
  const { dir, vault, paths } = setup()
  try {
    // dormant 阶段2 + 遗忘起始 15 天前 + TTL 到期 + 低重要度 ⇒ 本轮 archived
    const file = writePage(vault, '04-INSIGHTS', '归档页', baseFm({
      分类: '04-INSIGHTS', 状态: 'dormant', 遗忘阶段: 2, 遗忘起始: shiftDate(TODAY, -15),
      生存天数: 10, 更新: shiftDate(TODAY, -40), 最后强化: shiftDate(TODAY, -40), 重要度: 0.1, 强化次数: 0,
    }))
    const s1 = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(s1.dormantToArchived, 1)
    assert.equal(fieldsOf(file).status, 'archived')
    assert.equal(fieldsOf(file).forgetStage, 3)
    const frozen = readFileSync(file, 'utf8')
    // 下一轮（force 绕过日期幂等）：archived 不被 §9 写回 dormant（对照 decayBatch WHERE status!='archived'）
    const s2 = await runLintPipeline({ paths, now: NOW, semanticAlign: false, force: true })
    assert.equal(fieldsOf(file).status, 'archived', 'archived 页下轮仍 archived，不被写回 dormant')
    assert.equal(fieldsOf(file).forgetStage, 3, '阶段 3 保持')
    assert.equal(readFileSync(file, 'utf8'), frozen, 'archived 页冻结：字节不动')
    assert.equal(s2.dormantToArchived, 0)
    assert.equal(s2.aged, 0)
    // 回 active（TTL 剩余>0 / 重要度≥0.3）⇒ 清遗忘阶段/起始（对照 dynamics.ageMemory 回 active 重置）
    const r = ageWikiPage({
      category: '02-USER', status: 'dormant', forgetStage: 2, forgetSince: shiftDate(TODAY, -3), forgetSincePresent: true,
      importance: 0.8, reinforcedCount: 2, ttlDays: 365, updated: TODAY, created: TODAY, lastReinforced: TODAY,
    }, '02-USER', TODAY)
    assert.equal(r.changes['状态'], 'active')
    assert.equal(r.changes['遗忘阶段'], 0, '回 active 清遗忘阶段')
    assert.equal(r.changes['遗忘起始'], null, '回 active 清遗忘起始')
  } finally { cleanup(dir) }
})

test('C2 lint M2: 真实 07-INDEX 布局（分类索引目录链接）补行落归档区之前的正确分类位置', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '未列页甲', baseFm({ 最后强化: TODAY }))
    writePage(vault, '04-INSIGHTS', '未列页乙', baseFm({ 分类: '04-INSIGHTS', 最后强化: TODAY }))
    // 夹具 = 真实模板布局（## 分类索引 / ## 主题热度 / ## 归档区，分类以 [[cat/]] 目录链接列）
    const template = readFileSync(join(PKG_ROOT, 'templates', 'VAULT', '07-INDEX.md'), 'utf8')
    writeFileSync(join(vault, '07-INDEX.md'), template, 'utf8')
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.equal(s.index.added, 2)
    const after = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
    const lines = after.split(/\r?\n/)
    const idx = (pred) => lines.findIndex(pred)
    const iUserDir = idx((l) => l.includes('[[02-USER/]]'))
    const iUserAdd = idx((l) => l.includes('[[02-USER/未列页甲]]'))
    const iRelDir = idx((l) => l.includes('[[03-RELATIONSHIP/]]'))
    const iInsDir = idx((l) => l.includes('[[04-INSIGHTS/]]'))
    const iInsAdd = idx((l) => l.includes('[[04-INSIGHTS/未列页乙]]'))
    const iProjDir = idx((l) => l.includes('[[05-PROJECTS/]]'))
    const iHeat = idx((l) => /^##\s+主题热度/.test(l))
    const iArchive = idx((l) => /^##\s+归档区/.test(l))
    assert.ok(iUserDir >= 0 && iUserAdd > iUserDir && iUserAdd < iRelDir, '02-USER 补行应在本分类目录链接后、下一分类前')
    assert.ok(iInsDir >= 0 && iInsAdd > iInsDir && iInsAdd < iProjDir, '04-INSIGHTS 补行应在本分类目录链接后、下一分类前')
    assert.ok(iUserAdd < iHeat && iInsAdd < iHeat, '补行在主题热度之前')
    assert.ok(iHeat >= 0 && iArchive >= 0 && iHeat < iArchive, '真实布局保持：主题热度在归档区之前')
    assert.ok(!/^##\s+02-USER\s*$/m.test(after), '真实布局不新建 ## 分类 段')
    // 兜底：无分类索引段但有归档区 ⇒ 新段建在归档区之前（绝不落归档区之后）
    writePage(vault, '05-PROJECTS', '未列页丙', baseFm({ 分类: '05-PROJECTS', 最后强化: TODAY }))
    const noCatSection = [
      '# 07-INDEX', '', '## 主题热度', '', '| 主题 | 本周 |', '|---|---|', '',
      '## 归档区', '', '| 页面 | 归档日期 | 遗忘阶段 |', '|---|---|---|', '',
    ].join('\n')
    writeFileSync(join(vault, '07-INDEX.md'), noCatSection, 'utf8')
    const s2 = await runLintPipeline({ paths, now: NOW, semanticAlign: false, force: true })
    assert.ok(s2.index.addedKeys.includes('05-PROJECTS/未列页丙'))
    const lines2 = readFileSync(join(vault, '07-INDEX.md'), 'utf8').split(/\r?\n/)
    const iAdd2 = lines2.findIndex((l) => l.includes('[[05-PROJECTS/未列页丙]]'))
    const iArch2 = lines2.findIndex((l) => /^##\s+归档区/.test(l))
    assert.ok(iAdd2 >= 0 && iArch2 >= 0 && iAdd2 < iArch2, '无分类索引段时补行仍落归档区之前')
  } finally { cleanup(dir) }
})

test('C2 lint M3: 别名/锚点双链行不误删（文件存在 ⇒ 整行保留含手写说明）', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '真实页', baseFm({ 最后强化: TODAY }))
    const template = readFileSync(join(PKG_ROOT, 'templates', 'VAULT', '07-INDEX.md'), 'utf8')
    const aliasLine = '- [[02-USER/真实页|别名]] — 手写说明（必须保留）'
    const anchorLine = '- [[02-USER/真实页#锚点]] — 锚点说明（必须保留）'
    const goneLine = '- [[02-USER/已删页|别名]] — 文件真不存在（该删）'
    // 真实布局：插在 02-USER 目录链接之后
    const index = template.replace(
      '- [[02-USER/]] — 对方是谁',
      `- [[02-USER/]] — 对方是谁\n${aliasLine}\n${anchorLine}\n${goneLine}`,
    )
    writeFileSync(join(vault, '07-INDEX.md'), index, 'utf8')
    const s = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.deepEqual(s.index.removedKeys, ['02-USER/已删页'], '只删真不存在的（别名/锚点剥离后判定）')
    assert.equal(s.index.added, 0, '真实页经别名/锚点已列 ⇒ 不重复补行')
    const after = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
    assert.ok(after.includes(aliasLine), '别名行整行保留（含手写说明）')
    assert.ok(after.includes(anchorLine), '锚点行整行保留（含手写说明）')
    assert.ok(!after.includes('已删页'), '真缺失行已删')
  } finally { cleanup(dir) }
})

/** M4 夹具：挂 phase 服务，in-host runner 返回给定 summary，等首条审计后卸载 */
async function runInHostLintSummary({ root, state, summary }) {
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const cfg = {
    statePath: state, initialTickMs: 10, nodeExe: process.execPath,
    dshBin: join(root, 'nonexistent-dsh.js'),   // 不存在 ⇒ 若误走 headless 会 spawn 失败
    list: [{ phase: 'lint', cron: '0 4 * * *', task: 'lint 任务' }],
  }
  const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, logPath, {
    canWrite: () => gate,
    lintInHostEnabled: () => true,
    runLintInHost: async () => summary,
  })
  try {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      const runs = readRuns(state, 5)
      if (runs.length) return runs[0]
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('超时：无审计记录')
  } finally { gate = false; dispose() }
}

test('C2 路由 M4: in-host 跳过记 skipped:true 且不刷 lastRunAt（补偿不被骗过）；already-today 记成功', async () => {
  // vault-missing/missing-paths/disabled/instance-lock-not-owner/already-running ⇒ skipped:true，不刷 lastRunAt、不退避
  for (const reason of ['vault-missing', 'missing-paths', 'disabled', 'instance-lock-not-owner', 'already-running']) {
    const dir = mkdtempSync(join(tmpdir(), 'lint-m4-skip-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      const run = await runInHostLintSummary({ root: dir, state, summary: { skippedRun: true, reason } })
      assert.equal(run.inHost, true)
      assert.equal(run.skipped, true, `${reason} 应记 skipped:true`)
      assert.equal(run.reason, reason)
      assert.equal(run.exitCode, 0)
      const st = readPhaseState(state)
      assert.ok(!st.phases.lint?.lastRunAt, `${reason} 不该刷 lastRunAt（否则 duePhases 整周不补跑）`)
      assert.ok(!st.phases.lint?.failCount, `${reason} 不是失败，不该触发退避`)
      assert.ok(!existsSync(join(state, 'phase-current.json')), '在途记录应清')
      // 补偿语义：跳过不刷 lastRunAt ⇒ duePhases 仍判 due（条件恢复后下一拍补跑）
      const due = duePhases([{ phase: 'lint', cron: '0 4 * * *' }], { statePath: state, now: new Date() })
      assert.ok(due.some((p) => p.phase === 'lint'), `${reason} 跳过后 duePhases 仍判 due`)
    } finally { cleanup(dir) }
  }
  // already-today ⇒ 日期级幂等跳过：lint 今天确实跑过 ⇒ 记成功（markRan）
  {
    const dir = mkdtempSync(join(tmpdir(), 'lint-m4-today-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      const run = await runInHostLintSummary({ root: dir, state, summary: { skippedRun: true, reason: 'already-today' } })
      assert.equal(run.ok, true)
      assert.ok(!run.skipped, 'already-today 记成功（幂等），不标 skipped')
      const st = readPhaseState(state)
      assert.ok(st.phases.lint?.lastRunAt, 'already-today 应 markRan')
      const due = duePhases([{ phase: 'lint', cron: '0 4 * * *' }], { statePath: state, now: new Date() })
      assert.ok(!due.some((p) => p.phase === 'lint'), 'already-today 记成功后不再 due')
    } finally { cleanup(dir) }
  }
})

// ── 15. C2 lint 二审剩余低项（L1/L3/W8/W9/W12）────────────────────────

test('C2 lint L1: 重复白名单键读/写同口径——都取第一处（不再读 last、写 first）', () => {
  const text = [
    '---',
    '重要度: 0.8',
    '强化次数: 4',
    '重要度: 0.1',          // 重复键：读侧旧实现取这一行（last-wins）
    '---',
    '',
    '正文不动。',
  ].join('\n')
  // 读：与改写 findIndex 同一处（第一处）
  const fields = parseFrontmatter(text).fields
  assert.equal(readPageFields(fields, '02-USER').importance, 0.8, '读取重复键取第一处（与改写同口径）')
  // 写：只动第一处，第二行原样保留
  const r = applyWhitelistFields(text, { 重要度: 0.294 })
  assert.equal(r.changed, true)
  assert.ok(r.text.includes('重要度: 0.294'), '改写第一处')
  assert.ok(r.text.includes('重要度: 0.1'), '重复的第二行不被动（逐行外科手术）')
  // 改写后再读仍是第一处新值 ⇒ 读/写闭环，不会两轮后漂移
  assert.equal(readPageFields(parseFrontmatter(r.text).fields, '02-USER').importance, 0.294)
})

test('C2 lint L3: phase 状态观察报忧——REGISTRY 读取失败/定义缺失都不再报"齐全"', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '观察页', baseFm({ 最后强化: TODAY }))
    // ① REGISTRY 不存在 ⇒ error 而非 defined:0+齐全
    rmSync(paths.registry, { force: true })
    const s1 = await runLintPipeline({ paths, now: NOW, semanticAlign: false })
    assert.ok(s1.phaseStatus.error, 'REGISTRY 读失败应记 error（不伪装成 0 个定义齐全）')
    assert.equal(s1.phaseStatus.defined, 0)
    assert.ok(s1.pendingReview.some((r) => /Phase 状态/.test(r) && /不存在|读取/.test(r)), '进待复查警告')
    let logs = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.match(logs, /Phase 状态: .*读取失败|Phase 状态: .*不存在/, `报告应如实写读取失败：${logs}`)
    assert.ok(!/Phase 状态: 定义 0 个（齐全）/.test(logs), '不得定义 0 个还报齐全')

    // ② REGISTRY 存在但缺 3 个 phase 定义 ⇒ missingDefined 显式列出
    writeFileSync(paths.registry, JSON.stringify({ phases: [{ phase: 'ingest' }] }), 'utf8')
    const s2 = await runLintPipeline({ paths, now: NOW, semanticAlign: false, force: true })
    assert.equal(s2.phaseStatus.defined, 1)
    assert.deepEqual([...s2.phaseStatus.missingDefined].sort(), ['lint', 'reflect', 'wiki'])
    assert.ok(s2.pendingReview.some((r) => /定义缺失/.test(r)), '定义缺失应进警告')
    logs = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.match(logs, /定义缺失 3 个/, '报告写出定义缺失数量')
    // L6：报告显式标注未实现观察项（不是藏在代码注释里）
    assert.ok(logs.includes('未实现观察项（L6）: 孤立页 / 孤儿 Raw / Gene 候选'), '报告标注未实现项')
    assert.ok(s2.unimplemented.includes('孤立页'))
  } finally { cleanup(dir) }
})

test('C2 phase W8: 同一 reason 连续跳过只记一条 phase-done（日志不每分钟刷屏）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-w8-log-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => process.nextTick(r)) }
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  try {
    const dispose = mountPhaseService({}, {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath,
      dshBin: join(dir, 'nonexistent-dsh.js'),
      list: [{ phase: 'lint', cron: '* * * * *', task: 'lint 任务' }],
    }, { registry: join(dir, 'no-registry.json') }, logPath, {
      canWrite: () => gate,
      lintInHostEnabled: () => true,
      runLintInHost: async () => ({ skippedRun: true, reason: 'no-llm' }),
    })
    try {
      t.mock.timers.tick(10); await flush()          // 首拍 → 第一条 skip
      t.mock.timers.tick(60_000); await flush()      // 第二拍 → 同 reason 去重
      t.mock.timers.tick(60_000); await flush()      // 第三拍 → 同 reason 去重
      const events = readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
        .map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
      const done = events.filter((x) => x.event === 'phase-done')
      assert.equal(done.length, 1, `同一 reason 只记一条 phase-done：${JSON.stringify(done)}`)
      assert.equal(done[0].skipped, true)
      assert.equal(done[0].reason, 'no-llm')
      assert.equal(readRuns(state, 5).length, 1, '审计 recordRun 同样只一条')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }
})

test('C2 phase W9: in-host 在途记录写 pid=process.pid，detectInterrupted 不误报 running 为 interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lint-w9-pid-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const dispose = mountPhaseService({}, {
    statePath: state, initialTickMs: 10, nodeExe: process.execPath,
    dshBin: join(dir, 'nonexistent-dsh.js'),
    list: [{ phase: 'lint', cron: '0 4 * * *', task: 'lint 任务' }],
  }, { registry: join(dir, 'no-registry.json') }, logPath, {
    canWrite: () => gate,
    lintInHostEnabled: () => true,
    runLintInHost: () => pending,
  })
  try {
    const waitFor = async (pred, label) => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) { if (pred()) return; await new Promise((r) => setTimeout(r, 20)) }
      throw new Error(`超时：${label}`)
    }
    await waitFor(() => existsSync(join(state, 'phase-current.json')), '在途记录落盘')
    const cur = JSON.parse(readFileSync(join(state, 'phase-current.json'), 'utf8'))
    assert.equal(cur.inHost, true)
    assert.equal(cur.pid, process.pid, 'in-host 在途记录写宿主进程 pid（不是 null）')
    // 宿主进程还活着 ⇒ 不判 interrupted（旧实现 pid:null ⇒ HMR 重载误报）
    assert.equal(detectInterrupted(state, logPath), null, '宿主进程活 ⇒ 不得误报 interrupted')
    assert.equal(readRuns(state, 5).length, 0, '误报会补一条 interrupted 审计；这里应为 0')
    // 收尾：释放 runner，正常结束清在途记录
    release({ aged: 0 })
    await waitFor(() => !existsSync(join(state, 'phase-current.json')), '正常结束清在途记录')
    await waitFor(() => readRuns(state, 5).length === 1, '正常审计一条')
    const run = readRuns(state, 5)[0]
    assert.equal(run.inHost, true)
    assert.equal(run.ok, true)
  } finally { gate = false; dispose(); cleanup(dir) }
})

test('C2 lint W12: 跳过 reason 命名统一为 instance-lock-not-owner（日志与返回值同口径）', async () => {
  const events = []
  const hook = mountLintInHost(makeScope('{"conflicts":[]}'), {
    paths: {}, statePath: join(tmpdir(), 'never-used'),
    isEnabled: () => true,
    canWrite: () => false,
    log: (e, d) => events.push({ e, ...d }),
  })
  try {
    const r = await hook.run({ phase: 'lint' }, { startedAt: NOW })
    assert.equal(r.skippedRun, true)
    assert.equal(r.reason, 'instance-lock-not-owner')
    const skipEvt = events.find((x) => x.e === 'lint-inhost-skip')
    assert.ok(skipEvt, '应记 lint-inhost-skip 事件')
    assert.equal(skipEvt.reason, 'instance-lock-not-owner', '日志与返回值同一个 reason 名')
  } finally { hook.dispose() }
})
