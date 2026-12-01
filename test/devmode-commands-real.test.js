/**
 * /dev /chat —— **真宿主服务**集成测试（有真实 DSH 安装时运行，否则 skip）。
 *
 * 与 `devmode-commands.test.js` 的分工：
 *   - 那个文件用宿主形状双打，任何机器都能跑（含 CI），覆盖「不进 configForms / 缺依赖不执行 /
 *     持久化失败降级」等边界；
 *   - 这个文件直接 `import` 真实宿主包：`@deepseek-ai/cordis` 的 Context + Service、
 *     `@deepseek-ai/dsh-commands` 的 **真 Commands 服务类**，用真实 cordis 依赖注入挂载本插件。
 *     于是断言的是宿主真实代码路径：`commands.register()` → `commands.list/find()` →
 *     `commands.execute()`（构造 invocation、await handler、收 {kind,text}）。
 *
 * 为什么 `settings` 用本地实现：真实的 `SettingsForms`（宿主类）静态依赖
 * `configEditor` + `profileContext`，挂它等于把整条配置编辑链（会读写真实 profile patch）
 * 拉进测试，风险大于收益。这里挂一个**同契约**的 Service（describe / mutate），
 * 用真实 cordis DI 按名字 `settings` 解析 —— 插件调用形状与宿主一致。
 *
 * 宿主包位置探测顺序（找不到就 skip，不失败）：
 *   1. `DSH_HOST_NODE_MODULES`（指向 .../profiles/node_modules）
 *   2. `$DSH_HOME/profiles/node_modules`
 *   3. `~/.dsh/profiles/node_modules`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as pluginModule from '../lib/index.js'
import { isDevMode, setDevMode } from '../lib/devmode.js'

/** 找到装着宿主包的 node_modules（含 @deepseek-ai/cordis 与 dsh-commands） */
function hostNodeModules() {
  const candidates = [
    process.env.DSH_HOST_NODE_MODULES,
    process.env.DSH_HOME ? join(process.env.DSH_HOME, 'profiles', 'node_modules') : null,
    join(homedir(), '.dsh', 'profiles', 'node_modules'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(join(dir, '@deepseek-ai', 'cordis', 'lib', 'index.js'))
      && existsSync(join(dir, '@deepseek-ai', 'dsh-commands', 'lib', 'index.js'))) {
      return dir
    }
  }
  return null
}

const HOST_MODULES = hostNodeModules()
const SKIP_REASON = HOST_MODULES
  ? false
  : '未找到真实 DSH 宿主包（@deepseek-ai/cordis + dsh-commands）；设 DSH_HOST_NODE_MODULES 或 DSH_HOME 后重跑'

const importHost = (rel) => import(pathToFileURL(join(HOST_MODULES, '@deepseek-ai', rel)).href)

test('真宿主 Commands + 真 cordis DI：宿主没有 configForms，/dev /chat 仍注册且可执行（持久化走 settings.mutate）', { skip: SKIP_REASON }, async () => {
  const { Context, Service } = await importHost('cordis/lib/index.js')
  const commandsModule = await importHost('dsh-commands/lib/index.js')
  const Commands = commandsModule.default
  assert.equal(typeof Commands, 'function', '宿主 Commands 应是可挂载的 Service 插件类')

  const root = new Context()
  await root.plugin(Commands, {})
  assert.ok(root.get('commands'), '真 Commands 服务应已就绪')

  // ★ 回归核心：宿主根本没有 configForms 这个服务（旧代码注入它 ⇒ 回调永不执行）
  assert.equal(root.get('configForms'), undefined, '真实宿主不应存在 configForms 服务')

  // 同契约 settings 服务（真实 cordis DI 按名字解析）
  const calls = []
  class FakeSettings extends Service {
    constructor(ctx) { super(ctx, 'settings') }
    describe() { return [{ ns: 'doubao-memory', revision: 7, applies: 'live', value: { devMode: { enabled: false } } }] }
    async mutate(ns, ops, expectedRevision) {
      calls.push({ ns, ops, expectedRevision })
      return true
    }
  }
  await root.plugin(FakeSettings, {})
  assert.ok(root.get('settings'), 'settings 服务应已就绪')

  setDevMode(false, 'test-setup')
  const dataDir = mkdtempSync(join(tmpdir(), 'real-cordis-'))
  const auditPath = join(dataDir, 'devmode-audit.log')
  await root.plugin(pluginModule, {
    dataRoot: dataDir,
    stateDir: dataDir,
    proactive: { enabled: false },
    snapshot: { enabled: false },
    memory: { enabled: false },
    factMemory: { enabled: false },
    devMode: { enabled: false },
  })

  // 等插件的 commands 子 fiber 起来（真实 DI：依赖齐全才执行回调）
  const commands = root.get('commands')
  const deadline = Date.now() + 3000
  let names = []
  while (Date.now() < deadline) {
    names = commands.list({}).map((d) => d.name)
    if (names.includes('dev') && names.includes('chat')) break
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.deepEqual(names.filter((n) => n === 'dev' || n === 'chat').sort(), ['chat', 'dev'],
    `真实宿主 commands 注册表里应有 /dev /chat，实际：${JSON.stringify(names)}`)
  const devDef = commands.find({}, 'dev')
  assert.ok(devDef, 'commands.find(agent,"dev") 应能解析到定义')
  assert.equal(typeof devDef.handler, 'function')

  // 走宿主真实 execute()：解析 /dev → 构造 invocation → await handler → 收 {kind,text}
  const agent = { session: { append: async () => {} } }
  const res = await commands.execute(agent, '/dev', [], new AbortController().signal)
  assert.equal(res?.result?.kind, 'success', `宿主 execute 应返回 success，实际：${JSON.stringify(res?.result)}`)
  assert.equal(isDevMode(), true, 'handler 应改运行时态（先 applyDevMode）')

  // 持久化：宿主形状 mutate(ns, ops, expectedRevision=describe 的 revision)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].ns, 'doubao-memory')
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['devMode', 'enabled'], value: true }])
  assert.equal(calls[0].expectedRevision, 7, 'revision 应来自 describe()')

  // 审计 source=command
  const lines = readFileSync(auditPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /false->true \| command$/)

  // /chat 反向
  const res2 = await commands.execute(agent, '/chat', [], new AbortController().signal)
  assert.equal(res2?.result?.kind, 'success')
  assert.equal(isDevMode(), false)
  assert.equal(calls.at(-1).ops[0].value, false)
  assert.match(readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).at(-1), /true->false \| command$/)

  setDevMode(false, 'test-teardown')
})
