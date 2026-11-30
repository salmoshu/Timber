// 应用设置：localStorage 持久化（Web 预览模式同样可用），变更即生效
import { DOC_FORMAT_GROUPS } from '@shared/types'
import { normalizeEditorWidth, normalizeFontStack, resolveFontStack } from '@shared/fontFamilies'
import { THEME_PALETTES as EDITOR_PALETTES, type ThemeId } from './themePalettes'
import { DEFAULT_AGENT_PREFERENCES, loadArchAgentPreferences, type ArchAgentPreferences } from './archAgentOptions'
export type { ThemeId } from './themePalettes'

// Keep Timber's stock appearance separate from the imported MarkText palettes.
// The settings swatches, editor and workspace use the same base colors.
export const THEME_PALETTES = {
  ...EDITOR_PALETTES,
  light: {
    ...EDITOR_PALETTES.light,
    background: '#fcfcfc', sidebar: '#f7f7f8', panel: '#ffffff',
    text: '#18181b', accent: '#1947ca', code: '#f1f1f3'
  },
  dark: {
    ...EDITOR_PALETTES.dark,
    background: '#111113', sidebar: '#0c0c0e', panel: '#19191c',
    text: '#f0f0f2', accent: '#9bb3ff', code: '#1c1c20', comment: '#9b9ba6'
  }
}

/** AI 服务配置（OpenAI 兼容接口，v0.6.3）：架构 AI 助手经此生成/解释；
 *  三项齐全时优先走该接口，否则回退本机 kimi / codex CLI */
export interface AiSettings {
  baseUrl: string
  apiKey: string
  model: string
  architecturePrompt: string
  architectureTimeoutMinutes: number
}

export const DEFAULT_ARCHITECTURE_TIMEOUT_MINUTES = 30
// Match the largest whole-minute value representable by Go's time.Duration (int64 nanoseconds).
export const MAX_ARCHITECTURE_TIMEOUT_MINUTES = Math.floor(2 ** 63 / 60_000_000_000)

const LEGACY_ARCHITECTURE_PROMPT = `完全基于当前项目的源码、配置和 Git 事实重新生成架构图，不要参考现有 AI 画布的命名、分组、布局或推测。

- 先识别系统入口、核心业务模块、数据模型、外部服务和主要调用链，优先保留主流程。
- 每个组件和连接都必须有源码或配置证据；没有证据的关系省略，不要编造服务、模块或依赖。
- 以调用方 → 入口 → 核心业务 → 数据/外部依赖组织结构，控制为 4～12 个组件，文字简短，避免交叉与遮挡。
- 这是全量再生成，不是局部调整。输出完整 archify spec，不输出解释文字。`

const PREVIOUS_ARCHITECTURE_PROMPT = `完全基于当前项目的源码、配置和可用的 Git 事实重新生成架构图，不要参考现有 AI 画布的命名、分组、布局或推测。

- 画一张信息充足的系统架构图，不要把它简化成一条主流程。先盘点子系统、入口与接口、业务与公共模块、数据存储、后台任务、消息通道及外部集成，保留项目中实际存在且职责独立的部分。
- 用边界组织服务、进程、包或部署单元。在分组内保留关键子模块的职责和技术，用有方向的连线展示调用、数据读写、消息或 IPC 等依赖。主路径之外的重要支撑关系、跨边界连接和并行路径也要呈现。
- 按项目规模决定组件数量，不要为了凑固定数量而省略模块或拆碎实现。只聚合职责相同的内部细节，缩短文字、拉开分组和连线的间距，保持图可读。
- 每个组件、边界和连接均须有源码、配置或静态分析证据。无法确认的关系不画，不用虚构的服务或协议补全。
- 这是全量再生成，输出一份完整、可渲染的 archify architecture spec。不输出解释文字。`

