import { useEffect, useState } from 'react'
import { IconClose, IconMaximize, IconMinimize, IconRestore } from './icons'

export default function WindowControls() {
  const bridge = window.timber
  const customControls = !!bridge && bridge.platform !== 'darwin'
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    if (!customControls || !bridge) return
    let needsInitialState = true
    const unsubscribe = bridge.onWindowMaximized((value) => {
      needsInitialState = false
      setMaximized(value)
    })
    void bridge.winIsMaximized().then((value) => {
      if (needsInitialState) setMaximized(value)
    }).catch(() => undefined)
    return () => {
      needsInitialState = false
      unsubscribe()
    }
  }, [bridge, customControls])

  if (!customControls || !bridge) return null
  return <>
    <button className="tb-window" type="button" onClick={() => bridge.winMinimize()} title="最小化" aria-label="最小化"><IconMinimize /></button>
    <button className="tb-window" type="button" onClick={() => bridge.winToggleMaximize()} title={maximized ? '还原' : '最大化'} aria-label={maximized ? '还原' : '最大化'}>
      {maximized ? <IconRestore /> : <IconMaximize />}
    </button>
    <button className="tb-window tb-close" type="button" onClick={() => bridge.winClose()} title="关闭" aria-label="关闭窗口"><IconClose /></button>
  </>
}
