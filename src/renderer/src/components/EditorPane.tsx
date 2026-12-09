import { useEffect, useRef } from 'react'
import CodeMirror from 'codemirror'
import 'codemirror/lib/codemirror.css'
import 'codemirror/addon/edit/closebrackets'
import 'codemirror/addon/selection/active-line'
import 'codemirror/mode/xml/xml'
import 'codemirror/mode/javascript/javascript'
import 'codemirror/mode/css/css'
import 'codemirror/mode/htmlmixed/htmlmixed'
import 'codemirror/mode/markdown/markdown'
import { useStore } from '../store'
import { indentMarkdown, pairMarkdown, smartEnter } from '../utils/markdownEditing'
import { formattingShortcut, MARKDOWN_COMMAND_EVENT, type MarkdownCommandRequest } from '../utils/markdownCommands'
import { useWritingPreferences } from '../utils/writingPreferences'
import { clipboardImageFiles, saveMarkdownImages } from '../utils/markdownImages'
import { applyCodeMirrorCommand, applyCodeMirrorEdit, createSourceRuntime } from '../utils/sourceEditorRuntime'
import { getMarkdownEditor, registerMarkdownEditor } from '../utils/markdownEditorRuntime'
import { isLongDocument } from '../utils/parseLongMarkdown'

interface SourceSession {
  value: string
  history: ReturnType<CodeMirror.Editor['getHistory']>
  selections: ReturnType<CodeMirror.Editor['listSelections']>
  scroll: { left: number; top: number }
}
const savedSessions = new Map<string, SourceSession>()

