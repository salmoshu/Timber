import type { Muya } from '../../../muya';
import { isMouseEvent } from '../../../utils';
import TreeNode from '../../base/treeNode';
import type DiagramBlock from './index';

export type DiagramViewMode = 'source' | 'preview' | 'split';

const MODES: DiagramViewMode[] = ['source', 'preview', 'split'];

function labels(muya: Muya): Record<DiagramViewMode, string> {
    if (muya.i18n.lang === 'zh-CN')
        return { source: '源码', preview: '预览', split: '拆分' };
    if (muya.i18n.lang === 'zh-TW')
        return { source: '源碼', preview: '預覽', split: '拆分' };

    return { source: 'Source', preview: 'Preview', split: 'Split' };
}

class DiagramViewSwitcher extends TreeNode {
    static override blockName = 'diagram-view-switcher';

    static create(muya: Muya, _state?: unknown) {
        return new DiagramViewSwitcher(muya);
    }

    constructor(muya: Muya) {
        super(muya);
        this.tagName = 'div';
        this.classList = ['mu-diagram-view-switch'];
        this.attributes = {
            'contenteditable': 'false',
            'role': 'group',
            'aria-label': muya.i18n.lang.startsWith('zh') ? 'Mermaid 显示方式' : 'Mermaid display mode',
        };
        this.createDomNode();

        const text = labels(muya);
        for (const mode of MODES) {
            const button = document.createElement('button');
            button.type = 'button';
            button.dataset.viewMode = mode;
            button.textContent = text[mode];
            button.setAttribute('aria-pressed', String(mode === 'preview'));
            this.domNode!.appendChild(button);
        }

        this.domNode!.addEventListener('mousedown', event => {
            if (isMouseEvent(event) && event.button === 0)
                event.preventDefault();
        });
        this.domNode!.addEventListener('click', event => {
            const button = event.target instanceof Element
                ? event.target.closest<HTMLButtonElement>('button[data-view-mode]')
                : null;
            const mode = button?.dataset.viewMode as DiagramViewMode | undefined;
            if (!button || !mode || !MODES.includes(mode))
                return;
            event.preventDefault();
            event.stopPropagation();
            (this.parent as DiagramBlock | null)?.setViewMode(mode);
        });
    }

    reflect(mode: DiagramViewMode) {
        this.domNode!.querySelectorAll<HTMLButtonElement>('button[data-view-mode]').forEach(button => {
            button.setAttribute('aria-pressed', String(button.dataset.viewMode === mode));
        });
    }
}

export default DiagramViewSwitcher;
