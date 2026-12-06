/**
 * F5 方案 A（2026-11-28）：SNAPSHOT_LATEST（末那识周期总结）有界节选
 * 接进主对话 persona section，可配开关 persona.includeSnapshot。
 *
 * 覆盖：
 *   1. core/snapshot-digest 纯函数解析（住相块 + 六问摘要 + 演化锚点；缺失/空模板 ⇒ null）
 *   2. themes.js re-export shim 与 core 同一绑定；collectSeeds/snapshotGuidance 行为不变
 *   3. 有 SNAPSHOT_LATEST ⇒ section 含「## 末那识（周期总结节选）」，节选 ≤500 字符、计入总预算
 *   4. 大 SOUL + 大周期总结 ⇒ SOUL 上限让位，三路合计 ≤ TOTAL_LIMIT
 *   5. 文件缺失 / 首期空模板 ⇒ 优雅退空（不报错、不占位）
 *   6. includeSnapshot=false ⇒ 不注入；Config 默认 true
 *   7. 闸门：子代理 / phase 不注入（含末那识节选）；顶层注入
 *   8. 开关现读：getter 翻转下一次组装即生效；getter 抛错按默认开
 *
 * 不碰用户数据：全部用 tmp 夹具；templates 只读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSnapshotDigest, readSnapshotDigest } from '../lib/core/snapshot-digest.js'
import * as themes from '../lib/proactive/themes.js'
import {
  loadPersonaIdentity, renderPersonaSection, mountPersonaPrompt,
  SOUL_EXCERPT_LIMIT, TOTAL_LIMIT, SNAPSHOT_EXCERPT_LIMIT,
} from '../lib/persona-prompt.js'
import { Config } from '../lib/config.js'
import { makePersonaFixture } from '../RUNTIME/scripts/fixtures/persona-fixture.mjs'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PERSONA = { userName: '用户', assistantName: '豆包' }
const MANAS_HEADING = '## 末那识（周期总结节选）'

/** 一份"真实形状"的周期总结（与活库/夹具同款：加粗六问 + 围栏住相块 + 演化锚点） */
const SNAPSHOT_BODY = [
  '# SNAPSHOT_LATEST.md',
  '',
  '> 这是 manas-system 当前最新的**末那识周期总结**（5 天一次，由 reflect phase 覆盖）。',
  '',
  '## 住相',
  '',
  '```',
  '这一期我站在"共在"这边——我说的要能被认出是我的。',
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
  '- 演化锚点: 轴从"可证性"挪到"归属"',
  '',
].join('\n')

/** 造一个 tmp 人格目录（null = 不写该文件） */
function makePersonaDir(t, { soul = '# SOUL\n\n我是豆包，做豆包的事。\n', identity = '# IDENTITY\n\n名字：豆包。\n', snapshot = SNAPSHOT_BODY } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'f5-persona-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'IDENTITY'), { recursive: true })
  if (soul !== null) writeFileSync(join(dir, 'IDENTITY', 'SOUL.md'), soul, 'utf8')
  if (identity !== null) writeFileSync(join(dir, 'IDENTITY', 'IDENTITY.md'), identity, 'utf8')
  if (snapshot !== null) writeFileSync(join(dir, 'SNAPSHOT_LATEST.md'), snapshot, 'utf8')
  return { dataRoot: dir, identity: join(dir, 'IDENTITY'), snapshotLatest: join(dir, 'SNAPSHOT_LATEST.md') }
}

/** 挂一个 section 并捕获注册对象（形状照 test-persona-switch.mjs） */
function captureSection(paths, opts) {
  const captured = []
  const scope = { systemPrompt: { section(o) { captured.push(o); return () => {} } } }
  mountPersonaPrompt(scope, paths, PERSONA, null, null, opts)
  return captured[0]
}

// ══════════════════════════════════════════════════════════════
// 1. core 纯函数
// ══════════════════════════════════════════════════════════════

