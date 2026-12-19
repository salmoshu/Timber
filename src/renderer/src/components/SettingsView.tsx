import { useEffect, useState } from 'react'
import type { UpdateStatusEvent, UpdaterPrefs } from '@shared/types'
import { DOC_FORMAT_GROUPS } from '@shared/types'
import { useStore } from '../store'
import { loadUpdaterPrefs, saveUpdaterPrefs } from '../utils/updater-prefs'
import { THEME_PALETTES, type ThemeId } from '../utils/settings'
import TypographySettings from './TypographySettings'
import EditorSettings from './EditorSettings'
import AgentSettings from './AgentSettings'
import ToolSettings from './ToolSettings'

type Section = 'appearance' | 'typography' | 'editor' | 'ai' | 'tools' | 'version'
const SECTIONS: Array<{ key: Section; icon: Section; label: string }> = [
  { key: 'appearance', icon: 'appearance', label: '外观' },
  { key: 'typography', icon: 'typography', label: '字体与排版' },
  { key: 'editor', icon: 'editor', label: '编辑器' },
  { key: 'ai', icon: 'ai', label: 'AI' },
  { key: 'tools', icon: 'editor', label: '工具与集成' },
  { key: 'version', icon: 'version', label: '版本' }
]

type ThemeChoice = ThemeId | 'system'
// Curation only affects discovery. The complete palette map still recognizes
// previously saved themes and keeps their appearance unchanged.
const THEME_GROUPS = [
  { label: '基础', choices: ['system', 'light', 'dark'] },
  { label: '精选', choices: ['rose-pine-dawn', 'nord', 'catppuccin-mocha', 'everforest-dark'] }
] as const satisfies readonly { label: string; choices: readonly ThemeChoice[] }[]
const OFFERED_THEMES = new Set<ThemeChoice>(THEME_GROUPS.flatMap(({ choices }) => [...choices]))

function ThemePicker({ value, onChange }: { value: ThemeChoice; onChange: (theme: ThemeChoice) => void }) {
  const legacy = value !== 'system' && !OFFERED_THEMES.has(value) ? THEME_PALETTES[value] : null
  return (
    <div className="theme-picker" role="group" aria-label="应用主题">
      {THEME_GROUPS.map(({ label, choices }) => (
        <div className="theme-category" key={label} role="group" aria-label={label}>
          <span className="theme-category-label">{label}</span>
          <div className="theme-options">
            {choices.map((id) => {
              const palette = id === 'system' ? null : THEME_PALETTES[id]
              return (
                <button key={id} type="button" data-theme-id={id}
                  className={`theme-option ${value === id ? 'active' : ''}`}
                  onClick={() => onChange(id)} aria-pressed={value === id}>
                  {palette ? (
                    <span className="theme-swatch" aria-hidden="true"
                      style={{ background: palette.background, color: palette.text, borderColor: palette.accent }}>
                      Aa<span style={{ background: palette.accent }} />
                    </span>
                  ) : (
                    <span className="theme-swatch" aria-hidden="true" style={{ borderColor: 'var(--line)' }}>
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="4.5" width="18" height="13" rx="2" />
                        <path d="M8 20h8m-4-2.5V20" />
                      </svg>
                    </span>
                  )}
                  {palette?.label ?? '跟随系统'}
                </button>
              )
            })}
          </div>
        </div>
      ))}
      {legacy && (
        <div className="st-hint theme-current-legacy" data-legacy-theme={value} role="status">
          当前沿用旧版主题「{legacy.label}」。改选后，此主题不再提供选择。
        </div>
      )}
    </div>
  )
}

