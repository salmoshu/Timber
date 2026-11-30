type Scheme = 'light' | 'dark'

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Delta's Before/After views are complete Archify pages stored as escaped
// srcdoc attributes. Stamp their theme before either child can run its JS.
function stampTheme(markup: string, scheme: Scheme, style: string, escaped = false): string {
  const root = escaped ? /&lt;html\b[^]*?&gt;/i : /<html\b[^>]*>/i
  const end = escaped ? '&gt;' : '>'
  const head = escaped ? '&lt;/head&gt;' : '</head>'
  const themeAttribute = escaped ? /\sdata-(?:timber-)?theme=&quot;(?:dark|light)&quot;/gi : /\sdata-(?:timber-)?theme="(?:dark|light)"/gi
  const attributes = ` data-theme="${scheme}" data-timber-theme="${scheme}"`
  return markup
    .replace(root, (tag) => tag.slice(0, -end.length).replace(themeAttribute, '') + (escaped ? escapeAttribute(attributes) : attributes) + end)
    .replace(head, (close) => (escaped ? escapeAttribute(style) : style) + close)
}

export function withArchitectureTheme(html: string, scheme: Scheme, variables: Record<string, string>, hints = ''): string {
  const declarations = Object.entries(variables).map(([key, value]) => `--${key}:${value};`).join('')
  const style = `<style id="timber-arch-palette">html[data-theme] {color-scheme:${scheme};${declarations}}</style>` +
    (hints ? `<script>${hints.replace(/<\/script/gi, '<\\/script')}</script>` : '')
  return stampTheme(html, scheme, style).replace(/(<iframe class="snapshot-frame"[^>]*?\ssrcdoc=")([^"]*)(")/g,
    (_match, prefix: string, nested: string, suffix: string) => prefix + stampTheme(nested, scheme, style, true) + suffix)
}
