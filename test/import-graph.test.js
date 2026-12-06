/**
 * P2 item 6 护栏：**分层解耦的机器保证**（2026-11-28）。
 *
 * 静态扫描 lib/ 下所有 .js 的相对 import（含 export-from 与动态 import），断言：
 *   1. 组件文件只允许 import：本域、core、lib 根共享模块、他域 facade（index.js）。
 *      **跨域 import 内部文件 ⇒ 红**（wiring 同样只许走 facade）。
 *   2. core 是最底层：只依赖 core。
 *   3. 域级依赖图**无环**（原 jitrl↔proactive↔snapshot 三元环必须消失）。
 *   4. 入口导出形状不变：lib/index.js 恰导出 {apply, Config, resolvePaths,
 *      listPersonas, classifyPersonaDir}；各域 facade 公开入口齐全。
 *   5. 下沉函数的 re-export shim 兼容：旧入口（jitrl/recall.js、
 *      snapshot/generator.js、memory/export.js）仍暴露原名。
 *
 * 域划分：
 *   - lib 子目录 = 组件域（core/jitrl/memory/phases/proactive/snapshot/persona）；
 *   - persona-* 三个根文件属 persona 域（facade 在 persona/index.js）；
 *   - lib/index.js = wiring（装配层，只许 import 根共享/core/facade）；
 *   - 其余根文件 = 共享基础设施（log/paths/statefile/agent-utils/phase-detect/
 *     placeholders/memory-system/config/bootstrap/views/instance-lock/devmode/
 *     phase-quiet/client），可被各域依赖，但自身不许跨域取内部文件。
 *
 * 只做静态扫描 + 只读 import，不写任何文件、不碰用户数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, relative } from 'node:path'

const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))
const LIB = join(PKG_ROOT, 'lib')

/** persona 域的根文件（facade 在 persona/index.js） */
const PERSONA_ROOT_FILES = new Set(['persona-generate.js', 'persona-prompt.js', 'persona-registry.js'])

/** lib 相对路径（posix）→ 域 */
function domainOf(rel) {
  if (rel === 'index.js') return 'wiring'
  const seg = rel.split('/')
  if (seg.length > 1) return seg[0]                 // 子目录 = 组件域
  if (PERSONA_ROOT_FILES.has(rel)) return 'persona'
  return 'root'
}

/** 收集 lib 下全部 .js（posix 相对路径） */
function libSources() {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.name.endsWith('.js')) out.push(relative(LIB, p).replaceAll('\\', '/'))
    }
  }
  walk(LIB)
  return out.sort()
}

/** 逐行提取相对 import 说明符（import-from / export-from / 动态 import / 裸 import） */
function relativeImports(src) {
  const out = []
  const lines = src.split(/\r?\n/)
  lines.forEach((line, i) => {
    const specs = new Set()
    for (const m of line.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) specs.add(m[1])
    for (const m of line.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(m[1])
    for (const m of line.matchAll(/^\s*import\s*['"]([^'"]+)['"]/g)) specs.add(m[1])
    for (const spec of specs) {
      if (spec.startsWith('.')) out.push({ spec, line: i + 1 })
    }
  })
  return out
}

/** 解析相对说明符 → lib 相对路径（posix）；逃出 lib 返回 null */
function resolveInLib(fromRel, spec) {
  const base = fromRel.split('/').slice(0, -1)
  const parts = spec.split('/')
  const stack = [...base]
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!stack.length) return null                // 逃出 lib
      stack.pop()
    } else stack.push(part)
  }
  return stack.join('/')
}

/** 边规则：返回违规原因（null = 合法） */
function edgeViolation(srcRel, tgtRel) {
  const S = domainOf(srcRel)
  const T = domainOf(tgtRel)
  if (S === 'core') {
    return T === 'core' ? null : 'core 是最底层，只许依赖 core'
  }
  if (T === S) return null                          // 本域
  if (T === 'core' || T === 'root') return null     // core / 根共享
  if (T === 'wiring') return '不得反向依赖 wiring（lib/index.js）'
  // T 是另一个组件域：只认 facade（index.js）
  const base = tgtRel.split('/').pop()
  if (base === 'index.js') return null
  return `跨域 import 内部文件（应走 ${T}/index.js facade 或下沉 core）`
}

/** 扫描全部边：{violations, edges(域级), files} */
function scan() {
  const violations = []
  const edges = new Set()
  const files = libSources()
  for (const rel of files) {
    const src = readFileSync(join(LIB, rel), 'utf8')
    for (const { spec, line } of relativeImports(src)) {
      const tgt = resolveInLib(rel, spec)
      if (tgt === null) {
        violations.push(`${rel}:${line}: import 逃出 lib/（${spec}）`)
        continue
      }
      const why = edgeViolation(rel, tgt)
      if (why) violations.push(`${rel}:${line}: ${why} —— ${spec}`)
      const S = domainOf(rel)
      const T = domainOf(tgt)
      if (S !== T) edges.add(`${S}->${T}`)
    }
  }
  return { violations, edges, files }
}

test('import-graph：0 跨组件内部 import（组件只依赖本域/core/根共享/他域 facade）', () => {
  const { violations } = scan()
  assert.deepEqual(violations, [], `发现违规依赖边：\n${violations.join('\n')}`)
})

