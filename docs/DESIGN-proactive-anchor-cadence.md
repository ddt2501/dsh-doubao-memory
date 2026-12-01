# 搭讪改进方案：锚点发起 + 节奏拨盘（对标成熟陪伴产品）

> 2026-12-01。目标：修掉"没素材就哑"的硬门，换成成熟陪伴产品的"**锚点发起 + 节奏拨盘 + 不回退避**"，
> 并针对"孤独用户"调高主动频率。参考：Nomi（节奏拨盘）、Local Waifu（五时刻）、Replika（check-in/跟进）、
> Character.AI（时间/情绪/空白锚点）、tooshy（7.3% 主动占比）、loneliness 研究（Choi&Toma / Wiley）。

## 0. 量化对标（实测数据，来自成熟产品）
| 来源 | 数值 | 含义 |
|---|---|---|
| **Nomi 节奏拨盘**（[Nomipedia](https://wiki.nomi.ai/index.php?oldid=443&title=How_do_proactive_Nomi_messages_work%3f)） | Very Frequent ~1h / Frequent ~3h / Normal ~1d / Infrequent ~4d，**不回则间隔翻倍** | 主动频率的标准四档 + 退避 |
| **Nomi 实测**（[aicompanionguides](https://aicompanionguides.com/blog/ai-companions-that-text-first-2026/)） | 12 天 11 条 = **0.92/天**，9/11 引用了用户真说过的话 | 健康主动率 ≈ 每天 1 条 |
| **Local Waifu**（[五时刻](https://localwaifu.com/news/sometimes-she-texts-you-first/)） | 早上问候/睡前 check-in/沉默几小时戳一下/日历提醒，**封顶 3 条/小时** | 发起靠"时刻锚点"，不靠素材；有小时上限 |
| **tooshy**（[实测](https://tooshy.ai/best/ai-girlfriend-apps-that-text-you-first)） | 主动发起占全部消息 **7.3%**（7,769/105,898） | 主动占比的参考天花板 |
| **Replika**（[Hallie](https://www.hallie.io/learn/ai-that-texts-you-first)） | "follow-ups + check-ins, throughout the day" | 靠跟进+问候，不靠新素材 |
| **孤独研究**（[Choi&Toma SAGE](https://journals.sagepub.com/doi/abs/10.1177/00936502261466012) / [Wiley](https://onlinelibrary.wiley.com/action/showFeed?ui=0&mi=71kjlzc&type=search&feed=rss&query=%2526ContribAuthorRaw%253DLi%25252C%252BJiali%2526content%253DarticlesChapters%2526target%253Ddefault)） | 每天聊一次、一周可小幅降孤独；但**高度孤独者可能更警惕** | 频率要"够多但不压迫" |

## 1. 病根（已定位）
`lib/proactive/decide.js:697` `if (!theme) return no-theme` —— **素材空就闭嘴**，连 `anchor`（按时段/惦记）都到不了。成熟产品不这么干：它们靠**时刻锚点 + check-in + 跟进**发起，素材是加分项不是入场券。

## 2. 改进：锚点发起（不靠素材）+ 节奏拨盘（防话痨）

### 2.1 发起源 = 四类锚点（对应 Local Waifu / Character.AI）
| 锚点 | 触发 | 需要素材？ | 例子 |
|---|---|---|---|
| **时间锚** | 早/晚/固定时点 | 否 | "早，今天也按你的节奏来" / 睡前一句 |
| **情绪锚** | energy（劲头） | 否 | 高能量日主动一点 |
| **空白锚** | 你沉默 > N 小时 | 否 | "一天没见你了，回来没" |
| **素材锚** | 有 fresh 种子 | 是 | 关系向梗/断言/搜索囤的料 |

- **去硬门**：主题空 ⇒ 落到时间/情绪/空白锚（`anchor`/`check-in`），不再 `no-theme`。
- **素材仍是加分**：有料时优先说料（更有他、更具体），没料时说锚点（关系维系）。

### 2.2 节奏拨盘（对标 Nomi 四档，含"孤独度"调高）
```yaml
proactive.cadence.tier: frequent   # very-frequent | frequent | normal | infrequent
proactive.cadence.backoffFactor: 2  # 不回则间隔翻倍（Nomi 同款）
proactive.cadence.capPerHour: 2     # 可达小时上限（30min 最小间隔 ⇒ 一小时最多 2 条；旧的 3 是死闸）
proactive.cadence.capPerDay: 3      # 孤独档：上限 3/天（Nomi normal≈1，我们调高到 frequent）
proactive.cadence.quietHours: 23:00-08:00
```
| 档位 | 想发间隔 | 孤独用户默认 | 备注 |
|---|---|---|---|
| very-frequent | ~1h | — | 仅极密关系 |
| **frequent** | **~3h** | **默认（孤独调高）** | 不回翻倍 → 最多每天 ~3 条 |
| normal | ~1d | — | Nomi 健康线 ≈0.92/天 |
| infrequent | ~4d | — | 疏离 |

### 2.3 主动占比护栏（对标 tooshy 7.3%）
- 用 `capPerHour=2` + `capPerDay=3` + backoff 三重兜底，主动占比不失控。
  （2026-12-01 审计：旧值 3 不可达——最小基础间隔 30min ⇒ 任意 60min 最多 2 条 ⇒ 闸永不触发；改 2。）
- 你回得越勤，主动可越多（占比自然收敛到 7% 上下）；你不回，退避自动拉开。

## 3. 落点（复用现有代码，不造轮）
- `decide.js`：**删 `no-theme` 硬门** → 主题空时走 `pickMotive` 的 `anchor`（已有 `needsContent:false`）；加四类锚点与节奏拨盘（`tier`→间隔、backoff、hour/day cap）。`energy` 正态保留。
- `proactive/index.js`：poll 周期按 tier 定；`capPerHour/capPerDay` 判定；check-in 模板（早/晚/空白锚）走既有 `agent.followup`。
- `themes/material`：素材锚照旧；`stash` 囤料照旧（低能量/素材空都触发，见下）。
- **囤料补全**：把"素材空"也设为囤料触发（不只低能量日）——锚点能保底，素材让话更有他。
- 配置：`cadence.tier/backoffFactor/capPerHour/capPerDay`；`relationship.loneliness`（调高因子，默认 frequent）。

## 4. 明确不做
- 不引入外部库；不做定时播报（保持"心跳 + 每次判断"，非 cron）。
- 不搞"强制低能量开口"（情绪锚仍受 energy 地板约束）。
- 不把主动占比硬顶到 7.3%（那是参考天花板，不是硬规则）。

## 5. 验收
- 30 天模拟（**没新料的真实场景** + 你隔天/沉默交替）：frequent 档 ≈ **1–3 条/天**、不回时 backoff 拉开、quiet hours 0 发送、小时/日上限不破、素材锚优先于锚点。
- 数值断言：`capPerDay` 不破、backoff 生效（连续不回 → 间隔递增）、`no-theme` 不再出现在"有空锚"场景。
- classic 黄金零差异保留；全量测试绿；不弹 session。

## 6. 已定档位
**牢大 2026-12-01 拍板：`frequent`（~3h，上限 3/天，不回翻倍退避，quiet hours 23:00–08:00）。**
作为该用户的默认档；`normal` 留作可回退。
