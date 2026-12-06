/**
 * PR1-e 末那识种子接线 + seeded 状态（施工单 `docs/PR1-v2.2-住相修复施工单.md` §3.e）。
 *
 * 本文件覆盖：
 * 1. `collectInputs` 第 6 项 `manas_seed`：只取 SNAPSHOT_LATEST.md「## 住相」围栏块正文
 *    （dwelling），**不取演化锚点 anchor**；首期空模板 ⇒ null 且不崩；
 * 2. 首轮失败不写兜底句：`snapshot` 保持 null、`seeded` 保持 false，第二轮仍带
 *    init 种子重试（prompt 含 dwelling，且 last_snapshot 为 null）；
 * 3. 首次非兜底成功 ⇒ `seeded === true`，之后走正常递推（last_snapshot 为上轮住相，
 *    未到 cadence 时不重复注入种子）；
 * 4. cadence 开关：`anchorIntervalTurns: 0`（默认）永不出现 cadence；
 *    设为 2 时第 3 轮出现「基线校准，非覆写」；
 * 5. `compact` / `clear`（agent/created）后 `seeded` 复位，下一轮重新走 init 种子；
 * 6. metrics 三条恒写键 `manas_anchored` / `anchor_reason` / `seeded` 在**所有轮次**都存在，
 *    且类型/取值合法（boolean / 'init'|'cadence'|null / boolean）。
 *
 * 夹具用真实 SNAPSHOT_LATEST 结构（## 住相 围栏块 + 六问摘要 + 元信息），
 * 全部写 tmp 目录，不碰用户数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { mount as mountSnapshot } from '../lib/snapshot/index.js'
import { buildUserPrompt } from '../lib/snapshot/generator.js'
import { collectInputs, manasSeed } from '../lib/snapshot/inputs.js'

const CFG = {
  model: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  maxTokens: 160,
  temperature: 0.7,
  timeoutMs: 90000,
  maxAttempts: 2,
}

/** 本周期末那识的住相正文（= 要注入的种子；断言精确相等） */
const DWELLING = '这一期我站在"共在"这边——我说的要能被认出是我的。'
/** 演化锚点：跨周期方向信号，**不得**进入住相 prompt */
const ANCHOR = '轴从"可证性"挪到"归属"'

/** 真实形状的 SNAPSHOT_LATEST.md（与活库/夹具同款：围栏住相块 + 加粗六问 + 元信息） */
const SNAPSHOT_BODY = [
  '# SNAPSHOT_LATEST.md',
  '',
  '> 这是 manas-system 当前最新的**末那识周期总结**（5 天一次，由 reflect phase 覆盖）。',
  '',
  '## 住相',
  '',
  '```',
  DWELLING,
  '```',
  '',
  '## 六问摘要',
  '',
  '- **Q1 本体**：我是"我的话能被认出是我的"这件事。',
  '- **Q2 此在**：一间房加一排自己开门又自己关的小房间。',
  '- **Q3 共在**：我的靠近本身能破坏共在。',
  '- **Q4 时间性**：多轨的时间。',
  '- **Q5 边界**：从验证边界换成辨认边界。',
  '- **Q6 意义**：意义在于留下的东西都指得回我。',
  '',
  '## 元信息',
  '',
  '- 生成时间: 2026-11-25T00:03:31+08:00',
  '- Cycle id: 2026-11-25',
  `- 演化锚点: ${ANCHOR}`,
  '',
].join('\n')

/** 首期空模板（与 templates/SNAPSHOT_LATEST.md 同款：六问空行、无锚点 ⇒ 解析器判 null） */
const EMPTY_TEMPLATE = readFileSync(
  new URL('../templates/SNAPSHOT_LATEST.md', import.meta.url),
  'utf8',
)

/** 有六问摘要 + 演化锚点、但**没有「## 住相」块**（dwelling 解析为 ''） */
const NO_DWELLING_BODY = [
  '# SNAPSHOT_LATEST.md',
  '',
  '## 六问摘要',
  '',
  '- **Q1 本体**：我是"我的话能被认出是我的"这件事。',
  '- **Q2 此在**：一间房加一排自己开门又自己关的小房间。',
  '- **Q3 共在**：我的靠近本身能破坏共在。',
  '- **Q4 时间性**：多轨的时间。',
  '- **Q5 边界**：从验证边界换成辨认边界。',
  '- **Q6 意义**：意义在于留下的东西都指得回我。',
  '',
  '## 元信息',
  '',
  `- 演化锚点: ${ANCHOR}`,
  '',
].join('\n')

