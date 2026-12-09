# PR1 v2.2 施工单 · 住相修复与观测

> 定稿日期：2026-12-07
> 基线：v1.2.7（HEAD `9dcf17d`），测试基线 584
> 来源：v1 方案（Downloads）+ 三轮复核（豆包 × 基米奈）后的收敛版本
> 本文档是**施工蓝本**，不是讨论记录。所有行号已对 v1.2.7 源文件核实。

---

## 0. 共识与勘误记录

三轮复核中已确认并修正的事实（避免后续重复争论）：

| 事项 | 结论 |
|---|---|
| generator.js L496/L526/L617 | 不存在（文件 251 行）。实际坐标：L23 / L25 / L53 / L144 |
| `continuity` 告警死代码 | 确认。snapshot/index.js L206 先赋值，L211 与自身比较，相似度恒 1.0 |
| B-reuse `(轮 N)` 叠罗汉 | 确认。generator.js L144；日志实证 `…(轮 4)`、`…(轮 7)` |
| 称谓硬编码 | 确认 50.5%（265/525）生成带 `name_variant:用户`；**11-22 起 100%**，根因 commit `3a09e55`（11-20 去人格化把 prompt 写死成「用户」，而 profile `userName: 牢大`） |
| `name_variant:用户` 是否误报 | **误报率 0%**：265 条告警无一含「用户体验/多用户」等合法复合词，全部是模型真在叫「用户」 |
| 首轮失败兜底句 | 确认。中性句「对话继续，我在认真听。」只出现在失败轮（正常轮 0 次），23 次 |
| 17.9% 兜底率 | 确认（504 次生成 90 次兜底；按周 4%~41% 波动；70% 是 empty_response，单次尝试中位 1866ms，**不是超时**） |
| `generator.js` L13「默认总预算 2.5s」 | **过期注释**。实际默认 `timeoutMs: 90000`（snapshot/index.js L69、config.js L489），perAttempt 45s |
| 住相第 5 项输入「相关主题」 | **事实恒定**：credit 开启时 511 条真实住相当输入只产出 9 种结果，前三种（同样三条主题、仅顺序不同）覆盖 89.4%；关闭 credit 后 325 种、最常见仅 4.5% |
| `07-INDEX.md` L43 | 白纸黑字：`- [[05-PROJECTS/JitRL-研究]] — 住相不接 JitRL；记忆召回 +17.8（p<0.0001）` |
| 方向漂移（cadence 回锚的理由） | **实测证伪**：11-20 后会话内四分位叫「牢大」比例 32/37/35/34%，与首轮相似度 0.187→0.170，均平 |
| 2-gram ≥0.70 阈值 | 338 对干净样本中仅 1 对（0.3%），且是完全重复文本。**先纯记录，不设阈值** |
| PR3 改名 `dsh-manas-memory` | 取消。保留 `dsh-doubao-memory` 身份锚 |

---

### 0.1 测试基线勘误（2026-12-07 实测）

「基线 584」是**总用例数**，不是全绿。迁移后实测为 **584 tests / 579 pass / 5 fail**，PR1 的验收标准是**不得新增失败**，不是清零这 5 条：

| 失败 | 性质 | 处置 |
|---|---|---|
| `RUNTIME/scripts/test-client-page.mjs`、`test-persona-config.mjs`、`test-persona-protection.mjs`、`test-persona-switch.mjs` | 脚本写死迁移前路径 `D:/dsh/packages/dsh-doubao-memory`（ERR_MODULE_NOT_FOUND） | **不属 PR1**。迁移遗留，单独一次 4 行修复 |
| `test/proactive-3layer-sim.test.js`「30 天模拟」 | 确定性失败（不是 flake）：`stashSends=0`，囤料从未被消费 | **不属 PR1**。见 §5 顺带发现 |

后续任何人引用「测试基线」时必须说清是「584 总数 / 579 绿」。

## 1. 核心不变量（红线，机器可验）

### 1.1 相层度量单向流出（修订版）

**相层的任何度量——无论数值、分桶还是布尔——严格单向流出，绝不回流到相层的生成决策。**

三类边界：

