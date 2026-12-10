/**
 * SiYuan for Dopame OS.
 *
 * The SiYuan kernel is a Go program. This thin Bun backend unpacks it into the
 * app data directory, starts it on a loopback port, and reverse-proxies HTTP
 * and WebSocket traffic to it. The kernel never listens on a public interface:
 * it binds 127.0.0.1 because networkServe stays false.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { createGunzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

// The build bundles this file into a single backend script with runtime/ next
// to it, not at the source tree: start from the bundle, walk up to the
// directory that holds runtime/, then read data the same way.
function findRoot(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'runtime', 'site.tar.gz'))) return dir
    if (dirname(dir) === dir) return start
  }
}
const APP_ROOT = findRoot(dirname(fileURLToPath(import.meta.url)))
const RUNTIME = join(APP_ROOT, 'runtime')
// Resolve once so a relative ACDE_APP_DATA keeps working after the kernel is
// spawned with cwd set to the site directory.
const DATA = resolve(process.env.ACDE_APP_DATA || join(APP_ROOT, 'data'))
const SITE = join(DATA, 'site')
const KERNEL = join(DATA, 'bin', 'siyuan-kernel')
const WORKSPACE = join(DATA, 'workspace')
const HOME = join(DATA, 'home')
const LISTEN_PORT = Number(process.env.PORT || 3000)

type Phase = 'starting' | 'ready' | 'failed'
let phase: Phase = 'starting'
let lastError = ''
let kernelPort = 0
let child: ChildProcess | null = null
let stopping = false
let restarts = 0
let bootedAt = Date.now()
let bootStage = '准备运行环境'
let kernelBooted = false

function log(message: string) {
  console.log(`[siyuan] ${message}`)
  try {
    appendFileSync(join(tmpdir(), 'siyuan-backend.log'), `${new Date().toISOString()} ${message}\n`)
  } catch {
    /* diagnostics must never break the app */
  }
}

async function ensureDirs() {
  for (const dir of [DATA, SITE, WORKSPACE, HOME, dirname(KERNEL)]) {
    mkdirSync(dir, { recursive: true })
  }
}

async function extractSite() {
  const stage = join(SITE, 'stage')
  if (existsSync(join(stage, 'build', 'desktop', 'index.html'))) return

  const archive = join(RUNTIME, 'site.tar.gz')
  if (!existsSync(archive)) throw new Error(`缺少站点资源：${archive}`)
  log('解压网页资源（首次启动）…')
  const result = await new Promise<number>((resolve) => {
    const proc = spawn('tar', ['-xzf', archive, '-C', SITE], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    proc.stderr?.on('data', (chunk) => (stderr += String(chunk)))
    proc.on('error', (error) => {
      lastError = `tar 启动失败：${error.message}`
      resolve(1)
    })
    proc.on('exit', (code) => {
      if (code) lastError = `解压失败（${code}）：${stderr.slice(-400)}`
      resolve(code ?? 1)
    })
  })
  if (result !== 0) throw new Error(lastError || '解压网页资源失败')
}

async function ensureKernel() {
  const gz = join(RUNTIME, 'kernel.gz')
  // The unpacked kernel is ~171 MB; anything markedly smaller is a torn file.
  if (existsSync(KERNEL) && statSync(KERNEL).size > 150 * 1024 * 1024) {
    chmodSync(KERNEL, 0o755)
    return
  }
  if (!existsSync(gz)) throw new Error(`缺少内核：${gz}`)
  log('解压思源内核（首次启动，约 171 MB）…')
  if (existsSync(KERNEL)) unlinkSync(KERNEL)
  const input = Bun.file(gz).stream()
  await pipeline(Readable.fromWeb(input as any), createGunzip(), createWriteStream(KERNEL))
  chmodSync(KERNEL, 0o755)
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    const done = (free: boolean) => {
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(400)
    socket.once('connect', () => done(false))
    socket.once('timeout', () => done(true))
    socket.once('error', () => done(true))
  })
}

// acdev's preload turns listen() into a Unix socket, so ask for a port and
// close it is not an option: a closed port refuses the connection instead.
async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const port = 20000 + Math.floor(Math.random() * 30000)
    if (await portIsFree(port)) return port
  }
  const fallback = 30000 + (process.pid % 20000)
  if (await portIsFree(fallback)) return fallback
  throw new Error('找不到空闲端口')
}

function kernelGet(port: number, path: string, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { host: `127.0.0.1:${port}` }, timeout: timeoutMs },
      (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode || 0))
        response.on('error', reject)
      },
    )
    request.on('timeout', () => request.destroy(new Error('探测超时')))
    request.on('error', reject)
    request.end()
  })
}

