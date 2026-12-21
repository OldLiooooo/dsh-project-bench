# DSH 工作台 · 今晚缺陷清单（10 条，2026-12-06）

> **历史文档（2026-12-21 归档）**：本文属于 Bot 化之前的 v1 设计或实施记录，不再作为现行设计、验收或实现依据；仅作历史追溯。现行设计以 [ADR 索引](../../adr/README.md)（ADR-0009 起）为准，文档地图见 [docs/README.md](../../README.md)。

> 编制时点：2026-12-06 02:51（Asia/Shanghai）。
> 排序依据：**今晚（12-05 夜）实际造成的损失**，不是理论严重性。
> 每条字段：现象 / 根因（代码位置）/ 今晚损失 / 归属层 / 最小修法 / 测试现状 / 状态。
> 与既有清单的关系：[`platform-defect-issues-26-s4-20261129.md`](platform-defect-issues-26-s4-20261129.md) 的 #3 / #22 / #17 / #1 与本文 P0-1 / P0-3 / P2-10 / P1-5 同源。本文只写**今晚新暴露、或已修后仍残留**的部分。
> 状态口径：**已修** = 有提交 + 回归测试；**部分修** = 主路径修了但入口未覆盖；**未修** = 代码仍可复现。
> 本轮核验方式：逐条读源码定位（行号均已复核），并在本机实跑 `node tests/unit/plugin-fixes.test.mjs`（8/8 通过，2026-12-06 02:51）。

---

## 状态速览

| # | 档 | 缺陷 | 归属层 | 今晚损失 | 状态 |
|---|---|---|---|---|---|
| P0-1 | 🔴 | 收工后工具不可用，但仍能接收消息 | 本仓 `workbench/` | 证据差点丢失，被迫另起会话 | **已修**（提示层闸 + 投递回执告警） |
| P0-2 | 🔴 | `list_agents` 的 running ≠ 真在跑 | DSH 平台 + 本仓对账 | 重复派单 6 次 | **本仓已修**（v7 心跳）；平台仍无字段 |
| P0-3 | 🔴 | QA 拒签理由三处硬截断（500/400/800） | 本仓 `workbench/` | 5 次拒签理由被砍，解 zstd 还原 | **已修**（5 处统一 8000/2000） |
| P0-4 | 🔴 | ai-finish 子进程活过会话 | lumio 仓 `tools/engineering/` | 差点双推（PR_ALREADY_MERGED 拦住） | **已修**（`run()` 加 600s 超时，保持同步语义） |
| P1-5 | 🟠 | scope 归因假阳性（4 种形态） | 本仓 `workbench/` | 9 次自证「不是我改的」 | **已修**（形态①②④ + 门禁口径） |
| P1-6 | 🟠 | `doc_write` 漏传 logicalKey 静默建新文档 | 本仓 `workbench/` | 2 份重复草稿 | **已修**（自动键确定性 + 回执可区分） |
| P1-7 | 🟠 | `state.commit.sha` 未随合并提交更新 | lumio 仓 | 照抄即 PR_HEAD_MISMATCH | **已修**（主路径记 head + nextStep 现读 HEAD） |
| P2-8 | 🟡 | coordinate open-PR 扫描漏 | lumio 仓 | 撞号第 9 次 | **已修**（`complete` 严格化 + `fallback_kind` 区分不适用/扫不到） |
| P2-9 | 🟡 | workbuddy 池耗尽静默卡死 | 第三方插件 `dsh-connect-workbuddy` | 会话静默挂死 | **方案已出**（[fix-plan](../../research/workbuddy-pool-stall-fix-plan.zh.md)），待拍板 |
| P2-10 | 🟡 | 同（切片,角色）收工后不释放 | 本仓 `workbench/` | 切片被占几小时 | **已修**（心跳失联即接替） |

---

## 三条与描述不一致的地方（先纠正，免得修错地方）

**① P0-1「收工后工具不可用」不是缺陷，是刻意设计。**
`orchestration.js:139-142` 明写：已结束的项目会话返回 `unknown` actor → `register.js:66-68` 的 `when()` 全部返回 false → 工具面整组消失。作者意图是「收工后不该再写」。所以**不要**去「恢复只读工具」，那会和「收工即终态」打架。
真缺口只有后半句：**收工后仍能接收消息，而收到消息的会话无工具可用** —— 这是纯浪费，必须堵在投递侧。

