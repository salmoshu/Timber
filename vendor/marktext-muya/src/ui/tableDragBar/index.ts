import type Table from '../../block/gfm/table';
import type TableBodyCell from '../../block/gfm/table/cell';
import type TableInner from '../../block/gfm/table/table';
import type { Muya } from '../../index';

import { ScrollPage } from '../../block/scrollPage';
import { BLOCK_DOM_PROPERTY } from '../../config';
import { isMouseEvent } from '../../utils';
import { findScrollContainer } from '../../utils/dom';
import BaseFloat from '../baseFloat';
import './index.css';

type BarType = 'bottom' | 'right';

interface IDragInfo {
    table: Table;
    clientX: number;
    clientY: number;
    barType: BarType;
    index: number;
    curIndex: number;
    rowIndex: number;
    columnIndex: number;
    dragCells: HTMLTableCellElement[];
    cells: HTMLTableCellElement[][];
    aspects: number[];
    offset: number;
}

function calculateAspects(tableBlock: Table, barType: BarType) {
    const table = tableBlock.firstChild!.domNode!;

    if (barType === 'bottom') {
        const firstRow = table.querySelector('tr');

        return Array.from(firstRow!.children).map(cell => cell.clientWidth);
    }
    else {
        return Array.from(table.querySelectorAll('tr')).map(
            row => row.clientHeight,
        );
    }
}

export function getAllTableCells(tableBlock: Table) {
    const table = tableBlock.firstChild!.domNode!;
    const rows = table.querySelectorAll('tr');
    const cells = [];

    for (const row of Array.from(rows))
        cells.push(Array.from(row.children));

    return cells as HTMLTableCellElement[][];
}

export function getIndex(barType: BarType, cellBlock: TableBodyCell) {
    const { row, table } = cellBlock;

    return barType === 'bottom'
        ? row.offset(cellBlock)
        : (table.firstChild as TableInner).offset(row);
}

function getDragCells(tableBlock: Table, barType: BarType, index: number) {
    const table = tableBlock.firstChild!.domNode!;
    const dragCells = [];

    if (barType === 'right') {
        const row = [...table.querySelectorAll('tr')][index];
        dragCells.push(...row.children);
    }
    else {
        const rows = [...table.querySelectorAll('tr')];
        const len = rows.length;
        let i;

        for (i = 0; i < len; i++)
            dragCells.push(rows[i].children[index]);
    }

    return dragCells as HTMLTableCellElement[];
}

const rightOptions = {
    placement: 'right' as const,
    offsetOptions: {
        mainAxis: 0,
        crossAxis: 0,
        alignmentAxis: 0,
    },
    showArrow: false,
};

const bottomOptions = {
    placement: 'bottom' as const,
    offsetOptions: {
        mainAxis: 0,
        crossAxis: 0,
        alignmentAxis: 0,
    },
    showArrow: false,
};

function isInMovedRange(
    i: number,
    index: number,
    curIndex: number,
    isPositive: boolean,
) {
    return isPositive
        ? i > index && i <= curIndex
        : i >= curIndex && i < index;
}

function switchTransform(
    i: number,
    index: number,
    curIndex: number,
    aspect: number,
    axis: 'translateX' | 'translateY',
    isPositive: boolean,
): string | null {
    if (isInMovedRange(i, index, curIndex, isPositive))
        return `${axis}(${isPositive ? -aspect : aspect}px)`;
    if (i !== index)
        return `${axis}(0px)`;

    return null;
}

function applyBottomSwitch(
    cells: HTMLTableCellElement[][],
    len: number,
    compute: (i: number) => string | null,
) {
    for (const row of cells) {
        for (let i = 0; i < len; i++) {
            const transform = compute(i);
            if (transform !== null)
                row[i].style.transform = transform;
        }
    }
}

function applyRightSwitch(
    cells: HTMLTableCellElement[][],
    len: number,
    compute: (i: number) => string | null,
) {
    for (let i = 0; i < len; i++) {
        const transform = compute(i);
        if (transform === null)
            continue;

        for (const cell of cells[i])
            cell.style.transform = transform;
    }
}

export class TableDragBar extends BaseFloat {
    static pluginName = 'tableDragBar';
    private _block: TableBodyCell | null = null;
    private _mouseTimer: ReturnType<typeof setTimeout> | null = null;
    private _dragEventIds: string[] = [];
    private _isDragTableBar: boolean = false;
    private _barType: BarType;
    private _leaveTimer?: ReturnType<typeof setTimeout>;
    private _dragInfo: IDragInfo | null = null;
    private _dropTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(muya: Muya, options = {}, barType: BarType = 'bottom') {
        const name = 'mu-table-drag-bar';
        const opts = Object.assign({}, barType === 'right' ? rightOptions : bottomOptions, options);
        super(muya, name, opts);

        this._barType = barType;
        this.floatBox!.classList.add('mu-table-drag-container');
        this.container!.dataset.drag = barType;
        this.container!.setAttribute('role', 'button');
        this.listen();
    }

