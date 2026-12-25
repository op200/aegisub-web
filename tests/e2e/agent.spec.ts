import { expect, test, type Page } from '@playwright/test'

function sseText(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

function sseToolCall(name: string, args: unknown): string {
  return [
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: `call_${name}`, function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n\n')
}

interface MockState {
  queue: Array<string | { status: number; body: string }>
  requests: string[]
}

async function installMockProvider(page: Page): Promise<MockState> {
  const state: MockState = { queue: [], requests: [] }
  await page.route('**/mock-openai/v1/chat/completions', async (route) => {
    const request = route.request()
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } })
      return
    }
    state.requests.push(request.postData() ?? '')
    const next = state.queue.shift()
    if (!next) {
      await route.fulfill({ status: 500, contentType: 'text/plain', body: 'mock queue empty' })
      return
    }
    if (typeof next !== 'string') {
      await route.fulfill({
        status: next.status,
        headers: { 'access-control-allow-origin': '*' },
        body: next.body,
      })
      return
    }
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*' },
      body: next,
    })
  })
  return state
}

async function openSidebar(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'AI Agent' }).click()
  await expect(page.locator('aside.agent-sidebar')).toBeVisible()
}

async function configureMockModel(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Model settings' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Model settings' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Add provider' }).click()
  await dialog.getByLabel(/Base URL/).fill('/mock-openai/v1')
  await dialog.getByLabel(/API Key/).fill('sk-test')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('.agent-model-select option:checked')).toContainText('GPT-6.2 Sol')
}

async function enableMediaCapabilities(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Model settings' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Model settings' })
  await expect(dialog).toBeVisible()
  const currentModelCard = dialog.locator('.agent-model-card.current')
  await currentModelCard.getByLabel('Supports audio input').check()
  await currentModelCard.getByLabel('Supports video input').check()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
}

async function newChat(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'New chat' }).click()
}

async function sendMessage(page: Page, text: string): Promise<void> {
  const input = page.locator('.agent-input')
  await input.fill(text)
  await input.press('Enter')
}

test('toolbar reports Agent completion, error and interruption', async ({ page }) => {
  const mock = await installMockProvider(page)
  await page.goto('/')
  const agentToggle = page.locator('.agent-toggle')
  await expect(page.locator('.mcp-toggle + .agent-toggle')).toHaveCount(1)
  await expect(agentToggle).toHaveAttribute('data-status', 'idle')
  const iconColor = () =>
    agentToggle.locator('svg').evaluate((icon) => getComputedStyle(icon).color)
  const idleColor = await iconColor()

  await openSidebar(page)
  await configureMockModel(page)

  mock.queue = [sseText('STATUS_OK')]
  await sendMessage(page, 'Complete this request')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('STATUS_OK')
  await expect(agentToggle).toHaveAttribute('data-status', 'completed')
  const completedColor = await iconColor()
  expect(completedColor).not.toBe(idleColor)

  await newChat(page)
  mock.queue = [{ status: 500, body: 'mock provider failed' }]
  await sendMessage(page, 'Fail this request')
  await expect(page.locator('.agent-error')).toContainText('mock provider failed')
  await expect(agentToggle).toHaveAttribute('data-status', 'error')
  const errorColor = await iconColor()
  expect(errorColor).not.toBe(completedColor)

  await newChat(page)
  mock.queue = [sseToolCall('ask_user', { question: 'Wait for an answer' })]
  await sendMessage(page, 'Ask me a question')
  await expect(agentToggle).toHaveAttribute('data-status', 'running')
  const runningColor = await iconColor()
  expect(runningColor).not.toBe(errorColor)
  await expect(page.locator('.agent-question-card')).toContainText('Wait for an answer')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(agentToggle).toHaveAttribute('data-status', 'interrupted')
  const interruptedColor = await iconColor()
  expect(interruptedColor).not.toBe(runningColor)
  expect(
    new Set([idleColor, runningColor, completedColor, errorColor, interruptedColor]).size,
  ).toBe(5)
})

