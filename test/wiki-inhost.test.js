/**
 * C2 wiki 宿主内管线单测（2026-11-29 第二步）。
 *
 * 覆盖验收要求：
 *   1. 确定性落盘：VAULT 页（新建/追加/冲突重写）、frontmatter 规范、07-INDEX（真实布局）、
 *      08-LOGS（+偏移）、last-wiki.json、日期级 state 全部由代码产出；
 *   2. LLM 结构化经 schema 校验 + 防编造（路径/记忆 id/RAW 日期/targetAssertion/出处/op）；
 *   3. 冲突三分类确定性应用：ADD 新建/追加、MERGE 重复精确去重、UPDATE 重写带修正标记、SKIP 不落盘；
 *   4. 5 条/周新建上限强制；degraded 候选限流（只进 02-USER/04-INSIGHTS）；
 *   5. 幂等：同日重跑 skipped already-today；force 重跑同内容 no-op（字节不变）；
 *   6. 跳过口径（M4）：no-llm/no-candidates/vault-missing 记 skipped 不刷 lastRunAt；
 *   7. inHost 关⇒headless 零变化；开⇒不 spawn 不弹 session；runner reject⇒审计失败+退避；
 *   8. 宿主内写经 node:fs（临时目录模拟 dataRoot），不经 grantWrite/sandbox；不碰 guard/住相/搭讪；
 *   9. archived 目标页不误改；07-INDEX 别名/锚点/用户手写不误删（wiki 只补不删）。
 *
 * LLM 一律 mock；SQLite 用真库（临时目录）；写操作只落 mkdtemp，绝不碰活目录。
 * 跑法：node --test（随全量套件）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  runWikiPipeline, mountWikiInHost,
  parseWikiJson, buildWikiPrompt, normalizeTargetPath,
  parseWikiPage, renderPage, applyPageUpdates,
  MAX_NEW_ENTRIES_PER_WEEK, CATEGORY_TTL,
} from '../lib/wiki/index.js'
import { parseFrontmatter, DEFAULT_TTL } from '../lib/lint/index.js'
import { openMemoryStore } from '../lib/memory/store.js'
import { mountPhaseService, readRuns, readPhaseState, duePhases } from '../lib/phases/index.js'
import { localDate } from '../lib/core/time.js'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TEMPLATE_INDEX = join(PKG_ROOT, 'templates', 'VAULT', '07-INDEX.md')
const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }

// ── 夹具 ─────────────────────────────────────────────────────────────

const NOW = new Date('2026-11-29T22:00:00+08:00')
const TODAY = localDate(NOW)
const CATS = ['01-IDENTITY', '02-USER', '03-RELATIONSHIP', '04-INSIGHTS', '05-PROJECTS']

function shiftDate(dateStr, deltaDays) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + deltaDays * 86_400_000).toISOString().slice(0, 10)
}
/** 近 7 天 RAW 日期（升序，最后一天 = TODAY） */
const RAW_DATES = Array.from({ length: 7 }, (_, i) => shiftDate(TODAY, -(6 - i)))
const RAW_LATEST = RAW_DATES[RAW_DATES.length - 1]