function SettingsIcon({ section }: { section: Section }) {
  if (section === 'typography') return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m3 19 6-14 6 14M5.5 13h7M16 10h6m-3 0v9" /></svg>
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {section === 'appearance' ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" /></> : section === 'editor' ? <><path d="m15 4 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14Z" /></> : section === 'ai' ? <><path d="M12 3l1.8 4.9L18.7 9.7l-4.9 1.8L12 16.4l-1.8-4.9L5.3 9.7l4.9-1.8L12 3Z" /><path d="M18.5 14.5l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z" /></> : <><path d="M20 7a9 9 0 1 0 1 9M20 3v5h-5" /></>}
  </svg>
}

/** 设置视图：占据整个内容区——左侧栏位置放设置导航（关闭按钮在标题上方），主体部分放设置内容 */
export default function SettingsView() {
  const settings = useStore((s) => s.settings)
  const { setSetting } = useStore.getState()
  const requestedSection = useStore((s) => s.settingsSection)
  const [section, setSection] = useState<Section>(requestedSection ?? 'appearance')
  useEffect(() => { if (requestedSection) setSection(requestedSection) }, [requestedSection])

  // ---- 版本区状态 ----
  const bridge = window.timber
  const mac = bridge?.platform === 'darwin'
  const [appVersion, setAppVersion] = useState('')
  const [updaterState, setUpdaterState] = useState<UpdateStatusEvent | null>(null)
  const [updaterPrefs, setUpdaterPrefs] = useState<UpdaterPrefs>(loadUpdaterPrefs)
  const [checking, setChecking] = useState(false)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    bridge?.appVersion().then(setAppVersion).catch(() => {})
    setUpdaterPrefs(loadUpdaterPrefs())
    if (!bridge) return
    return bridge.onUpdateStatus((e) => {
      setUpdaterState((prev) => {
        if (e.type === 'download-progress') {
          return {
            ...e,
            version: e.version ?? prev?.version,
            percent: Math.max(prev?.percent ?? 0, e.percent ?? 0)
          }
        }
        if (e.type === 'update-downloaded') return { ...e, version: e.version ?? prev?.version, percent: 100 }
        return e
      })
      if (e.type === 'checking') {
        setChecking(true)
      } else {
        setChecking(false)
        if (e.type !== 'download-progress') setDownloading(false)
      }
    })
  }, [bridge])

  // Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') useStore.getState().closeSettings()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const handlePrefChange = (key: keyof UpdaterPrefs, value: boolean): void => {
    const next = { ...updaterPrefs, [key]: value }
    setUpdaterPrefs(next)
    saveUpdaterPrefs(next)
  }

  const handleUpdateAction = async (): Promise<void> => {
    if (!bridge) {
      useStore.getState().toast('info', '纯 Web 预览模式不支持检查更新')
      return
    }
    if (updaterState?.type === 'update-downloaded') {
      await bridge.updaterQuitAndInstall()
      return
    }
    if (updaterState?.type === 'update-available' && updaterState.downloadUrl) {
      await bridge.openInSystemBrowser(updaterState.downloadUrl)
      return
    }
    if (updaterState?.type === 'update-available' && !updaterPrefs.autoDownload) {
      if (downloading) return
      setDownloading(true)
      try {
        await bridge.updaterDownload()
      } catch {
        setDownloading(false)
      }
      return
    }
    setChecking(true)
    try {
      await bridge.updaterCheck()
    } catch (err) {
      setChecking(false)
      const raw = String(err instanceof Error ? err.message : err)
      const msg = raw.includes('Error:') ? raw.split('Error:').pop()!.trim() : raw
      useStore.getState().toast('info', msg)
    }
  }

  const downloaded = updaterState?.type === 'update-downloaded'
  const preparing = updaterState?.type === 'download-progress' && (updaterState.percent ?? 0) >= 99
  const downloadingNow =
    updaterState?.type === 'download-progress' ||
    downloading ||
    (updaterState?.type === 'update-available' && updaterPrefs.autoDownload)

  const toggleFormat = (key: string): void => {
    const cur = settings.docFormats
    if (cur.includes(key)) {
      if (cur.length === 1) {
        useStore.getState().toast('info', '至少保留一种文件格式')
        return
      }
      setSetting('docFormats', cur.filter((k) => k !== key))
    } else {
      setSetting('docFormats', [...cur, key])
    }
    // 格式变化立即重扫当前项目
    const st = useStore.getState()
    if (st.activeProjectId) void st.rescan()
  }

  return (
    <div className="st-view">
      <div className="st-side">
        <button
          className="st-close"
          onClick={() => useStore.getState().closeSettings()}
          title="返回 (Esc)"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6" /></svg>
          <span>返回</span>
        </button>
        <div className="st-title">设置</div>
        {SECTIONS.map((s) => (
          <button
            key={s.key}
            data-section={s.key}
            className={`st-item ${section === s.key ? 'active' : ''}`}
            onClick={() => setSection(s.key)}
          >
            <span className="st-icon"><SettingsIcon section={s.icon} /></span>
            {s.label}
          </button>
        ))}
      </div>

      <div className="st-body-wrap">
        {section === 'tools' && <ToolSettings />}
        {section === 'appearance' && (
          <div className="st-card">
            <div className="st-card-title">外观</div>

            <div className="st-row">
              <div className="st-label">主题</div>
              <ThemePicker value={settings.theme} onChange={(theme) => setSetting('theme', theme)} />
            </div>

            <div className="st-row">
              <div className="st-label">支持格式</div>
              <div className="fmt-groups">
                {DOC_FORMAT_GROUPS.map((g) => (
                  <label key={g.key} className="fmt-group">
                    <input
                      type="checkbox"
                      checked={settings.docFormats.includes(g.key)}
                      onChange={() => toggleFormat(g.key)}
                    />
                    {g.label}
                    <span className="fmt-exts">{g.exts.join(' ')}</span>
                  </label>
                ))}
              </div>
              <div className="st-hint">决定文件树与搜索扫描哪些文件；改动后立即重新扫描当前项目</div>
            </div>
          </div>
        )}

        {section === 'typography' && <TypographySettings />}

        {section === 'editor' && <EditorSettings />}

        {section === 'ai' && <AgentSettings />}

        {section === 'version' && mac && (
          <div className="st-card">
            <div className="st-card-title">版本</div>
            <div className="st-row version-row">
              <span className="st-label">当前版本 <span className="tag">v{appVersion || '…'}</span></span>
              <button className="btn-primary sm" disabled={checking} onClick={() => void handleUpdateAction()}>
                {checking ? '检查中…' : updaterState?.downloadUrl ? '下载 DMG' : '检查更新'}
              </button>
            </div>
            {updaterState?.type === 'update-available' && <p className="st-hint">发现新版本 v{updaterState.version}</p>}
            {updaterState?.type === 'update-not-available' && <p className="st-hint">当前已是最新版本</p>}
            {updaterState?.type === 'error' && <p className="st-hint" role="status">{updaterState.message}</p>}
            <div className="st-row">
              <label className="st-switch-row">
                <button type="button" role="switch" aria-checked={updaterPrefs.autoCheck}
                  className={`switch ${updaterPrefs.autoCheck ? 'on' : ''}`}
                  onClick={() => handlePrefChange('autoCheck', !updaterPrefs.autoCheck)}><span className="switch-dot" /></button>
                启动时自动检查更新
              </label>
            </div>
            <div className="st-hint">更新时下载与 Mac 芯片对应的 DMG，将 Timber 拖到「应用程序」。</div>
          </div>
        )}
        {section === 'version' && !mac && (
          <div className="st-card">
            <div className="st-card-title">版本</div>

            <div className="st-row version-row">
              <span className="st-label">
                当前版本 <span className="tag">v{appVersion || '…'}</span>
              </span>
              <button
                className={downloaded ? 'btn-danger sm' : 'btn-primary sm'}
                disabled={checking || downloadingNow}
                onClick={() => void handleUpdateAction()}
              >
                {downloaded
                  ? '立即重启更新'
                  : downloadingNow
                    ? preparing ? '准备中…' : '下载中…'
                    : checking
                      ? '检查中…'
                      : updaterState?.type === 'update-available'
                        ? '立即下载'
                        : '检查更新'}
              </button>
            </div>

            {updaterState?.type === 'update-available' && (
              <div className="st-row">
                <div className="st-hint">发现新版本 v{updaterState.version}{updaterPrefs.autoDownload ? '，正在后台下载…' : ''}</div>
              </div>
            )}
            {updaterState?.type === 'download-progress' && (
              <div className="st-row">
                <div style={{ width: '100%' }}>
                  <div className="st-hint" style={{ marginBottom: 6 }}>
                    {preparing ? '安装包已下载，正在校验并准备更新，无需重新下载。' : `正在下载 ${updaterState.percent ?? 0}%`}
                  </div>
                  <div className="uc-progress" style={{ marginTop: 0 }}>
                    <div
                      className={`uc-progress-bar${preparing ? ' indeterminate' : ''}`}
                      style={preparing ? undefined : { width: `${updaterState.percent ?? 0}%` }}
                    />
                  </div>
                </div>
              </div>
            )}
            {updaterState?.type === 'update-not-available' && (
              <div className="st-row">
                <div className="st-hint">当前已是最新版本</div>
              </div>
            )}
            {updaterState?.type === 'update-downloaded' && (
              <div className="st-row">
                <div className="st-hint">新版本 v{updaterState.version} 已下载完成；现在重启立即更新，或退出应用时自动安装</div>
              </div>
            )}
            {updaterState?.type === 'error' && (
              <div className="st-row">
                <div className="st-hint" style={{ color: 'var(--danger)' }}>
                  检查更新失败：{updaterState.message}（更新源托管在 GitHub Releases，网络受限时可能无法访问）
                </div>
              </div>
            )}

            <div className="st-divider" />

            <div className="st-row">
              <div className="st-label">自动更新</div>
              <div className="st-col">
                <label className="st-switch-row">
                  <button
                    className={`switch ${updaterPrefs.autoCheck ? 'on' : ''}`}
                    onClick={() => handlePrefChange('autoCheck', !updaterPrefs.autoCheck)}
                  >
                    <span className="switch-dot" />
                  </button>
                  启动时自动检查更新
                </label>
                <label className="st-switch-row">
                  <button
                    className={`switch ${updaterPrefs.autoDownload ? 'on' : ''}`}
                    onClick={() => handlePrefChange('autoDownload', !updaterPrefs.autoDownload)}
                  >
                    <span className="switch-dot" />
                  </button>
                  发现新版本后自动下载
                </label>
              </div>
            </div>

            <div className="st-hint" style={{ marginTop: 12 }}>
              手动下载安装包时，若 Windows 提示“已保护你的电脑”，请点击“更多信息 → 仍要运行”。
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
