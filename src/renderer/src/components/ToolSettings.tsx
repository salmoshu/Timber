import { useStore } from '../store'
import EntireSetupButton from './EntireSetup'

const nativeTools = [
  { name: 'Go · gopls', url: 'https://go.dev/gopls/', command: 'go install golang.org/x/tools/gopls@latest' },
  { name: 'Rust · rust-analyzer', url: 'https://rust-analyzer.github.io/book/installation.html', command: 'rustup component add rust-analyzer' },
  { name: 'Python · Pyright', url: 'https://github.com/microsoft/pyright/blob/main/docs/installation.md', command: 'pip install pyright' },
]

export default function ToolSettings() {
  const project = useStore((state) => state.projects.find(({ id }) => id === state.activeProjectId))
  const toast = useStore((state) => state.toast)
  return <div className="st-card st-integrations">
    <h2>工具与集成</h2>
    <div className="st-row"><div className="st-label">Understand-Anything</div><div className="st-hint">
      已内置查看器和本地结构分析。在「探索 → UA 图谱」打开工作区预览即可使用，不需要安装 CLI 或提交图谱。
    </div></div>
    <div className="st-row"><div className="st-label">Entire</div><div className="st-hint">
      已内置 checkpoint 阅读。需要采集新会话时，可为当前 Git 项目安装 CLI、配置钩子。
      {project?.kind !== 'file' && project?.id && <div><EntireSetupButton projectId={project.id} /></div>}
    </div></div>
    <div className="st-row"><div className="st-label">内置工具</div><div className="st-hint">
      Archify、Markdown 编辑器、TypeScript 语言服务、clangd 和知识库写作技能随应用提供。
    </div></div>
    <h3>语言服务</h3>
    <p className="st-hint">不装额外工具也可使用本地符号跳转和补全。安装语义语言服务后，重新启动 Timber 即可使用类型感知的跳转与提示。</p>
    {nativeTools.map(({ name, url, command }) => <div className="st-row" key={name}>
      <div className="st-label">{name}</div><div className="st-hint">
        <a href={url} target="_blank" rel="noreferrer">安装指南</a>{' '}
        <button className="btn-ghost sm" type="button" onClick={() => void navigator.clipboard.writeText(command)
          .then(() => toast('ok', '安装命令已复制')).catch(() => toast('err', '无法复制安装命令'))}>复制安装命令</button>
      </div>
    </div>)}
  </div>
}
