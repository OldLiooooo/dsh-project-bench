# DSH 项目工作台 · Project Workbench

**工作区里的项目运行时：你只对 PM 提需求，AI 专家团负责交付，进度只认已验收。**

一个 [DeepSeek Harness](https://github.com/deepseek-ai) 的本地 bundle 插件，包名 `@local/dsh-project-workbench`。它不改变 DSH 的会话模型，只给工作区加上「项目」这一层：事实、任务、门禁、验收、时间线。

<p align="left">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="DSH" src="https://img.shields.io/badge/DSH-%E2%89%A5%200.3.0--rc.1-6f42c1">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A5%2020-339933?logo=node.js&logoColor=white">
  <img alt="Platform" src="https://img.shields.io/badge/platform-DSH%20Desktop%20%7C%20Web-orange">
  <img alt="Status" src="https://img.shields.io/badge/status-MVP%20complete-brightgreen">
</p>

**中文** · [English](README.en.md) · [文档地图](docs/README.md) · [现行 ADR 索引](docs/adr/README.md) · [插件开发指南](docs/dsh-plugin-guide.zh.md)

> 设计口径（2026-12-21）：**以 Bot 化之后的设计文档为准**（ADR-0009 起）。Bot 化前的 v1 设计与旧 ADR 已归档到 [docs/archive/](docs/archive/)，不再作为现行依据。

---

## 这是什么

AI 会话的通病往往不是「不会写」，而是「说不清做到哪」：需求散在对话里、任务没有边界、谁批准说不清、证据找不到、进度重来一次就归零。

这个插件把工作区变成**项目运行时**：

- 🗄️ **一个 SQLite 项目库是唯一事实源** —— 文档、任务、会话、决策、证据、时间线都在 `project.db`，默认位于 `$DSH_HOME/storages/project-workbench/<workspaceKey>/`（不在工作区，agent 沙箱写不到）；工作区 `docs/` 下的 Markdown 只是**导出快照**（带 generated 头，只写不回读）。
- 🧑‍💼 **你只和 PM 对话** —— PM 会话（preset `project-office`）理解需求、拆切片、建任务，并拉起按 `角色-切片-动作` 命名的任务会话（如 `产品-refund-PRD`）。角色词表：产品 / UX / 架构 / 码农 / 测试 / 发布 / 复盘。
- 📊 **树状驾驶舱** —— 项目头显示阶段徽章与待决策计数，左树按切片展开；右侧分页：概览 / 会话 / 文档 / 决策 / 时间线；SSE 推 revision，不轮询。
- 🚦 **门禁只能人批准** —— 门禁与不可逆决策只能由人从面板或 HTTP 落定，agent **没有任何代批工具**；不可逆操作要二次确认。
- ✅ **进度只认 verified** —— 任务「done」不算完成：切片进入 review 后由**独立验收会话**签字，才变 verified；回答「到哪了」只看「已验收 x/y」。
- 🪶 **每会话 ≤2k 上下文预算** —— 分层装载（L0 400 / L1 300 / L2 900，硬上限 2000），超限自动降级并提示按需查询，而不是一股脑塞满。

## 为什么需要它：五个取舍

| 常见做法 | 这里的做法 | 原因 |
|---|---|---|
| Markdown 文档就是事实 | DB 是事实，md 是导出 | 导出随时可重建，事实不能有歧义 |
| agent 自己说「做完了」 | 独立验收会话签字才 verified | 自证不是他证，测试全绿不等于业务正确 |
| agent 也能批准门禁 | 人批准是唯一出口 | 承诺、费用、权限不能由 agent 拍板 |
| 上下文越多越好 | 每会话 ≤2k 分层预算 | 塞满上下文是失控的开始 |
| 进度留在聊天里 | 事件 + 时间线 + 周报 | 会话结束不等于记忆留存 |

## 工作方式

```text
你 ──▶ PM 会话（project-office）
        │  理解需求 · 拆切片 · 建任务 · 汇总待拍板问题
        ▼
   任务会话（project-task）── 产品-refund-PRD / 码农-refund-API / 测试-refund-e2e ...
        │  只读写切片范围内的项目事实
        ▼
   $DSH_HOME/storages/project-workbench/<key>/project.db  ◀── 唯一事实源
        │
        ├─▶ 驾驶舱面板（树 + 分页，SSE 实时刷新）
        ├─▶ 决策卡与门禁 ──▶ 只能人批准（不可逆二次确认）
        ├─▶ 独立验收会话 ──▶ slice_verify 签字 ──▶ verified
        └─▶ docs/ 导出快照（只写，带 generated 头）
```

三条边界值得先说清：

1. **PM 不写业务正文，验收会话不写代码** —— 角色分工写在 preset 与角色卡里，越权会被工具拒绝。
2. **切片是唯一的并行单位** —— 任务会话按「切片 × 通道」占租约；跨切片的改动会在收工校验被拦下。
3. **导出不是备份** —— `docs/` 只用于对外阅读与 diff 审阅，权威数据永远在 DB。

## 快速开始

**环境要求**：DSH Desktop `>= 0.3.0-rc.1`、Node.js `>= 20`（Host 自带 Node，不需要另装）。

### 方式 A —— 装进 DSH Desktop

1. 打开 **DeepSeek Harness → 设置 → 插件**（插件管理器）；
2. 选「添加本地插件 / 安装本地 bundle」，路径填本仓库的 `workbench/`；
3. **完全退出 DSH（含托盘）** 后重新打开 —— Host 代码与 preload 列表都在启动时装配；
4. 打开目标工作区右侧栏「**项目工作台**」→ 点「**初始化项目**」；
5. 点「**进入 PM 对话**」，开始提需求。

> `desktop` 是 Electron 保留 profile，外部 CLI（`dsh plugin --profile desktop`）会被拒绝，安装必须在 app 内完成。
>
> 只读自检（不改 `~/.dsh`）：`node workbench/scripts/dev-install.mjs check --home "%USERPROFILE%\.dsh" --profile desktop`

### 方式 B —— 隔离实例（推荐先这样试）

不动真实 profile，用独立的 `DSH_HOME`：

```bash
node workbench/scripts/dev-instance.mjs start      # DSH_HOME=<workspace>/.devhome，端口 52999
node workbench/scripts/dev-instance.mjs status --json
node workbench/scripts/dev-instance.mjs restart    # 改 host/client 代码后必须重启
node workbench/scripts/dev-instance.mjs stop
```

隔离实例默认没有模型路由。要验证真实 PM/任务会话，启动时加模型 overlay（`--patch workbench/tests/e2e/devhome-model.patch.yml`）；key 从 credentials refs 读取，不硬编码。

### 卸载

插件管理器移除该 bundle → 完全退出并重启。项目数据的权威库默认位于 `$DSH_HOME/storages/project-workbench/<workspaceKey>/project.db`（`PROJECT_WORKBENCH_STORE=local` 时才在 `.project/`）；工作区里的 `.project/exports`、`docs/` 只是可重建的导出投影。删数据前先备份 `project.db`。

## 10 分钟演示

1. **看面板** —— 右侧栏「项目工作台」：项目头显示项目名 / 阶段徽章 / 待决策数；左树 `S1 产品 → 切片`；右侧分页：概览 / 会话 / 文档 / 决策 / 时间线。
2. **提需求** —— 点「进入 PM 对话」，对 PM 说：「支付要能退款，先出 PRD」。PM 会拆切片（`refund`）、建任务，并拉起「产品-refund-PRD」任务会话。
3. **看任务会话干活** —— 「会话」分页出现行（角色 / 切片 / 模型 / 状态 / 存活心跳）；「文档」分页出现 PRD v1（DB 渲染，可切版本）。
4. **决策与门禁** —— PM 提交 G1 门禁后，「决策」分页出现卡（问题 / 选项 / 推荐 / 不返工后果 + **不可逆**标记）。点「批准」→ 二次确认 → 时间线出现 `gate/approve`、`doc/export`、`stage/change`，阶段徽章 S1→S2，并生成 `docs/product/prd-refund.md`。
5. **验收** —— 实现完成后切片进入 review；拉起独立验收会话，它只能读证据、跑测试、签字或拒签；签 `verified` 之后进度才 +1。
6. **实时刷新** —— 在 PM 会话里发一句新需求，侧栏树的待决策与任务状态自动刷新（SSE 推 revision，不轮询）。

## 仓库结构

| 路径 | 内容 |
|---|---|
| [`workbench/`](workbench/) | **插件本体**：Host 运行时（61 个模块）、Client bundle（`client.js`）、`cordis.patch.yml`、2 个 preset（PM / 任务）、10 张角色卡、9 个技能模板、中英 locale、脚本与测试 |
| [`docs/`](docs/README.md) | [文档地图](docs/README.md)：现行 ADR（`docs/adr/`）、Bot 后实施记录（`docs/implementation/`）、证据、研究、[归档](docs/archive/) |
| [`research/`](research/) | 背景研究材料 |
| [`templates/`](templates/) | 插件骨架：`host-bundle/`（纯 Host）与 `ui-decoration/`（带 Web UI） |
| [`poc/`](poc/) | DSH 平台能力小探针 |
| [`3d-tree/`](3d-tree/) | 独立只读 3D 项目树视图（读 `.project/project.db`，零依赖 + 内置 three.js） |

## 测试

单元测试会建真实项目库，而权威源在 `$DSH_HOME/storages/`（真实 `~/.dsh` 对会话沙箱是 EPERM，这本身反证了单写者成立），所以必须把 `DSH_HOME` 指到工作区内，并且写成 **Windows 路径**：

```bash
export DSH_HOME="C:/Users/you/repo/.artifacts/dshhome"   # ✅
export DSH_HOME="$(pwd)/.dshhome"                        # ❌ MSYS 的 /c/... 会变成 C:\c\... 然后 EPERM
```

| 套件 | 命令 | 上次结果 |
|---|---|---|
| 单测（离线全量） | `node --test --test-concurrency=4 workbench/tests/unit/*.test.mjs` | 64 文件 582/582 · 2026-12-21 |
| 文档计数防漂移 | `node workbench/scripts/check-doc-counts.mjs` | PASS |
| 真实项目全流程 | `node workbench/tests/probes/gate2-real-project.mjs` | 26/26 |
| 14 步业务预演回放 | `node workbench/tests/e2e/replay-14-steps.mjs --strict` | 17/17 |
| 负向 / 安全 | `node workbench/tests/e2e/negative.test.mjs` | 10/10 |
| UI 契约 | `node workbench/tests/e2e/ui-client.test.mjs` | 26/26 · 2026-12-21 |
| 实例脚本 | `node workbench/tests/e2e/dev-instance.test.mjs` | 10/10 · 2026-12-21 |
| 判据探针 | `node workbench/tests/probes/gate-real-checkers.mjs` | 3/3 |
| 真实实例 HTTP/SSE | `node workbench/tests/e2e/instance-http.mjs` | 10/10 · 2026-11-19 |
| 真实模型端到端 | `node workbench/tests/e2e/live-e2e.mjs` | 4/4 · 2026-11-19 |
| 3D 树视图 | `cd 3d-tree && npm test` | 91/91 |

> 表里的日期是**末次验证时间**，不代表今天重跑过；旧记录见归档的 [交付审计](docs/archive/pre-bot-v1/delivery-audit-2026-11-21.zh.md)，2026-12-21 的 Bot 交付离线结果见 [证据索引](docs/evidence/bot-delivery-audit-followup-20261221/README.md)（`instance-http.mjs --strict` 等真机项本轮未跑，不算通过）。
> 两个套件只能在 DSH 进程内跑（要 import `app.asar` 里的 `profile-boot`），另有两个需要已启动的 `dsh web` 实例。

## 兼容性与已知边界

- **DSH 版本**：`>= 0.3.0-rc.1`；以**运行中安装**的 API 为准，不以仓库源码为准。
- **profile**：`desktop` 是 Electron 保留 profile，外部 CLI 装不进去，只能走 app 内插件管理器。
- **沙箱**：`~/.dsh` 对会话是 EPERM —— 这既是「插件是唯一写者」的物理支点，也是必须把 DSH_HOME 指到工作区的原因。
- **UI 槽位只加不减**：在 list 槽追加，不覆盖 single 槽，所以不会静默挤掉官方能力。
- **未发布**：目前只有源码 + 本地 bundle，没有 npm 包与市场索引。
- **平台差异**：主要在 Windows 桌面版上验证；Linux / macOS 未系统验证。
- **治理指标**：流程成本（治理提交占比、重复收尾、未验收积压）还没做成面板卡片。

## 关键文档

- 🗂 [文档地图](docs/README.md) —— 现行设计与归档的边界（**设计以 Bot 化后的 ADR-0009 起为准**）
- 🧭 [现行 ADR 索引](docs/adr/README.md) —— ADR-0009–0018 与各自状态（Proposed / Accepted / 待评审）
- 🚚 [Bot 交付进度](docs/implementation/bot-delivery-progress.zh.md) · [实施与自主验收报告](docs/implementation/bot-delivery-report.zh.md) · [证据索引](docs/evidence/bot-delivery-audit-followup-20261221/README.md)
- 🧩 [DSH 插件开发与发布指南](docs/dsh-plugin-guide.zh.md)
- 🔍 [UI 扩展能力审计](docs/research/dsh-ui-extension-audit.zh.md) · [平台 PoC](docs/research/poc-platform-capabilities.zh.md)
- 🗃 [历史归档](docs/archive/) —— Bot 化前的 v1 设计、旧 ADR、旧交接（不再作为现行依据）

## 拿它当 DSH 插件模板

本仓库同时是一份可运行的参考实现。精简流程（细节见[指南](docs/dsh-plugin-guide.zh.md)）：

1. 从 `templates/` 复制骨架，改包名、patch 行 id、locale 与图标；
2. 装进隔离实例迭代，改 host/client 后 `dev-instance.mjs restart`；
3. 分发：npm（`pnpm publish`）、tarball（`pnpm pack` 后作为 Release 附件）、Git 直装（`dsh plugin add github:you/repo`，需要自包含的 `prepare` 构建）；
4. 给仓库加 `dsh-plugin` topic；可选再托管一份静态 `index.json` 市场索引（如 GitHub Pages）。

## 参与贡献

- **Issue**：写清场景（工作区、DSH 版本、复现步骤、期望与实际）；UI 问题附截图。
- **PR**：小步、单一意图；改 Host 代码请说明重启方式；新增行为请带一个失败路径的用例。
- **测试**：优先补「真实入口」的用例，而不是绕过入口的旁路用例 —— 旁路用例会让修好的缺陷看起来又坏了。
- **文档**：模块数、用例数这类数字请用脚本生成或校验，不要手写，避免漂移。

## 许可

[MIT](LICENSE) © 2026 li pf

---

<p align="center"><sub>Built for DeepSeek Harness · 项目事实在 DB，导出的 Markdown 只是投影。</sub></p>