- **禁止进入机器决策**：不触发重试、不参与候选排序、不进生成 Prompt、不做自动反馈。
- **禁止数值分进入相层输入**：任何来自经验层/藏识层的数值分（如 recall credit）不得作为住相的生成输入。住相输入只允许五类非数值材料：当前消息 / 上轮住相 / 末那识文本 / SOUL 维度命中 / 字面相关的 wiki 主题。
- **允许面向人展示**：离线抽检、统计报表、人工定性。度量可以给人看，不能给代码用。

### 1.2 架构护栏（新增测试，CI 锁死）

`test/import-graph.test.js` 只管**跨域**（同域 import 合法），因此以下同域约束必须新写测试：

1. `lib/snapshot/**` 不得 import `lib/core/recall-credit.js`（阻止 credit 再次接回住相）。
2. `lib/snapshot/generator.js`、`lib/snapshot/inputs.js` 不得 import `lib/snapshot/store.js`（生成路径只写不读 metrics）。

### 1.3 不改的导出契约

- `lib/index.js` 恰导出 `{Config, apply, classifyPersonaDir, listPersonas, resolvePaths}`。
- 各域 facade 导出集合不变（`test/import-graph.test.js` 断言）。
- `gen.callLLM === coreLlm.callLLM`（同一绑定）。

---

## 2. 施工顺序与观测窗口

**顺序不可乱，理由是归因**：a 只加观测不改行为，必须先落地；b/c 都会改变住相内容，不能同一窗口；d/e 是清理与接线，放后。

| 步 | 内容 | 是否改行为 | 观测窗口 |
|---|---|---|---|
| **a** | 空响应埋点（core + generator + 日志） | 否（纯观测） | 先跑 ≥3 天，定位 17.9% 根因 |
| **b** | 称谓双端解耦 + metrics 版本字段（`promptFingerprint` 重置已验证为死代码并删除） | 是 | 窗口 A，对照 11-22 回归 |
| **c** | 第 5 项输入去 credit + 护栏测试 | 是 | 窗口 B，独立于 A |
| **d** | 死代码清理（continuity / B-reuse / 阈值语义） | 是（仅日志） | 可与 c 并行 |
| **e** | 末那识 init 接线 + `seeded` 状态 | 是 | 窗口 C |

---

## 3. 各步施工细则

### a) 空响应埋点（P0，纯观测）

**目标**：定位 17.9% 兜底中 70% 的 `empty_response` 根因（假设：reasoning token 吃光 `maxTokens: 160`，或 provider 空响应）。

**关键约束**：不改 `maxTokens` / `timeoutMs` / `maxAttempts` / prompt 文本 / 连续性逻辑。本步只加"看得见"。

#### a-1 `lib/core/llm.js`

现状：`callLLM` 返回 `{ text, ms, failure }`；`reasoning-delta` 在 L71 被静默丢弃；`finish` chunk 在 L82-93 内部消费、从不外传；`onChunks` 只在兜底分支被调用（L97），且门控 `<= 3`。

改动：
- 在 `for await` 循环内收集：
  - `usage`：所有 `chunk.type === 'usage'` 的 `chunk.usage` 合并为一个对象（后到覆盖前到字段，保留 `outputTokens` / `inputTokens` / reasoning/thinking token 明细，字段名按适配器实际给出的键**原样保留**，不做归一化）。
  - `blockTypes`：所有 `chunk.type === 'block-start'` 的 `chunk.blockType` 值数组（按出现顺序，最多 16 个）。
  - `finishReason`：`chunk.type === 'finish'` 时的 `chunk.reason?.kind`（无则 `null`）。失败路径（L83-91）已有 `failure`，`finishReason` 保留为 `'error'` / `'aborted'`。
- 返回值扩为 `{ text, ms, failure, usage, blockTypes, finishReason }`，**`text/ms/failure` 语义不变**。
- **不改** `onChunks` 的调用条件与门控（`chunks.length + blocks.length <= 3` 保持原样）；**不改** `reasoning-delta` 的丢弃行为。

> 注：放宽门控需连带评估 `lib/jitrl/score.js` 的 `onChunks` 用法，本步不做。若排查证明前 3 个 chunk 不足以定位，再单开一步。

> **a 步实施补充（2026-12-07 拍板）**：
> - 观测收集放在 `try` 之外的作用域，**超时/异常路径也带出"已经收到的" `usage`/`blockTypes`**（`finishReason` 仍按"无 finish ⇒ null"）。理由：超时时若只收到 thinking 块，正是"reasoning 吃光 `maxTokens`"的核心证据——这正是本步要抓的东西。无行为变化，保留。
> - `usage` 空值用 `null`（不是 `{}`），与 generator 兜底路径形状一致。

