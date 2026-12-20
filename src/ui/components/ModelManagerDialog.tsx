import { ChevronDown, Eye, EyeOff, Plus, RefreshCw, Search, Trash2 } from 'lucide-react'
/** 模型管理对话框：自定义供应商/模型、协议、Base URL、API Key、参数与连通性测试 */
import { useMemo, useState } from 'react'

import { getAdapter } from '../../agent/providers'
import { prettifyModelLabel, resolveModelMetadata } from '../../agent/providers/modelsList'
import type {
  AgentConfig,
  ModelConfig,
  Protocol,
  ProviderConfig,
  ReasoningMode,
  RemoteModelInfo,
} from '../../agent/types'
import { tPlain } from '../i18n'
import { Dialog } from './dialogs'

interface PresetModel {
  model: string
  label: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsVision?: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
}

interface ProviderPreset {
  key: string
  name: string
  protocol: Protocol
  baseUrl: string
  models: PresetModel[]
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    key: 'openai',
    name: 'OpenAI',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      {
        model: 'gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        supportsVision: true,
      },
      {
        model: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
      },
    ],
  },
  {
    key: 'openai-responses',
    name: 'OpenAI (Responses API)',
    protocol: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    models: [
      {
        model: 'gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        supportsVision: true,
      },
      {
        model: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
      },
    ],
  },
  {
    key: 'anthropic',
    name: 'Anthropic',
    protocol: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com/v1',
    models: [
      {
        model: 'claude-sonnet-4-5',
        label: 'Claude Sonnet 4.5',
        contextWindow: 200000,
        maxOutputTokens: 16384,
      },
      {
        model: 'claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
        contextWindow: 200000,
        maxOutputTokens: 16384,
      },
    ],
  },
  {
    key: 'deepseek',
    name: 'DeepSeek',
    protocol: 'openai-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    models: [
      {
        model: 'deepseek-chat',
        label: 'DeepSeek Chat',
        contextWindow: 64000,
        maxOutputTokens: 8192,
      },
      {
        model: 'deepseek-reasoner',
        label: 'DeepSeek Reasoner',
        contextWindow: 64000,
        maxOutputTokens: 8192,
      },
    ],
  },
  {
    key: 'gemini',
    name: 'Google Gemini (OpenAI compatible)',
    protocol: 'openai-chat',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: [
      {
        model: 'gemini-2.5-flash',
        label: 'Gemini 2.5 Flash',
        contextWindow: 1000000,
        maxOutputTokens: 8192,
        supportsAudio: true,
      },
      {
        model: 'gemini-2.5-pro',
        label: 'Gemini 2.5 Pro',
        contextWindow: 1000000,
        maxOutputTokens: 8192,
        supportsAudio: true,
      },
    ],
  },
  {
    key: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai-chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [
      {
        model: 'openai/gpt-6.2-sol',
        label: 'GPT-6.2 Sol (OpenRouter)',
        contextWindow: 1050000,
        maxOutputTokens: 128000,
        supportsVision: true,
      },
      {
        model: 'anthropic/claude-sonnet-4.5',
        label: 'Claude Sonnet 4.5 (OpenRouter)',
        contextWindow: 200000,
      },
    ],
  },
  {
    key: 'qwen',
    name: '通义千问 DashScope',
    protocol: 'openai-chat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      { model: 'qwen-plus', label: 'Qwen Plus', contextWindow: 128000 },
      { model: 'qwen-max', label: 'Qwen Max', contextWindow: 32000 },
    ],
  },
  {
    key: 'qwen-omni',
    name: '通义千问 Omni（音视频）',
    protocol: 'openai-chat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: [
      {
        model: 'qwen3.8-omni-flash',
        label: 'Qwen3.8 Omni Flash',
        contextWindow: 1000000,
        maxOutputTokens: 8192,
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
      },
    ],
  },
  {
    key: 'moonshot',
    name: 'Moonshot Kimi',
    protocol: 'openai-chat',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: [{ model: 'moonshot-v1-8k', label: 'Moonshot v1 8k', contextWindow: 8192 }],
  },
  {
    key: 'zhipu',
    name: '智谱 GLM',
    protocol: 'openai-chat',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: [{ model: 'glm-4-flash', label: 'GLM-4 Flash', contextWindow: 128000 }],
  },
  {
    key: 'siliconflow',
    name: 'SiliconFlow',
    protocol: 'openai-chat',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [
      {
        model: 'deepseek-ai/DeepSeek-V3',
        label: 'DeepSeek V3 (SiliconFlow)',
        contextWindow: 64000,
      },
    ],
  },
  {
    key: 'ollama',
    name: 'Ollama (local)',
    protocol: 'openai-chat',
    baseUrl: 'http://localhost:11434/v1',
    models: [{ model: 'qwen2.5:7b', label: 'Qwen2.5 7B (Ollama)', contextWindow: 32768 }],
  },
  {
    key: 'lmstudio',
    name: 'LM Studio (local)',
    protocol: 'openai-chat',
    baseUrl: 'http://localhost:1234/v1',
    models: [{ model: 'local-model', label: 'Local model', contextWindow: 32768 }],
  },
  {
    key: 'custom-openai',
    name: 'Custom (OpenAI compatible)',
    protocol: 'openai-chat',
    baseUrl: '',
    models: [{ model: '', label: 'New model' }],
  },
  {
    key: 'custom-anthropic',
    name: 'Custom (Anthropic compatible)',
    protocol: 'anthropic-messages',
    baseUrl: '',
    models: [{ model: '', label: 'New model' }],
  },
]

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

