# ADR-0004：PM 会话失忆与越权的根因 —— 上下文被自己的工具撑爆

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 状态：**已实现，待真机验证** · 2026-12-09（同日改写：初版把病因归到 compaction，复核数据后推翻，见 §6）
> 影响面：`tools/read-tools.js`（limit/游标/字段裁剪）、`tools/register.js`（8k 上限 + PM 守门）、`session-hooks.js`（压缩后重注入）、`roles/pm.md` + `roles.js` + `cordis.patch.yml`（措辞）
> 关联：ADR-0003（失败状态 / 租约）、`docs/implementation/contracts-v1.zh.md` §8（会话恢复）
> 诊断依据：lumio PM 会话 `session-bdbd31d7…`（11-30 → 12-09，978 轮 / 3183 步 / 8 次 compaction），脚本见附录

---

## 0. 一句话结论

**PM 不是「丢会话」，是在一个 60 万 token 的上下文里工作，你说的每句话 10 分钟后就被 100 多条工具结果和子会话通知淹没了。** 把上下文撑爆的主要不是对话，是**工作台自己的四个只读工具**（`slice_list` / `doc_list` / `task_list` / `project_status`）——它们没有 limit、没有分页、没有字段裁剪，一次返回全表 JSON，单条顶到 DSH spill 上限 5 万字符（≈3.3 万 token）。其次是 11-30 崩溃后 PM 的工具面混进了 `terminal_*`，角色卡却仍写着「你没有文件工具」，模型信了工具列表。

治法：**先堵住工具输出的洪流，再收紧工具面，最后才是记忆注入。** 顺序反了没用——往 60 万 token 里再精确注入 8 条指令，稀释比例不会变。

## 1. 病症（数据）

### 1.1 真实上下文有多大

`usage.inputTokens` 是**增量**，真实上下文 = `inputTokens + cacheReadTokens`：

| 指标 | 值 |
|---|---|
| 每步真实上下文 | 中位数 **44.3 万**，p90 **68.9 万**，最大 **80.0 万** token |
| 超过 30 万 token 的步数 | **2459 / 3181（77%）** |
| 超过 60 万 token 的步数 | 812 |
| 模型窗口 | 100 万（workbuddy）/ 105 万（deepseek-account） |

也就是说 PM **长期在窗口的 45–65% 处工作**，每次 compaction 砍掉 30–47 万后又迅速回到这个水位。「My context is nearly exhausted」（12-08 03:36 起 PM 推理里连续 8 次）不是错觉——它每一步都背着 60 万 token。

### 1.2 撑爆上下文的是什么

重建 seq 19455（用户说「你是不是把上下文丢了」那一轮）时仍在 surface 上的内容：

| 类型 | 字符数 | 条数 |
|---|---|---|
| `tool/result` | **411,654** | 13 |
| `system/message` | 25,375 | 8 |

**压缩只 shadow 消息，工具结果只要不被 shadow 就原样留着。** 单条最大的几条：

| seq | 工具 | 字符 | 调用参数 |
|---|---|---|---|
| 11546 | `doc_list` | 49,932 | `{"type":"report"}` |
| 16817 | `slice_list` | 49,930 | `{}` |
| 12819 | `slice_list` | 49,930 | `{}` |
| 4485 | `slice_list` | 46,390 | |
| 68 | `doc_list` | 45,896 | |

尾部都是 DSH 的 spill 提示：`Full formatted result stored at: C:\…\dsh-spill-…\slice_list.txt`——**平台已经替我们截到 5 万字符，但 5 万字符仍然是 3.3 万 token，而且模型看到的是截断的 JSON，不知道自己漏了什么。**

全会话工具输出总量：

| 工具 | 总字符 | 次数 | 均值 |
|---|---|---|---|
| `project_status` | 501,592 | 138 | 3,634 |
| `slice_scope` | 433,292 | 105 | 4,126 |
| `terminal_read` | 396,170 | 247 | 1,603 |
| `session_spawn_task` | 359,644 | 424 | 848 |
| **`slice_list`** | 283,781 | 24 | **11,824** |
| `slice_create` | 217,213 | 157 | 1,383 |
| **`doc_list`** | 190,155 | 16 | **11,884** |
| `terminal_send` | 162,119 | 227 | 714 |
| `session_spawn_qa` | 114,579 | 164 | 698 |
| `session_send_task` | 101,103 | 233 | 433 |
| `doc_get` | 92,006 | 29 | 3,172 |
| `slice_update` | 91,858 | 55 | 1,670 |

