import { app, BrowserWindow, clipboard, ipcMain, nativeImage, net, session, shell, type NativeImage } from 'electron'
import { cpSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { delimiter, dirname, join, resolve, isAbsolute } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { startSidecar, stopSidecar, setSidecarReadyListener } from './sidecar.js'
import { renderArchHtml, compareArchDelta } from './archify.js'
import { readArchLibrary, writeArchLibrary } from './architecture-library.js'
import { UpdateService, extractReleaseNotesSection } from './updater.js'
import { listFontFamilies } from './fonts.js'
import { CodeLanguageService, type ServerLaunch } from './code-lsp.js'
import { closeUAViewer, closeUAViewers, declareUAViewerScheme, openUAViewer, registerUAViewer, uaViewerScheme } from './ua-viewer.js'
import type { ApiInfo, UAViewerMode, UAViewerOpenOptions, UAViewerRemote } from '@shared/types'
import type { CodeDocumentInput, CodeDocumentRef, CodeLanguageId, CodePosition } from '@shared/code'
import { TimberTerminalService, registerTerminalIpc } from './terminal.js'

let mainWindow: BrowserWindow | null = null
let applicationIcon: NativeImage | undefined
let apiInfo: ApiInfo | null = null
let startupError: string | null = null
const updateService = new UpdateService()
const pendingFiles: string[] = []
const terminalService = new TimberTerminalService((channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
})
registerTerminalIpc(terminalService, () => mainWindow)
let waitingForTerminals = false
app.on('will-quit', (event) => {
  terminalService.closeAll()
  const pending = terminalService.pendingClose()
  if (!pending) return
  event.preventDefault()
  if (waitingForTerminals) return
  waitingForTerminals = true
  void pending.then(() => {
    waitingForTerminals = false
    app.quit()
  })
})

declareUAViewerScheme()

// Match the installer and existing Windows pins without creating a new group.
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('com.winchell.timber')

function queueFiles(paths: string[]): void {
  for (const path of paths) {
    if (!isAbsolute(path) || !/\.(md|markdown|mdown|mkd|docx)$/i.test(path)) continue
    try {
      const absolute = resolve(path)
      if (statSync(absolute).isFile() && !pendingFiles.includes(absolute)) pendingFiles.push(absolute)
    } catch { /* Files may have been removed between the shell action and launch. */ }
  }
  if (pendingFiles.length) mainWindow?.webContents.send('files:pending')
}

app.on('open-file', (event, path) => {
  event.preventDefault()
  queueFiles([path])
})

// 单实例锁
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  queueFiles(process.argv.slice(app.isPackaged ? 1 : 2))
  app.on('second-instance', (_event, argv) => {
    queueFiles(argv)
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    // Use pixels from this build, not the shell's cached executable icon.
    const logoFile = app.isPackaged
      ? join(process.resourcesPath, 'app-icon.png')
      : join(app.getAppPath(), 'build', 'icon.png')
    const icon = nativeImage.createFromPath(logoFile)
    if (!icon.isEmpty()) {
      applicationIcon = icon
      app.dock?.setIcon(icon)
    }
    registerUAViewer(() => apiInfo)
    // userData 迁移：旧应用名 awesome-notes 的 sidecar-data 整体拷贝到新 userData
    const dataDir = app.getPath('userData')
    const oldDataDir = join(dirname(dataDir), 'awesome-notes', 'sidecar-data')
    if (!existsSync(join(dataDir, 'sidecar-data', 'projects.json')) && existsSync(join(oldDataDir, 'projects.json'))) {
      try {
        cpSync(oldDataDir, join(dataDir, 'sidecar-data'), { recursive: true })
        console.log('[migrate] 已从 awesome-notes 拷贝 sidecar-data')
      } catch (err) {
        console.error('[migrate] sidecar-data 迁移失败：', err)
      }
    }
    try {
      apiInfo = await startSidecar()
    } catch (err) {
      console.error('[sidecar] 启动失败：', err)
      startupError = String(err)
    }
    createWindow()
    watchExternalPageStatus()

    // sidecar 意外退出自动重启后，把新 base/token 推给渲染层缓存
    setSidecarReadyListener((info) => {
      apiInfo = info
      mainWindow?.webContents.send('api-info-changed', info)
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  const stopCodeService = (): void => {
    const service = codeLanguageService
    codeLanguageService = null
    if (service) void service.dispose()
  }
  app.on('window-all-closed', () => {
    stopCodeService()
    if (process.platform !== 'darwin') app.quit()
  })
  // A renderer may veto closing if the recovery journal cannot be written.
  app.on('will-quit', () => {
    stopCodeService()
    stopSidecar()
  })
}

// 外部链接统一在应用内标签打开（主窗口导航被拦截后经 'open-external-page' 通知渲染层）；
// 标签 webview 走独立 partition，监控其主文档 HTTP 状态以展示美化错误页
function openInAppTab(url: string): void {
  if (/^https?:/i.test(url)) mainWindow?.webContents.send('open-external-page', url)
}

app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) openInAppTab(url)
    else if (/^(mailto|tel):/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 主窗口自身的导航（如 Markdown 链接误以 _self 打开）转应用内标签；webview 内导航放行
  contents.on('will-navigate', (e, url) => {
    if (mainWindow && contents.id === mainWindow.webContents.id) {
      const isAppUrl = process.env.ELECTRON_RENDERER_URL
        ? url.startsWith(process.env.ELECTRON_RENDERER_URL)
        : url.startsWith('file://')
      if (!isAppUrl) {
        e.preventDefault()
        openInAppTab(url)
      }
    }
  })
  // 标签快捷键：Ctrl+W / Ctrl+Tab 拦截后转发渲染层（默认会关窗口/切焦点）
  contents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'Escape' && !input.isComposing && contents === mainWindow?.webContents) {
      // Cross-origin HTML frames do not bubble keyboard events to the renderer.
      contents.send('tab-shortcut', 'escape')
    } else if (input.key === 'w' && (process.platform === 'darwin' ? input.meta : input.control)) {
      e.preventDefault()
      mainWindow?.webContents.send('tab-shortcut', 'close')
    } else if (input.key === 'Tab' && input.control) {
      e.preventDefault()
      mainWindow?.webContents.send('tab-shortcut', 'next')
    }
  })
})