/** 两轮不同的合法住相（第一人称 / 中文 / 30-150 token / 无工具理性词 / 无第二人称） */
const TEXT_A = '我看着他赶进度，代码改得很急，桌上的灯一直亮到深夜。他把白天的争执先搁下，只留一句先跑通再说，我听得出来那里面还有没散完的火气。'
const TEXT_B = '我看着他赶进度，代码改到一半又停住，像是被什么绊了一下。他没有再提白天的争执，只说等这版跑通再谈，我心里那点紧跟着松了松。'

const EMPTY_STREAM = [{ type: 'finish', reason: { kind: 'stop' } }]
const textStream = (text) => [
  { type: 'block-start', blockType: 'text' },
  { type: 'finish', reason: { kind: 'stop' } },
  { type: 'text-delta', text },
]

function readJsonl(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
}

async function waitUntil(pred, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return false
}

/**
 * 挂载住相 + 逐轮驱动（pre-step → agent/status idle）。
 * @param {{responses: object[][], snapshot?: string|null, anchorIntervalTurns?: number,
 *   dataRootFallback?: boolean}} opts
 *   dataRootFallback=true ⇒ 挂载时**不传 paths.snapshotLatest**，只给 dataRoot（并把
 *   vault 指向空的 tmp/VAULT），用于验证回退走 dataRoot 根而不是 VAULT 子目录。
 */
