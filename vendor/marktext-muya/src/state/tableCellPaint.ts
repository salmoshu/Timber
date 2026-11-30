export type TableCellPaint = {
    background?: string;
    foreground?: string;
};

const marker = /^<!-- timber-cell:(#[0-9a-f]{6}|-),(#[0-9a-f]{6}|-) -->(?: )?/i;
const hex = /^#[0-9a-f]{6}$/i;
export const normalizeTableColor = (color?: string) => color && hex.test(color) ? color.toLowerCase() : undefined;

export function readTableCellPaint(raw: string): { text: string; paint?: TableCellPaint } {
    const match = marker.exec(raw);
    if (!match)
        return { text: raw };
    const background = normalizeTableColor(match[1]);
    const foreground = normalizeTableColor(match[2]);
    return {
        text: raw.slice(match[0].length),
        paint: {
            ...(background ? { background } : {}),
            ...(foreground ? { foreground } : {}),
        },
    };
}

export function writeTableCellPaint(text: string, paint?: TableCellPaint): string {
    const background = normalizeTableColor(paint?.background);
    const foreground = normalizeTableColor(paint?.foreground);
    return background || foreground ? `<!-- timber-cell:${background ?? '-'},${foreground ?? '-'} -->${text ? ` ${text}` : ''}` : text;
}

export function applyTableCellPaint(cell: HTMLElement, paint?: TableCellPaint): void {
    const background = normalizeTableColor(paint?.background);
    const foreground = normalizeTableColor(paint?.foreground);
    cell.style.backgroundColor = background ?? '';
    // On a hand-picked background, use readable default ink in both themes.
    const luminance = background ? [1, 3, 5].map(offset => Number.parseInt(background.slice(offset, offset + 2), 16) / 255)
        .map(srgb => srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4) : [];
    const readable = background ? (luminance[0] * 0.2126 + luminance[1] * 0.7152 + luminance[2] * 0.0722 > 0.179 ? '#14171b' : '#ffffff') : '';
    cell.style.color = foreground ?? readable;
}

export function applyTableCellPaintToHtml(html: string): string {
    if (!html.includes('<!-- timber-cell:'))
        return html;
    const template = document.createElement('template');
    template.innerHTML = html;
    for (const cell of template.content.querySelectorAll<HTMLElement>('td, th')) {
        const first = [...cell.childNodes].find(node => node.nodeType !== 3 || node.textContent?.trim());
        if (first?.nodeType !== 8)
            continue;
        const { paint } = readTableCellPaint(`<!--${first.textContent}-->`);
        if (!paint)
            continue;
        applyTableCellPaint(cell, paint);
        first.parentNode?.removeChild(first);
    }
    return template.innerHTML;
}