工作台工具合计 **258 万字符**，占全部工具输出的 **81%**（终端类占 18%）。`slice_list` + `doc_list` 两个工具只用 40 次，就贡献了 47 万字符。全会话超过 8,000 字符的工具结果只有 20 条（`slice_list` 6、`doc_list` 4、`terminal_read` 4、`task_list` 2、其余 4），但这 20 条合计超过 60 万字符——**问题是长尾，不是平均值**。

### 1.3 用户指令是怎么丢的

「先不开新会话，先复盘」在 seq 19280 发出。前一次 compaction/end 在 17693，后一次在 19853——**这条指令根本没被压缩**。它丢失的机制是：

```
seq 19280  用户：先不开新会话，先复盘            ← 进入 surface
seq 19282–19300  PM 调 project_status + slice_list 等，+~8 万字符
seq 19303  用户：目标是 L3…凭据去读老仓库        ← 另一条指令
seq 19304–19399  PM 11 步 terminal_read，+~2 万字符，上下文 60→62 万
seq 19406  用户：没找到就算了…
seq 19408  PM 派「写 6 个提效脚本」会话          ← 违反 19280
seq 19432  PM 派「L3 部署产物」会话              ← 违反 19280
seq 19446  用户：你是不是把上下文丢了
seq 19455  PM 回看，承认「你两轮前明确说的，我漏了」
```

从 19280 到 19408 之间只有 **128 个事件、6 分钟**，但 PM 的注意力被 `terminal_read` 的 SSH 输出占满了。这不是「记忆丢失」，是**注意力稀释**：一条 20 字的指令在 60 万 token 里占 0.003%。

### 1.4 PM 为什么自己动手

PM 工具面在会话中**变了三次**：

| request/header 序号 | 工具数 | 含 `terminal_*` |
|---|---|---|
| seq 14–588（11-30 15:06–18:00） | 49 | 否 |
| seq 656 起（11-30 18:41 崩溃后） | **61** | **是**（+`lumio_*` 11 个） |
| seq 20422 起 | 62 | 是 |

seq 671 PM 自己说了：「**工具环境已变化——我现在直接拥有终端工具了**……我就自己执行 git 交付，不再麻烦你。」此后 573 次 `terminal_*` 调用。而 `roles/pm.md` 和 persona 仍写着「你没有文件工具，这是刻意的」——**角色卡的描述和实际工具面不一致，模型信工具列表**。用户两次质问（#012「你不是 pm？你怎么自己干活了」、#166「你的 PM 约束失效了」）都发生在这之后。

注意：仓库里的 `cordis.patch.yml`（v6，11-24）已经不給 PM 挂 terminal / fs 工具，设计是对的。真实会话里为什么会有，尚未定位（可能：运行中 profile 用的是旧 patch；或崩溃后 composition 重组）。这是 DSH 侧的问题，本 ADR 只做运行时断言（§2.2）。

第一次 `terminal_open` 在第一次 compaction 之前 4600 个事件——所以这和压缩无关。

### 1.5 compaction 后角色卡不重注入（次要，但真实）

L1 角色卡（`## 开工 / ## 收工 / ## 红线`）在 978 轮里只以 `runtime-context` 形式出现过 5 次（seq 11 / 429 / 934 / 1554 / 18957，全是会话重开或模型切换），**8 次 compaction 之后 0 次重注入**，同期 L0 出现 1061 次。原因：`pendingFullInjection` 是进程内 Map（`context.js:425`），首步消费后为 false，没有监听器在 `compaction/end` 时置回 true。

## 2. 决策（按实施顺序）

### 2.1 工具输出预算：所有列表工具强制 limit + 字段裁剪 + 分页游标（P0）

这是治本的一条。规则：