function watchExternalPageStatus(): void {
  const extSession = session.fromPartition('persist:an-external')
  extSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType === 'mainFrame' && details.statusCode >= 400) {
      mainWindow?.webContents.send('ext-page-status', {
        url: details.url,
        code: details.statusCode
      })
    }
    callback({ cancel: false })
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    icon: applicationIcon,
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 14, y: 15 } }
      : { frame: false }),
    roundedCorners: false,
    backgroundColor: '#f7f8fb',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true
    }
  })

  mainWindow.once('ready-to-show', () => {
    // Start with the full available work area, without hiding the system taskbar.
    mainWindow?.maximize()
    mainWindow?.show()
  })
  updateService.attach(mainWindow.webContents)

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  mainWindow.on('closed', () => {
    closeUAViewers()
    terminalService.closeAll()
    mainWindow = null
  })
  // Close orphaned shells only after a main-frame navigation commits. A vetoed close keeps them.
  mainWindow.webContents.on('did-navigate', () => terminalService.closeAll())
  mainWindow.webContents.on('render-process-gone', () => {
    closeUAViewers()
    terminalService.closeAll()
  })
  mainWindow.webContents.on('will-frame-navigate', (event) => {
    const origin = event.initiator?.url
    if (origin?.startsWith(`${uaViewerScheme}://`) &&
        !event.url.startsWith(`${uaViewerScheme}://${new URL(origin).hostname}/`)) {
      event.preventDefault()
    }
  })
  // 最大化状态推送：标题栏「最大化/还原」图标跟随切换
  mainWindow.on('maximize', () => mainWindow?.webContents.send('win:maximized-changed', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('win:maximized-changed', false))
}

// ---- IPC ----
ipcMain.handle('fonts:list', (_event, refresh?: boolean) => listFontFamilies(refresh === true))
ipcMain.handle('files:take-pending', () => pendingFiles.splice(0))
ipcMain.handle('api:info', () => {
  if (startupError && !apiInfo) throw new Error(startupError)
  return apiInfo
})
ipcMain.handle('ua-viewer:open', (event, projectId: string, ref: string, mode?: UAViewerMode, options?: UAViewerOpenOptions, remote?: UAViewerRemote) => {
  if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('无法打开 UA 图谱')
  return openUAViewer(apiInfo, projectId, ref, mode, options, remote)
})
ipcMain.handle('ua-viewer:close', (event, sessionId: string) => {
  if (mainWindow && event.senderFrame === mainWindow.webContents.mainFrame) closeUAViewer(sessionId)
})

