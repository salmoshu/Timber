import { contextBridge, ipcRenderer } from 'electron'
import type { ApiInfo, TimberBridge, UpdateStatusEvent } from '@shared/types'

const bridge: TimberBridge = {
  listFontFamilies: (refresh) => ipcRenderer.invoke('fonts:list', refresh === true),
  takePendingFiles: () => ipcRenderer.invoke('files:take-pending'),
  onPendingFiles: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('files:pending', listener)
    return () => ipcRenderer.removeListener('files:pending', listener)
  },
  getApiInfo: () => ipcRenderer.invoke('api:info'),
  codeSyncDocument: (document) => ipcRenderer.invoke('code:sync', document),
  codeCompletion: (document, position) => ipcRenderer.invoke('code:completion', document, position),
  codeDefinition: (document, position) => ipcRenderer.invoke('code:definition', document, position),
  codeReferences: (document, position) => ipcRenderer.invoke('code:references', document, position),
  codeHover: (document, position) => ipcRenderer.invoke('code:hover', document, position),
  codeDocumentSymbols: (document) => ipcRenderer.invoke('code:document-symbols', document),
  codeSwitchSourceHeader: (document) => ipcRenderer.invoke('code:switch-source-header', document),
  codeWorkspaceSymbols: (rootPath, query, languageId) => ipcRenderer.invoke('code:workspace-symbols', rootPath, query, languageId),
  browseLocal: (path, showHidden) => ipcRenderer.invoke('files:browse', path, showHidden),
  pathExists: (path) => ipcRenderer.invoke('files:exists', path),
  revealPath: (p: string) => ipcRenderer.invoke('shell:reveal', p),
  openHtmlFile: (path: string) => ipcRenderer.invoke('shell:open-html-file', path),
  copyImage: (src: string) => ipcRenderer.invoke('clipboard:write-image', src),
  winMinimize: () => ipcRenderer.send('win:minimize'),
  winToggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  winIsMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  onWindowMaximized: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized)
    ipcRenderer.on('win:maximized-changed', listener)
    return () => ipcRenderer.removeListener('win:maximized-changed', listener)
  },
  winClose: () => ipcRenderer.send('win:close'),
  platform: process.platform,
  appVersion: () => ipcRenderer.invoke('app:version'),
  updaterCheck: () => ipcRenderer.invoke('update-check'),
  updaterDownload: () => ipcRenderer.invoke('update-download'),
  updaterQuitAndInstall: () => ipcRenderer.invoke('update-quit-and-install'),
  updaterSetPrefs: (prefs) => ipcRenderer.send('update-set-prefs', prefs),
  getCurrentReleaseNotes: () => ipcRenderer.invoke('app:current-release-notes'),
  onUpdateStatus: (cb) => {
    let active = true
    let live = false
    const listener = (_e: Electron.IpcRendererEvent, payload: UpdateStatusEvent) => { live = true; cb(payload) }
    ipcRenderer.on('update-status-changed', listener)
    void ipcRenderer.invoke('update-status-current').then((payload: UpdateStatusEvent | null) => {
      if (active && !live && payload) cb(payload)
    }).catch(() => {})
    return () => { active = false; ipcRenderer.removeListener('update-status-changed', listener) }
  },
  onOpenExternalPage: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on('open-external-page', listener)
    return () => ipcRenderer.removeListener('open-external-page', listener)
  },
  onExtPageStatus: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: { url: string; code: number }) =>
      cb(payload)
    ipcRenderer.on('ext-page-status', listener)
    return () => ipcRenderer.removeListener('ext-page-status', listener)
  },
  openInSystemBrowser: (url) => ipcRenderer.invoke('shell:open-external', url),
  exportPdf: (payload) => ipcRenderer.invoke('export:pdf', payload),
  exportImage: (payload) => ipcRenderer.invoke('export:image', payload),
  exportBinary: (payload) => ipcRenderer.invoke('export:binary', payload),
  exportHtml: (payload) => ipcRenderer.invoke('export:html', payload),
  onTabShortcut: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, kind: 'close' | 'next' | 'escape') => cb(kind)
    ipcRenderer.on('tab-shortcut', listener)
    return () => ipcRenderer.removeListener('tab-shortcut', listener)
  },
  onApiInfoChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, info: ApiInfo) => cb(info)
    ipcRenderer.on('api-info-changed', listener)
    return () => ipcRenderer.removeListener('api-info-changed', listener)
  },
  openUAViewer: (projectId, ref, mode, options, remote) => ipcRenderer.invoke('ua-viewer:open', projectId, ref, mode, options, remote),
  closeUAViewer: (sessionId) => ipcRenderer.invoke('ua-viewer:close', sessionId),
  archRender: (specJson, cacheKey) => ipcRenderer.invoke('arch:render', specJson, cacheKey),
  readArchLibrary: (projectKey) => ipcRenderer.invoke('arch:library:read', projectKey),
  writeArchLibrary: (projectKey, library) => ipcRenderer.invoke('arch:library:write', projectKey, library),
  archDelta: (baseJson, headJson, cacheKey) =>
    ipcRenderer.invoke('arch:delta', baseJson, headJson, cacheKey),
  terminalCapabilities: () => ipcRenderer.invoke('terminal:capabilities'),
  terminalCreate: (request) => ipcRenderer.invoke('terminal:create', request),
  terminalAttach: (id) => ipcRenderer.invoke('terminal:attach', id),
  terminalWrite: (id, data) => ipcRenderer.invoke('terminal:write', { id, data }),
  terminalResize: (id, cols, rows) => ipcRenderer.invoke('terminal:resize', { id, cols, rows }),
  terminalClose: (id) => ipcRenderer.invoke('terminal:close', id),
  terminalCloseProject: (id) => ipcRenderer.invoke('terminal:close-project', id),
  onTerminalOutput: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, event: import('@shared/terminal').TerminalOutputEvent): void => cb(event)
    ipcRenderer.on('terminal-output', listener)
    return () => ipcRenderer.removeListener('terminal-output', listener)
  },
  onTerminalStatus: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, event: import('@shared/terminal').TerminalStatusEvent): void => cb(event)
    ipcRenderer.on('terminal-status', listener)
    return () => ipcRenderer.removeListener('terminal-status', listener)
  },
  onTerminalCwd: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, event: import('@shared/terminal').TerminalCwdEvent): void => cb(event)
    ipcRenderer.on('terminal-cwd', listener)
    return () => ipcRenderer.removeListener('terminal-cwd', listener)
  }
}

contextBridge.exposeInMainWorld('timber', bridge)