| 工具 | 现状 | 改为 |
|---|---|---|
| `slice_list` | 全表，`minimalSlice` 含 handoff 全文 | `limit` 默认 20 / 最大 50；`status` 必填其一或默认 `status in (open, in_progress, review, blocked)`；返回字段只留 `id / key / title / status / ownerRole`，**去掉 handoff**（要详情用 `project_brief`）；超限返回 `truncated: true, total: N, nextCursor` |
| `doc_list` | 全表 | 同上；默认只回 `id / type / logicalKey / title / status / version`；`sliceId` 或 `type` 至少一个 |
| `task_list` | 全表 | `limit` 默认 20；默认 `status != done` |
| `project_status` | 全量 active sessions + 全量 stages | `activeSessions` 默认只回 `name / role / sliceId / liveness / silentForMs`（去掉 provider/model/id，PM 用不到）；`stages` 只回 active + 相邻。**注意实测最大 7,913 字符，离 8k 上限只差 87**，裁字段后预期 ≤3k |
| 所有工具 | — | `register.js` 的 `capToolOutput`：返回 JSON > **8,000 字符**时**保留结构、裁最长的数组字段**到装得下，加 `truncated / omitted / note`，`count` 跟随裁剪后的数组；没有数组可裁才整体省略并给 `keys`。8k 低于 pruner 阈值 8,192，不触发 spill。实现时发现 `limit=50` 的 `slice_list` 本身就 ~8.5k，所以第一版「整体省略」会把 `slices` 字段整个吞掉——模型拿到一个没有列表的结果，只能再调一次；改为裁数组后 `limit=50` 仍可用 |

**为什么是 8k**：DSH 的 tool-result pruner 阈值是 8192 字符，超过才裁头尾；spill 上限是 5 万。我们主动压到 8k 以下，既不触发 spill（避免「结果在临时文件里」这种模型不会去读的路径），也让单条结果 ≤ 5k token。

预期：20 条超长结果全部压到 8k 以内（60 万 → 16 万），加上 `slice_list`/`doc_list` 默认 limit 后其余调用的均值从 1.2 万降到 2–3k，工作台工具输出从 258 万字符降到 **~60 万**；压缩后 surface 上的工具结果从 41 万降到 5 万以内。

### 2.2 PM 角色边界：`tools/pre-execute` 执行前拒绝（P0，已实现）

先澄清一个事实：`cordis.patch.yml` 的 `project-office` preset **已经**不挂 `tool-terminal` / `tool-fs`（v6 的注释写得很清楚：「提示词里的话不算约束……工具面赢了」，所以要让工具**物理上不存在**）。设计是对的。

但真实会话里 PM 从 seq 656 起拥有 `terminal_*`（11-30 18:41 崩溃之后）。说明 preset 的工具面在某种路径下会被绕过——可能是运行中的 DSH 用的还是 v6 之前的 patch，也可能是崩溃后 host 重组 composition 时 preset 没锁住。**这是 DSH 侧的问题，插件管不到 preset 组合。**

初版 ADR 写的是「pre-step 断言工具面」，实现时发现**插件做不到**：`agent/pre-step` 的 payload 里只有 messages，没有工具 schema；`ctx.tools` 也没有「列出某 agent 可见工具」的反向 API。能做的是更准的一层——**执行前拦截**：DSH 的 `tools/pre-execute` waterfall 收到 `exec.name / exec.agent`，返回 `{kind:'deny', reason}` 即拒绝，reason 作为 tool error 返回给模型（`.runtime/dsh-tools/lib/pipeline.js:386-403`）。

实现（`register.js` 的 `registerPmBoundaryGuard`）：

| 项 | 做法 |
|---|---|
| 名单 | `terminal_*` / `bash` / `ops_bash` / `write` / `edit` / `apply_patch` / `read` / `glob` / `grep` / `wpm` / `create_worktree`（前缀匹配） |
| 判定 | `resolveActor(exec.agent).kind === 'pm'` 才拦；任务会话、QA、非项目会话一律放行；解析失败放行（宁可放过不可误杀） |
| 拒绝文案 | 「PM 不亲自执行（工具名）：这是角色边界，不是能力限制。要执行命令/读写文件/查仓库，用 session_spawn_task(role:"码农"|"调研") 派一个任务会话去做」 |
| 留痕 | `pm/boundary-deny` 事件（append-only）+ `ctx.logger.warn` |
| 措辞 | `roles/pm.md`、`roles.js` 兜底卡、persona 的「你没有文件工具，这是刻意的」→ 追加「即使看到终端/文件/bash 工具也不要用」。角色卡不能依赖一个会失效的前提——这次就是前提失效后模型信了工具列表 |

同时把 PM 角色卡精简到 290 token（原 335）：原卡本来就超 L1 的 300 预算，每次注入都被截尾、触发降级，而「红线」正好在尾部。

### 2.3 compaction 后重注入角色卡（P1，一行改动）

`session-hooks.js` 的 `session/event` 监听加分支：`event.type === 'compaction/end'` → `markSessionStartInjection(session.id, sliceId)`。下一步 L1/L2 重新全量注入。不依赖 schema。

