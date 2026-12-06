# 搭讪三层落地方案：Utility 需求 + Cadence 节奏闸 + 可修订队列

> 2026-12-01。目标：解决"低能量/没素材→长期沉默"和"素材堆积→话痨"两个病，
> 同时**尽量复用现有代码**、不引入外来库、不造重复轮子。
> 参考：GARP/proto-wanty（Sims 式 utility needs decay）、Autarkia-Cadence/cue-notify（cadence 治理）、
> Proactive AI（arXiv 2610.05159，replannable temporal queue，R3/R5/R6/R7）。

## 0. 设计本意（牢大确认过的）
- **不设额度**，只根据"该不该说、有没有话、这时机对不对"判断。
- **不强制低能量开口**（否掉"补偿=补课"）；补偿=**低能量时囤关系向素材**。
- 不靠 LLM 自觉，**判断归 LLM、控制归代码**（Proactive AI R6 / 我们的一贯原则）。

## 1. 三层 → 现有代码映射（复用为主）
| 层 | 抄的语义 | 现有可复用 | 需要新增/改 |
|---|---|---|---|
| **Utility（想不想说）** | Sims 式 needs + 效用曲线 | `MOTIVES` 权重、`pickMotive`、`scoreThemes`、`selectTheme`、`collectSeeds` | energy 改截断正态；加 `materialNeed`（库存量）与 `gapNeed`（距上次）两个输入；效用函数显式化 |
| **Cadence（能不能说）** | 频率上限/退避/长静默覆盖 | `state.minGapMs/maxPerDay/maxUnanswered/quietHours`、`isDuplicate`(24h) | 非应答**抖动退避**；**长静默 gap 覆盖**（只解 gap 门，不解 energy 门） |
| **Queue（什么时候说）** | 可修订 temporal queue | `themes.js advanceTheme`、`recentProactive`、`material.js cache` | 新增 `state.pending[]`（可修订/撤回；发送前**重裁决**；静默有界） |
| **囤料（哪来的话）** | —— | `agent.followup`（插件已有投递通道）、`ctx.llm`、tool 注册 | 新 tool `proactive_stash`；低能量触发 agent 去搜；`themes` 新增 source=`search:<topic>` |

## 2. Layer 1 · Utility（只算"想不想"，不碰配额）
```js
// decide.js：保留硬 energy 地板，其余交给效用
needs = {
  energy:   clip(Normal(0.5, 0.18), 0.15, 0.85),   // 截断正态（死日≈8%）
  material: min(1, freshSeeds / M_ref),            // 库存充足度
  gap:      clamp((now - lastProactiveAt) / (7d))  // 久未联系
}
// 效用 = 各 need 的曲线加权（线性/logistic，不用钟形；高M抑制交给 Cadence）
utility = 0.5*curve(energy) + 0.3*curve(material) + 0.2*curve(gap)
// 说：utility ≥ θ_u 且 energy ≥ 0.25 且 motive 可抽（复用 pickMotive）
```
- **复用**：`pickMotive` 的 `needsContent`/`needsHighEnergy` 过滤与权重继续用；`scoreThemes` 继续给素材打分选话头。
- **新增**：`materialNeed` 由 `collectSeeds` 后**未被 usedSeeds 消费**的种子数算；`gapNeed` 由 `lastProactiveAt` 算。
- **配置**：`proactive.needs{ energyDist:{mean,sd,min,max}, M_ref }`；旧的 `energyRange` 兼容（覆盖 mean/sd 或直接改均匀，二选一，默认正态）。

## 3. Layer 2 · Cadence（只算"能不能"，含防话痨）
在现有闸门上补两条：
1. **抖动非应答退避**：`unansweredCount` 每 +1，下次允许间隔 ×2 并加 ±jitter（照 Autarkia-Cadence 的 equal-jitter），防止"你不理我我还连发"。
2. **长静默 gap 覆盖**：`lastProactiveAt` > N 天（如 7）且 `gapNeed` 高 ⇒ **只解除 minGapMs 这一道**，让高能量日能立刻开口；**energy 门不动**（不强制）。
- **复用**：`quietHours`、`maxPerDay`、`maxUnanswered`、`isDuplicate(24h)` 全保留。
- **配置**：`proactive.cadence{ backoffFactor:2, jitterMs, longSilenceDays:7, maxPending:6 }`；
  **软抑制（§3.6）**：`dripFactor:2`、`overloadMaxPerDay:1`。

