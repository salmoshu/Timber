import React from 'react'
import { createRoot } from 'react-dom/client'
import { installTimberHints } from '@shared/hint-layer'
import App from './App'
import UpdateCard from './components/UpdateCard'
import './brand-tokens.css'
import './styles.css'
import './prose.css'
import './studio-chrome.css'
import './workspace-chrome.css'
import './chat-chrome.css'

// 版本标记（vite define 注入）：供打包脚本校验 bundle 新鲜度、也便于运行时排查
document.documentElement.dataset.appVersion =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'

installTimberHints()

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
    <UpdateCard />
  </React.StrictMode>
)
