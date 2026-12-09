// resources/logo.svg → window/package PNG and the Windows shortcut ICO.
// 用法：node scripts/gen-icon.mjs
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import sharp from 'sharp'

const build = fileURLToPath(new URL('../build/', import.meta.url))
const generated = join(build, '.generated')
const windowsIcons = join(generated, 'windows-icons')
await mkdir(windowsIcons, { recursive: true })
const svg = await readFile(new URL('../resources/logo.svg', import.meta.url))

// 先以矢量源的 4 倍（2048 px）光栅化，再缩至 1024，而不是放大已经量化的 512 px 边缘。
const png = await sharp(svg, { density: 288 })
  .resize(1024, 1024, { kernel: sharp.kernel.lanczos3 })
  .png()
  .toBuffer()
await writeFile(join(build, 'icon.png'), png)

// Give Explorer a native ICO with sizes suitable for desktop, taskbar, and high DPI.
const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
const frames = await Promise.all(sizes.map(size => sharp(png)
  .resize(size, size, { kernel: sharp.kernel.lanczos3 })
  .png()
  .toBuffer()))
const directory = Buffer.alloc(6 + sizes.length * 16)
directory.writeUInt16LE(1, 2)
directory.writeUInt16LE(sizes.length, 4)
let offset = directory.length
for (const [index, frame] of frames.entries()) {
  const entry = 6 + index * 16
  directory[entry] = directory[entry + 1] = sizes[index] % 256
  directory.writeUInt16LE(1, entry + 4)
  directory.writeUInt16LE(32, entry + 6)
  directory.writeUInt32LE(frame.length, entry + 8)
  directory.writeUInt32LE(offset, entry + 12)
  offset += frame.length
}
const ico = Buffer.concat([directory, ...frames])
const iconName = 'app-icon-' + createHash('sha256').update(ico).digest('hex').slice(0, 16) + '.ico'
await writeFile(join(windowsIcons, iconName), ico)
for (const entry of await readdir(windowsIcons, { withFileTypes: true })) {
  if (entry.isFile() && /^app-icon-[a-f0-9]{16}\.ico$/.test(entry.name) && entry.name !== iconName) {
    await unlink(join(windowsIcons, entry.name))
  }
}
await writeFile(join(generated, 'app-icon.nsh'), '!define TIMBER_APP_ICON_NAME "' + iconName + '"\n')
console.log('[gen-icon] 已从同一 Logo 生成应用 PNG 和 Windows ICO')
