// Orca 与本机外部控制台进程之间的单请求 Unix socket。不开放 TCP，也不持久化用量。
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import type { InsightsRequest } from './insights.ts'

const timeout = 20_000
const maxRequest = 262_144

/** 只接受当前用户拥有的私有目录，拒绝符号链接和过宽的权限。 */
function privateDirectory(home: string, create: boolean) {
  const dir = path.join(home, '.cache', 'orca-usage-v1')
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return null
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error('用量通信目录权限不符合要求')
  }
  return dir
}

/** 只枚举本协议创建的套接字，文件和软链接不参与连接或清理。 */
function ownedEndpoints(dir: string) {
  return fs.readdirSync(dir).filter(name => /^[a-f0-9]{10}\.sock$/.test(name))
    .flatMap(name => {
      const file = path.join(dir, name)
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      return stat?.isSocket() && stat.uid === process.getuid?.() ? [{ file, stat }] : []
    })
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
}

/** 热重载强停可能留下旧路径。仅在明确拒绝连接且 inode 仍一致时清理，超时不处理。 */
async function pruneAbandoned(file: string, stat: fs.Stats) {
  await new Promise<void>(resolve => {
    const probe = net.createConnection(file)
    probe.setTimeout(500, () => probe.destroy())
    probe.once('connect', () => probe.destroy())
    probe.once('close', () => resolve())
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNREFUSED') return
      try {
        const current = fs.lstatSync(file)
        if (current.isSocket() && current.uid === stat.uid && current.dev === stat.dev && current.ino === stat.ino) {
          fs.unlinkSync(file)
        }
      } catch {
        // 其他实例可能已清理，不影响新端点。
      }
    })
  })
}

/** 热加载时使用独立的套接字路径，旧实例退出时只能清理自己的监听器。 */
export function serveUsage(home: string, query: (req: InsightsRequest) => Promise<object>) {
  const dir = privateDirectory(home, true)!
  const endpoint = path.join(dir, randomBytes(5).toString('hex') + '.sock')
  if (Buffer.byteLength(endpoint) >= 104) throw new Error('用量通信路径过长')
  const previous = ownedEndpoints(dir)
  const connections = new Set<net.Socket>()
  let stopped = false
  const server = net.createServer(socket => {
    if (stopped) return socket.destroy()
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(timeout, () => socket.destroy())
    let input = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      input += chunk
      if (Buffer.byteLength(input) > maxRequest) return socket.destroy()
      if (!input.includes('\n')) return
      socket.pause()
      const fail = () => socket.end('{"ok":false}')
      try {
        const req = JSON.parse(input)
        if (!req || !['refresh', 'query'].includes(req.action)) return fail()
        void query(req).then(answer => {
          if (!socket.destroyed) socket.end(JSON.stringify(answer))
        }).catch(fail)
      } catch {
        fail()
      }
    })
  })
  server.maxConnections = 8
  const ready = new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(endpoint, () => {
      if (stopped) server.close()
      void Promise.allSettled(previous.map(({ file, stat }) => pruneAbandoned(file, stat))).then(() => resolve())
    })
  })
  return {
    ready,
    dispose() {
      stopped = true
      if (server.listening) server.close()
      for (const connection of connections) connection.destroy()
    }
  }
}

/** 仅连接前确认端点不存在时允许回退。已发出的刷新不能因超时、断线或服务端失败被再次执行。 */
function exchange(endpoint: string, request: InsightsRequest): Promise<Record<string, unknown> | null> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint)
    let connected = false
    let output = ''
    const fail = () => {
      socket.destroy()
      reject(new Error('Orca 共享查询失败，请稍后重试'))
    }
    socket.setTimeout(timeout, fail)
    socket.setEncoding('utf8')
    socket.once('connect', () => {
      connected = true
      socket.write(JSON.stringify({ ...request, action: request.action === 'refresh' ? 'refresh' : 'query' }) + '\n')
    })
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (!connected && (err.code === 'ECONNREFUSED' || err.code === 'ENOENT')) resolve(null)
      else fail()
    })
    socket.on('data', chunk => {
      output += chunk
      if (output.length > 64 * 1024 * 1024) fail()
    })
    socket.once('end', () => {
      try {
        const answer = JSON.parse(output)
        if (answer?.ok !== true || !answer.dashboard || !answer.revision) return fail()
        resolve(answer)
      } catch {
        fail()
      }
    })
  })
}

/** 每次查询重新发现最新活跃 Worker，支持热加载和独立网页运行后重新接入。 */
export async function connectUsage(home: string, req: InsightsRequest) {
  if (process.platform === 'win32') return null
  const dir = privateDirectory(home, false)
  if (!dir) return null
  for (const endpoint of ownedEndpoints(dir)) {
    const answer = await exchange(endpoint.file, req)
    if (answer) return answer
  }
  return null
}