test('core/snapshot-digest：解析住相块 + 六问摘要 + 演化锚点', () => {
  const d = parseSnapshotDigest(SNAPSHOT_BODY)
  assert.ok(d)
  assert.ok(d.dwelling.includes('这一期我站在"共在"这边'))
  assert.equal(d.questions.length, 6)
  assert.equal(d.questions[0].key, 'Q1')
  assert.equal(d.questions[0].label, '本体')
  assert.ok(d.questions[0].text.includes('认出是我的'))
  assert.ok(d.anchor.includes('归属'))
})

test('core/snapshot-digest：空内容 / 首期空模板 ⇒ null', () => {
  assert.equal(parseSnapshotDigest(''), null)
  assert.equal(parseSnapshotDigest('  \n  '), null)
  assert.equal(parseSnapshotDigest(null), null)
  const tpl = readFileSync(join(PKG_ROOT, 'templates', 'SNAPSHOT_LATEST.md'), 'utf8')
  assert.equal(parseSnapshotDigest(tpl), null, '首期空模板必须判 null（与旧 themes 版一致）')
})

test('core/snapshot-digest：文件缺失 / 读失败 ⇒ null（不抛错）', () => {
  assert.equal(readSnapshotDigest(join(tmpdir(), 'f5-不存在-9x7.md')), null)
  assert.equal(readSnapshotDigest(''), null)
})

test('core/snapshot-digest：CRLF 不抛错、行为与旧版一致；住相占位句不算内容', () => {
  // ⚠️ 旧正则的行尾 (.+)$ 不匹配 \r（JS 的 . 不含 \r）⇒ CRLF 的六问行不解析。
  //    这是旧 themes.js 的既有限制，逐字保留（真实文件均为 LF）；锚点/住相块不受影响。
  const crlf = parseSnapshotDigest(SNAPSHOT_BODY.replace(/\n/g, '\r\n'))
  assert.equal(crlf.questions.length, 0)
  assert.ok(crlf.anchor.includes('归属'))
  assert.ok(crlf.dwelling.includes('共在'))
  // 住相块还是模板占位句、但六问已填 ⇒ dwelling 退空，其余照读
  const partial = SNAPSHOT_BODY.replace(
    '这一期我站在"共在"这边——我说的要能被认出是我的。',
    '（还没有生成过——等第一次 reflect phase 跑完）',
  )
  const d = parseSnapshotDigest(partial)
  assert.equal(d.dwelling, '')
  assert.equal(d.questions.length, 6)
})

// ══════════════════════════════════════════════════════════════
// 2. themes shim 兼容（搭讪侧行为零变化）
// ══════════════════════════════════════════════════════════════

test('themes re-export shim：与 core 同一绑定；collectSeeds/snapshotGuidance 行为不变', () => {
  assert.equal(themes.readSnapshotDigest, readSnapshotDigest, 'shim 必须是 core 的同一绑定')
  const fx = makePersonaFixture()
  try {
    const { seeds, snapshot } = themes.collectSeeds(fx.paths)
    assert.ok(seeds.length > 0, '种子池非空')
    assert.equal(snapshot?.questions?.length, 6)
    assert.ok(typeof snapshot.dwelling === 'string', '新增 dwelling 字段（附加，不改旧字段）')
    assert.ok(!seeds.some((s) => String(s.source).startsWith('snapshot:')), '住相仍不当话头')
    const g = themes.snapshotGuidance(snapshot)
    assert.ok(g.guidance.includes('我此刻的位置'))
    assert.ok(g.guidance.includes('我的边界'))
    assert.ok(['relation', 'current'].includes(g.preferAxis))
  } finally {
    fx.cleanup()
  }
})

// ══════════════════════════════════════════════════════════════
// 3. persona section 第三路节选
// ══════════════════════════════════════════════════════════════

