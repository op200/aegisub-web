import { readFile } from 'node:fs/promises'

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

import { TOOL_DEFS } from '../../src/agent/tools/schemas'

interface ToolResult {
  type: 'result'
  id: string
  content: [{ type: 'text'; text: string }, ...{ type: 'image'; data: string }[]]
  isError?: boolean
}

async function connectMcp(page: Page) {
  let socket!: WebSocketRoute
  let hello: unknown
  let closed = false
  const replies = new Map<string, ToolResult>()
  await page.routeWebSocket('ws://127.0.0.1:17801/ws', (route) => {
    socket = route
    route.onClose(() => {
      closed = true
      void route.close()
    })
    route.onMessage((data) => {
      const message = JSON.parse(data.toString()) as ToolResult | { type: 'hello' }
      if (message.type === 'hello') {
        hello = message
        route.send(JSON.stringify({ type: 'ready' }))
      } else if (message.type === 'result') {
        replies.set(message.id, message)
      }
    })
  })

  function sendCall(id: string, name: string, args: Record<string, unknown>) {
    socket.send(JSON.stringify({ type: 'call', id, name, arguments: args }))
  }

  async function call(
    id: string,
    name: string,
    args: Record<string, unknown> = {},
    isError = false,
  ) {
    sendCall(id, name, args)
    await expect.poll(() => replies.has(id), { message: name }).toBe(true)
    const result = replies.get(id)!
    expect(result.isError ?? false, result.content[0].text).toBe(isError)
    expect(result.content[0].type).toBe('text')
    return result.content[0].text
  }

  await page.goto('/')
  const editor = page.getByRole('textbox', { name: 'Subtitle text', exact: true })
  await expect(editor).toHaveValue('Welcome to Aegisub Web')
  const toggle = page.locator('.mcp-toggle')
  await expect(page.locator('.mcp-toggle + .agent-toggle')).toHaveCount(1)
  const sidebar = page.locator('.mcp-sidebar')
  const address = sidebar.locator('input[name="address"]')
  const connect = sidebar.locator('.mcp-connect')
  await toggle.click()
  await expect(sidebar).toBeVisible()
  await address.fill('127.0.0.1:17801')
  await connect.click()
  await expect
    .poll(() => hello)
    .toMatchObject({
      type: 'hello',
      version: 1,
      tools: TOOL_DEFS.map(({ name, description, parameters, readOnly }) => ({
        name,
        description,
        inputSchema: parameters,
        annotations: { readOnlyHint: readOnly },
      })),
    })

  await expect(toggle).toHaveAttribute('data-status', 'connected')
  await expect(toggle).toHaveAttribute('data-activity-status', 'idle')
  async function disconnect() {
    await connect.click()
    await expect.poll(() => closed).toBe(true)
    await expect(toggle).toHaveAttribute('data-status', 'disconnected')
    await expect(address).toBeEditable()
  }
  return { call, sendCall, replies, socket, editor, sidebar, disconnect }
}

