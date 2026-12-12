import { apiFor, invalidateResourceTree } from '../store'

const documentName = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|txt|csv|md|epub)$/i
const isImage = (file: File): boolean => /^image\/(png|jpeg|gif|webp)$/i.test(file.type)
  || (!file.type && /\.(png|jpe?g|gif|webp)$/i.test(file.name))

export function clipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return []
  if (data.files?.length) return Array.from(data.files)
  return Array.from(data.items).filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile()).filter((file): file is File => !!file)
}

export async function saveMarkdownFiles(files: File[], projectId: string, docPath: string): Promise<string> {
  if (files.length > 20) throw new Error('一次最多插入 20 个文件')
  for (const file of files) {
    const image = isImage(file)
    if (!image && !documentName.test(file.name)) throw new Error(`不支持的附件类型「${file.name}」`)
    const limit = image ? 8 : 32
    if (!file.size || file.size > limit * 1024 * 1024) throw new Error(`「${file.name}」为空或超过 ${limit} MB`)
  }
  const result: string[] = []
  try {
    for (const file of files) {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result).split(',')[1])
        reader.onerror = () => reject(new Error('附件读取失败'))
        reader.readAsDataURL(file)
      })
      const image = isImage(file)
      const endpoint = image ? 'images' : 'attachments'
      const asset = await apiFor<{ markdownPath: string }>(projectId)('POST', `/api/projects/${projectId}/${endpoint}`, { docPath, name: file.name, data })
      const label = (image ? file.name.replace(/\.[^.]+$/, '') : file.name).replace(/[\[\]\\\r\n]/g, '') || '附件'
      result.push(`${image ? '!' : ''}[${label}](${asset.markdownPath})`)
    }
  } finally {
    if (result.length) invalidateResourceTree(projectId)
  }
  return result.join('\n\n') + '\n'
}

function dataUrlToFile(src: string, alt: string): File {
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/i.exec(src)
  if (!match) throw new Error('仅支持 PNG、JPEG、GIF、WebP 图片数据')
  const binary = atob(match[2])
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  const extension = match[1].toLowerCase() === 'image/jpeg' ? 'jpg' : match[1].split('/')[1]
  const name = (alt.replace(/[\\/:*?"<>|\r\n]/g, '').trim() || 'pasted-image') + `.${extension}`
  return new File([bytes], name, { type: match[1].toLowerCase() })
}

/** Muya imageAction hook: serialize only the project-relative asset path. */
export async function saveMarkdownImageSource(src: string, alt: string, projectId: string, docPath: string): Promise<string> {
  if (!src.startsWith('data:')) return src
  const markdown = await saveMarkdownFiles([dataUrlToFile(src, alt)], projectId, docPath)
  const path = /\]\(([^)]+)\)/.exec(markdown)?.[1]
  if (!path) throw new Error('图片保存后未返回有效的相对路径')
  return path
}