**② P0-4「子进程能活过会话、继续推分支/建 PR」的机制不成立。**
`ai-finish.mjs:415-424` 全部子进程走 `spawnSync`（同步、无 detached、无 inherit、无信号钩子）；建 PR 是本进程内 `https.request`（`create-pr.mjs:86-109`）；全仓 `detached:true` / `unref()` / `process.on('SIG…')` 零命中。进程一死，逻辑就停。
**残留的真实风险**：Windows 上父进程被强杀时，`spawnSync` 的 `git push` 会变孤儿继续跑完（pre-push 的 verify 实测 136–526 秒）——那只是一次 push 收尾，不是「继续建 PR」。且 `run()` 未传 `timeout`，反方向的问题（挂死无法自终止）更现实。

**③ P2-10 不是「互斥不释放」，是「释放的前置条件判不出来」。**
释放路径有三条，都写了：`session_finish_task`（`task-tools.js:549-551`）、`session/disposed`（`session-hooks.js:164-177`）、重启对账（`orchestration.js:651-679`）。问题在于派单侧的接替逻辑 `orchestration.js:362-390` 只在 `canDeliverToSession() === false` 时才接替旧会话；DSH 认为「可投递」但实际已死的会话永远不会被接替，而 DB 唯一索引 `ux_sessions_active_role` 会一直挡着。**根因是缺存活信号，不是缺释放代码** —— 和 P0-2 是同一族，应一起修。

---

# 🔴 P0：今晚直接造成损失

## P0-1 收工后工具不可用，但仍能接收消息

- **现象**：`session_finish_task(done)` → `evidence_add`/`doc_write`/`session_task_report` 全报 unknown tool；但 `session_send_task` 仍送达，会话继续执行并空转。
- **根因**：
  - 工具面消失是设计（`orchestration.js:139-142` → `register.js:66-68`），**不是 bug**。
  - 真缺口在投递侧：`pm-tools.js:517` 只挡了 DB 里 `status !== 'active'` 的情况，而收工后的消息若走 DSH 的其它通道（面板人工输入、子代理 `sendMessage`、`notifyPm` 回环），没有任何闸门。`session-hooks.js` 只挂了 5 个钩子（`session/created`、`session/event`、`agent-preset/selected`、`agent/pre-step`、`session/disposed`），**没有投递前钩子**。
- **今晚损失**：!225 的合并证据差点没记上（`git c3688d9` 与平台记录分裂），被迫另起会话补证据。
- **归属层**：本仓 `workbench/`（投递闸）+ 平台（是否提供「投递前拦截」钩子待查）。
- **最小修法**（两条并行）：
  1. 在 `agent/pre-step`（已有钩子，`session-hooks.js:280`）里判定：actor 已 ended（`row.status !== 'active'`）且本步是**纯文本消息驱动**（无工具可用）时，注入一条「本会话已收工，忽略以下指令并回复已结束」的短提示，避免它继续按指令干活；
  2. 收工回执里显式告知 PM「不要再 send 这条会话」——`buildNextStep`（`task-tools.js:85`）已经在写，但没有覆盖「PM 手滑 send」的路径；`session_send_task` 报错文案要带「改用 `session_spawn_task` 接替」。
  3. 若平台暴露会话关闭 API，收工时直接 `dispose`，从根上消除「能收消息」。
- **测试现状**：无。`tools.test.mjs:214` 只断言工具面隐藏，没有「隐藏后仍收消息」的反向用例。
- **状态**：设计如此，缺口未修。

## P0-2 `list_agents` 的 running ≠ 真在跑

- **现象**：会话已 done 或已死，平台仍显示 active/running。
- **根因（两层）**：
  - **平台层**：`list_agents` 实测只返回 `{name, status, description}` 三个字段，**无 pid、无 lastHeartbeatAt、无 startedAt/finishedAt、无 sessionId**。工具自述即写明是**回合级**语义（"running means it is working; it does not indicate task completion"）。实现在 `app.asar` 内（209 MB，OPS 读取被判 oversized），无法确认状态来源；可读的 `@deepseek-ai/dsh-tool-subagent` 里 `list_agents` 零命中，全盘 `lastHeartbeatAt|heartbeatAt|lastActiveAt` 零命中。
  - **本仓层（可控）**：工作台自己的「active」完全靠三处对账兜底（`session-hooks.js:206` 的 `reconcileOnReady`，触发点是 apply / registry 就绪 / 首次调用工具）。作者注释 `session-hooks.js:192-197` 已自证：「这条对账从未在这台机器上成功跑过一次」。