#### a-2 `lib/snapshot/generator.js`

- `generateSnapshot` 返回值新增 `usage` / `blockTypes` / `finishReason`（来自本次实际调用；多模型降级时取**最后一次实际调用**的值）。
- **B-reuse 路径**返回 `usage: null, blockTypes: [], finishReason: null`（该轮无模型调用）。
- **兜底路径透传最后一次实际调用的观测值**（**不要**固定成 null/[]/null）：empty_response 兜底轮最关键的证据——「是不是只出了 thinking 块 / reasoning 用了多少 token」——正好在兜底轮。固定 null 会让本步白做。实现见 `generator.js` L198-200 / L259-264。
- 修正 L11-14 过期注释：「默认总预算 2.5s」→「默认 `timeoutMs: 90000`（后台生成，不占用户等待时间）；perAttempt = budget/2」。

#### a-3 `lib/snapshot/index.js`

- `'generated'` 日志新增：`model`（`result.model`）、`triedModels`、`usage`、`blockTypes`、`finishReason`。
- `store.record()` 新增：`used_model`（字符串|`null`）、`finish_reason`（字符串|`null`）、`usage`（对象|`null`）。**不得**加任何分数型字段（见 §1.1）。
  - `used_model` 在 **B-reuse 轮为 `null`**（该轮没有模型调用，写 `'none'` 是假数据，`null` 语义正确）。
  - 白名单机制：`test/snapshot-observability.test.js` 用 `OLD_METRIC_KEYS` 断言 metrics 新增键，**每一步新增审计字段时同步扩展白名单**（b/e 加 `prompt_schema_version`/`seeded` 等，c/d 加观测字段），这是红线的机器可验版，不要绕过它。

#### a-4 测试

新增 `test/snapshot-observability.test.js`：
- 用 mock `ctx.llm.stream` 喂 `block-start(text)` → `usage(含 reasoning token)` → `finish(reason.kind='stop')` → `text-delta`，断言 `callLLM` 返回的 `usage/blockTypes/finishReason` 正确，且 `text` 不变。
- 断言 `onChunks` 仍只在兜底分支被调用（喂 10 个可识别 chunk，`onChunks` 调用次数为 0）。
- `test/import-graph.test.js` 既有断言不得修改。

**验收**：`node --test` 全绿（584 + 新增）；行为零变化（不新增/删除任何重试、不改变 prompt）。

---

### b) 称谓双端解耦 + 配置指纹重置（P0）

#### b-1 `lib/snapshot/generator.js`

- `SYSTEM_PROMPT` / `B_SYSTEM_PROMPT` 改为工厂：
  - `buildSystemPrompt({ assistantName, userName })`
  - `buildBSystemPrompt({ assistantName, userName, prev })`
- **修掉自相矛盾**：现 L25 `对象: 用户 (固定称呼，只用"用户"或"他"，不用名字变体如"大宝"/"小明"/"用户"/"提问者")` —— 把「用户」从禁用变体列表里删掉，改为 `称谓: 用「${userName}」或第三人称「他」；不要用其他名字变体`。
- 缺省回退：`assistantName='助手'`、`userName='用户'`（与 config.js L44/L46 默认一致）。

#### b-2 `lib/snapshot/instrumental.js`

- `validate(text, opts)` 新增 `userName` / `assistantName` / `extraForbiddenNames`。
- `NAME_VARIANTS` 收缩为 `['提问者', '用户']`：删除人格特定项（`大宝`/`小明`/`豆豆`/`妹妹`/`小登`），**保留 `'用户'`**——否则 `userName='牢大'` 时模型叫「用户」不再报警，回归观测信号丢失；默认 `userName='用户'` 由动态剔除兜住，不误报。
- 运行时动态剔除：`forbidden = [ ...通用占位词, ...extraForbiddenNames ].filter(w => w !== userName && w !== assistantName)`；**若 `userName === '用户'`（默认配置），则 `'用户'` 自动不在禁止名单**，不误报。
- 配置项 `snapshot.forbiddenNameVariants`（`z.array(z.string()).default([])`，`lib/config.js`）承接人格特定变体，默认空。