/** 临时实例：VAULT 五分类 + state + RAW + memoryDb（全在 mkdtemp） */
function setup({ raw = true, index = true, memory = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-inhost-'))
  const vault = join(dir, 'VAULT')
  const state = join(dir, 'RUNTIME', 'state')
  const rawc = join(dir, 'RAW', 'conversations')
  for (const c of CATS) mkdirSync(join(vault, c), { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(rawc, { recursive: true })
  if (index) writeFileSync(join(vault, '07-INDEX.md'), readFileSync(TEMPLATE_INDEX, 'utf8'), 'utf8')
  if (raw) {
    for (const d of RAW_DATES) writeFileSync(join(rawc, `${d}.md`), `# ${d}\n\n用户聊了写作与生活。\n`, 'utf8')
  }
  if (memory) {
    writeFileSync(join(state, 'fact-memory.enabled'), '', 'utf8')
    writeFileSync(join(state, 'fact-memory.config.json'), JSON.stringify({
      solidify: { minImportance: 0.99, minRecall: 0, minAgeDays: 0 },
    }), 'utf8')
  }
  const paths = {
    vault, state, raw: join(dir, 'RAW'), rawConversations: rawc,
    memoryDb: join(dir, 'RUNTIME', 'memory', 'memory.db'),
  }
  return { dir, vault, state, rawc, paths }
}

/** 渲染 frontmatter（数组按块/内联），拼正文 */
function renderRawPage(fm, body = '# 页面\n\n正文不动（wiki 不改既有页正文）。\n') {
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

/** 已有知识页默认 frontmatter（02-USER，重要度 0.8、强化次数 2——lint 字段，wiki 不许动） */
function baseFm(over = {}) {
  return {
    类型: 'wiki', 分类: '02-USER', 主题: '沟通偏好', 状态: 'active', 重要度: 0.8,
    创建: '2026-11-01', 更新: '2026-11-01', 最后强化: '2026-11-01', 强化次数: 2,
    生存天数: 365, 遗忘阶段: 0, 作用域: 'global', 手改: 'false',
    基因: [], 断言: ['用户偏好冷硬叙事'],
    来源: ['[[RAW/conversations/2026-11-01]]'],
    ...over,
  }
}

function writePage(vault, cat, name, fm, body) {
  const file = join(vault, cat, `${name}.md`)
  writeFileSync(file, renderRawPage(fm, body), 'utf8')
  return file
}

/** mock llm：记录 prompt，按 responder 回包 */
function makeLlm(responder) {
  const prompts = []
  const fn = async (prompt) => {
    prompts.push(prompt)
    return typeof responder === 'function' ? responder(prompts.length, prompt) : responder
  }
  fn.prompts = prompts
  return fn
}

/** 组装 LLM 的 actions JSON（default 字段可覆盖） */
function jsonReply(actions) {
  return JSON.stringify({ actions })
}

const RAW_REF = `[[RAW/conversations/${RAW_LATEST}]]`
const NEW_ACTION = (over = {}) => ({
  op: 'create', conflictClass: 'ADD', path: '04-INSIGHTS/写作观', title: '写作观',
  frontmatter: { 主题: '写作偏好', 摘要: '偏好轻快', 断言: ['用户最近在试更轻快的写法'] },
  body: '近几天 RAW 都指向同一倾向。',
  sourceRefs: [RAW_REF],
  ...over,
})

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

const fieldsOf = (file) => parseWikiPage(readFileSync(file, 'utf8')).parsed.fields
const scalarOf = (file, key) => {
  const f = fieldsOf(file)
  const v = f?.[key]?.value
  return Array.isArray(v) ? '' : String(v ?? '')
}
const metaOf = (file, cat = '02-USER') => parseWikiPage(readFileSync(file, 'utf8'), cat).meta

// ── 1. 确定性落盘（create/append/rewrite + INDEX/LOGS/last-wiki/state）────

test('C2 wiki: create/append/rewrite 按 conflictClass 确定性落盘，frontmatter/INDEX/LOGS/last-wiki 齐全', async () => {
  const { dir, vault, state, paths } = setup()
  try {
    const userFile = writePage(vault, '02-USER', '用户画像', baseFm())
    const llm = makeLlm(jsonReply([
      NEW_ACTION({ gene: ['#gene:亲密-被看见-有边界'] }),
      {
        op: 'append', conflictClass: 'MERGE', path: '02-USER/用户画像',
        frontmatter: { 断言: ['用户早上七点起床'] }, sourceRefs: [`[[RAW/conversations/${RAW_DATES[5]}]]`],
      },
      {
        op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/用户画像',
        targetAssertion: '用户偏好冷硬叙事',
        frontmatter: { 断言: ['用户最近在试更轻快的写法'] },
        sourceRefs: [`[[RAW/conversations/${RAW_DATES[4]}]]`],
      },
    ]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm })

    assert.equal(s.skippedRun, undefined)
    assert.equal(llm.prompts.length, 1, '只调裸 llm 一次')
    assert.deepEqual(s.created.map((x) => x.path), ['04-INSIGHTS/写作观'])
    assert.equal(s.appended.length, 1)
    assert.equal(s.rewritten.length, 1)

    // ── 新建页：frontmatter 由代码补齐（分类 TTL / 状态 / 日期 / 出处）──
    const newFile = join(vault, '04-INSIGHTS', '写作观.md')
    assert.ok(existsSync(newFile))
    assert.equal(scalarOf(newFile, '类型'), 'wiki')
    assert.equal(scalarOf(newFile, '分类'), '04-INSIGHTS')
    assert.equal(scalarOf(newFile, '主题'), '写作偏好')
    assert.equal(scalarOf(newFile, '状态'), 'active')
    assert.equal(scalarOf(newFile, '重要度'), '0.5')
    assert.equal(scalarOf(newFile, '创建'), TODAY)
    assert.equal(scalarOf(newFile, '更新'), TODAY)
    assert.equal(scalarOf(newFile, '最后强化'), TODAY)
    assert.equal(scalarOf(newFile, '强化次数'), '0')
    assert.equal(scalarOf(newFile, '生存天数'), '90', '04-INSIGHTS TTL=90')
    assert.equal(scalarOf(newFile, '遗忘阶段'), '0')
    assert.equal(scalarOf(newFile, '作用域'), 'global')
    assert.equal(scalarOf(newFile, '手改'), 'false')
    const newMeta = metaOf(newFile, '04-INSIGHTS')
    assert.deepEqual(newMeta.assertions, ['用户最近在试更轻快的写法'])
    assert.deepEqual(newMeta.genes, ['#gene:亲密-被看见-有边界'])
    assert.deepEqual(newMeta.sources, [RAW_REF])
    const newText = readFileSync(newFile, 'utf8')
    assert.ok(newText.includes('# 写作观'), '一级标题')
    assert.ok(newText.includes('> 偏好轻快'), '一句话核心观点')
    assert.ok(newText.includes(`![[RAW/conversations/${RAW_LATEST}]]`), '正文 Raw 来源')
    assert.ok(newText.includes('近几天 RAW 都指向同一倾向。'), '洞察正文')

    // ── 已有页：只改 wiki 拥有的字段；lint 字段/正文原样（硬约束）──
    const userText = readFileSync(userFile, 'utf8')
    const userMeta = metaOf(userFile)
    assert.ok(userMeta.assertions.includes('用户早上七点起床'), 'MERGE 追加断言')
    assert.ok(userMeta.assertions.includes('用户偏好冷硬叙事；用户最近在试更轻快的写法（' + TODAY + ' 修正）'),
      `冲突重写保留原断言 + 修正标记：${JSON.stringify(userMeta.assertions)}`)
    assert.deepEqual(userMeta.sources, [
      '[[RAW/conversations/2026-11-01]]',
      `[[RAW/conversations/${RAW_DATES[5]}]]`,
      `[[RAW/conversations/${RAW_DATES[4]}]]`,
    ])
    assert.equal(scalarOf(userFile, '重要度'), '0.8', 'lint 字段 重要度 不被 wiki 改')
    assert.equal(scalarOf(userFile, '强化次数'), '2', 'lint 字段 强化次数 不被 wiki 改')
    assert.equal(scalarOf(userFile, '最后强化'), '2026-11-01', 'lint 字段 最后强化 不被 wiki 改')
    assert.equal(scalarOf(userFile, '更新'), TODAY, 'wiki 更新自己的 更新 日期')
    assert.ok(userText.includes('正文不动（wiki 不改既有页正文）。'), '既有页正文逐字保留')

    // ── 07-INDEX：真实布局（分类索引目录链接之后、归档区之前）+ 基因索引 ──
    const indexLines = readFileSync(join(vault, '07-INDEX.md'), 'utf8').split(/\r?\n/)
    const at = (pred) => indexLines.findIndex(pred)
    const iInsDir = at((l) => l.includes('[[04-INSIGHTS/]]'))
    const iInsNew = at((l) => l.includes('[[04-INSIGHTS/写作观]]'))
    const iProjDir = at((l) => l.includes('[[05-PROJECTS/]]'))
    const iHeat = at((l) => /^##\s+主题热度/.test(l))
    const iGene = at((l) => /^##\s+基因索引/.test(l))
    const iArchive = at((l) => /^##\s+归档区/.test(l))
    assert.ok(iInsNew > iInsDir && iInsNew < iProjDir, '新页补在 04-INSIGHTS 目录链接之后')
    assert.ok(iInsNew < iHeat, '补行在主题热度之前')
    assert.ok(iGene > iHeat && iGene < iArchive, '基因索引在主题热度之后、归档区之前')
    assert.ok(readFileSync(join(vault, '07-INDEX.md'), 'utf8').includes('`#gene:亲密-被看见-有边界` — [[04-INSIGHTS/写作观]]'))

    // ── 08-LOGS：段标题带宿主偏移；冲突重写明细落报告 ──
    const logs = readFileSync(join(vault, '08-LOGS.md'), 'utf8')
    assert.match(logs, /## \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}[+-]\d{2}:\d{2}\] wiki/)
    assert.ok(logs.includes('冲突重写: 1'))
    assert.ok(logs.includes('用户最近在试更轻快的写法'))

    // ── last-wiki.json：lastRun 带偏移、不写裸 Z；日期级 state 记成功 ──
    const last = JSON.parse(readFileSync(join(state, 'last-wiki.json'), 'utf8'))
    assert.equal(last.phase, 'wiki')
    assert.equal(last.inHost, true)
    assert.match(last.lastRun, /T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
    assert.ok(!last.lastRun.endsWith('Z'), '不写裸 Z')
    assert.equal(JSON.parse(readFileSync(join(state, 'wiki-inhost.json'), 'utf8')).lastProcessedDate, TODAY)
    assert.match(s.result, /Wiki done/)
  } finally { cleanup(dir) }
})

// ── 2. 冲突三分类确定性应用 ─────────────────────────────────────────

test('C2 wiki: MERGE 重复断言精确去重；全重复⇒no-op；SKIP 不落盘；ADD 新建', async () => {
  const { dir, vault, paths } = setup()
  try {
    // 注意：第三条断言含 ASCII 双引号——编辑页时**不许重编码/丢引号**（数据安全回归）
    const userFile = writePage(vault, '02-USER', '用户画像', baseFm({
      断言: ['用户偏好冷硬叙事', '用户早上七点起床', '用户说过"真的好了"才算'],
    }))
    const llm = makeLlm(jsonReply([
      {
        op: 'append', conflictClass: 'MERGE', path: '02-USER/用户画像',
        frontmatter: { 断言: ['用户偏好冷硬叙事', '用户喜欢猫'] },   // 一条重复 + 一条新
        sourceRefs: [RAW_REF],
      },
      {
        op: 'append', conflictClass: 'MERGE', path: '02-USER/用户画像',
        frontmatter: { 断言: ['用户喜欢猫'] },                        // 已存在 ⇒ no-op
        sourceRefs: [RAW_REF],
      },
      {
        op: 'skip', conflictClass: 'SKIP', path: '02-USER/用户画像', reason: '一次性事件',
      },
      NEW_ACTION({ path: '04-INSIGHTS/新洞察', title: '新洞察', frontmatter: { 主题: 'x', 断言: ['新事实'] } }),
    ]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm })

    const meta = metaOf(userFile)
    assert.deepEqual(meta.assertions, ['用户偏好冷硬叙事', '用户早上七点起床', '用户说过"真的好了"才算', '用户喜欢猫'],
      '精确去重 / 不重复追加 / 既有断言（含引号）逐字保留')
    assert.ok(readFileSync(userFile, 'utf8').includes('用户说过"真的好了"才算'), '含双引号的既有断言未被重编码丢字符')
    assert.equal(s.appended.length, 1)
    assert.equal(s.noop.length, 1, '同内容 append 记 no-op 不写')
    assert.equal(s.skipped.length, 1)
    assert.equal(s.skipped[0].reason, '一次性事件')
    assert.equal(s.created.length, 1, 'ADD 新建页')
  } finally { cleanup(dir) }
})

// ── 3. schema 校验 + 防编造 ─────────────────────────────────────────

test('C2 wiki schema: 编造 path/记忆 id/RAW 日期/targetAssertion/缺出处/非法 op 全拒收', () => {
  const opts = {
    existing: new Map([
      ['02-USER/用户画像', { assertions: ['用户偏好冷硬叙事'], genes: [], status: 'active' }],
    ]),
    memoryById: new Map([['1', { source_ref: 'RAW/conversations/2026-11-24' }]]),
    rawDates: new Set([RAW_LATEST]),
    today: TODAY,
  }
  const reply = jsonReply([
    NEW_ACTION({ path: '../../etc/passwd' }),
    NEW_ACTION({ path: '06-SCHEMA/x' }),
    NEW_ACTION({ path: '99-OTHER/x' }),
    NEW_ACTION({ sourceRefs: ['memory#999'] }),
    NEW_ACTION({ sourceRefs: ['[[RAW/conversations/2020-01-01]]'] }),
    NEW_ACTION({ sourceRefs: [] }),
    { op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/用户画像', targetAssertion: '编造的断言', frontmatter: { 断言: ['x'] }, sourceRefs: ['memory#1'] },
    NEW_ACTION({ op: 'explode', conflictClass: 'ADD' }),
    NEW_ACTION({ conflictClass: 'UPDATE' }),
    NEW_ACTION({ path: '02-USER/不存在页', op: 'append', conflictClass: 'MERGE' }),
  ])
  const { actions, rejected } = parseWikiJson(reply, opts)
  assert.equal(actions.length, 0)
  assert.equal(rejected.length, 10)
  const joined = rejected.map((r) => r.reason).join('\n')
  assert.match(joined, /path 含 \.\./)
  assert.match(joined, /分类不在白名单/)
  assert.match(joined, /编造记忆出处 memory#999/)
  assert.match(joined, /RAW 日期不在本周窗口/)
  assert.match(joined, /sourceRefs 必填/)
  assert.match(joined, /targetAssertion 不在目标页现有断言里/)
  assert.match(joined, /op 非法/)
  assert.match(joined, /op\/conflictClass 不一致/)
  assert.match(joined, /append 目标页不存在/)
  // 合法 path 归一（.md / 反斜杠）
  assert.deepEqual(normalizeTargetPath('02-USER/用户 画像.md'), { ok: true, key: '02-USER/用户 画像', category: '02-USER', name: '用户 画像' })
  // 坏 JSON 拒收不抛
  assert.deepEqual(parseWikiJson('not json', opts).rejected, [{ index: -1, reason: 'no-json' }])
  // 围栏 + 前后 prose 容错
  const fenced = '好的，结果如下：\n```json\n' + jsonReply([NEW_ACTION({ sourceRefs: ['memory#1'] })]) + '\n```\n以上。'
  assert.equal(parseWikiJson(fenced, opts).actions.length, 1)
})

test('C2 wiki: pipeline 层拒收不落盘（编造出处 / 缺断言）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const llm = makeLlm(jsonReply([
      NEW_ACTION({ path: '04-INSIGHTS/编造', sourceRefs: ['memory#999'] }),
      NEW_ACTION({ path: '04-INSIGHTS/缺断言', frontmatter: { 主题: 'x' } }),
    ]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm })
    assert.equal(s.created.length, 0)
    assert.ok(s.rejected.length >= 2)
    assert.ok(!existsSync(join(vault, '04-INSIGHTS', '编造.md')))
    assert.equal(readdirSync(join(vault, '04-INSIGHTS')).length, 0)
  } finally { cleanup(dir) }
})

// ── 4. 坏 JSON ⇒ 抛（交给 phase 服务退避）；空 actions 是成功 ──────────

test('C2 wiki: 坏 JSON 抛错（不伪装成功）；围栏 JSON/空 actions 正常收尾且幂等', async () => {
  const { dir, state, paths } = setup()
  try {
    const bad = makeLlm('我只是在聊天，不输出 JSON')
    await assert.rejects(
      () => runWikiPipeline({ paths, now: NOW, llmCall: bad }),
      /no-json|不是合法 JSON/,
    )
    assert.ok(!existsSync(join(state, 'wiki-inhost.json')), '失败不记日期级 state（下次重试）')
    assert.ok(!existsSync(join(state, 'last-wiki.json')), '失败不写 last-wiki')
  } finally { cleanup(dir) }

  const dir2State = (() => {
    const s2 = setup()
    return s2
  })()
  try {
    const empty = makeLlm('```json\n' + jsonReply([]) + '\n```')
    const s = await runWikiPipeline({ paths: dir2State.paths, now: NOW, llmCall: empty })
    assert.equal(s.skippedRun, undefined, '空 actions 是成功（LLM 判断无可提炼）')
    assert.equal(s.created.length, 0)
    assert.equal(JSON.parse(readFileSync(join(dir2State.state, 'wiki-inhost.json'), 'utf8')).lastProcessedDate, TODAY)
    const again = await runWikiPipeline({ paths: dir2State.paths, now: NOW, llmCall: empty })
    assert.equal(again.skippedRun, true)
    assert.equal(again.reason, 'already-today')
  } finally { cleanup(dir2State.dir) }
})

// ── 5. 5 条/周上限 ──────────────────────────────────────────────────

test(`C2 wiki: 每周新建上限 ${MAX_NEW_ENTRIES_PER_WEEK}——6 个 create 只落 5 个，第 6 条拒收`, async () => {
  const { dir, vault, paths } = setup()
  try {
    const actions = Array.from({ length: 6 }, (_, i) => NEW_ACTION({
      path: `04-INSIGHTS/页${i}`, title: `页${i}`,
      frontmatter: { 主题: `主题${i}`, 断言: [`事实${i}`] },
    }))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply(actions)) })
    assert.equal(s.created.length, MAX_NEW_ENTRIES_PER_WEEK)
    assert.equal(s.rejected.length, 1)
    assert.match(s.rejected[0].reason, /每周新建页上限/)
    const files = readdirSync(join(vault, '04-INSIGHTS')).filter((f) => f.endsWith('.md'))
    assert.equal(files.length, MAX_NEW_ENTRIES_PER_WEEK)
    assert.ok(!existsSync(join(vault, '04-INSIGHTS', '页5.md')))
  } finally { cleanup(dir) }
})

// ── 6. degraded 限流（SQLite 真库）──────────────────────────────────

test('C2 wiki: degraded 记忆只准进 02-USER/04-INSIGHTS（代码强制，非 prompt 请求）', async () => {
  const { dir, vault, paths } = setup({ memory: true })
  try {
    // 真库种两条 active 记忆（important 0.9，但闸门 minImportance=0.99 ⇒ 全部降级）
    let store = openMemoryStore(paths.memoryDb)
    const old = NOW.getTime() - 10 * 86_400_000
    for (let i = 0; i < 2; i++) {
      store.insert({
        subject: '用户', predicate: `偏好${i}`, object: `轻快写法${i}`, type: 'preference',
        source_ref: `RAW/conversations/${RAW_DATES[1]}`, quote: '原话', importance: 0.9,
      }, old)
    }
    store.close()

    const memoryRef = 'memory#1'
    const llm = makeLlm(jsonReply([
      NEW_ACTION({
        path: '01-IDENTITY/人格', title: '人格',
        frontmatter: { 主题: '人格', 断言: ['助手偏好简洁'] }, sourceRefs: [memoryRef],
      }),
      NEW_ACTION({
        path: '02-USER/用户偏好', title: '用户偏好',
        frontmatter: { 主题: '偏好', 断言: ['用户偏好轻快写法'] }, sourceRefs: [memoryRef],
      }),
    ]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm })
    assert.equal(s.materials.memories.degraded, true, '严格闸门 0 固化候选 ⇒ 降级出口')
    assert.equal(s.materials.memories.count, 2)
    assert.equal(s.rejected.length, 1)
    assert.match(s.rejected[0].reason, /degraded 记忆只能进 02-USER\/04-INSIGHTS/)
    assert.deepEqual(s.created.map((x) => x.path), ['02-USER/用户偏好'], 'degraded 进 02-USER 允许')
    assert.ok(!existsSync(join(vault, '01-IDENTITY', '人格.md')), 'degraded 不许进 01-IDENTITY')
    assert.ok(readFileSync(join(vault, '02-USER', '用户偏好.md'), 'utf8').includes('memory#1 · RAW/conversations/'))
    store = null
  } finally { cleanup(dir) }
})

// ── 7. 幂等 ─────────────────────────────────────────────────────────

test('C2 wiki: 同日重跑 skipped already-today；force 同内容 no-op 字节不变；新增内容才写', async () => {
  const { dir, vault, paths } = setup()
  try {
    const reply = jsonReply([NEW_ACTION()])
    const s1 = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(reply) })
    assert.equal(s1.created.length, 1)
    const file = join(vault, '04-INSIGHTS', '写作观.md')
    const bytes1 = readFileSync(file, 'utf8')

    const s2 = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(reply) })
    assert.equal(s2.skippedRun, true)
    assert.equal(s2.reason, 'already-today')

    // force 重跑：create 撞已有页 ⇒ 降级 append；断言/出处都已存在 ⇒ no-op，字节不变
    const s3 = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply([NEW_ACTION()])), force: true })
    assert.equal(s3.created.length, 0)
    assert.equal(s3.noop.length, 1)
    assert.equal(readFileSync(file, 'utf8'), bytes1, '同内容幂等：字节不变（不刷更新日期）')

    // 真有新断言 ⇒ 写
    const s4 = await runWikiPipeline({
      paths, now: NOW, force: true,
      llmCall: makeLlm(jsonReply([{
        op: 'append', conflictClass: 'ADD', path: '04-INSIGHTS/写作观',
        frontmatter: { 断言: ['用户写作时偏好短句'] }, sourceRefs: [RAW_REF],
      }])),
    })
    assert.equal(s4.appended.length, 1)
    assert.ok(metaOf(file, '04-INSIGHTS').assertions.includes('用户写作时偏好短句'))
  } finally { cleanup(dir) }
})

