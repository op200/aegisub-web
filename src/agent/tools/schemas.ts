/** 暴露给模型的工具定义（JSON Schema 与审批分级） */
import type { ToolDef } from '../types'

const schema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
})

const str = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'string',
  description,
  ...extra,
})
const num = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'number',
  description,
  ...extra,
})
const bool = (description: string) => ({ type: 'boolean', description })
const int = (description: string, extra: Record<string, unknown> = {}) => ({
  type: 'integer',
  description,
  ...extra,
})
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
      '读取应用与文档摘要（文档名/格式/修订号/行数/样式/选中与活动行号/媒体时间/帧率/已加载脚本/当前对话框）。选区同时包含 selectedRows（0 基行号）与 selectedLineNumbers（1 基显示行号）。',
    parameters: schema({}),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'read_subtitles',
    description:
      '读取当前字幕：支持行号范围、过滤条件、字段裁剪、分页与 format:"ass" 导出文本。修改前先读确认行 id 与内容。',
    parameters: schema({
      range: obj(
        {
          from: int('起始行号（0 基，含）'),
          to: int('结束行号（0 基，含）'),
        },
        '行号范围（0 基，含端点）',
      ),
      filter: obj({
        style: str('按样式名过滤'),
        actor: str('按 Actor 过滤'),
        textContains: str('文本包含（不区分大小写）'),
        comment: bool('是否注释行'),
      }),
      fields: arr(str('字段名'), '仅返回指定字段（如 ["id","startMs","endMs","text"]）'),
      limit: int('最多返回行数（默认 100）'),
      offset: int('跳过行数（默认 0）'),
      format: str('输出格式：json（默认）或 ass 文本', { enum: ['json', 'ass'] }),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'read_selection',
    description:
      '极简选区读取工具：读取当前字幕网格的选中状态与所选行数据。返回 0 基行号 rows（与 read_subtitles/select_lines 一致）、1 基显示行号 lineNumbers、活动行 activeRow/activeLineNumber、选中数量 count 及选中字幕行 cues（含 row、lineNumber 与完整 cue 字段）。用户说“我当前选中的字幕行/选中的这几行/当前选区”时，先调用本工具获取真实行号与内容。',
    parameters: schema({
      fields: arr(str('字段名'), '仅返回指定字段（如 ["id","startMs","endMs","text"]）'),
      limit: int('最多返回选中行数（默认 100）'),
      offset: int('跳过选中行数（默认 0）'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'edit_subtitles',
    description:
      '一次提交一组 CoreCommand（产生一个撤销点）。常用 updateCue：commands=[{"type":"updateCue","id":"<read_selection/read_subtitles 返回的行 id>","patch":{"text":"新字幕文本"}}]；patch 只填需要修改的字段，未修改字段必须省略，不要填 0/空字符串/false 占位（例如只改文本时 patch 只写 {"text":"..."}，否则可能覆盖时轴或样式）。patch 可含 layer/startMs/endMs/style/actor/marginL/marginR/marginV/effect/text/comment。其他类型：addCue/deleteCues/duplicateCues/moveCues/updateStyle/renameStyleReferences/addStyle/deleteStyle/reorderStyles/updateScriptInfo/addAttachment/deleteAttachment/updateProperties/sortCues/sortCuesBy/replaceDocument。',
    parameters: schema(
      {
        commands: arr(
          obj(
            {
              type: str('CoreCommand 类型', {
                enum: [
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
                ],
              }),
              id: str(
                '目标 id：updateCue 使用行 id（来自 read_selection/read_subtitles），updateStyle/deleteStyle 使用样式 id',
              ),
              ids: arr(str('id'), 'deleteCues/duplicateCues/moveCues/reorderStyles 的目标 id 列表'),
              patch: obj(
                {
                  layer: int('图层'),
                  startMs: num('开始时间（毫秒）'),
                  endMs: num('结束时间（毫秒）'),
                  style: str('样式名'),
                  actor: str('说话人'),
                  marginL: num('左边距'),
                  marginR: num('右边距'),
                  marginV: num('垂直边距'),
                  effect: str('特效'),
                  text: str('字幕文本（支持 \\N 换行与 {\\...} 标签）'),
                  comment: bool('是否注释行'),
                },
                '字段补丁：只填需要修改的字段（至少一个），未修改字段请省略，不要用 0/空字符串/false 占位；updateStyle/updateScriptInfo/updateProperties 按对应字段',
              ),
              cue: obj(
                {
                  startMs: num('开始时间（毫秒）'),
                  endMs: num('结束时间（毫秒）'),
                  style: str('样式名'),
                  actor: str('说话人'),
                  text: str('字幕文本'),
                  comment: bool('是否注释行'),
                },
                'addCue 的新行字段',
              ),
              afterId: str('addCue 插入到该行 id 之后'),
              beforeId: str('addCue 插入到该行 id 之前'),
              direction: int('moveCues 方向：-1 上移 / 1 下移'),
              name: str('样式名/附件名/属性名等'),
              from: str('renameStyleReferences 原名称'),
              to: str('renameStyleReferences 新名称'),
              group: str('附件分组：font 或 graphic'),
              column: str('sortCuesBy 排序列', {
                enum: ['start', 'end', 'style', 'actor', 'effect', 'layer'],
              }),
            },
            'CoreCommand 对象：按 type 提供对应字段；updateCue 必须包含 id 与 patch，例如 {"type":"updateCue","id":"...","patch":{"text":"新文本"}}',
          ),
          '要提交的命令列表（非空）',
        ),
        label: str('撤销点描述（默认 "agent edit"）'),
      },
      ['commands'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'select_lines',
    description: '设置字幕网格的选中行与活动行（可用 ids 或 0 基 indexes）。',
    parameters: schema({
      ids: arr(str('行 id'), '选中行 id 列表'),
      indexes: arr(int('0 基行号'), '选中行号列表（与 ids 二选一）'),
      active: {
        description: '活动行 id 或 0 基行号',
        type: ['string', 'integer'],
      },
      mode: str('选择模式：replace（默认）/ add / toggle', { enum: ['replace', 'add', 'toggle'] }),
    }),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'list_commands',
    description: '列出已注册命令的 id、标签、启用/勾选态与可用性，可按 query 过滤。',
    parameters: schema({
      query: str('按 id 或标签关键词过滤'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'run_command',
    description: '执行任意已注册命令（含 automation/lua/... 自动化宏命令）。',
    parameters: schema(
      {
        id: str('命令 id（可用 list_commands 查询）'),
      },
      ['id'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'vfs',
    description:
      '虚拟文件系统操作。action: list/read/readText/write/writeText/delete/mkdir/rename/copy/stat/exists。读操作：list/read/readText/stat/exists；写操作：write/writeText/delete/mkdir/rename/copy。',
    parameters: schema(
      {
        action: str('操作类型', {
          enum: [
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
          ],
        }),
        path: str('虚拟绝对路径（如 /automation/local/test.lua）'),
        to: str('目标路径（rename/copy 使用）'),
        content: str('文本内容（writeText 使用）'),
        base64: str('base64 字节（write 使用）'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'lua',
    description:
      'Automation 模块操作。action: list_scripts/load/unload/reload/run_macro/run_script/run_filter。run_script 可直接提供 code 运行临时 Lua/MoonScript（可指定 macro 与 keep 保留为项目本地脚本）。',
    parameters: schema(
      {
        action: str('操作类型', {
          enum: [
            'list_scripts',
            'load',
            'unload',
            'reload',
            'run_macro',
            'run_script',
            'run_filter',
          ],
        }),
        path: str('脚本 VFS 路径（load/unload/reload/run_macro/run_filter 的 script）'),
        script: str('脚本标识（key 或文件名，run_macro/run_filter 使用）'),
        macro: str('宏名'),
        code: str('脚本代码（run_script 使用）'),
        filename: str('脚本文件名（run_script 使用）'),
        keep: bool('run_script 是否保留为项目本地脚本'),
        filter: str('导出过滤器名（run_filter 使用）'),
        config: obj({}, '过滤器配置表（run_filter 使用）'),
        selection: arr(str('行 id'), '选区行 id 列表'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'options',
    description: '读取或修改应用选项（仅 DEFAULT_CONFIG 中已存在的键，类型校验）。',
    parameters: schema(
      {
        action: str('get 或 set', { enum: ['get', 'set'] }),
        key: str('选项名（如 App/Show Toolbar）'),
        value: { description: '选项值（set 使用）' },
      },
      ['action', 'key'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'run_js',
    description:
      '直接在当前页面主上下文执行临时 async JS（CodeAct，无沙箱隔离）。代码是 async 函数体，可访问 window/document/fetch/XMLHttpRequest/WebSocket/EventSource/localStorage 等全部浏览器能力，可直接发送任意网络请求（支持浏览器支持的协议，受 CORS/混合内容/页面权限限制），并可 await 调用 api.<命名空间>.<方法>(...)，例如 api.subtitles.apply([...], "label")、api.media.seekVideo({timeMs: 1000})、api.media.readAudio({startMs:0, endMs:2000})、api.capture.video({kind:"full", width:640})。console.log 输出与返回值会被收集；超时/取消仅中断等待，无法终止同步死循环。',
    parameters: schema(
      {
        code: str('async 函数体 JS 代码；使用 api.* 调用 bridge API，返回 JSON 可序列化结果'),
        timeoutMs: int('超时毫秒（默认 60000，最大 300000）'),
      },
      ['code'],
    ),
    readOnly: false,
    risk: 'danger',
  },
  {
    name: 'web_request',
    description:
      '原生网络请求工具，支持浏览器支持的所有协议：ws:// 与 wss:// 使用 WebSocket（建立连接、发送消息、收集响应），其余协议（http/https/data/blob/file 等）交给浏览器 fetch（不限制协议白名单，是否允许由浏览器决定）。可自定义 method、headers、body/bodyBase64、contentType、credentials、redirect、mode、responseType（auto/text/json/base64）、timeoutMs、maxBytes，并可用 savePath 将响应保存到 VFS。仍受浏览器 CORS、混合内容与页面权限限制；需要 EventSource、XMLHttpRequest、多步自定义流程等复杂请求时，可直接用 run_js 调用浏览器 API。',
    parameters: schema(
      {
        url: str(
          '请求 URL（支持 http/https/ws/wss/data/blob/file 等浏览器支持的协议，可为相对路径）',
        ),
        method: str(
          'HTTP 方法（默认 GET；支持 POST/PUT/PATCH/DELETE/PROPFIND 等浏览器允许的任意方法）',
        ),
        headers: obj(
          {},
          '请求头对象，如 {"Authorization":"Bearer ...","Content-Type":"application/json"}',
        ),
        body: {
          description:
            '请求体：字符串原样发送；对象/数组/数字/布尔值按 JSON 序列化并自动设置 Content-Type（GET/HEAD 不能带 body）',
        },
        bodyBase64: str('二进制请求体（base64，设置后忽略 body）'),
        contentType: str('请求 Content-Type（body 存在且 headers 未指定时使用）'),
        responseType: str(
          '响应解析方式：auto（默认，按 Content-Type 自动判断）、text、json、base64',
          {
            enum: ['auto', 'text', 'json', 'base64'],
          },
        ),
        timeoutMs: int('超时毫秒（默认 30000，范围 1000..300000）'),
        maxBytes: int('读取响应字节上限（默认 2000000，最大 20000000；超出截断并标记 truncated）'),
        credentials: str('fetch credentials：omit / same-origin（默认）/ include', {
          enum: ['omit', 'same-origin', 'include'],
        }),
        redirect: str('fetch redirect：follow（默认）/ error / manual', {
          enum: ['follow', 'error', 'manual'],
        }),
        mode: str('fetch mode：cors（默认）/ same-origin / no-cors', {
          enum: ['cors', 'same-origin', 'no-cors'],
        }),
        savePath: str('把响应字节保存到 VFS 的路径（可选，如 /downloads/data.json）'),
        protocols: arr(str('WebSocket 子协议'), 'WebSocket protocols（仅 ws/wss）'),
        send: {
          description:
            'WebSocket 连接建立后发送的消息：字符串或字符串数组；对象/数组元素会自动 JSON 序列化',
          type: ['string', 'array', 'object', 'number', 'boolean'],
        },
        waitMs: int('WebSocket 打开后等待消息的毫秒数（默认 3000，范围 100..60000）'),
        maxMessages: int('WebSocket 最多收集的消息条数（默认 20，范围 1..200）'),
      },
      ['url'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'media',
    description:
      '媒体底层控制与查询。action: state/seek_video/seek_audio/seek_to_cue/play/pause/toggle_playback/timecodes/keyframes。seek 直接修改播放位置，不经过 UI 操作。需要读取真实音视频数据（指定时间范围）请用 read_media。',
    parameters: schema(
      {
        action: str('操作类型', {
          enum: [
            'state',
            'seek_video',
            'seek_audio',
            'seek_to_cue',
            'play',
            'pause',
            'toggle_playback',
            'timecodes',
            'keyframes',
          ],
        }),
        timeMs: num('时间（毫秒）'),
        frame: int('帧号'),
        kind: str('帧时间语义', { enum: ['exact', 'start', 'end'] }),
        snapKeyframe: bool('吸附到最近关键帧'),
        wait: bool('等待预览侧确认新时间'),
        id: str('字幕行 id（seek_to_cue）'),
        index: int('0 基行号（seek_to_cue）'),
        edge: str('行边缘', { enum: ['start', 'end'] }),
        startMs: num('查询范围起始毫秒'),
        endMs: num('查询范围结束毫秒'),
        startFrame: int('查询范围起始帧'),
        endFrame: int('查询范围结束帧'),
        limit: int('返回条数上限（默认 2000）'),
        enumerate: bool('CFR 时是否展开逐帧时间码'),
        includeTimes: bool('关键帧是否附带 timesMs'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'read_media',
    description:
      '读取当前已载入的视频/音频在指定时间范围的真实数据并随工具结果直传模型（不是只给文字）。kind:"audio" 读取音频片段（WAV）；"video" 读取视频片段（MP4/WebM，或采样帧降级）；"both" 同时读取画面与声音。时间范围用 startMs/endMs、startFrame/endFrame 或字幕行 cueId/cueIndex 指定；缺省从当前时间开始取 5 秒。未使用的字段请直接省略，不要填 0 占位（模型自动生成的 0 会被忽略）；指定 cueId/cueIndex 时优先使用该字幕行的时间范围。模型支持音频/视频时数据随工具结果直传（OpenAI Chat: input_audio + video_url；OpenAI Responses: input_audio，视频以采样帧+音频等价传递）；不支持时自动降级并说明原因。',
    parameters: schema(
      {
        kind: str('读取类型：audio / video / both', { enum: ['audio', 'video', 'both'] }),
        startMs: num('起始时间（毫秒）'),
        endMs: num('结束时间（毫秒）'),
        startFrame: int('起始帧号（需要已加载帧率/时间码）'),
        endFrame: int('结束帧号（含该帧）'),
        cueId: str('按字幕行 id 取该行时间范围'),
        cueIndex: int('按 0 基字幕行号取该行时间范围'),
        source: str('音频来源：auto（默认，优先已载入音频，否则视频音轨）/ audio / video', {
          enum: ['auto', 'audio', 'video'],
        }),
        sampleRate: int('音频采样率（默认 16000，范围 8000..48000）'),
        channels: int('音频声道数：1（默认单声道）或 2（立体声）', { enum: [1, 2] }),
        maxDurationMs: int('单次最大时长毫秒（音频默认 30000，视频默认 15000）'),
        width: int('视频输出宽度（默认按最大边 480 等比缩放）'),
        height: int('视频输出高度'),
        fps: int('视频录制帧率（默认 8）'),
        format: str('视频容器格式（默认 auto：MP4 优先，回退 WebM）', {
          enum: ['auto', 'mp4', 'webm'],
        }),
        frames: int('视频降级为采样帧时的帧数（默认 4，最大 8）'),
        inline: bool('是否把数据直接传给模型（默认 true；false 仅返回摘要/统计）'),
        saveAudioPath: str('同时保存音频 WAV 到 VFS 的路径（可选）'),
        saveVideoPath: str('同时保存视频（或帧降级时的首帧图片）到 VFS 的路径（可选）'),
      },
      ['kind'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'screenshot',
    description:
      '截图。target:"video" 截视频栏（kind: full=视频+字幕 / raw=仅视频 / subs=仅字幕透明底；默认直接复用视频栏现有截图管线，可指定 timeMs、frame、width、height，指定不同时间时临时寻址并恢复，timeMs 优先于 frame）；target:"ui" 截界面（scope/ref/selector/maxWidth，默认排除侧栏）。图片默认在内存中直传模型，不落盘；显式 savePath 才写 VFS。',
    parameters: schema(
      {
        target: str('截图目标：video 或 ui', { enum: ['video', 'ui'] }),
        kind: str('视频截图模式', { enum: ['full', 'raw', 'subs'] }),
        timeMs: num('视频截图时间（毫秒，默认当前时间；同时给出时优先于 frame）'),
        frame: int('视频截图帧号（与 timeMs 二选一，timeMs 优先）'),
        width: int('输出宽度（虚拟分辨率）'),
        height: int('输出高度（虚拟分辨率）'),
        format: str('图片格式', { enum: ['png', 'jpeg', 'webp'] }),
        quality: num('有损格式质量 0..1'),
        fit: str('画面适配方式', { enum: ['contain', 'stretch'] }),
        background: str('背景色（CSS 颜色，subs 透明底默认透明）'),
        inline: bool('是否把图片直接传给模型（默认 true）'),
        savePath: str('同时保存到 VFS 的路径（可选）'),
        scope: str('UI 截图范围', { enum: ['window', 'workspace', 'element', 'viewport'] }),
        ref: str('UI 元素引用号（ui_snapshot 返回）'),
        selector: str('UI 元素 CSS 选择器'),
        maxWidth: int('UI 截图最大输出宽度'),
      },
      ['target'],
    ),
    readOnly: false,
    risk: 'low',
  },
  {
    name: 'help',
    description:
      '查询 API 帮助与功能介绍。topic:"intro" 重读完整功能介绍；topic:"subtitles.apply" 或 "capture" 查看详细说明；search 按关键词搜索；无参数返回主题列表。',
    parameters: schema({
      topic: str('主题（命名空间或命名空间.方法，或 "intro" / "list"）'),
      search: str('关键词搜索'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ui_snapshot',
    description:
      '获取可交互 UI 元素快照（引用号、角色、可访问名、值/状态、坐标）。仅用于没有专门底层 API 的界面交互。',
    parameters: schema({
      scope: str('范围：window（默认）/ workspace / 某个 CSS 选择器'),
      maxNodes: int('最大节点数（默认 200）'),
    }),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ui_action',
    description:
      '对 UI 元素执行合成事件动作。action: click/dblclick/rightclick/hover/focus/blur/type/press/scroll/drag/select/setValue/waitFor。优先使用底层 API（字幕/媒体/截图/VFS/Lua），仅在无专门 API 的界面交互时使用。',
    parameters: schema(
      {
        action: str('动作类型', {
          enum: [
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
          ],
        }),
        ref: str('元素引用号（ui_snapshot 返回）'),
        selector: str('CSS 选择器'),
        x: num('坐标 X（client 坐标）'),
        y: num('坐标 Y（client 坐标）'),
        text: str('输入文本（type）'),
        key: str('按键（press，如 Enter / Escape / a）'),
        modifiers: {
          description: '修饰键（数组如 ["ctrl","shift"] 或对象 {ctrl,shift,alt,meta}）',
          type: ['array', 'object'],
        },
        deltaX: num('横向滚动量（scroll）'),
        deltaY: num('纵向滚动量（scroll）'),
        from: obj({ x: num('起点 X'), y: num('起点 Y') }, '拖拽起点'),
        to: obj({ x: num('终点 X'), y: num('终点 Y') }, '拖拽终点'),
        start: int('选区起点（select）'),
        end: int('选区终点（select）'),
        value: str('目标值（setValue）'),
        selectorWait: str('waitFor 选择器'),
        textWait: str('waitFor 文本'),
        gone: bool('waitFor 等待元素消失'),
        timeoutMs: int('waitFor 超时毫秒（默认 5000）'),
      },
      ['action'],
    ),
    readOnly: false,
    risk: 'write',
  },
  {
    name: 'todo_write',
    description: '更新侧栏待办清单卡片。',
    parameters: schema(
      {
        items: arr(
          obj({
            content: str('任务内容'),
            status: str('状态', { enum: ['pending', 'in_progress', 'completed'] }),
            priority: str('优先级', { enum: ['high', 'medium', 'low'] }),
          }),
          '待办项列表',
        ),
      },
      ['items'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'read_source',
    description:
      '读取本项目页面/Agent 自身源代码（构建时打包的 src/ 下 TS/TSX/CSS/JSON 与 源码架构.md）。当用户询问 Agent 功能、界面实现、API 用法或项目代码时，直接用它读取真实源码后再回答。action: list（列文件）/search（按文本或正则搜索，返回文件与行号）/read（按路径与行号范围读取）。',
    parameters: schema(
      {
        action: str('操作类型', { enum: ['list', 'search', 'read'] }),
        path: str(
          'list/search 的路径前缀，或 read 的完整路径，如 src/ui/components/AgentSidebar.tsx',
        ),
        prefix: str('list 的路径前缀'),
        query: str('search 的搜索文本（regex:true 时为正则）'),
        glob: str('search 的文件 glob，如 src/agent/**/*.ts'),
        regex: bool('search 是否按正则匹配'),
        caseSensitive: bool('search 是否区分大小写'),
        maxResults: int('search 最大匹配数（默认 40，最大 200）'),
        startLine: int('read 起始行号（1 基，含）'),
        endLine: int('read 结束行号（1 基，含）'),
        maxLines: int('read 单次最大行数（默认 400，最大 2000）'),
        limit: int('list 最大文件数'),
      },
      ['action'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'subagent',
    description:
      '启动只读子代理（独立上下文）执行分析/识别子任务，只把精简结论返回主代理，避免图片、音频、视频或长中间结果占用主对话上下文。强烈推荐用于：图像识别/OCR/画面内容理解、音频/视频识别与转写、长截图或多帧分析、长文本或多步只读调研。子代理可调用 screenshot、read_media、read_subtitles、read_selection、read_app_state、read_source、web_request、help 等只读工具，不能修改字幕/VFS/界面或询问用户。请在 task 中写清目标、时间范围/行号、需要返回的字段；需要视觉/音频/视频能力时用 model 指定「当前环境」中具备对应能力的已配置模型 id 或名称，省略则沿用当前模型；role 可标注任务类型（如“图像识别”“音频转写”）。',
    parameters: schema(
      {
        task: str('给子代理的完整任务说明：目标、必要上下文、时间范围/字幕行号、期望输出格式'),
        role: str('可选角色/任务类型，例如：图像识别、OCR、音频转写、视频分析'),
        model: str(
          '可选：指定已配置的模型 id 或名称（如 model-xxx 或 GPT-6.3 Astra），只填 id/名称，不要带括号或能力说明；省略沿用当前模型',
        ),
        maxSteps: int('子代理最大工具迭代次数（默认 12，范围 1..30）', { minimum: 1, maximum: 30 }),
      },
      ['task'],
    ),
    readOnly: true,
    risk: 'read',
  },
  {
    name: 'ask_user',
    description: '向用户提问并等待回答（可附带选项）。',
    parameters: schema(
      {
        question: str('问题文本'),
        options: arr(str('选项文本'), '可选项列表'),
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
