export function gitChangeName(path: string): string {
  const name = path.split('/').filter(Boolean).at(-1)
  if (!name) return path
  return path.endsWith('/') ? `${name}/` : name
}