function cloneConfig(config: AgentConfig): AgentConfig {
  return {
    providers: config.providers.map((provider) => ({
      ...provider,
      headers: provider.headers ? { ...provider.headers } : undefined,
      extraBody: provider.extraBody ? { ...provider.extraBody } : undefined,
    })),
    models: config.models.map((model) => ({
      ...model,
      extraBody: model.extraBody ? { ...model.extraBody } : undefined,
    })),
  }
}

function parseJsonObject(text: string, label: string): Record<string, unknown> | undefined {
  if (!text.trim()) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label}: expected a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function jsonText(value: Record<string, unknown> | undefined): string {
  return value && Object.keys(value).length ? JSON.stringify(value, null, 2) : ''
}

function formatTokenCount(value: number | undefined): string {
  if (!value || value <= 0) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  if (value >= 1000) return `${Math.round(value / 1000)}k`
  return String(value)
}

function modelFromRemote(providerId: string, info: RemoteModelInfo): ModelConfig {
  const meta = resolveModelMetadata(info.id, info)
  return {
    id: newId('model'),
    providerId,
    model: info.id,
    label: meta.label ?? info.id,
    contextWindow: meta.contextWindow,
    maxOutputTokens: meta.maxOutputTokens,
    supportsTools: meta.supportsTools !== false,
    supportsVision: meta.supportsVision === true,
    supportsAudio: meta.supportsAudio === true,
    supportsVideo: meta.supportsVideo === true,
  }
}

const STANDARD_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high']

function reasoningEffortOptions(model: ModelConfig, remote: RemoteModelInfo | undefined): string[] {
  const meta = remote ?? (model.model.trim() ? resolveModelMetadata(model.model.trim()) : undefined)
  const explicit = meta?.reasoningEfforts?.filter((value) => value.trim().length > 0)
  if (explicit?.length) return explicit
  if (meta?.reasoning) return STANDARD_REASONING_EFFORTS
  return []
}

interface RemoteModelsState {
  loading: boolean
  /** 获取面板是否展开（关闭后保留 models 供模型卡片下拉选择） */
  open?: boolean
  error?: string
  models?: RemoteModelInfo[]
  selected?: Record<string, boolean>
  filter?: string
}

interface ComboOption {
  value: string
  label?: string
}

