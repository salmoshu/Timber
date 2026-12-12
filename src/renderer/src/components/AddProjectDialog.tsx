import { askConfirm, askInput } from '../utils/dialogs'
import { useEffect, useRef, useState } from 'react'
import type { RemoteConfig, RemoteKind } from '@shared/types'
import { useStore } from '../store'
import { api } from '../api'
import type { LogLine } from '../utils/remote'
import PathPicker from './PathPicker'
import { IconChevronRight, IconClose, IconFolder, IconFolderPlus, IconRemote, IconSource } from './icons'

type Mode = 'choose' | 'blank' | 'kind' | 'config' | 'connecting' | 'browse' | 'local' | 'parent'

const KIND_CARDS: Record<RemoteKind, { name: string; desc: string }> = {
  wsl: { name: 'WSL', desc: '在已安装的 Linux 发行版中打开项目' },
  ssh: { name: 'SSH', desc: '连接 Linux 主机并自动部署服务' },
  docker: { name: 'Docker', desc: '连接容器内已运行的 Timber 服务' },
  custom: { name: '自定义地址', desc: '连接已运行的 Timber 服务' }
}

/** 添加项目：本地文件夹，或 zcode 式远程连接向导（选方式 → 配置 → 连接日志 → 选远程目录） */
export default function AddProjectDialog() {
  const supportsWsl = window.timber?.platform === 'win32' || !window.timber
  const store = useStore()
  const {
    addProjectOpen,
    closeAddProject,
    remotes,
    connectRemote,
    reconnectRemote,
    disconnectRemote,
    removeRemote,
    importProject,
    createBlankProject,
    importRemoteProject,
    toast
  } = store

  const [mode, setMode] = useState<Mode>('choose')
  const [kind, setKind] = useState<RemoteKind>('wsl')
  const [projectName, setProjectName] = useState('')
  const [projectParent, setProjectParent] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const connectionId = useRef(0)

  // 通用表单
  const [name, setName] = useState('')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('37123')
  const [token, setToken] = useState('')
  // SSH
  const [sshUser, setSshUser] = useState('')
  const [sshPort, setSshPort] = useState('22')
  const [sshAuth, setSshAuth] = useState<'password' | 'key'>('password')
  const [sshPassword, setSshPassword] = useState('')
  const [sshKeyPath, setSshKeyPath] = useState('')
  // WSL
  const [distros, setDistros] = useState<string[]>([])
  const [distro, setDistro] = useState('')
  const [detecting, setDetecting] = useState(false)

  // 连接日志
  const [logs, setLogs] = useState<LogLine[]>([])
  const [connErr, setConnErr] = useState<string | null>(null)
  const logRef = useRef<HTMLDivElement>(null)

  // 目录浏览
  const [browseRemote, setBrowseRemote] = useState<RemoteConfig | null>(null)
  const [importing, setImporting] = useState(false)

  // 关闭时整体复位
  useEffect(() => {
    if (!addProjectOpen) {
      ++connectionId.current
      setMode('choose')
      setLogs([])
      setConnErr(null)
      setBrowseRemote(null)
      setProjectName('')
      setProjectParent('')
      setCreateError('')
    }
  }, [addProjectOpen])

  useEffect(() => {
    if (!addProjectOpen) return
    const previous = document.activeElement as HTMLElement | null
    const background = [...document.querySelectorAll<HTMLElement>('.app-surface > .titlebar, .app-surface > .app-body')]
    background.forEach((element) => { element.inert = true })
    return () => {
      background.forEach((element) => { element.inert = false })
      previous?.focus()
    }
  }, [addProjectOpen])

  // WSL：进入配置页时探测发行版
  useEffect(() => {
    if (addProjectOpen && mode === 'config' && kind === 'wsl') {
      let disposed = false
      setDetecting(true)
      api<{ distros: string[] }>('GET', '/api/wsl/distros')
        .then((r) => {
          if (disposed) return
          const list = (r.distros ?? []).filter((d) => !d.startsWith('docker-'))
          setDistros(list)
          setDistro((prev) => list.includes(prev) ? prev : list[0] ?? '')
        })
        .catch((err) => { if (!disposed) toast('err', `WSL 探测失败：${err}`) })
        .finally(() => { if (!disposed) setDetecting(false) })
      return () => { disposed = true }
    }
  }, [addProjectOpen, mode, kind, toast])

  // 日志自动滚底
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight })
  }, [logs])

  const picking = mode === 'parent' || mode === 'local' || mode === 'browse'
  const blocked = creating || importing
  useEffect(() => {
    if (!addProjectOpen) return
    const dialog = dialogRef.current
    if (!dialog) return
    dialog.scrollTop = 0
    const target = mode === 'parent' || mode === 'local' || mode === 'browse'
      ? '.path-address input' : mode === 'config' ? '.rd-row input' : mode === 'blank' ? '.new-project-form input' : '.rd-choice'
    dialog.querySelector<HTMLElement>(target)?.focus({ preventScroll: true })
  }, [addProjectOpen, mode])

  if (!addProjectOpen) return null

  const openBrowse = (remote: RemoteConfig): void => {
    setBrowseRemote(remote)
    setMode('browse')
  }

  const startConnect = async (): Promise<void> => {
    const pending = ++connectionId.current
    const pushLog = (line: LogLine): void => {
      if (pending === connectionId.current) setLogs((prev) => [...prev, line])
    }
    setLogs([])
    setConnErr(null)
    setMode('connecting')
    try {
      let id: string
      if (kind === 'wsl') {
        id = await connectRemote({ kind: 'wsl', name, distro }, pushLog)
      } else if (kind === 'ssh') {
        id = await connectRemote(
          {
            kind: 'ssh',
            name,
            ssh: {
              host: host.trim(),
              port: Number(sshPort) || 22,
              user: sshUser.trim(),
              auth: sshAuth,
              password: sshPassword || undefined,
              keyPath: sshKeyPath.trim() || undefined
            }
          },
          pushLog
        )
      } else {
        id = await connectRemote(
          { kind, name, host: host.trim(), port: Number(port) || 37123, token: token.trim() },
          pushLog
        )
      }
      if (pending !== connectionId.current) return
      const remote = useStore.getState().remotes.find((r) => r.id === id)
      if (remote) {
        pushLog({ level: 'ok', msg: '连接成功，请选择要导入的目录' })
        openBrowse(remote)
      } else {
        closeAddProject()
      }
    } catch {
      if (pending === connectionId.current) setConnErr('连接失败，可返回修改配置后重试')
    }
  }

  const pickDirectory = async (next: 'parent' | 'local'): Promise<void> => {
    if (window.timber) { setMode(next); return }
    const path = await askInput(next === 'local' ? '请输入项目目录的绝对路径' : '请输入保存位置的绝对路径', next === 'parent' ? projectParent : '')
    if (path) await finishDirectory(path, next)
  }

  const finishDirectory = async (path: string | null, step: Mode): Promise<void> => {
    if (importing) return
    if (step === 'parent') {
      if (path) { setProjectParent(path); setCreateError('') }
      setMode('blank')
      return
    }
    if (!path) { setMode(step === 'browse' ? 'kind' : 'choose'); return }
    setImporting(true)
    try {
      if (step === 'browse') {
        if (!browseRemote) return
        await importRemoteProject(browseRemote.id, path)
      } else if (!await importProject(path)) return
      closeAddProject()
    } catch {
      // importRemoteProject presents the server error and leaves the picker open.
    } finally { setImporting(false) }
  }
  const trimmedName = projectName.trim()
  const validName = trimmedName.length > 0 && !/[\\/:*?"<>|]/.test(trimmedName) && !trimmedName.endsWith('.')
  const doCreate = async (): Promise<void> => {
    if (!validName || !projectParent || creating) return
    setCreateError('')
    setCreating(true)
    try {
      await createBlankProject(projectParent, trimmedName)
      closeAddProject()
    } catch (error) { setCreateError(error instanceof Error ? error.message : String(error)) }
    finally { setCreating(false) }
  }

  const configValid =
    kind === 'wsl'
      ? !detecting && !!distro
      : kind === 'ssh'
        ? !!host.trim() && !!sshUser.trim() && (sshAuth === 'key' ? !!sshKeyPath.trim() : !!sshPassword)
        : !!host.trim()

  const titles: Record<Mode, string> = {
    choose: '添加项目', blank: '新建空白项目', local: '选择项目目录', parent: '选择保存位置',
    kind: '远程连接', config: '连接 ' + KIND_CARDS[kind].name, connecting: connErr ? '连接失败' : '正在连接',
    browse: '选择远程目录'
  }
  const subtitle = mode === 'browse' ? browseRemote?.name : mode === 'parent' && trimmedName ? '在所选目录下创建「' + trimmedName + '」' : ''
  const HeaderIcon = mode === 'local' || mode === 'parent' ? IconFolder
    : mode === 'choose' || mode === 'blank' ? IconFolderPlus : IconRemote

  return (
    <div className="settings-mask project-dialog-mask" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !blocked) closeAddProject()
    }}>
      <div className={`remote-dialog project-dialog ${picking ? 'wide' : ''}`} ref={dialogRef}
        role="dialog" aria-modal="true" aria-labelledby="project-dialog-title" onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.stopPropagation()
            if (blocked) return
            if (picking) void finishDirectory(null, mode)
            else closeAddProject()
            return
          }
          if (event.key !== 'Tab') return
          const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled)')]
          if (!controls.length) return
          const index = controls.indexOf(document.activeElement as HTMLElement)
          if (index === -1 || index === (event.shiftKey ? 0 : controls.length - 1)) {
            event.preventDefault()
            controls[event.shiftKey ? controls.length - 1 : 0].focus()
          }
        }}>
        <header className="project-dialog-header">
          <div className="project-dialog-symbol"><HeaderIcon size={19} /></div>
          <div className="project-dialog-title-group">
            <h2 id="project-dialog-title" className="rd-title">{titles[mode]}</h2>
            {subtitle && <p title={subtitle}>{subtitle}</p>}
          </div>
          <button type="button" className="project-dialog-close" aria-label="关闭" disabled={blocked} onClick={closeAddProject}><IconClose size={17} /></button>
        </header>

        {picking && <PathPicker kind="folder" key={mode}
          initialDirectory={mode === 'parent' && projectParent || undefined}
          remote={mode === 'browse' ? browseRemote ?? undefined : undefined}
          confirmLabel={mode === 'parent' ? '选择此目录' : '添加项目'}
          submitting={importing} onFinish={(path) => void finishDirectory(path, mode)} />}

        {mode === 'choose' && (
          <div className="rd-choose">
            <button className="rd-choice" type="button" onClick={() => setMode('blank')}>
              <span className="rd-choice-icon"><IconFolderPlus size={19} /></span>
              <span className="rd-choice-name">新建空白项目</span>
              <span className="rd-choice-desc">选择保存位置，从空文件夹开始</span>
              <span className="rd-choice-arrow"><IconChevronRight /></span>
            </button>
            <button className="rd-choice" onClick={() => void pickDirectory('local')}>
              <span className="rd-choice-icon"><IconFolder size={19} /></span>
              <span className="rd-choice-name">本地文件夹</span>
              <span className="rd-choice-desc">{supportsWsl ? '打开已有目录，支持粘贴 WSL 或网络路径' : '导入本机目录'}</span>
              <span className="rd-choice-arrow"><IconChevronRight /></span>
            </button>
            <button className="rd-choice" onClick={() => setMode('kind')}>
              <span className="rd-choice-icon"><IconRemote size={19} /></span>
              <span className="rd-choice-name">远程连接</span>
              <span className="rd-choice-desc">{supportsWsl ? '通过 WSL、SSH、Docker 或自定义地址打开' : '通过 SSH、Docker 或自定义地址打开'}</span>
              <span className="rd-choice-arrow"><IconChevronRight /></span>
            </button>
          </div>
        )}

        {mode === 'blank' && <form className="new-project-form" onSubmit={(event) => { event.preventDefault(); void doCreate() }}>
          <label>项目名称<input autoFocus required value={projectName} disabled={creating} placeholder="例如：我的项目"
            onChange={(event) => { setProjectName(event.target.value); setCreateError('') }} /></label>
          {projectName.trim() && !validName && <p className="new-project-error">名称不能包含路径分隔符、保留字符或以点结尾。</p>}
          <div className="new-project-location">
            <span className="new-project-label">保存位置</span>
            <button type="button" className="new-project-picker" onClick={() => void pickDirectory('parent')} disabled={creating}>
              <IconFolder size={16} /><span title={projectParent}>{projectParent || '选择文件夹'}</span><span className="new-project-browse">浏览</span><IconChevronRight />
            </button>
          </div>
          {projectParent && validName && <div className="new-project-preview">
            <span>创建于</span><bdi>{projectParent.replace(/[\\/]+$/, '')}{projectParent.includes('\\') ? '\\' : '/'}<strong>{trimmedName}</strong></bdi>
          </div>}
          {createError && <p role="alert" className="new-project-error">{createError}</p>}
          <div className="project-dialog-actions">
            <button type="button" className="btn-ghost" onClick={() => setMode('choose')} disabled={creating}>返回</button>
            <button type="submit" className="btn-primary" disabled={!validName || !projectParent || creating}>
              <IconFolderPlus size={15} />{creating ? '正在创建…' : '创建项目'}
            </button>
          </div>
        </form>}

        {mode === 'kind' && (
          <>
            <div className="rd-choose">
              {(Object.keys(KIND_CARDS) as RemoteKind[]).filter((item) => supportsWsl || item !== 'wsl').map((k) => (
                <button
                  key={k}
                  className="rd-choice"
                  onClick={() => {
                    setKind(k)
                    setMode('config')
                  }}
                >
                  <span className="rd-choice-icon">{k === 'wsl' || k === 'ssh' ? <IconSource size={18} /> : <IconRemote size={18} />}</span>
                  <span className="rd-choice-name">{KIND_CARDS[k].name}</span>
                  <span className="rd-choice-desc">{KIND_CARDS[k].desc}</span>
                  <span className="rd-choice-arrow"><IconChevronRight /></span>
                </button>
              ))}
            </div>
            {remotes.length > 0 && (
              <>
                <div className="rd-divider" />
                <div className="rd-list-title">已保存的远程（重启应用后需重新连接）</div>
                <div className="rd-list">
                  {remotes.map((r) => (
                    <div key={r.id} className={`rd-item ${r.connected ? '' : 'off'}`}>
                      <span className="rd-dot" title={r.connected ? '已连接' : '未连接'} />
                      <span className="rd-name" title={r.lastError ?? r.name}>
                        {r.name}
                      </span>
                      <span className="rd-host">
                        {r.host}:{r.port}
                      </span>
                      <span className="rd-ops">
                        {r.connected && <button onClick={() => openBrowse(r)}>添加目录</button>}
                        {r.connected && (
                          <button onClick={() => disconnectRemote(r.id)}>断开</button>
                        )}
                        {!r.connected && <button onClick={() => void reconnectRemote(r.id)}>重连</button>}
                        <button
                          className="danger"
                          onClick={async () => {
                            if (await askConfirm(`确定从列表移除远程连接「${r.name}」？（不影响远端文件）`)) {
                              removeRemote(r.id)
                            }
                          }}
                        >
                          移除
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
            <button className="rd-back" onClick={() => setMode('choose')}>
              ← 返回
            </button>
          </>
        )}

        {mode === 'config' && (
          <>
            <div className="rd-sub">
              {KIND_CARDS[kind].desc}
            </div>
            <form
              className="rd-form"
              onSubmit={(e) => {
                e.preventDefault()
                if (configValid) void startConnect()
              }}
            >
              <label className="rd-row">
                <span>名称</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="可选"
                  spellCheck={false}
                />
              </label>

              {kind === 'wsl' && (
                <label className="rd-row">
                  <span>发行版</span>
                  {detecting ? (
                    <span className="rd-hint">正在探测…</span>
                  ) : distros.length === 0 ? (
                    <span className="rd-hint">未探测到发行版（docker- 后端已忽略）</span>
                  ) : (
                    <select value={distro} onChange={(e) => setDistro(e.target.value)}>
                      {distros.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
              )}

              {(kind === 'ssh' || kind === 'docker' || kind === 'custom') && (
                <label className="rd-row">
                  <span>主机</span>
                  <input
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder={kind === 'ssh' ? '例如：192.168.1.10' : '例如：127.0.0.1'}
                    spellCheck={false}
                    autoFocus
                  />
                </label>
              )}

              {kind === 'ssh' && (
                <>
                  <label className="rd-row">
                    <span>端口</span>
                    <input value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="22" spellCheck={false} />
                  </label>
                  <label className="rd-row">
                    <span>用户</span>
                    <input value={sshUser} onChange={(e) => setSshUser(e.target.value)} placeholder="登录用户名" spellCheck={false} />
                  </label>
                  <label className="rd-row">
                    <span>认证</span>
                    <select value={sshAuth} onChange={(e) => setSshAuth(e.target.value as 'password' | 'key')}>
                      <option value="password">密码</option>
                      <option value="key">私钥文件</option>
                    </select>
                  </label>
                  {sshAuth === 'password' ? (
                    <label className="rd-row">
                      <span>密码</span>
                      <input
                        type="password"
                        value={sshPassword}
                        onChange={(e) => setSshPassword(e.target.value)}
                        placeholder="仅保存在本机"
                        spellCheck={false}
                      />
                    </label>
                  ) : (
                    <label className="rd-row">
                      <span>私钥</span>
                      <input
                        value={sshKeyPath}
                        onChange={(e) => setSshKeyPath(e.target.value)}
                        placeholder="例如：C:\Users\xxx\.ssh\id_rsa"
                        spellCheck={false}
                      />
                    </label>
                  )}
                </>
              )}

              {(kind === 'docker' || kind === 'custom') && (
                <>
                  <label className="rd-row">
                    <span>端口</span>
                    <input value={port} onChange={(e) => setPort(e.target.value)} placeholder="37123" spellCheck={false} />
                  </label>
                  <label className="rd-row">
                    <span>令牌</span>
                    <input
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="访问令牌（X-Timber-Token）"
                      spellCheck={false}
                    />
                  </label>
                </>
              )}

              {kind === 'docker' && (
                <div className="rd-tip">容器内运行 timberd 并映射端口：docker run -p &lt;端口&gt;:37123 …，此处连接映射后的端口</div>
              )}
              {kind === 'ssh' && <div className="rd-tip">凭据仅保存在本机 localStorage；远端需为 Linux，将自动部署 timberd</div>}

              <button className="btn-primary rd-connect" type="submit" disabled={!configValid}>
                连接
              </button>
            </form>
            <button className="rd-back" onClick={() => setMode('kind')}>
              ← 返回
            </button>
          </>
        )}

        {mode === 'connecting' && (
          <>
            <div className="rd-log" ref={logRef}>
              {logs.map((l, i) => (
                <div key={i} className={`rd-log-line ${l.level}`}>
                  {l.level === 'ok' ? '✔ ' : l.level === 'err' ? '✖ ' : '› '}
                  {l.msg}
                </div>
              ))}
              {!connErr && <div className="rd-log-line info">…</div>}
            </div>
            {connErr && (
              <>
                <div className="rd-tip err">{connErr}</div>
                <button className="rd-back" onClick={() => setMode('config')}>
                  ← 返回修改
                </button>
              </>
            )}
          </>
        )}

      </div>
    </div>
  )
}