test('MCP shares Agent tools and edits the open document even with the sidebar hidden', async ({
  page,
}) => {
  const { call, sendCall, replies, socket, editor, sidebar, disconnect } = await connectMcp(page)
  const toggle = page.locator('.mcp-toggle')
  const iconColor = () => toggle.locator('svg').evaluate((icon) => getComputedStyle(icon).color)
  const connectedColor = await iconColor()
  const selection = JSON.parse(await call('select', 'read_selection')) as { activeId: string }
  expect(selection).toMatchObject({ rows: [0], activeId: expect.any(String) })
  await expect(toggle).toHaveAttribute('data-activity-status', 'completed')
  const completedColor = await iconColor()
  expect(completedColor).toBe(connectedColor)
  await sidebar.locator('.agent-header button').last().click()
  await expect(sidebar).toBeHidden()
  await expect(page.locator('.mcp-toggle')).toHaveAttribute('data-status', 'connected')

  const missing = JSON.parse(await call('missing', 'help', { topic: 'missing.topic' }, true))
  expect(missing.error).toContain('Unknown help topic')
  await expect(toggle).toHaveAttribute('data-activity-status', 'error')
  const errorColor = await iconColor()
  expect(errorColor).not.toBe(completedColor)
  const command = JSON.parse(await call('command', 'help', { topic: 'video/play' }))
  expect(command).toMatchObject({ id: 'video/play', kind: 'command', help: expect.any(String) })
  const commands = JSON.parse(
    await call('commands', 'list_commands', { query: 'video/play', limit: 1 }),
  )
  expect(commands).toMatchObject({
    returned: 1,
    nextOffset: 1,
    commands: { 'video/play': { help: command.help } },
  })
  const more = JSON.parse(
    await call('more', 'list_commands', { query: 'video/play', offset: commands.nextOffset }),
  )
  expect(more.commands).toHaveProperty('video/play/line')
  const tools = JSON.parse(await call('tool-search', 'help', { search: 'tool:', offset: 20 }))
  expect(tools).toMatchObject({ count: TOOL_DEFS.length, returned: TOOL_DEFS.length - 20 })
  const doc = JSON.parse(await call('tool-doc', 'help', { topic: 'tool:edit_subtitles' }))
  expect(doc.inputSchema).toEqual(
    TOOL_DEFS.find((tool) => tool.name === 'edit_subtitles')?.parameters,
  )

  const id = selection.activeId
  const text = '通过 MCP 修改字幕'
  // 在 React 刷新界面前连续发出写和读，读到的必须是同一次提交。
  sendCall('edit', 'edit_subtitles', {
    commands: [{ type: 'updateCue', id, patch: { text } }],
  })
  const immediate = JSON.parse(await call('immediate', 'read_selection'))
  const edited = JSON.parse(replies.get('edit')!.content[0].text)
  expect(edited).toMatchObject({ ok: true, updatedCueIds: [id] })
  expect(immediate).toMatchObject({ revision: edited.revision, cues: [{ id, text }] })
  await expect(editor).toHaveValue(text)
  await call('invalid', 'edit_subtitles', { commands: 'wrong type' }, true)
  const read = await call('read', 'read_subtitles', { limit: 1 })
  expect(JSON.parse(read)).toMatchObject({ cues: [{ id, text }] })

  // 让提问占用执行队列，先取消排队中的写入，再取消提问。后续读取必须能正常完成。
  sendCall('ask', 'ask_user', { question: '继续修改吗？' })
  const question = sidebar.locator('.agent-question-card')
  await expect(question).toContainText('继续修改吗？')
  await expect(question).toBeVisible()
  await expect(toggle).toHaveAttribute('data-activity-status', 'running')
  const runningColor = await iconColor()
  sendCall('queued', 'edit_subtitles', {
    commands: [{ type: 'updateCue', id, patch: { text: '不应写入' } }],
  })
  socket.send(JSON.stringify({ type: 'cancel', id: 'queued' }))
  socket.send(JSON.stringify({ type: 'cancel', id: 'ask' }))
  await expect(question).toBeHidden()
  await expect(toggle).toHaveAttribute('data-activity-status', 'interrupted')
  const interruptedColor = await iconColor()
  const afterCancel = await call('after-cancel', 'read_selection')
  await expect(toggle).toHaveAttribute('data-activity-status', 'completed')
  expect(new Set([runningColor, completedColor, errorColor, interruptedColor]).size).toBe(4)
  expect(new Set([connectedColor, errorColor, runningColor, interruptedColor]).size).toBe(4)
  expect(JSON.parse(afterCancel)).toMatchObject({ cues: [{ id, text }] })
  expect(replies.has('queued')).toBe(false)
  expect(replies.has('ask')).toBe(false)

  await disconnect()
  await expect(editor).toHaveValue(text)
})

