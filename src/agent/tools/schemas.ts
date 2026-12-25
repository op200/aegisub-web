/**
 * 暴露给模型的工具定义（JSON Schema 与审批分级）。MCP 和内置 Agent 共用此定义。
 * 工具文档面向 AI，描述保持精简，只写用途、必要约束和易错点。参数、返回值和最小示例按主题查询，避免重复。
 * 修改文档后检查实际返回长度和示例有效性。
 */
import type { ToolDef } from '../types'

const schema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
})

// 仅接受已声明的字段，便于模型发现参数拼写错误。
const strictSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  ...schema(properties, required),
  additionalProperties: false,
})

const scalar =
  (type: string) =>
  (description?: string, extra: Record<string, unknown> = {}) => ({
    type,
    ...(description ? { description } : {}),
    ...extra,
  })
const str = scalar('string')
const num = scalar('number')
const int = scalar('integer')
const bool = scalar('boolean')
const choices = (values: string[]) => ({ type: 'string', enum: values })
const obj = (properties: Record<string, unknown>, description?: string) => ({
  type: 'object',
  properties,
  ...(description ? { description } : {}),
})
const arr = (items: unknown, description?: string) => ({
  type: 'array',
  items,
  ...(description ? { description } : {}),
})

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'read_app_state',
    description:
      '查看文档修订、行数、样式、选区、媒体时间、帧率、脚本和对话框。selectedRows 从 0 计，selectedLineNumbers 从 1 计。',
    parameters: schema({}),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'read_subtitles',
    description: '按范围和条件读取字幕。编辑前先确认行 id 和内容。',
    parameters: schema({
      range: obj(
        {
          from: int(),
          to: int(),
        },
        '0 基行号，含首尾',
      ),
      filter: obj({
        style: str('样式名精确匹配'),
        actor: str('说话人精确匹配'),
        textContains: str('忽略大小写'),
        comment: bool('注释行'),
      }),
      fields: arr(str(), '仅返回指定字段，如 id、startMs、text'),
      limit: int('每页 1–5000 行，默认 100'),
      offset: int('默认 0，翻页传 nextOffset'),
      format: str('默认 json，ass 导出全文，忽略筛选和分页', { enum: ['json', 'ass'] }),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'read_selection',
    description:
      '处理选区时先读此工具。返回选中行 cues、数量和活动行。rows/activeRow 从 0 计，lineNumbers/activeLineNumber 从 1 计。',
    parameters: schema({
      fields: arr(str(), '仅返回指定字段，如 id、startMs、text'),
      limit: int('每页 1–5000 行，默认 100'),
      offset: int('默认 0，翻页传 nextOffset'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'edit_subtitles',
    description: '批量编辑，一个撤销点。先查行或样式 id。示例见 help 的 tool:edit_subtitles。',
    parameters: schema(
      {
        commands: arr(
          obj(
            {
              type: choices([
                'updateCue',
                'addCue',
                'deleteCues',
                'duplicateCues',
                'moveCues',
                'updateStyle',
                'renameStyleReferences',
                'addStyle',
                'deleteStyle',
                'reorderStyles',
                'updateScriptInfo',
                'addAttachment',
                'deleteAttachment',
                'updateProperties',
                'sortCues',
                'sortCuesBy',
                'replaceDocument',
              ]),
              id: str(
                'updateCue 用 read_selection 或 read_subtitles 的行 id，修改或删除样式用样式 id',
              ),
              ids: arr(str(), '删除、复制或移动行的 id，或重排样式的 id'),
              patch: obj(
                {
                  layer: int(),
                  startMs: num(),
                  endMs: num(),
                  style: str('样式名'),
                  fontName: str('updateStyle 字体族'),
                  actor: str('说话人'),
                  marginL: num(),
                  marginR: num(),
                  marginV: num('垂直边距'),
                  effect: str(),
                  text: str('用 \\N 换行，{\\...} 加标签'),
                  comment: bool('注释行'),
                  extra: obj({}),
                },
                '只填改动字段。行字段清零、清空或设 false 时单独提交。',
              ),
              cue: obj(
                {
                  startMs: num(),
                  endMs: num(),
                  style: str('样式名'),
                  actor: str('说话人'),
                  text: str(),
                  comment: bool('注释行'),
                },
                'addCue 新行，字段同 updateCue.patch',
              ),
              afterId: str('addCue 插在此行后'),
              beforeId: str('addCue 插在此行前'),
              direction: int('moveCues 用 -1 上移或 1 下移'),
              style: obj({ name: str() }, 'addStyle。其余字段见 subtitles.getStyles'),
              attachment: {
                ...schema(
                  { name: str(), group: choices(['font', 'graphic']), data: str('base64') },
                  ['name', 'group', 'data'],
                ),
                description: 'addAttachment 必填',
              },
              cues: arr(obj({}), 'replaceDocument 必填，整表替换，字段同 cue'),
              info: obj({}, 'replaceDocument 脚本头，值为字符串'),
              styles: arr(obj({}), 'replaceDocument 样式列表，空数组保留原样式'),
              name: str('deleteAttachment 附件名'),
              from: str('renameStyleReferences 原名'),
              to: str('renameStyleReferences 新名'),
              group: str('deleteAttachment 分组', { enum: ['font', 'graphic'] }),
              column: str('sortCuesBy 排序列', {
                enum: ['start', 'end', 'style', 'actor', 'effect', 'layer'],
              }),
            },
            '按 type 填写，updateCue 和 updateStyle 需 id、patch',
          ),
          '非空 CoreCommand 数组',
        ),
        label: str('撤销说明，默认 agent edit'),
      },
      ['commands'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'select_lines',
    description: '按 ids 或 indexes 选择字幕行，可指定活动行。',
    parameters: schema({
      ids: arr(str(), '行 id'),
      indexes: arr(int(), '0 基行号'),
      active: {
        description: '行 id 或 0 基行号',
        type: ['string', 'integer'],
      },
      mode: str('默认 replace', { enum: ['replace', 'add', 'toggle'] }),
    }),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'list_commands',
    description: '分页列出命令 ID、标签、说明、启用和勾选状态。',
    parameters: strictSchema({
      query: str('匹配命令 ID、标签或说明'),
      offset: int('翻页传 nextOffset', { minimum: 0, default: 0 }),
      limit: int('每页命令数', { minimum: 1, maximum: 100, default: 50 }),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'run_command',
    description: '执行已注册命令，包括 automation/lua/ 下的宏。',
    parameters: schema(
      {
        id: str('从 list_commands 获取'),
      },
      ['id'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'vfs',
    description: '读写虚拟文件系统。read 和 readText 均返回文本。',
    parameters: schema(
      {
        action: choices([
          'list',
          'read',
          'readText',
          'write',
          'writeText',
          'delete',
          'mkdir',
          'rename',
          'copy',
          'stat',
          'exists',
        ]),
        path: str('VFS 绝对路径，写操作必填且不能为根目录'),
        to: str('rename/copy 必填目标路径'),
        content: str('writeText 必填文本'),
        base64: str('write 必填二进制内容'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'fonts',
    description: '从 VFS 导入浏览器字体库并刷新预览。返回字体族名，不改字幕样式。',
    parameters: strictSchema(
      {
        action: choices(['import']),
        path: str('VFS 绝对路径（ttf/otf/ttc/woff/woff2/fon）'),
      },
      ['action', 'path'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'lua',
    description: '管理 Lua/MoonScript，执行宏或过滤器。run_script 默认执行首个注册宏。',
    parameters: schema(
      {
        action: choices([
          'list_scripts',
          'load',
          'unload',
          'reload',
          'run_macro',
          'run_script',
          'run_filter',
        ]),
        path: str('脚本 VFS 路径'),
        script: str('宏或过滤器所属脚本 key 或文件名，默认用 path'),
        macro: str('宏名'),
        code: str('run_script 源码'),
        filename: str('run_script 文件名'),
        keep: bool('保留为项目本地脚本'),
        filter: str('导出过滤器名'),
        config: obj({}, '过滤器配置'),
        apply: bool('run_filter 默认写回文档，false 跳过写回', { default: true }),
        selection: arr(str(), '选中行 id'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'options',
    description: '读写 DEFAULT_CONFIG 中已有选项，值类型须匹配。',
    parameters: schema(
      {
        action: choices(['get', 'set']),
        key: str('如 App/Show Toolbar'),
        value: { description: 'set 的新值' },
      },
      ['action', 'key'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'run_js',
    description:
      '在当前页面运行无沙箱 JS，可访问 DOM、存储和网络。任务结束后禁止新的 api.* 调用，页面代码可能继续执行。',
    parameters: schema(
      {
        code: str(
          'async 函数体，如 return await api.subtitles.getStyles()。返回值须可 JSON 序列化',
        ),
        timeoutMs: int('1000–300000，默认 60000'),
      },
      ['code'],
    ),
    readOnly: false,
    risk: 'danger',
  },
  {
    name: 'web_request',
    description:
      '在浏览器中请求网络。ws/wss 使用 WebSocket，其余协议用 fetch。受 CORS、混合内容和页面权限限制。多步交互用 run_js。',
    parameters: schema(
      {
        url: str('支持相对路径'),
        method: str('默认 GET'),
        headers: obj({}, 'fetch 请求头，WebSocket 忽略'),
        body: {
          description: '字符串原样发送，其余按 JSON 发送。GET/HEAD 禁用请求体',
        },
        bodyBase64: str('二进制请求体，优先于 body'),
        contentType: str('headers 未指定时的 Content-Type'),
        responseType: str('默认 auto，按 Content-Type 解析', {
          enum: ['auto', 'text', 'json', 'base64'],
        }),
        timeoutMs: int('1000–300000，fetch 默认 30000，WS 默认 max(10000, waitMs+5000)'),
        maxBytes: int('默认 2000000，最大 20000000，超出截断并标记 truncated'),
        credentials: str('默认 same-origin', {
          enum: ['omit', 'same-origin', 'include'],
        }),
        redirect: str('默认 follow', {
          enum: ['follow', 'error', 'manual'],
        }),
        mode: str('默认 cors', {
          enum: ['cors', 'same-origin', 'no-cors'],
        }),
        savePath: str('保存 fetch 响应的 VFS 路径'),
        protocols: arr(str(), 'WS 子协议'),
        send: {
          description: 'WS 打开后发送，数组逐项发送，非字符串按 JSON 编码',
          type: ['string', 'array', 'object', 'number', 'boolean'],
        },
        waitMs: int('WS 等待消息 100–60000，默认 3000'),
        maxMessages: int('WS 收集 1–200 条，默认 20'),
      },
      ['url'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'media',
    description: '控制播放、定位或查询时间码和关键帧。读取片段用 read_media。',
    parameters: schema(
      {
        action: choices([
          'state',
          'seek_video',
          'seek_audio',
          'seek_to_cue',
          'play',
          'pause',
          'toggle_playback',
          'timecodes',
          'keyframes',
        ]),
        timeMs: num('定位时间'),
        frame: int('视频帧号'),
        kind: str('帧时间语义', { enum: ['exact', 'start', 'end'] }),
        snapKeyframe: bool('取目标及之前最后一个关键帧，无则取首个'),
        wait: bool('最多等待播放头 1.5 秒'),
        id: str('seek_to_cue 行 id'),
        index: int('seek_to_cue 的 0 基行号'),
        edge: str('定位到行首或行尾', { enum: ['start', 'end'] }),
        startMs: num(),
        endMs: num(),
        startFrame: int(),
        endFrame: int(),
        limit: int('默认 2000，上限 10000'),
        enumerate: bool('展开恒定帧率的逐帧时间码'),
        includeTimes: bool('keyframes 返回 {frame,timeMs} 数组'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'read_media',
    description:
      '读取 WAV 音频、视频或两者。范围优先级为帧、毫秒、字幕行。省略无关字段，勿填 0 占位。默认从当前位置取 5 秒。模型不支持时改用采样帧或摘要。',
    parameters: schema(
      {
        kind: choices(['audio', 'video', 'both']),
        startMs: num(),
        endMs: num(),
        startFrame: int('需帧率或时间码'),
        endFrame: int('包含末帧'),
        cueId: str('字幕行 id'),
        cueIndex: int('0 基行号'),
        source: str('默认 auto，优先独立音频，其次视频音轨', {
          enum: ['auto', 'audio', 'video'],
        }),
        sampleRate: int('8000–48000 Hz，默认 16000'),
        channels: int('默认单声道', { enum: [1, 2] }),
        maxDurationMs: int('音频默认 30000，视频默认 15000'),
        width: int('默认按最长边 480 等比缩放'),
        height: int(),
        fps: int('默认 8'),
        format: str('默认 auto，优先 MP4，次选 WebM', {
          enum: ['auto', 'mp4', 'webm'],
        }),
        frames: int('降级采样帧数，默认 4，上限 8'),
        inline: bool('默认附带媒体，false 仅返回摘要'),
        saveAudioPath: str('WAV 的 VFS 路径'),
        saveVideoPath: str('视频或降级首帧的 VFS 路径'),
      },
      ['kind'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'screenshot',
    description: '截取视频帧或界面。视频临时定位后恢复，界面默认排除侧栏。',
    parameters: schema(
      {
        target: choices(['video', 'ui']),
        kind: str('full 含字幕，raw 原帧，subs 透明底字幕', { enum: ['full', 'raw', 'subs'] }),
        timeMs: num('默认当前时间，优先于 frame'),
        frame: int('视频帧号'),
        width: int('视频输出宽度'),
        height: int('视频输出高度'),
        format: choices(['png', 'jpeg', 'webp']),
        quality: num('有损质量 0–1'),
        fit: choices(['contain', 'stretch']),
        background: str('CSS 颜色，subs 默认透明'),
        inline: bool('默认附带图片'),
        savePath: str('视频截图写入此 VFS 路径'),
        scope: str('界面范围', { enum: ['window', 'workspace', 'element', 'viewport'] }),
        ref: str('ui_snapshot 元素引用'),
        selector: str('元素 CSS 选择器'),
        maxWidth: int('界面截图最大宽度'),
      },
      ['target'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'help',
    description: '查询工具、API 和命令用法。无参数列出主题。',
    parameters: strictSchema({
      topic: str('intro、list（方法索引）、tool:<name>、命名空间[.方法]、命令 ID 或 command:<id>'),
      search: str('检索文档，优先于 topic。搜命令用 list_commands'),
      offset: int('search 翻页传 nextOffset', { minimum: 0, default: 0 }),
      limit: int('每页搜索结果数', { minimum: 1, maximum: 50, default: 20 }),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ui_snapshot',
    description: '列出可交互元素的引用、角色、名称、状态和坐标。',
    parameters: schema({
      scope: str('window（默认）、workspace 或 CSS 选择器'),
      maxNodes: int('默认 200'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ui_action',
    description: '无专用 API 时，通过合成事件操作界面。按 ref、CSS 选择器或视口坐标定位。',
    parameters: schema(
      {
        action: choices([
          'click',
          'dblclick',
          'rightclick',
          'hover',
          'focus',
          'blur',
          'type',
          'press',
          'scroll',
          'drag',
          'select',
          'setValue',
          'waitFor',
        ]),
        ref: str('ui_snapshot 元素引用'),
        selector: str('CSS 选择器'),
        x: num(),
        y: num(),
        text: str('type 文本'),
        key: str('press 键名，如 Enter'),
        modifiers: {
          description: '键名数组或 {ctrl,shift,alt,meta} 布尔对象',
          type: ['array', 'object'],
        },
        deltaX: num(),
        deltaY: num(),
        from: obj({ x: num(), y: num() }, '拖拽起点'),
        to: obj({ x: num(), y: num() }, '拖拽终点'),
        start: int('select 起点'),
        end: int('select 终点'),
        value: str('setValue 新值'),
        selectorWait: str('waitFor 选择器'),
        textWait: str('waitFor 文本'),
        gone: bool('等待目标消失'),
        timeoutMs: int('waitFor 默认 5000'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'todo_write',
    description: '替换侧栏待办清单。',
    parameters: schema(
      {
        items: arr(
          obj({
            content: str(),
            status: choices(['pending', 'in_progress', 'completed']),
            priority: choices(['high', 'medium', 'low']),
          }),
        ),
      },
      ['items'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'read_source',
    description: '查阅构建时打包的项目源码和文档。list 列文件，search 返回匹配行，read 按行读取。',
    parameters: strictSchema(
      {
        action: choices(['list', 'search', 'read']),
        path: str('list/search 路径前缀，read 完整路径'),
        prefix: str('list 专用，优先于 path'),
        query: str('list 匹配路径，search 必填搜索文本'),
        glob: str('search 文件筛选，如 src/agent/**/*.ts'),
        regex: bool('search 使用正则'),
        caseSensitive: bool('search 区分大小写'),
        maxResults: int('search 每页默认 40，上限 200'),
        startLine: int('read 从 1 计，续读传 nextLine'),
        endLine: int('包含末行'),
        maxLines: int('read 默认 400，上限 2000'),
        limit: int('list 每页默认 300，上限 1000'),
        offset: int('list/search 翻页传 nextOffset', { minimum: 0, default: 0 }),
      },
      ['action'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'subagent',
    description: '委派 OCR、转写或调研，仅返回结论。需已配置模型。不能改字幕或写 VFS。',
    parameters: schema(
      {
        task: str('目标、上下文、时间或行号范围、期望输出'),
        role: str('任务角色'),
        model: str('按需选择支持相应媒体的已配置模型，仅填 id 或名称，默认沿用当前模型'),
        maxSteps: int('默认 12', { minimum: 1, maximum: 30 }),
      },
      ['task'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ask_user',
    description: '向用户提问并等待回答。',
    parameters: schema(
      {
        question: str(),
        options: arr(str(), '备选回答'),
      },
      ['question'],
    ),
    readOnly: true,
    risk: 'read',
  },
]

export function getToolDef(name: string): ToolDef | null {
  return TOOL_DEFS.find((tool) => tool.name === name) ?? null
}