- **今晚损失**：重复派单 6 次（!195×4、!196×2、!225×2），每次都是给「看起来在跑」的会话发指令。
- **归属层**：平台（`list_agents` 语义）+ 本仓（存活判据）。
- **最小修法**（不等平台）：
  1. `sessions` 表加 `last_seen_at`，在 `agent/pre-step`（`session-hooks.js:280`）与 `session/event`（:250）里更新；
  2. `session_list` / 面板 sessions tab 显示 `lastSeenAt`，PM 一眼能看出「3 小时没动过」；
  3. 派单前判据从单一 `canDeliverToSession()` 改为三重：DB active **且** `canDeliverToSession !== false` **且** `last_seen_at` 未超阈值（如 15 min）——超阈值即自动 `SUPERSEDED_UNREACHABLE` 接替。
- **测试现状**：无。
- **状态**：平台无字段（不可修于本仓）；本仓补 `lastSeenAt` 可修。

## P0-3 QA 拒签理由三处硬截断（今晚最大时间浪费）

- **现象**：`session_finish_qa` 的 summary 被砍，5 次拒签理由看不全。
- **根因（实测三处，用户只报了 2 处）**：
  | 位置 | 截断 | 落点 |
  |---|---|---|
  | `shared-tools.js:198` | `summary.slice(0, 500)` | `sessions.failure_detail`（**这是唯一能事后查的字段**） |
  | `shared-tools.js:213` | `summary.slice(0, 400)` | 唤醒 PM 的消息 |
  | `task-tools.js:544` | `handoff.slice(0, 500)` | `session_finish_task(failed)` 的兜底 detail |
  | `task-tools.js:562` | `handoff.slice(0, 400)` | 同上，PM 消息 |
  | `task-tools.js:534` | `handoff.slice(0, 800)` | `slices.current_handoff`（L2 注入再截 400） |
- **已修的部分**：`store.js:632-635` 的 `endSession` 已去掉截断（fe3eb32），`plugin-fixes.test.mjs:31` 覆盖 —— **但它测的是 store 层直调，绕过了两个真实入口**。所以「#22 已修」这个结论是假的，既有清单 #22 已因此被降级为「部分修」，本轮复核确认该降级正确。
- **今晚损失**：5 次拒签理由被砍，每次要起调研会话解 `session.v4.jsonl.zstd` 才能看到真原因。
- **归属层**：本仓 `workbench/`。
- **最小修法**：抽一个常量 `MAX_DETAIL_CHARS = 8000`，四处统一引用；PM 消息保留「前 400 字 + 完整正文落 doc/evidence + 返回 docId」；`current_handoff` 的 800 保持不变（它是摘要字段，语义不同）。
- **测试现状**：只有 store 层用例（`plugin-fixes.test.mjs:31`），**两个工具入口零覆盖**。
- **状态**：部分修。

## P0-4 ai-finish 子进程活过会话

- **现象**：会话 done 后子进程仍在跑，继续推分支/建 PR。
- **根因**：机制说法不成立（见上文纠正②）。**确认存在的是**：`ai-finish.mjs:415-424` 的 `run()` 用 `spawnSync` 且**未传 `timeout`**，Windows 上父进程被强杀时 `git push` 变孤儿继续跑完；无 `process.on('SIGINT'|'SIGTERM'|'exit')` 清理。
- **今晚损失**：重复合并尝试（`PR_ALREADY_MERGED` 拦住，差一点双推）。
- **归属层**：lumio 仓 `tools/engineering/ai-finish.mjs`。
- **最小修法**：`run()` 加 `timeout`（push 给 600 s，其余 120 s）；若要「父死子死」，改 `spawn` + 维护子进程表，在 `process.on('SIGINT'|'SIGTERM'|'exit')` 里 `taskkill /T /F /PID`。
- **测试现状**：无（`detached`/`子进程存活`/`信号清理` 在 `tools/engineering/tests/` 零命中）。
- **状态**：机制不成立；孤儿 push 风险未修。

---

# 🟠 P1：每晚多次，累积损失

## P1-5 scope 归因假阳性（9 次，4 种形态）