// ── 8. 跳过口径（缺路径 / 无 vault / 无材料 / 无 LLM）─────────────────

test('C2 wiki: 无材料/无 LLM/缺路径/no vault ⇒ 安静跳过（不抛、不记 state）', async () => {
  const noMaterial = setup({ raw: false })
  try {
    const s = await runWikiPipeline({ paths: noMaterial.paths, now: NOW, llmCall: makeLlm(jsonReply([])) })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'no-candidates')
    assert.ok(!existsSync(join(noMaterial.state, 'wiki-inhost.json')))
  } finally { cleanup(noMaterial.dir) }

  const noLlm = setup()
  try {
    const s = await runWikiPipeline({ paths: noLlm.paths, now: NOW })
    assert.equal(s.skippedRun, true)
    assert.equal(s.reason, 'no-llm')
  } finally { cleanup(noLlm.dir) }

  const missing = setup()
  try {
    const s = await runWikiPipeline({ paths: {}, now: NOW, llmCall: makeLlm(jsonReply([])) })
    assert.equal(s.reason, 'missing-paths')
    rmSync(missing.paths.vault, { recursive: true, force: true })
    const s2 = await runWikiPipeline({ paths: missing.paths, now: NOW, llmCall: makeLlm(jsonReply([])) })
    assert.equal(s2.reason, 'vault-missing')
  } finally { cleanup(missing.dir) }
})

