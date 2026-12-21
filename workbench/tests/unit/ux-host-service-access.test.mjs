// 真实 Cordis 插件 ctx 只允许读取 inject 注册的服务；可选宿主能力必须通过 ctx.get。
import test from 'node:test'
import assert from 'node:assert/strict'
import { hostSupportsChildCwd } from '../../host/unified-dispatch.js'

test('协议 host: 真实 ctx 风格代理下通过 ctx.get 检测 workingDirectory，不因未 inject 属性抛错', () => {
  const services = {
    subagents: { startActivation: async () => ({}) },
    workingDirectory: { get: () => 'C:/isolated/worktree' },
    agents: { get: () => undefined },
  }
  const ctx = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'get') return (name) => services[name]
      throw new Error('cannot get property "' + String(prop) + '" without inject')
    },
  })
  assert.equal(hostSupportsChildCwd(ctx, { ctx }), true, '有 WorkingDirectory 投影必须判为支持子会话 cwd')
  assert.equal(hostSupportsChildCwd(new Proxy({}, { get(_t, prop) { if (prop === 'get') return () => ({ stop: () => {} }); throw new Error('without inject') } }), {}), false, '无体现能力时保守拒绝')
  const unitDouble = { subagents: { startActivation: async () => ({}) } }
  assert.equal(hostSupportsChildCwd(unitDouble, { ctx: unitDouble }), true, '既有纯单元替身兼容')
  assert.equal(hostSupportsChildCwd(unitDouble, { ctx: unitDouble, hostSupportsChildCwd: false }), false, '显式不支持优先')
})
