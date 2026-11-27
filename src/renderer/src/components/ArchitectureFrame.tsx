import { useLayoutEffect, useMemo, useRef } from 'react'
import { hasDialog } from '../utils/dialogs'

const STAGE = 'timber:architecture-stage'

function connectPresentation(html: string, token: string): string {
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
    })();
  </script>`
  const at = html.lastIndexOf('</body>')
  return at < 0 ? html + script : html.slice(0, at) + script + html.slice(at)
}

export default function ArchitectureFrame({ html, title, onPresentationChange }: {
  html: string
  title: string
  onPresentationChange: (active: boolean) => void
}) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const { token, source } = useMemo(() => {
    const token = crypto.randomUUID()
    return { token, source: connectPresentation(html, token) }
  }, [html])

  useLayoutEffect(() => {
    let presenting = false
    const receive = (event: MessageEvent): void => {
      if (event.source !== frameRef.current?.contentWindow || event.data?.type !== STAGE ||
        event.data.token !== token || typeof event.data.active !== 'boolean') return
      presenting = event.data.active
      onPresentationChange(presenting)
    }
    const keyDown = (event: KeyboardEvent): void => {
      if (!presenting || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || hasDialog()) return
      event.preventDefault()
      frameRef.current?.contentWindow?.postMessage({ type: STAGE, token, exit: true }, '*')
    }
    window.addEventListener('message', receive)
    window.addEventListener('keydown', keyDown)
    return () => {
      window.removeEventListener('message', receive)
      window.removeEventListener('keydown', keyDown)
      if (presenting) onPresentationChange(false)
    }
  }, [token, onPresentationChange])

  return <iframe key={token} ref={frameRef} className="av-frame" sandbox="allow-scripts" srcDoc={source} title={title} />
}