### 3.5 Cadence 通俗版（给牢大看的）
- **别贴太近**：刚说过，隔一会儿（`minGapMs`）。
- **别超量**：一天最多几条（`maxPerDay`，你不设额度就不触发）。
- **你不理我，我更谨慎**：连续没回应，下次间隔翻倍＋随机抖动，不连环催。
- **半夜别吵**：23:00–08:00 闭嘴（`quietHours`）。
- **太久没联系留个口子**：7 天没说过，允许"补一句"——但**只解开"别贴太近"那道，不硬说**（能量不够还是不说）。
- 一句话：**Utility 管"想不想说"，Cadence 管"能不能说（配额/礼数）"。**

### 3.6 素材过载软抑制（P2-2 · 2026-12-01 审计后补）
- **病**：素材堆积（库存 > M_high）时"有料"不该变成"有理由天天说"；
  旧 30 天模拟 ≈ 日更（28/30），而断言 `sends <= 30` 是假绿（结构上就不可能超过 30）。
- **药（只在过载时生效，不是平常额度）**：`freshSeedCount > gather.M_high` 时
  1. 有效 `minGapMs` × `dripFactor`（默认 2）；
  2. 当日最多 `overloadMaxPerDay`（默认 1）条（软上限）；
  3. **日粒度**至少隔 `dripFactor` 天 ⇒ 正常节奏相邻约 24h，×2 后把"日更"压成"隔天"，
     不再连续多日发。
- **不生效**：非过载 / classic / 调用方没传 `freshSeedCount` ⇒ 三项全不生效
  （用户规则「搭讪不设额度」不被破坏）。
- **口径**：30 天模拟断言从 `sends <= 30` 改为"M>M_high 期间每天 ≤1 条、
  相邻两条 ≥ dripFactor 天、且判定原因里真的命中 overload-\*"（见 §8）。

## 4. Layer 3 · 可修订队列（素材攒着，到点重裁决）
```js
state.pending = [{ seedId, seed, dueAt, contextHash, replanCount, reason }]
```
- **入队**：`selectTheme` 选中的种子先入队（不立刻发）。
  `dueAt = now + max(0, minGap/2)`（P2-4：旧实现恒 `now`，队列退化成同步发；
  现在入队至少延后半个 `minGap`，到点才重裁决）。
- **发送前重裁决**（Proactive AI R3 核心）：到点时**必须**重跑一次 `decide`（energy/quiet-hours/duplicate/contextHash 是否变）；不顺延或撤回，不硬发。`contextHash` 变了（用户新发言/主题过时）⇒ 撤回该条。
- **静默有界**（R5）：`pending` 非空且已超 `maxPending` 或超 `dueAt` 太久 ⇒ 升级为"必须处理"（要么发、要么撤回并记账），不许无限挂。
- **坏 pending 健壮性**（P3-4）：`null` / 非对象 / 缺字段 / 坏 `dueAt` 的项在进入判定前被
  `pruneInvalidPending` 剔除并逐条记 `pending-dropped:invalid`（旧实现 `findDuePending`
  遇到坏项会返回 `null` ⇒ 每轮 queue-wait **永久卡死**）。
- **复用**：消费走 `advanceTheme`；记录走 `recentProactive`；落盘走 `proactive/store.js`（单写者，别绕）。
- **撤回/修订**也写审计（`decision` 事件加 `pendingDropped/replanned`），可审计（R7）。
  ⚠️ 撤回/重排日志的 `shouldSpeak` 必须为 `false`（P3-5：旧实现 `...verdict` 的 spread
  顺序在 `shouldSpeak:false` 之后，会把"本来可以发"的 verdict 字段盖上去）。