// ── 9. archived 目标页不误改 ────────────────────────────────────────

test('C2 wiki: archived 页不被 append/rewrite 误改（schema + pipeline 双层守卫）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '旧画像', baseFm({ 状态: 'archived', 遗忘阶段: 3 }))
    const before = readFileSync(file, 'utf8')
    const s = await runWikiPipeline({
      paths, now: NOW,
      llmCall: makeLlm(jsonReply([
        { op: 'append', conflictClass: 'MERGE', path: '02-USER/旧画像', frontmatter: { 断言: ['新事实'] }, sourceRefs: [RAW_REF] },
        { op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/旧画像', targetAssertion: '用户偏好冷硬叙事', frontmatter: { 断言: ['新结论'] }, sourceRefs: [RAW_REF] },
      ])),
    })
    assert.equal(s.rejected.length, 2)
    assert.ok(s.rejected.every((r) => /归档页|archived/.test(r.reason)))
    assert.equal(readFileSync(file, 'utf8'), before, 'archived 页字节不动')
  } finally { cleanup(dir) }
})

// ── 10. 07-INDEX 只补不删（别名/锚点/用户手写不误删）──────────────────

test('C2 wiki: 07-INDEX 别名/锚点/用户手写/漂移行一律不删（wiki 只补不删）', async () => {
  const { dir, vault, paths } = setup()
  try {
    writePage(vault, '02-USER', '真实页', baseFm())
    const template = readFileSync(TEMPLATE_INDEX, 'utf8')
    const aliasLine = '- [[02-USER/真实页|别名]] — 手写说明（必须保留）'
    const dangling = '- [[02-USER/已删页]] — 漂移行（lint 的职责，wiki 不删）'
    writeFileSync(join(vault, '07-INDEX.md'), template.replace(
      '- [[02-USER/]] — 对方是谁',
      `- [[02-USER/]] — 对方是谁\n${aliasLine}\n${dangling}`,
    ), 'utf8')
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply([NEW_ACTION()])) })
    const after = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
    assert.ok(after.includes(aliasLine), '别名行（含手写说明）保留')
    assert.ok(after.includes(dangling), '漂移行不删（不越权）')
    assert.equal(s.index.added, 1, '只补新页 1 行')
    assert.equal(readdirSync(join(vault, '02-USER')).length, 1, '别名指向的真实页没被当成缺失处理')
  } finally { cleanup(dir) }
})

