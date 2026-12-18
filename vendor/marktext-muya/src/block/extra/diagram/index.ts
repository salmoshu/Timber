import type { Muya } from '../../../muya';
import type { IDiagramMeta, IDiagramState } from '../../../state/types';
import type { TBlockPath } from '../../types';
import type DiagramViewSwitcher from './diagramViewSwitcher';
import type { DiagramViewMode } from './diagramViewSwitcher';
import logger from '../../../utils/logger';
import { loadLanguage } from '../../../utils/prism';
import Parent from '../../base/parent';
import { ScrollPage } from '../../scrollPage';

const debug = logger('diagram:');

class DiagramBlock extends Parent {
    public meta: IDiagramMeta;
    private _viewMode: DiagramViewMode = 'preview';
    private _viewSwitcher: DiagramViewSwitcher | null = null;
    static override blockName = 'diagram';

    static create(muya: Muya, state: IDiagramState) {
        const diagramBlock = new DiagramBlock(muya, state);
        const { lang } = state.meta;
        const diagramPreview = ScrollPage.loadBlock('diagram-preview').create(
            muya,
            state,
        );
        const diagramContainer = ScrollPage.loadBlock('diagram-container').create(
            muya,
            state,
        );

        if (state.meta.type === 'mermaid') {
            const viewSwitcher = ScrollPage.loadBlock('diagram-view-switcher').create(
                muya,
                null,
            ) as DiagramViewSwitcher;
            diagramBlock._viewSwitcher = viewSwitcher;
            diagramBlock.appendAttachment(diagramPreview, viewSwitcher);
            diagramBlock.domNode!.insertBefore(viewSwitcher.domNode!, diagramPreview.domNode);
        }
        else {
            diagramBlock.appendAttachment(diagramPreview);
        }
        diagramBlock.append(diagramContainer);

        !!lang
        && loadLanguage(lang)
            .then((infoList) => {
                if (!Array.isArray(infoList))
                    return;
                const needRender = infoList.some(
                    ({ status }) => status === 'loaded' || status === 'cached',
                );
                if (needRender)
                    diagramBlock.lastContentInDescendant()?.update();
            })
            .catch((err) => {
                debug.warn(err);
            });

        return diagramBlock;
    }

    override get path() {
        const { path: pPath } = this.parent!;
        const offset = this.parent!.offset(this);

        return [...pPath, offset];
    }

    constructor(muya: Muya, { meta }: IDiagramState) {
        super(muya);
        this.tagName = 'figure';
        this.meta = meta;
        this.classList = ['mu-diagram-block'];
        if (meta.type === 'mermaid') {
            this.datasets = {
                diagramType: 'mermaid',
                viewMode: this._viewMode,
            };
        }
        this.createDomNode();
    }

    setViewMode(mode: DiagramViewMode) {
        if (this.meta.type !== 'mermaid')
            return;
        this._viewMode = mode;
        this.domNode!.dataset.viewMode = mode;
        this._viewSwitcher?.reflect(mode);
        if (mode === 'preview') {
            this.muya.blur(true);
            this.active = false;
            return;
        }
        if (this.muya.canMutate) {
            this.active = true;
            this.firstContentInDescendant()?.setCursor(0, 0, true);
        }
    }

    queryBlock(path: TBlockPath) {
        return path.length && path[0] === 'text'
            ? this.firstContentInDescendant()
            : this;
    }

    override getState(): IDiagramState {
        const { meta } = this;
        const text = this.firstContentInDescendant()?.text;

        if (text == null)
            throw new Error('text is null when getState in diagram block.');

        return {
            name: 'diagram',
            text,
            meta,
        };
    }
}

export default DiagramBlock;