async function waitForKernel(timeoutMs = 180_000) {
  const started = Date.now()
  const deadline = Date.now() + timeoutMs
  let attempts = 0
  let lastStatus = ''
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`思源内核已退出（code ${child.exitCode}）`)
    }
    attempts += 1
    try {
      const status = await kernelGet(kernelPort, '/stage/build/desktop/')
      lastStatus = `HTTP ${status}`
      if (status > 0 && status < 500 && (kernelBooted || (await bootProgress()) >= 100)) return
    } catch (error: any) {
      lastStatus = String(error?.message || error)
    }
    if (attempts === 1 || attempts % 10 === 0) {
      log(`等待内核第 ${attempts} 次探测（${Date.now() - started} ms，端口 ${kernelPort}）：${lastStatus}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  throw new Error(`思源内核启动超时（${attempts} 次探测，最后一次：${lastStatus}）`)
}

// /api/system/bootProgress is what the upstream front end waits for; a 200
// from the HTTP server comes earlier, while the index is still loading.
async function bootProgress(): Promise<number> {
  try {
    const data = await kernelPost('/api/system/bootProgress', {}, apiToken())
    return Number(data?.progress ?? 0)
  } catch {
    return 0
  }
}

async function startKernel() {
  kernelPort = await freePort()
  kernelBooted = false
  log(`启动内核，端口 127.0.0.1:${kernelPort}`)
  child = spawn(
    KERNEL,
    [
      'serve',
      '--wd',
      SITE,
      '--workspace',
      WORKSPACE,
      '--port',
      String(kernelPort),
      '--lang',
      'zh-CN',
      '--fixed-port=false',
    ],
    {
      cwd: SITE,
      env: {
        ...process.env,
        HOME,
        XDG_CONFIG_HOME: join(HOME, '.config'),
        XDG_DATA_HOME: join(HOME, '.local', 'share'),
        TZ: process.env.TZ || 'Asia/Shanghai',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  log(`内核进程已创建，pid=${child.pid ?? '—'}，二进制=${KERNEL}`)
  child.on('error', (error) => {
    phase = 'failed'
    lastError = `无法启动内核进程：${error.message}`
    log(lastError)
  })
  const relay = (chunk: unknown, target: NodeJS.WriteStream) => {
    const text = String(chunk)
    target.write(`[kernel] ${text}`)
    if (text.includes('kernel booted')) kernelBooted = true
    // SiYuan logs the port it really bound; it differs from the requested one
    // when that port was taken (--fixed-port=false).
    const reported = /http server \[127\.0\.0\.1:(\d+)\]/.exec(text)
    if (reported && Number(reported[1]) && Number(reported[1]) !== kernelPort) {
      log(`内核实际监听端口 ${reported[1]}，改用它继续探测`)
      kernelPort = Number(reported[1])
    }
  }
  child.stdout?.on('data', (chunk) => relay(chunk, process.stdout))
  child.stderr?.on('data', (chunk) => relay(chunk, process.stderr))
  child.on('exit', (code, signal) => {
    if (stopping) return
    if (restarts < 5) {
      restarts += 1
      phase = 'starting'
      lastError = `内核意外退出（code=${code ?? '-'}），正在第 ${restarts} 次自动重启…`
      log(lastError)
      setTimeout(() => {
        startKernel().catch((error) => {
          phase = 'failed'
          lastError = String(error?.message || error)
        })
      }, 2000)
      return
    }
    phase = 'failed'
    lastError = `思源内核连续退出（code=${code ?? '-'}, signal=${signal ?? '-'}）`
    log(lastError)
  })
  const started = Date.now()
  await waitForKernel()
  await quietBrowserWarning()
  phase = 'ready'
  restarts = 0
  bootedAt = Date.now()
  log(`内核就绪（启动耗时 ${Date.now() - started} ms）`)
}

// SiYuan checks for Chrome and shows a red "use Chrome" toast in any other
// engine. The bundled runtime's engine is not Chrome, but the app works, so
// turn that notification off the same way the settings switch does.
async function quietBrowserWarning() {
  try {
    const current = await kernelApi('/api/system/getConf')
    const appearance = current?.conf?.appearance
    if (!appearance || appearance.notifications?.browserCompatibility === false) return
    appearance.notifications = { ...(appearance.notifications || {}), browserCompatibility: false }
    await kernelApi('/api/setting/setAppearance', appearance)
    log('已关闭“仅支持 Chrome”提示')
  } catch (error: any) {
    log(`未能关闭浏览器提示（不影响使用）：${error?.message || error}`)
  }
}

function apiToken(): string {
  try {
    const conf = JSON.parse(readFileSync(join(WORKSPACE, 'conf', 'conf.json'), 'utf8'))
    return String(conf?.api?.token || '')
  } catch {
    return ''
  }
}

function kernelPost(path: string, payload: unknown, token: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload ?? {}))
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: kernelPort,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(body.length),
          ...(token ? { authorization: `Token ${token}` } : {}),
        },
        timeout: 30_000,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () => {
          const status = response.statusCode || 0
          if (status < 200 || status >= 300) {
            reject(new Error(`kernel ${path} -> ${status}`))
            return
          }
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (json?.code !== 0) reject(new Error(json?.msg || `kernel ${path} failed`))
            else resolve(json.data)
          } catch (error: any) {
            reject(new Error(`kernel ${path} 返回了非 JSON 内容：${error?.message || error}`))
          }
        })
        response.on('error', reject)
      },
    )
    request.on('timeout', () => request.destroy(new Error(`kernel ${path} 超时`)))
    request.on('error', reject)
    request.end(body)
  })
}

async function kernelApi(path: string, payload: unknown = {}) {
  return kernelPost(path, payload, apiToken())
}

async function defaultNotebook(name?: string): Promise<string> {
  const data = await kernelApi('/api/notebook/lsNotebooks')
  const notebooks = (data?.notebooks || []).filter((item: any) => !item.closed)
  if (!notebooks.length) {
    // A brand-new workspace has no notebook until the front end creates the
    // welcome one; an action called before that should still work.
    const created = await kernelApi('/api/notebook/createNotebook', { name: '默认笔记本' })
    const id = created?.notebook?.id
    if (!id) throw new Error('创建默认笔记本失败')
    await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
    log(`没有可用笔记本，已创建默认笔记本 ${id}`)
    return id
  }
  if (name) {
    const matched = notebooks.find((item: any) => item.name === name)
    if (matched) return matched.id
    // The assistant names a notebook in natural language ("在会议笔记本里写
    // 一篇"), so a missing name creates it instead of failing the whole call.
    const created = await kernelApi('/api/notebook/createNotebook', { name })
    const id = created?.notebook?.id
    if (!id) throw new Error(`创建笔记本失败：${name}`)
    await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
    log(`笔记本 ${name} 不存在，已创建 ${id}`)
    return id
  }
  return notebooks[0].id
}

async function resolveDocId(path: string): Promise<string> {
  const clean = path.startsWith('/') ? path : `/${path}`
  const stmt = `select id from blocks where type='d' and hpath='${clean.replace(/'/g, "''")}' order by updated desc limit 1`
  // A document created through the API can take a moment to appear in the
  // index, so allow the caller's next action to retry briefly.
  await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const rows = await kernelApi('/api/query/sql', { stmt })
    if (Array.isArray(rows) && rows.length) return rows[0].id
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`找不到文档：${path}`)
}