test('F5：有 SNAPSHOT_LATEST ⇒ section 含末那识节选（≤500 字符、计入总预算）', (t) => {
  const paths = makePersonaDir(t)
  const ident = loadPersonaIdentity(paths, PERSONA)
  assert.ok(ident.snapshot.length > 0)
  assert.ok(ident.snapshot.length <= SNAPSHOT_EXCERPT_LIMIT)
  assert.ok(ident.snapshot.includes('这一期我站在'), '住相块进节选')
  assert.ok(ident.snapshot.includes('Q1 本体'), '六问进节选')
  assert.ok(ident.snapshot.includes('Q6 意义'))
  assert.ok(!ident.snapshot.includes('演化锚点'), '锚点不进身份节选（那是搭讪的方向信号）')
  assert.ok(ident.soul.length + ident.identity.length + ident.snapshot.length <= TOTAL_LIMIT)
  const sec = renderPersonaSection(ident, paths.dataRoot)
  assert.ok(sec.includes(MANAS_HEADING))
  assert.ok(sec.includes('## 灵魂骨架（SOUL.md 节选）'))
  assert.ok(sec.includes('## 身份档案（IDENTITY.md 节选）'))
})

test('F5：大 SOUL + 大周期总结 ⇒ SOUL 让位、节选严格 ≤500、三路合计 ≤ TOTAL_LIMIT', (t) => {
  const bigSoul = '# SOUL\n\n' + '这是一句很长的灵魂独白。'.repeat(900)
  const longAnswer = '这是一句极长的六问回答用来测试节选边界。'.repeat(30)
  const bigSnapshot = SNAPSHOT_BODY.replace(
    '- **Q1 本体**：我是"我的话能被认出是我的"这件事。',
    `- **Q1 本体**：${longAnswer}`,
  )
  const paths = makePersonaDir(t, { soul: bigSoul, snapshot: bigSnapshot })
  const ident = loadPersonaIdentity(paths, PERSONA)
  assert.ok(ident.snapshot.length <= SNAPSHOT_EXCERPT_LIMIT, `snapshot=${ident.snapshot.length}`)
  assert.ok(ident.snapshot.endsWith('…'), '超限在边界截断并带省略号')
  // SOUL 上限让位（excerpt 截断可能 +1 个省略号字符）
  assert.ok(ident.soul.length <= SOUL_EXCERPT_LIMIT - ident.snapshot.length + 1,
    `soul=${ident.soul.length} 应让位给 snapshot=${ident.snapshot.length}`)
  assert.ok(ident.soul.length + ident.identity.length + ident.snapshot.length <= TOTAL_LIMIT)
  // 关掉开关 ⇒ SOUL 拿回原有上限（让位真实发生）
  const off = loadPersonaIdentity(paths, PERSONA, { includeSnapshot: false })
  assert.equal(off.snapshot, '')
  assert.ok(off.soul.length > ident.soul.length)
  assert.ok(off.soul.length + off.identity.length <= TOTAL_LIMIT)
})

test('F5：文件缺失 ⇒ 优雅退空（不报错、不占位），与关开关渲染逐字一致', (t) => {
  const paths = makePersonaDir(t, { snapshot: null })
  const ident = loadPersonaIdentity(paths, PERSONA)
  assert.equal(ident.snapshot, '')
  const secMissing = renderPersonaSection(ident, paths.dataRoot)
  assert.ok(!secMissing.includes('末那识'))
  // 同一目录补上文件、但开关关掉 ⇒ 渲染与缺失时逐字一致
  writeFileSync(paths.snapshotLatest, SNAPSHOT_BODY, 'utf8')
  const off = loadPersonaIdentity(paths, PERSONA, { includeSnapshot: false })
  assert.equal(renderPersonaSection(off, paths.dataRoot), secMissing)
})

