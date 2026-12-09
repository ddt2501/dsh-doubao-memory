/**
 * P0 回归测试（2026-11-28 · F1 任务截断 / F2 路径错指 / 任务正文落盘）。
 *
 * ## 背景（为什么这些断言必须存在）
 *
 * - **F1**：`extractPrompt` 原来取"第一个 ``` 围栏对"。四份 prompt 的外层围栏
 *   从未闭合、正文里又嵌了输出格式围栏 ⇒ 在第一个内层围栏处就截断，
 *   实际只投递协议的 30%（wiki）/ 27%（lint）/ 66%（ingest）/ 55%（reflect）。
 *   截断后 wiki 没有 `08-LOGS`/frontmatter/memory-export，lint 没有公式/白名单，
 *   reflect 没有「输出 B」，ingest 没有「写格式」——LLM 照着半截协议跑。
 * - **F2**：`placeholders.js` 在 `{PKG}` 展开后又把包路径改写成 `{DATA}`，
 *   任务里的 `{PKG}\docs\LLM_WIKI_DSH.md` / `RUNTIME\scripts\memory-export.mjs` /
 *   `RUNTIME\manas-system\PROTOCOL.md` 全指向 dataRoot 下**不存在**的位置。
 * - **E1/E2**（独立审计提出的中危边界，2026-11-28 加固）：
 *   E1 哨兵必须**独立成行**（裸 `indexOf` 会把前言里提到的字样当区段起点），
 *   且多于一对独立成行哨兵时 **fail-closed**（抛错，不静默取第一对）；
 *   E2 缺外层收尾围栏时不能把正文内层收尾围栏当外层围栏删掉。
 *
 * ## 断言取向
 *
 * 不用"长度 > 100"这种弱断言（旧测试就是这么漏掉 F1 的），而是：
 *   1. 四相任务**含协议尾段**（截断时物理上不可能出现）；
 *   2. 四相任务**含各自的关键段**（wiki: memory-export/08-LOGS/frontmatter；
 *      lint: 公式/白名单；reflect: 输出 B；ingest: RAW 写格式）；
 *   3. 任务长度达到完整协议的绝对下限；
 *   4. 正文里的嵌套围栏保留（证明没有被二次清洗）；
 *   5. 每个 `{PKG}` 引用展开成**存在**的包内路径，且没有被改写成 dataRoot 路径；
 *   6. spawn 前落盘的任务正文文件真实可读。
 *
 * 全部只读包内文件；写操作只落 `mkdtemp` 临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { extractPrompt, readPhases, TASK_BEGIN, TASK_END } from '../lib/memory-system.js'
import { taskOf, writeTaskSnapshot } from '../lib/phases/service.js'
import { expand } from '../lib/placeholders.js'
import { PACKAGE_ROOT } from '../lib/paths.js'

const REGISTRY = join(PACKAGE_ROOT, 'RUNTIME', 'manas-system', 'REGISTRY.json')
const CFG = { userName: '用户', assistantName: '助手' }

/** 临时人格目录（任务里 {DATA} 会展开到这儿；不需要真的存在） */
const DATA_ROOT = join(tmpdir(), 'phase-delivery-data')
/** 生产同一条解析路径：REGISTRY → promptFile → extractPrompt → expand */
const PATHS = { root: PACKAGE_ROOT, dataRoot: DATA_ROOT }
const PHASES = readPhases(REGISTRY)
const PHASE = Object.fromEntries(PHASES.map((p) => [p.phase, p]))

/** 每份协议"如果被截断就必然缺失"的收尾段（完整投递的物理证据） */
const TAILS = {
  ingest: '4. **不**读 VAULT 已有 wiki',
  wiki: '4. **不**写超过 5 个新 Wiki 条目/周',
  lint: '5. **只改白名单字段**',
  reflect: '4. **不**改 VAULT 内容',
}

