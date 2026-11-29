import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { ApiInfo, ArchitectureLibrary, Project } from '@shared/types'

function libraryPath(projectKey: string): string {
  if (typeof projectKey !== 'string' || !projectKey) throw new Error('缺少架构图所属项目')
  const file = createHash('sha256').update(projectKey).digest('hex') + '.json'
  return join(app.getPath('userData'), 'architecture-library', file)
}

function validate(value: ArchitectureLibrary): void {
  if (!value || !Array.isArray(value.diagrams) || value.diagrams.some((item) =>
    !item || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name ||
    typeof item.updatedAt !== 'string' || (item.prompt !== undefined && typeof item.prompt !== 'string') ||
    (item.spec !== null && (item.spec?.diagram_type !== 'architecture' || !Array.isArray(item.spec.components)))
  ) || (value.activeId !== null && !value.diagrams.some((item) => item.id === value.activeId))) {
    throw new Error('架构图列表格式不正确')
  }
}

async function readLegacyLibrary(projectKey: string): Promise<ArchitectureLibrary | null> {
  try {
    const value = JSON.parse(await readFile(libraryPath(projectKey), 'utf8')) as ArchitectureLibrary
    validate(value)
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeLegacyLibrary(projectKey: string, value: ArchitectureLibrary): Promise<void> {
  const file = libraryPath(projectKey)
  const temp = `${file}.${randomUUID()}.tmp`
  await mkdir(dirname(file), { recursive: true })
  try {
    await writeFile(temp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function localLibrary(info: ApiInfo | null, key: string): Promise<string | null> {
  if (!info || typeof key !== 'string' || !isAbsolute(key)) return null
  const response = await fetch(info.base + '/api/projects', {
    headers: { 'X-Timber-Token': info.token }, signal: AbortSignal.timeout(12_000)
  })
  if (!response.ok) throw new Error('无法读取本机项目列表')
  const result = await response.json() as { projects: Project[] }
  const project = result.projects.find((p) => p.path === key && p.kind !== 'file')
  return project ? info.base + '/api/projects/' + encodeURIComponent(project.id) + '/arch/library' : null
}

async function projectLibrary(url: string, token: string, value?: ArchitectureLibrary, migration = false): Promise<Response> {
  const response = await fetch(url, {
    method: value ? 'PUT' : 'GET',
    headers: {
      'X-Timber-Token': token,
      ...(value ? { 'Content-Type': 'application/json' } : {}),
      ...(migration ? { 'If-None-Match': '*' } : {})
    },
    body: value ? JSON.stringify(value) : undefined,
    signal: AbortSignal.timeout(20_000)
  })
  if (!response.ok && !(migration && response.status === 412)) {
    const detail = await response.json().catch(() => null) as { error?: string } | null
    throw new Error(detail?.error ?? '无法访问项目架构图列表')
  }
  return response
}

export async function readArchLibrary(projectKey: string, info: ApiInfo | null): Promise<ArchitectureLibrary | null> {
  const url = await localLibrary(info, projectKey)
  if (!url || !info) return readLegacyLibrary(projectKey)
  const response = await projectLibrary(url, info.token)
  const current = await response.json() as ArchitectureLibrary | null
  if (current !== null) { validate(current); return current }
  const legacy = await readLegacyLibrary(projectKey)
  if (!legacy) return null
  // Read-only projects can still show legacy diagrams. Do not discard them
  // when the project copy could not be written.
  const migrated = await projectLibrary(url, info.token, legacy, true).catch(() => null)
  if (!migrated) return legacy
  // Preserve the original until a project copy has been written. If a
  // concurrent save won, prefer that copy without overwriting it.
  if (migrated.status === 412) return readArchLibrary(projectKey, info)
  await rm(libraryPath(projectKey), { force: true }).catch(() => {})
  return legacy
}

export async function writeArchLibrary(projectKey: string, value: ArchitectureLibrary, info: ApiInfo | null): Promise<void> {
  validate(value)
  const url = await localLibrary(info, projectKey)
  if (!url || !info) return writeLegacyLibrary(projectKey, value)
  await projectLibrary(url, info.token, value)
}
