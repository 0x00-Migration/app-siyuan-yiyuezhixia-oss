/**
 * SiYuan core features in the real Dopame runtime.
 *
 *   acdev test e2e/siyuan.e2e.ts
 *
 * Each test starts with an empty application data directory, so the notebook
 * and documents below are created through the UI exactly like a first run.
 */
import { test } from 'acdev/test'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// SiYuan converts "# ", "- " and "```" in its input handler; typing the whole
// string in one burst skips that handler for some of the characters.
const typeSlow = async (app: any, text: string) => {
  for (const char of text) {
    await app.keyboard.type(char)
    await sleep(40)
  }
}

const waitForApp = async (acde: any) => {
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      // #toolbar is in the static shell from the first paint; the app itself
      // is ready only after its own bootstrap runs.
      code: "Boolean(window.siyuan && window.siyuan.isReady && document.querySelector('.sy__file'))",
    },
    600_000,
  )
  await sleep(2000)
}

test('notebook, block editing, block reference, full-text search', { timeout: 600_000 }, async ({ app, acde }) => {
  if (!app) throw new Error('app window is missing')
  await waitForApp(acde)

  // F1 — new notebook.
  await app.evaluate(`(() => {
    const more = document.querySelector('.sy__file [data-type="more"]')
    if (!more) throw new Error('file tree menu is missing')
    more.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })()`)
  await app.getByText('新建笔记本', { exact: true }).click()
  await app.getByPlaceholder('请输入笔记本名称').fill('验收笔记本')
  await app.getByText('确定', { exact: true }).click()
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: `[...document.querySelectorAll('li[data-type="navigation-root"]')]
        .some((item) => item.innerText.includes('验收笔记本'))`,
    },
    120_000,
  )
  await sleep(2500)

  const notebook = app
    .locator('li[data-type="navigation-root"]')
    .filter({ hasText: '验收笔记本' })
    .first()

  // F2 — create a document and edit heading/list/code blocks.
  const newDocument = async (title: string) => {
    await notebook.hover()
    await notebook.locator('[data-type="new"]').click()
    // The editor element appears before the kernel has loaded the new
    // document's tree; typing into it earlier fails the first transaction.
    await sleep(4000)
    await acde.waitFor(
      {
        kind: 'eval',
        app: 'siyuan',
        code: "Boolean([...document.querySelectorAll('.protyle-title__input')].find((el) => el.offsetParent))",
      },
      180_000,
    )
    const titleInput = app.locator('.protyle-title__input').last()
    await titleInput.click()
    await app.keyboard.press('Control+a')
    await typeSlow(app, title)
    await app.keyboard.press('Enter')
    await sleep(2500)
  }

  await newDocument('验收文档乙')
  const editorB = app.locator('.protyle-wysiwyg').last()
  await editorB.click()
  await sleep(400)
  await app.keyboard.press('Control+End')
  await typeSlow(app, '# 标题块')
  await app.keyboard.press('Enter')
  await typeSlow(app, '- 列表一')
  await app.keyboard.press('Enter')
  await typeSlow(app, '- 列表二')
  await app.keyboard.press('Enter')
  await app.keyboard.press('Enter')
  await typeSlow(app, '被引用的块内容 独特标记XYZ')
  await app.keyboard.press('Enter')
  // Use SiYuan's native "code block" shortcut (also shown by the slash
  // menu). The Markdown fence converts a block that was just created by
  // Enter; on a slow VM that transaction occasionally races the indexer.
  await app.keyboard.press('Control+Shift+K')
  await sleep(1000)
  await typeSlow(app, 'console.log(42)')
  await sleep(2000)

  const types = await app.evaluate<string[]>(`(() => {
    const editor = [...document.querySelectorAll('.protyle-wysiwyg')].pop()
    return [...editor.children].map((child) => child.getAttribute('data-type') || '')
  })()`)
  for (const expected of ['NodeHeading', 'NodeList', 'NodeCodeBlock']) {
    if (!types.includes(expected)) throw new Error(`missing ${expected}: ${JSON.stringify(types)}`)
  }

  // F4 — full-text search finds the marker.
  await app.keyboard.press('Control+p')
  await app.getByPlaceholder('输入为空时将显示最近更新的块').fill('独特标记XYZ')
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: `(() => {
        const hits = [...document.querySelectorAll('.search__list .b3-list-item')]
        return hits.some((item) => item.innerText.includes('独特标记XYZ'))
      })()`,
    },
    60_000,
  )
  await app.keyboard.press('Escape')
  await sleep(800)

  // F3 — reference the block from a second document and check the backlink.
  // That document comes from the assistant action, then is opened from the
  // file tree, so the test also covers action + UI working together.
  const createdA = await acde.action('siyuan', 'create_page', {
    notebook: '验收笔记本',
    path: '/验收文档甲',
    markdown: '引用目标：',
  })
  if (!(createdA as any)?.ok) throw new Error(`create_page failed: ${JSON.stringify(createdA)}`)
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: `[...document.querySelectorAll('li[data-type="navigation-file"]')]
        .some((item) => item.innerText.trim() === '验收文档甲')`,
    },
    60_000,
  )
  await app.getByText('验收文档甲', { exact: true }).first().click()
  await acde.waitFor(
    {
      kind: 'eval',
      app: 'siyuan',
      code: `(() => {
        const title = [...document.querySelectorAll('.protyle-title__input')].find((el) => el.offsetParent)
        return ((title && (title.value ?? title.textContent)) || '').trim() === '验收文档甲'
      })()`,
    },
    60_000,
  )
  await sleep(1500)
  const editorA = app.locator('.protyle-wysiwyg').last()
  await editorA.click()
  await sleep(400)
  await app.keyboard.press('Control+End')
  await app.keyboard.press('Enter')
  await app.keyboard.type('((')
  await sleep(1200)
  await typeSlow(app, '独特标记')
  await sleep(1200)
  await app.keyboard.press('Enter')
  await sleep(1500)

  const hasReference = await app.evaluate<boolean>(
    `Boolean(document.querySelector('.protyle-wysiwyg [data-type~="block-ref"]'))`,
  )
  if (!hasReference) throw new Error('block reference was not inserted')

  const backlink = await acde.action('siyuan', 'list_backlinks', {
    path: '/验收文档乙',
  })
  const backlinkCount = Number((backlink as any)?.output?.count ?? 0)
  if (backlinkCount < 1) {
    throw new Error(`backlink count is ${backlinkCount}: ${JSON.stringify(backlink)}`)
  }
})
