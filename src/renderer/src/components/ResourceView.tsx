// 资源视图主体：文档类走 Reader，其余文本默认可在 Monaco 中编辑。
import { lazy, Suspense } from 'react'
import { isReaderPath, useStore } from '../store'
import Reader from './Reader'
import TabsBar from './TabsBar'
import WorkspaceRevisionControl from './WorkspaceRevisionControl'
import ExternalPage from './ExternalPage'

const CodeEditor = lazy(() => import('./CodeEditor'))

export default function ResourceView() {
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeTabId))
  const mode = useStore((s) => s.mode)
  const content = tab?.externalUrl
    ? <div className="reader"><TabsBar /><ExternalPage key={tab.id} url={tab.externalUrl} embedded onClose={() => useStore.getState().closeTab(tab.id)} /></div>
    : tab && (!isReaderPath(tab.path) || mode === 'source' && /\.(?:html?|svg)$/i.test(tab.path))
      ? <Suspense fallback={<div className="reader"><TabsBar /><div className="hv-loading">加载代码编辑器…</div></div>}><CodeEditor key={tab.id} path={tab.path} /></Suspense>
      : <Reader />
  return <div className="resource-workspace"><WorkspaceRevisionControl /><div className="resource-workspace-body">{content}</div></div>
}