### 2.4 用户指令的 DB 载体 `pm_notes`（P2，初版 ADR 的方案，降级保留）

2.1–2.3 做完之后再评估是否还需要。如果还需要，方案见初版：`pm_notes(kind: directive|preference|veto|todo|commitment)` + `pm_note` 工具 + L0 注入 ≤8 条。**在 60 万 token 的背景下它无效；在 2.1 把上下文压到 10 万以内后，它可能有用，但也可能已经不需要了。**

### 2.5 `project_status` 的调用频率（P2，观察）

PM 调了 138 次 `project_status`，平均每 7 轮一次。L0 已经每步注入了进度，这是重复的。可以在 L0 里加一句「进度已在上方，不必每轮 project_status」，或者给 `project_status` 加 per-session 冷却（同一 turn 内第二次调用返回 `{cached: true}`）。先观察 2.1 之后是否还高频。

## 3. 备选与取舍

| 方案 | 为什么不选 |
|---|---|
| 调高 compaction `retainRatio` / 换摘要模板 | 治标：60 万压到 30 万，稀释比例仍 1/15000；而且摘要是转述，解决不了工具结果占 94% 的问题 |
| 只做 `pm_notes`（初版方案） | 往 60 万里精确注入 8 条，稀释比例不变；§1.3 的丢指令场景跟压缩无关 |
| 把大结果直接 spill 到文件让 PM `read` | 模型不会去读临时文件（本会话 0 次），且 PM 按角色不该有 read |
| 在工具层做全文摘要（LLM 压缩） | 增加延迟和成本；结构化列表不需要 LLM 裁剪，limit + 字段裁剪就够了 |

## 4. 后果

**正面**
- 工作台工具输出从 258 万字符降到预期 ~60 万；压缩后 surface 上的工具结果从 41 万降到 5 万以内；上下文中位数从 44 万预期降到 10 万以内；compaction 频率预期从每 120 轮一次降到 300+ 轮。**这些是预期值，真机数字待 §5.2 回放和 §5.3 真机验证。**
- 用户指令的稀释比例预期改善 5–10 倍，这才是 `pm_notes` 类方案能起作用的前提。
- PM 越界调用从「模型合理选择」变成「执行前被拒 + 理由告诉它派会话」；即使 preset 被绕过也拦得住。
- 压缩后角色卡重注入，红线不再只出现在会话首步。

**负面 / 风险**
- `slice_list` 默认不返回 handoff 和终态切片，PM 需要两次调用（list → brief）才能拿到交接，或显式 `status=verified` 才能看历史。缓解：返回 `hasHandoff` 标记；描述里写明。
- 8k 硬上限会裁 `limit=50` 的列表（保留结构、裁到 ~40 条）。单测已锁住「裁后 ≤ 8000 且 `count` 与数组一致」。
- `doc_list` 从「可无参数」变成「必须带 sliceId 或 type」——PM 如果习惯裸调会收到一条 INVALID，描述和错误文案都给了替代路径（`project_recall`）。
- §2.2 的名单是前缀匹配，`read` 会匹配到未来可能出现的 `read_*` 工作台工具；目前工作台没有以 `read` 开头的工具，新增时要注意。
- 角色卡精简去掉了「问题汇总成决策卡」（persona 里仍有这句）。

## 5. 验证方式

1. **单测（已完成，`tools.test.mjs` 73/73；全量 199 用例 0 失败）**：
   - `slice_list` 60 条在办 + 1 条终态 → 默认 20 条、`truncated/total=60/nextCursor`；三页不重不漏；游标失效从头；显式 status 不排终态；`limit=999` 封顶 50 且被 8k 裁剪后结构完整。
   - `doc_list` 无过滤 → `INVALID`；`task_list` 默认不含 done、不回 acceptance 全文。
   - `project_status` 10 个任务会话 + 7 阶段 → < 8000 字符，无 provider/model/id，stages 只回 active + 相邻。
   - `capToolOutput`：超限保留数组并裁剪、`count` 一致、`omitted` 正确；无数组时整体省略给 keys；未超限原样。
   - `compaction/end` → `pendingFullInjection` 置回 true，重注入的 L1 含红线且 ≤ 300 token；其它事件不误触发。
   - `tools/pre-execute`：PM 调 terminal/write/bash/read/glob/grep/wpm → deny + `pm/boundary-deny` 事件；PM 调工作台工具、任务会话、非项目会话、畸形 agent → 放行。
