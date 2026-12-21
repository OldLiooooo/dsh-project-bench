// workbench/bots/profile-store.js
// ADR-0009 §23.1 / v3：BotProfile 的 profile 级共享来源（DSH 级 Registry 未提供官方 API 前的落地）。
// 位置：$DSH_HOME/storages/project-workbench/bot-profiles.json（跨项目共享；agent 物理不可写）。
// 语义：全局 profile 先加载，项目级 profile_meta['bots.profiles'] 同 id 覆盖全局（项目可覆盖/禁用）。

import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** $DSH_HOME：优先环境变量，其次 ~/.dsh（与 DSH 自身一致）。 */
export function resolveDshHome(options = {}) {
  const explicit = options.dshHome || process.env.DSH_HOME
  if (explicit && String(explicit).trim() !== '') return String(explicit).trim()
  try { return join(homedir(), '.dsh') } catch { return join(process.cwd(), '.dsh') }
}

/** 共享 BotProfile 文件路径。options.dshHome / options.profileDir 可注入（测试用）。 */
export function globalBotProfilesPath(options = {}) {
  if (options.profileDir) return join(String(options.profileDir), 'bot-profiles.json')
  return join(resolveDshHome(options), 'storages', 'project-workbench', 'bot-profiles.json')
}

/** 读取全局 BotProfile 列表；文件不存在/损坏返回 []（不阻断项目加载）。 */
export function readGlobalBotProfiles(options = {}) {
  try {
    const text = readFileSync(globalBotProfilesPath(options), 'utf8')
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.filter((p) => p && typeof p === 'object' && p.id) : []
  } catch {
    return []
  }
}

/** 写入全局 BotProfile 列表（先写临时文件再原子替换）。 */
export function writeGlobalBotProfiles(list, options = {}) {
  const profiles = Array.isArray(list) ? list.filter((p) => p && typeof p === 'object' && p.id) : []
  const file = globalBotProfilesPath(options)
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now().toString(36)
    const body = JSON.stringify(profiles, null, 2) + '\n'
    writeFileSync(tmp, body, 'utf8')
    try {
      renameSync(tmp, file)
    } catch {
      // Windows 上目标文件被杀毒/索引器短暂占用时 rename 可能 EPERM：退回直接覆盖写。
      writeFileSync(file, body, 'utf8')
      try { unlinkSync(tmp) } catch { /* 清理临时文件失败可忽略 */ }
    }
  } catch (error) {
    throw new Error('写入全局 BotProfile 失败：' + String(error && error.message ? error.message : error))
  }
  return profiles
}

/** 新增/更新一条全局 BotProfile（按 id 覆盖），返回最新列表。 */
export function upsertGlobalBotProfile(profile, options = {}) {
  if (!profile || !profile.id) throw new Error('BotProfile 需要 id')
  const list = readGlobalBotProfiles(options)
  const idx = list.findIndex((p) => p.id === profile.id)
  const clean = { ...profile }
  if (idx >= 0) list[idx] = clean
  else list.push(clean)
  return writeGlobalBotProfiles(list, options)
}

/** 删除一条全局 BotProfile，返回 { removed, profiles }。 */
export function removeGlobalBotProfile(id, options = {}) {
  const list = readGlobalBotProfiles(options)
  const next = list.filter((p) => p.id !== id)
  const removed = next.length !== list.length
  if (removed) writeGlobalBotProfiles(next, options)
  return { removed, profiles: next }
}