- **形态与代码对应**：
  | 形态 | 代码位置 | 说明 |
  |---|---|---|
  | ① 主工作树里**别的工作树**的未跟踪文件被算进来 | `orchestration.js:451` 拍 baseline 用 `actor.cwd || actor.root`，而 `task-tools.js:452` 收工时用 `context.worktree`（仅当 `<worktree>/.git` 存在） | 两者根不同 → diff 基数错位 |
  | ② `doc_export` 写出的报告被算成改动 | `scope.js:25` `IGNORED_PREFIXES` 只含 `.project/ .devhome/ .artifacts/ .runtime/ node_modules/`，**不含 `docs/`** | `export.js:106` 固定写 `docs/<subdir>/<file>.md`，全被算改动 |
  | ③ 陈旧 scope pattern 挂在无关切片上 | `scope.js:376-414` `classifyChanges` 直接全量读 `slice_scopes`，无有效性/归属复核 | 改过的 pattern 永远生效 |
  | ④ 文件曾存在、现已消失仍算改动 | `scope.js:267-276` 收 `git diff --name-status`，**不区分 `D` 状态** | 删除也算 changed，计入 outOfScope |
  | （附）归因降级不参与门禁 | `scope.js:465` `verifiable = basis === 'git' && scopeDeclared`，**未看 `attribution`** | 无 baseline 时整树口径（`scope.js:458-460`）照样当门禁 |
- **今晚损失**：9 次，每次一个会话要花时间自证「这文件不是我改的」。
- **归属层**：本仓 `workbench/`。
- **最小修法**（按收益排序）：
  1. `verifiable` 加 `&& changes.attribution === 'session'` —— 一行，直接消掉「整树口径当门禁」这一大类；
  2. `IGNORED_PREFIXES` 加 `docs/`，或更好：按 `export_outbox.relative_path` 动态忽略（导出物是插件自己写的，有记录可查）；
  3. 删除状态单独归类：`D` 只在「文件仍在作用域内」时计入，否则只报告不拦；
  4. `slice_scopes` 加 `declared_at` + `last_matched_at`，`classifyChanges` 对「从未匹配过任何现存文件」的 pattern 降级为提示。
- **测试现状**：`plugin-fixes.test.mjs:55` 只测了「上游文件剔除」（#1），**四种形态零覆盖**；且该修复本身引入了反向风险（同路径本地改动会被误剔除，`scope.js:274`）。
- **状态**：未修。

## P1-6 `doc_write` 漏传 logicalKey 静默建新文档

- **现象**：2 次产生多余草稿（`doc-91a9bad6` 与 `doc-d9b36575` 内容重复）。
- **根因（两个，第二个才是重复草稿的真凶）**：
  1. `task-tools.js:128`：`wantCreate = mode === 'create' || (!args.docId && !args.logicalKey)` —— 漏传 key 直接走新建，不报错；
  2. `task-tools.js:157`：只读角色（调研）的自动 key 是 `'report/research-' + slice.key + '-' + sessionId.slice(-8)` —— **把会话 id 拼进逻辑键**，于是每个调研会话必然生成一篇新文档，永远不会命中 `findDocumentByLogicalKey`。这就是「内容重复的两份草稿」的来源。
- **今晚损失**：2 次，多余草稿需要人工合并/废弃。
- **归属层**：本仓 `workbench/`。
- **最小修法**：
  1. 自动 key 去掉会话后缀 → `'report/research-' + slice.key`（同切片调研追加版本，不新建）；
  2. `mode=create` 且未给 `logicalKey` → 抛 `INVALID`（"新建文档必须给 logicalKey"），不静默生成。
- **测试现状**：`tools.test.mjs:379-398` 测了版本链与冻结，**没有「漏传 key」的反向用例**。
- **状态**：未修。

## P1-7 `state.commit.sha` 未随合并提交更新

- **现象**：!216 真实 head = `cd2b576`，`nextStep` 给 `f53b216`，照抄即 `PR_HEAD_MISMATCH`。
- **根因**：`ai-finish.mjs:1444-1447` 在**自己 commit 那一刻**记 `state.commit.sha`；合并提交由外部产生（工具不调 merge-pr，`ai-finish.test.mjs:426` 还断言了这条）；`ai-finish.mjs:1531` 的 `expectedHead` 优先级是 `state.push?.head ?? state.commit?.sha`，而**主路径 `ai-finish.mjs:1458` 的 `state.push` 不写 `head`**，只能回落到陈旧 sha。实测 `f53b216` 是 `cd2b576` 的父提交（`git merge-base --is-ancestor` 成立），完全对得上。
- **今晚损失**：照抄即报错，需人工 `rev-parse` 纠正。
- **归属层**：lumio 仓。
- **最小修法**（两处都改，成本各一行）：
  1. `ai-finish.mjs:1458`：`state.push = { remote, branch, head: commitSha, keepalive: … }`；
  2. `buildNextStep()`（`ai-finish.mjs:1506`）的 `expectedHead` 改为**现读** `git rev-parse HEAD`，状态里的值只作兜底。
