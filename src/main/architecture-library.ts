import { app } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ArchitectureLibrary } from '@shared/types'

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

export async function readArchLibrary(projectKey: string): Promise<ArchitectureLibrary | null> {
  try {
    const value = JSON.parse(await readFile(libraryPath(projectKey), 'utf8')) as ArchitectureLibrary
    validate(value)
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function writeArchLibrary(projectKey: string, value: ArchitectureLibrary): Promise<void> {
  validate(value)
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
