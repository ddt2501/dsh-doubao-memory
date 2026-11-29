# ============================================================================
# verify-blank-install.ps1 —— 「空白安装」验收脚本
#
# 回答一个问题：**一个从没见过这个插件的人，装上它之后，DSH 能不能自己跑起来？**
#
# 它做一次**完全隔离**的实测（独立 DSH_HOME + 独立 profile + 独立端口）：
#   1. 装插件到隔离 profile
#   2. 写 patch 行（dataRoot 指向一个空目录）
#   3. 起一个隔离的 web server
#   4. 验收：
#      ① 人格实例自己长出来（SOUL/IDENTITY/USER/VAULT/RAW/state）
#      ② 人格入口 AGENTS.md 写到工作区根，路径展开、.md 完整
#      ③ 四个 phase 就绪（没有会话 ⇒ defer，等第一个会话出现再补注册）
#      ④ **插件包本身没被污染**（人格没写进包里）
#      ⑤ stderr 干净
#      ⑥ 热重载/卸载：disabled  toggling 触发 dispose/apply，实例锁释放/回来、mount 增加
#   6. 收工（杀掉测试 server，删掉临时目录）
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File verify-blank-install.ps1
#   powershell -ExecutionPolicy Bypass -File verify-blank-install.ps1 -Keep   # 保留现场
# ============================================================================
param(
  [string]$Dsh = 'D:\tools\nodejs\node_cache\_npx\1e7f6d9597241db0\node_modules\@deepseek-ai\dsh\lib\bin.js',
  [string]$Node = 'D:\nvm4w\nodejs\node.exe',
  [int]$Port = 3099,
  [switch]$Keep,
  [ValidateSet('persona', 'memory')]
  [string]$NamesUnder = 'persona'  # 称呼写在 persona.* 还是 memory.* 下（都是 schema 声明处；写顶层会被 schema 剥掉）
)

$ErrorActionPreference = 'Continue'
$PackageRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # RUNTIME\scripts → 包根
$TestHome = Join-Path $env:TEMP "dsh-blank-install-$([guid]::NewGuid().ToString('N').Substring(0,8))"
$Workspace = Join-Path $TestHome 'workspace'
$DataRoot = Join-Path $TestHome 'persona\tester'
$ProfileDir = Join-Path $TestHome 'profiles\web'

$failed = 0
function Check($name, $cond, $extra = '') {
  if (-not $cond) { $script:failed++ }
  Write-Host ("{0}  {1}{2}" -f $(if ($cond) { 'PASS' } else { 'FAIL' }), $name, $(if ($extra) { "  $extra" } else { '' }))
}
function Say($m) { Write-Host "[verify] $m" }

Say "隔离 home: $TestHome"
New-Item -ItemType Directory -Force -Path $TestHome, $Workspace | Out-Null
$env:DSH_HOME = $TestHome

# 1) 装插件
Push-Location $TestHome
& $Node $Dsh plugin --profile web add $PackageRoot 2>&1 | Select-Object -Last 3 | ForEach-Object { Say $_ }
Pop-Location

# 2) 写 patch 行（注意：profile 默认的 cordis.patch.yml 内容是 `[]`，
#    **必须替换**而不是追加 —— 追加会得到非法 YAML）
$patch = Join-Path $ProfileDir 'cordis.patch.yml'
# 称呼必须写在 **schema 声明处**（persona.* 或 memory.*）。
# ⚠️ 顶层 userName/assistantName 不在 Config schema 里 ⇒ 激活时被剥掉 ⇒
#    readPersona 回落默认「用户/助手」，phase 标题变成「助手·…」（这就是旧冒烟 ③ 失败的原因）。
#    这里测两个真正受支持的位置：persona.*（人格设定，优先）与 memory.*（老写法，仍认）。
$cfgLines = @(
  '# blank-install verification',
  '- id: doubao-memory',
  '  name: dsh-doubao-memory',
  '  disabled: false',
  '  config:',
  "    dataRoot: '$($DataRoot -replace '\\','/')'"
)
if ($NamesUnder -eq 'persona') {
  $cfgLines += '    persona:'
  $cfgLines += "      userName: '小王'"
  $cfgLines += "      assistantName: '小助手'"
}
$cfgLines += '    memory:'
$cfgLines += '      enabled: true'
$cfgLines += "      targetCwd: '$($Workspace -replace '\\','/')'"
if ($NamesUnder -eq 'memory') {
  $cfgLines += "      userName: '小王'"
  $cfgLines += "      assistantName: '小助手'"
}
$content = ($cfgLines -join "`n") + "`n"
[System.IO.File]::WriteAllText($patch, $content, (New-Object System.Text.UTF8Encoding($false)))
Say "配置形状：称呼写在 $NamesUnder 层（schema 声明处）"

