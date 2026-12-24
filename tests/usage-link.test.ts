// 本地进程通信只用隔离目录和合成响应，不能连接当前用户的运行中面板。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { connectUsage, serveUsage } from '../src/usage-link.ts'

test('reload removes only abandoned sockets and leaves a running instance and regular files alone', { skip: process.platform === 'win32' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, '.cache/orca-usage-v1')
  const abandoned = serveUsage(home, async () => ({}))
  await abandoned.ready
  const stale = path.join(dir, '0000000000.sock')
  fs.renameSync(path.join(dir, fs.readdirSync(dir)[0]), stale)
  abandoned.dispose()
  const ordinary = path.join(dir, '1111111111.sock')
  fs.writeFileSync(ordinary, 'keep')
  const old = serveUsage(home, async () => ({ ok: true, revision: 'old', dashboard: {} }))
  t.after(() => old.dispose())
  await old.ready
  const next = serveUsage(home, async () => ({ ok: true, revision: 'new', dashboard: {} }))
  t.after(() => next.dispose())
  await next.ready
  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.readFileSync(ordinary, 'utf8'), 'keep')
  next.dispose()
  assert.equal((await connectUsage(home, {}))?.revision, 'old')
  fs.chmodSync(dir, 0o755)
  await assert.rejects(connectUsage(home, {}), /权限/)
})

test('private usage link shares a committed view, never replays errors as standalone scans and closes cleanly', { skip: process.platform === 'win32' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  assert.equal(await connectUsage(home, {}), null)
  const server = serveUsage(home, async req => {
    if (req.action === 'refresh') throw new Error('private detail')
    return { ok: true, revision: 'demo', dashboard: { rows: '中'.repeat(50000) } }
  })
  t.after(() => server.dispose())
  await server.ready
  assert.equal(fs.statSync(path.join(home, '.cache/orca-usage-v1')).mode & 0o777, 0o700)
  assert.equal((await connectUsage(home, {}))?.revision, 'demo')
  await assert.rejects(connectUsage(home, { action: 'refresh' }), /共享查询失败/)
  server.dispose()
  assert.equal(await connectUsage(home, {}), null)
})