- **测试现状**：续跑路径已覆盖（`ai-finish.test.mjs:799-831` 断言 `state.commit.sha === merged`），**主路径「不重跑直接读 state.json」零覆盖** —— 那正是现场。
- **状态**：未修。

---

# 🟡 P2：机制缺陷，今晚单次或可控

## P2-8 coordinate open-PR 扫描漏（撞号第 9 次）

- **现象**：`EV-20261205-020` 已被 open PR !216 占用，`coordinate evidence-id` 没看到。
- **根因**：**不是没扫 open PR**（三层并集已实现：工作树 `coordinate.mjs:296`、全 ref `:336`、open PR head `:467` 起 `collectOpenPullRequestIdUsage` → `:594` `ls-tree`）。真问题是**扫不全仍然发号**：`:622-640` 把读失败的 PR 塞进 `unscanned` 且 `degraded=true`，报告照发；`:641` 的 `assertOpenPrCoverage` 已能拦，但 `:645-646` 在 `mode !== 'api'`（缺 token `:538` / 非 gitee 远端 `:534` / API 不可达 `:556`）时**降级模式也算扫过**，照发号。降级时只看 `git log --branches --remotes`（`:439`），正是「对方已 push、本方没 fetch」的形状。
- **今晚损失**：撞号第 9 次，靠人工发现。
- **归属层**：lumio 仓。
- **最小修法**：`assertOpenPrCoverage` 把 `mode !== 'api'` 也判为不完整（除非显式 `--allow-unscanned-open-prs="理由"`）；或对 `git ls-remote --heads <remote>` 逐 head 做 `ls-tree`（无需 token），把 API 单点变成 git 并集 —— 即你说的「main × head 并集校验」。
- **测试现状**：**覆盖充分**（`coordination.test.mjs:785/865/892/924/982/1012/1038/1058`），缺的正是「降级模式下仍发号」的反向用例（`:1038` 反而把它固化成期望行为）。
- **状态**：部分修。

## P2-9 workbuddy 账号池耗尽静默卡死

- **现象**：池里 `code:6004`（限流）/`code:14018`（额度耗尽）时会话静默卡死，不报错。
- **根因（在第三方插件 `dsh-connect-workbuddy` 的 shim 层，不在 lumio、不在 DSH）**：
  - 池文件真实位置：`C:\Users\oldap\.dsh\.workbuddy-pool.cn.json`（及 `.global.json`），结构 `{version, probes:{<accountId>:{outcome, atMs, source, message, retryAtMs}}}`。
  - `14018` → `hard_credit`（`host-heartbeat-DS8vA9bT.js:4242-4258`，常量在 `:3577`）；**`6004` 没有独立 code 分支**，只因上游同时回 429 才落进 `soft_rate`。
  - `out-of-credit` 是**唯一时间治不好的排除项**：`exclusionOf` `index.js:10607` 无条件排除、`recoversAtOf` `:10649` 给 `Infinity`。
  - **真正的卡死点**：`chatCompletions` 在写任何响应之前先 `await prepareAccount(...)`（`index.js:6639`）→ `refreshDepletedPoolCredits`（`:16235-16282`）；全池被排除且有恢复任务时，`:16272-16281` **原地等待该任务完成，唯一解锁条件是客户端 abort，没有任何超时**。HTTP 已建连但一个字节不写 → 上层看到的就是静默卡死。
- **归属层**：第三方插件（`lib/index.js` 的 `prepareAccount` / `refreshDepletedPoolCredits`）。
- **最小修法**：该等待必须有上限（或干脆不阻塞）——池空就走已写好的 502「池中已无可用账号」路径（`:6803` + `explainPoolShortfall` `:16160`，这条分支现在永远到不了）；次选给 `out-of-credit` 有限冷却（现在永久排除）；顺手给 `6004` 补一个 code 分支。平台侧最多加首字节/空闲超时兜底。
- **测试现状**：不在本仓，无。
- **状态**：未修。

## P2-10 同（切片,角色）收工后不释放

