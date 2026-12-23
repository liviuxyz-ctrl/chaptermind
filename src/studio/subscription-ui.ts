export function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const icons = {
  plus: 'M12 5v14M5 12h14',
  search: 'M21 21l-5-5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
  sub: 'M6 4h12M3 8h18v13H3zM10 12l5 2.5L10 17z',
  check: 'm4 12 5 5L20 6',
  chevron: 'm6 9 6 6 6-6',
  play: 'M7 4v16l13-8z',
  history: 'M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l3 2',
  out: 'M7 17 20 4M10 4h10v10M5 7H3v14h14v-3',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  edit: 'M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4',
  close: 'M5 5l14 14M5 19 19 5',
  save: 'M6 3h12v18l-6-4-6 4z',
  hash: 'M5 8h16M3 16h16M10 3 6 21M18 3l-4 18',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h1M3 12h1M3 18h1',
  back: 'M20 12H4M11 5l-7 7 7 7',
};

export type Icon = keyof typeof icons;

export function ic(name: Icon) {
  return `<svg class="ic ic-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[name]}"/></svg>`;
}

export function btn(action: string, text: string, icon?: Icon | null, cls = '', attrs = '') {
  return `<button type="button" class="btn btn-sm ${cls}" data-act="${action}" ${attrs}>${icon ? ic(icon) : ''}${esc(text)}</button>`;
}

export function option(value: string, title: string, selected: boolean) {
  return `<option value="${esc(value)}" ${selected ? 'selected' : ''}>${esc(title)}</option>`;
}

export function plural(n: number, noun: string) {
  return n + ' ' + noun + (n === 1 ? '' : 's');
}

export function label(title: string) {
  return `aria-label="${esc(title)}" title="${esc(title)}"`;
}

export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}