async function runAction(name: string, args: any) {
  if (name === 'create_page') {
    const path = String(args?.path || `/未命名-${Date.now()}`)
    const markdown = String(args?.markdown || '')
    const notebookName = args?.notebook ? String(args.notebook) : undefined
    let lastError: any = null
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        const notebook = await defaultNotebook(notebookName)
        const id = await kernelApi('/api/filetree/createDocWithMd', { notebook, path, markdown })
        await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
        return { id, path, notebook }
      } catch (error: any) {
        lastError = error
        const message = String(error?.message || error)
        // A notebook created a moment ago is not in the kernel's metadata yet.
        if (!/metadata|not ready|笔记本|notebook/i.test(message)) throw error
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
    throw lastError || new Error('创建文档失败')
  }
  if (name === 'append_block') {
    const id = await resolveDocId(String(args?.path || ''))
    const markdown = String(args?.markdown || '')
    const result = await kernelApi('/api/block/appendBlock', { dataType: 'markdown', data: markdown, parentID: id })
    await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
    const blockId = result?.[0]?.doOperations?.[0]?.id || null
    return { id, blockId }
  }
  if (name === 'search_notes') {
    const query = String(args?.query || '')
    const limit = Math.min(Number(args?.limit) || 10, 50)
    const request = {
      query,
      method: 0,
      types: {
        document: true,
        heading: true,
        paragraph: true,
        list: true,
        listItem: true,
        codeBlock: true,
        blockquote: true,
        table: true,
        mathBlock: true,
        customBlock: true,
      },
      subTypes: {
        heading: { h1: true, h2: true, h3: true, h4: true, h5: true, h6: true },
        list: { o: true, t: true, u: true },
        listItem: { o: true, t: true, u: true },
      },
      paths: [],
      groupBy: 0,
      orderBy: 0,
      page: 1,
      pageSize: Math.max(limit, 32),
      searchHPath: true,
    }
    let data: any = null
    await kernelApi('/api/sqlite/flushTransaction').catch(() => undefined)
    for (let attempt = 0; attempt < 10; attempt += 1) {
      data = await kernelApi('/api/search/fullTextSearchBlock', request)
      if ((data?.blocks || []).length || !query) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const blocks = (data?.blocks || []).slice(0, limit).map((block: any) => ({
      id: block.id,
      content: String(block.content || '').replace(/<[^>]+>/g, ''),
      path: block.hPath,
    }))
    return { count: data?.matchedBlockCount ?? blocks.length, blocks }
  }
  if (name === 'list_backlinks') {
    const id = await resolveDocId(String(args?.path || ''))
    const data = await kernelApi('/api/ref/getBacklink2', { id, k: '', mk: '' })
    const backlinks = (data?.backlinks || []).map((block: any) => ({
      id: block.id,
      content: String(block.name || block.content || ''),
      path: block.hPath,
    }))
    const mentions = (data?.backmentions || []).map((block: any) => ({
      id: block.id,
      content: String(block.name || block.content || ''),
      path: block.hPath,
    }))
    return {
      count: backlinks.length,
      backlinks,
      mentions,
      linkRefsCount: data?.linkRefsCount ?? backlinks.length,
      mentionsCount: data?.mentionsCount ?? mentions.length,
    }
  }
  throw new Error(`未知功能：${name}`)
}

// A caller can arrive while the kernel is still booting (first start, or right
// after the window reloaded). Wait for it instead of failing the request.
async function waitUntilReady(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (phase !== 'ready' && Date.now() < deadline) {
    if (phase === 'failed') throw new Error(lastError || '应用启动失败')
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (phase !== 'ready') throw new Error('应用尚未就绪')
}

function backupDir() {
  return join(DATA, 'backups')
}

async function createBackup(): Promise<string> {
  const dir = backupDir()
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
  const file = join(dir, `workspace-${stamp}.tar.gz`)
  const code = await new Promise<number>((resolve) => {
    const proc = spawn('tar', ['-czf', file, '-C', DATA, 'workspace'], { stdio: 'ignore' })
    proc.on('error', () => resolve(1))
    proc.on('exit', (value) => resolve(value ?? 1))
  })
  if (code !== 0) throw new Error('备份失败')
  const keep = readdirSync(dir).filter((name) => name.startsWith('workspace-')).sort().reverse()
  for (const stale of keep.slice(7)) unlinkSync(join(dir, stale))
  return file
}

function scheduleBackups() {
  const run = () => createBackup().catch((error) => log(`备份失败：${error.message}`))
  setTimeout(run, 5 * 60 * 1000)
  setInterval(run, 6 * 60 * 60 * 1000)
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function workspaceSize() {
  let total = 0
  try {
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else total += statSync(full).size
      }
    }
    walk(WORKSPACE)
  } catch {
    /* keep zero */
  }
  return total
}

function backupFiles() {
  try {
    return readdirSync(backupDir())
      .filter((name) => name.startsWith('workspace-'))
      .sort()
      .reverse()
  } catch {
    return []
  }
}

async function collectReport() {
  const docs = await kernelApi('/api/query/sql', { stmt: "select count(*) as c from blocks where type='d'" })
  const empty = await kernelApi('/api/query/sql', {
    stmt: "select d.id,d.hpath,d.content from blocks d where d.type='d' and not exists (select 1 from blocks b where b.root_id=d.id and b.id<>d.id and b.type<>'d' and trim(b.content)<>'') order by d.hpath",
  })
  const orphan = await kernelApi('/api/query/sql', {
    stmt: "select d.id,d.hpath,d.content from blocks d where d.type='d' and not exists (select 1 from refs r where r.def_block_root_id=d.id) order by d.hpath",
  })
  const broken = await kernelApi('/api/query/sql', {
    stmt: 'select r.id,r.block_id,r.def_block_id from refs r left join blocks b on b.id=r.def_block_id where b.id is null order by r.id',
  })
  return {
    documents: Number(docs?.[0]?.c || 0),
    empty: Array.isArray(empty) ? empty : [],
    orphan: Array.isArray(orphan) ? orphan : [],
    broken: Array.isArray(broken) ? broken : [],
  }
}

async function exportMarkdownArchive(): Promise<string> {
  const dir = join(DATA, 'exports')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23)
  const stage = join(dir, `markdown-${stamp}`)
  mkdirSync(stage, { recursive: true })
  const rows = await kernelApi('/api/query/sql', {
    stmt: "select id,hpath from blocks where type='d' order by hpath",
  })
  let count = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    const exported = await kernelApi('/api/export/exportMdContent', { id: row.id })
    const relative = String(exported?.hPath || row.hpath || row.id)
      .replace(/^\/+/, '')
      .replace(/\.\./g, '_')
    let file = join(stage, relative.endsWith('.md') ? relative : `${relative}.md`)
    if (existsSync(file)) file = file.replace(/\.md$/, `-${row.id}.md`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, String(exported?.content || ''))
    count += 1
  }
  const archive = join(dir, `siyuan-markdown-${stamp}.tar.gz`)
  const code = await new Promise<number>((resolve) => {
    const proc = spawn('tar', ['-czf', archive, '-C', stage, '.'], { stdio: 'ignore' })
    proc.on('error', () => resolve(1))
    proc.on('exit', (value) => resolve(value ?? 1))
  })
  rmSync(stage, { recursive: true, force: true })
  if (code !== 0) throw new Error('打包 Markdown 失败')
  log(`导出 ${count} 篇文档到 ${archive}`)
  return archive
}