    private _show(block: TableBodyCell) {
        const cell = block.domNode!;
        const table = cell.closest('table');
        if (!cell.isConnected || !table)
            return;
        const boundary = findScrollContainer(this.muya.domNode);
        this._block = block;
        this.container!.setAttribute('aria-label', this.muya.i18n.t(this._barType === 'right' ? 'Entire Row' : 'Entire Column'));
        // Anchor both handles to the visible table edges, even in a long
        // or horizontally scrolling table. Keep the original drag target.
        this.show({
            contextElement: cell,
            getBoundingClientRect: () => {
                const current = cell.getBoundingClientRect();
                const grid = table.getBoundingClientRect();
                const viewport = boundary.getBoundingClientRect();
                return this._barType === 'right'
                    ? new DOMRect(Math.min(grid.right, viewport.right - 24), current.y, 0, current.height)
                    : new DOMRect(current.x, Math.min(grid.bottom, viewport.bottom - 19), current.width, 0);
            },
        });
    }

    private _listenForDragEnd() {
        if (this._dragEventIds.length)
            return;
        const { eventCenter } = this.muya;
        this._dragEventIds.push(
            eventCenter.attachDOMEvent(document, 'mousemove', this._docMousemove),
            eventCenter.attachDOMEvent(document, 'mouseup', this._docMouseup),
            eventCenter.attachDOMEvent(document, 'pointercancel', this._cancelDrag),
        );
    }

    private _stopListeningForDragEnd() {
        for (const id of this._dragEventIds)
            this.muya.eventCenter.detachDOMEvent(id);
        this._dragEventIds = [];
    }

    override listen() {
        const { eventCenter } = this.muya;
        const { container } = this;
        super.listen();
        window.addEventListener('blur', this._cancelDrag);
        eventCenter.subscribe('muya-table-drag-drop', ({ block, visible }: { block: TableBodyCell | null; visible: boolean }) => {
            if (visible && block?.domNode?.isConnected)
                this._show(block);
            else
                this.hide();
        });

        const { domNode } = this.muya;
        const leave = () => {
            clearTimeout(this._leaveTimer);
            this._leaveTimer = setTimeout(() => {
                if (!this._mouseTimer && !this._isDragTableBar)
                    this.hide();
            }, 160);
        };
        const hold = () => clearTimeout(this._leaveTimer);
        eventCenter.attachDOMEvent(domNode, 'mouseover', (event) => {
            if (!isMouseEvent(event) || !this.muya.canMutate || event.buttons || this._isDragTableBar)
                return;
            const cell = event.target instanceof Element ? event.target.closest<HTMLTableCellElement>('td.mu-table-cell') : null;
            const block = cell?.[BLOCK_DOM_PROPERTY] as TableBodyCell | undefined;
            const table = cell?.closest('table');
            if (!cell || !table || !block || !domNode.contains(cell))
                return;
            hold();
            if (this.status && this._block === block)
                return;
            this._show(block);
        });
        eventCenter.attachDOMEvent(domNode, 'mouseout', event => {
            if (event.target instanceof Element && event.target.closest('td.mu-table-cell'))
                leave();
        });
        eventCenter.attachDOMEvent(container!, 'mouseenter', hold);
        eventCenter.attachDOMEvent(container!, 'mouseleave', leave);
        eventCenter.attachDOMEvent(container!, 'mousedown', this._mousedown);
        eventCenter.attachDOMEvent(container!, 'mouseup', this._mouseup);
        eventCenter.attachDOMEvent(container!, 'click', event => {
            if (isMouseEvent(event) && event.detail === 0)
                this._openMenu();
        });
    }

    private _mousedown = (event: Event) => {
        if (!isMouseEvent(event) || event.button !== 0 || !this.muya.canMutate)
            return;
        event.preventDefault();
        event.stopPropagation();
        this._listenForDragEnd();
        this._mouseTimer = setTimeout(() => {
            this._startDrag(event);
            this._mouseTimer = null;
        }, 300);
    };

