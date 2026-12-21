// workbench/memory/migrate-tobs.js
// ADR-0009 §13（Tobs 仅作模式参考，不采用其 Git 仓库为权威）、§17（一次性迁移）
// 层：memory — 单次迁移辅助。
// 职责：把旧 Tobs 数据（~/.dsh/botharness/bots/<id>/memory 的当前工作树文件）单向导入项目 SQLite：
//       SOUL.md/PERSONA.md → soul，MEMORY.md → core，其它文件 → notes/<路径>，作为 v1 版本。
// 边界：只读旧目录、只写本插件记忆表；不依赖 Tobs 运行时，不保留 Git 历史作为权威；
//       已存在条目默认跳过（避免覆盖用户的后续编辑）。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createMemoryStore } from './store.js'

/** 默认旧数据根目录（可用 options.home 覆盖）。 */
export function defaultTobsHome() {
  return join(homedir(), '.dsh', 'botharness', 'bots')
}

function walkFiles(root, base, out) {
  for (const name of readdirSync(base)) {
    const full = join(base, name)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      if (name === '.git' || name === '.botharness') continue
      walkFiles(root, full, out)
    } else if (stat.isFile()) {
      out.push({ full, rel: full.slice(root.length + 1).replace(/\\/g, '/') })
    }
  }
}

/**
 * 导入一个旧 Bot 记忆目录到项目库。
 * @param {ProjectDb} db
 * @param {object} options { botId, memoryDir, overwrite? }
 * @returns {{imported:Array, skipped:Array, errors:Array}}
 */
export function importBotMemory(db, options) {
  const botId = String(options.botId || '')
  const memoryDir = String(options.memoryDir || '')
  if (!botId || !memoryDir || !existsSync(memoryDir)) {
    return { imported: [], skipped: [], errors: [{ reason: '目录不存在或参数缺失', botId, memoryDir }] }
  }
  const store = createMemoryStore(db)
  const files = []
  walkFiles(memoryDir, memoryDir, files)
  const result = { imported: [], skipped: [], errors: [] }

  // 先处理保留文件（去重：SOUL 优先于 PERSONA）。
  const soul = files.find((f) => f.rel === 'SOUL.md') || files.find((f) => f.rel === 'PERSONA.md')
  const core = files.find((f) => f.rel === 'MEMORY.md')
  const targets = []
  if (soul) targets.push({ path: 'soul', file: soul })
  if (core) targets.push({ path: 'core', file: core })
  for (const file of files) {
    if (file === soul || file === core) continue
    // 跳过 Git/系统内部文件（.gitattributes 等），它们不是记忆内容。
    const base = file.rel.split('/').pop() || ''
    if (base.startsWith('.')) continue
    targets.push({ path: 'notes/' + file.rel, file })
  }

  for (const target of targets) {
    const existing = store.getEntry(botId, target.path)
    if (existing && !options.overwrite) {
      result.skipped.push({ path: target.path, reason: '已存在' })
      continue
    }
    try {
      const content = readFileSync(target.file.full, 'utf8')
      const written = store.write({
        botId,
        path: target.path,
        content,
        summary: '从 Tobs 记忆迁移（' + target.file.rel + '）',
        sources: ['tobs:' + target.file.rel],
        actorKind: 'system',
        actorId: 'migration',
        causeKind: 'migration',
        state: 'inferred',
      })
      result.imported.push({ path: target.path, version: written.version.version })
    } catch (error) {
      result.errors.push({ path: target.path, reason: String(error && error.message ? error.message : error) })
    }
  }
  return result
}

/** 列出旧目录下可导入的 Bot（读 .botharness/bot.json 的名字，失败则用目录名）。 */
export function listTobsBots(home) {
  const root = home || defaultTobsHome()
  if (!existsSync(root)) return []
  const bots = []
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    if (!statSync(dir).isDirectory()) continue
    let displayName = name
    try {
      const meta = JSON.parse(readFileSync(join(dir, 'memory', '.botharness', 'bot.json'), 'utf8'))
      if (meta && typeof meta.name === 'string') displayName = meta.name
    } catch { /* 无元数据用目录名 */ }
    bots.push({ id: name.replace(/^bot-/, ''), dir: join(dir, 'memory'), displayName })
  }
  return bots
}