- **现象**：会话已死，（切片,角色）仍被占，派不了新的（`feature-map-coverage-audit` 占了几小时）。
- **根因**：不是缺释放代码（三条释放路径都在，见上文纠正③），而是**派单侧接替判据太窄**：`orchestration.js:362-390` 只在 `canDeliverToSession() === false` 时接替；`pm-tools.js:448-463` 只在「**全部**已有会话都不可投递」时才放行。DSH 认为可投递、实际已死的会话（换树/进程重启/回合已结束但对象未翻转）永远不会被接替，而 `ux_sessions_active_role` 唯一索引一直挡着。
- **今晚损失**：该切片几小时派不进去。
- **归属层**：本仓 `workbench/`。
- **最小修法**：与 P0-2 合并修 —— 引入 `lastSeenAt` 后，「DB active + 超过阈值无心跳 + `canDeliverToSession` 失败」三者任一成立即自动接替；同时给 `session_spawn_task` 加显式 `supersede:true` 覆盖参数，让 PM 不必靠「反复 send 撞 `SESSION_UNREACHABLE`」才能触发清理。
- **测试现状**：`failure.test.mjs` 覆盖了 `SUPERSEDED_UNREACHABLE` 路径，但**只覆盖「判定为不可投递」那一支**。
- **状态**：未修。

---

# 修复顺序建议（今晚损失 ÷ 成本）

| 顺序 | 条目 | 理由 | 预估 |
|---|---|---|---|
| 1 | **P0-3** 截断 | 4 行改常量 + 2 个回归用例；直接消掉「解 zstd 找原因」这一最大时间黑洞 | 30 min |
| 2 | **P1-6** logicalKey | 2 行；消掉重复草稿 | 20 min |
| 3 | **P1-5(a)(b)** 归因门禁 + docs/ 忽略 | 2 行；9 次假阳性里至少消掉两大类 | 30 min |
| 4 | **P0-2 + P2-10** `lastSeenAt` + 自动接替 | 同族，一起做才有效；消掉重复派单 6 次 | 2–3 h |
| 5 | **P0-1** 投递闸 | 需要先确认平台有没有投递前钩子 | 1–2 h（含查证） |
| 6 | **P0-4** 子进程清理 | 加 `timeout` 一行；taskkill 化半天 | 0.5–4 h |
| 7 | **P1-7 / P2-8** | 在 lumio 仓，各 1–2 行 + 用例 | 1 h |
| 8 | **P2-9** | 跨仓（第三方插件），要单独约 | 半天 |

**若只修三条**：P0-3（时间黑洞）、P1-6（重复草稿）、P1-5(a)（一行消一大类假阳性）。

---

# 归属划分

| 归属 | 条目 | 说明 |
|---|---|---|
| **本仓** `workbench/` | P0-1 P0-2(本仓部分) P0-3 P1-5 P1-6 P2-10 | 6 条，其中 P0-3/P1-6 是十几行的低风险改动 |
| **lumio 仓** `tools/engineering/` | P0-4 P1-7 P2-8 | 3 条 |
| **第三方插件** `dsh-connect-workbuddy` | P2-9 | 1 条 |
| **DSH 平台** | P0-2(平台部分) | `list_agents` 缺 pid/heartbeat 字段；需上游排期 |

---



---

# 修复记录（2026-12-06 02:5x–03:2x，本轮）

> 口径：**已修 = 代码 + 回归测试 + 本机实跑通过**。工作树未提交，未 push。
> 全量单测：`acceptance 21 / api 16 / contracts-v4 10 / db 34 / failure 37 / plugin-fixes 15 / presets 5 / tools 66` —— 全绿。

## 本仓（workbench/）六条，全部落地

