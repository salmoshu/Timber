const flows = [
  { type: 'xu', init: 'onInit:c,', callback: 'c(instance);', options: 'minZoom:.01,padding:.1', limit: '.01' },
  { type: 'Au', init: '', callback: '', options: 'padding:.2', limit: '.1' },
  { type: 'Pu', init: '', callback: '', options: 'padding:.15', limit: '.05' }
] as const

// The pinned v2.9.8 dashboard has three React Flow mounts. Capture their
// public onInit controllers without accessing React fibers or editing the
// released bundle on disk. Leave an unfamiliar bundle untouched.
export function adaptUAViewport(source: string): string {
  const replacements = flows.flatMap((flow) => {
    const prefix = `nodeTypes:${flow.type},`
    const bounds = `fitViewOptions:{${flow.options}},minZoom:${flow.limit},maxZoom:`
    const onInit = `onInit:(instance)=>{${flow.callback}window.__timberUAFlow=instance;window.dispatchEvent(new Event("timber:ua:flow-ready"))},`
    return [
      [flow.init + prefix, onInit + prefix],
      [bounds + '2,', `fitViewOptions:{${flow.options},maxZoom:2},minZoom:${flow.limit},maxZoom:4,`]
    ] as const
  })
  if (replacements.some(([before]) => {
    const first = source.indexOf(before)
    return first < 0 || source.indexOf(before, first + before.length) !== -1
  })) return source
  return replacements.reduce((body, [before, after]) => body.replace(before, after), source)
}
