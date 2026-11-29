// An adapter for the pinned UA v2.9.8 build. It composes UA's original
// controls and state rather than cloning buttons or replacing graph logic.
const desktopActions = /a\.jsxs\("div",\{className:"flex items-center gap-2 sm:gap-4 shrink-0",children:\[a\.jsx\(Nr,\{\}\),a\.jsx\(jr,\{\}\),.*?\]\}\)\]\}\),(?=a\.jsx\(wr,\{\}\))/g
const desktopAside = 'a.jsx("aside",{className:"w-[260px] md:w-[300px] lg:w-[360px] shrink-0 bg-surface border-l border-border-subtle overflow-auto",children:F})'
const canvasReminder = ',a.jsx("div",{className:"absolute top-3 right-3 text-sm text-text-muted/60 pointer-events-none select-none",children:z.common.pressKeyboard})'
const appFunction = 'function Rf({accessToken:'

const chrome = String.raw`
function TimberUAIcon({path}) {
  return a.jsx("svg", { width:16, height:16, viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", strokeWidth:1.7, strokeLinecap:"round", "aria-hidden":true, children:a.jsx("path",{d:path}) });
}
function TimberUATools({words, onPath, onHelp}) {
  const root = w.useRef(null), trigger = w.useRef(null);
  const [shown, setShown] = w.useState(false);
  const filter = x(state => state.filterPanelOpen), exporting = x(state => state.exportMenuOpen);
  const open = shown || filter || exporting;
  const label = /[\u3400-\u9fff]/.test(words.sidebar.info) ? "图谱工具" : "Graph tools";
  const close = () => {
    const state = x.getState();
    if (state.filterPanelOpen) state.toggleFilterPanel();
    if (state.exportMenuOpen) state.toggleExportMenu();
    setShown(false);
  };
  w.useEffect(() => {
    if (!open) return;
    const outside = (event) => { if (!root.current?.contains(event.target)) close(); };
    const escape = (event) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const state = x.getState();
      if (state.filterPanelOpen || state.exportMenuOpen) {
        const which = state.filterPanelOpen ? ".timber-ua-filter" : ".timber-ua-export";
        if (state.filterPanelOpen) state.toggleFilterPanel();
        if (state.exportMenuOpen) state.toggleExportMenu();
        (shown ? root.current?.querySelector(which + " button") : trigger.current)?.focus();
      } else {
        setShown(false);
        trigger.current?.focus();
      }
    };
    window.addEventListener("click", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("click", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open, shown]);
  const action = (label, path, run) => a.jsxs("button", {
    type:"button", onClick:()=>{close();run();},
    children:[a.jsx(TimberUAIcon,{path}),label]
  });
  return a.jsxs("div", {
    ref:root, "data-timber-ua-tools":"", "data-open":open ? "" : undefined,
    children:[
      a.jsx("button",{ref:trigger,type:"button",className:"timber-ua-icon-button",onClick:()=>open ? close() : setShown(true),
        title:label,"aria-label":label,"aria-expanded":open,"aria-controls":"timber-ua-tools",
        children:a.jsx(TimberUAIcon,{path:"M4 6h16M4 12h16M4 18h16"})}),
      a.jsxs("div",{id:"timber-ua-tools",hidden:!open,className:"timber-ua-menu-panel",children:[
        a.jsx("div",{className:"timber-ua-filter",children:a.jsx(Nr,{})}),
        a.jsx("div",{className:"timber-ua-export",children:a.jsx(jr,{})}),
        action(words.pathFinder.title,"M13 7h8m0 0v8m0-8l-8 8-4-4-6 6",onPath),
        action(words.keyboardShortcuts.showHelp,"M4 5h16v14H4zM8 9h.01M12 9h.01M16 9h.01M8 13h.01M12 13h.01M16 13h.01M9 16h6",onHelp)
      ]})
    ]
  });
}
function TimberUAInspector({words, children}) {
  const [collapsed, setCollapsed] = w.useState(false);
  const zh = /[\u3400-\u9fff]/.test(words.info);
  const label = zh ? (collapsed ? "展开图谱侧栏" : "折叠图谱侧栏") : (collapsed ? "Expand graph sidebar" : "Collapse graph sidebar");
  return a.jsxs("aside",{"data-timber-ua-inspector":"", "data-collapsed":collapsed ? "" : undefined,children:[
    a.jsx("div",{className:"timber-ua-inspector-head",children:a.jsx("button",{
      type:"button",className:"timber-ua-icon-button",onClick:()=>setCollapsed(!collapsed),
      title:label,"aria-label":label,"aria-expanded":!collapsed,"aria-controls":"timber-ua-inspector",
      children:a.jsx(TimberUAIcon,{path:collapsed ? "M14 6l-6 6 6 6M19 5v14" : "M8 6l6 6-6 6M19 5v14"})
    })}),
    a.jsx("div",{id:"timber-ua-inspector",hidden:collapsed,children})
  ]});
}
`

export function adaptUAChrome(source: string): string {
  const actions = [...source.matchAll(desktopActions)]
  const markers = [desktopAside, canvasReminder, appFunction]
  if (actions.length !== 1 || markers.some((marker) => source.indexOf(marker) < 0 || source.indexOf(marker) !== source.lastIndexOf(marker))) return source
  return source.replace(actions[0][0], 'a.jsx(TimberUATools,{words:z,onPath:m,onHelp:()=>v(!0)})]}),')
    .replace(desktopAside, 'a.jsx(TimberUAInspector,{words:z.sidebar,children:F})')
    .replace(canvasReminder, '')
    .replace(appFunction, chrome + appFunction)
}