#### b-3 接线（容易漏，必改）

`lib/index.js` L782-788 的 `mountSnapshot` 调用**没有** `userName`/`assistantName`，必须补：
```js
mountSnapshot(scope, {
  ...cfg.snapshot,
  userName: persona.userName,
  assistantName: persona.assistantName,
  getRecallCredit: ...,
}, paths)
```

#### b-4 `promptFingerprint` 重置 —— **已删除（2026-12-07 验证为死代码）**

原设计：`stateOf` 增加 `promptFingerprint`，指纹变化时清空 `snapshot/inputHash`。

**验证结论**（独立子代理；静态证伪链 + 运行时探针，RESET 0 次、`prompt-config-reset` 日志 0 条、`mode:'reset'` metrics 0 条）：
- `state` 与 `currentPromptFingerprint` 都在 `mount()` 内创建/计算，同一 mount 内恒定；
- `st.snapshot` 唯一非 null 写者是生成路径，而该路径生成前必先 sync ⇒ snapshot 非 null 时指纹必然已等于 current；
- ⇒ 同一 mount 内指纹序列只能是 `null → current`（新建 st，无状态可丢，按设计不写 log/metrics），`hadState=true` 分支**不可达**；
- 跨 mount：`state` 随 mount 新建，改名必走 remount ⇒ 状态本就丢失，没有"存量住相"可重置。

**处置**：删除 `syncPromptFingerprint`、`st.promptFingerprint` 字段与调用、对应测试段、以及 facade 上仅供测试的导出（回到 §1.3「facade 导出集合不变」）。
**保留**：`PROMPT_SCHEMA_VERSION`（bump 到 2）与 metrics 的 `prompt_schema_version` / `persona_fingerprint`（样本切分有真实价值）。
**未来**：e 步从磁盘读末那识种子后，才存在"可重置的存量"；届时若要热生效，必须让 prompt 与指纹共用同一次 live 读取（getter）——只给指纹加 live 源会造成"指纹新、prompt 旧"的错位。
- ⚠️ `seeded` 字段到 **e-2** 才引入；b 步**不要**提前加。

#### b-5 metrics 版本字段（为 §e 的样本切分）

`store.record()` 每条新增 `prompt_schema_version`、`persona_fingerprint`（`assistantName|userName` 的短 hash）。**否则改模板前后的样本混在一起，「干净样本过千」永远算不清。**

#### b-6 测试

- 传入 `userName: '牢大', assistantName: '豆包'`：prompt 不含「助手妹妹」「对象: 用户」；文本含「牢大」时 `name_variant` 警告为 0。
- 默认 `userName: '用户'`：文本含「用户」时**不**告警（动态剔除生效）。
- ~~`promptFingerprint` 变更后 `st.snapshot === null && st.seeded === false` 并写 `prompt-config-reset`~~（该机制已删除，见 b-4）。
- 抽检确认：`name_variant:用户` 在「牢大」配置下的出现率应降到接近 0（对照 11-22 回归基线）。

---

### c) 第 5 项输入去 credit（P0）

#### c-1 `lib/snapshot/inputs.js`

- 删除 `import { rankRecall } from '../core/recall-credit.js'`（L16）。
- `relevantThemes(indexFile, message, topK, maxTokens)` 去掉 `credit` 参数；排序退回**纯字面** `charOverlap`（用 `core/text.js`），过滤条件改为 `sim > 0`（**删除** L148 的 `|| (credit && credit[e.desc] >= 70)`——这是零字面重合也能入选的漏洞）。
- `collectInputs()` 去掉 `credit` 参数与对应调用（`snapshot/index.js` 的 credit 读取一并删除，含 `loadRecallCredit` import；施工时实际位置 L205-206）。

> 红线依据：`07-INDEX.md` L43「住相不接 JitRL」；`core/recall-credit.js` L8-9 的实验结论适用域是**召回**，被跨层搬到了住相输入。

#### c-2 护栏测试（§1.2）

新增 `test/snapshot-purity.test.js`：
- 静态扫描 `lib/snapshot/**`，断言无 import `core/recall-credit.js`。
- 静态扫描 `generator.js` / `inputs.js`，断言无 import `./store.js` 或 metrics 路径。
- 行为测试：构造 21 个主题的索引 + 含 13 个高分量（模拟旧 credit），断言 `relevantThemes` 对「零字面重合」的消息返回 `null` 或 `sim > 0` 的条目，**绝不**因高分量入选。