function ComboInput({
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  label: string
  value: string
  options: ComboOption[]
  placeholder?: string
  onChange: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const hasOptions = options.length > 0
  return (
    <div className="agent-field">
      <span>{label}</span>
      <div
        className="agent-combo"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
        }}
      >
        <input
          aria-label={label}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          role="combobox"
          aria-expanded={hasOptions ? open : undefined}
          aria-autocomplete="list"
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false)
          }}
        />
        {hasOptions && (
          <button
            type="button"
            className="agent-combo-toggle"
            aria-label={tPlain('Toggle options')}
            onClick={() => setOpen((current) => !current)}
          >
            <ChevronDown size={13} />
          </button>
        )}
        {hasOptions && open && (
          <div className="agent-combo-menu" role="listbox">
            {options.map((option) => (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`agent-combo-option${option.value === value ? ' selected' : ''}`}
                onClick={() => {
                  onChange(option.value)
                  setOpen(false)
                }}
              >
                <span>{option.value}</span>
                {option.label && option.label !== option.value && (
                  <span className="agent-combo-label">{option.label}</span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

interface ModelManagerDialogProps {
  config: AgentConfig
  currentModelId: string
  onClose: () => void
  onSave: (config: AgentConfig, currentModelId: string) => void
}

export function ModelManagerDialog({
  config,
  currentModelId,
  onClose,
  onSave,
}: ModelManagerDialogProps) {
  const [draft, setDraft] = useState<AgentConfig>(() => cloneConfig(config))
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    () => config.providers[0]?.id ?? null,
  )
  const [draftCurrentModelId, setDraftCurrentModelId] = useState(currentModelId)
  const [providerJson, setProviderJson] = useState<
    Record<string, { headers: string; extraBody: string }>
  >(() => {
    const map: Record<string, { headers: string; extraBody: string }> = {}
    for (const provider of config.providers) {
      map[provider.id] = {
        headers: jsonText(provider.headers),
        extraBody: jsonText(provider.extraBody),
      }
    }
    return map
  })
  const [modelJson, setModelJson] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    for (const model of config.models) map[model.id] = jsonText(model.extraBody)
    return map
  })
  const [presetKey, setPresetKey] = useState(PROVIDER_PRESETS[0].key)
  const [showKey, setShowKey] = useState<Record<string, boolean>>({})
  const [errors, setErrors] = useState<string[]>([])
  const [testState, setTestState] = useState<
    Record<string, { testing: boolean; ok?: boolean; message?: string }>
  >({})
  const [remoteModels, setRemoteModels] = useState<Record<string, RemoteModelsState>>({})

  const selectedProvider = useMemo(
    () => draft.providers.find((provider) => provider.id === selectedProviderId) ?? null,
    [draft.providers, selectedProviderId],
  )
  const providerModels = useMemo(
    () => draft.models.filter((model) => model.providerId === selectedProviderId),
    [draft.models, selectedProviderId],
  )
  const existingModelIds = useMemo(
    () => new Set(providerModels.map((model) => model.model.trim()).filter(Boolean)),
    [providerModels],
  )
  const remoteState = selectedProviderId ? remoteModels[selectedProviderId] : undefined
  const fetchedModels = useMemo(() => remoteState?.models ?? [], [remoteState?.models])
  const fetchedById = useMemo(
    () => new Map(fetchedModels.map((model) => [model.id, model])),
    [fetchedModels],
  )
  const filteredRemoteModels = useMemo(() => {
    const models = remoteState?.models ?? []
    const keyword = (remoteState?.filter ?? '').trim().toLowerCase()
    if (!keyword) return models
    return models.filter(
      (model) =>
        model.id.toLowerCase().includes(keyword) ||
        (model.label ?? '').toLowerCase().includes(keyword),
    )
  }, [remoteState?.models, remoteState?.filter])
  const selectedRemoteCount = useMemo(() => {
    if (!remoteState?.models) return 0
    return remoteState.models.filter(
      (model) => remoteState.selected?.[model.id] && !existingModelIds.has(model.id),
    ).length
  }, [remoteState, existingModelIds])

  const updateProvider = (id: string, patch: Partial<ProviderConfig>) => {
    setDraft((current) => ({
      ...current,
      providers: current.providers.map((provider) =>
        provider.id === id ? { ...provider, ...patch } : provider,
      ),
    }))
    if ('baseUrl' in patch || 'protocol' in patch) {
      setRemoteModels((current) => {
        if (!current[id]) return current
        const next = { ...current }
        delete next[id]
        return next
      })
    }
  }

  const updateModel = (id: string, patch: Partial<ModelConfig>) => {
    setDraft((current) => ({
      ...current,
      models: current.models.map((model) => (model.id === id ? { ...model, ...patch } : model)),
    }))
  }

  const handleModelIdChange = (id: string, value: string) => {
    const remote = fetchedById.get(value.trim())
    if (!remote) {
      updateModel(id, { model: value })
      return
    }
    const meta = resolveModelMetadata(remote.id, remote)
    setDraft((current) => ({
      ...current,
      models: current.models.map((model) => {
        if (model.id !== id) return model
        const autoLabel =
          !model.label.trim() ||
          model.label === model.model ||
          model.label === prettifyModelLabel(model.model) ||
          model.label === resolveModelMetadata(model.model).label
        return {
          ...model,
          model: value,
          label: autoLabel ? (meta.label ?? value) : model.label,
          contextWindow: meta.contextWindow,
          maxOutputTokens: meta.maxOutputTokens,
          supportsTools: meta.supportsTools !== false,
          supportsVision: meta.supportsVision === true,
          supportsAudio: meta.supportsAudio === true,
          supportsVideo: meta.supportsVideo === true,
        }
      }),
    }))
  }

  const addProviderFromPreset = () => {
    const preset = PROVIDER_PRESETS.find((item) => item.key === presetKey) ?? PROVIDER_PRESETS[0]
    const providerId = newId('provider')
    const provider: ProviderConfig = {
      id: providerId,
      name: preset.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      apiKey: '',
      supportsStreamOptions: preset.protocol === 'openai-chat',
    }
    const models: ModelConfig[] = preset.models.map((item) => ({
      id: newId('model'),
      providerId,
      model: item.model,
      label: item.label,
      contextWindow: item.contextWindow ?? 128000,
      maxOutputTokens: item.maxOutputTokens ?? 8192,
      supportsTools: true,
      supportsVision: item.supportsVision ?? true,
      supportsAudio: item.supportsAudio ?? false,
      supportsVideo: item.supportsVideo ?? false,
    }))
    setDraft((current) => ({
      providers: [...current.providers, provider],
      models: [...current.models, ...models],
    }))
    setProviderJson((current) => ({
      ...current,
      [providerId]: { headers: '', extraBody: '' },
    }))
    setModelJson((current) => {
      const next = { ...current }
      for (const model of models) next[model.id] = ''
      return next
    })
    setSelectedProviderId(providerId)
    setDraftCurrentModelId((previous) => previous || models[0]?.id || '')
  }

  const deleteProvider = (id: string) => {
    const providers = draft.providers.filter((provider) => provider.id !== id)
    const models = draft.models.filter((model) => model.providerId !== id)
    setDraft({ providers, models })
    setDraftCurrentModelId((previous) =>
      models.some((model) => model.id === previous) ? previous : (models[0]?.id ?? ''),
    )
    if (selectedProviderId === id) setSelectedProviderId(providers[0]?.id ?? null)
  }

  const addModel = () => {
    if (!selectedProvider) return
    const model: ModelConfig = {
      id: newId('model'),
      providerId: selectedProvider.id,
      model: '',
      label: tPlain('New model'),
      contextWindow: 128000,
      maxOutputTokens: 8192,
      supportsTools: true,
      supportsVision: true,
      supportsAudio: false,
      supportsVideo: false,
    }
    setDraft((current) => ({ ...current, models: [...current.models, model] }))
    setModelJson((current) => ({ ...current, [model.id]: '' }))
    setDraftCurrentModelId((previous) => previous || model.id)
  }

  const deleteModel = (id: string) => {
    const remainingModels = draft.models.filter((model) => model.id !== id)
    setDraft({ ...draft, models: remainingModels })
    setDraftCurrentModelId((previous) =>
      previous === id ? (remainingModels[0]?.id ?? '') : previous,
    )
  }

  const collectConfig = (): AgentConfig => {
    const issues: string[] = []
    const providers = draft.providers.map((provider) => {
      const raw = providerJson[provider.id]
      let headers: Record<string, unknown> | undefined
      let extraBody: Record<string, unknown> | undefined
      try {
        headers = parseJsonObject(
          raw?.headers ?? jsonText(provider.headers),
          `${provider.name} headers`,
        )
        extraBody = parseJsonObject(
          raw?.extraBody ?? jsonText(provider.extraBody),
          `${provider.name} extraBody`,
        )
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error))
      }
      const next: ProviderConfig = {
        ...provider,
        headers: headers as Record<string, string> | undefined,
        extraBody,
      }
      return next
    })
    const models = draft.models.map((model) => {
      const raw = modelJson[model.id] ?? jsonText(model.extraBody)
      let extraBody: Record<string, unknown> | undefined
      try {
        extraBody = parseJsonObject(raw, `${model.label || model.model} extraBody`)
      } catch (error) {
        issues.push(error instanceof Error ? error.message : String(error))
      }
      return { ...model, extraBody }
    })
    if (issues.length) {
      setErrors(issues)
      throw new Error(issues.join('\n'))
    }
    setErrors([])
    return { providers, models }
  }

  const handleTest = async () => {
    if (!selectedProvider) return
    let clean: AgentConfig
    try {
      clean = collectConfig()
    } catch {
      return
    }
    const provider = clean.providers.find((item) => item.id === selectedProvider.id)
    const model = clean.models.find((item) => item.providerId === selectedProvider.id)
    if (!provider) return
    if (!model || !model.model.trim()) {
      setTestState((current) => ({
        ...current,
        [provider.id]: {
          testing: false,
          ok: false,
          message: tPlain('Please fill in a model ID first'),
        },
      }))
      return
    }
    setTestState((current) => ({ ...current, [provider.id]: { testing: true } }))
    const result = await getAdapter(provider.protocol).testConnection(provider, model)
    setTestState((current) => ({
      ...current,
      [provider.id]: { testing: false, ok: result.ok, message: result.message },
    }))
  }

  const handleFetchModels = async () => {
    if (!selectedProvider) return
    const provider = selectedProvider
    const baseUrl = provider.baseUrl.trim()
    if (!baseUrl) {
      setRemoteModels((current) => ({
        ...current,
        [provider.id]: {
          ...current[provider.id],
          loading: false,
          open: true,
          error: tPlain('Please fill in Base URL first'),
        },
      }))
      return
    }
    let headers = provider.headers
    try {
      const rawHeaders = providerJson[provider.id]?.headers
      if (rawHeaders !== undefined) {
        headers = parseJsonObject(rawHeaders, `${provider.name} headers`) as
          | Record<string, string>
          | undefined
      }
    } catch (error) {
      setRemoteModels((current) => ({
        ...current,
        [provider.id]: {
          ...current[provider.id],
          loading: false,
          open: true,
          error: error instanceof Error ? error.message : String(error),
        },
      }))
      return
    }
    const adapter = getAdapter(provider.protocol)
    if (!adapter.listModels) {
      setRemoteModels((current) => ({
        ...current,
        [provider.id]: {
          ...current[provider.id],
          loading: false,
          open: true,
          error: tPlain('This protocol does not support fetching models'),
        },
      }))
      return
    }
    setRemoteModels((current) => ({
      ...current,
      [provider.id]: {
        ...current[provider.id],
        loading: true,
        open: true,
        error: undefined,
        filter: current[provider.id]?.filter ?? '',
      },
    }))
    try {
      const models = await adapter.listModels({ ...provider, baseUrl, headers })
      const existingIds = new Set(
        draft.models
          .filter((model) => model.providerId === provider.id)
          .map((model) => model.model.trim())
          .filter(Boolean),
      )
      const selected: Record<string, boolean> = {}
      for (const model of models) {
        if (!existingIds.has(model.id) && model.known) selected[model.id] = true
      }
      setRemoteModels((current) => ({
        ...current,
        [provider.id]: {
          loading: false,
          open: true,
          models,
          selected,
          filter: current[provider.id]?.filter ?? '',
          ...(models.length === 0 ? { error: tPlain('No models returned by this endpoint.') } : {}),
        },
      }))
    } catch (error) {
      setRemoteModels((current) => ({
        ...current,
        [provider.id]: {
          ...current[provider.id],
          loading: false,
          open: true,
          error: error instanceof Error ? error.message : String(error),
        },
      }))
    }
  }

  const closeRemoteModels = () => {
    if (!selectedProviderId) return
    setRemoteModels((current) => {
      const state = current[selectedProviderId]
      if (!state) return current
      return { ...current, [selectedProviderId]: { ...state, open: false } }
    })
  }

  const toggleRemoteModel = (id: string, checked: boolean) => {
    if (!selectedProviderId) return
    setRemoteModels((current) => {
      const state = current[selectedProviderId]
      if (!state) return current
      return {
        ...current,
        [selectedProviderId]: {
          ...state,
          selected: { ...(state.selected ?? {}), [id]: checked },
        },
      }
    })
  }

  const setRemoteFilter = (value: string) => {
    if (!selectedProviderId) return
    setRemoteModels((current) => {
      const state = current[selectedProviderId]
      if (!state) return current
      return { ...current, [selectedProviderId]: { ...state, filter: value } }
    })
  }

  const setAllFilteredRemote = (checked: boolean) => {
    if (!selectedProviderId) return
    setRemoteModels((current) => {
      const state = current[selectedProviderId]
      if (!state?.models) return current
      const selected = { ...(state.selected ?? {}) }
      const keyword = (state.filter ?? '').trim().toLowerCase()
      for (const model of state.models) {
        if (existingModelIds.has(model.id)) continue
        if (
          keyword &&
          !model.id.toLowerCase().includes(keyword) &&
          !(model.label ?? '').toLowerCase().includes(keyword)
        ) {
          continue
        }
        selected[model.id] = checked
      }
      return { ...current, [selectedProviderId]: { ...state, selected } }
    })
  }

  const addSelectedRemoteModels = () => {
    if (!selectedProvider || !remoteState?.models) return
    const picked = remoteState.models.filter(
      (model) => remoteState.selected?.[model.id] && !existingModelIds.has(model.id),
    )
    if (!picked.length) return
    const added = picked.map((info) => modelFromRemote(selectedProvider.id, info))
    setDraft((current) => ({ ...current, models: [...current.models, ...added] }))
    setModelJson((current) => {
      const next = { ...current }
      for (const model of added) next[model.id] = ''
      return next
    })
    setDraftCurrentModelId((previous) => previous || added[0]?.id || '')
    setRemoteModels((current) => {
      const state = current[selectedProvider.id]
      if (!state) return current
      return { ...current, [selectedProvider.id]: { ...state, open: false } }
    })
  }

  const handleSave = () => {
    try {
      const clean = collectConfig()
      const nextCurrent = clean.models.some((model) => model.id === draftCurrentModelId)
        ? draftCurrentModelId
        : (clean.models[0]?.id ?? '')
      onSave(clean, nextCurrent)
      onClose()
    } catch {
      // errors 已在 collectConfig 中展示
    }
  }

  return (
    <Dialog
      title={tPlain('Model settings')}
      onClose={onClose}
      className="agent-models-dialog"
      footer={
        <>
          <button className="dialog-button primary" onClick={handleSave}>
            {tPlain('Save')}
          </button>
          <button className="dialog-button" onClick={onClose}>
            {tPlain('Cancel')}
          </button>
        </>
      }
    >
      <div className="agent-models-body">
        <aside className="agent-models-providers">
          <div className="agent-models-add">
            <select
              value={presetKey}
              onChange={(event) => setPresetKey(event.target.value)}
              aria-label={tPlain('Provider preset')}
            >
              {PROVIDER_PRESETS.map((preset) => (
                <option key={preset.key} value={preset.key}>
                  {preset.name}
                </option>
              ))}
            </select>
            <button className="dialog-button" onClick={addProviderFromPreset}>
              <Plus size={14} /> {tPlain('Add provider')}
            </button>
          </div>
          <div className="agent-models-provider-list">
            {draft.providers.length === 0 && (
              <p className="agent-hint">
                {tPlain('No providers yet. Choose a preset above and click Add.')}
              </p>
            )}
            {draft.providers.map((provider) => (
              <button
                key={provider.id}
                className={`agent-models-provider-item${provider.id === selectedProviderId ? ' active' : ''}`}
                onClick={() => setSelectedProviderId(provider.id)}
              >
                <strong>{provider.name || tPlain('Unnamed provider')}</strong>
                <span>{provider.protocol}</span>
              </button>
            ))}
          </div>
        </aside>

        <section className="agent-models-detail">
          {!selectedProvider && (
            <p className="agent-hint">
              {tPlain(
                'Select or add a provider on the left to configure it. API keys are stored only in this browser IndexedDB.',
              )}
            </p>
          )}
          {selectedProvider && (
            <>
              <div className="agent-form-grid">
                <label>
                  <span>{tPlain('Name')}</span>
                  <input
                    value={selectedProvider.name}
                    onChange={(event) =>
                      updateProvider(selectedProvider.id, { name: event.target.value })
                    }
                  />
                </label>
                <label>
                  <span>{tPlain('Protocol')}</span>
                  <select
                    value={selectedProvider.protocol}
                    onChange={(event) =>
                      updateProvider(selectedProvider.id, {
                        protocol: event.target.value as Protocol,
                      })
                    }
                  >
                    <option value="openai-chat">OpenAI Chat Completions</option>
                    <option value="openai-responses">OpenAI Responses API</option>
                    <option value="anthropic-messages">Anthropic Messages</option>
                  </select>
                </label>
                <label className="wide">
                  <span>{tPlain('Base URL')}</span>
                  <input
                    value={selectedProvider.baseUrl}
                    placeholder="https://api.openai.com/v1"
                    onChange={(event) =>
                      updateProvider(selectedProvider.id, { baseUrl: event.target.value })
                    }
                  />
                </label>
                <label className="wide">
                  <span>{tPlain('API Key')}</span>
                  <div className="agent-key-row">
                    <input
                      type={showKey[selectedProvider.id] ? 'text' : 'password'}
                      value={selectedProvider.apiKey}
                      autoComplete="off"
                      placeholder={tPlain('Stored locally only')}
                      onChange={(event) =>
                        updateProvider(selectedProvider.id, { apiKey: event.target.value })
                      }
                    />
                    <button
                      className="dialog-button"
                      onClick={() =>
                        setShowKey((current) => ({
                          ...current,
                          [selectedProvider.id]: !current[selectedProvider.id],
                        }))
                      }
                      title={
                        showKey[selectedProvider.id]
                          ? tPlain('Hide API key')
                          : tPlain('Show API key')
                      }
                      aria-label={
                        showKey[selectedProvider.id]
                          ? tPlain('Hide API key')
                          : tPlain('Show API key')
                      }
                    >
                      {showKey[selectedProvider.id] ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </label>
                {selectedProvider.protocol === 'openai-chat' && (
                  <label className="agent-check wide">
                    <input
                      type="checkbox"
                      checked={selectedProvider.supportsStreamOptions !== false}
                      onChange={(event) =>
                        updateProvider(selectedProvider.id, {
                          supportsStreamOptions: event.target.checked,
                        })
                      }
                    />
                    <span>
                      {tPlain('Send stream_options.include_usage (disable if incompatible)')}
                    </span>
                  </label>
                )}
                <label className="wide">
                  <span>{tPlain('Custom headers (JSON)')}</span>
                  <textarea
                    rows={2}
                    value={providerJson[selectedProvider.id]?.headers ?? ''}
                    placeholder='{ "X-Custom-Header": "value" }'
                    onChange={(event) =>
                      setProviderJson((current) => ({
                        ...current,
                        [selectedProvider.id]: {
                          headers: event.target.value,
                          extraBody: current[selectedProvider.id]?.extraBody ?? '',
                        },
                      }))
                    }
                  />
                </label>
                <label className="wide">
                  <span>{tPlain('Extra request body (JSON)')}</span>
                  <textarea
                    rows={2}
                    value={providerJson[selectedProvider.id]?.extraBody ?? ''}
                    placeholder='{ "service_tier": "fast" }'
                    onChange={(event) =>
                      setProviderJson((current) => ({
                        ...current,
                        [selectedProvider.id]: {
                          headers: current[selectedProvider.id]?.headers ?? '',
                          extraBody: event.target.value,
                        },
                      }))
                    }
                  />
                </label>
              </div>

              <div className="agent-models-actions">
                <button className="dialog-button" onClick={handleTest}>
                  {tPlain('Test connection')}
                </button>
                <button
                  className="dialog-button danger"
                  onClick={() => deleteProvider(selectedProvider.id)}
                >
                  <Trash2 size={14} /> {tPlain('Delete provider')}
                </button>
                {testState[selectedProvider.id] && (
                  <span
                    className={`agent-test-result${testState[selectedProvider.id].testing ? '' : testState[selectedProvider.id].ok ? ' ok' : ' fail'}`}
                  >
                    {testState[selectedProvider.id].testing
                      ? tPlain('Testing…')
                      : testState[selectedProvider.id].message}
                  </span>
                )}
              </div>

              <div className="agent-models-section-header">
                <strong>{tPlain('Models')}</strong>
                <div className="agent-models-section-actions">
                  <button
                    className="dialog-button"
                    onClick={handleFetchModels}
                    disabled={remoteState?.loading}
                  >
                    <RefreshCw size={14} />{' '}
                    {remoteState?.loading ? tPlain('Fetching models…') : tPlain('Fetch models')}
                  </button>
                  <button className="dialog-button" onClick={addModel}>
                    <Plus size={14} /> {tPlain('Add model')}
                  </button>
                </div>
              </div>
              {remoteState?.open && (
                <div className="agent-fetch-panel">
                  <div className="agent-fetch-head">
                    <strong>
                      {tPlain('Available models')}
                      {remoteState.models ? ` (${remoteState.models.length})` : ''}
                    </strong>
                    <div className="agent-fetch-actions">
                      {remoteState.models && remoteState.models.length > 0 && (
                        <>
                          <button
                            className="dialog-button"
                            onClick={() => setAllFilteredRemote(true)}
                          >
                            {tPlain('Select all')}
                          </button>
                          <button
                            className="dialog-button"
                            onClick={() => setAllFilteredRemote(false)}
                          >
                            {tPlain('Clear selection')}
                          </button>
                          <button
                            className="dialog-button primary"
                            onClick={addSelectedRemoteModels}
                            disabled={selectedRemoteCount === 0}
                          >
                            {tPlain('Add selected')} ({selectedRemoteCount})
                          </button>
                        </>
                      )}
                      <button className="dialog-button" onClick={closeRemoteModels}>
                        {tPlain('Close')}
                      </button>
                    </div>
                  </div>
                  {remoteState.loading && (
                    <p className="agent-hint">{tPlain('Fetching models…')}</p>
                  )}
                  {remoteState.error && (
                    <p className="agent-test-result fail">{remoteState.error}</p>
                  )}
                  {remoteState.models && remoteState.models.length > 0 && (
                    <>
                      <div className="agent-fetch-search">
                        <Search size={13} />
                        <input
                          value={remoteState.filter ?? ''}
                          placeholder={tPlain('Search models')}
                          onChange={(event) => setRemoteFilter(event.target.value)}
                        />
                      </div>
                      <div className="agent-fetch-list">
                        {filteredRemoteModels.slice(0, 200).map((info) => {
                          const added = existingModelIds.has(info.id)
                          const checked = added || remoteState.selected?.[info.id] === true
                          return (
                            <label
                              key={info.id}
                              className={`agent-fetch-item${added ? ' added' : ''}`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={added}
                                onChange={(event) =>
                                  toggleRemoteModel(info.id, event.target.checked)
                                }
                              />
                              <span className="agent-fetch-main">
                                <span className="agent-fetch-id">{info.id}</span>
                                <span className="agent-fetch-meta">
                                  {[
                                    info.label && info.label !== info.id ? info.label : null,
                                    `${formatTokenCount(info.contextWindow)} ctx`,
                                    info.maxOutputTokens
                                      ? `${formatTokenCount(info.maxOutputTokens)} out`
                                      : null,
                                    info.supportsTools ? 'tools' : null,
                                    info.supportsVision ? 'vision' : null,
                                    info.supportsAudio ? 'audio' : null,
                                    info.supportsVideo ? 'video' : null,
                                    info.reasoning ? 'reasoning' : null,
                                    added ? tPlain('Already added') : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              </span>
                            </label>
                          )
                        })}
                        {filteredRemoteModels.length === 0 && (
                          <p className="agent-hint">{tPlain('No matching models.')}</p>
                        )}
                        {filteredRemoteModels.length > 200 && (
                          <p className="agent-hint">
                            {tPlain('Showing first 200 matches; refine the search to see more.')}
                          </p>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
              <div className="agent-model-cards">
                {providerModels.length === 0 && (
                  <p className="agent-hint">{tPlain('No models yet. Click Add model.')}</p>
                )}
                {providerModels.map((model) => {
                  const remoteInfo = fetchedById.get(model.model.trim())
                  const effortOptions = reasoningEffortOptions(model, remoteInfo)
                  return (
                    <div
                      key={model.id}
                      className={`agent-model-card${model.id === draftCurrentModelId ? ' current' : ''}`}
                    >
                      <div className="agent-model-card-head">
                        <label className="agent-check">
                          <input
                            type="radio"
                            name="agent-current-model"
                            checked={model.id === draftCurrentModelId}
                            onChange={() => setDraftCurrentModelId(model.id)}
                          />
                          <span>{tPlain('Current model')}</span>
                        </label>
                        <button
                          className="dialog-button danger"
                          onClick={() => deleteModel(model.id)}
                          title={tPlain('Delete model')}
                          aria-label={tPlain('Delete model')}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                      <div className="agent-form-grid">
                        <label>
                          <span>{tPlain('Display name')}</span>
                          <input
                            value={model.label}
                            onChange={(event) =>
                              updateModel(model.id, { label: event.target.value })
                            }
                          />
                        </label>
                        <ComboInput
                          label={tPlain('Model ID')}
                          value={model.model}
                          placeholder="gpt-6.2-sol"
                          options={fetchedModels.map((info) => ({
                            value: info.id,
                            label: info.label,
                          }))}
                          onChange={(value) => handleModelIdChange(model.id, value)}
                        />
                        <label>
                          <span>{tPlain('Context window (tokens)')}</span>
                          <input
                            type="number"
                            min={1024}
                            step={1024}
                            value={model.contextWindow ?? ''}
                            onChange={(event) =>
                              updateModel(model.id, {
                                contextWindow:
                                  event.target.value === ''
                                    ? undefined
                                    : Number(event.target.value),
                              })
                            }
                          />
                        </label>
                        <label>
                          <span>{tPlain('Max output tokens')}</span>
                          <input
                            type="number"
                            min={1}
                            step={256}
                            value={model.maxOutputTokens ?? ''}
                            onChange={(event) =>
                              updateModel(model.id, {
                                maxOutputTokens:
                                  event.target.value === ''
                                    ? undefined
                                    : Number(event.target.value),
                              })
                            }
                          />
                        </label>
                        <label>
                          <span>{tPlain('Temperature')}</span>
                          <input
                            type="number"
                            min={0}
                            max={2}
                            step={0.1}
                            value={model.temperature ?? ''}
                            placeholder={tPlain('Provider default')}
                            onChange={(event) =>
                              updateModel(model.id, {
                                temperature:
                                  event.target.value === ''
                                    ? undefined
                                    : Number(event.target.value),
                              })
                            }
                          />
                        </label>
                        <label>
                          <span>{tPlain('Top P')}</span>
                          <input
                            type="number"
                            min={0}
                            max={1}
                            step={0.05}
                            value={model.topP ?? ''}
                            placeholder={tPlain('Provider default')}
                            onChange={(event) =>
                              updateModel(model.id, {
                                topP:
                                  event.target.value === ''
                                    ? undefined
                                    : Number(event.target.value),
                              })
                            }
                          />
                        </label>
                        <ComboInput
                          label={tPlain('Reasoning effort')}
                          value={model.reasoningEffort ?? ''}
                          placeholder={tPlain('Provider default')}
                          options={effortOptions.map((effort) => ({ value: effort }))}
                          onChange={(value) =>
                            updateModel(model.id, { reasoningEffort: value || undefined })
                          }
                        />
                        {selectedProvider.protocol === 'openai-responses' && (
                          <label>
                            <span>{tPlain('Reasoning mode')}</span>
                            <select
                              value={model.reasoningMode ?? 'standard'}
                              onChange={(event) =>
                                updateModel(model.id, {
                                  reasoningMode: event.target.value as ReasoningMode,
                                })
                              }
                            >
                              <option value="standard">{tPlain('Standard (default)')}</option>
                              <option value="pro">Pro</option>
                            </select>
                          </label>
                        )}
                        <p className="agent-hint wide">
                          {tPlain(
                            'Reasoning effort is sent as reasoning_effort (OpenAI Chat), reasoning.effort (Responses), or output_config.effort (Anthropic); pick a suggested value or type a custom one, and leave it empty for provider default. Common settings are available as form fields above; use JSON only for uncommon parameters.',
                          )}
                        </p>
                        <div className="agent-check-group">
                          <label className="agent-check">
                            <input
                              type="checkbox"
                              checked={model.supportsTools !== false}
                              onChange={(event) =>
                                updateModel(model.id, { supportsTools: event.target.checked })
                              }
                            />
                            <span>{tPlain('Supports tools')}</span>
                          </label>
                          <label className="agent-check">
                            <input
                              type="checkbox"
                              checked={model.supportsVision !== false}
                              onChange={(event) =>
                                updateModel(model.id, { supportsVision: event.target.checked })
                              }
                            />
                            <span>{tPlain('Supports vision (images)')}</span>
                          </label>
                          <label className="agent-check">
                            <input
                              type="checkbox"
                              checked={model.supportsAudio === true}
                              onChange={(event) =>
                                updateModel(model.id, { supportsAudio: event.target.checked })
                              }
                            />
                            <span>{tPlain('Supports audio input')}</span>
                          </label>
                          <label className="agent-check">
                            <input
                              type="checkbox"
                              checked={model.supportsVideo === true}
                              onChange={(event) =>
                                updateModel(model.id, { supportsVideo: event.target.checked })
                              }
                            />
                            <span>{tPlain('Supports video input')}</span>
                          </label>
                        </div>
                        {selectedProvider.protocol === 'openai-chat' &&
                          model.supportsVideo === true && (
                            <label className="wide">
                              <span>{tPlain('Video content part field')}</span>
                              <select
                                value={model.videoInputFormat ?? 'video_url'}
                                onChange={(event) =>
                                  updateModel(model.id, {
                                    videoInputFormat: event.target.value as
                                      | 'video_url'
                                      | 'input_video',
                                  })
                                }
                              >
                                <option value="video_url">
                                  video_url (OpenRouter / Qwen / vLLM)
                                </option>
                                <option value="input_video">input_video (legacy compatible)</option>
                              </select>
                            </label>
                          )}
                        <p className="agent-hint wide">
                          {tPlain(
                            'Audio/video capability is configured here and injected into the system prompt; models do not reliably know their own input modalities. OpenAI Chat sends input_audio + video_url; OpenAI Responses sends input_audio (video via sampled frames + audio); Anthropic does not support audio/video.',
                          )}
                        </p>
                        <label className="wide">
                          <span>{tPlain('Extra request body (JSON)')}</span>
                          <textarea
                            rows={2}
                            value={modelJson[model.id] ?? ''}
                            placeholder='{ "seed": 42 }'
                            onChange={(event) =>
                              setModelJson((current) => ({
                                ...current,
                                [model.id]: event.target.value,
                              }))
                            }
                          />
                        </label>
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
          {errors.length > 0 && (
            <div className="agent-form-errors" role="alert">
              {errors.map((message, index) => (
                <div key={index}>{message}</div>
              ))}
            </div>
          )}
        </section>
      </div>
    </Dialog>
  )
}
