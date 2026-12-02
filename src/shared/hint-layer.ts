const hintStyles = `
.timber-hint[hidden] { display: none !important; }
.timber-hint {
  position: fixed; inset: auto; z-index: 2147483000; pointer-events: none;
  box-sizing: border-box; width: max-content; max-width: min(310px, calc(100vw - 20px));
  max-height: calc(100vh - 20px); overflow: hidden; overflow-wrap: anywhere;
  display: grid; gap: 3px; padding: 6px 9px; border: 1px solid var(--timber-line, var(--panel-border, var(--line, #dedee3)));
  border-radius: 7px; color: var(--timber-text, var(--text, var(--ink, #18181b)));
  background: var(--timber-panel, var(--panel, var(--paper, #fff)));
  box-shadow: 0 2px 5px #0e172516, 0 7px 22px #0e17252b;
  font: 500 11.5px/1.45 var(--font-sans, system-ui), sans-serif; letter-spacing: normal;
  white-space: pre-line; text-align: start; text-transform: none;
}
.timber-hint[data-graph] { padding: 8px 11px; gap: 4px; font-size: 12px; }
.timber-hint > strong { font: inherit; font-weight: 600; }
.timber-hint-kind {
  justify-self: start; padding: 0 5px; border-radius: 4px; font-size: 10px; font-weight: 600;
  color: var(--timber-accent, var(--arrow-emphasis, var(--accent, #1947ca)));
  background: color-mix(in srgb, currentColor 11%, transparent);
}
.timber-hint-detail { opacity: .78; font-size: 11px; line-height: 1.5; }
`

