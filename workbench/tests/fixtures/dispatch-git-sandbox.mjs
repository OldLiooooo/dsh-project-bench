// 测试夹具：在系统临时目录创建干净 Git 仓库作为“PM 主树”。默认写入会从它派生独立方向树；
// 所有派生树都放在同一 base 下，cleanup 一并回收，绝不把测试树建进本仓库。
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function createDispatchGitRepo(prefix = 'wb-dispatch-') {
  const base = mkdtempSync(join(tmpdir(), prefix))
  const root = join(base, 'repo')
  mkdirSync(root, { recursive: true })
  const git = (args, options = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
  git(['init', '-q'])
  git(['config', 'user.email', 'test@example.invalid'])
  git(['config', 'user.name', 'workbench-test'])
  git(['config', 'core.autocrlf', 'false'])
  writeFileSync(join(root, 'README.md'), 'dispatch fixture baseline\n', 'utf8')
  git(['add', '--', 'README.md'])
  git(['commit', '-qm', 'chore: fixture baseline'])
  return {
    base, root, git,
    cleanup() { try { rmSync(base, { recursive: true, force: true }) } catch { /* Windows 偶发句柄占用：临时目录由系统回收 */ } },
  }
}

export function headOf(root) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
