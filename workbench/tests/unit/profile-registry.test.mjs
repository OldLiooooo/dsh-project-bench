// #2：profile 级共享 BotProfile 存储 + 项目加载/覆盖 测试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { controlPlaneFor, loadBotProfiles } from '../../host/control-plane.js'
import { upsertGlobalBotProfile, readGlobalBotProfiles, globalBotProfilesPath, removeGlobalBotProfile } from '../../bots/profile-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function cap(domain = 'payment') { return [{ domain, taskTypes: ['implement'], tools: ['*'], maxRisk: 'standard' }] }

test('profile 级共享 BotProfile：全局加载、项目覆盖、不泄漏进项目 meta、全局增删', () => {
  const root = mkdtempSync(join(HERE, '.tmp-profreg-'))
  const profileDir = join(root, 'profile')
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'pr', projectName: 'pr', root })
  try {
    assert.equal(globalBotProfilesPath({ profileDir }), join(profileDir, 'bot-profiles.json'))
    upsertGlobalBotProfile({ id: 'g1', displayName: '全局支付', capabilities: cap() }, { profileDir })
    assert.equal(readGlobalBotProfiles({ profileDir }).length, 1)

    const plane = controlPlaneFor(db, { profileDir })
    assert.ok(plane.botRegistry.get('g1'), '全局 profile 应自动加载')
    let snap = plane.snapshot()
    assert.equal(snap.bots.find((b) => b.id === 'g1').source, 'global')

    // 项目级同 id 覆盖全局
    plane.registerBot({ id: 'g1', displayName: '项目支付', capabilities: cap('payment') })
    snap = plane.snapshot()
    assert.equal(snap.bots.find((b) => b.id === 'g1').displayName, '项目支付')
    assert.equal(snap.bots.find((b) => b.id === 'g1').source, 'project')
    // 项目 meta 只存项目 profile，不把全局复制进来
    assert.deepEqual(loadBotProfiles(db).map((p) => p.id), ['g1'])

    // 新增全局 g2，并验证删除后回退/注销
    plane.registerGlobalBot({ id: 'g2', displayName: '全局测试', capabilities: cap('qa') })
    assert.ok(readGlobalBotProfiles({ profileDir }).some((p) => p.id === 'g2'))
    assert.ok(plane.botRegistry.get('g2'))
    const r2 = plane.removeGlobalBot('g2')
    assert.equal(r2.removed, true)
    assert.equal(plane.botRegistry.get('g2'), undefined)
    // 删除 g1 的全局条目：项目级覆盖仍在
    removeGlobalBotProfile('g1', { profileDir })
    const r1 = plane.removeGlobalBot('g1')
    assert.equal(r1.bot && r1.bot.displayName, '项目支付', '删除全局后应回退到项目级 profile')
  } finally {
    try { db.close() } catch { /* */ }
    try { rmSync(root, { recursive: true, force: true }) } catch { /* */ }
  }
})