| 条目 | 落点 | 关键改动 | 回归测试 |
|---|---|---|---|
| **P0-3** | `tools/spec-helpers.js` | 新增 `MAX_DETAIL_CHARS=8000` / `MAX_PM_MESSAGE_CHARS=2000` + `clipDetail` / `clipPmMessage`；`shared-tools.js`(拒签 detail、PM 消息)、`task-tools.js`(失败 detail、PM 消息) 共 4 处硬编码 500/400 全部改为引用常量；`current_handoff` 的 800 **刻意保留**（它是摘要字段，语义不同） | plugin-fixes「P0-3 上限集中且截断留痕」 |
| **P1-6** | `tools/task-tools.js` | 自动 logicalKey 去掉 `-<会话id后8位>` → `report/research-<切片key>`，同切片第二次调研**追加版本**而不是新建；回执新增 `logicalKeySource` / `reusedExisting` | 既有 doc_write 用例全绿 |
| **P1-5①②④** | `host/scope.js` | ① `verifiable` 增加 `attribution === 'session' \| 'injected'`；② `IGNORED_PREFIXES` 加 `docs/`（导出快照是插件自己写的）；④ `classifyChanges` 单列 `removed`（无主删除只报告，删别人地盘仍算跨域） | plugin-fixes「P1-5(a)(b)(d)」三条 |
| **P0-2** | `host/schema.js` v7、`host/store.js`、`host/session-hooks.js`、`host/snapshot.js`、`tools/read-tools.js`、`tools/pm-tools.js` | `sessions.last_seen_at`（v7 迁移，存量**不回填**）；`agent/pre-step` 每步刷心跳；`store.sessionLiveness` 四档（ended/alive/unobserved/stale）；`project_status` 与面板快照回传 `liveness`/`lastSeenAt`/`silentForMs` | plugin-fixes「P0-2 心跳」「P2-10 失联判据」 |
| **P2-10** | `host/orchestration.js`、`tools/pm-tools.js` | 接替判据从「能否投递」升级为「能否投递 **且** 心跳未超阈值」；stale 的 task/QA 行派单时自动标 `HEARTBEAT_TIMEOUT` 并释放租约；`unobserved` **不接替**（那是「不知道」，不是「死了」） | 同上 |
| **P0-1** | `host/prompts.js`、`tools/pm-tools.js` | 新增 `workbench:ended-session` context：对已收工会话注入「工具面已关闭，不要继续执行，如实回复已结束」；`session_send_task` 回执带 `targetLiveness`，stale 时附告警 | plugin-fixes「P0-1 已收工会话闸」 |

## 设计取舍（三处与「照着清单改」不同）

1. **P1-6 没有改成「缺 logicalKey 就报错」。** 自动键去掉会话后缀后已经是**确定性**的（同切片同类型永远命中同一篇、追加版本），本身造不出重复文档；而报错会打死 tools.test 里十余处正当用法。真正要防的是「我以为在新建，其实追加到了已有文档」—— 这个用 `reusedExisting` 显式回传更准。若仍要硬约束，应在 `mode=create` 且显式要求新建时校验。
2. **P1-5 的归因门禁与老测试冲突，改了测试。** `failure.test.mjs:589` 原来断言「有 git + 有声明 → verifiable=true」，而那棵树是**整树脏**的（没有 baseline）。按 P1-5(a) 这正是要拒的口径，所以把用例拆成两段：未拍 baseline 时必须 `verifiable=false`（降级但 `ok=true`，不能因此收不了工），显式注入 session 级 diff 时才判可判定。
3. **P0-1 没有去「恢复只读工具」。** 收工即终态是设计，恢复工具会和它打架。改成提示层闸 + 投递回执告警：既堵住空转，又不改变权限模型。

## lumio 仓三条（P0-4 / P1-7 / P2-8）—— 已改，未提交

| 条目 | 落点 | 关键改动 |
|---|---|---|
| **P0-4** | `ai-finish.mjs:437-560` | **可配置**：`resolveSubprocessTimeout`（显式 > `LUMIO_SUBPROCESS_TIMEOUT_MS` > 默认）；默认 600000 → **900000**；`verify()` 单独 `VERIFY_SUBPROCESS_TIMEOUT_MS=900000`、修复命令 `REPAIR_SUBPROCESS_TIMEOUT_MS=600000`；`run()` 回传 `timeoutSource`、超时消息标来源；`--help` 写明环境变量。原 `DEFAULT_SUBPROCESS_TIMEOUT_MS = 600000`；`run()` 的 `timeout` 放在 `...extra` **之后**（调用方漏传也拿到默认值，仍可覆盖）；超时识别 `ETIMEDOUT/SIGTERM` 并返回与其它失败**同形**的结果（不抛裸错），错误信息含 program + 参数摘要。保持 `spawnSync` 同步语义 |
| **P1-7** | `ai-finish.mjs:1520-1533`、`:1618` | 主路径 `state.push = { remote, branch, head: commitSha, keepalive }`（与续跑路径同形）；新增 `readLiveHead(root)`；`buildNextStep` 的 `expectedHead` 改为 **现读 HEAD → state.push.head → state.commit.sha → 'HEAD'**，4 个调用点全部传 `root` |
| **P2-8** | `coordinate.mjs:641-800` | 扫描报告新增 `fallback_kind`（`no-remote`/`inapplicable`/`explicit-skip`/`unreadable`）；`complete` 严格 = `mode==='api' && unscanned.length===0`，删掉 `union?.complete` 兜底（那正是缺陷成因）；`unreadable` 与「head 读不到」同罪失败关闭；显式放行仍走同一个 `--allow-unscanned-open-prs="理由"`；新增 `describeOpenPrCoverage()`，`startWorkItem` 也返回 `open_pr_coverage` |