const PREVIOUS_RUNTIME_PROMPT = `基于当前项目的源码和可验证的运行关系，重新生成一张「运行时核心架构图」。读者应能一眼看懂数据从哪里进、在哪里做解算决策、定位结果从哪里出。不要按目录、类名或依赖清单逐项画图。

StarRTK 和定位解算相关的术语仅用于源码证实适用的项目。其他项目按实际业务理解下文的解算决策和定位结果，使用自身的核心决策和输出。

1. 先找出主线。对 StarRTK，优先核实 RTCM 实时输入、RINEX 后处理输入、解码与历元处理、解算模式分派、定位结果选择与输出。入口在左，解算核心居中，结果在右。只有源码证实两路输入汇合时才合并。SPP、RTD 和 RTK 若是可选路径，就画成支路，不要串成固定顺序。

2. 只展开影响定位结果的细节。优先保留观测修正、差分观测、模糊度固定与回退等关键环节，前提是源码证实它们参与当前链路。用短标签标明真实的选择条件。通用矩阵运算、坐标工具、共享数据结构和解析库，默认并入所属模块的副标题，不单独画节点。

3. 不画 CMake、构建脚本、CI、打包发布、单元测试、回归测试、基准测试和文档，也不画与它们相连的边。构建配置可用来核实模块归属，但不属于运行流程。日志、性能监控、离线结果评估默认省略。运行配置若确实决定解算模式或门限，只在对应决策点标注。

4. 让主线最醒目。主链横向贯穿画布，少数关键连线使用 variant: "emphasis"，支路排在相关节点旁边，普通依赖线不加粗。保持有效内容接近 16:9，优先并排放置独立分支，避免重新堆成竖长图。

5. 输出前逐个检查节点。删掉它以后，读者是否会误解数据输入、解算过程、分支选择或结果输出？如果不会，就合并或省略。区分实际调用、数据传递和静态引用，不把 include 或链接关系画成运行流程。只输出完整、可渲染的 Archify architecture spec JSON。`

export const DEFAULT_ARCHITECTURE_PROMPT = `为当前项目生成一张系统架构总览，用于新入手该项目的工程师或者开发人员回顾项目的组成。先确定本图要解释的一个主要场景，让读者能顺着图看懂入口、核心处理、执行和输出。

1. 先定层级，再选节点。总览优先按服务、进程、子系统、设备或公开接口划分。一个子系统先画成一个节点，内部类、调度器和适配层写进副标题。配置、日志、监控和调试入口默认不单独占节点，除非它们就是本图主题。
2. 控制主画布的信息量。默认不超过 14 个节点、18 条连线，带文字的连线不超过 8 条。小项目不用凑数。超出时先合并同职责节点、去掉重复连线，或把内部细节拆到子图。保留理解主线所必需的反馈、仲裁和安全关系。
3. 先排主线，再摆支路。把主链放在同一横排的相邻列，支路贴近实际处理它的节点。同组节点占据连续的一片区域，组框不重叠。不要用一个「外部」大框同时包住左边的输入和右边的执行器。给回传和跨组连线留通道。
4. 把文字留给关键区别。每个节点用短名称和一条职责说明。只高亮少数主链连线。协议、命令和反馈仅在有区分价值时标注，不在双向线上重复写同一个协议。标签拥挤时先挪节点、缩短文字或去掉重复标签。
5. 以当前源码、运行配置和已确认的接口为准。参考图只借鉴分组、粒度和阅读顺序。输出前检查主线是否一眼可跟、分组是否交错、可选路径是否误画成必经路径。

只输出一份完整、可渲染的 Timber Archify 网格架构 JSON。每个节点占唯一的 row/col。`

export interface AppSettings {
  theme: ThemeId | 'system'
  /** Markdown 编辑器正文字号（px） */
  fontSize: number
  /** Markdown 编辑器正文的字体系列，可填写任意系统字体或 CSS 字体栈 */
  editorFontFamily: string
  /** Maximum editor column width: empty (fluid), px, ch, or %. */
  editorLineWidth: string
  /** Markdown 编辑器正文行高倍数 */
  lineHeight: number
  /** 代码块与源码编辑器字号（px） */
  codeFontSize: number
  /** 代码块与源码编辑器字体系列，可填写任意系统字体或 CSS 字体栈 */
  codeFontFamily: string
  /** 是否自动换行代码块 */
  wrapCodeBlocks: boolean
  codeBlockLineNumbers: boolean
  sourceCodeLineNumbers: boolean
  tabSize: number
  hideQuickInsertHint: boolean
  /** 文件树/搜索支持的文档格式组（key 见 DOC_FORMAT_GROUPS） */
  docFormats: string[]
  /** 自动保存延迟（ms） */
  autoSaveDelayMs: number
  /** 资源视图文件树按项目记忆：true=仅文档，无记录=全部源码文件（项目级化） */
  resourceFilterDocsByProject: Record<string, boolean>
  /** AI 服务（OpenAI 兼容接口） */
  ai: AiSettings
  aiAgent: ArchAgentPreferences
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  fontSize: 16,
  editorFontFamily: 'Open Sans',
  editorLineWidth: '',
  lineHeight: 1.6,
  codeFontSize: 14,
  codeFontFamily: 'DejaVu Sans Mono',
  wrapCodeBlocks: true,
  codeBlockLineNumbers: true,
  sourceCodeLineNumbers: true,
  tabSize: 2,
  hideQuickInsertHint: false,
  autoSaveDelayMs: 2000,
  docFormats: ['md', 'html', 'txt', 'word'],
  resourceFilterDocsByProject: {},
  ai: {
    baseUrl: '', apiKey: '', model: '', architecturePrompt: DEFAULT_ARCHITECTURE_PROMPT,
    architectureTimeoutMinutes: DEFAULT_ARCHITECTURE_TIMEOUT_MINUTES
  },
  aiAgent: DEFAULT_AGENT_PREFERENCES
}