/** Short documents scroll with the reader. Long source files give CodeMirror its own virtual viewport. */
export default function EditorPane() {
  const hostRef = useRef<HTMLDivElement>(null)
  const cmRef = useRef<CodeMirror.Editor | null>(null)
  const tabId = useStore((state) => state.activeTabId)
  const docPath = useStore((state) => state.activeDoc?.path)
  const projectId = useStore((state) => state.activeProjectId)
  const isMarkdown = useStore((state) => /^(md|markdown|mdown|mkd)$/.test(state.activeDoc?.ext ?? ''))

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const isActive = (state: ReturnType<typeof useStore.getState>): boolean =>
      state.activeProjectId === projectId && state.activeTabId === tabId && state.activeDoc?.path === docPath
    const initialValue = useStore.getState().draft
    const readOnly = !!useStore.getState().activeDoc?.readOnly
    const editorSettings = useStore.getState().settings
    const key = JSON.stringify([projectId, tabId, docPath])
    const saved = savedSessions.get(key)
    const large = isLongDocument(initialValue)
    host.classList.toggle('virtual-source', large)
    const cm = CodeMirror(host, {
      value: saved?.value ?? initialValue,
      mode: isMarkdown ? 'markdown' : 'htmlmixed',
      lineNumbers: editorSettings.sourceCodeLineNumbers,
      lineWrapping: editorSettings.wrapCodeBlocks,
      viewportMargin: large ? 12 : Infinity,
      styleActiveLine: true,
      autofocus: !readOnly,
      readOnly,
      indentUnit: editorSettings.tabSize,
      tabSize: editorSettings.tabSize,
      inputStyle: 'textarea',
      spellcheck: false,
      historyEventDelay: 600,
      extraKeys: { 'Ctrl-Z': 'undo', 'Cmd-Z': 'undo', 'Ctrl-Y': 'redo', 'Cmd-Y': 'redo', 'Ctrl-Shift-Z': 'redo', 'Cmd-Shift-Z': 'redo' }
    })
    if (saved) {
      cm.setHistory(saved.history)
      cm.setSelections(saved.selections, undefined, { scroll: false })
      if (saved.value !== initialValue) cm.replaceRange(initialValue, { line: 0, ch: 0 }, cm.posFromIndex(saved.value.length), 'mode-change')
    }
    cmRef.current = cm
    cm.getWrapperElement().classList.add('editor-plain', 'timber-source-editor')
    cm.getWrapperElement().setAttribute('data-editor', 'source')
    cm.getWrapperElement().setAttribute('aria-label', '原文编辑器')
    let scroll = saved?.scroll ?? { left: 0, top: 0 }
    const rememberScroll = (): void => {
      // Passive effect cleanup can run after React detached the scroller, when scrollTop reads as zero.
      if (!cm.getWrapperElement().isConnected) return
      const { left, top, clientHeight } = cm.getScrollInfo()
      if (!clientHeight) return
      scroll = { left, top }
    }
    if (large) {
      cm.refresh()
      cm.scrollTo(scroll.left, scroll.top)
      cm.on('scroll', rememberScroll)
    }
    // The DOM scroll event may still be queued when a tab switch unmounts us.
    // Sample the live viewport synchronously in the same flush as the draft.
    const runtime = createSourceRuntime(cm, large ? rememberScroll : undefined)
    registerMarkdownEditor(runtime)

    const onChange = (): void => {
      const state = useStore.getState()
      const value = cm.getValue()
      if (isActive(state) && !state.activeDoc?.readOnly && state.draft !== value) state.setDraft(value)
    }
    cm.on('change', onChange)
    let refreshFrame = 0
    const refresh = (): void => {
      cancelAnimationFrame(refreshFrame)
      refreshFrame = requestAnimationFrame(() => cm.refresh())
    }
    const observer = large ? new ResizeObserver(refresh) : null
    observer?.observe(host)
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (!isActive(state)) return
      if (state.settings !== previous.settings) {
        cm.setOption('lineWrapping', state.settings.wrapCodeBlocks)
        cm.setOption('lineNumbers', state.settings.sourceCodeLineNumbers)
        cm.setOption('tabSize', state.settings.tabSize)
        cm.setOption('indentUnit', state.settings.tabSize)
        refresh()
      }
      if (state.draft === previous.draft) return
      if (state.draft !== cm.getValue()) {
        const cursor = cm.getCursor()
        cm.setValue(state.draft)
        cm.setCursor(cursor)
      }
    })

    const insertImages = async (files: File[]): Promise<void> => {
      const state = useStore.getState()
      if (!state.activeProjectId || !state.activeDoc) return
      const value = cm.getValue()
      const start = cm.indexFromPos(cm.getCursor('from'))
      const end = cm.indexFromPos(cm.getCursor('to'))
      const currentTab = state.activeTabId
      try {
        const markdown = await saveMarkdownImages(files, state.activeProjectId, state.activeDoc.path)
        if (cmRef.current !== cm || useStore.getState().activeTabId !== currentTab || cm.getValue() !== value) {
          state.toast('info', '图片已保存到文档旁的 assets 目录；编辑位置已变化，请从目录插入')
          return
        }
        applyCodeMirrorEdit(cm, { start, end, text: markdown, selectionStart: start + markdown.length, selectionEnd: start + markdown.length })
      } catch (error) {
        state.toast('err', `图片插入失败：${error instanceof Error ? error.message : error}`)
      }
    }

    const onImages = (event: Event): void => { void insertImages((event as CustomEvent<File[]>).detail) }
    const onCommand = (event: Event): void => {
      if (isMarkdown) applyCodeMirrorCommand(cm, (event as CustomEvent<MarkdownCommandRequest>).detail)
    }
    const onPaste = (event: ClipboardEvent): void => {
      if (!isMarkdown) return
      const files = clipboardImageFiles(event.clipboardData)
      if (files.length) {
        event.preventDefault()
        event.stopPropagation()
        void insertImages(files)
      }
    }
    const onDrop = (event: DragEvent): void => {
      if (!isMarkdown) return
      const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
      if (files.length) {
        event.preventDefault()
        event.stopPropagation()
        void insertImages(files)
      }
    }
    const onDragOver = (event: DragEvent): void => {
      if (isMarkdown && event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    const wrapper = cm.getWrapperElement()
    wrapper.addEventListener('paste', onPaste, true)
    wrapper.addEventListener('drop', onDrop, true)
    wrapper.addEventListener('dragover', onDragOver)
    window.addEventListener('timber:insert-images', onImages)
    window.addEventListener(MARKDOWN_COMMAND_EVENT, onCommand)

    cm.on('keydown', (editor, event) => {
      if (readOnly) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void useStore.getState().saveDoc()
        return
      }
      if (!isMarkdown || event.isComposing) return
      const command = formattingShortcut(event)
      if (command) {
        event.preventDefault()
        applyCodeMirrorCommand(editor, { command })
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const start = editor.indexFromPos(editor.getCursor('from'))
      const end = editor.indexFromPos(editor.getCursor('to'))
      const value = editor.getValue()
      if (event.key === '/' && start === end && !value.slice(value.lastIndexOf('\n', start - 1) + 1, start).trim()) {
        event.preventDefault()
        window.dispatchEvent(new Event('timber:open-insert'))
        return
      }
      const preferences = useWritingPreferences.getState()
      const tabSize = useStore.getState().settings.tabSize
      const pairKey = event.key === 'Backspace' ? value[start - 1] : event.key
      const pairingEnabled = pairKey === '"' || pairKey === "'" ? preferences.autoPairQuote
        : pairKey === '`' ? preferences.autoPairMarkdownSyntax : preferences.autoPairBracket
      const change = event.key === 'Tab' ? indentMarkdown(value, start, end, event.shiftKey, tabSize)
        : event.key === 'Enter' && !event.shiftKey && preferences.smartLists ? smartEnter(value, start, end, tabSize)
          : pairingEnabled ? pairMarkdown(value, start, end, event.key) : null
      if (change) {
        event.preventDefault()
        applyCodeMirrorEdit(editor, change)
      }
    })

    return () => {
      if (large) rememberScroll()
      cm.off('scroll', rememberScroll)
      savedSessions.set(key, { value: cm.getValue(), history: cm.getHistory(), selections: cm.listSelections(), scroll })
      unsubscribe()
      observer?.disconnect()
      cancelAnimationFrame(refreshFrame)
      window.removeEventListener('timber:insert-images', onImages)
      window.removeEventListener(MARKDOWN_COMMAND_EVENT, onCommand)
      wrapper.removeEventListener('paste', onPaste, true)
      wrapper.removeEventListener('drop', onDrop, true)
      wrapper.removeEventListener('dragover', onDragOver)
      if (getMarkdownEditor() === runtime) registerMarkdownEditor(null)
      cmRef.current = null
      wrapper.remove()
      host.replaceChildren()
    }
  }, [tabId, docPath, projectId, isMarkdown])

  return <div className="editor-pane" ref={hostRef} />
}
