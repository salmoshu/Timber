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
    let title: string | null = null
    let svgTitle: Element | null = null

    const clear = () => {
      view.clearTimeout(timer)
      if (active) {
        if (title !== null && active.getAttribute('title') === '') active.setAttribute('title', title)
        if (svgTitle && !active.querySelector(':scope > title')) active.prepend(svgTitle)
        const ids = (active.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((id) => id && id !== tip.id)
        if (ids.length) active.setAttribute('aria-describedby', ids.join(' '))
        else active.removeAttribute('aria-describedby')
      }
      svgTitle = null
      title = null
      active = null
      tip.hidden = true
    }
    const targetOf = (event: Event) => {
      const target = event.target as Element | null
      if (!target?.closest || target.closest('[data-no-timber-hint], iframe, option, .monaco-editor, [contenteditable]')) return null
      const selector = graph ? '[data-node-id], [data-edge-label], [title]' : '[title]'
      return target.closest(selector)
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
      const label = trim(node ? target.getAttribute('data-node-label') || target.querySelector('[data-node-label]')?.textContent
        : edge ? target.getAttribute('data-edge-label') : target.getAttribute('title'))
      if (!label) return
      title = target.getAttribute('title')
      svgTitle = graph ? target.querySelector(':scope > title') : null
      if (title !== null) target.setAttribute('title', '')
      if (svgTitle) svgTitle.remove()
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
        tip.toggleAttribute('data-graph', node || edge)
        if (kind) add('span', 'timber-hint-kind', kind)
        add(node || edge ? 'strong' : 'span', 'timber-hint-label', label)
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
    for (const event of ['pointerdown', 'scroll', 'wheel']) doc.addEventListener(event, clear, { capture: true, passive: true })
    doc.addEventListener('keydown', (event) => { if (event.key === 'Escape') clear() }, true)
    view.addEventListener('blur', clear)
    view.addEventListener('resize', clear)
  }
  if (doc.body) start()
  else doc.addEventListener('DOMContentLoaded', start, { once: true })
}

export function installTimberHints(): void { attachHints(document, hintStyles, false) }

export function timberHintsScript(graph: boolean): string {
  return `(${attachHints.toString()})(document, ${JSON.stringify(hintStyles)}, ${graph});`
}
