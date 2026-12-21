// 生成 Bot 统一迁移的脱敏基线样本（P0 任务 01）。
// 这是用当前 schema 的临时测试库生成的合成样本，不读取、不复制任何真实项目数据。
// 用法：node workbench/tests/probes/capture-bot-baseline.mjs [--write]
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, '..', 'fixtures', 'bot-unification-baseline.v1.json')
const root = mkdtempSync(join(HERE, '.tmp-bot-baseline-'))
const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-baseline', projectName: '脱敏基线', root })
try {
  const at = '2026-12-20T00:00:00.000Z'
  db.db.prepare('INSERT INTO slices(id, project_id, type, key, title, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('slice-baseline-refund', db.projectId, 'workitem', 'refund', '退款', 'in_progress', at, at)

  const rows = [
    ['sess-baseline-pm', store.createSession(db, {
      kind: 'pm', role: 'PM', dshSessionId: 'dsh-baseline-pm',
      context: { source: 'project-workbench' },
    })],
    ['sess-baseline-bot', store.createSession(db, {
      kind: 'bot', name: 'Bot主会话-team-bot', role: 'bot-main', dshSessionId: 'dsh-baseline-bot',
      context: { botId: 'team-bot', botRole: 'main' },
    })],
    ['sess-baseline-task', store.createSession(db, {
      kind: 'task', name: '码农-refund-实现', role: '码农', sliceId: 'slice-baseline-refund',
      dshSessionId: 'dsh-baseline-task', context: { taskId: 'task-baseline' },
    })],
    ['sess-baseline-qa', store.createSession(db, {
      kind: 'qa', name: '验收-refund-复验', role: '测试', sliceId: 'slice-baseline-refund',
      dshSessionId: 'dsh-baseline-qa', context: { sliceId: 'slice-baseline-refund' },
    })],
  ]
  // 临时库内只把行 id/开始时间固定下来，使基线文件可重复生成；不触碰任何真实库。
  db.tx(() => {
    for (const [stableId, row] of rows) {
      db.db.prepare('UPDATE sessions SET id=?, started_at=? WHERE id=?').run(stableId, at, row.id)
    }
  })
  const raw = db.db.prepare(
    'SELECT id, project_id, name, kind, role, slice_id, dsh_session_id, status, started_at, ended_at, context_json FROM sessions ORDER BY started_at ASC, id ASC',
  ).all()
  const baseline = {
    format: 'bot-unification-baseline.v1',
    source: 'synthetic-sanitized',
    note: '仅用于迁移前后结构对照的合成样本；不含真实项目、聊天正文、凭据或个人数据。真实旧项目迁移须另行授权并在副本演练。',
    schemaVersion: 17,
    capturedAt: '2026-12-20T00:00:00.000Z',
    sessions: raw.map((row) => ({
      id: row.id, projectId: row.project_id, name: row.name, kind: row.kind, role: row.role,
      sliceId: row.slice_id, dshSessionId: row.dsh_session_id, status: row.status,
      startedAt: row.started_at, endedAt: row.ended_at, context: JSON.parse(row.context_json || '{}'),
    })),
  }
  const text = JSON.stringify(baseline, null, 2) + '\n'
  if (process.argv.includes('--write')) {
    mkdirSync(dirname(OUT), { recursive: true })
    writeFileSync(OUT, text, 'utf8')
    process.stdout.write('wrote ' + OUT + '\n')
  } else if (process.argv.includes('--check')) {
    let existing = ''
    try { existing = readFileSync(OUT, 'utf8') } catch { /* missing counts as drift */ }
    if (existing !== text) {
      process.stderr.write('baseline fixture drift; regenerate with --write\n')
      process.exitCode = 1
    } else {
      process.stdout.write('baseline fixture up-to-date\n')
    }
  } else {
    process.stdout.write(text)
  }
} finally {
  try { db.close() } catch { /* */ }
  try { rmSync(root, { recursive: true, force: true }) } catch { /* */ }
}
