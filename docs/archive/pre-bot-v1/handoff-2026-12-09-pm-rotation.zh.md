# 交接：PM 轮换（ADR-0005）+ ADR-0004 收尾

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 2026-12-09 06:55 · 会话：lead（PM 轮换） · 用户离开时段 06:20 → 约 12:00
> 关联：[ADR-0005](adr-0005-pm-rotation.zh.md) · [ADR-0004](adr-0004-pm-session-memory.zh.md) · [并行协调](COORDINATION-20261209.zh.md)

## 0. 一句话

PM 从「一个永不结束的会话」变成「一个可交接的职位」：换人时写交接、旧 PM 自动归档（DB 让位 + 从侧边栏消失）、
新 PM 首步读到交接。**任意时刻恰好 1 个 active PM**，不存在新旧打架。

## 1. 做了什么

### 1.1 新增

| 文件 | 作用 |
|---|---|
| `workbench/host/pm-rotation.js` | 交接文档（`handoff/pm-handover`，只增不改）+ 确定性事实抽取（进度/在办切片/活跃会话/待决策）+ `archiveDshSession`（调 DSH `workspaceRegistry.archiveSession`，带 `stopActivity` 重试）+ 轮换计数 |
| `workbench/host/tools/pm-rotation-tools.js` | `session_rotate_pm({handoff, reason?})`，PM 专用 |
| `workbench/tests/unit/pm-rotation.test.mjs` | 9 例（含 1 例端到端：`session/created` 真的去归档上一任） |
| `docs/implementation/adr-0005-pm-rotation.zh.md` | 设计决策与取舍 |
| `docs/implementation/COORDINATION-20261209.zh.md` | 与并行会话的写作用域声明 |

### 1.2 修改

| 文件 | 改了什么 |
|---|---|
| `host/project.js` | `bindPmSession` 是轮换唯一入口：旧 active PM 全部让位（`ended` + `context_json.archived` + `supersededBy`）、写交接（PM 写过且新鲜的优先，否则**自动生成**）、写 `session/handover` 事件、返回 `archivedPrevious` / `handover` |
| `host/session-hooks.js` | `handlePmCreated` 拿到 `archivedPrevious` 后异步真归档旧 DSH 会话（失败只 warn）；上一轮已有 `compaction/end` → 重注入 L1/L2 |
| `host/context.js` | `buildL2` 的 PM 分支**交接置顶**（≤700 字符），有交接时让出「最近事件」预算；`buildL0` 加 PM 专属轮换提示（~60 token，L0 实测 188/400） |
| `host/tools/register.js` | 注册轮换工具；ADR-0004 的 `capToolOutput`（8k，保留结构裁数组）与 `tools/pre-execute` PM 越界守门 |
| `host/tools/read-tools.js` | ADR-0004：列表工具 limit/游标/字段裁剪，`doc_list` 必须带过滤 |
| `host/store.js` | 仅注释：解释为什么轮换仍用 `ended`（触发器约束） |
| `presets/project-office.md`、`cordis.patch.yml` | 轮换说明（persona 里新增【轮换】段） |
| `tests/unit/tools.test.mjs` | 最小追加：`EXPECTED_TOOLS` +1、PM 可见工具 30→31（与并行会话协调） |
| `scripts/check-doc-counts.mjs` | 修一个**检查器自身的 bug**：标「英」的规则指向 `README.md`（中文），实际文案在 `README.en.md` —— 这条从建立起就不可能通过 |
| `docs/workbench-design-logic.zh.md`、`README.md`、`README.en.md` | 计数同步到实测值（38 工具 / 27 表 / 22 触发器 / PM 33 任务 19 / 97 空 catch / 36 host 模块） |

### 1.3 关键设计决定（都有理由，不是随手）

1. **不能自动轮换**。参考实现（淋雨家工作台）明写「看到压力到线**不该**换」——压缩能扛就不该换，而且 projcache 的压力数字对活跃会话滞后好几分钟。所以只做**提示**（L0 + persona + 工具描述），由 PM 判断。
2. **没写交接也要能换**。参考实现：「没有交接的换会话 = 记忆断档」。所以 `bindPmSession` 在检测不到新鲜交接时**自动生成**一份从 DB 确定性推导的交接 —— 宁可给一份机器写的，也不让新 PM 失忆。
3. **状态值用 `ended` 不用 `archived`**。`schema.js` 的 `guard_sessions_status_*` 触发器只放行 5 个值，加 `archived` 要 DROP+重建触发器 + 迁移；对用户那个 117MB、正被 DSH 打开的项目库，这是没有回报的风险。归档语义由 `context_json.archived` + 事件 `payload.archived` 承载（可查可审计）。
4. **必须先落 DB 再归档会话**。`archiveSession(stopActivity:true)` 会停掉会话；虽然这里归档的是**上一任**（不是自己），顺序反了仍会「人停了、账没记」。
5. **插件不创建新会话**。Host 侧没有这个 API（只有子会话 `startActivation`）。所以轮换是「交接 + 让位 + 归档」，真正建新会话由用户在面板点「进入 PM 对话」。

## 2. 怎么验证（全部实跑，不是「应该」）

```bash
export DSH_HOME="C:/Users/oldap/Documents/dsh-porject-bench/.artifacts/dshhome"

node --test --test-isolation=none workbench/tests/unit/          # 219 用例，0 失败
node workbench/tests/e2e/replay-14-steps.mjs --strict            # 17/17 PASS
node workbench/tests/e2e/negative.test.mjs                       # 10/10 PASS
node workbench/tests/e2e/ui-client.test.mjs                      # 9/9 PASS
node workbench/tests/e2e/dev-instance.test.mjs                   # 8/8 PASS
node workbench/scripts/check-syntax.mjs                          # PASS
node workbench/scripts/check-encoding.mjs                        # PASS
node workbench/scripts/check-doc-counts.mjs                      # PASS（9 条规范句一致）
node workbench/scripts/check-role-cards.mjs                      # FAIL 2 处：coder/release 漂移，**改动前就有**，非本次引入
```

