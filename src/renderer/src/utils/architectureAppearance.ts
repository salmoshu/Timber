import { THEME_PALETTES, type ThemeId } from './settings'

// The two graph viewers render in separate frames. Keep their base canvas
// and chrome palette sourced from the same resolved Timber theme.
export function architectureAppearance(theme: ThemeId) {
  const { dark, background, sidebar, panel, text, accent, code } = THEME_PALETTES[theme]
  return { scheme: dark ? 'dark' as const : 'light' as const, background, sidebar, panel, text, accent, code }
}