test('opens the agent sidebar, configures a model, resizes and persists state', async ({
  page,
}) => {
  await page.goto('/')
  await openSidebar(page)
  await expect(page.locator('.agent-sidebar')).toContainText('Configure a model to start')

  await configureMockModel(page)

  const sidebar = page.locator('aside.agent-sidebar')
  const before = await sidebar.boundingBox()
  expect(before?.width ?? 0).toBeGreaterThan(300)
  const sashBox = await page.locator('.agent-sash').boundingBox()
  // 竖屏下侧栏是抽屉，没有拖拽调宽 sash
  if (sashBox && before) {
    await page.mouse.move(sashBox.x + sashBox.width / 2, sashBox.y + sashBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(sashBox.x - 80, sashBox.y + sashBox.height / 2, { steps: 6 })
    await page.mouse.up()
    const after = await sidebar.boundingBox()
    expect(after?.width ?? 0).toBeGreaterThan(before.width + 50)
  }

  await page.reload()
  await expect(sidebar).toBeVisible()
  await expect(page.locator('.agent-model-select option:checked')).toContainText('GPT-6.2 Sol')
  if (sashBox && before) {
    const restored = await sidebar.boundingBox()
    expect(restored?.width ?? 0).toBeGreaterThan(before.width + 40)
  }
})

test('fetches models from /v1/models and sends reasoning effort and top_p', async ({ page }) => {
  const mock = await installMockProvider(page)
  await page.route('**/mock-openai/v1/models', async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*' } })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-6.2-sol', object: 'model', created: 1, owned_by: 'openai' },
          { id: 'acme-custom-chat', object: 'model', created: 2, owned_by: 'acme' },
          { id: 'text-embedding-3-large', object: 'model', created: 3, owned_by: 'openai' },
        ],
      }),
    })
  })
  await page.goto('/')
  await openSidebar(page)
  await page.getByRole('button', { name: 'Model settings' }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Model settings' })
  await dialog.getByRole('button', { name: 'Add provider' }).click()
  await dialog.getByLabel(/Base URL/).fill('/mock-openai/v1')
  await dialog.getByLabel(/API Key/).fill('sk-test')
  await dialog.getByRole('button', { name: 'Fetch models' }).click()
  const panel = dialog.locator('.agent-fetch-panel')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText('gpt-6.2-sol')
  await expect(panel).not.toContainText('text-embedding')
  await panel
    .locator('.agent-fetch-item', { hasText: 'acme-custom-chat' })
    .getByRole('checkbox')
    .check()
  await dialog.getByRole('button', { name: /Add selected/ }).click()
  const customCard = dialog.locator('.agent-model-card').last()
  await expect(customCard.getByLabel('Model ID')).toHaveValue('acme-custom-chat')
  await expect(customCard.getByLabel('Context window (tokens)')).toHaveValue('128000')
  // 已获取的模型可在模型 ID 下拉中选择，选择后自动回填元数据
  await customCard.locator('.agent-combo-toggle').first().click()
  await expect(customCard.locator('.agent-combo-menu')).toContainText('gpt-6.2-sol')
  await expect(customCard.locator('.agent-combo-menu')).toContainText('acme-custom-chat')
  await customCard
    .locator('.agent-combo-menu .agent-combo-option', { hasText: 'gpt-6.2-sol' })
    .click()
  await expect(customCard.getByLabel('Model ID')).toHaveValue('gpt-6.2-sol')
  await expect(customCard.getByLabel('Context window (tokens)')).toHaveValue('1050000')
  // 思考强度下拉包含模型支持的档位，也支持手动输入
  await customCard.locator('.agent-combo-toggle').nth(1).click()
  await expect(customCard.locator('.agent-combo-menu')).toContainText('xhigh')
  await customCard.locator('.agent-combo-menu .agent-combo-option', { hasText: 'xhigh' }).click()
  await expect(customCard.getByLabel('Reasoning effort')).toHaveValue('xhigh')
  await customCard.getByLabel('Reasoning effort').fill('high')
  await customCard.getByLabel('Model ID').fill('acme-custom-chat')
  await expect(customCard.getByLabel('Context window (tokens)')).toHaveValue('128000')
  await customCard.getByLabel('Top P').fill('0.9')
  await customCard.getByLabel('Current model').check()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.locator('.agent-model-select option:checked')).toContainText('Acme Custom Chat')

  mock.requests = []
  mock.queue = [sseText('PARAMS_OK')]
  await sendMessage(page, 'hello')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('PARAMS_OK')
  expect(mock.requests[0]).toContain('"reasoning_effort":"high"')
  expect(mock.requests[0]).toContain('"top_p":0.9')
})