`pm-rotation.test.mjs` 覆盖：首次绑 PM 不生成交接 / 换 PM 后恰好 1 个 active + 旧行 `ended`+`context_json.archived` / 自动交接含进度与活跃会话 / PM 写过的新鲜交接优先（自由文本不被覆盖）/ 新 PM L2 含交接且总注入 ≤2000 / 同会话重绑幂等 / `session_rotate_pm` 写 v1→v2 只增不改 + 事件 + 计数 + 缺参报 INVALID / `archiveDshSession` 三种降级 + ACTIVE 重试 / **端到端**：`session/created` 触发后真的调了 `archiveSession(dsh-pm-a)`。

## 3. 风险与遗留

| 项 | 说明 | 建议 |
|---|---|---|
| **真机未验证** | 所有验证都是单测/e2e，没在 lumio 真库上跑过轮换 | 中午回来后：在 PM 里说「交接并让位」，再点「进入 PM 对话」，检查旧会话是否从侧边栏消失 |
| `archiveSession` 在 headless 会失败 | 无 `workspaceRegistry` 时只 warn；DB 已让位、工具面已关，但侧边栏那条还在 | 已知降级，不是缺陷 |
| `POST /pm` 路径不自带归档 | HTTP 绑定时 `archivedPrevious` 只回给调用方；真正的 DSH 归档在 `session/created` 钩子里。若某次创建没走钩子，旧会话会留在侧边栏（但 DB 已让位，工具面失效） | 正常路径（面板点「进入 PM 对话」）一定走钩子 |
| 状态值不是 `archived` | 不能用 `WHERE status='archived'` 一把查，要查 `json_extract(context_json,'$.archived')` | 若以后要做面板「已归档 PM」筛选，再评估触发器迁移 |
| `roles/pm.md` 没加轮换条款 | 它实测 290/300 token，加一句会截掉「红线」尾部（ADR-0004 踩过） | 轮换提示改由 L0 + persona + 工具描述三处承载 |
| 旁边会话在改同一工作树 | 我在 06:30 左右踩到 `task-tools.js` 缺 `N` 导入导致整个工具层 import 失败 | 见 [COORDINATION](COORDINATION-20261209.zh.md)；两边无文件重叠（除 `tools.test.mjs` 的最小追加） |

## 4. 下一步（按优先级）

1. **重启 DSH 让全部改动生效**（Host 代码只在启动时装配）。重启前先让在跑的子会话收工——重启会触发 `reconcileStaleSessions` 把 active 但无 live agent 的 task/qa 标 interrupted。
2. **真机验证轮换**：PM 说「交接并让位」→ 面板「进入 PM 对话」→ 断言 ①旧会话从侧边栏消失 ②新 PM 首句就提到交接内容 ③`SELECT COUNT(*) FROM sessions WHERE kind='pm' AND status='active'` = 1。
3. ~~ADR-0004 的 §5.2 回放~~ **已完成（2026-12-09）**：用 lumio 日志 2165 条 `tool/result` 套 8k 上限重算 ——
   全会话只减少 12.4%（长尾不是平均值），但**用户说「你是不是把上下文丢了」那一刻**留在 surface 上的
   13 条工具结果从 **411,654 → 104,000 字符（-74.7%）**。这是「工具限流到底救回多少」的硬证据，
   数字写进 ADR-0004 §5.2；脚本 `.tmp/pm-diag/replay_cap.py`（只模拟确定性规则，所以是下界）。
4. `pm_notes`（ADR-0004 的 P2）**优先级进一步下降**：跨会话连续性已由交接文档承载，不再需要「每步注入用户指令」这一层。

## 5. 参考仓库（`C:\Users\oldap\Documents\luanyujia-workbench`）里用到的东西

| 来源 | 用在哪 |
|---|---|
| [`02-会话定位与跟随/五-换会话与归档.md`](file:///C:/Users/oldap/Documents/luanyujia-workbench/02-会话定位与跟随/五-换会话与归档.md) | 四步轮换（写交接 → 建新 → 旧归档 → 回写自检）的骨架；「改名 ≠ 归档，必须真归档」；「压力不当闸门」；「没有交接的换会话 = 记忆断档」 |
| [`02-会话定位与跟随/四-防串台.md`](file:///C:/Users/oldap/Documents/luanyujia-workbench/02-会话定位与跟随/四-防串台.md) | 「凡是全局唯一的东西都不许被两个共用，要么各自一份，要么显式串行化」→ 对应「恰好一个 active PM」的事务内 compare-and-set |
| [`10-源码/会话与切换/sessions.mjs`](file:///C:/Users/oldap/Documents/luanyujia-workbench/10-源码/会话与切换/sessions.mjs) | `workspace/archiveSession` 才是真归档；`WorkspaceActiveSessionError` → 带 `stopActivity` 重试一次；空会话不进侧边栏所以要写开场消息（我们用 L2 注入代替） |
| [`10-源码/会话与切换/换会话.mjs`](file:///C:/Users/oldap/Documents/luanyujia-workbench/10-源码/会话与切换/换会话.mjs) | 「空跑 / 真换」两段式；交接新鲜度闸门（2 小时）→ 我们改成「PM 的交接是否比上一任开始更新」 |

**没采用**的：面板 → 交接文件的映射表（我们是项目级单一交接，不需要按面板分发）、
分叉（fork）作为轮换替代（DSH 的 fork 只带 boundary 前历史，解决不了「上下文已满」）。