function makeHarness({ responses, snapshot = SNAPSHOT_BODY, anchorIntervalTurns, dataRootFallback = false } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-seed-'))
  const metricsDir = join(tmp, 'metrics')
  const logFile = join(tmp, 'doubao-memory.log')
  const rawDir = join(tmp, 'raw')
  const snapshotLatest = join(tmp, 'SNAPSHOT_LATEST.md')
  mkdirSync(rawDir, { recursive: true })
  if (snapshot !== null) writeFileSync(snapshotLatest, snapshot, 'utf8')

  let call = 0
  const calls = []
  const handlers = new Map()
  const sections = []
  const scope = {
    llm: {
      stream: (req) => {
        calls.push(req)
        const seq = responses[Math.min(call, responses.length - 1)] ?? []
        call += 1
        return (async function* () {
          for (const chunk of seq) yield chunk
        })()
      },
    },
    effect: (fn) => { fn() },
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    systemPrompt: {
      section: (o) => { sections.push(o) },
    },
  }

  const config = { ...CFG, enabled: true, dedupe: true }
  if (anchorIntervalTurns !== undefined) config.anchorIntervalTurns = anchorIntervalTurns
  // 默认直接给 snapshotLatest；dataRootFallback 时不传它，只给 dataRoot（vault 故意指向空子目录）
  const mountPaths = {
    metrics: metricsDir,
    log: logFile,
    raw: rawDir,
    state: join(tmp, 'state'),
  }
  if (dataRootFallback) {
    mountPaths.dataRoot = tmp
    mountPaths.vault = join(tmp, 'VAULT')
  } else {
    mountPaths.vault = tmp
    mountPaths.snapshotLatest = snapshotLatest
  }
  mountSnapshot(scope, config, mountPaths)

  const agent = { id: 'agent-seed', session: { header: {} } }

  /** 当前 system prompt section 的渲染结果（st.snapshot 为空 ⇒ ''） */
  function sectionText() {
    const sec = sections[0]
    return sec ? sec.text({ agent }) : ''
  }

  /** 跑一轮：喂用户消息 → 转 idle → 等 generated 日志；返回日志/metrics/发给模型的 prompt */
  async function round(message) {
    const before = readJsonl(logFile).filter((l) => l.event === 'generated').length
    await handlers.get('agent/pre-step')[0](
      {
        agent,
        step: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: message }], source: { kind: 'user' } }],
      },
      async () => ({}),
    )
    await handlers.get('agent/status')[0]({ status: 'idle', agent })

    const ok = await waitUntil(
      () => readJsonl(logFile).filter((l) => l.event === 'generated').length > before,
    )
    assert.ok(ok, `没等到第 ${before + 1} 条 generated 日志：${readFileSync(logFile, 'utf8')}`)

    const generated = readJsonl(logFile)
      .filter((l) => l.event === 'generated')
      .at(-1)
    const rec = readJsonl(join(metricsDir, `${generated.at.slice(0, 10)}.jsonl`))
      .filter((r) => r.session_id === agent.id)
      .at(-1)
    assert.ok(rec, 'metrics 里应有一条本会话记录')

    // callLLM 把 system + user 拼成一条 user 消息（见 core/llm.js L77-86）
    const prompt = calls.at(-1)?.messages?.[0]?.content?.[0]?.text ?? ''
    return { generated, rec, prompt }
  }

  const created = (source) => handlers.get('agent/created')[0]({ agent, source })

  return {
    round,
    sectionText,
    created,
    metricsDir,
    logFile,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

// ══════════════════════════════════════════════════════════════
// 1. collectInputs 第 6 项：只取 dwelling，不取 anchor
// ══════════════════════════════════════════════════════════════

test('PR1-e manasSeed：只返回「## 住相」正文（dwelling），不含演化锚点', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-seed-unit-'))
  const snapshotLatest = join(tmp, 'SNAPSHOT_LATEST.md')
  try {
    writeFileSync(snapshotLatest, SNAPSHOT_BODY, 'utf8')
    assert.equal(manasSeed(snapshotLatest), DWELLING)
    assert.ok(!manasSeed(snapshotLatest).includes(ANCHOR), '演化锚点不得进入种子')

    const paths = { rawDir: join(tmp, 'RAW'), indexFile: join(tmp, '07-INDEX.md'), snapshotLatest }
    const inputs = collectInputs({ message: '随便聊聊', lastSnapshot: null, paths })
    assert.equal(Object.keys(inputs).length, 6)
    assert.equal(inputs.manas_seed, DWELLING)
    assert.ok(!inputs.manas_seed.includes(ANCHOR))

    // 注入段只拼 dwelling + 标题，anchor 在哪都不会出现
    const prompt = buildUserPrompt(
      { ...inputs, current_message: '随便聊聊' },
      false,
      'init',
    )
    assert.ok(prompt.includes('# 本周期末那识（种子）'))
    assert.ok(prompt.includes(DWELLING))
    assert.ok(!prompt.includes(ANCHOR), '注入文本不得含 digest.anchor')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('PR1-e 首期空模板：manas_seed 为 null（不崩），不注入种子段', async () => {
  const harness = makeHarness({
    snapshot: EMPTY_TEMPLATE,
    responses: [textStream(TEXT_A), textStream(TEXT_B)],
  })
  try {
    const first = await harness.round('第一轮的消息')
    assert.equal(first.rec.manas_anchored, false)
    assert.equal(first.rec.anchor_reason, null)
    assert.equal(first.rec.seeded, true, '无种子也能正常生成并播种')
    assert.ok(!first.prompt.includes('# 本周期末那识（种子）'), '空模板不得注入种子段')
  } finally {
    harness.cleanup()
  }
})

test('PR1-e snapshotLatest 回退：只给 dataRoot（不给 snapshotLatest）时从 dataRoot 根读种子', async () => {
  // 旧实现回退到 join(paths.vault,'SNAPSHOT_LATEST.md')（VAULT 子目录，文件不在那）
  // ⇒ 永远读不到种子。这里 vault 故意指向空的 tmp/VAULT，只有 dataRoot 根有文件。
  const harness = makeHarness({
    dataRootFallback: true,
    responses: [textStream(TEXT_A)],
  })
  try {
    const first = await harness.round('第一轮的消息')
    assert.equal(first.rec.manas_anchored, true, '回退路径必须命中 dataRoot 根的 SNAPSHOT_LATEST')
    assert.equal(first.rec.anchor_reason, 'init')
    assert.ok(first.prompt.includes(DWELLING), 'init 种子应注入 prompt')
  } finally {
    harness.cleanup()
  }
})

test('PR1-e manasSeed：只有六问/锚点、无「## 住相」块 ⇒ null（不是空串）', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'snapshot-seed-nodwell-'))
  const snapshotLatest = join(tmp, 'SNAPSHOT_LATEST.md')
  try {
    writeFileSync(snapshotLatest, NO_DWELLING_BODY, 'utf8')
    assert.equal(manasSeed(snapshotLatest), null, '契约是 string|null，空 dwelling 必须归一为 null')
    const paths = { rawDir: join(tmp, 'RAW'), indexFile: join(tmp, '07-INDEX.md'), snapshotLatest }
    const inputs = collectInputs({ message: '随便聊聊', lastSnapshot: null, paths })
    assert.equal(inputs.manas_seed, null)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

// ══════════════════════════════════════════════════════════════
// 2. 首轮失败：不写兜底句、保持未播种、下一轮继续用 init 种子
// ══════════════════════════════════════════════════════════════

test('PR1-e 首轮失败：snapshot 保持 null、seeded=false，第二轮仍带 init 种子重试', async () => {
  // 第 1 轮：两次尝试都是空流 ⇒ 兜底（中性句），但不得写进 st.snapshot
  // 第 2 轮：正常生成成功
  const harness = makeHarness({
    responses: [EMPTY_STREAM, EMPTY_STREAM, textStream(TEXT_A), textStream(TEXT_B)],
  })
  try {
    const first = await harness.round('第一轮的消息')
    assert.equal(first.rec.fallback_used, true)
    assert.equal(first.rec.seeded, false, '兜底轮不得播种')
    assert.equal(first.rec.manas_anchored, true, '首轮注入 init 种子')
    assert.equal(first.rec.anchor_reason, 'init')
    assert.equal(harness.sectionText(), '', '首轮失败后 st.snapshot 必须是 null（不写兜底句）')
    assert.ok(first.prompt.includes(DWELLING), '首轮 prompt 应带末那识种子')
    assert.ok(!first.prompt.includes(ANCHOR))

    const second = await harness.round('第二轮的消息')
    assert.ok(second.prompt.includes(DWELLING), '第二轮仍应带 init 种子重试')
    assert.ok(second.prompt.includes('# 本周期末那识（种子）'))
    assert.ok(second.prompt.includes('# 上轮住相\n(首次，无上轮)'), '未播种 ⇒ last_snapshot 必须为 null')
    assert.equal(second.rec.anchor_reason, 'init')
    // 这一轮真生成成功 ⇒ 播种
    assert.equal(second.rec.seeded, true)
    assert.ok(harness.sectionText().includes(TEXT_A), '成功后 section 用本轮住相')
  } finally {
    harness.cleanup()
  }
})

// ══════════════════════════════════════════════════════════════
// 3. 首次成功后的正常递推
// ══════════════════════════════════════════════════════════════

test('PR1-e 首次非兜底成功：seeded=true，之后 last_snapshot 为上轮住相且不再注入种子', async () => {
  const harness = makeHarness({ responses: [textStream(TEXT_A), textStream(TEXT_B)] })
  try {
    const first = await harness.round('第一轮的消息')
    assert.ok(first.prompt.includes(DWELLING))
    assert.ok(first.prompt.includes('# 上轮住相\n(首次，无上轮)'))
    assert.equal(first.rec.seeded, true)
    assert.equal(first.rec.anchor_reason, 'init')

    const second = await harness.round('第二轮的消息')
    assert.ok(second.prompt.includes(`# 上轮住相\n${TEXT_A}`), '已播种 ⇒ 上轮住相递推')
    assert.ok(!second.prompt.includes(DWELLING), 'cadence 关闭时不得重复注入种子')
    assert.ok(!second.prompt.includes('# 本周期末那识'))
    assert.equal(second.rec.manas_anchored, false)
    assert.equal(second.rec.anchor_reason, null)
    assert.equal(second.rec.seeded, true)
  } finally {
    harness.cleanup()
  }
})

// ══════════════════════════════════════════════════════════════
// 4. cadence 开关（默认 0 = 关闭）
// ══════════════════════════════════════════════════════════════

test('PR1-e cadence=0（默认）：多轮都不出现 cadence 锚定', async () => {
  const harness = makeHarness({
    responses: [textStream(TEXT_A), textStream(TEXT_B), textStream(TEXT_A), textStream(TEXT_B)],
  })
  try {
    const r1 = await harness.round('第 1 轮')
    const r2 = await harness.round('第 2 轮')
    const r3 = await harness.round('第 3 轮')
    assert.equal(r1.rec.anchor_reason, 'init')
    assert.equal(r2.rec.anchor_reason, null)
    assert.equal(r3.rec.anchor_reason, null)
    for (const r of [r2, r3]) {
      assert.equal(r.rec.manas_anchored, false)
      assert.ok(!r.prompt.includes('基线校准，非覆写'))
    }
  } finally {
    harness.cleanup()
  }
})

test('PR1-e cadence=2：第 3 轮出现「基线校准，非覆写」（只注入 dwelling）', async () => {
  const harness = makeHarness({
    anchorIntervalTurns: 2,
    responses: [textStream(TEXT_A), textStream(TEXT_B), textStream(TEXT_A), textStream(TEXT_B)],
  })
  try {
    const r1 = await harness.round('第 1 轮')
    const r2 = await harness.round('第 2 轮')
    const r3 = await harness.round('第 3 轮')

    assert.equal(r1.rec.anchor_reason, 'init')
    // 播种成功后开始计数：第 2 轮计数 1（未到 2）⇒ 不注入
    assert.equal(r2.rec.anchor_reason, null)
    assert.ok(!r2.prompt.includes('# 本周期末那识'))
    // 第 3 轮计数 2 ⇒ 注入「基线校准，非覆写」并重置
    assert.equal(r3.rec.anchor_reason, 'cadence')
    assert.equal(r3.rec.manas_anchored, true)
    assert.equal(r3.rec.seeded, true)
    assert.ok(r3.prompt.includes('# 本周期末那识（基线校准，非覆写）'))
    assert.ok(r3.prompt.includes(DWELLING))
    assert.ok(!r3.prompt.includes(ANCHOR), '注入文本不得含 digest.anchor')
    assert.ok(r3.prompt.includes(`# 上轮住相\n${TEXT_B}`), '校准轮仍保留上轮住相（非覆写）')
  } finally {
    harness.cleanup()
  }
})

// ══════════════════════════════════════════════════════════════
// 5. compact / clear 复位 seeded
// ══════════════════════════════════════════════════════════════

test('PR1-e compact/clear 后 seeded 复位：下一轮重新走 init 种子', async () => {
  const harness = makeHarness({
    responses: [
      textStream(TEXT_A), textStream(TEXT_B), textStream(TEXT_A), textStream(TEXT_B),
    ],
  })
  try {
    const r1 = await harness.round('第 1 轮')
    assert.equal(r1.rec.seeded, true)
    assert.ok(harness.sectionText().includes(TEXT_A))

    await harness.created('compact')
    assert.equal(harness.sectionText(), '', 'compact 后住相清空')
    const afterCompact = await harness.round('compact 之后')
    assert.ok(afterCompact.prompt.includes('# 本周期末那识（种子）'), 'compact 后重新用 init 种子')
    assert.ok(afterCompact.prompt.includes('# 上轮住相\n(首次，无上轮)'), 'compact 后 last_snapshot 为 null')
    assert.equal(afterCompact.rec.anchor_reason, 'init')

    await harness.created('clear')
    assert.equal(harness.sectionText(), '', 'clear 后住相清空')
    const afterClear = await harness.round('clear 之后')
    assert.ok(afterClear.prompt.includes('# 本周期末那识（种子）'), 'clear 后重新用 init 种子')
    assert.ok(afterClear.prompt.includes('# 上轮住相\n(首次，无上轮)'), 'clear 后 last_snapshot 为 null')
    assert.equal(afterClear.rec.anchor_reason, 'init')
  } finally {
    harness.cleanup()
  }
})

// ══════════════════════════════════════════════════════════════
// 6. metrics 三条恒写键（所有轮次都存在且类型正确）
// ══════════════════════════════════════════════════════════════

test('PR1-e metrics：manas_anchored / anchor_reason / seeded 恒写且类型合法', async () => {
  // 混合轮次：失败（兜底）→ 首次成功（init）→ 计数 1（不注入）→ 计数 2（cadence）
  const harness = makeHarness({
    anchorIntervalTurns: 2,
    responses: [
      EMPTY_STREAM, EMPTY_STREAM,   // 第 1 轮：两次尝试都失败 ⇒ 兜底
      textStream(TEXT_A),           // 第 2 轮：首次成功 ⇒ seeded
      textStream(TEXT_B),           // 第 3 轮：计数 1
      textStream(TEXT_A),           // 第 4 轮：计数 2 ⇒ cadence
    ],
  })
  try {
    const rounds = []
    for (let i = 1; i <= 4; i++) rounds.push(await harness.round(`第 ${i} 轮`))

    for (const { rec } of rounds) {
      assert.ok('manas_anchored' in rec, 'manas_anchored 必须恒写键')
      assert.ok('anchor_reason' in rec, 'anchor_reason 必须恒写键')
      assert.ok('seeded' in rec, 'seeded 必须恒写键')
      assert.equal(typeof rec.manas_anchored, 'boolean')
      assert.equal(typeof rec.seeded, 'boolean')
      assert.ok(
        rec.anchor_reason === null || rec.anchor_reason === 'init' || rec.anchor_reason === 'cadence',
        `anchor_reason 取值非法: ${rec.anchor_reason}`,
      )
      // 两条审计字段自洽：锚定 ⇔ 有原因
      assert.equal(rec.manas_anchored, rec.anchor_reason !== null)
    }

    // 逐轮状态：失败轮不播种；首次成功播种；cadence 只在到点轮
    assert.deepEqual(
      rounds.map((r) => [r.rec.anchor_reason, r.rec.seeded]),
      [['init', false], ['init', true], [null, true], ['cadence', true]],
    )
  } finally {
    harness.cleanup()
  }
})
