declare module 'pagedjs' {
  export interface PagedResult {
    total: number
  }
  export class Previewer {
    polisher: { destroy(): void }
    preview(content: string, stylesheets: Array<Record<string, string>>, renderTo: HTMLElement): Promise<PagedResult>
  }
}