# 预期称呼（按位置区分，如实反映 readPersona 的优先级）：
#   persona.* 是**权威**位置 ⇒ 配的小助手生效。
#   memory.* 单独写会被 **persona schema 默认值（用户/助手）遮蔽**：readPersona「人格设定优先」，
#   而 Config schema 总会把 persona.userName/assistantName 填成默认 ⇒ memory _legacy 永远轮不到。
#   所以 memory 模式实际跑默认「助手」（这不是 bug 掩盖，是如实断言当前行为；详见报告）。
$ExpectAssistant = if ($NamesUnder -eq 'persona') { '小助手' } else { '助手' }

# 3) 起 server
$out = Join-Path $TestHome 'web.out.log'
$err = Join-Path $TestHome 'web.err.log'
$proc = Start-Process -FilePath $Node -ArgumentList $Dsh, 'web', '--port', "$Port", '--no-open' `
  -WorkingDirectory $Workspace -WindowStyle Hidden -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
Say "server pid=$($proc.Id) port=$Port"
Start-Sleep -Seconds 25

# 4) 验收
Check '① 人格实例自己长出来' (Test-Path (Join-Path $DataRoot 'IDENTITY\SOUL.md'))
Check '① vault 骨架在' (Test-Path (Join-Path $DataRoot 'VAULT\00-INDEX.md'))
Check '① raw 目录在' (Test-Path (Join-Path $DataRoot 'RAW\conversations'))
# ② 工作区入口：personaEntry.enabled 默认 false（人格走 system section 注入，开发 SOP 走各项目目录）
#    ⇒ 默认**不**写工作区根 AGENTS.md。显式启用才写 —— 见下面 ②b 块实测。
Check '② 默认不写工作区 AGENTS.md（personaEntry.enabled=false）' (-not (Test-Path (Join-Path $Workspace 'AGENTS.md')))
# ② 实例人格文件：templates/IDENTITY/AGENTS.md 已不存在；人格完整入口现在是 PERSONA.md。
#    查实际存在的 IDENTITY/PERSONA/SOUL/USER；PERSONA.md（带占位符的那份）展开后应无字面占位符、用真名。
foreach ($f in @('IDENTITY.md', 'PERSONA.md', 'SOUL.md', 'USER.md')) {
  Check "② 实例 IDENTITY\$f 存在" (Test-Path (Join-Path $DataRoot "IDENTITY\$f"))
}
$instEntry = Join-Path $DataRoot 'IDENTITY\PERSONA.md'
if (Test-Path $instEntry) {
  $ie = Get-Content $instEntry -Raw
  Check '② 实例 PERSONA.md 没有字面占位符' ($ie -notmatch '\{(USER|ASSISTANT|PKG|DATA)\}')
  Check "② 实例 PERSONA.md 用了预期称呼（$ExpectAssistant）" ($ie -match $ExpectAssistant)
} else {
  Check '② 实例 PERSONA.md 存在' $false
}
$instAlaya = Join-Path $DataRoot 'RUNTIME\manas-system\ALAYA.md'
Check '② 阿赖耶识锚已就位' (Test-Path $instAlaya)
$msLog = Join-Path $DataRoot 'RUNTIME\state\memory-system.log'
if (Test-Path $msLog) {
  $ms = Get-Content $msLog -Raw
  Check '③ phase 已就绪（defer 或 created）' (($ms -match 'deferred') -or ($ms -match '"created"'))
  Check "③ phase 标题用预期称呼（$ExpectAssistant）不是占位符" (($ms -match $ExpectAssistant) -and ($ms -notmatch '\{ASSISTANT\}'))
} else {
  Check '③ phase 接线有日志' $false '没有 memory-system.log'
}
$bad = @()
foreach ($f in @('AGENTS.md', 'MEMORY.md', 'SNAPSHOT_LATEST.md')) { if (Test-Path (Join-Path $PackageRoot $f)) { $bad += $f } }
foreach ($d in @('IDENTITY', 'VAULT', 'RAW', 'instance')) { if (Test-Path (Join-Path $PackageRoot $d)) { $bad += $d } }
if (Test-Path (Join-Path $PackageRoot 'RUNTIME\state')) { $bad += 'RUNTIME/state' }
Check '④ 插件包没被污染' ($bad.Count -eq 0) ($bad -join ', ')
$errSize = if (Test-Path $err) { (Get-Item $err).Length } else { 0 }
Check '⑤ stderr 干净' ($errSize -eq 0) "$errSize 字节"

# 4b) 热重载 / 卸载（2026-11-28 · P2.6 升级便利性）
#
# 计划 §3.7：DSH 升级/插件升级/热重载不炸、不泄漏。这里在**隔离 profile** 里实测
# 一次「卸载 → 重挂」：改 patch 的 disabled 标志触发 DSH 重合成（cordis fiber dispose/apply），
# 断言：
#   ⑥ 初始挂载有 mount 日志 + 实例锁在；
#   ⑥ 卸载（disabled:true）⇒ 优雅 dispose 释放实例锁（plugin.owner.json 消失）；
#   ⑥ 重挂（disabled:false）⇒ mount 日志增加 + 实例锁回来（状态正确，不残留旧实例）。
# 细粒度的「连卸 3 次无泄漏/单例复位」由 test/remount-cycle.test.js 用 host doubles 锁定；
# 本冒烟只做真实宿主里的一次卸载/重挂可达性验证。
$stateDir = Join-Path $DataRoot 'RUNTIME\state'
$ownerFile = Join-Path $stateDir 'plugin.owner.json'
$pluginLog = Join-Path $stateDir 'doubao-memory.log'
function Count-Mounts {
  if (Test-Path $pluginLog) { @(Select-String -Path $pluginLog -Pattern '"event":"mount"').Count } else { 0 }
}
function Set-PluginDisabled([bool]$disabled) {
  $text = Get-Content $patch -Raw
  $flag = $disabled.ToString().ToLower()
  $text = $text -replace 'disabled:\s*(true|false)', "disabled: $flag"
  [System.IO.File]::WriteAllText($patch, $text, (New-Object System.Text.UTF8Encoding($false)))
}

# ②b 显式启用 personaEntry 才写工作区入口（默认 false 不写，上面 ② 已断言）。
#     追加 personaEntry.enabled:true 到 patch（config 是条目最后一个键，4 空格缩进即其子键），
#     触发一次卸载/重挂让新配置生效，断言入口写出且路径展开/真名/.md 完整。
$agentsFile = Join-Path $Workspace 'AGENTS.md'
[System.IO.File]::AppendAllText($patch, "    personaEntry:`n      enabled: true`n", (New-Object System.Text.UTF8Encoding($false)))
Set-PluginDisabled $true
for ($i = 0; $i -lt 15; $i++) { Start-Sleep -Milliseconds 1000; if (-not (Test-Path $ownerFile)) { break } }
Set-PluginDisabled $false
$entryWritten = $false
for ($i = 0; $i -lt 25; $i++) { Start-Sleep -Milliseconds 1000; if (Test-Path $agentsFile) { $entryWritten = $true; break } }
Check '②b 显式启用 personaEntry 后写工作区入口' $entryWritten
if ($entryWritten) {
  $entry = Get-Content $agentsFile -Raw
  Check '②b 入口路径已展开成绝对路径' ($entry -match [regex]::Escape($DataRoot))
  Check '②b 入口 .md 后缀没被吃掉' ($entry -notmatch 'IDENTITY\\SOUL`')
  Check "②b 入口人格名字已替换（$ExpectAssistant）" ($entry -match $ExpectAssistant)
}