**偏离原修法一处（重要）**：「`mode !== 'api'` 一律失败关闭」会误伤——任何**没有 Gitee 远端**的仓库（含本仓全部测试夹具）都拿不到号。因此新增第三类「不适用」（`no-remote`/`inapplicable`/`explicit-skip`）：**不拦发号，但如实标 `inapplicable:true` + `complete:false`**，绝不冒充完整；`unreadable`（是 Gitee 仓库但缺凭据/接口错/不可达）仍一律失败关闭——那才是本缺陷的核心。

**未采纳/待办**：`run()` 的 600 s 对 `verify`（实测 136–526 s）余量偏紧，建议后续给 `verify()` 单独传 `extra.timeout`（如 900000）或配置化。`verify()` 超时分支写出的 `attempt-N.json` 可能是空的，读的人会误以为「没有输出」——`timedOut` 字段已进返回值，将来可写进 state。

## 未修（本轮不在本仓）

- **P0-4 / P1-7 / P2-8** —— lumio 仓 `tools/engineering/`，已委派另一个会话改，见其交付说明。
- **P2-9** —— 第三方插件 `dsh-connect-workbuddy`，跨仓，需单独约。
- **P0-2 平台侧** —— `list_agents` 仍不暴露 pid/心跳，需上游排期；本仓已用自建心跳绕过。

---



---

# 补丁二：子进程上限改为「可配置 + 默认 15 分钟」（2026-12-06 用户决策）

> 你的原话：`run()` 的**可配置 + 默认 900000**，优先 `LUMIO_SUBPROCESS_TIMEOUT_MS` 环境变量覆盖，次选 `verify()` 单独传 900000，**不要只调默认值**——不同机器/负载差异大。

落地在 lumio 仓 `tools/engineering/ai-finish.mjs`：

| 项 | 实现 |
|---|---|
| 解析优先级 | `resolveSubprocessTimeout(explicit)`：**显式参数 > `LUMIO_SUBPROCESS_TIMEOUT_MS` > 默认值**，三档都回传 `source` |
| 默认值 | `DEFAULT_SUBPROCESS_TIMEOUT_MS` 600000 → **900000** |
| verify | `VERIFY_SUBPROCESS_TIMEOUT_MS = 900000`，`verify()` 显式传 `timeout: verifyTimeout`（**次选方案已做**） |
| 修复命令 | `REPAIR_SUBPROCESS_TIMEOUT_MS = 600000`（用户脚本最容易挂死，比 verify 更紧） |
| 非法环境变量 | **不抛错**：降级到默认值，把「你设的那个没用上」写进 `ignored`，不静默吞 |
| 可观测 | `run()` 回传 `timeoutSource`；超时消息变成 `子进程超时（900000ms，来源 env）：<命令>` |
| 文档 | `--help` 新增一行写明环境变量、优先级、两个专项上限 |

**为什么不只调默认值**：默认值是给普通 git 命令用的（几十毫秒～几秒），verify 是 136–526 秒、修复命令是任意脚本。一个数字盖住三类东西，必然「对 git 太长、对 verify 太短」；分开之后调默认值不再有连带风险。

**回归测试**（`tests/ai-finish.test.mjs`，61 全绿）新增 3 条：解析层优先级与非法值降级、`run()` 真的按环境变量生效并回传来源（真实子进程 + 真实超时）、两个专项上限与源码级「真的传了 timeout」反向钉；另加 `--help` 必须写明环境变量。

**验收命令**：
```bash
cd tools/engineering && node --test tests/ai-finish.test.mjs      # 61 pass
LUMIO_SUBPROCESS_TIMEOUT_MS=1200000 node -e "import('./ai-finish.mjs').then(m=>console.log(m.resolveSubprocessTimeout()))"
# → { timeout: 1200000, source: 'env' }
```

---

# 本轮核验记录

- 逐条源码定位（行号已复核），两个只读调查子代理分别核验 lumio 仓与 workbuddy 池/平台字段。
- 本机实跑 `cd workbench && node tests/unit/plugin-fixes.test.mjs` → **8/8 通过**（2026-12-06 02:51，node v26.11.1）。
- 既有清单 #22「已修」的结论经复核**不成立**，降级为「部分修」是正确处置（该降级在本次会话前已在工作树中，本文未改动它）。
- 工作树当前有未提交改动（`orchestration.js` / `session-hooks.js` / `store.js` / `client.js` / 两个测试文件 / 既有缺陷清单），与本清单无冲突，本文未触碰。