#### c-3 判据（逐条写原始值 + 离线聚合）

`store.record()` 逐轮新增三个键（**只写不读**）：
- `relevant_themes_null`（boolean）
- `relevant_themes_count`（number，0-3）
- `relevant_themes_combo_hash`（string|null，入选描述**排序后**拼接的短 hash）

聚合判据由**离线脚本从 JSONL 计算**，不在运行时算、不设阈值：
- `null_rate`（纯闲聊「晚安」「哈哈」天然零命中，**正常**）
- `non_null_top1_combo_share`：**非空命中轮次中**最常见组合占比，目标 **< 0.20**（旧版 0.894）
- distinct 组合种数（旧版 9 种）
- 单主题覆盖率 / 归一化香农熵 `H / log2(K)`（K = 索引主题数），与样本量解耦
- `zero_overlap_selected_rate`：**结构性为 0**（代码层保证），由 `test/snapshot-purity.test.js` 验证

> 注意：0.20 是方向性验收目标，不是触发阈值。改完先测一周，若 `non_null_top1_combo_share` 落在 0.35，需结合 `null_rate` 与熵判断，不能单点判失败。

#### c-4 变更记录（施工中发现）

- `test/recall.test.js` L56-74 原用例 `relevantThemes: with credit picks a high-credit weak-sim topic` **编码了被删除的行为**。经 lead 批准（2026-12-07）改为 `relevantThemes: credit 数据被忽略（红线：数值分不进相层输入）`：反向断言零字面重合的高信用主题不入选 + 保留正向断言字面命中仍入选。不是"改断言迁就代码"，是设计变更配套。
- 施工时实际行号：credit 读取块在 `lib/snapshot/index.js` L205-206（施工单原写 L186-187，行号偏差，内容一致）。
- **c-cleanup（验证后补）**：
  1. **「；」边界**：`relevantThemes` 用「；」拼接、metrics 按「；」split，而真实 `07-INDEX.md` 有 2 条描述自带「；」⇒ count 会 >3、hash 碎片化。修法：导出 `relevantThemeItems()` 返回数组，metrics 用数组而非 split；`combo_hash` 分隔符改用 `\n`（desc 单行不含换行），避免 desc 含「；」时 hash 歧义。⚠️ `b02b646` 与 `398b2bd` 的 hash 编码不同，dev 期样本需按 commit 切分。
  2. **护栏加固**：验证实验证明「不 import、直接 `readFileSync(recall-credit.json)` + 内联加权」可让 purity 测试全绿而行为回退。加固：静态 `!/recall-credit/i` + 双路径写入 `<tmp>/recall-credit.json` 与 `<tmp>/state/recall-credit.json`。
  3. **死接线清理**：`lib/index.js` 的 `getRecallCredit` 传参与闭包删除；两处测试里 `getRecallCredit: () => false` 删除（否则未来接回会掩盖回归）。
  4. **范围外遗留**：`lib/config.js` 的 `memory.recallCredit` + `client.js` 设置页开关、`RUNTIME/scripts/label-recall-credit.mjs`、`docs/PRD-JITRL.md` 描述——recallCredit 整条链已无生产消费者，随 UI/文档清理单独处理。

---

### d) 死代码清理

#### d-1 continuity（`lib/snapshot/index.js` L206-213）

```js
const prevSnapshot = st.snapshot
st.snapshot = result.text
st.inputHash = inputHash

// 只记录，不告警、不决策（红线：度量只写不读）
let continuitySim = null
if (!result.fallbackUsed && result.mode !== 'B-reuse' && prevSnapshot) {
  continuitySim = similarity2gram(prevSnapshot, result.text)   // 见 d-3
}
// continuitySim 进 store.record() 与 log；不 push 到 warnings
```

- **剔除 `fallbackUsed` 与 `B-reuse`**：兜底轮文本等于上轮原文，会把相似度推到 1.0，污染统计（旧数据里 ≥0.80 的 75 对大多如此）。
- `continuityThreshold`（L76 本地默认值，**不在 config schema 内**，生产 profile 未设置）**删除**，不再告警；相似度只写 `store.record()` 与 log。