## 5. 囤料（低能量补偿的真正落点）
- **触发**（插件侧，纯代码）：低能量日或长空闲（`energy<θ_low` 且距上次囤料 > 1 天）⇒ 置 `state.gatherDue=true`（不直接说话）。
- **执行**（agent 侧）：插件经 **`agent.followup`**（复用现有投递通道）给 agent 一条系统指令："低能量囤料：用末那识+近期话题定方向 → `web_search` 找一条 → 转成**关系向**种子 → 调 `proactive_stash` 入库"。
- **存储**：新 tool `proactive_stash({seed, axis:'relation', source:'search:<topic>', ttlHours})` ⇒ 写入素材库（新 source），`usedSeeds` 未含；上限 `M_high`，满了拒收（防囤）。
  - **入库即过关系向过滤器**（P2-5）：与 `collectSeeds` 同一把尺子 `keepRelationLine`；
    事务/技术腔的种子不进候选池，所以**入库时就拒收**（`off-topic`，明确告知），
    容量也只数"真能进候选池"的关系向条目 ⇒ 不再出现"库存虚满、被过滤项占 M_high 名额"。
  - **消费公平**（P2-3）：`scoreThemes` 给 `source: 'search:*'` 的囤料种子 +20 分
    （`STASH_SOURCE_BONUS`）。库存有 TTL，攒着不用就过期；"囤"是为了低能量时备着说，
    不是为了攒库存。冷却中/话头已消费的种子仍先被排除，加分只影响同池竞争。
  - **来源门控**（P2-1）：`collectSeeds(paths, { includeStash })` 默认**不读**素材库；
    只有 `pipeline === 'three-layer'` 且 `gather.enabled` 时才传 `includeStash: true`
    ⇒ **classic 管线的候选池与旧版逐字节一致**（即使磁盘上已有 stash 文件）。
- **在途标记 `gatherDue` 的生命周期**（P3-1）：请求发出时置 true；`proactive_stash`
  入库成功清掉；**超过 `cooldownHours` 仍未兑现 ⇒ 视为失败不补，作废并记
  `gather-request-expired`**（旧实现只写不清、且没有读点 ⇒ 死字段）。
- **不弹 session**：`agent.followup` 是会话内追加指令，不是新开 session。
- **频率**：低能量日最多 1 次；失败不补。

## 6. 配置（全可调、可关）
```yaml
proactive:
  pipeline: classic | three-layer   # 默认 classic 灰度
  needs: { energyDist:{mean:0.5,sd:0.18,min:0.15,max:0.85}, M_ref:3 }
  cadence: {
    backoffFactor:2, jitterMs:90000, longSilenceDays:7, maxPending:6,
    # 素材过载软抑制（P2-2 / §3.6；只在 freshSeedCount > gather.M_high 时生效）
    dripFactor:2, overloadMaxPerDay:1
  }
  gather: { enabled:true, lowEnergyMax:0.25, cooldownHours:24, M_high:6 }
```
- 默认 `pipeline: classic`（老逻辑），灰度开启三层；任何一层可单关。
- ⚠️ **Config 的暂停（`proactive.paused`）是判定视图，不是状态**（P1）：
  它只经 `decide(..., { pausedByConfig })` 影响本次判定，**绝不**写回 `state.paused`。
  旧实现把它合并进 `readState()` 再被队列写回 ⇒ 取消暂停后永久停摆。

## 7. 改动文件（复用优先）
- `lib/proactive/decide.js`：energy 正态；utility 计算；加 `materialNeed/gapNeed`；保留现有闸门。
- `lib/proactive/themes.js`：`collectSeeds` 增 `search:*` 来源；`scoreThemes` 加"库存充足度"权重（可选）。
- `lib/proactive/material.js`：库存/上限/新鲜度。
- `lib/proactive/index.js`：`pending` 队列生命周期、发送前重裁决、gather 触发、`agent.followup` 接线。
- `lib/proactive/state.js`/`store.js`：新增 `pending`、`gatherDue`、`lastGatherAt` 字段（单写者）。
- `lib/memory/...`? 不动。新增 tool 注册（`proactive_stash`）走 `tools.js` 或 proactive facade 的 tool 注册。
- `test/`：新增 `proactive-utility/cadence/queue` 测试；既有 `decide/themes` 测试保留。

