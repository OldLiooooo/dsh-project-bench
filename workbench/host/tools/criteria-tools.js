// 判据工具（ADR-0006 S1）：criteria_list / criteria_run / criteria_wait。
//
// 为什么这三个要单独成文件：它们的判据来源、失败码、权限都和执行器绑定，
// 混在 pm-tools/task-tools 里会让「谁能跑判据」变得不可读。
import { params, S, N, requireText, rootOf } from './spec-helpers.js'
import { fail } from '../db.js'
import * as criteriaApi from '../criteria.js'

function projectJsonOf(actor, deps) {
  const registry = deps && deps.registry
  if (!registry || typeof registry.projectJson !== 'function') return {}
  try { return registry.projectJson(rootOf(actor)) || {} } catch (error) { return {} }
}

function compactRun(run) {
  if (!run) return undefined
  return {
    runId: run.id,
    name: run.criteriaName,
    state: run.state,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    headSha: run.headSha,
    outputHash: run.outputHash,
    evidenceId: run.evidenceId,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    outputTail: run.outputTail,
  }
}

/** 判据清单：声明了什么、最近跑过什么。只读。 */
export const criteriaList = {
  name: 'criteria_list',
  description: '列出本项目声明的判据（project.json 的 criteria[]）与最近几次执行。一条也没声明时明确告诉你「没配」，而不是静默跳过。',
  parameters: params({
    limit: N('最近执行条数（默认 5，最大 20）'),
  }, []),
  actors: ['pm', 'task', 'qa'],
  execute: async function (args, _exec, actor, deps) {
    const declared = criteriaApi.listCriteria(projectJsonOf(actor, deps))
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20)
    const runs = criteriaApi.listCriteriaRuns(actor.db, { limit: limit }).map(compactRun)
    return {
      declared: declared,
      declaredCount: declared.length,
      runs: runs,
      note: declared.length === 0 ? '本项目还没有声明 criteria[]：PM 在 project.json 里加 [{name, argv}] 才能跑判据。' : undefined,
    }
  },
}

/**
 * 跑一次判据。退出码由 Host 子进程返回，模型不能自己填（ADR-0006 D1）。
 * 长判据（如 code 档 136-526 秒）建议 waitMs=0 立刻返回 runId，再用 criteria_wait 取结果。
 */
export const criteriaRun = {
  name: 'criteria_run',
  description: '按名字执行项目声明的判据（criteria[]），由 Host 真实起进程并记录退出码与输出 hash。运行期不能传 argv/cwd。',
  parameters: params({
    name: S('判据名（project.json criteria[].name）'),
    sliceId: S('把这次执行挂到哪个切片（可选，验收时通常给当前切片）'),
    taskId: S('挂到哪个任务（可选）'),
    waitMs: N('最多等多少毫秒（默认 0 = 立刻返回，用 criteria_wait 收结果）'),
  }, ['name']),
  actors: ['task', 'qa'],
  execute: async function (args, _exec, actor, deps) {
    criteriaApi.guardRunnerArgs(args)
    const started = await criteriaApi.startCriteriaRun({
      db: actor.db,
      root: rootOf(actor),
      projectJson: projectJsonOf(actor, deps),
      name: requireText(args.name, 'name'),
      sessionId: actor.dshSessionId,
      sliceId: args.sliceId || actor.sliceId,
      taskId: args.taskId,
      waitMs: args.waitMs,
    })
    return { run: compactRun(started.run), waited: Boolean(started.waited) }
  },
}

/** 等一次执行到终态（或等到超时，返回 stillRunning）。 */
export const criteriaWait = {
  name: 'criteria_wait',
  description: '等一次判据执行到终态。返回 state（ok/failed/timeout/error）、exitCode、输出尾段与 evidenceId。',
  parameters: params({
    runId: S('criteria_run 返回的 runId'),
    timeoutMs: N('最多等多少毫秒（默认 30000）'),
  }, ['runId']),
  actors: ['pm', 'task', 'qa'],
  execute: async function (args, _exec, actor) {
    const run = await criteriaApi.waitCriteriaRun(actor.db, requireText(args.runId, 'runId'), { timeoutMs: args.timeoutMs })
    return { run: compactRun(run), stillRunning: Boolean(run && run.stillRunning) }
  },
}

export function createCriteriaTools() {
  return [criteriaList, criteriaRun, criteriaWait]
}