test('MCP reads the repaired selection immediately after replacement and deletion', async ({
  page,
}) => {
  const { call, sendCall, replies, editor } = await connectMcp(page)
  const result = JSON.parse(
    await call('replace', 'run_js', {
      code: `
        await api.subtitles.apply([{type:'replaceDocument',cues:[{text:'one'},{text:'two'}]}])
        return await api.subtitles.getSelection()
      `,
    }),
  ).result
  expect(result).toMatchObject({
    activeId: expect.any(String),
    activeRow: 0,
    rows: [0],
    cues: [{ id: result.activeId, text: 'one' }],
  })

  sendCall('delete', 'edit_subtitles', {
    commands: [{ type: 'deleteCues', ids: [result.activeId] }],
  })
  const remaining = JSON.parse(await call('remaining', 'read_selection'))
  expect(remaining).toMatchObject({
    revision: JSON.parse(replies.get('delete')!.content[0].text).revision,
    totalCues: 1,
    activeRow: 0,
    rows: [0],
    cues: [{ id: remaining.activeId, text: 'two' }],
  })
  expect(remaining.activeId).not.toBe(result.activeId)
  await expect(editor).toHaveValue('two')
})

test('a command uses the selection made earlier in the same MCP script', async ({ page }) => {
  const { call, editor } = await connectMcp(page)
  const result = JSON.parse(
    await call('commands', 'run_js', {
      code: `
        await api.subtitles.apply([{type:'addCue',cue:{text:'second'}}])
        await api.subtitles.selectRange({from:1,to:1})
        const deleted = await api.commands.run({id:'edit/line/delete'})
        const remaining = await api.subtitles.getSelection()
        const undone = await api.commands.run({id:'edit/undo'})
        const restored = await api.subtitles.getSelection()
        return { deleted, remaining, undone, restored }
      `,
    }),
  ).result
  expect(result.deleted.ok).toBe(true)
  expect(result.remaining).toMatchObject({
    totalCues: 1,
    activeRow: 0,
    rows: [0],
    cues: [{ text: 'Welcome to Aegisub Web' }],
  })
  expect(result.undone.ok).toBe(true)
  expect(result.restored).toMatchObject({
    totalCues: 2,
    activeRow: 1,
    rows: [1],
    cues: [{ text: 'second' }],
  })
  await expect(editor).toHaveValue('second')
})

test('MCP uploads a font to VFS and imports it into the persistent font library', async ({
  page,
}) => {
  const { call, disconnect } = await connectMcp(page)
  const path = '/fonts/Liberation Sans.woff2'
  const font = await readFile(new URL(import.meta.resolve('jassub/dist/default.woff2')))
  const args = { action: 'import', path }
  await call('missing-font', 'fonts', args, true)
  await call('write-bad-font', 'vfs', { action: 'writeText', path, content: 'invalid font' })
  await call('bad-font', 'fonts', args, true)
  const upload = await call('upload', 'vfs', {
    action: 'write',
    path,
    base64: font.toString('base64'),
  })
  expect(JSON.parse(upload)).toMatchObject({ ok: true, path, bytes: font.length })
  const imported = JSON.parse(await call('import', 'fonts', args))
  expect(imported).toMatchObject({ ok: true, path, added: 1, families: ['Liberation Sans'] })
  expect(JSON.parse(await call('stat', 'vfs', { action: 'stat', path }))).toMatchObject({
    exists: true,
    size: font.length,
  })
  const repeated = await call('repeat', 'run_js', {
    code: `return await api.fonts.import({path:${JSON.stringify(path)}})`,
  })
  expect(JSON.parse(repeated).result).toMatchObject({ ok: true, path, added: 0 })

  // 删除源文件并重新载入，样式编辑器仍应从字体库读到导入的字体。
  await call('remove', 'vfs', { action: 'delete', path })
  await disconnect()
  await page.reload()
  await page.locator('.edit-edit-btn').click()
  await expect(
    page.locator('#style-editor-font-families option[value="Liberation Sans"]'),
  ).toHaveCount(1)
})

