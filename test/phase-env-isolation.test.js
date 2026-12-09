/**
 * P1-2 回归：phase 子进程的 **env 白名单** + cwd 收敛 + 默认权限档（2026-11-28）。
 *
 * 旧实现：`spawn(..., { env: { ...process.env } })` + 默认 `danger-full-access`
 * + cwd 可指向仓库根。本测试断言：
 *   1. 只传 PATH/DSH_HOME 等必需变量 + provider `*_API_KEY`；
 *   2. **所有非 provider 密钥不外泄**（FEISHU_APP_SECRET / GITHUB_TOKEN / AWS 密钥…）；
 *   3. 父进程的 profile/会话变量不传；
 *   4. cwd 默认 dataRoot；workspace-write 档下越界的 cwd 收敛到 dataRoot；
 *      danger-full-access 才尊重显式 cwd；
 *   5. Config 默认 `permissionMode=workspace-write`、有 `timeoutMs`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildPhaseEnv, resolvePhaseCwd, PHASE_ENV_ALLOW, collectApiKeyEnvNames } from '../lib/phases/service.js'
import { Config } from '../lib/config.js'

/** 构造一个"什么都脏"的父环境 */
function fakeEnv() {
  return {
    PATH: 'C:\\Windows\\System32',
    PATHEXT: '.EXE;.CMD',
    SYSTEMROOT: 'C:\\Windows',
    TEMP: 'C:\\Temp',
    USERPROFILE: 'C:\\Users\\tester',
    DSH_HOME: 'C:\\Users\\tester\\.dsh',
    // 企业代理 / 自签 CA（必须保留，phase 调模型走宿主同样的代理/TLS）
    HTTP_PROXY: 'http://proxy.corp:8080',
    HTTPS_PROXY: 'http://proxy.corp:8443',
    NO_PROXY: 'localhost,127.0.0.1',
    ALL_PROXY: 'socks5://proxy.corp:1080',
    NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp-ca.pem',
    SSL_CERT_FILE: 'C:\\certs\\ca-bundle.crt',
    // provider key（LLM 需要，必须保留）
    DEEPSEEK_API_KEY: 'sk-deepseek',
    MINIMAX_CN_API_KEY: 'sk-minimax',
    QWEN_TOKEN_PLAN_CN_API_KEY: 'sk-qwen',   // 名字带 TOKEN 但以 _API_KEY 结尾
    // 自定义 apiKeyEnv（credential-ref，未必 _API_KEY 结尾）：未声明时按敏感剔除
    ANTHROPIC_AUTH_TOKEN: 'sk-ant-auth',
    ACME_GATEWAY_KEY: 'sk-acme',
    // 敏感/无关（必须剔除）
    FEISHU_APP_SECRET: 'feishu-secret',
    GITHUB_TOKEN: 'ghp_xxx',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    DSH_SESSION_ID: 'session-123',
    DSH_PROFILE: 'desktop',
    DSH_PROFILE_DIR: 'C:\\Users\\tester\\.dsh\\profiles\\desktop',
    DSH_WEB_URL: 'http://127.0.0.1:57590',
    NODE_OPTIONS: '--require evil.js',
    RANDOM_UNRELATED: 'x',
  }
}

test('P1-2：env 只保留白名单 + provider key，密钥一律不外泄', () => {
  const env = buildPhaseEnv({ dshHome: 'D:\\dsh\\home2' }, fakeEnv())

  // 必需项
  assert.equal(env.PATH, 'C:\\Windows\\System32')
  assert.equal(env.TEMP, 'C:\\Temp')
  assert.equal(env.DSH_HOME, 'D:\\dsh\\home2', 'cfg.dshHome 覆盖环境变量')
  // 代理/TLS 保留（P2-3）
  assert.equal(env.HTTP_PROXY, 'http://proxy.corp:8080')
  assert.equal(env.HTTPS_PROXY, 'http://proxy.corp:8443')
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1')
  assert.equal(env.ALL_PROXY, 'socks5://proxy.corp:1080')
  assert.equal(env.NODE_EXTRA_CA_CERTS, 'C:\\certs\\corp-ca.pem')
  assert.equal(env.SSL_CERT_FILE, 'C:\\certs\\ca-bundle.crt')
  // provider key 保留（phase 必须能调模型）
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-deepseek')
  assert.equal(env.MINIMAX_CN_API_KEY, 'sk-minimax')
  assert.equal(env.QWEN_TOKEN_PLAN_CN_API_KEY, 'sk-qwen')

  // 密钥/无关项剔除（未声明的自定义 credential 也按敏感剔除）
  for (const name of [
    'FEISHU_APP_SECRET', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY',
    'ANTHROPIC_AUTH_TOKEN', 'ACME_GATEWAY_KEY',
    'DSH_SESSION_ID', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL',
    'NODE_OPTIONS', 'RANDOM_UNRELATED',
  ]) {
    assert.ok(!(name in env), `${name} 不得传给 phase 子进程`)
  }

  // 白名单之外的父环境变量不会整包带过去
  const allowed = new Set(PHASE_ENV_ALLOW)
  for (const name of Object.keys(env)) {
    if (allowed.has(name) || name.endsWith('_API_KEY') || name === 'DSH_HOME') continue
    assert.fail(`env 里出现了非白名单变量：${name}`)
  }
})