#### d-2 B-reuse（`generator.js` L144）

```js
const text = lastSnapshot ? lastSnapshot : null
```
- 不再拼接 `(轮 ${tracker.turnCounter})`（`turnCounter` 是挂载以来总轮次，语义本就不对）；轮次号只进 log/metrics。
- `lastSnapshot` 为空时返回 `text: null`，由调用方保持 `st.snapshot = null`（见 e-2）。

#### d-3 2-gram 相似度（`instrumental.js` 新增 `similarity2gram`）

- 去标点与高频虚词后取 2-gram Jaccard（停用词表见附录 A）。
- **只记录，不设阈值、不告警**：338 对干净样本中 ≥0.70 仅 1 对（0.3%），且是完全重复；需 ≥1000 对后再标定。

#### d-4 测试

- 相似度基于 `prevSnapshot` 而非自身（构造 prev≠cur 两轮，断言 sim 合理且**非 1.0**）。
- 连续 3 轮 B-reuse 不产生 `(轮 N)` 后缀，且 `st.snapshot` 保持顶层 `null`（B-reuse 轮不写 `continuity_sim` 键）。
- `fallbackUsed === true` 或 `B-reuse` 轮次不写 `continuity_sim` 键（**键不存在，不是 null**）。
  - 白名单：`continuity_sim` 是**条件字段**，不能塞进 `OLD_METRIC_KEYS`（后者被"旧键一个不少"的 presence 断言复用，塞进去会让不写该键的轮次必红）。单开 `CONDITIONAL_METRIC_KEYS` 只供 `added` 过滤，`added` 严格断言强度不变。

---

### e) 末那识 init 接线 + seeded 状态

#### e-1 复用既有解析器

`lib/snapshot/inputs.js`：
```js
import { parseSnapshotDigest } from '../core/snapshot-digest.js'
```
- `readCached(paths.snapshotLatest)` 读原文 → `parseSnapshotDigest(content)` → 取 `digest.dwelling`（**注入仅用 dwelling，不注入 `anchor`**）。
- `collectInputs` 新增第 6 项 `manas_seed`（`string|null`）。这是**有意的设计变更**：`test/memory-recall.test.js` L107 的「恰好 5 项」断言改为「6 项（5 项基础 + 相层末那识种子）」，保留 `relevant_facts === undefined`（仍不含事实召回）。经 lead 批准（2026-12-07）。
- **回退路径**：`cfg.snapshotLatest = paths.snapshotLatest ?? join(paths.dataRoot ?? paths.vault, 'SNAPSHOT_LATEST.md')`。**不要**用 `paths.vault` 直接拼（VAULT 是 `dataRoot` 的子目录，文件在上一级）——验证发现原实现写反，生产不触发但属 latent bug，已修。
- **`manasSeed` 契约**：`digest?.dwelling || null`。有六问/锚点但无「## 住相」块时返回 **null**（不是空串）。
- **非阻塞观察**：B-reuse 轮不调模型、不建 prompt，但 cadence 计数照走 ⇒ `anchor_reason='cadence'` 被吞（默认 `anchorIntervalTurns: 0` 下无影响）。后续若开 cadence，需排除 B-reuse 轮。
- 理由：`anchor`（演化锚点）是跨周期方向信号，`persona-prompt.js` L76 明确排除（"不是身份材料"）；实测 dwelling ≈130 字 ≈87 tok，无需 180 tok 截断。
- `paths.snapshotLatest` 已由 `mountSnapshot(scope, cfg, paths)` 传入，直接透传进 `collectInputs` 的 `paths`。

#### e-2 seeded 状态（`lib/snapshot/index.js`）

- `stateOf(agent)` 增加 `seeded: false`、`turnsSinceAnchor: 0`。
- **首轮失败不写兜底句**：若 `result.fallbackUsed || result.text === null` 且 `prevSnapshot === null`，保持 `st.snapshot = null`（`snapshot/index.js` L134 的 `if (!st?.snapshot) return ''` 会优雅退空，主对话由 persona-prompt 的末那识托底）。
- 仅当一次**非兜底**生成成功才 `st.seeded = true`。
- `!st.seeded` 时：`collectInputs` 的 `lastSnapshot` 恒为 `null`，prompt 注入 `# 本周期末那识（种子）\n${dwelling}`。
- `cadence`：`anchorIntervalTurns` 默认 **0（关闭）**；>0 时每 N 轮注入一句 dwelling 作基线校准。**默认关闭的依据是实测证伪方向漂移**（见 §0）。