test('runs the agent loop with tools, approval, run_js and screenshots', async ({ page }) => {
  test.setTimeout(120_000)
  const mock = await installMockProvider(page)
  await page.goto('/')

  // 准备 Dummy Video，供视频截图测试使用
  await page.getByRole('menuitem', { name: 'Video', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Use Dummy Video...' }).click()
  const dummyDialog = page.getByRole('dialog', { name: 'Dummy video options' })
  await expect(dummyDialog).toBeVisible()
  await dummyDialog.getByRole('button', { name: 'OK' }).click()

  await openSidebar(page)
  await configureMockModel(page)

  // 1. 只读工具调用 + 功能介绍注入 + 流式文本
  mock.queue = [sseToolCall('read_app_state', {}), sseText('STATE_OK')]
  await sendMessage(page, 'Read the current state')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('STATE_OK')
  await expect(page.locator('.agent-tool-card').last()).toContainText('read_app_state')
  await expect(page.locator('.agent-tool-card').last()).toContainText('Done')
  await expect(page.locator('.agent-intro-card')).toHaveCount(1)
  expect(mock.requests).toHaveLength(2)
  expect(mock.requests[0]).toContain('Aegisub Web Agent 功能介绍')
  expect(mock.requests[1]).toContain('"role":"tool"')

  // 2. run_js 在页面主上下文执行 + bridge 调用：写入后立即读回验证状态同步
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('run_js', {
      code: [
        'const doc = await api.subtitles.getDocument()',
        'await api.subtitles.apply([{ type: "updateCue", id: doc.cues[0].id, patch: { text: "Changed by JS" } }], "js edit")',
        'await api.media.seekVideo({ timeMs: 1000 })',
        'const after = await api.subtitles.read({ limit: 1 })',
        'const state = await api.state.getState()',
        'const media = await api.media.getState()',
        'return { text: after.cues[0].text, revision: state.document.revision, videoTime: media.video.timeMs, hasWindow: typeof window !== "undefined" }',
      ].join('\n'),
    }),
    sseText('JS_OK'),
  ]
  await sendMessage(page, 'Run JS')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('JS_OK')
  expect(mock.requests).toHaveLength(2)
  expect(mock.requests[1]).toContain('rpcCalls')
  expect(mock.requests[1]).toContain('getState')
  expect(mock.requests[1]).toContain('Changed by JS')
  expect(mock.requests[1]).toContain('videoTime')
  expect(mock.requests[1]).toContain('hasWindow')
  await expect(page.getByRole('textbox', { name: 'Subtitle text', exact: true })).toHaveValue(
    'Changed by JS',
  )

  // 3. 写工具默认直接执行（无审批模式）：修改 VFS 前触发自动保存检查点
  await newChat(page)
  await expect(page.locator('.agent-mode-select')).toHaveCount(0)
  mock.requests = []
  mock.queue = [
    sseToolCall('vfs', {
      action: 'writeText',
      path: '/agent-test.txt',
      content: 'hello from agent',
    }),
    sseText('VFS_OK'),
  ]
  await sendMessage(page, 'Write a VFS file')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('VFS_OK')
  await expect(page.locator('.agent-approval-card')).toHaveCount(0)
  await expect(page.locator('.agent-tool-card').last()).toContainText('Done')

  // 4. 再次修改字幕（revision 2），记录当前自动保存数量
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('run_js', {
      code: [
        'const doc = await api.subtitles.getDocument()',
        'await api.subtitles.apply([{ type: "updateCue", id: doc.cues[0].id, patch: { text: "Second edit" } }], "second")',
        'const list = await api.vfs.list({ path: "/autosave" })',
        'return `EDIT2:${list.count}`',
      ].join('\n'),
    }),
    sseText('EDIT2_OK'),
  ]
  await sendMessage(page, 'Edit again')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('EDIT2_OK')
  expect(mock.requests[1]).toContain('EDIT2:1')
  await expect(page.getByRole('textbox', { name: 'Subtitle text', exact: true })).toHaveValue(
    'Second edit',
  )

  // 5. 自动保存节流：短时间内再次修改 VFS 不会产生新的自动保存文件
  await page.waitForTimeout(1100)
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('run_js', {
      code: [
        'await api.vfs.writeText({ path: "/agent-test2.txt", content: "x" })',
        'const list = await api.vfs.list({ path: "/autosave" })',
        'return `THROTTLE:${list.count}`',
      ].join('\n'),
    }),
    sseText('THROTTLE_OK'),
  ]
  await sendMessage(page, 'Write again quickly')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('THROTTLE_OK')
  expect(mock.requests[1]).toContain('THROTTLE:1')

  // 6. 兼容原自动保存间隔：把间隔调为 1 秒并等待后，下一次修改前会再保存一份
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('run_js', {
      code: [
        'await api.options.set({ key: "App/Auto/Save Every Seconds", value: 1 })',
        'await new Promise((resolve) => setTimeout(resolve, 1100))',
        'await api.vfs.writeText({ path: "/agent-test3.txt", content: "y" })',
        'const list = await api.vfs.list({ path: "/autosave" })',
        'return `INTERVAL:${list.count}`',
      ].join('\n'),
    }),
    sseText('INTERVAL_OK'),
  ]
  await sendMessage(page, 'Wait for autosave interval')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('INTERVAL_OK')
  expect(mock.requests[1]).toContain('INTERVAL:2')

  // 7. 读取页面源码（read_source / source API）
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('read_source', { action: 'read', path: 'src/agent/jsRunner.ts' }),
    sseText('SOURCE_OK'),
  ]
  await sendMessage(page, 'Agent 的 run_js 是怎么实现的？')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('SOURCE_OK')
  expect(mock.requests[1]).toContain('runJsInPage')
  expect(mock.requests[1]).toContain('页面主上下文')
  await expect(page.locator('.agent-tool-card').last()).toContainText('read_source')

  // 8. 视频截图（full = 视频 + 字幕），图片内存直传给模型
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('screenshot', { target: 'video', kind: 'full', width: 320, height: 180 }),
    sseText('SHOT_OK'),
  ]
  await sendMessage(page, 'Screenshot the video')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('SHOT_OK', {
    timeout: 45_000,
  })
  expect(mock.requests).toHaveLength(2)
  expect(mock.requests[1]).toContain('"type":"image_url"')
  expect(mock.requests[1]).toContain('data:image/png;base64,')
  await expect(page.locator('.agent-tool-card').last()).toContainText('Done')

  // 9. UI 窗口截图（DOM 栅格化），图片同样直传
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('screenshot', { target: 'ui', scope: 'window', maxWidth: 640 }),
    sseText('UI_OK'),
  ]
  await sendMessage(page, 'Screenshot the UI')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('UI_OK', {
    timeout: 45_000,
  })
  expect(mock.requests).toHaveLength(2)
  expect(mock.requests[1]).toContain('"type":"image_url"')
  expect(mock.requests[1]).toContain('data:image/png;base64,')

  // 10. 读取合成音频指定时间范围：WAV 以 input_audio 随工具结果直传模型
  await newChat(page)
  await enableMediaCapabilities(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('run_command', { id: 'audio/open/noise' }),
    sseToolCall('read_media', {
      kind: 'audio',
      startMs: 0,
      endMs: 500,
      sampleRate: 8000,
      channels: 1,
    }),
    sseText('AUDIO_OK'),
  ]
  await sendMessage(page, 'Listen to 0-500ms of the audio')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('AUDIO_OK', {
    timeout: 45_000,
  })
  expect(mock.requests).toHaveLength(3)
  expect(mock.requests[2]).toContain('"type":"input_audio"')
  expect(mock.requests[2]).toContain('"format":"wav"')
  expect(mock.requests[2]).toContain('"data":"UklGR')
  expect(mock.requests[2]).toContain('音频输入=是')
  expect(mock.requests[2]).toContain('视频输入=是')
  await expect(page.locator('.agent-tool-card').last()).toContainText('Done')

  // 11. 读取视频指定时间范围：Dummy 视频降级为采样帧图随结果直传
  await newChat(page)
  mock.requests = []
  mock.queue = [
    sseToolCall('read_media', { kind: 'video', startMs: 0, endMs: 500, frames: 2 }),
    sseText('VIDEO_OK'),
  ]
  await sendMessage(page, 'Look at the video 0-500ms')
  await expect(page.locator('.agent-message.assistant').last()).toContainText('VIDEO_OK', {
    timeout: 45_000,
  })
  expect(mock.requests).toHaveLength(2)
  expect(mock.requests[1]).toContain('"type":"image_url"')
  expect(mock.requests[1]).toContain('data:image/jpeg;base64,')
  expect(mock.requests[1]).toContain('采样帧')
})