test('an immediate subtitle screenshot uses the imported font without loading a video', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'queryLocalFonts', { value: undefined })
  })
  const { call, replies } = await connectMcp(page)
  const { id: styleId } = JSON.parse(
    await call('style', 'run_js', { code: 'return (await api.subtitles.getStyles())[0]' }),
  ).result as { id: string }
  await call('set-style', 'edit_subtitles', {
    commands: [{ type: 'updateStyle', id: styleId, patch: { fontName: 'Liberation Sans' } }],
  })

  async function snapshot(id: string) {
    await call(id, 'screenshot', { target: 'video', kind: 'subs', timeMs: 500, width: 640 })
    const image = replies.get(id)?.content[1]
    expect(image?.type).toBe('image')
    const data = image!.data
    const pixels = await page.evaluate(async (encoded) => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + encoded
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      return ctx
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((value, i) => i % 4 === 3 && value > 0)
    }, data)
    expect(pixels).toBe(true)
    return data
  }

  const before = await snapshot('before')
  const path = '/fonts/Liberation Sans.woff2'
  const font = await readFile(new URL(import.meta.resolve('jassub/dist/default.woff2')))
  await call('upload', 'vfs', { action: 'write', path, base64: font.toString('base64') })
  await call('import', 'fonts', { action: 'import', path })
  expect(await snapshot('after')).not.toBe(before)
})

test('pasting a pairing line connects immediately and keeps the code out of URLs and storage', async ({
  page,
}) => {
  const ws = 'ws://127.0.0.1:17801/ws'
  const token = 'abcdefghijklmnopqrstuv'
  const hellos: unknown[] = []
  await page.routeWebSocket(ws, (route) => {
    route.onMessage((data) => {
      hellos.push(JSON.parse(data.toString()))
      route.send(JSON.stringify({ type: 'ready' }))
    })
  })
  await page.goto('/')
  const toggle = page.locator('.mcp-toggle')
  const sidebar = page.locator('.mcp-sidebar')
  const address = sidebar.locator('input[name="address"]')
  await toggle.click()
  await expect(address).toHaveAccessibleName(/One-line connection|一行参数填写/)
  await expect(address).toBeFocused()
  await expect(sidebar.locator('input')).toHaveCount(1)

  async function paste(line: string) {
    await address.focus()
    await address.evaluate((input, text) => {
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: new DataTransfer(),
      })
      // Firefox 在构造合成事件时会创建自己的 DataTransfer。
      event.clipboardData!.setData('text/plain', text)
      input.dispatchEvent(event)
    }, line)
  }

  await paste('http://127.0.0.1:17801/mcp')
  await expect(address).toHaveValue('http://127.0.0.1:17801/mcp')
  await expect(toggle).toHaveAttribute('data-status', 'disconnected')
  await paste('aegisub-mcp ' + ws + ' too-short')
  await expect(sidebar.getByRole('alert')).toBeVisible()
  await expect(address).toHaveValue('')
  await expect(sidebar.locator('.mcp-connect')).toBeDisabled()
  await expect(toggle).toHaveAttribute('data-status', 'disconnected')
  expect(hellos).toHaveLength(0)

  const line = '  aegisub-mcp ' + ws + ' ' + token + '  \r\n'
  await paste(line)
  await expect(toggle).toHaveAttribute('data-status', 'connected')
  await expect(toggle).toHaveAttribute('data-activity-status', 'idle')
  await expect(sidebar.getByRole('alert')).toBeHidden()
  expect(hellos).toMatchObject([{ type: 'hello', version: 1, token }])
  await expect(address).toHaveValue(ws)
  await expect(sidebar.locator('.mcp-endpoint code')).toHaveText('http://127.0.0.1:17801/mcp')
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(token)

  await sidebar.locator('.mcp-connect').click()
  await expect(toggle).toHaveAttribute('data-status', 'disconnected')
  await expect(address).toBeEditable()
  await paste(line)
  await expect(toggle).toHaveAttribute('data-status', 'connected')
  expect(hellos).toHaveLength(2)
  expect(hellos[1]).toMatchObject({ type: 'hello', token })
})