## 8. 验收
- 单测：需求曲线/正态抽样边界；抖动退避；长静默只解 gap 不解 energy；队列重裁决（contextHash 变→撤回）；静默有界；`proactive_stash` 库存上限。
- 行为：低能量日**不硬说**、但囤料；高能量日有料可说、cadence 不超频；7 天无联系由长静默覆盖兜底（仅高能量）。
- 全量测试绿；headless/plugin 回退不回归；不弹 session。
- **30 天干跑（口径已改，2026-12-01 审计后）**：用真实 state 副本模拟 30 天，
  统计"说/囤/合计"。断言不再用 `sends <= 30`（假绿），而是：
  1. 低能量日**零发送**，且**会囤料**（每天最多 1 次）；
  2. 素材持续堆积 ⇒ `freshSeedCount > M_high` 的**过载期确实出现**；
  3. **过载期不连续多日发**：每天 ≤ `overloadMaxPerDay` 条、相邻两条 ≥ `dripFactor` 天，
     且判定原因里真的命中 `overload-drip` / `overload-daily-cap`（抑制不是摆设）；
  4. **囤料→消费闭环**：`stashSends > 0`（库存素材真的被选中说过，而不是囤了永远排最后）；
  5. 不饿死（最长静默 < 5 天）；相邻发送 ≥ 基础 `minGap`。
- **回归护栏**（2026-12-01 审计新增，逐项有测试）：
  - P1：配置暂停 → 队列 drop/defer/裁剪写回 ⇒ `state.paused` 不被持久化；取消暂停后能恢复说话；
  - P2-1：classic + 已有 stash 文件 ⇒ 候选池不含 stash 种子；
  - P2-2：`proactive-overload.test.js`（软抑制只在过载生效、非过载不设额度）；
  - P2-3：库存素材被选中/消费（单测 + E2E + 30 天模拟 `stashSends > 0`）；
  - P2-4：入队 `dueAt = now + minGap/2`（不是入队即发）；
  - P2-5：事务腔 stash 入库即拒收；坏条目不计 `M_high` 名额；
  - P3-1：`gatherDue` 在途去重 + 超 cooldown 统一清理（有读点、有清理点）；
  - P3-4：坏 pending 被剔除记账，队列不永久卡死；
  - P3-5：撤回/重排日志 `shouldSpeak:false`。

## 9. 风险
- `agent.followup` 触发的囤料会花一次 agent 回合（token）；限 1 次/低能量日、失败不补。
- 队列重裁决增加一次 decide（便宜）；`contextHash` 要选对（用户新发言/主题变化）。
- 正态抽样要 clip，且允许 `energyRange` 兼容。
- 三层默认关、灰度开，随时回退 classic。

## 10. 明确不做
- 不引入 PyPI/npm 库（跨语言/多依赖）。
- 不做二维高斯联合控制器。
- 不把"防话痨"塞进能量钟形曲线（交给 cadence）。
- 不强制低能量开口。

## 11. 成本（已评估：可忽略，不作为设计约束）
- **纯代码部分**（utility / cadence / 队列重裁决 / 库存）= **0 token**。
- **唯一模型开销**：低能量日"囤料"回合。低能量日约 8%（截断正态）≈ 2.5 次/月，每次一次 `agent.followup` 回合（复用会话上下文 + `web_search` + `proactive_stash`）。
  - deepseek-flash：每次 ≈ ¥0.016 ⇒ **≈ ¥0.04/月**。
  - deepseek-v4-pro：每次 ≈ ¥0.07 ⇒ **≈ ¥0.18/月**。
- 说出去的那条搭讪是"搭讪本身"的开销（现在也会说），不算本机制的额外成本。
- 结论：**成本可忽略，不参与取舍**；实现上无需为省 token 做特殊设计。

## 12. 兼容与回退
- `proactive.pipeline: classic | three-layer`，默认 `classic`，灰度开三层。
- 三层各自可单关（`needs/cadence/queue/gather` 开关）。
- **classic 回退 = 旧 `decide` 路径 + 旧候选池，行为零变化**：
  - 过载软抑制、`pausedByConfig`、`freshSeedCount` 都只在 `three-layer` 下生效
    （classic 判定输出由 `proactive-classic-golden.test.js` 的黄金值守护）；
  - `collectSeeds` 默认**不读**囤料库（P2-1）⇒ 即使磁盘上有 `proactive-stash.json`，
    classic 的候选池也与旧版逐字节一致。