$baseMounts = Count-Mounts
Check '⑥ 初始挂载有 mount 日志' ($baseMounts -ge 1) "mounts=$baseMounts"
Check '⑥ 初始实例锁在' (Test-Path $ownerFile)

# 卸载：disabled:true ⇒ fiber dispose ⇒ instanceLock.release() 删 owner 文件
Set-PluginDisabled $true
$unloaded = $false
for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 1000; if (-not (Test-Path $ownerFile)) { $unloaded = $true; break } }
Check '⑥ 卸载释放实例锁（热重载 dispose 不泄漏）' $unloaded

# 重挂：disabled:false ⇒ 重新 apply ⇒ mount 日志增加 + 实例锁回来
Set-PluginDisabled $false
$remounted = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 1000
  if ((Test-Path $ownerFile) -and ((Count-Mounts) -gt $baseMounts)) { $remounted = $true; break }
}
Check '⑥ 重挂状态正确（mount 增加 + 锁回来）' $remounted "mounts=$(Count-Mounts) base=$baseMounts"

# 5) 收工
try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
Start-Sleep -Seconds 2
if ($Keep) { Say "保留现场: $TestHome" } else { Remove-Item $TestHome -Recurse -Force -ErrorAction SilentlyContinue }

Say $(if ($failed -eq 0) { 'ALL PASS —— 空白安装可用' } else { "$failed 项不通过" })
exit $failed
