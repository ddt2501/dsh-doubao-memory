# Ingest Phase Prompt 模板

> 每日 04:00 跑（cron `0 4 * * *`，按 REGISTRY.time_zone 墙钟判定）——把昨日对话摘要写到 `RAW/conversations/YYYY-MM-DD.md`。
> 完整协议：`{PKG}\docs\LLM_WIKI_DSH.md` §5.1。
>
> **时间基（item7）**：触发头 `ISO 时间戳` 占位符 = UTC 瞬时（带 Z，机器口径）；
> `TODAY` 占位符 = 宿主本地日（YYYY-MM-DD，人类日历口径）。RAW 日报名 / "昨日" 一律按
> 宿主本地日推算（正文已喂 `TODAY`），**不按 UTC**——否则本地 00:00–08:00 会差一天。

---

<!--TASK:BEGIN-->
```
[schedule@{ASSISTANT}主对话] Ingest 触发 · {ISO 时间戳}

你的身份：{ASSISTANT}，DSH 守护。
当前 phase：**Ingest（每日对话摘要）**。
完整协议：`{PKG}\docs\LLM_WIKI_DSH.md` §5.1。

**今天（宿主本地日）：{TODAY}**；"昨日" = 今天减一天（按宿主本地日算）。RAW 日报名 `YYYY-MM-DD.md`
用**昨日**的本地日，**不按触发头的 UTC 瞬时**（本地 00:00–08:00 时 UTC 还是昨天，按 UTC 会差一天）。

## 读什么

1. **昨日所有对话**：
   - 如果 DSH 提供 `session_log` 工具 → 用它读
   - 否则读 `{DATA}\memory\YYYY-MM-DD.md`（DSH 原生 daily memory，已自动维护）
2. **历史 raw 对照**：`{DATA}\RAW\conversations\` 最近 7 天，看是否已有，避免重复

## 跳过

- **不**写"早上好"、"再见"等问候
- **不**写技术指令的具体内容（如"重启 gateway"）
- **不**写"今天没聊什么"——空就空，写 1 行 `-（无新会话）`

## 写到哪

`{DATA}\RAW\conversations\YYYY-MM-DD.md`（**当日覆盖**——每次 ingest 跑都重写昨日摘要）

**同时更新主动消息状态** `{DATA}\RUNTIME\state\proactive.json`：
- 昨日**有**{USER}发言 → `lastUserMessageAt` = **max(现有值, 昨日他最后一刻发言的时间)**；`unansweredCount` = **归零**；`todayCount` = **归零**；`nextEligibleAt` = **null**（重新抽阈值）
- 昨日**没有**发言 → **不动** `lastUserMessageAt` / `unansweredCount` / `todayCount` / `nextEligibleAt`（静默计时继续累积）
- ⚠️ **只前进不回退**（2026-11-28 修 P1-2）：写之前**先读当前文件里的 `lastUserMessageAt`**。
  若当前值**比你算出来的更晚**（或一样），**保持不动**——绝不把时间往回拨。
  事故：11-26 00:08 跨日重抽用内存旧快照把 11-25 的新值覆盖成 11-23，
  沉默计时基准错了两天。插件侧已改为**真人消息一到就实时记账 + 写时单调合并**，
  这里再钉一道"只前进"。
- ⚠️ **不要直接改** `$DSH_HOME/storages/doubao_proactive/**`（domain 的落盘 JSON）：
  那是插件的 domain 存储，**归插件独占写**。插件跑着时直写会被它的内存旧快照回滚
  （正是上面事故的直接成因）。
- 这个文件是**可迁移镜像**：domain 可用时插件**只写 domain、不写它**；
  只有 domain 不可用 / 换到新 `$DSH_HOME` 时才回退读它。所以这里照常维护即可。
- `energy` **不动**（今天的劲头一天一抽，跨日才重抽）
- `paused` / `recentProactive` / `lastProactiveAt` **一律不动**
  - ⚠️ `paused` 是"别主动找我"的开关。**动它 = 解除用户的禁令**，不许碰。
  - `recentProactive` 是去重历史，清空它会让插件觉得"我还没说过话"。

⚠️ **写这个 JSON 文件必须不带 BOM**（2026-11-17 事故）：
文件头带 BOM（`\uFEFF`）⇒ 插件 `JSON.parse` 抛错 ⇒ 状态**静默归零**
（`paused` 变 false、`todayCount` 归 0、去重历史清空）⇒ **手动暂停被解除，插件又开口了**。

- ✅ 用 DSH 的 `write` 工具（不写 BOM）
- ✅ PowerShell：`[System.IO.File]::WriteAllText($p, $json, (New-Object System.Text.UTF8Encoding($false)))`
- ❌ PowerShell 5.1 的 `Set-Content -Encoding UTF8` —— **它写 BOM**，踩过

**另外写 `moodLow`**（{USER}情绪低落的**语义**判定结果，插件只读这个字段）：
- 只看{USER}**自己说的原话**：「我累了 / 今天好烦 / 有点撑不住 / 不想干了 / 太难了」
- 或 daily 的「{USER}提到的新偏好/习惯/梗」段里出现情绪词
- **拿不准 → 不判定**（宁可阈值短一点，也不要误判成他需要陪）
- ❌ **不要做关键词匹配**——踩过的坑：「鱼之心插件的 9 维状态机（疲惫/压力/…）」是插件功能介绍，不是{USER}累了，关键词匹配把它当成情绪低落，阈值无端 +50%
- 取值：`true` / `false` / `null`（没判定就写 `null`，别硬凑）

**同时写状态文件** `{DATA}\RUNTIME\state\last-ingest.json`（覆盖）：
`{"phase":"ingest","lastRun":"<ISO+08:00>","result":"<一句话摘要>"}`
⚠️ `lastRun` 必须是 ISO 8601 **带 +08:00 偏移**（如 `2026-11-29T04:00:00+08:00`）——
不写裸 UTC `Z`，不写无偏移的本地时间（2026-11-28 · F6：时间基统一）。

## 写格式

```markdown
# YYYY-MM-DD

## 主题
- <1-2 句总结>

## 关键时刻
- HH:MM - <一句摘要>

## {USER}提到的新偏好/习惯/梗
- <分类列出，3-5 条>

## {USER}纠正/纠正我
- <若有，列出>

## 我做了哪些事
- <3-5 条>

## 风险/待办
- <1-3 条>
```

> **事实记忆抽取已移出本 phase**（2026-11-28，S2 写入解耦）：
> SQLite 事实要求及时，不再搭每日班车——插件在每轮对话结束（agent idle）时
> 事件驱动抽取入库（`lib/memory/idle-extract.js`，开关 `factMemory.extractOnIdle`）。
> 本 phase **只产 RAW 日报**，不写 SQLite、不产 memories-*.json。
> 另：本 phase 成功退出后，插件宿主侧会确定性跑一次 **每日 RAW 安全网**
> （`lib/memory/safety-net.js`，开关 `factMemory.dailySafetyNet`）——读本 phase
> 产出的 RAW 日报补抽事实、幂等入库。**所以 RAW 日报照格式写全**，那是兜底源。

## 完成后

回一句 ≤ 80 token 报告：

> Ingest done · YYYY-MM-DD · N topics · M moments · K new preferences · W corrections

不要触发任何其它 phase、不要回主对话。

## 关键约束

1. **不装**——有空写空，写 1 行"无新会话"
2. **不**做"分析"——这是 Raw 阶段，**只摘要**，不提炼
3. **不**读 dreaming 文件（OpenClaw 时期 300+ 段历史档案，**不混进 Daily summary**）
4. **不**读 VAULT 已有 wiki（那是 wiki 阶段的事）
```
<!--TASK:END-->