    private _mouseup = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this._mouseTimer) {
            clearTimeout(this._mouseTimer);
            this._mouseTimer = null;
            this._openMenu();
        }
        if (this._dragInfo || this._dragEventIds.length)
            this._docMouseup(event);
    };

    private _openMenu() {
        if (!this._block?.outMostBlock || !this.muya.canMutate)
            return;
        const bounds = this.container!.getBoundingClientRect();
        this.muya.ui.hideAllFloatTools();
        this.muya.eventCenter.emit('muya-table-bar', {
            reference: { getBoundingClientRect: () => bounds },
            tableInfo: { barType: this._barType },
            block: this._block,
        });
    }

    private _startDrag(event: Event) {
        event.preventDefault();
        if (!isMouseEvent(event) || !this._block || !this._barType)
            return;

        const { table } = this._block;
        const { clientX, clientY } = event;
        const barType = this._barType;
        const index = getIndex(barType, this._block);
        const aspects = calculateAspects(table, barType);
        this._dragInfo = {
            table,
            clientX,
            clientY,
            barType,
            index,
            curIndex: index,
            rowIndex: (table.firstChild as TableInner).offset(this._block.row),
            columnIndex: this._block.row.offset(this._block),
            dragCells: getDragCells(table, barType, index),
            cells: getAllTableCells(table),
            aspects,
            offset: 0,
        };

        for (const row of this._dragInfo.cells) {
            for (const cell of row) {
                if (!this._dragInfo.dragCells.includes(cell))
                    cell.classList.add('mu-cell-transform');
            }
        }
    }

    private _docMousemove = (event: Event) => {
        if (!this._dragInfo || !isMouseEvent(event))
            return;
        if (event.buttons === 0) {
            this._cancelDrag(event);
            return;
        }

        const { barType } = this._dragInfo;
        const attrName = barType === 'bottom' ? 'clientX' : 'clientY';
        const offset = (this._dragInfo.offset
            = event[attrName] - this._dragInfo[attrName]);
        if (Math.abs(offset) < 5)
            return;

        this._isDragTableBar = true;
        this._calculateCurIndex();
        this._setDragTargetStyle();
        this._setSwitchStyle();
    };

    private _docMouseup = (event: Event) => {
        event.preventDefault();
        clearTimeout(this._mouseTimer ?? undefined);
        this._mouseTimer = null;
        this._stopListeningForDragEnd();
        if (!this._isDragTableBar) {
            this._resetDragTableBar();
            return;
        }

        this._setDropTargetStyle();

        // The drop animation need 300ms.
        this._dropTimer = setTimeout(() => {
            this._dropTimer = null;
            const block = this._switchTableData();
            this._resetDragTableBar();
            const target = isMouseEvent(event)
                ? document.elementFromPoint(event.clientX, event.clientY)
                : null;
            const keepVisible = target instanceof Node
                && (this.muya.domNode.contains(target) || !!this.floatBox?.contains(target));
            this.muya.eventCenter.emit('muya-table-drag-drop', { block, visible: keepVisible });
        }, 300);
    };

    private _cancelDrag = (event: Event) => {
        event.preventDefault();
        clearTimeout(this._mouseTimer ?? undefined);
        clearTimeout(this._dropTimer ?? undefined);
        this._mouseTimer = null;
        this._dropTimer = null;
        this._stopListeningForDragEnd();
        this._resetDragTableBar();
        this.hide();
    };

    private _calculateCurIndex = () => {
        if (!this._dragInfo)
            return;

        const { aspects, index } = this._dragInfo;
        let { offset } = this._dragInfo;
        let curIndex = index;
        const len = aspects.length;
        let i;
        if (offset > 0) {
            for (i = index; i < len; i++) {
                const aspect = aspects[i];
                if (i === index)
                    offset -= Math.floor(aspect / 2);
                else
                    offset -= aspect;

                if (offset < 0)
                    break;
                else
                    curIndex++;
            }
        }
        else if (offset < 0) {
            for (i = index; i >= 0; i--) {
                const aspect = aspects[i];
                if (i === index)
                    offset += Math.floor(aspect / 2);
                else
                    offset += aspect;

                if (offset > 0)
                    break;
                else
                    curIndex--;
            }
        }

        this._dragInfo.curIndex = Math.max(0, Math.min(curIndex, len - 1));
    };

    private _setDragTargetStyle = () => {
        const { offset, barType, dragCells } = this._dragInfo!;

        for (const cell of dragCells) {
            if (!cell.classList.contains('mu-drag-cell')) {
                cell.classList.add('mu-drag-cell');
                cell.classList.add(`mu-drag-${barType}`);
            }
            const valueName = barType === 'bottom' ? 'translateX' : 'translateY';
            cell.style.transform = `${valueName}(${offset}px)`;
        }
    };

    private _setSwitchStyle = () => {
        if (!this._dragInfo)
            return;

        const { index, offset, curIndex, barType, aspects, cells } = this._dragInfo;
        const aspect = aspects[index];
        const len = aspects.length;
        const isPositive = offset > 0;
        const axis = barType === 'bottom' ? 'translateX' : 'translateY';
        const compute = (i: number) =>
            switchTransform(i, index, curIndex, aspect, axis, isPositive);

        if (barType === 'bottom')
            applyBottomSwitch(cells, len, compute);
        else
            applyRightSwitch(cells, len, compute);
    };

    private _setDropTargetStyle = () => {
        if (!this._dragInfo)
            return;

        const { dragCells, barType, curIndex, index, aspects, offset }
            = this._dragInfo;
        let move = 0;
        let i;
        if (offset > 0) {
            for (i = index + 1; i <= curIndex; i++)
                move += aspects[i];
        }
        else {
            for (i = curIndex; i < index; i++)
                move -= aspects[i];
        }

        for (const cell of dragCells) {
            cell.classList.remove('mu-drag-cell');
            cell.classList.remove(`mu-drag-${barType}`);
            cell.classList.add('mu-cell-transform');
            const valueName = barType === 'bottom' ? 'translateX' : 'translateY';
            cell.style.transform = `${valueName}(${move}px)`;
        }
    };

    private _switchTableData = (): TableBodyCell | null => {
        if (!this._dragInfo)
            return null;

        const { barType, index, curIndex, table, offset, rowIndex, columnIndex } = this._dragInfo;
        if (index === curIndex)
            return this._block?.domNode?.isConnected ? this._block : null;

        const tableState = table.getState();

        let cursorRowOffset = null;
        let cursorColumnOffset = null;
        let startOffset = 0;
        let endOffset = 0;

        // Find the new cursor position in table.
        if (table.active) {
            // TODO: @JOCS remove use this.selection directly
            const { anchorBlock, anchor, focus, isSelectionInSameBlock }
                = this.muya.editor.selection ?? {};
            const { rowOffset, columnOffset } = anchorBlock?.closestBlock(
                'table.cell',
            ) as TableBodyCell;

            startOffset = isSelectionInSameBlock
                ? Math.min(anchor!.offset, focus!.offset)
                : 0;
            endOffset = isSelectionInSameBlock
                ? Math.max(anchor!.offset, focus!.offset)
                : 0;
            if (barType === 'bottom') {
                cursorRowOffset = rowOffset;
                if (columnOffset === index) {
                    cursorColumnOffset = curIndex;
                }
                else if (
                    columnOffset >= Math.min(index, curIndex)
                    && columnOffset <= Math.max(index, curIndex)
                ) {
                    cursorColumnOffset = columnOffset + (offset > 0 ? -1 : 1);
                }
                else {
                    cursorColumnOffset = columnOffset;
                }
            }
            else {
                cursorColumnOffset = columnOffset;
                if (rowOffset === index) {
                    cursorRowOffset = curIndex;
                }
                else if (
                    rowOffset >= Math.min(index, curIndex)
                    && rowOffset <= Math.max(index, curIndex)
                ) {
                    cursorRowOffset = rowOffset + (offset > 0 ? -1 : 1);
                }
                else {
                    cursorRowOffset = rowOffset;
                }
            }
        }

        if (barType === 'bottom') {
            tableState.children.forEach((row) => {
                const cellState = row.children.splice(index, 1)[0];
                row.children.splice(curIndex, 0, cellState);
            });
        }
        else {
            const rowState = tableState.children.splice(index, 1)[0];
            tableState.children.splice(curIndex, 0, rowState);
        }

        const newTable = ScrollPage.loadBlock('table').create(
            this.muya,
            tableState,
        );
        table.replaceWith(newTable);

        if (cursorRowOffset !== null && cursorColumnOffset !== null) {
            const cursorBlock = newTable.firstChild
                .find(cursorRowOffset)
                .find(cursorColumnOffset)
                .firstContentInDescendant();
            cursorBlock.setCursor(startOffset, endOffset, true);
        }

        const nextRow = barType === 'right' ? curIndex : rowIndex;
        const nextColumn = barType === 'bottom' ? curIndex : columnIndex;
        return newTable.firstChild.find(nextRow).find(nextColumn) as TableBodyCell;
    };

    private _resetDragTableBar = () => {
        if (this._dragInfo) {
            for (const row of this._dragInfo.cells) {
                for (const cell of row) {
                    cell.style.transform = '';
                    cell.classList.remove('mu-cell-transform', 'mu-drag-cell', 'mu-drag-bottom', 'mu-drag-right');
                }
            }
        }
        this._dragInfo = null;
        this._isDragTableBar = false;
    };

    override destroy() {
        clearTimeout(this._mouseTimer ?? undefined);
        clearTimeout(this._leaveTimer);
        clearTimeout(this._dropTimer ?? undefined);
        this._stopListeningForDragEnd();
        this._resetDragTableBar();
        window.removeEventListener('blur', this._cancelDrag);
        super.destroy();
    }
}

export class TableRowDragBar extends TableDragBar {
    static override pluginName = 'tableRowDragBar';

    constructor(muya: Muya, options = {}) {
        super(muya, options, 'right');
    }
}
