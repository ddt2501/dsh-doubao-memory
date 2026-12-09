/**
 * PR1-c 相层纯度护栏（施工单 `docs/PR1-v2.2-住相修复施工单.md` §1.2 / §3.c）。
 *
 * 背景：住相第 5 项输入「相关主题」曾被 JitRL 的长期重要性分（0-100 recall credit）
 * 主导 —— 排序 0.2·字面 + 0.8·信用，且 `credit >= 70` 时**零字面重合**也能入选。
 * 实测 511 条真实住相当输入只产出 9 种结果，前三种覆盖 89.4%（「相关主题」已事实恒定）。
 * 红线：`07-INDEX.md` L43「住相不接 JitRL」——**任何数值分不得进入相层生成输入**。
 *
 * 本文件覆盖：
 * 1. 静态：`lib/snapshot/**` 源码**全文**不得出现 `recall-credit`（封死"不 import 但直接
 *    readFileSync 该 JSON + 内联 0.2/0.8 排序"的绕过路线）；
 * 2. 静态：`generator.js` / `inputs.js` 不得 import `store.js` 或 metrics 路径
 *    （生成路径只写不读 metrics）；
 * 3. 行为：21 个主题 + 13 个旧高分量（同时放进 `<tmp>/recall-credit.json` 与
 *    `<tmp>/state/recall-credit.json`），零字面重合的消息 ⇒ `relevantThemes` 返回 null；
 *    mount 级再断言 `relevant_themes_null === true`；
 * 4. 行为：纯字面排序正确（真实重合的主题排前面）；
 * 5. 接线：metrics 三字段逐轮写入；count/hash 基于**入选 desc 数组**
 *    （desc 自身含「；」时 count 仍是 3，hash 基于完整描述）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { relevantThemes, relevantThemeItems } from '../lib/snapshot/inputs.js'
import { mount as mountSnapshot } from '../lib/snapshot/index.js'
import { charOverlap } from '../lib/core/text.js'

const SNAPSHOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'snapshot')

function snapshotFiles() {
  return readdirSync(SNAPSHOT_DIR, { recursive: true })
    .map((f) => String(f))
    .filter((f) => f.endsWith('.js'))
}

function sourceOf(file) {
  return readFileSync(join(SNAPSHOT_DIR, file), 'utf8')
}

/** 粗取 import/export 语句里的模块说明符（静态 import 与 re-export） */
function importSpecifiers(src) {
  return [...src.matchAll(/\b(?:import|export)\b[^'"\n]*?['"]([^'"]+)['"]/g)].map((m) => m[1])
}

// ─────────────────── 1. 静态：不接 credit（含绕过路线）───────────────────

test('PR1-c 纯度：lib/snapshot/** 源码全文不得出现 recall-credit（不 import 也不能直接读）', () => {
  const files = snapshotFiles()
  assert.ok(files.length >= 5, `应扫到 snapshot 源文件，实际: ${files.join(',')}`)
  for (const file of files) {
    const src = sourceOf(file)
    // 强断言：连"读文件路径字符串"都不允许 —— 封死 readFileSync('.../recall-credit.json')
    // + 内联 0.2/0.8 排序这种不 import 的绕过版
    assert.ok(
      !/recall-credit/i.test(src),
      `${file} 源码出现 recall-credit —— credit（数值分）不得进入相层`,
    )
    for (const spec of importSpecifiers(src)) {
      assert.ok(
        !/recall-credit/.test(spec),
        `${file} 不得 import「${spec}」`,
      )
    }
    // 双保险：也不得调用该模块的加载函数
    assert.ok(
      !/loadRecallCredit\s*\(/.test(src),
      `${file} 不得调用 loadRecallCredit（相层不读 credit 文件）`,
    )
  }
})

// ─────────────────── 2. 静态：生成路径只写不读 metrics ───────────────────

test('PR1-c 纯度：generator.js / inputs.js 不 import store.js 或 metrics', () => {
  for (const file of ['generator.js', 'inputs.js']) {
    const specs = importSpecifiers(sourceOf(file))
    for (const spec of specs) {
      assert.ok(
        !/(^|\/)store\.js$/.test(spec),
        `${file} 不得 import「${spec}」—— 生成路径只写不读 metrics`,
      )
      assert.ok(
        !/metrics/i.test(spec),
        `${file} 不得 import「${spec}」—— metrics 只能单向流出，不回生成决策`,
      )
    }
  }
})

// ─────────────────── 3. 行为：旧高分量不能激活旧行为 ───────────────────

const HIGH_CREDIT_TOPICS = 13

function writeIndex(file, count) {
  const lines = []
  for (let i = 1; i <= count; i++) {
    lines.push(`- [[05-PROJECTS/主题-${String(i).padStart(2, '0')}]] — 第${i}号主题 内容${i}`)
  }
  writeFileSync(file, `${lines.join('\n')}\n`)
}

test('PR1-c 行为：21 个主题 + 13 个旧高分量（磁盘上的 credit 文件），零重合 ⇒ null 且 metrics 为 null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-purity-'))
  try {
    const file = join(dir, '07-INDEX.md')
    writeIndex(file, 21)
    mkdirSync(join(dir, 'state'), { recursive: true })

    // 模拟存量数据：前 13 个主题各 95 分（旧版 >=70 ⇒ 零重合也放行）
    const legacyCredit = {}
    for (let i = 1; i <= HIGH_CREDIT_TOPICS; i++) {
      legacyCredit[`第${i}号主题 内容${i}`] = 95
    }
    // 两处都放：旧实现读的是 <state>/recall-credit.json，旁路实现可能读 <dataRoot>/ 根
    writeFileSync(join(dir, 'recall-credit.json'), JSON.stringify({ version: 1, updatedAt: '2026-12-07T00:00:00Z', topics: legacyCredit }))
    writeFileSync(join(dir, 'state', 'recall-credit.json'), JSON.stringify({ version: 1, updatedAt: '2026-12-07T00:00:00Z', topics: legacyCredit }))

    // 'zzzz' 与所有主题描述零字面重合（描述只有汉字/数字）
    const picked = relevantThemes(file, 'zzzz', 3, 100, legacyCredit)
    assert.equal(picked, null, `零字面重合时必须是 null，实际: ${picked}`)

    // 即使换一条纯符号/英文的消息，也不得凭空召回
    //（注意：message 里不能带空格——charOverlap 按字符集算，空格会与描述里的空格"重合"）
    assert.equal(relevantThemes(file, 'zzzz@@@', 3, 100, legacyCredit), null)

    // mount 级：真实住相生成路径也必须记录 relevant_themes_null === true
    //（磁盘上有两份 credit 文件 + 消息零重合，旧行为会拿高分量去"召回"）
    const rec = await generateOnce({ vault: dir, stateDir: join(dir, 'state'), message: 'zzzz', agentId: 'agent-purity-null' })
    assert.equal(rec.relevant_themes_null, true)
    assert.equal(rec.relevant_themes_count, 0)
    assert.equal(rec.relevant_themes_combo_hash, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ─────────────────── 4. 行为：纯字面排序正确 ───────────────────

test('PR1-c 行为：字面命中排序正确（真实重合的主题排前面）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-purity-rank-'))
  try {
    const file = join(dir, '07-INDEX.md')
    writeFileSync(file, [
      '- [[05-PROJECTS/跑步]] — 跑步 配速 马拉松 训练',
      '- [[05-PROJECTS/冷硬叙事]] — 冷硬叙事风格',
      '- [[05-PROJECTS/养猫]] — 养猫 日常 铲屎',
      '- [[05-PROJECTS/杂项]] — 杂项 归档',
      // 字面命中但 sim 较低（与消息只共享「叙/事」两个字 ⇒ sim=0.5）：
      // 它是下面「99 分 credit 不得改变排序」的诱饵
      '- [[05-PROJECTS/叙事理论]] — 叙事理论',
      '',
    ].join('\n'))

    const message = '我想聊聊冷硬叙事的写法'
    // 旧 credit 数据仍在（并且故意压在无关主题 / 低 sim 命中主题上）—— 必须完全不起作用
    const legacyCredit = { '跑步 配速 马拉松 训练': 99, '养猫 日常 铲屎': 99, '叙事理论': 99 }
    // PR1-d 补充：磁盘上也放一份 recall-credit.json（两份路径都放，封死"只改排序"的变体）。
    // 该字段给字面命中但 sim 较低的「叙事理论」99 分：若排序被 credit 影响，
    // 它会越过 sim 更高的「冷硬叙事风格」排到第一。
    mkdirSync(join(dir, 'state'), { recursive: true })
    const creditJson = JSON.stringify({
      version: 1, updatedAt: '2026-12-07T00:00:00Z', topics: { '叙事理论': 99 },
    })
    writeFileSync(join(dir, 'recall-credit.json'), creditJson)
    writeFileSync(join(dir, 'state', 'recall-credit.json'), creditJson)

    // 单元层：relevantThemeItems 的排序必须**纯按 sim**
    const items = relevantThemeItems(file, message, 3)
    assert.deepEqual(items, ['冷硬叙事风格', '叙事理论'], `排序必须纯按 sim: ${JSON.stringify(items)}`)
    const sims = items.map((d) => charOverlap(message, d))
    assert.ok(sims.every((s) => s > 0), `返回值只能是字面命中项: ${JSON.stringify(items)}`)
    for (let i = 1; i < sims.length; i++) {
      assert.ok(sims[i - 1] > sims[i], `应按字面重合度严格降序: ${JSON.stringify(items)} ⇒ ${sims}`)
    }
    // 若「只改排序、不恢复 credit>=70 过滤」的变体生效，99 分的低 sim 项会窜到第一
    assert.equal(items[0], '冷硬叙事风格', `99 分 credit 不得改变排序: ${JSON.stringify(items)}`)

    const out = relevantThemes(file, message, 3, 100, legacyCredit)
    assert.ok(out, '应有字面命中')
    const descs = out.split('；')
    assert.deepEqual(descs, items, `relevantThemes 与 relevantThemeItems 排序应一致: ${out}`)
    assert.equal(descs[0], '冷硬叙事风格', `字面重合最高的应排第一: ${out}`)
    assert.ok(!out.includes('跑步'), `零字面重合的高信用主题不得入选: ${out}`)
    assert.ok(!out.includes('养猫'), `零字面重合的高信用主题不得入选: ${out}`)
    assert.ok(out.includes('叙事理论'), `字面命中的低 sim 主题仍应入选（只是不排第一）: ${out}`)

    // 返回的每一项都必须是真实字面命中，且按 sim 降序
    const outSims = descs.map((d) => charOverlap(message, d))
    assert.ok(outSims.every((s) => s > 0), `返回值只能是字面命中项: ${out}`)
    for (let i = 1; i < outSims.length; i++) {
      assert.ok(outSims[i - 1] >= outSims[i], `应按字面重合度降序: ${out}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ─────────────────── 5. 接线：逐轮观测字段写进 metrics ───────────────────

const GOOD_TEXT = '我看到他在赶进度，话很短，要的是直接给方案，不用我铺垫。他今天像是在等一个确定的答复，我把手里的事先放下。'

function sha12(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

/** combo_hash 的算法契约：完整 desc 数组排序后用 `\n` 拼接再 sha256 前 12 位 */
function comboHashOf(descs) {
  return sha12([...descs].sort().join('\n'))
}

function readJsonl(file) {
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

async function waitUntil(pred, timeoutMs = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

/**
 * 跑一轮完整住相生成（pre-step 记消息 → idle 后台生成），返回该会话的 metrics 记录。
 * vault 下需事先写好 07-INDEX.md。
 */
async function generateOnce({ vault, message, agentId = 'agent-purity', stateDir }) {
  const metricsDir = join(vault, 'metrics')
  const logFile = join(vault, 'doubao-memory.log')
  const rawDir = join(vault, 'raw')
  mkdirSync(rawDir, { recursive: true })

  const handlers = new Map()
  const scope = {
    llm: {
      stream: () => (async function* () {
        yield { type: 'block-start', blockType: 'text' }
        yield { type: 'finish', reason: { kind: 'stop' } }
        yield { type: 'text-delta', text: GOOD_TEXT }
      })(),
    },
    effect: (fn) => { fn() },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: { section: () => {} },
  }

  mountSnapshot(scope, { enabled: true, dedupe: true }, {
    vault, metrics: metricsDir, log: logFile, raw: rawDir, state: stateDir ?? join(vault, 'state'),
  })

  const agent = { id: agentId, session: { header: {} } }
  await handlers.get('agent/pre-step')[0](
    {
      agent,
      step: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: message }], source: { kind: 'user' } }],
    },
    async () => ({}),
  )
  await handlers.get('agent/status')[0]({ status: 'idle', agent })

  const ok = await waitUntil(() => readJsonl(logFile).some((l) => l.event === 'generated'))
  assert.ok(ok, '3s 内没等到 generated 日志')
  const generated = readJsonl(logFile).find((l) => l.event === 'generated')
  const date = generated.at.slice(0, 10)
  const rec = readJsonl(join(metricsDir, `${date}.jsonl`)).find((r) => r.session_id === agentId)
  assert.ok(rec, 'metrics 里应有一条记录')
  return rec
}

test('PR1-c 接线：combo_hash 对顺序不敏感（描述排序后 hash）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-purity-metrics-'))
  try {
    // 顺序敏感用例：消息与「跑步…」的重合度更高（1.0），它会排在拼接结果的第一位；
    // combo_hash 必须对描述**排序后**再 hash，否则同一组合换个顺序就成了新组合。
    writeFileSync(join(tmp, '07-INDEX.md'), [
      '- [[05-PROJECTS/跑步]] — 跑步 配速 马拉松',
      '- [[05-PROJECTS/冷硬叙事]] — 冷硬叙事风格',
      '',
    ].join('\n'))

    const rec = await generateOnce({ vault: tmp, message: '跑步配速马拉松冷硬叙事', agentId: 'agent-purity' })
    assert.equal(rec.relevant_themes_null, false)
    assert.equal(rec.relevant_themes_count, 2)
    assert.match(rec.relevant_themes_combo_hash, /^[0-9a-f]{12}$/)
    assert.equal(rec.relevant_themes_combo_hash, comboHashOf(['冷硬叙事风格', '跑步 配速 马拉松']))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('PR1-c 接线：desc 自带「；」时 count 仍为 3、hash 基于完整 desc（不再 split 拼接串）', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-purity-semicolon-'))
  try {
    const descs = ['冷硬；叙事风格', '跑步；配速 马拉松', '养猫；日常']
    writeFileSync(join(tmp, '07-INDEX.md'), [
      `- [[05-PROJECTS/冷硬]] — ${descs[0]}`,
      `- [[05-PROJECTS/跑步]] — ${descs[1]}`,
      `- [[05-PROJECTS/养猫]] — ${descs[2]}`,
      '',
    ].join('\n'))

    const message = '冷硬叙事风格 跑步配速马拉松 养猫日常'

    // 单元层：入选条目是 3 个完整 desc，内部「；」保留（顺序按字面重合度）
    const items = relevantThemeItems(join(tmp, '07-INDEX.md'), message, 3)
    assert.equal(items.length, 3, `应返回 3 条完整 desc: ${JSON.stringify(items)}`)
    assert.deepEqual([...items].sort(), [...descs].sort(), `desc 内部「；」应完整保留: ${JSON.stringify(items)}`)

    // 接线层：旧实现 split('；') 会把 3 条数成 6 段；现在必须为 3
    const rec = await generateOnce({ vault: tmp, message, agentId: 'agent-purity-semicolon' })
    assert.equal(rec.relevant_themes_null, false)
    assert.equal(rec.relevant_themes_count, 3)
    assert.equal(rec.relevant_themes_combo_hash, comboHashOf(descs))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
