// S5 单元测试：Tobs 旧记忆单向迁移（ADR-0009 §13 / §17）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import { importBotMemory } from '../../memory/migrate-tobs.js'
import { createMemoryStore } from '../../memory/store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
test('迁移：SOUL→soul、MEMORY→core、其它→notes/，幂等跳过已存在', () => {
  const root = mkdtempSync(join(HERE, '.tmp-migm-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-mig', projectName: '迁移', root })
  const memDir = join(root, 'memory')
  mkdirSync(join(memDir, '.botharness'), { recursive: true })
  mkdirSync(join(memDir, 'sub'), { recursive: true })
  writeFileSync(join(memDir, 'SOUL.md'), '# Soul\n你是支付专家', 'utf8')
  writeFileSync(join(memDir, 'MEMORY.md'), '# Core\n见 notes/alipay', 'utf8')
  writeFileSync(join(memDir, 'alipay.md'), '资金守恒要点', 'utf8')
  writeFileSync(join(memDir, 'sub', 'deep.md'), '深层经验', 'utf8')
  writeFileSync(join(memDir, '.botharness', 'bot.json'), '{"name":"测试Bot"}', 'utf8')
  try {
    const r1 = importBotMemory(db, { botId: 'botA', memoryDir: memDir })
    assert.equal(r1.errors.length, 0)
    assert.equal(r1.imported.length, 4)
    const store = createMemoryStore(db)
    assert.ok(store.readVersion('botA', 'soul').content.includes('支付专家'))
    assert.ok(store.readVersion('botA', 'core').content.includes('notes/alipay'))
    assert.ok(store.readVersion('botA', 'notes/alipay.md').content.includes('资金守恒'))
    assert.ok(store.readVersion('botA', 'notes/sub/deep.md').content.includes('深层经验'))
    // 再次迁移：跳过，不覆盖
    const r2 = importBotMemory(db, { botId: 'botA', memoryDir: memDir })
    assert.equal(r2.imported.length, 0)
    assert.equal(r2.skipped.length, 4)
  } finally { try { db.close() } catch { /* closed */ } try { rmSync(root, { recursive: true, force: true }) } catch { /* best */ } }
})