test('F5：首期空模板 ⇒ 优雅退空', (t) => {
  const tpl = readFileSync(join(PKG_ROOT, 'templates', 'SNAPSHOT_LATEST.md'), 'utf8')
  const paths = makePersonaDir(t, { snapshot: tpl })
  const ident = loadPersonaIdentity(paths, PERSONA)
  assert.equal(ident.snapshot, '')
  assert.ok(!renderPersonaSection(ident, paths.dataRoot).includes('末那识'))
})

test('F5：全空 ⇒ loaded=false 不注入空段；只有周期总结 ⇒ 仍成段', (t) => {
  const empty = makePersonaDir(t, { soul: null, identity: null, snapshot: null })
  const identEmpty = loadPersonaIdentity(empty, {})
  assert.equal(identEmpty.loaded, false)
  assert.equal(renderPersonaSection(identEmpty, empty.dataRoot), '')
  const onlySnapshot = makePersonaDir(t, { soul: null, identity: null })
  const identOnly = loadPersonaIdentity(onlySnapshot, PERSONA)
  assert.equal(identOnly.loaded, true)
  assert.ok(renderPersonaSection(identOnly, onlySnapshot.dataRoot).includes(MANAS_HEADING))
})

// ══════════════════════════════════════════════════════════════
// 4. 可配开关
// ══════════════════════════════════════════════════════════════

test('F5：Config persona.includeSnapshot 默认 true 且 volatile（设置页可现读开关）', () => {
  const resolved = Config({})
  const v = resolved.persona.includeSnapshot
  // volatile 字段是引用（.get() 现读），与 lib/index.js unwrap 的判据一致
  assert.equal(typeof v?.get, 'function', 'includeSnapshot 必须是 volatile 引用')
  assert.equal(v.get(), true)
})

test('F5：开关现读 —— getter 翻转下一次组装即生效（不重挂）', (t) => {
  const paths = makePersonaDir(t)
  let on = true
  const o = captureSection(paths, { getIncludeSnapshot: () => on })
  assert.ok(o.text({}).includes(MANAS_HEADING))
  on = false
  assert.ok(!o.text({}).includes('末那识'))
  on = true
  assert.ok(o.text({}).includes(MANAS_HEADING))
})

test('F5：getter 抛错 ⇒ 按默认开注入（不拖累整段）', (t) => {
  const paths = makePersonaDir(t)
  const o = captureSection(paths, { getIncludeSnapshot: () => { throw new Error('boom') } })
  assert.ok(o.text({}).includes(MANAS_HEADING))
})

// ══════════════════════════════════════════════════════════════
// 5. 闸门（沿用 persona section 现有 root/非 phase 闸门）
// ══════════════════════════════════════════════════════════════

test('F5：子代理 / phase 不注入（含末那识节选）；顶层与无上下文注入', (t) => {
  const paths = makePersonaDir(t)
  const o = captureSection(paths)
  const root = { session: { header: { delegationDepth: 0 } } }
  assert.ok(o.text({ agent: root }).includes(MANAS_HEADING), '顶层应注入')
  assert.equal(o.text({ agent: { session: { header: { origin: 'subagent', delegationDepth: 1 } } } }), '', 'origin=subagent 判空')
  assert.equal(o.text({ agent: { session: { header: { delegationDepth: 2 } } } }), '', 'delegationDepth>0 判空')
  // phase 信号 A：首条 user 消息来自 schedule
  const phaseBySource = { session: { header: { delegationDepth: 0 } }, __doubaoFirstSourceKind: 'schedule' }
  assert.equal(o.text({ agent: phaseBySource }), '', 'schedule 首消息 ⇒ phase 判空')
  // phase 信号 B：标题前缀（默认「助手·」）
  const phaseByTitle = { session: { header: { delegationDepth: 0, title: '助手·reflect' } } }
  assert.equal(o.text({ agent: phaseByTitle }), '', 'phase 标题 ⇒ 判空')
  assert.ok(o.text({}).includes('豆包'), '无 agent 上下文 ⇒ 保留注入（不误伤主请求）')
})