function rewriteHeaders(rawHeaders: string[], port: number): string[] {
  const headers: string[] = []
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    const value = rawHeaders[index + 1]
    const lower = name.toLowerCase()
    // The kernel rejects proxied requests that carry forwarded headers unless
    // they come from its own built-in proxy, so drop them entirely.
    if (lower.startsWith('x-forwarded-') || lower === 'forwarded') continue
    if (lower === 'host') {
      headers.push(name, `127.0.0.1:${port}`)
      continue
    }
    if (lower === 'origin') {
      headers.push(name, `http://127.0.0.1:${port}`)
      continue
    }
    headers.push(name, value)
  }
  return headers
}

function patchHtml(html: string) {
  // The bundled web engine cannot load an ES module from an http URL, and the
  // eager pdf.js preload in the upstream index.html aborts the whole page load.
  // The app still loads pdf.js lazily when a PDF is opened.
  html = html.replace(/<script[^>]*src="[^"]*\/pdf\.min\.mjs[^"]*"[^>]*>\s*<\/script>/g, '')
  if (html.includes('</body>') && !html.includes('__siyuan_actions__')) {
    html = html.replace('</body>', `${ACTION_SCRIPT}</body>`)
  }
  return html
}

function proxyHttp(req: IncomingMessage, res: ServerResponse) {
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower.startsWith('x-forwarded-') || lower === 'forwarded') continue
    if (lower === 'host') {
      headers.host = `127.0.0.1:${kernelPort}`
      continue
    }
    if (lower === 'origin') {
      headers.origin = `http://127.0.0.1:${kernelPort}`
      continue
    }
    if (lower === 'accept-encoding') {
      headers['accept-encoding'] = 'identity'
      continue
    }
    headers[name] = value
  }
  const upstream = httpRequest(
    { host: '127.0.0.1', port: kernelPort, method: req.method, path: req.url, headers },
    (response) => {
      const outHeaders = { ...response.headers }
      const location = outHeaders.location
      if (typeof location === 'string') {
        const prefix = `http://127.0.0.1:${kernelPort}`
        if (location.startsWith(prefix)) outHeaders.location = location.slice(prefix.length) || '/'
      }
      const type = String(outHeaders['content-type'] || '')
      if (type.includes('text/html') && (response.statusCode || 0) < 400) {
        const chunks: Buffer[] = []
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf8')
          html = patchHtml(html)
          const buffer = Buffer.from(html, 'utf8')
          delete outHeaders['content-length']
          delete outHeaders['content-encoding']
          outHeaders['content-length'] = String(buffer.length)
          res.writeHead(response.statusCode || 502, outHeaders)
          res.end(buffer)
        })
        return
      }
      res.writeHead(response.statusCode || 502, outHeaders)
      response.pipe(res)
    },
  )
  upstream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`SiYuan upstream error: ${error.message}`)
  })
  req.pipe(upstream)
}

