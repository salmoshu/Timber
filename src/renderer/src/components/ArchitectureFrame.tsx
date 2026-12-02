import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { hasDialog } from '../utils/dialogs'
import { readGraphNode, type GraphNode } from '../utils/exploreKnowledge'
import GraphPresentationBar from './GraphPresentationBar'

const STAGE = 'timber:architecture-stage'
const READY = 'timber:architecture-ready'
const NODE = 'timber:architecture-node'

function connectViewer(html: string, token: string): string {
  const script = `<style>html[data-present="true"] #btn-present { display: none !important }</style><script>
    (() => {
      const token = ${JSON.stringify(token)};
      const root = document.documentElement;
      const active = () => root.getAttribute('data-present') === 'true';
      const publish = () => window.parent.postMessage({ type: '${STAGE}', token, active: active() }, '*');
      new MutationObserver(publish).observe(root, { attributes: true, attributeFilter: ['data-present'] });
      window.addEventListener('message', (event) => {
        if (event.source === window.parent && event.data?.type === '${STAGE}' && event.data.token === token && event.data.exit && active()) {
          const button = document.getElementById('btn-present');
          button?.click();
          if (event.data.focus) button?.focus({ preventScroll: true });
        }
      });
      publish();

      const graph = document.querySelector('.diagram-container svg');
      if (graph) {
        const publishNode = () => {
          const nodes = graph.querySelectorAll('[data-node-id][data-focus-selected]');
          const element = nodes.length === 1 ? nodes[0] : null;
          const node = element ? { label: element.getAttribute('data-node-label') || element.getAttribute('data-node-id') } : null;
          window.parent.postMessage({ type: '${NODE}', token, node }, '*');
        };
        new MutationObserver(publishNode).observe(graph, { attributes: true, attributeFilter: ['data-focus-active'] });
        publishNode();
      }

      // The preview is mounted at its real viewport size but not yet shown.
      // Wait for Archify's joint reader/toolbar layout, not just HTML load.
      let ready = false;
      const publishReady = () => {
        if (ready) return;
        ready = true;
        clearTimeout(fallback);
        window.parent.postMessage({ type: '${READY}', token }, '*');
      };
      const fallback = setTimeout(publishReady, 2000);
      const settle = async () => {
        if (window.Archify?.layoutStability?.whenStable) {
          await window.Archify.layoutStability.whenStable();
        } else {
          await document.fonts?.ready;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
      };
      const onLoad = () => { void settle().then(publishReady, publishReady); };
      if (document.readyState === 'complete') onLoad();
      else window.addEventListener('load', onLoad, { once: true });
    })();
  </script>`
  const at = html.lastIndexOf('</body>')
  return at < 0 ? html + script : html.slice(0, at) + script + html.slice(at)
}

type FrameDocument = { token: string; source: string; title: string }

export default function ArchitectureFrame({ html, title, name, placeholder, active, onPresentationChange, onNodeSelection }: {
  html: string | null
  title: string
  name?: string
  placeholder?: ReactNode
  active: boolean
  onPresentationChange: (active: boolean) => void
  onNodeSelection(node: GraphNode | null): void
}) {
  const wanted = useMemo<FrameDocument | null>(() => {
    if (!html) return null
    const token = crypto.randomUUID()
    return { token, source: connectViewer(html, token), title }
  }, [html, title])
  const [visible, setVisible] = useState<FrameDocument | null>(null)
  const [stageToken, setStageToken] = useState<string | null>(null)
  const [selection, setSelection] = useState<{ token: string; node: GraphNode | null }>()
  const nodes = useRef(new Map<string, HTMLIFrameElement>())
  const latest = useRef({ wanted, visible, active, onPresentationChange })
  const presenting = useRef<string | null>(null)
  const inPresentation = active && stageToken !== null && stageToken === visible?.token
  const exit = (focus: boolean): void => {
    const token = presenting.current
    if (token) nodes.current.get(token)?.contentWindow?.postMessage({ type: STAGE, token, exit: true, focus }, '*')
  }
  const selectedNode = wanted && visible?.token === wanted.token && selection?.token === wanted.token ? selection.node : null
  useLayoutEffect(() => { onNodeSelection(selectedNode) }, [onNodeSelection, selectedNode])
  useLayoutEffect(() => () => onNodeSelection(null), [onNodeSelection])

  useLayoutEffect(() => {
    latest.current = { wanted, visible, active, onPresentationChange }
    if (presenting.current && (!active || presenting.current !== visible?.token)) {
      exit(false)
      presenting.current = null
      setStageToken(null)
      onPresentationChange(false)
    }
  }, [wanted, visible, active, onPresentationChange])

  useLayoutEffect(() => {
    const receive = (event: MessageEvent): void => {
      const data = event.data
      if (!data || typeof data.token !== 'string' || event.source !== nodes.current.get(data.token)?.contentWindow) return
      const current = latest.current
      if (data.type === READY && current.wanted?.token === data.token) {
        setVisible(current.wanted)
      } else if (data.type === STAGE && current.visible?.token === data.token && typeof data.active === 'boolean') {
        if (data.active && !current.active) {
          nodes.current.get(data.token)?.contentWindow?.postMessage({ type: STAGE, token: data.token, exit: true }, '*')
          return
        }
        const next = data.active ? data.token : null
        if (presenting.current === next) return
        presenting.current = next
        setStageToken(next)
        current.onPresentationChange(next !== null)
      } else if (data.type === NODE && current.wanted?.token === data.token) {
        setSelection({ token: data.token, node: readGraphNode(data.node) })
      }
    }
    const keyDown = (event: KeyboardEvent): void => {
      const token = presenting.current
      if (!token || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasDialog()) return
      event.preventDefault()
      exit(true)
    }
    window.addEventListener('message', receive)
    window.addEventListener('keydown', keyDown)
    return () => {
      window.removeEventListener('message', receive)
      window.removeEventListener('keydown', keyDown)
      if (presenting.current) {
        presenting.current = null
        latest.current.onPresentationChange(false)
      }
    }
  }, [])

  const pending = wanted && wanted.token !== visible?.token ? wanted : null
  const waiting = !wanted || Boolean(pending)
  const frames = [visible, pending].filter((frame): frame is FrameDocument => frame !== null)
  return (
    <div className="av-canvas" aria-busy={waiting} data-presenting={inPresentation || undefined}>
      {inPresentation && <GraphPresentationBar title={visible.title} onExit={() => exit(true)} />}
      {frames.map((frame) => {
        const current = frame.token === visible?.token
        return <iframe key={frame.token} ref={(node) => {
          if (node) nodes.current.set(frame.token, node)
          else nodes.current.delete(frame.token)
        }} className={current ? 'av-frame' : 'av-frame-preload'} sandbox="allow-scripts"
          srcDoc={frame.source} aria-label={frame.title} name={name && name + ':' + frame.token}
          tabIndex={current ? undefined : -1} aria-hidden={current ? undefined : true} />
      })}
      {!visible && waiting && placeholder}
      {visible && waiting && <div className="av-canvas-wait" role="status">正在切换架构图…</div>}
    </div>
  )
}