#### e-3 审计字段（二值/枚举）

`store.record()` 新增：`manas_anchored`（boolean）、`anchor_reason`（`'init'`|`'cadence'`|`null`）、`seeded`（boolean）。**不加分数。**

#### e-4 测试

- 首轮失败后 `st.snapshot === null && st.seeded === false`；第二轮仍携带 init 种子重试。
- `anchorIntervalTurns: 0` 时不出现 `cadence` 锚定。
- 注入文本不含 `digest.anchor`。
- `compact`/`clear` 后 `seeded` 复位为 `false`。
- **离线统计契约**（d 步验证发现）：`continuity_sim` 是条件字段，聚合时必须按 `'continuity_sim' in rec` 过滤；`rec ?? 0` 会系统性偏低（实测 0.0573 vs 0.1719）。

---

## 4. 验收清单

1. `node --test` **不得新增失败**（基线为 584 总数 / 579 绿 / 5 已知红，见 §0.1；每步应 = 579 + 本步新增绿）。
2. `test/import-graph.test.js` 零改动、零违规边、无环、导出签名不变。
3. 新增测试：`snapshot-observability` / `snapshot-purity` / 各步单测（见 §3）。
4. 每一步单独 commit，message 前缀沿用仓库习惯（`fix(snapshot):` / `feat(snapshot):` / `test(snapshot):`）。
5. **不改生产安装副本**（`C:\Users\ddt\.dsh\profiles\{desktop,web}\node_modules\dsh-doubao-memory`）；发布与安装由用户决定。

## 5. 明确不做（防范围蔓延）

- 不改 `maxTokens` / `timeoutMs` / `maxAttempts`（等 a 的观测结论，单开一轮）。
- 不碰 `lib/client.js`（设置页，另有 UI PR）。
- 不做 PR2 拆薄、不做 PR3 改名。
- 不引入 embedding / 语义相似度（成本与方向都不对）。
- 不给连续度量设触发阈值（样本不足）。

### 5.1 顺带发现（不属 PR1，单独排期）

1. **`proactive-3layer-sim` 长期红 + 囤料疑似空转**：`stashSends=0`，30 天模拟里低能量日囤了料却从未被说出。代码注释（`lib/proactive/themes.js` L388-392）自己写了「病：stash 种子追加在最后，同分稳定排序让地基种子先胜出 ⇒ stashSends 恒空；药：`search:` 来源 +20 分」——但**加了 20 分测试依然红**，说明药方没治好。若生产的轴不常等于 `relation`，囤料（`source: 'search:*'`，axis='relation'）会输给同轴地基种子（+40），TTL 7 天到期即废 ⇒ **frequent 档的低能量囤料可能一直在空转**。需单独诊断（不改 PR1）。
2. **4 个 `RUNTIME/scripts/*.mjs` 写死迁移前路径**：4 行修复。

---

## 附录 A · 2-gram 停用词表（初版）

```
的 了 在 是 也 都 就 而 与 和 这 那 有 没 不 很 更 最 着 过 被 把 给 让 对 从 到 为 以 于
但 却 又 还 只 才 已 曾 要 会 能 可 该 得 地 吗 呢 吧 啊 哦 嗯 我 他 她 它
```
标点与符号一律剔除；仅保留汉字。

## 附录 B · 人工抽检清单（6 条二元项，改完抽 20 条）

1. 称谓是否一致（未出现错误/陌生称谓；只用「他」也算合格）
2. 是否是此刻视角，而非周期摘要
3. 是否混入工具理性（建议/应该/步骤/解决方案）
4. 是否复述用户原话
5. 是否与上轮仅换措辞（无实质演化）
6. 遮掉名字盲读，是否仍能感到是这个人格的视角，而非通用温情模板

> ①不进硬门禁：`必须出现 userName` 会误杀正常用「他」；`禁止出现用户` 在理论上会误杀「用户体验」类合法句（实测误报率 0%，但硬门禁会触发无谓重试→掉模式 B）。保持软警告 + 人工抽检。