const SETTINGS_KEY = 'timber-settings'

/** 清洗格式组勾选：剔除已下架的组（如 v0.4.5 移除的 json/yaml），清空则回默认 */
function normalizeFormats(raw: unknown): string[] {
  const valid = new Set(DOC_FORMAT_GROUPS.map((g) => g.key))
  const keys = Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && valid.has(k)) : []
  return keys.length > 0 ? keys : DEFAULT_SETTINGS.docFormats
}

/** 清洗项目级过滤表：只保留 boolean 值（旧版全局 resourceFilterDocs 字段自然丢弃） */
function normalizeFilterMap(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean' && k) out[k] = v
  }
  return out
}

/** 项目级过滤 key：远程项目带连接前缀；用路径而非随机 id，删了重加不丢状态 */
export function filterKeyForProject(p: { path: string; remoteId?: string }): string {
  return p.remoteId ? `${p.remoteId}:${p.path}` : p.path
}

/** 该项目的文件树是否仅显示文档（无记录 = false = 全部文件） */
export function filterDocsForProject(
  s: AppSettings,
  p: { path: string; remoteId?: string }
): boolean {
  return s.resourceFilterDocsByProject[filterKeyForProject(p)] === true
}

/** 迁移旧默认提示词和时限，保留用户自己编辑的提示词。 */
function normalizeAi(raw: unknown): AiSettings {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Partial<AiSettings> & { architectureOptimizeTimeoutMinutes?: unknown }
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const prompt = str(a.architecturePrompt).trim()
  const comparablePrompt = prompt.replace(/\r\n/g, '\n')
  const retiredDefault = [LEGACY_ARCHITECTURE_PROMPT, PREVIOUS_ARCHITECTURE_PROMPT, PREVIOUS_RUNTIME_PROMPT].includes(comparablePrompt)
  const timeout = a.architectureTimeoutMinutes ?? a.architectureOptimizeTimeoutMinutes
  return {
    baseUrl: str(a.baseUrl).trim(),
    apiKey: str(a.apiKey).trim(),
    model: str(a.model).trim(),
    architecturePrompt: !prompt || retiredDefault ? DEFAULT_ARCHITECTURE_PROMPT : prompt,
    architectureTimeoutMinutes: typeof timeout === 'number' && Number.isInteger(timeout) && timeout >= 1 &&
      timeout <= MAX_ARCHITECTURE_TIMEOUT_MINUTES ? timeout : DEFAULT_ARCHITECTURE_TIMEOUT_MINUTES
  }
}

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) {
      const saved = JSON.parse(raw) as Partial<Omit<AppSettings, 'theme'>> & {
        defaultMode?: unknown
        annPanelDefaultOpen?: unknown
        theme?: string
        /** 旧版本的字体开关 */
        serifFont?: boolean
      }
      delete saved.defaultMode
      delete saved.annPanelDefaultOpen
      const legacyEditorFont = saved.serifFont === true
        ? 'Source Han Serif SC, Noto Serif CJK SC, Georgia, Times New Roman'
        : saved.serifFont === false
          ? 'PingFang SC, Microsoft YaHei, Noto Sans CJK SC'
          : DEFAULT_SETTINGS.editorFontFamily
      const numberInRange = (value: unknown, fallback: number, min: number, max: number): number => {
        const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
        return Math.max(min, Math.min(max, n))
      }
      const fontValue = (value: unknown, fallback: string): string => {
        if (typeof value !== 'string') return fallback
        return normalizeFontStack(value)
      }
      return {
        ...DEFAULT_SETTINGS,
        ...saved,
        fontSize: numberInRange(saved.fontSize, DEFAULT_SETTINGS.fontSize, 12, 32),
        editorFontFamily: fontValue(saved.editorFontFamily, legacyEditorFont),
        editorLineWidth: normalizeEditorWidth(saved.editorLineWidth),
        lineHeight: numberInRange(saved.lineHeight, DEFAULT_SETTINGS.lineHeight, 1.2, 2),
        codeFontSize: numberInRange(saved.codeFontSize, DEFAULT_SETTINGS.codeFontSize, 12, 28),
        codeFontFamily: fontValue(saved.codeFontFamily, DEFAULT_SETTINGS.codeFontFamily),
        wrapCodeBlocks: saved.wrapCodeBlocks !== false,
        codeBlockLineNumbers: saved.codeBlockLineNumbers !== false,
        sourceCodeLineNumbers: saved.sourceCodeLineNumbers !== false,
        tabSize: typeof saved.tabSize === 'number' && [2, 4, 8].includes(saved.tabSize) ? saved.tabSize : DEFAULT_SETTINGS.tabSize,
        hideQuickInsertHint: saved.hideQuickInsertHint === true,
        theme: saved.theme === 'system' || isThemeId(saved.theme) ? saved.theme : 'light',
        docFormats: normalizeFormats(saved.docFormats),
        resourceFilterDocsByProject: normalizeFilterMap(saved.resourceFilterDocsByProject),
        ai: normalizeAi(saved.ai),
        aiAgent: loadArchAgentPreferences(saved.aiAgent)
      }
    }
  } catch {
    /* 损坏数据回退默认 */
  }
  return { ...DEFAULT_SETTINGS, aiAgent: loadArchAgentPreferences() }
}