// Keep this function self-contained: isolated viewer documents run its bundled
// function source, with only their own document and Timber's styles as inputs.
function attachHints(doc: Document, css: string, graph: boolean): void {
  const start = () => {
    if (doc.getElementById('timber-ui-hint')) return
    const view = doc.defaultView!
    const svgNamespace = 'http://www.w3.org/2000/svg'
    const titleOf = (element: Element) => element.namespaceURI === svgNamespace ? element.querySelector(':scope > title') : null
    if (graph) {
      // Archify's SVG title is a native tooltip for the whole canvas, including
      // nodes whose own native titles Timber is already suppressing.
      for (const title of doc.querySelectorAll('svg > title[id$="archify-diagram-title"]')) {
        const svg = title.parentElement!
        const description = svg.querySelector(':scope > desc[id]')
        svg.setAttribute('aria-label', title.textContent ?? '')
        svg.removeAttribute('aria-labelledby')
        if (description) {
          const ids = new Set([...(svg.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean), description.id])
          svg.setAttribute('aria-describedby', [...ids].join(' '))
        }
        title.remove()
      }
      for (const frame of doc.querySelectorAll('iframe.snapshot-frame[title]')) {
        frame.setAttribute('aria-label', frame.getAttribute('title')!)
        frame.removeAttribute('title')
      }
    }
    const style = doc.createElement('style')
    style.textContent = css
    doc.head.append(style)
    const tip = doc.createElement('div')
    tip.className = 'timber-hint'
    tip.id = 'timber-ui-hint'
    tip.setAttribute('role', 'tooltip')
    tip.hidden = true
    doc.body.append(tip)

    let active: Element | null = null
    let timer = 0
    const restoreNative: Array<() => void> = []

    const hide = () => {
      view.clearTimeout(timer)
      if (active && !tip.hidden) {
        const ids = (active.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== tip.id)
        if (ids.length) active.setAttribute('aria-describedby', ids.join(' '))
        else active.removeAttribute('aria-describedby')
      }
      tip.hidden = true
    }
    const clear = () => {
      hide()
      for (const restore of restoreNative.splice(0)) restore()
      active = null
    }
    const targetOf = (event: Event) => {
      const target = event.target as Element | null
      if (!target?.closest || target.closest('[data-no-timber-hint], iframe, option, .monaco-editor, [contenteditable]')) return null
      for (let element: Element | null = target; element; element = element.parentElement) {
        if (element === active || element.hasAttribute('title') || titleOf(element) ||
            graph && (element.hasAttribute('data-node-id') || element.hasAttribute('data-edge-label'))) return element
      }
      return null
    }
    const muteNative = (target: Element) => {
      // An inner SVG title (e.g. a source badge) can fall back to a parent
      // title. Mute the whole hit ancestry while Timber owns the hint.
      for (let current: Element | null = target; current; current = current.parentElement) {
        const element = current
        const title = element.getAttribute('title')
        if (title) {
          element.setAttribute('title', '')
          restoreNative.push(() => { if (element.getAttribute('title') === '') element.setAttribute('title', title) })
        }
        const svgTitle = titleOf(element)
        if (svgTitle) {
          svgTitle.remove()
          restoreNative.push(() => { if (!titleOf(element)) element.prepend(svgTitle) })
        }
      }
    }
    const trim = (value?: string | null) => {
      const text = value?.trim() ?? ''
      return text.length > 430 ? text.slice(0, 429) + '…' : text
    }
    const schedule = (target: Element | null, delay: number, pointer?: PointerEvent) => {
      if (active === target) return
      clear()
      if (!target) return
      const node = graph && target.hasAttribute('data-node-id')
      const edge = graph && target.hasAttribute('data-edge-label')
      const svgTitle = titleOf(target)
      const label = trim((node ? target.getAttribute('data-node-label') || target.querySelector('[data-node-label]')?.textContent
        : edge ? target.getAttribute('data-edge-label') : null) || (target.getAttribute('title') ?? svgTitle?.textContent))
      if (!label) return
      muteNative(target)
      active = target
      timer = view.setTimeout(() => {
        if (!target.isConnected) { clear(); return }
        const detail = node ? [...new Set(['sublabel', 'context', 'brand', 'tag']
          .map((key) => trim(target.getAttribute('data-node-' + key))).filter((value) => value && value !== label))].join(' · ') : ''
        const kind = node ? trim(target.getAttribute('data-node-kind')) : ''
        const add = (element: string, className: string, message: string) => {
          const child = doc.createElement(element)
          child.className = className
          child.textContent = message
          tip.append(child)
        }
        tip.replaceChildren()
        const graphHint = graph && (node || edge || Boolean(svgTitle))
        tip.toggleAttribute('data-graph', graphHint)
        if (kind) add('span', 'timber-hint-kind', kind)
        add(graphHint ? 'strong' : 'span', 'timber-hint-label', label)
        if (detail) add('span', 'timber-hint-detail', trim(detail))
        tip.style.top = '0px'
        tip.style.left = '0px'
        tip.hidden = false
        const rect = target.getBoundingClientRect()
        const x = pointer?.clientX ?? rect.left + rect.width / 2
        const top = pointer?.clientY ?? rect.top
        const bottom = pointer?.clientY ?? rect.bottom
        const w = tip.offsetWidth
        const h = tip.offsetHeight
        const leftBound = (value: number) => Math.max(8, Math.min(value, view.innerWidth - w - 8))
        const topBound = (value: number) => Math.max(8, Math.min(value, view.innerHeight - h - 8))
        const center = leftBound(x - w / 2)
        if (graph) {
          const middle = topBound((pointer?.clientY ?? rect.top + rect.height / 2) - h / 2)
          const placements = [
            [center, rect.top - h - 9],
            [center, rect.bottom + 9],
            [rect.right + 9, middle],
            [rect.left - w - 9, middle]
          ]
          const place = placements.find(([left, y]) => left >= 8 && y >= 8 &&
            left + w <= view.innerWidth - 8 && y + h <= view.innerHeight - 8)
          // Clamping against a screen edge can put the hint back over its
          // target. Keep the graph readable when none of the sides has room.
          if (!place) { tip.hidden = true; return }
          tip.style.left = place[0] + 'px'
          tip.style.top = place[1] + 'px'
        } else {
          const y = top - h - 9 >= 8 || bottom + h + 9 > view.innerHeight - 8 ? top - h - 9 : bottom + 9
          tip.style.left = center + 'px'
          tip.style.top = topBound(y) + 'px'
        }
        target.setAttribute('aria-describedby', [target.getAttribute('aria-describedby'), tip.id].filter(Boolean).join(' '))
      }, delay)
    }
    doc.addEventListener('pointerover', (event) => {
      if (!event.buttons && event.pointerType !== 'touch') schedule(targetOf(event), graph ? 330 : 470, event)
    }, true)
    doc.addEventListener('pointerout', (event) => {
      if (active && (!event.relatedTarget || !active.contains(event.relatedTarget as Node))) clear()
    }, true)
    doc.addEventListener('focusin', (event) => {
      const target = targetOf(event)
      if (target?.matches(':focus-visible')) schedule(target, 240)
    })
    doc.addEventListener('focusout', (event) => {
      if (active === event.target) clear()
    })
    // Dismissing the card while the pointer is stationary must not trigger
    // the native fallback. Restore titles only when leaving the target.
    for (const event of ['pointerdown', 'scroll', 'wheel']) doc.addEventListener(event, hide, { capture: true, passive: true })
    doc.addEventListener('keydown', (event) => { if (event.key === 'Escape') hide() }, true)
    view.addEventListener('blur', clear)
    view.addEventListener('resize', hide)
  }
  if (doc.body) start()
  else doc.addEventListener('DOMContentLoaded', start, { once: true })
}

export function installTimberHints(): void { attachHints(document, hintStyles, false) }

export function timberHintsScript(graph: boolean): string {
  return `(${attachHints.toString()})(document, ${JSON.stringify(hintStyles)}, ${graph});`
}
