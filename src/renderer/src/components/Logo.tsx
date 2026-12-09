import { useId } from 'react'
import logo from '../../../../resources/logo.svg?raw'

const svg = logo.match(/<svg\b[^>]*\bviewBox="([^"]+)"[^>]*>([\s\S]*)<\/svg>/)
if (!svg) throw new Error('The Timber app logo must be an SVG with a viewBox')
const [, viewBox, artwork] = svg

export default function Logo({ size = 20, animated = true }: { size?: number; animated?: boolean }) {
  const id = useId()
  // Inline only the bundled artwork, so our animation CSS can reach its
  // shapes. Each logo gets its own gradient and fragment references.
  const markup = artwork
    .replace(/\bid="([^"]+)"/g, (_, name: string) => `id="${id}-${name}"`)
    .replace(/url\(#([^)]+)\)/g, (_, name: string) => `url(#${id}-${name})`)
  return (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      className={!animated ? (size < 30 ? 'timber-logo-compact' : undefined) :
        size < 30 ? 'timber-logo timber-logo-compact' : 'timber-logo'}
      role="img"
      aria-label="Timber"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  )
}