let codeLanguageService: CodeLanguageService | null = null
function codeService(): CodeLanguageService {
  if (codeLanguageService) return codeLanguageService
  const resources = [join(process.resourcesPath, 'sidecar'), join(app.getAppPath(), 'sidecar', 'bin')]
  const executable = process.platform === 'win32' ? 'clangd.exe' : 'clangd'
  const explicitClangd = process.env.TIMBER_CLANGD_PATH?.trim()
  const clangdCandidates = [
    ...resources.map((dir) => join(dir, 'clangd', 'bin', executable)),
    ...(process.env.PATH ?? '').split(delimiter).map((dir) => dir.replace(/^"(.*)"$/, '$1'))
      .filter(isAbsolute).map((dir) => join(dir, executable))
  ]
  const native = (name: string, envKey: string, homeDirs: string[], args: string[], extra?: Partial<ServerLaunch>): ServerLaunch | undefined => {
    const executable = process.platform === 'win32' ? `${name}.exe` : name
    const explicit = process.env[envKey]?.trim()
    const candidate = [explicit, ...(process.env.PATH ?? '').split(delimiter), ...homeDirs]
      .flatMap((path, index) => path ? [index === 0 ? path : join(path.replace(/^"(.*)"$/, '$1'), executable)] : [])
      .find((path) => isAbsolute(path) && existsSync(path))
    return candidate ? { name, command: candidate, args, ...extra } : undefined
  }
  const pyrightNode = resources.map((dir) => join(dir, 'lsp', 'pyright', 'langserver.index.js')).find(existsSync)
  codeLanguageService = new CodeLanguageService({
    typescriptPath: resources.map((dir) => join(dir, 'lsp', 'typescript-language-server.mjs')).find(existsSync),
    clangdPath: explicitClangd ? (isAbsolute(explicitClangd) ? explicitClangd : undefined) : clangdCandidates.find(existsSync),
    queryDriver: process.env.TIMBER_CLANGD_QUERY_DRIVER?.trim(),
    nativeServers: {
      gopls: native('gopls', 'TIMBER_GOPLS_PATH', [process.env.GOBIN ?? '', join(homedir(), 'go', 'bin')], [], {
        env: { ...process.env, GOTOOLCHAIN: 'local' }
      }),
      'rust-analyzer': native('rust-analyzer', 'TIMBER_RUST_ANALYZER_PATH', [join(homedir(), '.cargo', 'bin')], [], {
        initializationOptions: { cargo: { buildScripts: { enable: false } }, procMacro: { enable: false }, checkOnSave: false }
      }),
      pyright: pyrightNode ? { name: 'Pyright', command: process.execPath, args: [pyrightNode, '--stdio'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
        : native('pyright-langserver', 'TIMBER_PYRIGHT_PATH', [join(homedir(), '.local', 'bin')], ['--stdio'])
    }
  })
  return codeLanguageService
}

ipcMain.handle('code:sync', async (_event, document: CodeDocumentInput) => {
  try {
    const mode = await codeService().syncDocument(document)
    return { ok: true, mode }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
})
ipcMain.handle('code:definition', (_event, document: CodeDocumentRef, position: CodePosition) =>
  codeService().definition(document, position)
)
ipcMain.handle('code:references', (_event, document: CodeDocumentRef, position: CodePosition) =>
  codeService().references(document, position)
)
ipcMain.handle('code:hover', (_event, document: CodeDocumentRef, position: CodePosition) =>
  codeService().hover(document, position)
)
ipcMain.handle('code:completion', (_event, document: CodeDocumentRef, position: CodePosition) =>
  codeService().completion(document, position)
)
ipcMain.handle('code:document-symbols', (_event, document: CodeDocumentRef) =>
  codeService().documentSymbols(document)
)
ipcMain.handle('code:switch-source-header', (_event, document: CodeDocumentRef) =>
  codeService().switchSourceHeader(document)
)
ipcMain.handle('code:workspace-symbols', (_event, rootPath: string, query: string, languageId?: CodeLanguageId) =>
  codeService().workspaceSymbols(rootPath, query, languageId)
)

// archify 架构图：渲染快照 / 对比 delta（结果缓存在 <userData>/arch）
ipcMain.handle('arch:render', (_e, spec: string, key: string) => renderArchHtml(spec, key))
ipcMain.handle('arch:library:read', (event, key) => {
  if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('无法读取项目架构图')
  return readArchLibrary(key, apiInfo)
})
ipcMain.handle('arch:library:write', (event, key, value) => {
  if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('无法保存项目架构图')
  return writeArchLibrary(key, value, apiInfo)
})
ipcMain.handle('arch:delta', (_e, base: string, head: string, key: string) =>
  compareArchDelta(base, head, key)
)

// 自定义文件夹选择器只通过桥读取目录，不调用系统原生弹窗。
ipcMain.handle('files:browse', async (_e, input?: string, showHidden = false) => {
  const requested = input?.trim() || '~'
  if (requested !== '~' && !isAbsolute(requested)) throw new Error('请输入完整的目录路径')
  const path = requested === '~' ? homedir() : resolve(requested)
  if (!(await stat(path)).isDirectory()) throw new Error('该路径不是文件夹')
  const folders = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && (showHidden || !entry.name.startsWith('.')))
    .map((entry) => ({ name: entry.name, path: join(path, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  const roots = process.platform === 'win32'
    ? Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`).filter(existsSync)
    : ['/']
  return { path, parent: dirname(path), home: homedir(), roots, folders }
})
ipcMain.handle('files:exists', (_e, path: string) => existsSync(path))

ipcMain.handle('shell:reveal', (_e, p: string) => {
  shell.showItemInFolder(p)
})

ipcMain.handle('shell:open-html-file', async (event, file: string) => {
  if (!mainWindow || event.senderFrame !== mainWindow.webContents.mainFrame) throw new Error('无法打开文件')
  if (typeof file !== 'string' || !isAbsolute(file) || !/\.html?$/i.test(file)) throw new Error('无效的 HTML 文件路径')
  const absolute = resolve(file)
  if (!(await stat(absolute).catch(() => null))?.isFile()) throw new Error('文件不存在或无法读取')
  const error = await shell.openPath(absolute)
  if (error) throw new Error(error)
})

ipcMain.handle('clipboard:write-image', async (_e, src: string) => {
  let image
  if (/^data:image\//i.test(src)) {
    image = nativeImage.createFromDataURL(src)
  } else if (/^https?:/i.test(src)) {
    const response = await net.fetch(src)
    if (!response.ok) throw new Error(`图片读取失败：HTTP ${response.status}`)
    image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()))
  } else {
    throw new Error('仅支持 HTTP(S) 或 data URL 图片')
  }
  if (image.isEmpty()) throw new Error('无法识别该图片格式')
  clipboard.writeImage(image)
})

// 链接菜单和外链标签「用系统浏览器打开」；仅放行 http(s)
ipcMain.handle('shell:open-external', (_e, url: string) => {
  if (!/^https?:/i.test(url)) throw new Error('仅支持 http(s) 链接')
  return shell.openExternal(url)
})

ipcMain.on('win:minimize', () => mainWindow?.minimize())
ipcMain.on('win:toggle-maximize', () => {
  if (!mainWindow) return
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
})
ipcMain.handle('win:is-maximized', () => mainWindow?.isMaximized() ?? false)
ipcMain.on('win:close', () => mainWindow?.close())

ipcMain.handle('app:version', () => app.getVersion())

async function withExportWindow<T>(html: string, task: (win: BrowserWindow) => Promise<T>): Promise<T> {
  const tmpHtml = join(tmpdir(), `timber-export-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.html`)
  let win: BrowserWindow | null = null
  try {
    writeFileSync(tmpHtml, html, 'utf-8')
    win = new BrowserWindow({ icon: applicationIcon, show: false, width: 900, height: 1123, webPreferences: { sandbox: true, backgroundThrottling: false } })
    await win.loadFile(tmpHtml)
    await win.webContents.executeJavaScript(
      `(async () => {
        if (document.fonts?.ready) await document.fonts.ready
        await Promise.all([...document.images].map((i) =>
          i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = () => r(0) })))
      })()`
    )
    if (!mainWindow) throw new Error('主窗口已关闭')
    return await task(win)
  } finally {
    win?.destroy()
    try { unlinkSync(tmpHtml) } catch { /* 临时文件清理失败可忽略 */ }
  }
}

ipcMain.handle('export:pdf', async (_e, payload: { html: string; path: string; overwrite: boolean }) => {
  try {
    if (!isAbsolute(payload.path) || !/\.pdf$/i.test(payload.path)) throw new Error('无效的 PDF 保存路径')
    const pdf = await withExportWindow(payload.html, (win) => win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'none' }
    }))
    writeFileSync(payload.path, pdf, { flag: payload.overwrite ? 'w' : 'wx' })
    return { ok: true, path: payload.path }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) }
  }
})

function withExportTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`导出操作超时（${Math.round(ms / 1000)}s）`)), ms)
    promise.then((value) => { clearTimeout(timer); resolve(value) }, (error) => { clearTimeout(timer); reject(error) })
  })
}

ipcMain.handle('export:image', async (_e, payload: { html: string; path: string; overwrite: boolean }) => {
  try {
    if (!isAbsolute(payload.path) || !/\.png$/i.test(payload.path)) throw new Error('无效的 PNG 保存路径')
    const png = await withExportWindow(payload.html, async (win) => {
      const fullHeight = await win.webContents.executeJavaScript(`Math.ceil(document.documentElement.scrollHeight)`) as number
      const [width] = win.getContentSize()
      const height = Math.max(1, fullHeight)
      win.setContentSize(width, height)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const debugger_ = win.webContents.debugger
      try {
        if (!debugger_.isAttached()) debugger_.attach('1.3')
        const shot = await withExportTimeout(debugger_.sendCommand('Page.captureScreenshot', {
          format: 'png', captureBeyondViewport: true, optimizeForSpeed: true,
          clip: { x: 0, y: 0, width, height, scale: 1 }
        }) as Promise<{ data: string }>, 10_000)
        const data = Buffer.from(shot.data, 'base64')
        if (nativeImage.createFromBuffer(data).getSize().height >= height - 5) return data
      } catch {
        /* 下方 capturePage 兜底 */
      } finally {
        if (debugger_.isAttached()) debugger_.detach()
      }
      const image = await withExportTimeout(win.webContents.capturePage({ x: 0, y: 0, width, height }), 30_000)
      if (nativeImage.createFromBuffer(image.toPNG()).getSize().height >= height - 5) return image.toPNG()
      win.setPosition(-10000, -10000)
      win.showInactive()
      await new Promise((resolve) => setTimeout(resolve, 150))
      const retry = await withExportTimeout(win.webContents.capturePage({ x: 0, y: 0, width, height }), 30_000)
      return retry.toPNG()
    })
    writeFileSync(payload.path, png, { flag: payload.overwrite ? 'w' : 'wx' })
    return { ok: true, path: payload.path }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) }
  }
})

ipcMain.handle('export:binary', async (_e, payload: { data: string; path: string; overwrite: boolean }) => {
  try {
    if (!isAbsolute(payload.path) || !/\.docx$/i.test(payload.path)) throw new Error('无效的 DOCX 保存路径')
    writeFileSync(payload.path, Buffer.from(payload.data, 'base64'), { flag: payload.overwrite ? 'w' : 'wx' })
    return { ok: true, path: payload.path }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) }
  }
})

ipcMain.handle('export:html', async (_e, payload: { html: string; path: string; overwrite: boolean }) => {
  try {
    if (!isAbsolute(payload.path) || !/\.html?$/i.test(payload.path)) throw new Error('无效的 HTML 保存路径')
    writeFileSync(payload.path, payload.html, { encoding: 'utf8', flag: payload.overwrite ? 'w' : 'wx' })
    return { ok: true, path: payload.path }
  } catch (err) {
    return { ok: false, error: String(err instanceof Error ? err.message : err) }
  }
})

// 版本更新：偏好由渲染端持久化并在初始化时传入，状态经 'update-status-changed' 推送
ipcMain.handle('update-check', () => updateService.checkForUpdates())
ipcMain.handle('update-download', () => updateService.downloadUpdate())
ipcMain.handle('update-status-current', () => updateService.getCurrentStatus())
ipcMain.handle('update-quit-and-install', () => updateService.quitAndInstall())
ipcMain.on('update-set-prefs', (_e, prefs) => updateService.applyPrefs(prefs))

// 当前版本更新日志：release-notes.md 随包携带（extraResources），dev 下读项目根
ipcMain.handle('app:current-release-notes', () => {
  const candidates = [
    join(process.resourcesPath ?? '', 'release-notes.md'),
    join(app.getAppPath(), 'release-notes.md')
  ]
  for (const p of candidates) {
    try {
      if (p && existsSync(p)) {
        const md = readFileSync(p, 'utf-8')
        return extractReleaseNotesSection(md, app.getVersion()) ?? md.trim()
      }
    } catch {
      /* 尝试下一个候选路径 */
    }
  }
  return null
})