export function saveSettings(s: AppSettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s))
}

/** 当前系统是否深色（跟随系统主题用） */
export function systemPrefersDark(): boolean {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && Object.hasOwn(THEME_PALETTES, value)
}

export function resolveTheme(theme: AppSettings['theme']): ThemeId {
  return theme === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : theme
}

export function isDarkTheme(theme: ThemeId): boolean {
  return THEME_PALETTES[theme].dark
}

function accentForeground(color: string, darkTheme: boolean): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)?.[1]
  if (!hex) return darkTheme ? '#09090b' : '#ffffff'
  const full = hex.length === 3 ? [...hex].map((channel) => channel.repeat(2)).join('') : hex
  const channel = (offset: number): number => {
    const value = Number.parseInt(full.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
  return luminance > 0.185 ? '#09090b' : '#ffffff'
}

export function themeProperties(theme: ThemeId): Record<string, string> {
  const palette = THEME_PALETTES[theme]
  const mix = (color: string, percent: number): string => `color-mix(in srgb, ${color} ${percent}%, transparent)`
  const surface = (percent: number, base: string): string => `color-mix(in srgb, ${palette.text} ${percent}%, ${base})`
  const stock = theme === 'light' || theme === 'dark'
  const properties: Record<string, string> = {
    '--ui-chrome': stock ? (palette.dark ? '#0e0e10' : '#fafafa') : palette.sidebar,
    '--ui-panel': palette.panel,
    '--ui-control': surface(palette.dark ? 6 : 4, palette.panel),
    '--ui-hover': mix(palette.text, palette.dark ? 9 : 6),
    '--ui-selected': surface(palette.dark ? 9 : 5, palette.sidebar),
    '--ui-stroke': mix(palette.text, stock ? 11 : 16),
    '--ui-field-stroke': mix(palette.text, palette.dark ? 26 : 24),
    '--ui-accent': palette.accent,
    '--ui-accent-contrast': accentForeground(palette.accent, palette.dark),
    '--ui-muted': stock ? (palette.dark ? '#a5a5af' : '#62626c') : mix(palette.text, 75),
    '--ui-secondary': stock ? (palette.dark ? '#bcbcc4' : '#51515a') : mix(palette.text, 82),
    '--Colors-KMBlue': palette.accent,
    '--Colors-KMBlue-hover': palette.accent,
    '--Colors-KMBlue-active': palette.accent,
    '--Others-KMBlue10': mix(palette.accent, 12),
    '--Others-KMBlueDisabled': mix(palette.accent, 40),
    '--Others-TextSelected': mix(palette.accent, 26),
    '--Others-LightBlueBg': mix(palette.accent, 12),
    '--Bg-Primary': palette.background,
    '--Bg-Primary-hover': surface(4, palette.background),
    '--Bg-Primary-active': surface(8, palette.background),
    '--Bg-Primary90': mix(palette.background, 90),
    '--Bg-Primary70': mix(palette.background, 85),
    '--Bg-Secondary': palette.sidebar,
    '--Bg-Secondary-hover': surface(6, palette.sidebar),
    '--Bg-Secondary-active': surface(10, palette.sidebar),
    '--Bg-Tertiary': palette.panel,
    '--Bg-Quaternary': palette.sidebar,
    '--Bg-GroundPC': palette.sidebar,
    '--Labels-Primary': palette.text,
    '--Labels-Secondary': mix(palette.text, 75),
    '--Labels-Tertiary': mix(palette.text, 58),
    '--Labels-Quaternary': mix(palette.text, 40),
    '--Separators-S1': mix(palette.text, 16),
    '--Separators-S1-hover': mix(palette.text, 22),
    '--Separators-S1-active': mix(palette.text, 28),
    '--Syntax-Keyword': palette.keyword,
    '--Syntax-String': palette.string,
    '--Syntax-Literal': palette.number,
    '--Syntax-Comment': palette.comment,
    '--Syntax-Metadata': palette.mark,
    '--Syntax-Punctuation': palette.punctuation,
    '--Syntax-Mark': palette.mark,
    '--code-background': palette.code,
    '--icon-color': palette.text,
    '--editor-color': palette.text,
    '--editor-color-80': mix(palette.text, 80),
    '--editor-color-50': mix(palette.text, 60),
    '--editor-color-30': mix(palette.text, 40),
    '--editor-color-10': mix(palette.text, 15),
    '--editor-color-04': mix(palette.text, 4),
    '--editor-bg-color': palette.background,
    '--code-block-bg-color': palette.code,
    '--float-bg-color': palette.panel
  }
  for (const [index, percent] of [5, 9, 18, 28].entries()) {
    for (const [suffix, extra] of [['', 0], ['-hover', 4], ['-active', 8]] as const)
      properties[`--Fills-F${index + 1}${suffix}`] = mix(palette.text, percent + extra)
  }
  return properties
}

// 跟随系统时监听系统主题切换，实时重应用外观
let systemThemeWatcher: (() => void) | null = null
let lastApplied: AppSettings | null = null

/** 把外观类设置应用到 DOM（主题、字号、宽度、字体经 CSS 变量生效） */
export function applyAppearance(s: AppSettings): void {
  lastApplied = s
  const root = document.documentElement
  const theme = resolveTheme(s.theme)
  root.dataset.theme = isDarkTheme(theme) ? 'dark' : 'light'
  root.dataset.palette = theme
  root.style.colorScheme = isDarkTheme(theme) ? 'dark' : 'light'
  for (const [property, value] of Object.entries(themeProperties(theme))) root.style.setProperty(property, value)
  root.style.setProperty('--reader-font-size', `${s.fontSize}px`)
  root.style.setProperty('--reader-line-height', `${s.lineHeight}`)
  root.style.setProperty('--editor-tab-size', `${s.tabSize}`)
  const width = normalizeEditorWidth(s.editorLineWidth)
  root.style.setProperty('--reader-width', width ? `min(100%, ${width})` : '100%')
  root.style.setProperty('--reader-font-family', resolveFontStack(s.editorFontFamily))
  root.style.setProperty('--code-font-family', resolveFontStack(s.codeFontFamily, true))
  root.style.setProperty('--md-code-font-size', `${s.codeFontSize}px`)
  root.style.setProperty('--md-code-line-height', `${s.lineHeight}`)
  if (!systemThemeWatcher) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (): void => {
      if (lastApplied?.theme === 'system') applyAppearance(lastApplied)
    }
    mq.addEventListener('change', onChange)
    systemThemeWatcher = () => mq.removeEventListener('change', onChange)
  }
}
