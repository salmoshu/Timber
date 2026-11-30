import type { ApiInfo, UAViewerRemote } from '@shared/types'

// The top-level Timber renderer provides its already-connected remote. Treat
// it as an origin and token, not a URL for an arbitrary Viewer request.
export function uaViewerTarget(local: ApiInfo | null, key: string, remote?: UAViewerRemote) {
  const project = typeof key === 'string' && /^(?:(rm-[a-z0-9]{1,64}):)?([a-zA-Z0-9_-]{1,128})$/.exec(key)
  if (!project) throw new Error('无效的 UA 项目')
  if (!project[1]) {
    if (!local) throw new Error('本地项目服务尚未就绪')
    return { projectId: project[2], info: local }
  }
  if (remote?.id !== project[1]) throw new Error('请先连接此远程项目')
  if (typeof remote.base !== 'string' || remote.base.length > 512 ||
      typeof remote.token !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(remote.token)) {
    throw new Error('远程项目服务地址无效')
  }
  let endpoint: URL
  try { endpoint = new URL(remote.base) } catch { throw new Error('远程项目服务地址无效') }
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('远程项目服务地址无效')
  const info = { base: endpoint.origin, token: remote.token }
  return { projectId: project[2], info, remoteInfo: info }
}
