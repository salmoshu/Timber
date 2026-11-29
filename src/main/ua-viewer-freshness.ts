// Matches the version-pinned dashboard loaded by the embedded Viewer HTML.
// Keep the on-disk upstream assets unchanged so upgrades can be verified.
export const uaDashboardAsset = 'assets/index-BEsMWgjw.js'
const upstreamResponseGuard = 'if(!Sf(r))throw new Error("Freshness response was malformed");'
const workspaceResponseGuard = 'if(vt(r)&&r.comparison==="workspace"&&vt(r.graphs)&&Object.keys(r.graphs).length===0)return null;'

export function adaptUAFreshnessLoader(source: string): string {
  // null is the upstream UI's "no freshness comparison" result. All other
  // responses, including genuine failures, still use upstream validation.
  return source.replace(upstreamResponseGuard, workspaceResponseGuard + upstreamResponseGuard)
}

export function uaFreshnessPayload(workspace: boolean, sourceAvailable: boolean, analysisCommit: string) {
  // The working files have no verified commit provenance. Timber already
  // displays that caveat outside the iframe.
  if (workspace) return { comparison: 'workspace', graphs: {} }
  // Pinned sessions read the analysis commit itself, not checkout HEAD.
  const knowledge = sourceAvailable
    ? { status: 'fresh', graphCommitHash: analysisCommit, headCommitHash: analysisCommit,
        changedFileCount: 0, changedFiles: [], commitsBehind: 0, commitsAhead: 0 }
    : { status: 'unknown', reason: 'graph-commit-unavailable', graphCommitHash: analysisCommit || undefined }
  return { graphs: { knowledge } }
}
