// Shared by the live inline parser and the Markdown-to-HTML exporter. The
// optional escape before the alias separator keeps table cells intact.
export function readSectionLink(source: string) {
    const match = /^\[\[#?([^\[\]|\r\n]+?)(?:\\?\|([^\[\]|\r\n]+))?\]\](?!\()/.exec(source);
    const heading = match?.[1].trim();
    if (!match || !heading || heading.startsWith('#'))
        return null;
    return { raw: match[0], heading, text: match[2] ?? match[1] };
}

// Unicode-aware like GitHub, so CJK and accented headings keep an anchor (#5292).
export function generateGithubSlug(text: string): string {
    return text
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');
}