test('P2-3：显式声明的自定义 apiKeyEnv（credential-ref）原名放行，豁免敏感剔除', () => {
  const env = buildPhaseEnv({ apiKeyEnvNames: ['ANTHROPIC_AUTH_TOKEN', 'ACME_GATEWAY_KEY'] }, fakeEnv())
  // 自定义名（_TOKEN 结尾 / 非 _API_KEY）声明后必须传过去
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-ant-auth')
  assert.equal(env.ACME_GATEWAY_KEY, 'sk-acme')
  // 标准 provider key 仍在
  assert.equal(env.DEEPSEEK_API_KEY, 'sk-deepseek')
  // 未声明的敏感变量仍剔除
  assert.ok(!('FEISHU_APP_SECRET' in env))
  assert.ok(!('GITHUB_TOKEN' in env))
  assert.ok(!('AWS_SECRET_ACCESS_KEY' in env))
})

test('P2-3：collectApiKeyEnvNames 从 patch 字面量收集自定义 apiKeyEnv 名', () => {
  const root = mkdtempSync(join(tmpdir(), 'apikey-env-'))
  try {
    const patch = join(root, 'cordis.patch.yml')
    writeFileSync(patch, [
      'plugins:',
      '  llm-pi-ai:',
      '    providers:',
      '      anthropic:',
      '        apiKeyEnv: ANTHROPIC_AUTH_TOKEN',
      '      acme:',
      '        apiKeyEnv: "ACME_GATEWAY_KEY"',
      '      deepseek:',
      '        apiKeyEnv: DEEPSEEK_API_KEY',
    ].join('\n'), 'utf8')
    const names = collectApiKeyEnvNames([patch, join(root, 'missing.yml')])
    assert.ok(names.includes('ANTHROPIC_AUTH_TOKEN'))
    assert.ok(names.includes('ACME_GATEWAY_KEY'))
    assert.ok(names.includes('DEEPSEEK_API_KEY'))
    assert.equal(new Set(names).size, names.length, '应去重')
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-2：真实 process.env 里的私有密钥也不会被整包继承', () => {
  const marker = 'DOUBAO_TEST_SECRET_LEAK'
  const oldSecret = process.env.FEISHU_APP_SECRET
  const oldMarker = process.env[marker]
  process.env.FEISHU_APP_SECRET = 'should-not-leak'
  process.env[marker] = 'should-not-leak'
  try {
    const env = buildPhaseEnv({})
    assert.ok(!('FEISHU_APP_SECRET' in env), 'FEISHU_APP_SECRET 不得出现')
    assert.ok(!(marker in env), '任意私有变量不得出现')
    assert.equal(env.DSH_HOME, process.env.DSH_HOME, '未配 dshHome ⇒ 回落环境变量 DSH_HOME')
  } finally {
    if (oldSecret === undefined) delete process.env.FEISHU_APP_SECRET
    else process.env.FEISHU_APP_SECRET = oldSecret
    if (oldMarker === undefined) delete process.env[marker]
    else process.env[marker] = oldMarker
  }
})

test('P1-2/P2-4：cwd 默认 dataRoot；workspace-write 下 cwd 必须等于 dataRoot（子目录/越界都收敛）', () => {
  const root = mkdtempSync(join(tmpdir(), 'phase-cwd-'))
  const dataRoot = join(root, 'persona', '豆包')
  try {
    const paths = { dataRoot }
    // 没配 cwd ⇒ dataRoot
    assert.deepEqual(resolvePhaseCwd({}, paths), { cwd: resolve(dataRoot), requested: null, clamped: false })
    // cwd 等于 dataRoot ⇒ 保留（沙箱可写边界=cwd，{DATA}/* 全在边界内）
    assert.deepEqual(resolvePhaseCwd({ cwd: dataRoot }, paths), { cwd: resolve(dataRoot), requested: resolve(dataRoot), clamped: false })
    // ★ P2-4：cwd 是 dataRoot 的**子目录** ⇒ 收敛到 dataRoot（否则写 {DATA}/RAW 被拒）
    const sub = resolvePhaseCwd({ cwd: join(dataRoot, 'VAULT') }, paths)
    assert.equal(sub.cwd, resolve(dataRoot))
    assert.equal(sub.clamped, true)
    // 越界目录（tmpdir 的父级：既不在 dataRoot，也不在临时目录内）⇒ 收敛
    const outside = join(tmpdir(), '..', 'doubao-not-a-phase-workspace')
    const clamped = resolvePhaseCwd({ cwd: outside, permissionMode: 'workspace-write' }, paths)
    assert.equal(clamped.cwd, resolve(dataRoot))
    assert.equal(clamped.clamped, true)
    // ★ P2-4：临时目录也不再放行（cwd=tmpdir 时 {DATA} 落在边界外）⇒ 收敛到 dataRoot
    const tmp = resolvePhaseCwd({ cwd: tmpdir(), permissionMode: 'workspace-write' }, paths)
    assert.equal(tmp.cwd, resolve(dataRoot))
    assert.equal(tmp.clamped, true)
    // danger-full-access 显式配置才尊重任意 cwd
    const full = resolvePhaseCwd({ cwd: outside, permissionMode: 'danger-full-access' }, paths)
    assert.equal(full.cwd, resolve(outside))
    assert.equal(full.clamped, false)
    const fullSub = resolvePhaseCwd({ cwd: join(dataRoot, 'VAULT'), permissionMode: 'danger-full-access' }, paths)
    assert.equal(fullSub.cwd, resolve(dataRoot, 'VAULT'))
    assert.equal(fullSub.clamped, false)
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('P1-2：Config 默认收紧为 workspace-write，并带 phase 超时', () => {
  const resolved = Config({})
  assert.equal(resolved.phases.permissionMode, 'workspace-write', 'permissionMode 默认应为 workspace-write')
  assert.equal(resolved.phases.timeoutMs, 30 * 60_000, '应有默认 phase 超时')
  assert.equal(resolved.phases.cwd, '', 'cwd 默认空 ⇒ 由代码落到 dataRoot')
})
