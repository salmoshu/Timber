import type { Project } from '@shared/types'
import { rawBaseFor, rawProjectFileUrl, useStore } from '../store'
import type { MenuItem } from './ContextMenu'

export function htmlDefaultAppItems(project: Project, path: string, revision?: string): MenuItem[] {
  const bridge = window.timber
  if (!bridge || !/\.html?$/i.test(path)) return []
  return [{
    key: 'open-default-app',
    label: '在默认应用中打开',
    onClick: () => {
      const open = async (): Promise<void> => {
        if (project.remoteId || revision) {
          const connected = () => !project.remoteId || useStore.getState().remotes.some((r) => r.id === project.remoteId && r.connected)
          if (!connected()) throw new Error('请先重新连接远程项目')
          const base = await rawBaseFor(project.id)
          const url = rawProjectFileUrl(base, project.id, path, revision)
          // Only hand the OS a live, revision-specific URL. The browser loads relative resources from it.
          const response = await fetch(url, { method: 'HEAD', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000) })
            .catch(() => { throw new Error('无法连接文件服务，请检查项目连接') })
          if (!response.ok) throw new Error(`无法读取 HTML 文件（HTTP ${response.status}）`)
          if (!connected() || await rawBaseFor(project.id) !== base) throw new Error('项目连接已改变，请重试')
          await bridge.openInSystemBrowser(url)
        } else {
          await bridge.openHtmlFile(`${project.path}/${path}`)
        }
      }
      void open().catch((error) => {
        const message = String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
        useStore.getState().toast('err', `无法在默认应用中打开：${message}`)
      })
    }
  }]
}
