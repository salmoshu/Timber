// resources/logo.svg → build/icon.png（electron-builder 默认取 build/icon.png 生成各尺寸 ico/icns）
// 用法：node scripts/gen-icon.mjs
import { readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import sharp from 'sharp'

mkdirSync('build', { recursive: true })
const svg = readFileSync('resources/logo.svg')

// 先以矢量源的 4 倍（2048 px）光栅化，再缩至 1024，而不是放大已经量化的 512 px 边缘。
await sharp(svg, { density: 288 })
  .resize(1024, 1024, { kernel: sharp.kernel.lanczos3 })
  .png()
  .toFile('build/icon.png')
console.log('[gen-icon] build/icon.png (1024x1024) 已生成')
