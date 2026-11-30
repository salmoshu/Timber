import type { VNode } from 'snabbdom';
import type TableBodyCell from '../../block/gfm/table/cell';
import type TableInner from '../../block/gfm/table/table';
import type { TableCellPaint } from '../../state/tableCellPaint';

import type { Muya } from '../../index';
import type { MenuItem } from './config';
import { BLOCK_DOM_PROPERTY } from '../../config';
import { h, patch } from '../../utils/snabbdom';
import BaseFloat from '../baseFloat';
import { toolList } from './config';
import './index.css';

const defaultOptions = {
    placement: 'bottom' as const,
    offsetOptions: {
        mainAxis: 0,
        crossAxis: 0,
        alignmentAxis: 0,
    },
    showArrow: false,
};

interface ITableInfo {
    barType: 'bottom' | 'right' | 'cell';
}

const colorPicks = [
    { name: 'Amber', background: '#ffedc6', foreground: '#a96916' },
    { name: 'Rose', background: '#fbe0e6', foreground: '#c64155' },
    { name: 'Green', background: '#dcf3e5', foreground: '#247f56' },
    { name: 'Blue', background: '#dfeaff', foreground: '#356ac5' },
    { name: 'Violet', background: '#eee4ff', foreground: '#825ab3' },
] as const;

export class TableRowColumMenu extends BaseFloat {
    static pluginName = 'tableBarTools';
    public override capturesContentKeydown = true;
    private _oldVNode: VNode | null = null;
    private _tableInfo: ITableInfo | null = null;
    private _block: TableBodyCell | null = null;
    private _paintScope: 'row' | 'column' = 'row';
    private _tableBarContainer: HTMLDivElement = document.createElement('div');

    constructor(muya: Muya, options = {}) {
        const name = 'mu-table-bar-tools';
        const opts = Object.assign({}, defaultOptions, options);
        super(muya, name, opts);

        this.floatBox!.classList.add('mu-table-bar-tools');
        this.container!.appendChild(this._tableBarContainer);
        this.listen();
    }

    override listen() {
        super.listen();
        const { eventCenter, domNode } = this.muya;
        eventCenter.attachDOMEvent(domNode, 'contextmenu', (event) => {
            if (!this.muya.canMutate || !(event instanceof MouseEvent) || !(event.target instanceof Element))
                return;
            const cell = event.target.closest<HTMLElement>('.mu-table-cell');
            const block = cell?.[BLOCK_DOM_PROPERTY] as TableBodyCell | undefined;
            if (block?.blockName !== 'table.cell' || !cell)
                return;
            event.preventDefault();
            event.stopPropagation();
            this._block = block;
            this._tableInfo = { barType: 'cell' };
            this._paintScope = 'row';
            this.show({
                contextElement: cell,
                getBoundingClientRect: () => event.clientX || event.clientY
                    ? new DOMRect(event.clientX, event.clientY, 0, 0) : cell.getBoundingClientRect(),
            });
            this.render();
        });
        eventCenter.subscribe(
            'muya-table-bar',
            ({ reference, tableInfo, block }) => {
                if (reference) {
                    this._tableInfo = tableInfo;
                    this._block = block;
                    this.show(reference);
                    this.render();
                }
                else {
                    this.hide();
                }
            },
        );
    }

    render() {
        const { _tableInfo: tableInfo, _oldVNode: oldVNode, _tableBarContainer: tableBarContainer } = this;
        const { i18n } = this.muya;
        const barType = tableInfo!.barType;
        const renderArray: MenuItem[] = barType === 'cell' ? [] : toolList[barType];
        const children = renderArray.map((item) => {
            const { label } = item;

            const selector = 'li.item';

            return h(
                selector,
                {
                    dataset: {
                        label: item.action,
                    },
                    on: {
                        click: (event) => {
                            this.selectItem(event, item);
                        },
                    },
                },
                i18n.t(label),
            );
        });

        const row = barType === 'right' || barType === 'cell' && this._paintScope === 'row';
        const scope = row ? 'row' : 'column';
        const paintControls = (property: keyof TableCellPaint) => {
            const name = i18n.t(property === 'background'
                ? row ? 'Row Background' : 'Column Background'
                : row ? 'Row Text Color' : 'Column Text Color');
            const choose = (event: Event, color?: string) => {
                event.preventDefault();
                event.stopPropagation();
                const cell = this._block;
                if (cell?.outMostBlock) {
                    cell.table.paintBand(scope, row ? cell.rowOffset : cell.columnOffset, property, color);
                }
                this.hide();
            };
            return h('li.mu-table-paint', [
                h('span.mu-table-paint-label', name),
                h('div.mu-table-paint-palette', { attrs: { role: 'group', 'aria-label': name } }, [
                    ...colorPicks.map(color => h('button.mu-table-paint-color', {
                        attrs: { type: 'button', title: i18n.t(color.name), 'aria-label': `${name} · ${i18n.t(color.name)}` },
                        class: { 'is-ink': property === 'foreground' },
                        style: property === 'background' ? { backgroundColor: color.background } : { color: color.foreground },
                        on: { mousedown: event => event.preventDefault(), click: event => choose(event, color[property]) },
                    }, property === 'foreground' ? 'A' : '')),
                    h('button.mu-table-paint-color.is-reset', {
                        attrs: { type: 'button', title: i18n.t('Clear Color'), 'aria-label': `${name} · ${i18n.t('Clear Color')}` },
                        on: { mousedown: event => event.preventDefault(), click: event => choose(event) },
                    }, '×'),
                ]),
            ]);
        };
        const switches = barType === 'cell' ? [h('li.mu-table-paint-switch', ['row', 'column'].map((target) =>
            h('button', {
                attrs: { type: 'button', 'aria-pressed': String(target === scope), 'data-paint-scope': target },
                on: { click: (event) => {
                    event.stopPropagation();
                    this._paintScope = target === 'row' ? 'row' : 'column';
                    this.render();
                } },
            }, i18n.t(target === 'row' ? 'Entire Row' : 'Entire Column'))))] : [];
        const vnode = h('ul', [...children, ...switches, paintControls('background'), paintControls('foreground')]);

        if (oldVNode)
            patch(oldVNode, vnode);
        else
            patch(tableBarContainer, vnode);

        this._oldVNode = vnode;
    }

    selectItem(event: Event, item: MenuItem) {
        event.preventDefault();
        event.stopPropagation();

        const block = this._block;
        // The menu stays open while the document changes under it. Once an
        // Undo has removed the table, its cells are detached and editing one
        // threw instead of doing nothing.
        if (!block?.outMostBlock)
            return this.hide();

        const { table, row } = block;
        const rowCount = (table.firstChild as TableInner).offset(row);
        const columnCount = row.offset(block);
        const { location, action, target } = item;

        if (action === 'insert') {
            let cursorBlock = null;

            if (target === 'row') {
                const offset = location === 'previous' ? rowCount : rowCount + 1;
                cursorBlock = table.insertRow(offset);
            }
            else {
                const offset = location === 'left' ? columnCount : columnCount + 1;
                cursorBlock = table.insertColumn(offset);
            }

            if (cursorBlock)
                cursorBlock.setCursor(0, 0);
        }
        else {
            // After a row/column delete, the caret used to live inside a
            // now-detached cell. The table
            // mutators now return a surviving neighbour cell's content so we
            // can re-anchor the caret on a still-attached cell.
            const cursorBlock = target === 'row'
                ? table.removeRow(rowCount)
                : table.removeColumn(columnCount);

            if (cursorBlock)
                cursorBlock.setCursor(0, 0);
        }

        this.hide();
    }
}
