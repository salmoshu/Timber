const properties = ['background', 'sidebar', 'panel', 'text', 'accent', 'code']
const literalColor = /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|rgba?\([\d.,\s%/+-]+\))$/i
const isColor = (value) => typeof value === 'string' && value.length <= 72 && literalColor.test(value) && CSS.supports('color', value)

// Each Viewer is isolated from the Timber renderer. Accept just the current
// palette from its parent and paint in place so viewport/selection survive.
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.type !== 'timber:ua:appearance') return
  const palette = event.data.appearance
  if (!palette || (palette.scheme !== 'light' && palette.scheme !== 'dark')) return
  if (!properties.every((name) => isColor(palette[name]))) return

  const root = document.documentElement
  for (const name of properties) root.style.setProperty(`--timber-${name}`, palette[name])
  root.dataset.theme = palette.scheme
  root.dataset.timberAppearance = palette.scheme
})
