import { useEffect, useState } from 'react'
import type { UpdateStatusEvent, UpdaterPrefs } from '@shared/types'
import { compareVersions } from '../utils/version'
import { loadUpdaterPrefs, saveUpdaterPrefs, UPDATER_PREFS_CHANGED } from '../utils/updater-prefs'
import { useStore } from '../store'

/**
 * Mounted during startup, independently of project or sidecar readiness.
 * Discovery itself is visible, even while a Windows update downloads.
 */
export default function UpdateCard() {
  const settingsOpen = useStore((s) => s.settingsOpen)
  const bridge = window.timber
  const [event, setEvent] = useState<UpdateStatusEvent | null>(null)
  const [prefs, setPrefs] = useState<UpdaterPrefs>(loadUpdaterPrefs)
  const [dismissedVersion, setDismissed] = useState('')
  const [manualDownloading, setManualDownloading] = useState(false)

  useEffect(() => {
    if (!bridge) return
    const off = bridge.onUpdateStatus((e) => {
      if (e.type === 'update-available') {
        setEvent(e)
        setManualDownloading(false)
      } else if (e.type === 'download-progress') {
        setEvent((prev) => {
          const percent = Math.max(prev?.version === e.version ? prev?.percent ?? 0 : 0, e.percent ?? 0)
          return { ...e, version: e.version ?? prev?.version, percent }
        })
      } else if (e.type === 'update-downloaded') {
        setEvent(e)
        setManualDownloading(false)
      } else if (e.type === 'update-not-available' || e.type === 'error') {
        setEvent(null)
        setManualDownloading(false)
      }
    })
    const readPrefs = () => setPrefs(loadUpdaterPrefs())
    window.addEventListener(UPDATER_PREFS_CHANGED, readPrefs)
    bridge.updaterSetPrefs(loadUpdaterPrefs())
    return () => { off(); window.removeEventListener(UPDATER_PREFS_CHANGED, readPrefs) }
  }, [bridge])

  const version = event?.version ?? ''
  const percent = event?.percent ?? 0
  const preparing = event?.type === 'download-progress' && percent >= 99
  const ignored =
    Boolean(prefs.ignoredVersion) &&
    Boolean(version) &&
    compareVersions(version, prefs.ignoredVersion ?? '') <= 0

  type Phase = 'available' | 'progress' | 'ready'
  let phase: Phase | null = null
  if (event && !ignored) {
    if (event.type === 'update-downloaded') phase = 'ready'
    else if (event.type === 'update-available') phase = 'available'
    else if (event.type === 'download-progress') phase = 'progress'
  }
  const visible = phase !== null && version !== dismissedVersion
  const manualInstaller = event?.downloadUrl

  const handleIgnore = () => {
    if (version) {
      const next = { ...prefs, ignoredVersion: version }
      setPrefs(next)
      saveUpdaterPrefs(next)
    }
    setEvent(null)
  }

  // 设置页打开时更新状态由设置·版本区呈现，避免双进度条
  if (!visible || settingsOpen) return null

  return (
    <div className="update-card">
      <button className="uc-close" title="稍后" aria-label="稍后" onClick={() => setDismissed(version)}>
        ✕
      </button>
      {phase === 'ready' && (
        <>
          <div className="uc-title">更新已就绪</div>
          <p className="uc-desc">v{version} 已下载完成，重启后生效。</p>
          <div className="uc-actions">
            <button className="btn-ghost sm" onClick={() => setDismissed(version)}>
              稍后
            </button>
            <button className="btn-primary sm" onClick={() => void bridge?.updaterQuitAndInstall()}>
              立即重启
            </button>
          </div>
        </>
      )}
      {phase === 'available' && (
        <>
          <div className="uc-title" role="status">发现新版本 v{version}</div>
          <p className="uc-desc">{manualInstaller ? '可下载适合本机的 DMG 安装包。'
            : prefs.autoDownload ? '将自动在后台下载安装包。' : '可下载更新并在准备好后重启。'}</p>
          <div className="uc-actions">
            <button className="btn-ghost sm" onClick={handleIgnore}>
              忽略此版本
            </button>
            {manualInstaller ? <button className="btn-primary sm" onClick={() => void bridge?.openInSystemBrowser(manualInstaller)}>
              下载 DMG
            </button> : !prefs.autoDownload && <button
              className="btn-primary sm"
              disabled={manualDownloading}
              onClick={() => {
                setManualDownloading(true)
                bridge?.updaterDownload().catch(() => setManualDownloading(false))
              }}
            >
              立即下载
            </button>}
          </div>
        </>
      )}
      {phase === 'progress' && (
        <>
          <div className="uc-title">{preparing ? '正在校验并准备更新' : `发现新版本 v${version}`}</div>
          <p className="uc-desc">{preparing ? '安装包已下载，正在校验并准备安装，无需重新下载。' : `已下载 ${percent}%`}</p>
          <div className="uc-progress">
            <div
              className={`uc-progress-bar${preparing ? ' indeterminate' : ''}`}
              style={preparing ? undefined : { width: `${percent}%` }}
            />
          </div>
        </>
      )}
    </div>
  )
}