const ACTION_SCRIPT = `<script type="module" id="__siyuan_actions__">
const panel = document.createElement('div')
panel.id = '__siyuan_tools__'
panel.innerHTML = \`
  <div id="__siyuan_tools_menu__" hidden style="margin-bottom:8px;background:#fff;border:1px solid #e4e7ec;border-radius:10px;box-shadow:0 10px 30px rgb(16 24 40/12%);padding:6px;display:flex;flex-direction:column;min-width:180px">
    <a href="/__siyuan/status" style="padding:8px 10px;border-radius:6px;color:#1f2328;text-decoration:none">运行状态与备份</a>
    <a href="/__siyuan/report" style="padding:8px 10px;border-radius:6px;color:#1f2328;text-decoration:none">知识库体检</a>
    <a href="/__siyuan/export" style="padding:8px 10px;border-radius:6px;color:#1f2328;text-decoration:none">整库导出 Markdown</a>
    <a href="/__siyuan/snapshot" style="padding:8px 10px;border-radius:6px;color:#1f2328;text-decoration:none">下载最新快照</a>
  </div>
  <button id="__siyuan_tools_button__" aria-label="打开思源工具菜单" aria-expanded="false" style="float:right;padding:9px 16px;border:0;border-radius:999px;background:#1f6feb;color:#fff;font:600 14px/1 -apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC',sans-serif;box-shadow:0 6px 20px rgb(31 111 235/35%);cursor:pointer">工具</button>
\`
panel.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483000'
document.body.appendChild(panel)
const toolsButton = panel.querySelector('#__siyuan_tools_button__')
const toolsMenu = panel.querySelector('#__siyuan_tools_menu__')
toolsButton?.addEventListener('click', () => {
  const open = toolsMenu.hidden
  toolsMenu.hidden = !open
  toolsButton.setAttribute('aria-expanded', String(open))
})

// SiYuan renders most controls as div/span. Give the controls the assistant
// needs a role and a stable accessible name so they can be found by name.
const enhanceA11y = () => {
  document.querySelectorAll('.protyle-wysiwyg[contenteditable="true"]').forEach((element) => {
    element.setAttribute('role', 'textbox')
    element.setAttribute('aria-label', '笔记正文，可直接输入 Markdown')
    element.setAttribute('aria-multiline', 'true')
  })
  document.querySelectorAll('.protyle-title__input[contenteditable="true"]').forEach((element) => {
    element.setAttribute('role', 'textbox')
    element.setAttribute('aria-label', '文档标题')
  })
  document.querySelectorAll('textarea.search__input').forEach((element) => {
    element.setAttribute('aria-label', '全文搜索输入框')
  })
  document.querySelectorAll('.block__icon[aria-label], .b3-list-item__action[aria-label], .dock__item[aria-label], .toolbar__item[aria-label]').forEach((element) => {
    if (!element.hasAttribute('role')) element.setAttribute('role', 'button')
    if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '0')
  })
}
enhanceA11y()
let enhanceTimer = 0
new MutationObserver(() => {
  clearTimeout(enhanceTimer)
  enhanceTimer = setTimeout(enhanceA11y, 200)
}).observe(document.body, { childList: true, subtree: true })

try {
  const { actions } = await import('acde:actions')
  const call = async (name, args) => {
    try {
      const response = await fetch('/__siyuan/action/' + name, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(args || {}),
      })
      const data = await response.json()
      return data && data.ok ? { ok: true, output: data.output } : { error: data?.error || { code: 'failed', message: '调用失败' } }
    } catch (error) {
      return { error: { code: 'failed', message: String(error?.message || error) } }
    }
  }
  for (const name of ['create_page', 'append_block', 'search_notes', 'list_backlinks']) {
    actions.handle(name, (args) => call(name, args))
  }
} catch (error) {
  console.warn('[siyuan] acde:actions unavailable', error)
}
</script>`