test('C2 wiki: 已存在「基因索引」段（真实 vault 的说明+表格布局）⇒ 新 row 追加在段末，不拆散说明/表格', async () => {
  const { dir, vault, paths } = setup({ raw: true, index: false })
  try {
    // 真实 vault 风格的 07-INDEX：旧式分类段 + 基因索引（说明 + 表格）+ 归档区
    writeFileSync(join(vault, '07-INDEX.md'), [
      '# 07-INDEX · Wiki 当前主题目录', '',
      '## 04-INSIGHTS', '',
      '- [[04-INSIGHTS/课程]] — 模板', '',
      '## 主题热度（自维护）', '',
      '## 基因索引', '',
      '> 可复用的关系/心理模式资产。', '',
      '| 基因 | 说明 | 页面 |',
      '|---|---|---|',
      '| `#gene:旧-模式-已登记` | 既有基因 | 02-USER/x |',
      '',
      '## 归档区', '',
      '| 页面 | 归档日期 | 遗忘阶段 |',
      '|---|---|---|',
      '',
    ].join('\n'), 'utf8')
    const s = await runWikiPipeline({
      paths, now: NOW,
      llmCall: makeLlm(jsonReply([
        NEW_ACTION({ path: '04-INSIGHTS/新页', title: '新页', gene: ['#gene:验证-管道-确定性'] }),
      ])),
    })
    assert.equal(s.index.geneAdded, 1)
    const lines = readFileSync(join(vault, '07-INDEX.md'), 'utf8').split(/\r?\n/)
    const iGene = lines.findIndex((l) => /^##\s+基因索引/.test(l))
    const iNote = lines.findIndex((l) => l.includes('可复用的关系/心理模式资产'))
    const iOldRow = lines.findIndex((l) => l.includes('#gene:旧-模式-已登记'))
    const iNewRow = lines.findIndex((l) => l.includes('#gene:验证-管道-确定性'))
    const iArchive = lines.findIndex((l) => /^##\s+归档区/.test(l))
    assert.ok(iGene >= 0 && iNote > iGene, '说明紧跟标题（未被拆散）')
    assert.ok(iOldRow > iNote, '既有基因表保留')
    assert.ok(iNewRow > iOldRow && iNewRow < iArchive, '新 row 追加在段末（表格之后、归档区之前）')
    // 新页补行落在旧式 `## 04-INSIGHTS` 段内
    const iCat = lines.findIndex((l) => /^##\s+04-INSIGHTS/.test(l))
    const iPage = lines.findIndex((l) => l.includes('[[04-INSIGHTS/新页]]'))
    assert.ok(iPage > iCat && iPage < iGene, '旧式分类段内补页行')
  } finally { cleanup(dir) }
})

// ── 11. 不弹 session：裸 scope.llm ─────────────────────────────────
test('C2 wiki: mountWikiInHost 用裸 scope.llm（无 agents/schedule）⇒ 不弹 session', async () => {
  const { dir, vault, paths } = setup()
  try {
    const scope = makeScope(jsonReply([NEW_ACTION()]))
    const events = []
    const hook = mountWikiInHost(scope, {
      paths,
      isEnabled: () => true,
      getModel: () => ({ provider: 'deepseek-test', model: 'm' }),
      log: (e, d) => events.push({ e, ...d }),
    })
    const s = await hook.run({ phase: 'wiki' }, { startedAt: NOW })
    assert.equal(s.skippedRun, undefined)
    assert.equal(s.created.length, 1)
    assert.equal(scope.state.calls, 1, '只调裸 llm.stream 一次（结构化判断）')
    assert.ok(events.some((x) => x.e === 'wiki-inhost-run'))
    hook.dispose()
    // 开关关 / 非锁持有 ⇒ 跳过（不调 LLM）
    const off = mountWikiInHost(scope, { paths, isEnabled: () => false })
    assert.equal((await off.run({ phase: 'wiki' }, { startedAt: NOW })).reason, 'disabled')
    const notOwner = mountWikiInHost(scope, { paths, isEnabled: () => true, canWrite: () => false })
    assert.equal((await notOwner.run({ phase: 'wiki' }, { startedAt: NOW })).reason, 'instance-lock-not-owner')
    assert.equal(scope.state.calls, 1, '跳过不调 LLM')
    assert.ok(existsSync(join(vault, '04-INSIGHTS', '写作观.md')))
  } finally { cleanup(dir) }
})

// ── 12. phase 服务路由：inHost 关⇒headless；开⇒宿主内不 spawn ───────

/** 假 dshBin 跑真实 headless（回退路径） */
async function runFakeHeadlessWiki({ root, state, hooks }) {
  const dshBin = join(root, 'fake-dsh.js')
  writeFileSync(dshBin, "console.log('Wiki done · headless'); process.exit(0)", 'utf8')
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  const cfg = {
    statePath: state, initialTickMs: 10, nodeExe: process.execPath, dshBin,
    list: [{ phase: 'wiki', cron: '0 4 * * *', task: 'wiki 任务' }],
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

test('C2 wiki 路由: inHost 关（无 runner/有 runner 但关）⇒ 仍 headless spawn（回退零变化）', async () => {
  {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-route-off-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      const run = await runFakeHeadlessWiki({ root: dir, state, hooks: {} })
      assert.equal(run.exitCode, 0)
      assert.equal(run.ok, true)
      assert.ok(!run.inHost, '回退路径不是 in-host')
    } finally { cleanup(dir) }
  }
  {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-route-disabled-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      let called = false
      const run = await runFakeHeadlessWiki({
        root: dir, state,
        hooks: { wikiInHostEnabled: () => false, runWikiInHost: async () => { called = true; return {} } },
      })
      assert.equal(run.exitCode, 0)
      assert.ok(!run.inHost)
      assert.equal(called, false, 'enabled=false 不该调 in-host runner')
    } finally { cleanup(dir) }
  }
})

test('C2 wiki 路由: inHost 开 + runner ⇒ 宿主内执行，不 spawn，审计 inHost:true；reject⇒失败退避', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-route-on-'))
  const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
  const logPath = join(state, 'doubao-memory.log')
  let gate = true
  try {
    let called = false
    const cfg = {
      statePath: state, initialTickMs: 10, nodeExe: process.execPath,
      dshBin: join(dir, 'nonexistent-dsh.js'),   // 不存在 ⇒ 若走 headless 会 spawn 失败
      list: [{ phase: 'wiki', cron: '0 4 * * *', task: 'wiki 任务' }],
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(dir, 'no-registry.json') }, logPath, {
      canWrite: () => gate,
      wikiInHostEnabled: () => true,
      runWikiInHost: async (phase, opts) => {
        called = true
        assert.equal(phase.phase, 'wiki')
        assert.ok(opts.startedAt instanceof Date)
        return { created: [{ path: '04-INSIGHTS/x' }], appended: [], rewritten: [] }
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
      assert.equal(run.phase, 'wiki')
      assert.equal(run.inHost, true)
      assert.equal(run.ok, true)
      assert.equal(run.exitCode, 0)
      assert.equal(run.summary.created.length, 1)
      assert.equal(called, true, 'in-host runner 被调')
      const st = readPhaseState(state)
      assert.ok(st.phases.wiki?.lastRunAt, 'in-host 成功应 markRan')
      assert.ok(!existsSync(join(state, 'phase-current.json')), '在途记录应清')
    } finally { gate = false; dispose() }
  } finally { cleanup(dir) }

  // runner reject ⇒ 审计 ok=false + markFailed（退避），不冒泡
  const dir2 = mkdtempSync(join(tmpdir(), 'wiki-route-fail-'))
  const state2 = join(dir2, 'state'); mkdirSync(state2, { recursive: true })
  let gate2 = true
  try {
    const cfg = {
      statePath: state2, initialTickMs: 10, nodeExe: process.execPath,
      list: [{ phase: 'wiki', cron: '0 4 * * *', task: 'wiki 任务' }],
    }
    const dispose = mountPhaseService({}, cfg, { registry: join(dir2, 'no-registry.json') }, join(state2, 'doubao-memory.log'), {
      canWrite: () => gate2,
      wikiInHostEnabled: () => true,
      runWikiInHost: async () => { throw new Error('wiki in-host boom') },
    })
    try {
      const deadline = Date.now() + 10_000
      let run = null
      while (Date.now() < deadline) {
        const runs = readRuns(state2, 5)
        if (runs.length) { run = runs[0]; break }
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.ok(run)
      assert.equal(run.inHost, true)
      assert.equal(run.ok, false)
      assert.equal(run.exitCode, -1)
      assert.match(run.error, /wiki in-host boom/)
      assert.equal(readPhaseState(state2).phases.wiki?.failCount, 1, '失败应 markFailed 触发退避')
    } finally { gate2 = false; dispose() }
  } finally { cleanup(dir2) }
})

// ── 13. M4 跳过口径（wiki 与 lint 一致）────────────────────────────

async function runInHostWikiSummary({ root, state, summary }) {
  const cfg = {
    statePath: state, initialTickMs: 10, nodeExe: process.execPath,
    dshBin: join(root, 'nonexistent-dsh.js'),
    list: [{ phase: 'wiki', cron: '0 4 * * *', task: 'wiki 任务' }],
  }
  let gate = true
  const dispose = mountPhaseService({}, cfg, { registry: join(root, 'no-registry.json') }, join(state, 'doubao-memory.log'), {
    canWrite: () => gate,
    wikiInHostEnabled: () => true,
    runWikiInHost: async () => summary,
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

test('C2 wiki 路由 M4: 跳过记 skipped:true 且不刷 lastRunAt（补偿不被骗过）；already-today 记成功', async () => {
  for (const reason of ['no-llm', 'no-candidates', 'vault-missing', 'missing-paths', 'disabled', 'instance-lock-not-owner', 'already-running']) {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-m4-skip-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      const run = await runInHostWikiSummary({ root: dir, state, summary: { skippedRun: true, reason } })
      assert.equal(run.phase, 'wiki')
      assert.equal(run.inHost, true)
      assert.equal(run.skipped, true, `${reason} 应记 skipped:true`)
      assert.equal(run.reason, reason)
      assert.equal(run.exitCode, 0)
      const st = readPhaseState(state)
      assert.ok(!st.phases.wiki?.lastRunAt, `${reason} 不该刷 lastRunAt`)
      assert.ok(!st.phases.wiki?.failCount, `${reason} 不是失败，不该退避`)
      assert.ok(!existsSync(join(state, 'phase-current.json')), '在途记录应清')
      const due = duePhases([{ phase: 'wiki', cron: '0 4 * * *' }], { statePath: state, now: new Date() })
      assert.ok(due.some((p) => p.phase === 'wiki'), `${reason} 跳过后 duePhases 仍判 due（条件恢复即补跑）`)
    } finally { cleanup(dir) }
  }
  {
    const dir = mkdtempSync(join(tmpdir(), 'wiki-m4-today-'))
    const state = join(dir, 'state'); mkdirSync(state, { recursive: true })
    try {
      const run = await runInHostWikiSummary({ root: dir, state, summary: { skippedRun: true, reason: 'already-today' } })
      assert.equal(run.ok, true)
      assert.ok(!run.skipped, 'already-today 记成功（幂等），不标 skipped')
      assert.ok(readPhaseState(state).phases.wiki?.lastRunAt, 'already-today 应 markRan')
      const due = duePhases([{ phase: 'wiki', cron: '0 4 * * *' }], { statePath: state, now: new Date() })
      assert.ok(!due.some((p) => p.phase === 'wiki'), 'already-today 记成功后不再 due')
    } finally { cleanup(dir) }
  }
})

// ── 14. 干跑论证：宿主内写经 node:fs，不经 grantWrite/sandbox ─────────

test('C2 wiki 干跑: 宿主内写 VAULT 经 node:fs（深层临时目录），源码不 import 沙箱/grant', async () => {
  const { dir, paths } = setup()
  try {
    const deep = join(dir, 'a', 'b', 'c', 'VAULT')
    for (const c of CATS) mkdirSync(join(deep, c), { recursive: true })
    const deepRaw = join(dir, 'a', 'b', 'c', 'RAW', 'conversations')
    mkdirSync(deepRaw, { recursive: true })
    for (const d of RAW_DATES) writeFileSync(join(deepRaw, `${d}.md`), '用户聊了写作。', 'utf8')
    writeFileSync(join(deep, '07-INDEX.md'), readFileSync(TEMPLATE_INDEX, 'utf8'), 'utf8')
    const deepPaths = { ...paths, vault: deep, raw: join(dir, 'a', 'b', 'c', 'RAW'), rawConversations: deepRaw }
    const s = await runWikiPipeline({ paths: deepPaths, now: NOW, llmCall: makeLlm(jsonReply([NEW_ACTION()])) })
    assert.equal(s.created.length, 1, '宿主进程在深层临时目录写 VAULT 成功（无 grant 传播）')
    assert.ok(existsSync(join(deep, '04-INSIGHTS', '写作观.md')))

    const src = readFileSync(join(PKG_ROOT, 'lib', 'wiki', 'pipeline.js'), 'utf8')
    assert.ok(src.includes("from 'node:fs'"), '用 node:fs 直接写')
    const importSpecs = [...src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
    assert.ok(!importSpecs.some((x) => /sandbox|grant|permission/i.test(x)), '不 import 沙箱/grant 模块')
    assert.ok(!/grantWrite\s*\(|\.grant\s*\(|sandboxPolicy|resolvePhaseCwd/.test(src), '不调 grantWrite/沙箱 API')
    // 不碰 guard/住相/搭讪域
    const cross = importSpecs.filter((x) => x.startsWith('..'))
    assert.ok(!cross.some((x) => /guard|proactive|jitrl|snapshot|reflect|persona-prompt|devmode/i.test(x)),
      `wiki 管线不跨到 guard/住相/搭讪域：${cross.join(', ')}`)
  } finally { cleanup(dir) }
})

// ── 15. frontmatter 外科手术（CRLF/正文/lint 字段不动）────────────────

test('C2 wiki frontmatter: 只改 wiki 字段，lint 字段/正文/CRLF 逐字保留；无 fm 存量页补规范 frontmatter', () => {
  const fm = [
    '---',
    '类型: wiki',
    '分类: 02-USER',
    '主题: 沟通偏好',
    '状态: dormant',
    '重要度: 0.7',
    '创建: 2026-11-01',
    '更新: 2026-11-01',
    '最后强化: 2026-11-02',
    '强化次数: 3',
    '生存天数: 365',
    '遗忘阶段: 1',
    '作用域: global',
    '手改: true',
    '基因: []',
    '断言:',
    '  - 用户偏好冷硬叙事',
    '来源:',
    '  - "[[RAW/conversations/2026-11-01]]"',
    '---',
    '',
    '# 标题',
    '',
    '正文有 [[链接]] 与空行，必须逐字保留。',
    '',
  ].join('\r\n')
  const r = applyPageUpdates(fm, {
    category: '02-USER', today: '2026-11-30',
    assertions: ['用户偏好冷硬叙事', '用户早上七点起床'],
    // 误传 lint 字段也必须被硬挡
    重要度: 0.1, 状态: 'forgotten', 强化次数: 99,
  })
  assert.equal(r.changed, true)
  assert.equal(r.addedFrontmatter, false)
  assert.ok(r.text.includes('\r\n'), 'CRLF 保留')
  assert.equal(scalarLine(r.text, '重要度'), '0.7', 'lint 字段硬挡（误传不写）')
  assert.equal(scalarLine(r.text, '状态'), 'dormant')
  assert.equal(scalarLine(r.text, '强化次数'), '3')
  assert.equal(scalarLine(r.text, '最后强化'), '2026-11-02')
  assert.equal(scalarLine(r.text, '更新'), '2026-11-30', 'wiki 更新自己的字段')
  assert.ok(r.text.endsWith('正文有 [[链接]] 与空行，必须逐字保留。\r\n'), '正文逐字保留')

  // 存量页（无 fm）：补一套规范 frontmatter，正文原样
  const legacy = '# 旧页\n\n正文。\n'
  const r2 = applyPageUpdates(legacy, { category: '04-INSIGHTS', today: '2026-11-30', assertions: ['新断言'], sources: [] })
  assert.equal(r2.addedFrontmatter, true)
  assert.ok(r2.text.startsWith('---\n类型: wiki\n分类: 04-INSIGHTS\n'))
  assert.ok(r2.text.includes('生存天数: 90'), '04-INSIGHTS TTL')
  assert.ok(r2.text.endsWith(legacy), '无 fm 存量页正文原样')
  assert.deepEqual(parseWikiPage(r2.text, '04-INSIGHTS').meta.assertions, ['新断言'])
})

function scalarLine(text, key) {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!fm) return ''
  const line = fm[1].split(/\r?\n/).find((l) => new RegExp(`^\\s*${key}\\s*:`).test(l))
  return line ? line.replace(new RegExp(`^\\s*${key}\\s*:\\s*`), '').trim() : ''
}

// ── 16. prompt/归一 小项 ────────────────────────────────────────────

test('C2 wiki: prompt 带冲突三分类/5条上限/degraded 规则/现有页断言；renderPage 按分类 TTL', () => {
  const prompt = buildWikiPrompt({
    today: TODAY,
    rawFiles: [{ date: RAW_LATEST, content: '用户聊了写作。' }],
    memories: [{ id: 1, solidified: false, subject: '用户', predicate: '偏好', object: '轻快', source_ref: 'RAW/conversations/x', quote: '原话' }],
    degraded: true,
    existingPages: [{ key: '02-USER/用户画像', status: 'active', topic: '沟通', assertions: ['用户偏好冷硬叙事'], genes: [] }],
  })
  assert.ok(prompt.includes('ADD') && prompt.includes('MERGE') && prompt.includes('UPDATE') && prompt.includes('SKIP'))
  assert.ok(prompt.includes('每周最多新建 5 个页面'))
  assert.ok(prompt.includes('DEGRADED'))
  assert.ok(prompt.includes('用户偏好冷硬叙事'), '现有页断言进 prompt（冲突检测基准）')
  assert.ok(prompt.includes(`[[RAW/conversations/${RAW_LATEST}]]`))

  for (const [cat, ttl] of Object.entries({ '01-IDENTITY': 730, '02-USER': 365, '03-RELATIONSHIP': 180, '04-INSIGHTS': 90, '05-PROJECTS': 60 })) {
    const t = renderPage({ category: cat, title: 't', assertions: ['a'], body: 'b', today: TODAY })
    assert.ok(t.includes(`生存天数: ${ttl}`), `${cat} TTL=${ttl}`)
    assert.ok(t.includes('类型: wiki') && t.includes('作用域: global') && t.includes('手改: false'))
  }

  // YAML 特殊字符（冒号/井号）必须加引号，否则 Obsidian 的 frontmatter 会解析坏
  const tricky = renderPage({
    category: '02-USER', title: 'a: b', topic: '写作: 偏好 #1', summary: 'x: y',
    assertions: ['用户偏好: 冷硬 # 叙事'], body: 'b', today: TODAY,
  })
  assert.ok(tricky.includes('主题: "写作: 偏好 #1"'), '主题含特殊字符时加引号')
  const trickyMeta = parseWikiPage(tricky, '02-USER').meta
  assert.equal(trickyMeta.topic, '写作: 偏好 #1')
  assert.deepEqual(trickyMeta.assertions, ['用户偏好: 冷硬 # 叙事'], '断言含特殊字符仍可往返')
})

test('C2 wiki: prompt ```json 输出示例的称呼已转义（userName 含 " / \\ 仍可 JSON.parse；默认名不变）', () => {
  const exampleOf = (prompt) => {
    const block = /```json\n([\s\S]*?)```/.exec(prompt)
    assert.ok(block, 'prompt 必须含 ```json 输出示例块')
    return block[1]
  }
  for (const name of ['A"B', 'A\\B', 'A"B\\C', '用户']) {
    const prompt = buildWikiPrompt({ userName: name, today: TODAY })
    const body = exampleOf(prompt)
    // 关键回归：旧实现直接拼 userName ⇒ 含 " / \ 时这里 JSON.parse 抛错
    const parsed = JSON.parse(body)
    assert.equal(parsed.actions[0].frontmatter.断言[0], `${name}偏好轻快直接的表达`, `示例解码回原名：${name}`)
    assert.ok(prompt.includes(`对象「${name}」`), 'prose 里的称呼保持原样（不转义）')
    if (name !== '用户') assert.ok(body.includes('\\'), `JSON 字面量里应出现转义：${name}`)
  }
  // 默认名：示例渲染与旧版逐字一致（不引入多余转义）
  const def = exampleOf(buildWikiPrompt({ today: TODAY }))
  assert.ok(def.includes('"断言":["用户偏好轻快直接的表达"]'), '默认名不受影响')
})

// ── 17. 审计 W1-W4 回归（宿主内管线审计，2026-11-29）──────────────────

test('C2 wiki W1: 合法 JSON 但形状不对（{}/result/actions:{}...）⇒ no-shape 抛出退避，不写 state/INDEX/LOGS', async () => {
  const shapes = ['{}', '{"result":"ok"}', '{"actions":{}}', '{"pages":"x"}']
  // schema 层：记 index:-1 / no-shape；空数组仍是合法「无可提炼」
  for (const text of shapes) {
    const { actions, rejected } = parseWikiJson(text)
    assert.equal(actions.length, 0)
    assert.deepEqual(rejected, [{ index: -1, reason: 'no-shape' }], `${text} 应记 no-shape`)
  }
  assert.deepEqual(parseWikiJson('{"actions":[]}').rejected, [], '空 actions 是合法成功')
  assert.deepEqual(parseWikiJson('{"pages":[]}').rejected, [], '空 pages 是合法成功')

  for (const text of shapes) {
    const { dir, vault, state, paths } = setup()
    try {
      const indexBefore = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
      await assert.rejects(
        () => runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(text) }),
        /no-shape|输出不可用/,
      )
      assert.ok(!existsSync(join(state, 'wiki-inhost.json')), `${text}: 不写日期级 state（下次重试）`)
      assert.ok(!existsSync(join(state, 'last-wiki.json')), `${text}: 不写 last-wiki`)
      assert.ok(!existsSync(join(vault, '08-LOGS.md')), `${text}: 不写 08-LOGS`)
      assert.equal(readFileSync(join(vault, '07-INDEX.md'), 'utf8'), indexBefore, `${text}: 07-INDEX 不变`)
      assert.equal(readdirSync(join(vault, '04-INSIGHTS')).length, 0, `${text}: 不落任何页`)
      // 条件恢复后同一周重试能正常收尾 ⇒ 本周材料没有被"已处理"吞掉
      const retry = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm('{"actions":[]}') })
      assert.equal(retry.skippedRun, undefined)
      assert.equal(JSON.parse(readFileSync(join(state, 'wiki-inhost.json'), 'utf8')).lastProcessedDate, TODAY)
    } finally { cleanup(dir) }
  }
})

test('C2 wiki W2: 07-INDEX 基因表裸路径去重——已登记 gene 的重复 append 不再每周加行', async () => {
  const { dir, vault, paths } = setup({ raw: true, index: false })
  try {
    writeFileSync(join(vault, '07-INDEX.md'), [
      '# 07-INDEX · Wiki 当前主题目录', '',
      '## 分类索引', '',
      '- [[01-IDENTITY/]] — 我是谁',
      '- [[02-USER/]] — 对方是谁',
      '- [[02-USER/用户画像]] — 已有页', '',
      '## 主题热度', '',
      '## 基因索引', '',
      '> 可复用的关系/心理模式资产。', '',
      '| 基因 | 说明 | 页面 |',
      '|---|---|---|',
      '| `#gene:亲密-被看见-有边界` | 既有基因 | 02-USER/用户画像 |', '',
      '## 归档区', '',
      '| 页面 | 归档日期 | 遗忘阶段 |',
      '|---|---|---|',
      '',
    ].join('\n'), 'utf8')
    const pageFile = writePage(vault, '02-USER', '用户画像', baseFm({
      基因: ['#gene:亲密-被看见-有边界'],
      断言: ['用户偏好冷硬叙事'],
    }))
    const gene = '#gene:亲密-被看见-有边界'
    const countGene = (text) => text.split(gene).length - 1

    // 已登记（表格裸路径）+ 已列页 + 基因已在页上 ⇒ append 新断言不重复登记
    const s1 = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/用户画像',
      frontmatter: { 断言: ['用户喜欢清晨写作'] }, gene: [gene], sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s1.appended.length, 1, '新断言照常落盘')
    assert.deepEqual(s1.genes, [], '无新基因 ⇒ 不登记')
    assert.equal(s1.index.geneAdded, 0, '已登记 gene+已列页 ⇒ geneAdded=0（去重归一）')
    assert.equal(countGene(readFileSync(join(vault, '07-INDEX.md'), 'utf8')), 1, '索引里该基因仍只有一行')

    // 同一基因隔周再 append 新断言（force 重跑）⇒ 仍不重复加行
    const s2 = await runWikiPipeline({ paths, now: NOW, force: true, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/用户画像',
      frontmatter: { 断言: ['用户写作时偏好短句'] }, gene: [gene], sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s2.appended.length, 1)
    assert.equal(s2.index.geneAdded, 0, '第二次追加仍不重复登记')
    assert.equal(countGene(readFileSync(join(vault, '07-INDEX.md'), 'utf8')), 1)

    // 真正的新基因 ⇒ 登记一次；随后同一基因再 append 也不重复
    const newGene = '#gene:验证-去重-回归'
    const s3 = await runWikiPipeline({ paths, now: NOW, force: true, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/用户画像',
      frontmatter: { 断言: ['用户喜欢猫'] }, gene: [newGene], sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s3.index.geneAdded, 1, '新基因登记一次')
    const s4 = await runWikiPipeline({ paths, now: NOW, force: true, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/用户画像',
      frontmatter: { 断言: ['用户喜欢狗'] }, gene: [newGene], sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s4.index.geneAdded, 0, '已登记的新基因不重复加行')
    const after = readFileSync(join(vault, '07-INDEX.md'), 'utf8')
    assert.equal(after.split(newGene).length - 1, 1)
    assert.ok(after.includes('`#gene:亲密-被看见-有边界`'), '既有基因表原样保留')
    assert.ok(parseWikiPage(readFileSync(pageFile, 'utf8')).meta.assertions.includes('用户喜欢狗'))
  } finally { cleanup(dir) }
})

test('C2 wiki W3: UPDATE 替换串超过旧 300 上限仍完整保留（不静默截断历史尾部）', async () => {
  const target = '冷硬叙事'.repeat(25)      // 100 字（原断言）
  const c1 = '轻快写法'.repeat(40)          // 160 字
  const c2 = '短句留白'.repeat(20)          // 80 字
  const expected = `${target}；${c1}；${c2}（${TODAY} 修正）`
  assert.ok(expected.length > 300, `回归前提：替换串 ${expected.length} 字，超旧 300 上限`)

  const { dir, vault, paths } = setup()
  try {
    const file = writePage(vault, '02-USER', '用户画像', baseFm({ 断言: [target] }))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply([{
      op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/用户画像',
      targetAssertion: target, frontmatter: { 断言: [c1, c2] }, sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s.rewritten.length, 1)
    const meta = metaOf(file)
    assert.deepEqual(meta.assertions, [expected], '替换串逐字完整落盘（尾部新结论/修正标记不丢）')
    assert.ok(readFileSync(file, 'utf8').includes(expected))
  } finally { cleanup(dir) }

  // 超显式上限（1000 字）⇒ schema 拒收，不静默截断
  const tooLong = Array.from({ length: 5 }, (_, i) => `${'长'.repeat(199)}${i}`)
  const { actions, rejected } = parseWikiJson(jsonReply([{
    op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/用户画像',
    targetAssertion: '短原断言', frontmatter: { 断言: tooLong }, sourceRefs: [RAW_REF],
  }]), {
    existing: new Map([['02-USER/用户画像', { assertions: ['短原断言'], genes: [], status: 'active' }]]),
    rawDates: new Set([RAW_LATEST]), today: TODAY,
  })
  assert.equal(actions.length, 0)
  assert.match(rejected.map((r) => r.reason).join('\n'), /替换串超长/)
})

test('C2 wiki W4: 重复 wiki 键拒收（failed 报告）；数组块内注释不截断、后续断言不丢', async () => {
  const dupText = [
    '---',
    '类型: wiki',
    '分类: 02-USER',
    '主题: 沟通偏好',
    '状态: active',
    '断言:',
    '  - 用户偏好冷硬叙事',
    '断言:',
    '  - 用户早上七点起床',
    '---',
    '',
    '正文不动。',
    '',
  ].join('\n')
  const rej = applyPageUpdates(dupText, { category: '02-USER', today: '2026-11-30', assertions: ['新断言'] })
  assert.equal(rej.changed, false)
  assert.match(rej.rejected, /重复键「断言」/)
  assert.equal(rej.text, dupText, '重复键页一个字都不写（不把新断言写进第一块）')

  const commentText = [
    '---',
    '类型: wiki',
    '分类: 02-USER',
    '主题: 沟通偏好',
    '状态: active',
    '断言:',
    '  # 用户手写备注：下面两条都别删',
    '  - 用户偏好冷硬叙事',
    '',
    '  # 第二条备注',
    '  - 用户早上七点起床',
    '来源:',
    '  - "[[RAW/conversations/2026-11-01]]"',
    '---',
    '',
    '# 标题',
    '',
    '正文不动。',
    '',
  ].join('\n')
  const parsed = parseWikiPage(commentText, '02-USER')
  assert.deepEqual(parsed.meta.assertions, ['用户偏好冷硬叙事', '用户早上七点起床'],
    '块内注释（含首条项之前）不截断块、后续 `- ` 项不丢')
  const r = applyPageUpdates(commentText, {
    category: '02-USER', today: '2026-11-30',
    assertions: [...parsed.meta.assertions, '用户喜欢猫'],
  })
  assert.equal(r.changed, true)
  assert.ok(r.text.includes('# 用户手写备注：下面两条都别删'), '块内注释保留')
  assert.deepEqual(parseWikiPage(r.text, '02-USER').meta.assertions,
    ['用户偏好冷硬叙事', '用户早上七点起床', '用户喜欢猫'], '写回后项仍全部可读（无孤儿项）')
  assert.ok(r.text.includes('正文不动。'), '正文逐字保留')

  // pipeline 层：重复键页 append ⇒ failed 报告、文件字节不变；注释页 append 正常且不丢项
  const { dir, vault, paths } = setup()
  try {
    const dupFile = join(vault, '02-USER', '重复页.md')
    writeFileSync(dupFile, dupText, 'utf8')
    const before = readFileSync(dupFile, 'utf8')
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'MERGE', path: '02-USER/重复页',
      frontmatter: { 断言: ['用户喜欢猫'] }, sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s.failed.length, 1)
    assert.match(s.failed[0].reason, /重复键/)
    assert.equal(s.appended.length, 0)
    assert.equal(readFileSync(dupFile, 'utf8'), before, '重复键页不写入（字节不变）')
    assert.match(readFileSync(join(vault, '08-LOGS.md'), 'utf8'), /重复键/, 'failed 记进 08-LOGS 报告')

    const commentFile = join(vault, '02-USER', '注释页.md')
    writeFileSync(commentFile, commentText, 'utf8')
    const s2 = await runWikiPipeline({ paths, now: NOW, force: true, llmCall: makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/注释页',
      frontmatter: { 断言: ['用户喜欢猫'] }, sourceRefs: [RAW_REF],
    }])) })
    assert.equal(s2.appended.length, 1)
    assert.equal(s2.failed.length, 0)
    assert.deepEqual(metaOf(commentFile).assertions,
      ['用户偏好冷硬叙事', '用户早上七点起床', '用户喜欢猫'])
    assert.ok(readFileSync(commentFile, 'utf8').includes('# 第二条备注'), 'pipeline 写回也保留块内注释')
  } finally { cleanup(dir) }
})


// ── 18. C2 wiki 二审剩余低项（W5/W6/W7/W10/W12）─────────────────────

test('C2 wiki W5: 无 frontmatter 存量页视为 existing——append 走补 fm 分支（不再不可达）', async () => {
  const { dir, vault, paths } = setup()
  try {
    const legacy = join(vault, '02-USER', '旧页.md')
    writeFileSync(legacy, '# 旧页\n\n旧正文逐字保留。\n', 'utf8')
    const llm = makeLlm(jsonReply([{
      op: 'append', conflictClass: 'ADD', path: '02-USER/旧页',
      frontmatter: { 断言: ['用户偏好冷硬叙事'] }, sourceRefs: [RAW_REF],
    }]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm })
    assert.equal(s.failed.length, 0, `存量页 append 不该 failed：${JSON.stringify(s.failed)}`)
    assert.equal(s.appended.length, 1)
    assert.equal(s.appended[0].addedFrontmatter, true, 'append 走 applyPageUpdates 的补 fm 分支')
    assert.deepEqual(s.materials.legacyPages, ['02-USER/旧页'], '摘要显式列出存量页')
    const text = readFileSync(legacy, 'utf8')
    assert.ok(text.startsWith('---\n类型: wiki\n分类: 02-USER\n'), '补了规范 frontmatter')
    assert.ok(text.endsWith('# 旧页\n\n旧正文逐字保留。\n'), '正文原样保留')
    assert.deepEqual(metaOf(legacy).assertions, ['用户偏好冷硬叙事'], '断言回读一致')
    assert.ok(llm.prompts[0].includes('02-USER/旧页'), '存量页进 prompt（LLM 能选它做 append 目标）')
    assert.ok(llm.prompts[0].includes('存量页·无 frontmatter'), 'prompt 标注存量页')
    assert.match(readFileSync(join(vault, '08-LOGS.md'), 'utf8'), /存量页（无 frontmatter，append 时补 fm）: 1/)
  } finally { cleanup(dir) }
})

test('C2 wiki W6: prompt 给完整断言（不截断 120 字）+ 说明"复制整条" ⇒ 长断言可 UPDATE', () => {
  const longAssertion = '用户最近在写作时偏好更轻快直接的表达'.repeat(8)
  assert.ok(longAssertion.length > 120, `回归前提：断言 ${longAssertion.length} 字 > 旧截断阈值 120`)
  const prompt = buildWikiPrompt({
    today: TODAY, rawFiles: [], memories: [],
    existingPages: [{ key: '02-USER/用户画像', status: 'active', topic: '写作', assertions: [longAssertion], genes: [] }],
  })
  assert.ok(prompt.includes(longAssertion), '>120 字断言完整进 prompt（旧实现截断 ⇒ LLM 永远复制不出整条）')
  assert.ok(prompt.includes('复制整条'), '说明里明确要求复制整条')
  assert.ok(prompt.includes(`1. ${longAssertion}`), '断言编号逐条列出（而不是拼成一行）')
  // 长断言作为 targetAssertion 能通过逐字核验 ⇒ 可 UPDATE
  const { actions, rejected } = parseWikiJson(jsonReply([{
    op: 'rewrite', conflictClass: 'UPDATE', path: '02-USER/用户画像',
    targetAssertion: longAssertion, frontmatter: { 断言: ['用户现在偏好短句'] }, sourceRefs: [RAW_REF],
  }]), {
    existing: new Map([['02-USER/用户画像', { assertions: [longAssertion], genes: [], status: 'active' }]]),
    rawDates: new Set([RAW_LATEST]), today: TODAY,
  })
  assert.equal(rejected.length, 0, `长断言 UPDATE 不该被拒：${JSON.stringify(rejected)}`)
  assert.equal(actions.length, 1)
  assert.equal(actions[0].targetAssertion, longAssertion)
})

test('C2 wiki W7: 同时含单双引号的值 YAML 往返可逆（解析器解码 \\" 转义，不残留反斜杠）', () => {
  const tricky = '他说"好"\'吧: 这才是重点'
  const page = renderPage({ category: '02-USER', title: 't', assertions: [tricky], body: 'b', today: TODAY })
  assert.ok(page.includes('\\"'), '同时含单双引号时按标准 YAML 双引号转义输出')
  assert.deepEqual(parseWikiPage(page, '02-USER').meta.assertions, [tricky], '渲染→解析可逆（不残留 \\"）')
  // 编辑已有页：新增项的渲染同样可逆
  const base = renderRawPage(baseFm({ 断言: ['旧断言'] }))
  const r = applyPageUpdates(base, { category: '02-USER', today: '2026-11-30', assertions: ['旧断言', tricky] })
  assert.equal(r.changed, true)
  assert.deepEqual(parseWikiPage(r.text, '02-USER').meta.assertions, ['旧断言', tricky])
  // lint 解析侧共用同一份 stripYamlQuotes：直接喂转义标量也能解码
  const parsed = parseFrontmatter('---\n标题: "a: \\"b\\" \'c\'"\n---\n')
  assert.equal(parsed.fields['标题'].value, 'a: "b" \'c\'', '双引号标量里的 \\" 解码为 "')
  // 来源项的普通双引号往返不受影响（回归）
  const quotedSource = renderRawPage(baseFm({ 来源: ['[[RAW/conversations/2026-11-01]]'] }))
  assert.deepEqual(parseWikiPage(quotedSource, '02-USER').meta.sources, ['[[RAW/conversations/2026-11-01]]'])
})

test('C2 wiki W10: 固化候选按 importance 降序后截断（不再取 id 最小）', async () => {
  const { dir, state, paths } = setup({ memory: true })
  try {
    // 放宽固化闸门 ⇒ 三条都进「固化」出口，用 maxMemories=2 验证 top-2 按重要度
    writeFileSync(join(state, 'fact-memory.config.json'), JSON.stringify({
      solidify: { minImportance: 0, minRecall: 0, minAgeDays: 0 },
    }), 'utf8')
    const store = openMemoryStore(paths.memoryDb)
    const old = NOW.getTime() - 10 * 86_400_000
    const specs = [
      { predicate: 'p1', importance: 0.1 },
      { predicate: 'p2', importance: 0.9 },
      { predicate: 'p3', importance: 0.5 },
    ]
    for (const s of specs) {
      store.insert({
        subject: '用户', predicate: s.predicate, object: 'o', type: 'preference',
        source_ref: `RAW/conversations/${RAW_DATES[1]}`, quote: '原话', importance: s.importance,
      }, old)
    }
    store.close()

    const llm = makeLlm(jsonReply([]))
    const s = await runWikiPipeline({ paths, now: NOW, llmCall: llm, maxMemories: 2 })
    assert.equal(s.materials.memories.degraded, false, '走固化出口（非 degraded）')
    assert.deepEqual(s.materials.memories.ids, ['2', '3'], '按 importance 降序取 top-2（id 2=0.9, id 3=0.5）')
    assert.ok(llm.prompts[0].includes('memory#2') && llm.prompts[0].includes('memory#3'))
    assert.ok(!/memory#1\b/.test(llm.prompts[0]), 'id 最小但重要度最低的候选被截掉（注意示例里的 memory#12 不算）')
  } finally { cleanup(dir) }
})

test('C2 wiki W12: 共享实现（CATEGORY_TTL = lint DEFAULT_TTL / 无本地 FM_RE·stripQuotes）+ skip reason 统一', async () => {
  assert.equal(CATEGORY_TTL, DEFAULT_TTL, 'TTL 常量与 lint 同一份实现（对象引用相等）')
  const src = readFileSync(join(PKG_ROOT, 'lib', 'wiki', 'frontmatter.js'), 'utf8')
  assert.ok(src.includes("from '../lint/index.js'"), '引用 lint facade（共享下沉）')
  assert.ok(!/^const FM_RE/m.test(src), 'FM_RE 不再本地复制')
  assert.ok(!/function stripQuotes/.test(src), 'stripQuotes 不再本地复制')
  assert.ok(!/export const CATEGORY_TTL\s*=\s*\{/.test(src), 'TTL 常量不再本地复制')
  const { actions } = parseWikiJson(jsonReply([NEW_ACTION()]), { rawDates: new Set([RAW_LATEST]), today: TODAY })
  assert.equal(actions.length, 1, '共享重构后 schema 仍正常')

  // skip reason：wiki 与 lint/phase 服务统一为 instance-lock-not-owner
  const events = []
  const hook = mountWikiInHost(makeScope('{"actions":[]}'), {
    paths: {}, statePath: join(tmpdir(), 'never-used'),
    isEnabled: () => true,
    canWrite: () => false,
    log: (e, d) => events.push({ e, ...d }),
  })
  try {
    const r = await hook.run({ phase: 'wiki' }, { startedAt: NOW })
    assert.equal(r.skippedRun, true)
    assert.equal(r.reason, 'instance-lock-not-owner')
    assert.equal(events.find((x) => x.e === 'wiki-inhost-skip')?.reason, 'instance-lock-not-owner')
  } finally { hook.dispose() }
})