/** 每份协议必须出现的关键段（对应 F1 报告里"丢掉的那些"） */
const KEY_SEGMENTS = {
  ingest: ['## 写格式', 'RAW\\conversations', 'moodLow', '## 关键约束'],
  wiki: ['memory-export.mjs', '08-LOGS', 'frontmatter', '断言', '## 关键约束'],
  lint: ['half_life', 'exp(-days', '白名单', 'TTL', '## 关键约束'],
  reflect: ['输出 B', 'SNAPSHOT_LATEST', 'evolution_anchor', '## 关键约束'],
}

/** 完整协议的绝对长度下限（截断版实测：ingest 1717 / wiki 1285 / lint 970 / reflect 1778） */
const MIN_TASK_CHARS = { ingest: 2400, wiki: 4000, lint: 3400, reflect: 3000 }

function rawPrompt(phase) {
  const abs = join(PACKAGE_ROOT, String(PHASE[phase].promptFile))
  assert.ok(existsSync(abs), `${phase} 的 promptFile 存在：${abs}`)
  return readFileSync(abs, 'utf8')
}

test('REGISTRY: 四个 phase 都能拿到 promptFile', () => {
  assert.equal(PHASES.length, 4, `REGISTRY phases 数量 = ${PHASES.length}`)
  for (const name of Object.keys(TAILS)) {
    assert.ok(PHASE[name], `REGISTRY 里有 ${name}`)
    assert.ok(String(PHASE[name].promptFile ?? '').length > 0, `${name} 有 promptFile`)
  }
})

