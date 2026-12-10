// 会话速率计量（2026-12-10）：RPM/TPM 的口径必须可复核，且面板真能拿到。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProjectDb } from '../../host/db.js'
import * as store from '../../host/store.js'
import { buildSnapshot } from '../../host/snapshot.js'
import { recordTurn, ratesOf, ratesSnapshot, resetMeter, aggregateByChannel, channelOfProvider, channelMeta, METER_WINDOW_MS } from '../../host/usage-meter.js'

const HERE = dirname(fileURLToPath(import.meta.url))

function env() {
  const root = mkdtempSync(join(HERE, '.tmp-meter-'))
  const db = new ProjectDb(join(root, '.project', 'project.db'), { projectId: 'proj-meter', projectName: 'meter', root })
  return { root, db, dispose() { try { db.close() } catch (e) {} try { rmSync(root, { recursive: true, force: true }) } catch (e) {} } }
}

test('meter：60 秒窗口内算 RPM/TPM，窗口外的样本不计', function () {
  resetMeter()
  const now = Date.parse('2026-12-10T06:20:00.000Z')
  recordTurn('dsh-a', { inputTokens: 1000, cacheReadTokens: 500, outputTokens: 100 }, now - 50_000)
  recordTurn('dsh-a', { inputTokens: 200, outputTokens: 50 }, now - 10_000)
  recordTurn('dsh-a', { inputTokens: 9999 }, now - 120_000) // 窗口外
  const rate = ratesOf('dsh-a', now)
  assert.equal(rate.rpm, 2, '只有窗口内的两条算 RPM')
  assert.equal(rate.tpm, 1600 + 250, 'TPM = 输入+缓存+输出 之和')
  assert.equal(ratesOf('dsh-missing', now).rpm, 0, '没有样本就是 0，不抛错')
  assert.equal(ratesOf('dsh-missing', now).tpm, 0)
  resetMeter()
})

test('meter：同一会话可累积，快照按 dshSessionId 给出', function () {
  resetMeter()
  const now = Date.now()
  recordTurn('dsh-b', { outputTokens: 30 }, now - 5_000)
  recordTurn('dsh-c', { outputTokens: 70 }, now - 5_000)
  const snap = ratesSnapshot(now)
  assert.equal(snap['dsh-b'].rpm, 1)
  assert.equal(snap['dsh-b'].tpm, 30)
  assert.equal(snap['dsh-c'].tpm, 70)
  resetMeter()
})

test('snapshot：sessionUsage 带模型与速率，只列活会话', function () {
  const fx = env()
  try {
    const slice = store.createSlice(fx.db, { key: 'meter', title: '计量' })
    const live = store.createSession(fx.db, { kind: 'task', name: '码农-meter-实现', role: '码农', sliceId: slice.id, dshSessionId: 'dsh-live-1', provider: 'deepseek', model: 'deepseek-v4-1-flash' })
    const ended = store.createSession(fx.db, { kind: 'task', name: '发布-meter-收尾', role: '发布', sliceId: slice.id, dshSessionId: 'dsh-ended-1', provider: 'deepseek', model: 'x' })
    store.endSession(fx.db, { id: ended.id, status: 'done' })
    resetMeter()
    recordTurn('dsh-live-1', { inputTokens: 100, outputTokens: 20 })
    const snap = buildSnapshot(fx.db, { root: fx.root })
    const rows = snap.sessionUsage
    assert.ok(Array.isArray(rows), 'snapshot.sessionUsage 必须是数组')
    assert.equal(rows.length, 1, '只列 active 且有 dshSessionId 的会话')
    assert.equal(rows[0].provider, 'deepseek')
    assert.equal(rows[0].model, 'deepseek-v4-1-flash')
    assert.equal(rows[0].rpm, 1)
    assert.equal(rows[0].tpm, 120)
    assert.equal(snap.usageWindowSeconds, Math.round(METER_WINDOW_MS / 1000))
  } finally { fx.dispose(); resetMeter() }
})

test('渠道归并：wkb / wkb-g / ark / ds-a 各自聚合，未知 provider 原样保留', function () {
  const rows = [
    { provider: 'workbuddy', model: 'hy4flash-free', rpm: 4, tpm: 2000 },
    { provider: 'workbuddy', model: 'deepseek-v4.1-flash', rpm: 8, tpm: 6400 },
    { provider: 'workbuddy-global', model: 'hy4flash-free', rpm: 1, tpm: 500 },
    { provider: 'volcengine', model: 'deepseek-v4-1-flash-261017', rpm: 12, tpm: 8400 },
    { provider: 'deepseek-account', model: 'deepseek-flash', rpm: 5, tpm: 3000 },
    { provider: 'some-new-provider', rpm: 2, tpm: 100 },
    { provider: null, rpm: 0, tpm: 0 },
  ]
  const result = aggregateByChannel(rows)
  const byCode = {}
  for (const channel of result.channels) byCode[channel.code] = channel
  assert.equal(byCode['wkb'].sessions, 2, '两个 workbuddy 会话并成一条渠道')
  assert.equal(byCode['wkb'].rpm, 12)
  assert.equal(byCode['wkb'].tpm, 8400)
  assert.equal(byCode['wkb'].models.length, 2, '渠道下挂多个模型')
  assert.equal(byCode['wkb-g'].sessions, 1)
  assert.equal(byCode['ark'].sessions, 1, 'volcengine 显示成 ark')
  assert.equal(byCode['ark'].label, '火山方舟')
  assert.equal(byCode['ds-a'].rpm, 5)
  assert.equal(byCode['some-new-provider'].sessions, 1, '未知 provider 不合并、不丢')
  assert.equal(byCode['?'].sessions, 1, '没有 provider 的会话归到未知渠道')
  assert.equal(result.totals.sessions, 7)
  assert.equal(result.totals.rpm, 32)
  // 排序：会话多的渠道在前（用户先看最忙的那条）
  assert.equal(result.channels[0].code, 'wkb')
})

test('渠道上限：配置了就带上，超了能被判出来；没配置就是 null', function () {
  const rows = [
    { provider: 'workbuddy', rpm: 70, tpm: 90000 },
    { provider: 'volcengine', rpm: 3, tpm: 100 },
  ]
  const result = aggregateByChannel(rows, function (id) {
    return id === 'workbuddy' ? { rpm: 60, tpm: 200000 } : undefined
  })
  const wkb = result.channels.find((c) => c.code === 'wkb')
  assert.deepEqual(wkb.limit, { rpm: 60, tpm: 200000 })
  assert.ok(wkb.rpm > wkb.limit.rpm, '70 已经超了 60')
  const ark = result.channels.find((c) => c.code === 'ark')
  assert.equal(ark.limit, null, '没配置上限就不假装知道')
})

