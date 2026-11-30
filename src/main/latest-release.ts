const RELEASES = 'https://github.com/salmoshu/Timber/releases'
const LATEST_API = 'https://api.github.com/repos/salmoshu/Timber/releases/latest'

export interface ManualUpdate {
  version: string
  releaseNotes?: string
  downloadUrl: string
}

function versionParts(value: string): number[] | null {
  const match = /^v?(\d{1,8})\.(\d{1,8})\.(\d{1,8})$/.exec(value)
  return match ? match.slice(1).map(Number) : null
}

export function newerMacInstaller(raw: unknown, currentVersion: string, architecture: string): ManualUpdate | null {
  if (!raw || typeof raw !== 'object') return null
  const { tag_name: tag, body, draft, prerelease, assets } = raw as Record<string, unknown>
  if (draft || prerelease || typeof tag !== 'string' || !['arm64', 'x64'].includes(architecture)) return null
  const previous = versionParts(currentVersion)
  const next = versionParts(tag)
  if (!previous || !next) return null
  const changed = next.findIndex((part, i) => part !== previous[i])
  if (changed < 0 || next[changed] < previous[changed]) return null
  const version = next.join('.')
  const assetName = `Timber-${version}-${architecture}.dmg`
  if (!Array.isArray(assets) || !assets.some((asset) => asset?.name === assetName && asset.state === 'uploaded')) return null
  return {
    version,
    releaseNotes: typeof body === 'string' ? body.slice(0, 32_000) : undefined,
    downloadUrl: `${RELEASES}/download/${encodeURIComponent(tag)}/${assetName}`
  }
}

export async function checkLatestMacRelease(version: string, architecture: string): Promise<ManualUpdate | null> {
  const response = await fetch(LATEST_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Timber' },
    signal: AbortSignal.timeout(12_000), redirect: 'error'
  })
  if (!response.ok) throw new Error(`无法查询发布版本（HTTP ${response.status}）`)
  return newerMacInstaller(await response.json(), version, architecture)
}