test('import-graph：域级依赖图无环（jitrl↔proactive↔snapshot 三元环已消失）', () => {
  const { edges } = scan()
  // 显式回归：原来的环边一条都不许回来
  for (const gone of ['jitrl->proactive', 'snapshot->jitrl', 'jitrl->snapshot', 'memory->jitrl', 'memory->snapshot', 'proactive->snapshot']) {
    assert.ok(!edges.has(gone), `环边复活：${gone}`)
  }
  // 通用无环检查（DFS 三色）
  const graph = new Map()
  for (const e of edges) {
    const [a, b] = e.split('->')
    if (!graph.has(a)) graph.set(a, [])
    graph.get(a).push(b)
  }
  const color = new Map()
  const stack = []
  const cycles = []
  const dfs = (u) => {
    color.set(u, 1)
    stack.push(u)
    for (const v of graph.get(u) ?? []) {
      if (color.get(v) === 1) {
        cycles.push([...stack.slice(stack.indexOf(v)), v].join('->'))
      } else if (!color.get(v)) dfs(v)
    }
    stack.pop()
    color.set(u, 2)
  }
  for (const node of graph.keys()) if (!color.get(node)) dfs(node)
  assert.deepEqual(cycles, [], `域级依赖出现环：\n${cycles.join('\n')}`)
})

test('入口导出形状不变：index.js 恰导出 {apply, Config, resolvePaths, listPersonas, classifyPersonaDir}', async () => {
  const mod = await import(pathToFileURL(join(LIB, 'index.js')).href)
  assert.deepEqual(
    Object.keys(mod).sort(),
    ['Config', 'apply', 'classifyPersonaDir', 'listPersonas', 'resolvePaths'],
  )
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.resolvePaths, 'function')
  assert.equal(typeof mod.listPersonas, 'function')
  assert.equal(typeof mod.classifyPersonaDir, 'function')
})

test('各域 facade 公开入口齐全（wiring 与跨域调用只经 facade）', async () => {
  const expect = {
    'proactive/index.js': ['mount', 'resolveFeishuCredentials', 'readAppSecret'],
    'snapshot/index.js': ['mount'],
    'jitrl/index.js': ['selectWithAdvantage', 'settleOnSend', 'settleOnReply', 'loadMemory', 'saveMemory', 'stateSignature', 'scoreCandidates'],
    'memory/index.js': ['openMemoryStore', 'setFactMemoryStore', 'getFactMemoryStore', 'buildFactView', 'mountFactMemoryTools', 'mountFactExtract', 'mountDailySafetyNet'],
    'phases/index.js': ['mountPhaseService', 'collectApiKeyEnvNames'],
    'lint/index.js': ['runLintPipeline', 'mountLintInHost', 'ageWikiPage', 'applyWhitelistFields', 'parseAlignJson'],
    'wiki/index.js': ['runWikiPipeline', 'mountWikiInHost', 'parseWikiJson', 'buildWikiPrompt', 'renderPage', 'applyPageUpdates'],
    // C2 续做（2026-11-29）：ingest / reflect 宿主内管线各一个域 facade
    'ingest/index.js': ['runIngestPipeline', 'mountIngestInHost', 'collectDayConversations', 'buildIngestPrompt', 'parseIngestJson', 'renderRawReport'],
    'reflect/index.js': ['runReflectPipeline', 'mountReflectInHost', 'readReflectMaterials', 'buildReflectPrompt', 'parseReflectJson', 'renderSnapshotLatest'],
    'persona/index.js': ['generatePersonaFiles', 'hasPersonaContent', 'mountPersonaPrompt', 'classifyPersonaDir', 'listPersonas', 'resolveActivePersona', 'writeOrigin'],
  }
  for (const [rel, names] of Object.entries(expect)) {
    const mod = await import(pathToFileURL(join(LIB, rel)).href)
    for (const name of names) {
      assert.ok(name in mod, `${rel} 缺导出 ${name}`)
    }
  }
})

test('下沉函数的 re-export shim 兼容：旧入口仍暴露原名（测试/脚本不断）', async () => {
  const recall = await import(pathToFileURL(join(LIB, 'jitrl/recall.js')).href)
  for (const name of ['charOverlap', 'loadRecallCredit', 'recallScore', 'rankRecall', 'DEFAULT_WEIGHTS']) {
    assert.ok(name in recall, `jitrl/recall.js 缺 ${name}`)
  }
  const gen = await import(pathToFileURL(join(LIB, 'snapshot/generator.js')).href)
  for (const name of ['callLLM', 'isModelUnavailable', 'modelChainOf', 'generateSnapshot', 'ModeTracker']) {
    assert.ok(name in gen, `snapshot/generator.js 缺 ${name}`)
  }
  const exp = await import(pathToFileURL(join(LIB, 'memory/export.js')).href)
  assert.deepEqual(exp.SOLIDIFY_CONFIG_DEFAULTS, { minImportance: 0.6, minRecall: 0, minAgeDays: 3 })
  // core 与 shim 是同一份实现（同一绑定）
  const coreLlm = await import(pathToFileURL(join(LIB, 'core/llm.js')).href)
  assert.equal(gen.callLLM, coreLlm.callLLM)
  assert.equal(gen.isModelUnavailable, coreLlm.isModelUnavailable)
  assert.equal(gen.modelChainOf, coreLlm.modelChainOf)
  const coreText = await import(pathToFileURL(join(LIB, 'core/text.js')).href)
  assert.equal(recall.charOverlap, coreText.charOverlap)
})