# T32 第二轮独立只读复审（2026-12-22 02:30）

独立 subagent `t32-final-qa-review` 只读检查最新 P1/P2 修复/证据；不写文件、不运行真实 DSH/CUA。不是正式验收签字。

## 新发现

1. **P1：卸载 fallback 跨进程误释放（已离线修复并真实卸载复验）**
   - 原 `restricted-surface.dispose()` 在本地 `agents.list()` 为空或抛错时把空当“全部停写”，随后扫描所有项目 active opt-in 行并按 `PLUGIN_UNLOAD` 释放。若另一 DSH 进程仍持会话/锁，本进程卸载可错误标断它并删其锁。`agents.list()` 抛错还会绕过等待。
   - 修复：只在**本插件实例本进程实际观察过**的受限会话（guard 成功解析到的 actor/session，或 dispose 时本进程仍 live 的受限 Agent）上做卸载补偿；彻底移除全库 active 扫描。`agents.list` 不可查询时不再当空，等待窗口超时返回 `agentListUnavailable:true` 并保留防线作为 tombstone。
   - 回归（`adr13-restricted-preset` 13/13）：未观察到的 active 行不触碰且不调用 store/registry；agent registry 抛错→不释放并保留 restrict/guard。
   - 真实卸载：新授权后 `host-probe-p1-unload-postqa-attempt2.json` 当前版通过（PID 58156，端口 56946/59600，ok:true；卸载后 session interrupted PLUGIN_UNLOAD/workspace released/Run failed、无额外请求）。attempt1 因移除全库扫描同时移除了 owned-session DB reopen 导致 `database is not open`，恢复仅对已观察 session 的 reopen 后 attempt2 通过。旧 attempt1 不计通过。
2. **证据过度声称（已修正）**
   - 之前 README 把 SIGKILL 阶段写文件说成 `src/r16-unload.txt`，实际 holder 探针写的是 `src/r16-cancel.txt`。已修正证据索引；R16 restart attempt2 只证明强杀后重启对账/held-orphan/原回执释放，不证明阶段 A 写文件成功（该缺口由其他 write 正常完成 probe 单独覆盖）。后续应把 holder 的 write 验证写入报告再引用。
   - postp2 六探针全部通过不等于已触发 `HEARTBEAT_TIMEOUT`/`SUPERSEDED_UNREACHABLE` 拒绝面或 in-flight 写冲突。它们只证明 P2 后三条合法释放路径（self-finish/cancel/unload）无回归；P2 的 held-orphan 分支目前为离线单测，真实心跳/in-flight 未验。
3. **文档陈旧**：README 末尾仍有“下一步重跑六探针/R16强杀”等旧句；以顶部当前状态为准，需清理。

## 仍未做

- 真实心跳失联、并发 in-flight 写、真实热重载、R14 其余故障、正式独立验收。
- 当前版本（observed-only fallback）仅重跑 P1 卸载 attempt2；其余 postp2 六探针在它之前一版，需重跑才能作为当前版全量证据。
