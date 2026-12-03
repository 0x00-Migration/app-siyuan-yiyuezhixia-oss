/**
 * The four actions the assistant can call, plus persistence across a reload.
 *
 *   acdev test e2e/actions.e2e.ts
 */
import { test } from 'acdev/test'

const waitForApp = async (acde: any) => {
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: "Boolean(window.siyuan && window.siyuan.isReady && document.querySelector('.sy__file'))",
    },
    600_000,
  )
}

const outputOf = (answer: any) => {
  if (!answer?.ok) throw new Error(`action failed: ${JSON.stringify(answer)}`)
  return answer.output
}

test('create, append, search, backlinks and reload', { timeout: 600_000 }, async ({ app, acde }) => {
  if (!app) throw new Error('app window is missing')
  await waitForApp(acde)

  const marker = `动作验收-${Date.now()}`
  const created = outputOf(
    await acde.action('siyuan', 'create_page', {
      path: '/动作验收文档',
      markdown: '# 动作验收\n\n- 第一条',
    }),
  ) as { id: string; path: string }
  if (!created?.id) throw new Error(`create_page returned ${JSON.stringify(created)}`)

  const appended = outputOf(
    await acde.action('siyuan', 'append_block', {
      path: '/动作验收文档',
      markdown: `追加内容 ${marker}`,
    }),
  ) as { blockId: string }
  if (!appended?.blockId) throw new Error(`append_block returned ${JSON.stringify(appended)}`)

  const found = outputOf(
    await acde.action('siyuan', 'search_notes', { query: marker }),
  ) as { count: number; blocks: Array<{ content: string }> }
  if (found.count < 1 || !found.blocks.some((block) => block.content.includes(marker))) {
    throw new Error(`search_notes returned ${JSON.stringify(found)}`)
  }

  const backlinks = outputOf(
    await acde.action('siyuan', 'list_backlinks', { path: '/动作验收文档' }),
  ) as { count: number }
  if (backlinks.count !== 0) throw new Error(`unexpected backlinks: ${JSON.stringify(backlinks)}`)

  // Persistence: reload the page and search again. The marker must still be in
  // the workspace, so the kernel index and the data directory both survived.
  await app.reload()
  await waitForApp(acde)
  const afterReload = outputOf(
    await acde.action('siyuan', 'search_notes', { query: marker }),
  ) as { count: number }
  if (afterReload.count < 1) {
    throw new Error(`search after reload returned ${JSON.stringify(afterReload)}`)
  }
})
