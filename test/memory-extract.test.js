/**
 * S2 事实抽取单测（2026-11-28）：聚焦 prompt / JSON 解析 / 防编造铁律 /
 * 消息通道（mock llm）/ RAW 文本复用 / upsert 幂等。
 *
 * 跑法：node --test（随全量套件）。LLM 一律 mock，不打真实网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildExtractPrompt, buildTranscript, parseFactsJson,
  extractFactsFromText, extractFactsFromMessages,
} from '../lib/memory/extract.js'
import { upsertMemories } from '../lib/memory/upsert.js'
import { openMemoryStore } from '../lib/memory/store.js'

const MSGS = [
  { role: 'user', text: '你好' },
  { role: 'assistant', text: '你好呀。' },
  { role: 'user', text: '我的飞书 open_id 是 ou_abc123，记一下' },
  { role: 'assistant', text: '记住了，你的飞书 open_id 是 ou_abc123。' },
]

const LLM_REPLY = JSON.stringify({
  memories: [{
    subject: '用户', predicate: 'open_id', object: 'ou_abc123', type: 'fact',
    quote: '我的飞书 open_id 是 ou_abc123', confidence: 0.9,
  }],
})

test('transcript: 角色标注 + 只留 user/assistant 文本', () => {
  const t = buildTranscript([
    ...MSGS,
    { role: 'system', text: '系统注入不该进' },
    { role: 'user', text: '   ' },
  ])
  assert.ok(t.includes('[用户] 我的飞书 open_id 是 ou_abc123，记一下'))
  assert.ok(t.includes('[助手] 记住了'))
  assert.ok(!t.includes('系统注入'))
})

test('transcript: 保尾部——超条数/超字符预算丢最旧的', () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ role: 'user', text: `消息${i}` }))
  const t = buildTranscript(many, { maxMessages: 5 })
  assert.ok(t.includes('消息29'))
  assert.ok(!t.includes('消息24'))
  const long = [
    { role: 'user', text: '旧'.repeat(5000) },
    { role: 'user', text: '最新事实' },
  ]
  const t2 = buildTranscript(long, { maxChars: 100 })
  assert.ok(t2.includes('最新事实'))
  assert.ok(!t2.includes('旧旧旧'))
})

test('prompt: 聚焦短 prompt——单一职责 + 强制原话 + 含对话文本', () => {
  const p = buildExtractPrompt('[用户] 测试文本')
  assert.ok(p.includes('事实抽取器'))
  assert.ok(p.includes('原话'))
  assert.ok(p.includes('{"memories":[]}'))
  assert.ok(p.includes('[用户] 测试文本'))
  assert.ok(p.length < 800, `prompt 应短（实际 ${p.length} 字符）`)
})

test('parse: 纯 JSON / 围栏 / 前后 prose 都解析正确', () => {
  const expect = (text) => {
    const r = parseFactsJson(text, { sourceRef: 'session/t' })
    assert.equal(r.memories.length, 1)
    assert.equal(r.memories[0].object, 'ou_abc123')
    assert.equal(r.memories[0].source_ref, 'session/t')   // 代码代填出处
    assert.equal(r.memories[0].confidence, 0.9)
    assert.equal(r.rejected.length, 0)
  }
  expect(LLM_REPLY)
  expect('```json\n' + LLM_REPLY + '\n```')
  expect('好的，抽取结果如下：\n' + LLM_REPLY + '\n以上。')
})

test('parse: 缺原话/缺必填/非法 type ⇒ 拒收（防编造铁律）', () => {
  const base = { subject: '用户', predicate: 'p', object: 'o', type: 'fact', quote: '原话', source_ref: 's' }
  const r1 = parseFactsJson(JSON.stringify({ memories: [{ ...base, quote: '' }] }))
  assert.equal(r1.memories.length, 0)
  assert.ok(r1.rejected[0].reason.includes('quote'))

  const r2 = parseFactsJson(JSON.stringify({ memories: [{ ...base, subject: '  ' }] }))
  assert.equal(r2.memories.length, 0)
  assert.ok(r2.rejected[0].reason.includes('subject'))

  const r3 = parseFactsJson(JSON.stringify({ memories: [{ ...base, type: 'opinion' }] }))
  assert.equal(r3.memories.length, 0)
  assert.ok(r3.rejected[0].reason.includes('type'))

  // 无 sourceRef 可代填时，缺 source_ref 也拒收
  const r4 = parseFactsJson(JSON.stringify({ memories: [{ ...base, source_ref: '' }] }))
  assert.equal(r4.memories.length, 0)
  assert.ok(r4.rejected[0].reason.includes('source_ref'))
})

test('parse: quote 非原话（不在源文本里）⇒ 拒收；空白差异容忍', () => {
  const sourceText = '[用户] 我的飞书 open_id 是 ou_abc123，记一下'
  const good = { subject: '用户', predicate: 'open_id', object: 'ou_abc123', type: 'fact', quote: '我的飞书 open_id 是 ou_abc123' }
  const r1 = parseFactsJson(JSON.stringify({ memories: [good] }), { sourceRef: 's', sourceText })
  assert.equal(r1.memories.length, 1)
  // 换行/多空格不算改写
  const r2 = parseFactsJson(JSON.stringify({ memories: [{ ...good, quote: '我的飞书 open_id  是\nou_abc123' }] }), { sourceRef: 's', sourceText })
  assert.equal(r2.memories.length, 1)
  // 编造的"原话"不在源文本里 ⇒ 拒收
  const r3 = parseFactsJson(JSON.stringify({ memories: [{ ...good, quote: '我的 open_id 是 ou_zzz999' }] }), { sourceRef: 's', sourceText })
  assert.equal(r3.memories.length, 0)
  assert.ok(r3.rejected[0].reason.includes('原话'))
})

test('parse: 坏 JSON / 空输出 ⇒ 空结果不抛；confidence 钳到 0–1', () => {
  assert.deepEqual(parseFactsJson('').memories, [])
  assert.deepEqual(parseFactsJson('完全不是 JSON').memories, [])
  assert.equal(parseFactsJson('{"memories": [}').rejected[0].reason.startsWith('bad-json'), true)
  assert.equal(parseFactsJson('{"memories": [').rejected[0].reason, 'no-json')
  const base = { subject: '用户', predicate: 'p', object: 'o', type: 'fact', quote: 'q', source_ref: 's' }
  const r = parseFactsJson(JSON.stringify({ memories: [{ ...base, confidence: 7 }, { ...base, predicate: 'p2', confidence: 'x' }] }))
  assert.equal(r.memories[0].confidence, 1)
  assert.equal(r.memories[1].confidence, 0.8)   // 缺省
})

test('extract: mock llm 返回 JSON ⇒ 解析正确；prompt 带对话；空消息不调 LLM', async () => {
  let calls = 0
  let seenPrompt = ''
  const llmCall = async (prompt) => { calls++; seenPrompt = prompt; return LLM_REPLY }

  const r = await extractFactsFromMessages(MSGS, llmCall, { sourceRef: 'session/abc' })
  assert.equal(calls, 1)
  assert.equal(r.memories.length, 1)
  assert.equal(r.memories[0].object, 'ou_abc123')
  assert.equal(r.memories[0].source_ref, 'session/abc')
  assert.ok(seenPrompt.includes('ou_abc123'), 'prompt 应含对话原文')
  assert.ok(seenPrompt.includes('[用户]'))

  // 空消息 / 无文本 ⇒ 不调 LLM
  const empty = await extractFactsFromMessages([], llmCall)
  assert.deepEqual(empty.memories, [])
  const noText = await extractFactsFromMessages([{ role: 'user', text: '  ' }], llmCall)
  assert.deepEqual(noText.memories, [])
  assert.equal(calls, 1, '空消息不该调 LLM')
})

test('extract: 编造原话的 LLM 输出被拒收（端到端铁律）', async () => {
  const fabricated = JSON.stringify({
    memories: [{
      subject: '用户', predicate: 'open_id', object: 'ou_fake', type: 'fact',
      quote: '我从未说过这句话 ou_fake', confidence: 0.95,
    }],
  })
  const r = await extractFactsFromMessages(MSGS, async () => fabricated, { sourceRef: 's' })
  assert.equal(r.memories.length, 0)
  assert.equal(r.rejected.length, 1)
})

test('extract: RAW 文本复用同一核心（每日安全网入口）+ upsert 幂等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'extract-'))
  try {
    const raw = '# 2026-11-24\n\n## 用户提到的新偏好\n- 用户说：我的飞书 open_id 是 ou_abc123，记一下\n'
    const llmCall = async () => LLM_REPLY
    const r = await extractFactsFromText(raw, llmCall, { sourceRef: 'RAW/conversations/2026-11-24' })
    assert.equal(r.memories.length, 1)
    assert.equal(r.memories[0].source_ref, 'RAW/conversations/2026-11-24')

    const store = openMemoryStore(join(dir, 'memory.db'))
    const first = upsertMemories(store, r.memories)
    assert.equal(first.inserted, 1)
    // 再跑一遍（安全网重跑）⇒ 同值跳过，不重插
    const again = upsertMemories(store, r.memories)
    assert.equal(again.skipped, 1)
    assert.equal(again.inserted, 0)
    assert.equal(store.count(), 1)
    store.close()
  } finally { cleanup(dir) }
})

test('parse: 非字符串字段拒收（不 String() 强转入库，修 P4）', () => {
  const base = { subject: '用户', predicate: 'p', object: 'o', type: 'fact', quote: '原话', source_ref: 's' }
  for (const k of ['subject', 'predicate', 'object', 'type', 'quote']) {
    const r = parseFactsJson(JSON.stringify({ memories: [{ ...base, [k]: 123 }] }))
    assert.equal(r.memories.length, 0, `${k}=number 应拒收`)
    assert.ok(r.rejected[0].reason.includes('非字符串'), `${k} 拒收理由应说明非字符串`)
  }
  // object 是对象 ⇒ 拒收（旧实现会 String() 成 "[object Object]" 混进库）
  const r2 = parseFactsJson(JSON.stringify({ memories: [{ ...base, object: { x: 1 } }] }))
  assert.equal(r2.memories.length, 0)
  // source_ref 非字符串也拒收
  const r3 = parseFactsJson(JSON.stringify({ memories: [{ ...base, source_ref: 42 }] }))
  assert.equal(r3.memories.length, 0)
  // 正常字符串仍收
  assert.equal(parseFactsJson(JSON.stringify({ memories: [base] })).memories.length, 1)
})

test('transcript: maxChars 是硬上限——单条超大也截断（修 P4）', () => {
  const huge = [{ role: 'user', text: '超'.repeat(5000) }]
  const t = buildTranscript(huge, { maxChars: 100 })
  assert.ok(t.length <= 100, `单条超大应截断到预算内（实际 ${t.length}）`)
  assert.ok(t.startsWith('[用户] '), '保留角色前缀')
  assert.ok(t.endsWith('…'), '截断标记')
  // 多条时总量也不超
  const many = Array.from({ length: 20 }, (_, i) => ({ role: 'user', text: '字'.repeat(50) + i }))
  const t2 = buildTranscript(many, { maxChars: 200 })
  assert.ok(t2.length <= 200, `总量应 ≤ maxChars（实际 ${t2.length}）`)
})

// 尽力清理：Windows 下 SQLite WAL/SHM 关闭后可能短暂持锁，清理失败不应判测试失败
function cleanup(d) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* ignore */ } }