function proxyUpgrade(req: IncomingMessage, socket: NodeJS.ReadWriteStream, head: Buffer) {
  const upstream = netConnect(kernelPort, '127.0.0.1', () => {
    const raw = rewriteHeaders(req.rawHeaders, kernelPort)
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (let index = 0; index < raw.length; index += 2) lines.push(`${raw[index]}: ${raw[index + 1]}`)
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    if (head.length) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
}

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function pageHtml(title: string, body: string, refreshSeconds = 0) {
  const refresh = refreshSeconds > 0 ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SiYuan · ${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC",sans-serif;background:#f6f7f9;color:#1f2328}
main{max-width:640px;margin:12vh auto;background:#fff;border:1px solid #e4e7ec;border-radius:14px;padding:30px 34px;box-shadow:0 12px 40px rgb(16 24 40/8%)}
h1{margin:0 0 10px;font-size:21px}
p{margin:0 0 12px;color:#475467}
code{background:#f2f4f7;padding:1px 6px;border-radius:5px;word-break:break-all}
.state{margin-top:16px;padding:12px 14px;border-radius:8px;background:#fff7e6;border:1px solid #ffe0a3;color:#7a4d00;white-space:pre-wrap;font-size:13px}
button{margin-top:8px;padding:9px 18px;border:0;border-radius:8px;background:#1f6feb;color:#fff;font:inherit;font-weight:600;cursor:pointer}
a{color:#1f6feb}
table{width:100%;border-collapse:collapse;margin:10px 0 18px;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #eef0f3;vertical-align:top}
th{color:#667085;font-weight:600}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:18px}
.actions a,.actions button{margin:0;display:inline-block;padding:9px 14px;border-radius:8px;background:#1f6feb;color:#fff;text-decoration:none;font-weight:600;font-size:14px}
.actions a.secondary,.actions button.secondary{background:#eef2f6;color:#344054}
.muted{color:#667085;font-size:13px}
</style>
${refresh}
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`
}

function statusPage(status: number, title: string, body: string, refreshSeconds = 0) {
  return { status, html: pageHtml(title, body, refreshSeconds) }
}

function startingPage() {
  return statusPage(
    503,
    '思源正在启动',
    `<p>首次启动需要解压内核和网页资源，通常 5–20 秒，之后只需几秒。</p>
     <p>页面会自动刷新，无需手动操作。</p>
     <div class="state" id="boot-state">${escapeHtml(lastError || bootStage)}</div>
     <script>
     (function () {
       var state = document.getElementById('boot-state')
       var tick = function () {
         fetch('/__siyuan/health', { cache: 'no-store' })
           .then(function (response) { return response.json() })
           .then(function (info) {
             if (info.phase === 'ready') { location.replace('/'); return }
             state.textContent = info.error || info.stage || '正在启动'
             setTimeout(tick, 1000)
           })
           .catch(function () { setTimeout(tick, 1500) })
       }
       setTimeout(tick, 600)
     })()
     </script>`,
  )
}

function failedPage() {
  return statusPage(
    500,
    '思源启动失败',
    `<p>内核没有正常启动。可以查看应用日志获取详细原因。</p>
     <div class="state" data-check="failed-state">${escapeHtml(lastError || '未知错误')}</div>
     <form method="post" action="/__siyuan/retry"><button type="submit">重新启动</button></form>`,
  )
}

function statusView() {
  const backups = backupFiles()
  const rows = [
    ['内核状态', phase === 'ready' ? '就绪' : phase === 'starting' ? '启动中' : '失败'],
    ['内核 PID', child?.pid ? String(child.pid) : '—'],
    ['内核端口', kernelPort ? `127.0.0.1:${kernelPort}` : '—'],
    ['运行时长', `${Math.round((Date.now() - bootedAt) / 1000)} 秒`],
    ['工作空间', `${WORKSPACE}（${formatBytes(workspaceSize())}）`],
    ['备份数量', `${backups.length} 份（保留最近 7 份）`],
    ['最近备份', backups[0] || '尚无'],
    ['版本', '3.8.12'],
  ]
  const table = rows
    .map(([key, value]) => `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(value)}</td></tr>`)
    .join('')
  return pageHtml(
    '运行状态与备份',
    `<div data-check="running-state"></div>
     <p>思源网页由本应用内置的 Go 内核提供，数据只写入应用数据目录。</p>
     <table>${table}</table>
     <p class="muted">自动备份：启动 5 分钟后首次执行，之后每 6 小时一次，保留最近 7 份。</p>
     <div class="actions">
       <form method="post" action="/__siyuan/backup?redirect=1"><button type="submit">立即备份</button></form>
       <a href="/__siyuan/snapshot">下载最新快照</a>
       <a href="/__siyuan/report">知识库体检</a>
       <a href="/__siyuan/export">整库导出 Markdown</a>
       <a class="secondary" href="/">返回应用</a>
     </div>`,
  )
}

function reportView(report: Awaited<ReturnType<typeof collectReport>>) {
  const list = (items: any[], empty: string, kind: string) => {
    if (!items.length) return `<p class="muted">${escapeHtml(empty)}</p>`
    const rows = items
      .slice(0, 100)
      .map((item) => `<tr><td data-kind="${kind}" data-doc="${escapeHtml(String(item.hpath || ''))}">${escapeHtml(String(item.hpath || item.id || ''))}</td></tr>`)
      .join('')
    const more = items.length > 100 ? `<p class="muted">仅显示前 100 条，共 ${items.length} 条。</p>` : ''
    return `<table><thead><tr><th>文档</th></tr></thead><tbody>${rows}</tbody></table>${more}`
  }
  return pageHtml(
    '知识库体检',
    `<p>统计当前工作空间里的内容质量问题，帮助发现需要补链或清理的文档。</p>
     <table>
       <tr><th>文档总数</th><td>${report.documents}</td></tr>
       <tr><th>孤页（没有任何反链）</th><td>${report.orphan.length}</td></tr>
       <tr><th>空文档（没有正文块）</th><td>${report.empty.length}</td></tr>
       <tr><th>断链（引用目标不存在）</th><td>${report.broken.length}</td></tr>
     </table>
    <h2>孤页</h2>${list(report.orphan, '没有孤页。', 'orphan')}
    <h2>空文档</h2>${list(report.empty, '没有空文档。', 'empty')}
    <h2>断链</h2>${list(report.broken, '没有断链。', 'broken')}
     <div class="actions"><a class="secondary" href="/">返回应用</a><a class="secondary" href="/__siyuan/status">运行状态</a></div>`,
  )
}

function sendStatus(res: ServerResponse, page: { status: number; html: string }) {
  res.writeHead(page.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  // The test runtime corrupts non-ASCII text, so expose an ASCII marker too.
  res.end(page.html.replace('<body>', `<body data-status="${page.status}">`))
}

async function boot() {
  const started = Date.now()
  const proxies = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
    .map((name) => `${name}=${process.env[name] || '—'}`)
    .join(' ')
  log(`开始启动：数据目录 ${DATA}；HOME=${HOME}；${proxies}`)
  await ensureDirs()
  bootStage = '解压网页资源'
  await extractSite()
  log(`网页资源就绪（${Date.now() - started} ms）`)
  bootStage = '解压内核'
  await ensureKernel()
  log(`内核文件就绪（${Date.now() - started} ms）`)
  bootStage = '启动内核'
  await startKernel()
  bootStage = '就绪'
  log(`启动完成（总计 ${Date.now() - started} ms）`)
}

const server = createServer(async (req, res) => {
  const url = req.url || '/'
  const pathname = url.split('?')[0]
  if (pathname === '/__siyuan/health') {
    const body = JSON.stringify({
      ok: phase === 'ready',
      phase,
      kernelPort,
      kernelPid: child?.pid || null,
      uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
      stage: bootStage,
      error: lastError,
      workspace: WORKSPACE,
      workspaceBytes: workspaceSize(),
      backups: backupFiles().length,
      version: '3.8.12',
    })
    res.writeHead(phase === 'ready' ? 200 : 503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
    return
  }
  if (url.startsWith('/__siyuan/action/') && req.method === 'POST') {
    const name = url.slice('/__siyuan/action/'.length)
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', async () => {
      try {
        const args = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
        await waitUntilReady()
        const output = await runAction(name, args)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, output }))
      } catch (error: any) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: { code: 'failed', message: String(error?.message || error) } }))
      }
    })
    return
  }
  if (pathname === '/__siyuan/backup' && req.method === 'POST') {
    const wantsRedirect = new URL(url, 'http://localhost').searchParams.get('redirect') === '1'
    createBackup()
      .then((file) => {
        if (wantsRedirect) {
          res.writeHead(303, { location: '/__siyuan/status?backup=ok' })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, file }))
      })
      .catch((error) => {
        if (wantsRedirect) {
          res.writeHead(303, { location: '/__siyuan/status?backup=failed' })
          res.end()
          return
        }
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
      })
    return
  }
  if (pathname === '/__siyuan/status') {
    if (phase !== 'ready') return sendStatus(res, startingPage())
    sendStatus(res, { status: 200, html: statusView() })
    return
  }
  if (pathname === '/__siyuan/report') {
    if (phase !== 'ready') return sendStatus(res, startingPage())
    try {
      sendStatus(res, { status: 200, html: reportView(await collectReport()) })
    } catch (error: any) {
      sendStatus(res, statusPage(500, '体检失败', `<div class="state">${escapeHtml(String(error?.message || error))}</div>`))
    }
    return
  }
  if (pathname === '/__siyuan/snapshot') {
    if (phase !== 'ready') return sendStatus(res, startingPage())
    try {
      if (!backupFiles().length) await createBackup()
      const name = backupFiles()[0]
      const file = join(backupDir(), name)
      res.writeHead(200, {
        'content-type': 'application/gzip',
        'content-length': String(statSync(file).size),
        'content-disposition': `attachment; filename="${name}"`,
      })
      createReadStream(file).pipe(res)
    } catch (error: any) {
      sendStatus(res, statusPage(500, '快照下载失败', `<div class="state">${escapeHtml(String(error?.message || error))}</div>`))
    }
    return
  }
  if (pathname === '/__siyuan/export') {
    if (phase !== 'ready') return sendStatus(res, startingPage())
    try {
      const file = await exportMarkdownArchive()
      res.writeHead(200, {
        'content-type': 'application/gzip',
        'content-length': String(statSync(file).size),
        'content-disposition': `attachment; filename="${file.split('/').pop()}"`,
      })
      createReadStream(file).pipe(res)
    } catch (error: any) {
      sendStatus(res, statusPage(500, '导出失败', `<div class="state">${escapeHtml(String(error?.message || error))}</div>`))
    }
    return
  }
  if (pathname === '/__siyuan/retry' && req.method === 'POST') {
    phase = 'starting'
    lastError = ''
    res.writeHead(303, { location: '/' })
    res.end()
    boot().catch((error) => {
      phase = 'failed'
      lastError = String(error?.message || error)
    })
    return
  }
  if (phase === 'starting') return sendStatus(res, startingPage())
  if (phase === 'failed') return sendStatus(res, failedPage())
  proxyHttp(req, res)
})

server.on('upgrade', (req, socket, head) => {
  if (phase !== 'ready') {
    socket.destroy()
    return
  }
  proxyUpgrade(req, socket as NodeJS.ReadWriteStream, head)
})

server.listen(LISTEN_PORT, () => log(`代理监听 ${LISTEN_PORT}`))

scheduleBackups()

function shutdown() {
  if (stopping) return
  stopping = true
  // Stop answering at once: the runtime may already be starting the next
  // backend for a reloaded window, and a lingering process would answer with
  // the kernel it is about to kill.
  phase = 'failed'
  lastError = '应用正在重启'
  server.close()
  child?.kill('SIGTERM')
  process.exit(0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
process.on('exit', () => child?.kill('SIGTERM'))

boot().catch((error) => {
  phase = 'failed'
  lastError = String(error?.message || error)
  log(`启动失败：${lastError}`)
})
