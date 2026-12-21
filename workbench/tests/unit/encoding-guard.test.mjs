// 编码守卫回归测试（v6.8）。
//
// 背景：PowerShell 文本 cmdlet 在 Windows 上会**静默**改坏仓库文件，本机实测四种形态：
//   ① `Set-Content -Encoding UTF8` 加 BOM
//   ② `Out-File` / `>` 默认写 UTF-16LE
//   ③ `Set-Content` 不带 -Encoding 按 ANSI(GBK) 写，中文不可逆损坏
//   ④ `Get-Content | Set-Content` 往返产生私用区字符 + BOM + CRLF
//
// 这里全部用**真实字节**做反例（不是模拟字符串），因为要挡的正是字节层面的污染。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  diagnoseEncoding, firstInvalidUtf8Offset, checkEncoding, listTextFiles, TEXT_EXTENSIONS,
} from '../../scripts/check-encoding.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function tmpEnv() {
  const root = mkdtempSync(join(HERE, '.tmp-enc-'))
  return {
    root,
    write(name, bytes) {
      const file = join(root, name)
      writeFileSync(file, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8'))
      return file
    },
    dispose() { try { rmSync(root, { recursive: true, force: true }) } catch {} },
  }
}

test('编码守卫①：UTF-8 BOM（Set-Content -Encoding UTF8）必须被拒', function () {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok":true}', 'utf8')])
  const problem = diagnoseEncoding(bytes)
  assert.ok(problem, '带 BOM 的 JSON 必须判违规')
  assert.equal(problem.code, 'BOM_UTF8')
  assert.match(problem.detail, /JSON\.parse/, '理由要点名真实后果')
})

test('编码守卫②：UTF-16LE（Out-File / > 默认）必须被拒', function () {
  // PowerShell 实测输出：FF FE 68 00 65 00 ...
  const bytes = Buffer.from([0xff, 0xfe, 0x68, 0x00, 0x65, 0x00, 0x6c, 0x00])
  const problem = diagnoseEncoding(bytes)
  assert.ok(problem)
  assert.equal(problem.code, 'BOM_UTF16LE')
  assert.match(problem.detail, /Out-File/, '理由要点名真实来源')
})

test('编码守卫③：ANSI/GBK（Set-Content 不带 -Encoding）必须被拒', function () {
  // 「中文内容」在 GBK 下的字节，实测 PowerShell Set-Content 的默认输出
  const bytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xda, 0xc8, 0xdd, 0x0d, 0x0a])
  const problem = diagnoseEncoding(bytes)
  assert.ok(problem, 'GBK 字节不是合法 UTF-8，必须判违规')
  assert.equal(problem.code, 'NOT_UTF8')
  assert.ok(firstInvalidUtf8Offset(bytes) >= 0, '必须能定位首个非法字节')
})

test('编码守卫④：Get-Content|Set-Content 往返的产物必须被拒（BOM 先命中）', function () {
  // 实测往返产物：EF BB BF + 私用区字符 + CRLF
  const bytes = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from([0xe7, 0xbb, 0x97, 0xee, 0x83, 0xbf, 0xe7, 0xab, 0xb4, 0x0d, 0x0a]),
  ])
  const problem = diagnoseEncoding(bytes)
  assert.ok(problem)
  assert.equal(problem.code, 'BOM_UTF8', '往返产物先撞 BOM 这一关')
})

test('编码守卫：合法 UTF-8（含中文、无 BOM）不得误报', function () {
  const clean = Buffer.from('# 中文文档\n\n正文。\n', 'utf8')
  assert.equal(diagnoseEncoding(clean), null)
  assert.equal(firstInvalidUtf8Offset(clean), -1)
  // 空文件、纯 ASCII、4 字节 emoji 也要放过（emoji 是 F0 9F ... 的合法 4 字节序列）
  assert.equal(diagnoseEncoding(Buffer.alloc(0)), null)
  assert.equal(diagnoseEncoding(Buffer.from('plain ascii\n', 'utf8')), null)
  assert.equal(diagnoseEncoding(Buffer.from('emoji 😀 结束\n', 'utf8')), null)
})

test('编码守卫：扫目录时能抓到真实坏文件，且不因目录里有坏文件而崩', function () {
  const fx = tmpEnv()
  try {
    fx.write('good.md', '# 正常中文\n')
    fx.write('bad-bom.json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}', 'utf8')]))
    fx.write('bad-utf16.txt', Buffer.from([0xff, 0xfe, 0x61, 0x00]))
    fx.write('bad-gbk.md', Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
    fx.write('ignored.bin', Buffer.from([0x00, 0x01, 0x02])) // 不在 TEXT_EXTENSIONS，不该被检查
    const result = checkEncoding({ root: fx.root })
    assert.equal(result.ok, false)
    const codes = result.violations.map((v) => v.code).sort()
    assert.deepEqual(codes, ['BOM_UTF16LE', 'BOM_UTF8', 'NOT_UTF8'], '三个坏文件各报一次，实际：' + JSON.stringify(result.violations))
    const files = result.violations.map((v) => v.file.split(/[\\/]/).pop()).sort()
    assert.deepEqual(files, ['bad-bom.json', 'bad-gbk.md', 'bad-utf16.txt'])
    assert.ok(!result.violations.some((v) => v.file.endsWith('.bin')), '非文本扩展名不检查')
  } finally {
    fx.dispose()
  }
})

test('编码守卫：干净目录必须 PASS（不能把正常仓库判红）', function () {
  const fx = tmpEnv()
  try {
    fx.write('a.md', '# 标题\n中文正文\n')
    fx.write('b.json', '{"中文":1}\n')
    fx.write('c.mjs', "export const x = '中文'\n")
    const result = checkEncoding({ root: fx.root })
    assert.equal(result.ok, true, '干净目录应 PASS，实际违规：' + JSON.stringify(result.violations))
    assert.equal(result.checked, 3)
  } finally {
    fx.dispose()
  }
})

test('编码守卫：扫描覆盖 docs/（历史上被 PS 改坏最多的地方）', function () {
  // 反向钉：SKIP_DIRS 里若有人顺手加了 docs，这条会红。
  // 注意：docs/ 在仓库根（不在 workbench/ 下）；这里扫仓库根，否则只会靠临时目录里的 docs 偶然通过。
  const files = listTextFiles(join(HERE, '..', '..', '..'), {})
  const rel = files.map((f) => f.replace(/\\/g, '/'))
  assert.ok(rel.some((f) => f.includes('/docs/')), 'docs/ 必须在扫描范围内')
  assert.ok(rel.some((f) => f.endsWith('.md')), 'markdown 必须被扫描')
  // 产物/依赖目录必须排除，否则 CI 会去扫 node_modules
  assert.ok(!rel.some((f) => f.includes('/node_modules/')), 'node_modules 必须排除')
  assert.ok(!rel.some((f) => f.includes('/.runtime/')), '.runtime 必须排除')
  assert.ok(TEXT_EXTENSIONS.includes('.ps1'), 'PowerShell 脚本本身也要查（它可能被写成 UTF-16）')
})
