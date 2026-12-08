# P2-9 修复方案：workbuddy 账号池耗尽时静默卡死

> 编制：2026-12-06 13:0x。**本轮只出方案，未改代码**（改的是已安装 bundle，属跨仓/跨包改动，需要你点头）。
> 结论先行：**不要给等待加更大的超时，要让它不再阻塞请求**。

---

## 1. 事实（已逐行核实，不是推断）

包根：`C:\Users\oldap\.dsh\profiles\desktop\node_modules\dsh-connect-workbuddy`
包名 `dsh-connect-workbuddy` v5.31.2，上游 `github.com/dingminhua/dsh-connect-workbuddy`。
**本地只有打包后的 `lib/index.js`，没有源码、没有 sourcemap**（`package.json` 的 `files` 不含 `src`）。bundle 里保留着 `//#region src/account-pool.ts` 注释，说明上游源码存在但没随包发布。

卡死点：`lib/index.js:16235-16282` 的 `refreshDepletedPoolCredits`。

```js
// :16271  全池都被排除，才走到下面
if (task === void 0 || members.some(m => exclusionOf(m.probe, Date.now()) === void 0)) return;
if (signal === void 0) return task;
await new Promise((resolve) => {          // :16273 —— 等待本身没有任何超时
  const finish = () => { signal.removeEventListener('abort', finish); resolve(); };
  signal.addEventListener('abort', finish, { once: true });
  if (signal.aborted) finish();
  task.then(finish, finish);              // 唯一解锁：task 完成 或 客户端 abort
});
```

- 调用点 `chatCompletions` `lib/index.js:6639`：**在写出任何响应之前** `await prepareAccount?.(controller.signal)`，早于 `store.resolve`(:6645)、`readBody`(:6651)、首个 `chatStream`(:6663)。
- 那个 signal 来自 `:6637-6638` 的 `AbortController`，**只在 `res.on('close')` 时 abort** —— 没有 timer，不会自己到期。HTTP server 也没设 `requestTimeout`/`headersTimeout`（grep 零命中）。
- `WORKBUDDY_STREAM_IDLE_TIMEOUT_MS = 3e5`（`:1850`）挂在 SSE **消费**侧；卡死发生在第一个字节之前，流还不存在，救不了。

**一句更正的措辞**：这个等待不是「无限」，它的时长继承自被等的 task —— task 里 `fetchCredits` 带 30 s 超时（`host-heartbeat-DS8vA9bT.js:7991` + `:3466`），所以今天实测是「**每个请求前最长约 30 秒一个字节都不写**」，且被 `depletedRefreshAt = now+6e4`（`:16243`）节流成每分钟最多一轮。**只要池子仍空、余额仍读不到正数，这个 30 秒空窗会周期性复发**；而等待本身确实没有任何天花板 —— task 里任一环节回归成不可完成的 promise，就变成真无限挂起。

## 2. 为什么不能「加超时」

等待的语义是「**等到余额到账**」（`:16225-16229` 注释原文：caller may wait for recovery），不是「等其他账号释放」——后者由换号循环 `:6778-6800` 独立处理。也就是说：

- 给它加个更大的超时 = 让每个请求**多等更久**，池子还是空的话，结局一模一样，只是慢；
- 池空时的正确结局本来就已经写好了：`:6803` 的 502 + `explainPoolShortfall`（`:16160`「池中已无可用账号（N 个账号积分耗尽）」）。**等待只是「用 30 秒换一次余额刚到账的侥幸」，不是正确性必需。**

所以问题不是「等多久」，是「**为什么要在一个字节都没写的请求路径上等**」。

## 3. 建议改法（一处、有界、不阻塞）

把 `:16272-16281` 的**无界等待**换成**有界竞速**，并且**无论结果如何都返回**：

```js
// 改前
if (signal === void 0) return task;
await new Promise((resolve) => { ... });   // 只靠 abort/task 解锁

// 改后（意图示意）
if (signal === void 0) return task;
const WAIT_BUDGET_MS = 2500;               // 只在「刚好到账」时才值得等
await new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, WAIT_BUDGET_MS);
  signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) done();
  task.then(done, done);
});
```

配套两条（缺一不可）：

1. **保留 task 的 fire-and-forget**：它仍然会 `reconcilePoolCredits` + 更新 `creditsSnapshot`（`:16257-16263`），让**下一个**请求受益。不要因为等待结束就 cancel 它。
2. **等待超预算时打一条 warn**（`ctx.logger.warn`），文案要能回答「这次是等超时了、不是池子刚恢复」：否则运维看到的就是「请求变快了但不知道为什么」。

预算取 2.5 s 的理由：正常的一次 `fetchCredits` 是 30 s 上限内的网络往返，实测远小于此；把预算压到「一次快速往返」量级，才能让「刚好到账」的侥幸还成立，同时把最坏空窗从 30 s 压到 2.5 s（12 倍）。

## 4. 落点与风险

- **落点只有一处**：`lib/index.js:16272-16281`（外加 `:16243` 附近加一个常量）。不需要动 `prepareAccount`、不需要动 `chatCompletions`。
- **本地没有源码**，两条路：
  - **A（快，能立刻验证）**：直接改已安装的 `lib/index.js`。风险：重装/升级插件会被覆盖 —— 所以必须同时把 patch 存成 `patches/dsh-connect-workbuddy-5.31.2.patch` 之类的文件，并在升级后重放。
  - **B（干净，但要走上游）**：从 `github.com/dingminhua/dsh-connect-workbuddy` 取 `src/account-pool.ts` 改完 build。代价是本轮没法在本地验证，且要等上游发版。
- **不建议**改 `WORKBUDDY_STREAM_IDLE_TIMEOUT_MS` 或给 server 加 `requestTimeout` 来「兜住」：那是把「插件不写字节」变成「平台超时」，用户看到的仍是一次失败请求，只是错误码从「卡住」变成「超时」，根因没动。可以作为**纵深防御**另提，不能当修复。

## 5. 验收（改完怎么证明修好了）

1. 构造全池 `out-of-credit` 的池文件（5 个账号探针全改 `outcome:"out-of-credit"`）。
2. 发一个 `/v1/chat/completions`，**计时**：改前首字节等待 ≈ task 时长（≤30 s），改后应 ≤ 2.5 s + 正常转发耗时。
3. 断言返回的是 **502 + `explainPoolShortfall` 文案**（而不是挂住、也不是 500）。
4. 断言池子恢复（把某个账号探针改回 `ok` 并给正数余额）后，**下一个**请求立刻正常 —— 证明 fire-and-forget 的 task 仍在更新快照。

## 6. 需要你拍板的三件事

1. **走 A 还是 B**？A 立刻生效但会被升级覆盖；B 干净但要等上游。
2. **预算取多少**？我建议 2500 ms；如果你更在意「不放过刚恢复的账号」，可以给到 5000 ms（代价是最坏空窗翻倍）。
3. **要不要顺手给 `6004` 补一个独立的 code 分支**？现在它没有自己的分类，只因为上游同时回 429 才落进 `soft_rate`（`host-heartbeat-DS8vA9bT.js:4242-4258`）；如果某次 6004 带着非 429 状态回来，会被判成 `client`（不可重试、不换号、还写坏账号测量）。这条不在今晚的损失里，但同属这个池子的静默失败面。