test('F1: 四份 prompt 都有成对哨兵，冻结在正文之外', () => {
  for (const name of Object.keys(TAILS)) {
    const raw = rawPrompt(name)
    const begin = raw.indexOf(TASK_BEGIN)
    const end = raw.indexOf(TASK_END)
    assert.ok(begin >= 0 && end > begin, `${name} 有 ${TASK_BEGIN} / ${TASK_END}`)
    assert.equal(raw.indexOf(TASK_BEGIN, begin + 1), -1, `${name} 只有一个 TASK:BEGIN`)
    // 哨兵必须在围栏外面：BEGIN 之后第一行就是开围栏，正文第一行是 [schedule@...
    assert.match(raw.slice(begin + TASK_BEGIN.length, end).trimStart(), /^```/, `${name} 哨兵包住的是任务围栏`)
  }
})

test('F1: 四相任务按哨兵取全量（结尾约束段在，长度达标）', () => {
  for (const name of Object.keys(TAILS)) {
    const task = taskOf(PHASE[name], PATHS, CFG)
    assert.ok(!task.includes(TASK_BEGIN) && !task.includes(TASK_END), `${name} 任务里不残留哨兵`)
    assert.ok(task.startsWith('[schedule@'), `${name} 任务从触发头开始（不含模板前言）：${task.slice(0, 30)}`)
    assert.ok(task.includes(TAILS[name]), `${name} 任务含收尾约束「${TAILS[name]}」（截断时必然缺失）`)
    assert.ok(
      task.length >= MIN_TASK_CHARS[name],
      `${name} 任务长度 ${task.length} ≥ ${MIN_TASK_CHARS[name]}（完整协议下限）`,
    )
  }
})

test('F1: 四相任务含各自关键段（wiki memory-export/08-LOGS/frontmatter、lint 公式/白名单、reflect 输出 B、ingest RAW 写格式）', () => {
  for (const [name, segments] of Object.entries(KEY_SEGMENTS)) {
    const task = taskOf(PHASE[name], PATHS, CFG)
    for (const seg of segments) {
      assert.ok(task.includes(seg), `${name} 任务应含「${seg}」`)
    }
  }
})

test('F1: 嵌套围栏不再提前截断——正文内部的输出格式围栏原样保留', () => {
  const expectFences = {
    ingest: { marks: ['```markdown', '## 主题'], min: 2 },
    wiki: { marks: ['```yaml', '```markdown', '08-LOGS'], min: 4 },
    lint: { marks: ['```markdown', '## [YYYY-MM-DD HH:MM+08:00] lint'], min: 2 },
    reflect: { marks: ['```json', '```markdown', '## 六问摘要'], min: 4 },
  }
  for (const [name, { marks, min }] of Object.entries(expectFences)) {
    const task = taskOf(PHASE[name], PATHS, CFG)
    for (const m of marks) assert.ok(task.includes(m), `${name} 任务应保留内部围栏/内容「${m}」`)
    // 嵌套围栏没有被剥掉：开/收围栏数量达到该协议的成对数
    assert.ok((task.match(/```/g) ?? []).length >= min, `${name} 内部围栏保留（应有 ≥ ${min} 个围栏标记）`)
  }
})

test('F1: taskOf 与 extractPrompt+expand 逐行一致（生产同一条解析路径，只有 ISO 占位符不同）', () => {
  for (const name of Object.keys(TAILS)) {
    const body = extractPrompt(rawPrompt(name))
    const expanded = expand(body, {
      pkg: PACKAGE_ROOT, data: DATA_ROOT, user: CFG.userName, assistant: CFG.assistantName,
    })
    const task = taskOf(PHASE[name], PATHS, CFG)
    const a = expanded.split('\n')
    const b = task.split('\n')
    assert.equal(a.length, b.length, `${name} 行数一致（taskOf 只多做了 ISO 替换）`)
    for (let i = 0; i < a.length; i++) {
      if (/\{ISO|\{TODAY\}/.test(a[i])) continue    // 这两行由 taskOf 换成时间戳
      assert.equal(b[i], a[i], `${name} 第 ${i + 1} 行一致`)
    }
  }
})

test('F1 回退: 老 prompt（无哨兵、外层围栏未闭合）取第一个围栏之后整段到 EOF', () => {
  const legacy = [
    '# 模板',
    '',
    '```',
    '[schedule@助手主对话] Legacy 触发',
    '',
    '## 写格式',
    '```markdown',
    '# 格式',
    '```',
    '',
    '## 关键约束',
    '1. 不截断我',
    '',
  ].join('\n')
  const body = extractPrompt(legacy)
  assert.ok(body.startsWith('[schedule@'), body.slice(0, 20))
  assert.ok(body.includes('不截断我'), '回退路径也必须取到 EOF 附近的正文')
  assert.ok(body.includes('```markdown'), '回退路径保留嵌套围栏')
  assert.ok(!body.startsWith('```'), '回退路径剥掉了最外层开围栏')
})

test('F1 回退: 外层围栏已闭合的老 prompt 不留收尾围栏', () => {
  const legacy = '前言\n```\n任务正文\n第二行\n```\n'
  assert.equal(extractPrompt(legacy), '任务正文\n第二行')
})

test('F1 容错: 哨兵之间多空行 / 没有围栏也能取正文', () => {
  const withBlank = `${TASK_BEGIN}\n\n\n\`\`\`\n正文一\n正文二\n\`\`\`\n\n${TASK_END}\n`
  assert.equal(extractPrompt(withBlank), '正文一\n正文二')

  const bare = `${TASK_BEGIN}\n纯正文，没有围栏\n${TASK_END}\n`
  assert.equal(extractPrompt(bare), '纯正文，没有围栏')

  // 只有一半哨兵 ⇒ 回退到老格式（不能返回空任务）
  const half = `${TASK_BEGIN}\n\`\`\`\n半截哨兵\n\`\`\`\n`
  assert.equal(extractPrompt(half), '半截哨兵')
})

test('F2: {PKG} 展开成包内存在的路径，且不会被改写成 dataRoot 路径', () => {
  for (const name of Object.keys(TAILS)) {
    const task = taskOf(PHASE[name], PATHS, CFG)
    const raw = rawPrompt(name)
    const refs = [...raw.matchAll(/\{PKG\}[\\/][^\s`）)]+/g)].map((m) => m[0])
    assert.ok(refs.length > 0, `${name} prompt 里有 {PKG} 引用`)
    for (const ref of refs) {
      const expected = ref.replace('{PKG}', PACKAGE_ROOT).replace(/\//g, '\\')
      assert.ok(task.includes(expected), `${name} 任务含包路径 ${expected}`)
      assert.ok(existsSync(expected), `${name} 的 {PKG} 引用展开后真实存在：${expected}`)
      // 旧 bug：同一引用被改写成 dataRoot 下的路径（不存在）
      const wrong = ref.replace('{PKG}', DATA_ROOT).replace(/\//g, '\\')
      assert.ok(!task.includes(wrong), `${name} 任务不应含错指的数据路径 ${wrong}`)
    }
  }
})

test('F2: 各 phase 的关键机制路径（docs / scripts / manas 协议）都指向包根', () => {
  const expected = {
    wiki: ['docs\\LLM_WIKI_DSH.md', 'RUNTIME\\scripts\\memory-export.mjs'],
    lint: ['docs\\PLAN-P1-P2-P3-IMPLEMENTATION.md', 'docs\\WikiMeta-Schema.md', 'RUNTIME\\scripts\\memory-decay.mjs'],
    reflect: ['RUNTIME\\manas-system\\PROTOCOL.md'],
    ingest: ['docs\\LLM_WIKI_DSH.md'],
  }
  for (const [name, rels] of Object.entries(expected)) {
    const task = taskOf(PHASE[name], PATHS, CFG)
    for (const rel of rels) {
      const abs = join(PACKAGE_ROOT, rel)
      assert.ok(existsSync(abs), `包内应存在 ${abs}`)
      assert.ok(task.includes(abs), `${name} 任务应指向包内 ${abs}`)
      const wrong = join(DATA_ROOT, rel)
      assert.ok(!task.includes(wrong), `${name} 任务不应指向数据根 ${wrong}`)
    }
  }
})

test('审计: spawn 前把任务正文落盘为 phase-logs/<phase>-<date>.task.txt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase-task-snapshot-'))
  try {
    const at = new Date('2026-11-29T13:05:00Z')
    const task = taskOf(PHASE.wiki, PATHS, CFG)
    const snap = writeTaskSnapshot({ statePath: dir }, PHASE.wiki, task, at)
    assert.equal(snap.error, undefined, `落盘不应失败：${snap.error}`)
    assert.equal(snap.file, join(dir, 'phase-logs', 'wiki-2026-11-29.task.txt'))
    assert.ok(existsSync(snap.file), '任务正文文件存在')
    const onDisk = readFileSync(snap.file, 'utf8')
    assert.equal(onDisk, task, '落盘内容 = 实际投递的任务正文（逐字节）')
    assert.ok(onDisk.length > 4000, '落盘的是完整协议，不是截断版')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('审计: 落盘失败不抛出（审计不能挡 phase 执行）', () => {
  const base = mkdtempSync(join(tmpdir(), 'phase-task-snapshot-bad-'))
  try {
    const notADir = join(base, 'state-is-a-file')
    writeFileSync(notADir, 'x', 'utf8')
    const snap = writeTaskSnapshot({ statePath: notADir }, PHASE.ingest, 'task', new Date())
    assert.ok(typeof snap.error === 'string' && snap.error.length > 0, '返回 error 而不是抛出')
    assert.ok(snap.file.includes('phase-logs'), `仍给出目标路径：${snap.file}`)

    // 连 statePath 都没配 ⇒ 也只返回 error，不抛（旧调用点可能不传 statePath）
    const snapNoState = writeTaskSnapshot({}, PHASE.ingest, 'task', new Date())
    assert.ok(typeof snapNoState.error === 'string' && snapNoState.error.length > 0, '缺 statePath 也不抛')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ── E1/E2（独立审计 · 中危边界加固）────────────────────────────────────
//
// E1：哨兵只认**独立成行**（行首尾空白允许，行内提及不算）；独立成行哨兵
//     **多于一对**时 fail-closed（抛错，绝不静默取第一对）。
// E2：收尾围栏只在"确实剥掉了开围栏、且末尾那条与开围栏真配对"时才剥；
//     缺外层收尾时，正文里合法的内层收尾围栏原样保留。

test('E1: 前言/正文里行内提到哨兵字样不会被当成区段起点', () => {
  const raw = [
    '# 模板',
    '',
    '哨兵写法：`<!--TASK:BEGIN-->` … `<!--TASK:END-->`（本行只是说明）',
    '',
    TASK_BEGIN,
    '```',
    '[schedule@助手] 真任务',
    '',
    '## 关键约束',
    '1. 不截断我',
    '```',
    TASK_END,
  ].join('\n')
  const body = extractPrompt(raw)
  assert.equal(body, '[schedule@助手] 真任务\n\n## 关键约束\n1. 不截断我')
  assert.ok(!body.includes('模板'), '不把模板前言并进任务正文')
})

test('E1: 哨兵必须独立成行（行首尾空白允许；行内提及不认）', () => {
  const padded = '  ' + TASK_BEGIN + '\t\n\n```\n正文\n```\n\t' + TASK_END + '  \n'
  assert.equal(extractPrompt(padded), '正文')

  // 开哨兵只出现在行内、END 独立成行 ⇒ 哨兵体系已损坏：fail-closed
  const inlineBegin = '示例：' + TASK_BEGIN + ' 是开哨兵\n```\n正文\n```\n' + TASK_END + '\n'
  assert.throws(() => extractPrompt(inlineBegin), /哨兵/)
})

test('E1: 多于一对独立成行哨兵 ⇒ fail-closed（绝不静默取第一对）', () => {
  const dup = [
    TASK_BEGIN, '```', '第一段', '```', TASK_END,
    '',
    TASK_BEGIN, '```', '第二段', '```', TASK_END,
    '',
  ].join('\n')
  assert.throws(() => extractPrompt(dup), /哨兵不唯一/)

  // 正文把哨兵当示例整行写出来，也会出现两对 ⇒ 同样 fail-closed
  const example = [
    '前言',
    TASK_BEGIN, TASK_END,
    '',
    TASK_BEGIN, '```', '真任务', '```', TASK_END,
    '',
  ].join('\n')
  assert.throws(() => extractPrompt(example), /哨兵不唯一/)

  // 成对之外多一个孤立 BEGIN（2 个 BEGIN / 1 个 END）也不猜
  const stray = [TASK_BEGIN, '超前的说明', '', TASK_BEGIN, '```', '正文', '```', TASK_END, ''].join('\n')
  assert.throws(() => extractPrompt(stray), /哨兵不唯一/)
})

test('E2: 缺最外层收尾围栏时，正文内层收尾围栏原样保留', () => {
  const raw = [
    TASK_BEGIN,
    '```',
    '[schedule@助手] 真任务',
    '',
    '```yaml',
    'phase: wiki',
    '```',
    '',
    TASK_END,
    '',
  ].join('\n')
  const out = extractPrompt(raw)
  assert.ok(out.startsWith('[schedule@助手]'), `剥掉了外层开围栏：${out.slice(0, 20)}`)
  assert.ok(out.endsWith('```'), '缺外层收尾时，正文内层收尾围栏不能被误删')
  assert.equal((out.match(/```/g) ?? []).length, 2, '内层围栏成对保留（```yaml + 内层收尾）')
  assert.ok(out.includes('phase: wiki'))
})

test('E2: 没有剥到外层开围栏时，正文末尾围栏原样保留', () => {
  const raw = [TASK_BEGIN, '任务正文', '```markdown', '格式', '```', TASK_END, ''].join('\n')
  assert.equal(extractPrompt(raw), '任务正文\n```markdown\n格式\n```')
})

test('E2: 外层围栏成对时仍照剥（修复不削弱正常路径）', () => {
  const raw = [
    TASK_BEGIN,
    '```',
    '任务正文',
    '',
    '```yaml',
    'key: value',
    '```',
    '',
    '```',
    TASK_END,
    '',
  ].join('\n')
  assert.equal(extractPrompt(raw), '任务正文\n\n```yaml\nkey: value\n```')
})