2. **回放验证（已完成，2026-12-09）**：用本会话日志的 2165 条 `tool/result` 套 8k 上限重算。
   脚本见 `.tmp/pm-diag/replay_cap.py`（口径：只模拟「超 8k 一律压到 8k」这一条确定性规则，
   列表工具的 limit/字段裁剪**未**计入，所以下面的数字是**下界**）。

   | 口径 | 原始字符 | 套 8k 后 | 减少 |
   |---|---|---|---|
   | 全会话 2165 条 | 3,220,276 | 2,822,136 | **12.4%**（398,140） |
   | **seq=19455 时仍在 surface 的 13 条**（＝用户问「你是不是把上下文丢了」那一刻） | **411,654** | **104,000** | **74.7%**（307,654） |

   为什么两个数字差这么远、而后者才是关键：撑爆上下文的不是平均值，是**压缩后仍留在 surface 上的长尾**。
   全会话超 8k 的只有 21 条（最长 5 条：`doc_list` 49,932 ×2、`slice_list` 49,930 ×2、46,390），
   但它们恰好是压缩不掉的——压缩只 shadow 消息，工具结果只要不被 shadow 就原样留着。
   用户丢指令那一刻，PM 背着 41 万字符的工具结果；套上限后剩 10.4 万（≈7 万 token），
   用户那条 20 字的指令占比从 1/260000 提到约 1/70000，再加上列表工具默认 20 条 + 去 handoff 字段，
   实际还会更低。
3. **真机（未做，需重启 DSH 后在 lumio 项目跑）**：≥300 轮无人值守，断言 (a) 无 `tool/result` > 8k；(b) 若 PM 工具面仍含 `terminal_*`，DB 里出现 `pm/boundary-deny` 事件且 PM 转为派会话；(c) 每次 `compaction/end` 后 3 个事件内有 `runtime-context` 含「红线」。
4. **行为验证（未做）**：重放 §1.3 场景——用户说「先不开新会话」后，PM 接下来 5 轮内不调 `session_spawn_*`。

### 5.4 生效方式与不可逆性（已核实）

- 全部改动在**插件代码**（本仓库 `workbench/`），不碰任何项目数据；Host 代码在 DSH 启动时装配，**重启后生效**，不存在半新半旧。
- 重启会触发 `reconcileStaleSessions`：DB 里 active 但无 live agent 的 task/qa 会话标 `interrupted`、租约释放（ADR-0003 设计行为）。**重启前先让在跑的子会话收工。**
- 新增的唯一写入是 `pm/boundary-deny` 事件（append-only）；没有 schema 变更（`pm_notes` 未做）。
- 回滚 = 还原本仓库改动 + 重启。

## 6. 初版错在哪（留作记录）

初版 ADR（2026-12-09 05:20）把病因归为「compaction 砍掉 95% 记忆」，方案是 `pm_notes` + L0 注入。复核时发现三个错误：

1. 把 `inputTokens` 当成上下文大小，没加 `cacheReadTokens`——中位数从 600 变成 44 万。
2. 「丢指令」那次（seq 19280→19408）发生在两次 compaction 之间，与压缩无关。
3. PM 第一次自己动手（seq 672）在第一次 compaction 之前 4600 个事件，与压缩无关。
4. 初版完全没有查 PM 的工具面——`request/header.tools` 一看就知道 terminal 是 11-30 崩溃后才混进来的，比任何推理都直接。

初版的 `compaction/end` 重注入角色卡（§1.5）仍然成立，保留为 §2.3；`pm_notes` 降级为 §2.4。

## 附录：诊断脚本（`.tmp/pm-diag/`）

| 脚本 | 作用 |
|---|---|
| `decode.py` | 解 zstd → jsonl，事件类型 / 来源 / 工具调用统计 |
| `user_turns.py` | 172 条真实用户消息 |
| `tokens.py` | 每段 token 曲线、每次 compaction 后 PM 第一步 |
| `window.py` | 按 seq 窗口渲染 surface 事件 |
| `post_surface.py` | compaction 后 surface 组成 |
| `boundary.py` | PM 自己动手 / 派单 / 子会话结算 按天统计 |

§1.1 / §1.2 / §1.4 的数据由本轮新增的 ad-hoc 脚本产出（`inputTokens+cacheReadTokens`、live surface 重建、`request/header.tools` 集合），尚未固化成文件；回放验证（§5.2）实现时应一并固化。
