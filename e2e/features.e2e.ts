/**
 * The four additions described in README: status/manual backup, seven-file
 * retention, knowledge-base report, and Markdown/snapshot downloads.
 *
 *   acdev test e2e/features.e2e.ts
 */
import { test } from 'acdev/test'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitForApp = async (acde: any) => {
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: "Boolean(window.siyuan && window.siyuan.isReady && document.querySelector('.sy__file'))",
    },
    60_000,
  )
}

const json = async (app: any, path: string, init = '') => {
  return app.evaluate<any>(`fetch(${JSON.stringify(path)}${init}).then((response) => response.json())`)
}

test('status, backups, report and exports', { timeout: 240_000 }, async ({ app, acde }) => {
  if (!app) throw new Error('app window is missing')
  await waitForApp(acde)

  const health = await json(app, '/__siyuan/health')
  if (!health || health.phase !== 'ready') throw new Error(`health is not ready: ${JSON.stringify(health)}`)

  // response.text() in the Dopame test runtime decodes UTF-8 as Latin-1, so
  // read the bytes and decode them here.
  const statusPage = await app.evaluate<string>(
    'fetch("/__siyuan/status").then((response) => response.arrayBuffer()).then((bytes) => new TextDecoder().decode(bytes))',
  )
  if (!statusPage.includes('运行状态与备份') || !statusPage.includes('内核状态')) {
    throw new Error('status page is missing expected sections')
  }

  const created = await acde.action('siyuan', 'create_page', {
    path: '/空页探针',
    markdown: '',
  })
  if (!(created as any)?.ok) throw new Error(`create_page failed: ${JSON.stringify(created)}`)

  let report = ''
  for (let attempt = 0; attempt < 20; attempt += 1) {
    report = await app.evaluate<string>('fetch("/__siyuan/report").then((response) => response.text())')
    if (report.includes('空页探针') && report.includes('空文档')) break
    await sleep(500)
  }
  if (!report.includes('空页探针') || !report.includes('空文档')) {
    throw new Error('knowledge-base report did not list the empty document')
  }

  // Run the eight uploads alongside each other so the slow VM spends one
  // backup round on the clock, not eight.
  await Promise.all(
    Array.from({ length: 8 }, () => json(app, '/__siyuan/backup', ', { method: "POST" }')),
  )
  const afterBackup = await json(app, '/__siyuan/health')
  if (!(afterBackup.backups >= 1 && afterBackup.backups <= 7)) {
    throw new Error(`backup retention is ${afterBackup.backups}, expected 1..7`)
  }

  const exported = await app.evaluate<any>(`fetch('/__siyuan/export').then(async (response) => {
    const bytes = await response.arrayBuffer()
    return { ok: response.ok, type: response.headers.get('content-type'), bytes: bytes.byteLength }
  })`)
  if (!exported?.ok || !String(exported.type || '').includes('gzip') || exported.bytes < 100) {
    throw new Error(`markdown export failed: ${JSON.stringify(exported)}`)
  }

  const snapshot = await app.evaluate<any>(`fetch('/__siyuan/snapshot').then(async (response) => {
    const bytes = await response.arrayBuffer()
    return { ok: response.ok, type: response.headers.get('content-type'), bytes: bytes.byteLength }
  })`)
  if (!snapshot?.ok || !String(snapshot.type || '').includes('gzip') || snapshot.bytes < 100) {
    throw new Error(`snapshot download failed: ${JSON.stringify(snapshot)}`)
  }
})
