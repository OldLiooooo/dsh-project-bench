// workbench/integrations/project-adapter.js
// ADR-0009 §4、§10（Evidence source_system / source_ref）、§12（机器生成的短任务包）
// 层：integrations — 项目侧适配器接口（如 Lumio 的 verify/checker/CLI）。
// 职责：把项目侧检查/验收命令的机器可读结果（JSON）转成 Evidence 采集输入；查询 Work Item / Handoff 事实。
// 边界：项目业务规则留在项目仓库；不把项目脚本复制成插件规则。

/** 把项目侧 JSON 检查结果解析为规范证据结果（不信任字段，逐项校验）。 */
export function parseProjectCheck(json) {
  if (!json || typeof json !== 'object') return null
  const ok = json.ok === true || json.passed === true || (typeof json.exitCode === 'number' && json.exitCode === 0)
  return {
    type: json.type || 'code-check',
    sourceSystem: json.source || 'project-cli',
    sourceRef: json.ref || json.command,
    command: json.command,
    exitCode: typeof json.exitCode === 'number' ? json.exitCode : (ok ? 0 : 1),
    outputHash: json.outputHash || json.hash,
    commitSha: json.commitSha || json.head,
    criterionIds: Array.isArray(json.criterionIds) ? json.criterionIds : [],
    environment: json.environment,
    passed: ok,
    durationMs: json.durationMs,
    raw: json.rawSummary ? String(json.rawSummary).slice(0, 2000) : undefined,
  }
}

/**
 * 创建项目适配器（命令执行由调用方注入 exec 函数，避免插件替项目跑固定命令）。
 * @param {object} deps { exec(cmd,opts) => {stdout,exitCode}, source? }
 */
export function createProjectAdapter(deps) {
  const exec = deps && deps.exec
  return {
    source: (deps && deps.source) || 'project-cli',
    /** 运行项目侧检查并把结果规范化（机器可读优先；非 JSON 如实标记未知）。 */
    async runCheck(command, options = {}) {
      if (typeof exec !== 'function') return { available: false, reason: 'no-exec' }
      const out = await exec(command, { cwd: options.cwd, timeoutMs: options.timeoutMs })
      let parsed = null
      try { parsed = JSON.parse(String(out.stdout || '')) } catch { /* 非 JSON */ }
      if (!parsed) {
        return { available: true, parsed: null, result: { type: 'code-check', sourceSystem: this.source, command, exitCode: out.exitCode, passed: false, validity: 'stale' }, reason: 'non-json-output' }
      }
      return { available: true, parsed, result: parseProjectCheck(parsed) }
    },
  }
}
