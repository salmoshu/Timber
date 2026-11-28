import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { hasDialog } from '../utils/dialogs'

const STAGE = 'timber:architecture-stage'
const READY = 'timber:architecture-ready'

function connectViewer(html: string, token: string): string {
  const script = `<script>
    (() => {
      const token = ${JSON.stringify(token)};
      const root = document.documentElement;
      const active = () => root.getAttribute('data-present') === 'true';
      const publish = () => window.parent.postMessage({ type: '${STAGE}', token, active: active() }, '*');
      new MutationObserver(publish).observe(root, { attributes: true, attributeFilter: ['data-present'] });
      window.addEventListener('message', (event) => {
        if (event.source === window.parent && event.data?.type === '${STAGE}' && event.data.token === token && event.data.exit && active()) {
          document.getElementById('btn-present')?.click();
        }
      });
      publish();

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

export default function ArchitectureFrame({ html, title, name, placeholder, onPresentationChange }: {
  html: string | null
  title: string
  name?: string
  placeholder?: ReactNode
  onPresentationChange: (active: boolean) => void
}) {
  const wanted = useMemo<FrameDocument | null>(() => {
    if (!html) return null
    const token = crypto.randomUUID()
    return { token, source: connectViewer(html, token), title }
  }, [html, title])
  const [visible, setVisible] = useState<FrameDocument | null>(null)
  const nodes = useRef(new Map<string, HTMLIFrameElement>())
  const latest = useRef({ wanted, visible, onPresentationChange })
  const presenting = useRef<string | null>(null)

  useLayoutEffect(() => {
    latest.current = { wanted, visible, onPresentationChange }
    if (presenting.current && presenting.current !== visible?.token) {
      presenting.current = null
      onPresentationChange(false)
    }
  }, [wanted, visible, onPresentationChange])

  useLayoutEffect(() => {
    const receive = (event: MessageEvent): void => {
      const data = event.data
      if (!data || typeof data.token !== 'string' || event.source !== nodes.current.get(data.token)?.contentWindow) return
      const current = latest.current
      if (data.type === READY && current.wanted?.token === data.token) {
        setVisible(current.wanted)
      } else if (data.type === STAGE && current.visible?.token === data.token && typeof data.active === 'boolean') {
        presenting.current = data.active ? data.token : null
        current.onPresentationChange(data.active)
      }
    }
    const keyDown = (event: KeyboardEvent): void => {
      const token = presenting.current
      if (!token || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasDialog()) return
      event.preventDefault()
      nodes.current.get(token)?.contentWindow?.postMessage({ type: STAGE, token, exit: true }, '*')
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
    <div className="av-canvas" aria-busy={waiting}>
      {frames.map((frame) => {
        const current = frame.token === visible?.token
        return <iframe key={frame.token} ref={(node) => {
          if (node) nodes.current.set(frame.token, node)
          else nodes.current.delete(frame.token)
        }} className={current ? 'av-frame' : 'av-frame-preload'} sandbox="allow-scripts"
          srcDoc={frame.source} title={frame.title} name={name && name + ':' + frame.token}
          tabIndex={current ? undefined : -1} aria-hidden={current ? undefined : true} />
      })}
      {!visible && waiting && placeholder}
      {visible && waiting && <div className="av-canvas-wait" role="status">正在切换架构图…</div>}
    </div>
  )
}
