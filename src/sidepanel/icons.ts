/**
 * The side panel's one icon set: 24x24 stroke icons drawn with SVG primitives, built with
 * createElementNS (no innerHTML). Icons are decorative (aria-hidden); the control that holds an
 * icon always carries a text label or an aria-label. Static markup asks for an icon with
 * `<span data-icon="name"></span>`, which hydrateIcons() fills in at start-up.
 */

type Shape =
  | ['path', string]
  | ['circle', number, number, number]
  | ['line', number, number, number, number]
  | ['polyline', string]
  | ['rect', number, number, number, number, number];

const ICONS = {
  close: [['line', 18, 6, 6, 18], ['line', 6, 6, 18, 18]],
  check: [['polyline', '20 6 9 17 4 12']],
  plus: [['line', 12, 5, 12, 19], ['line', 5, 12, 19, 12]],
  minus: [['line', 5, 12, 19, 12]],
  'chevron-down': [['polyline', '6 9 12 15 18 9']],
  'chevron-right': [['polyline', '9 6 15 12 9 18']],
  'chevron-left': [['polyline', '15 6 9 12 15 18']],
  more: [['circle', 5, 12, 1.4], ['circle', 12, 12, 1.4], ['circle', 19, 12, 1.4]],
  search: [['circle', 11, 11, 7], ['line', 21, 21, 16.65, 16.65]],
  refresh: [['path', 'M21 12a9 9 0 1 1-2.64-6.36'], ['polyline', '21 3 21 9 15 9']],
  undo: [['polyline', '9 14 4 9 9 4'], ['path', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11']],
  pin: [['path', 'M12 17v5'], ['path', 'M9 3h6l-1 6 3 3v2H7v-2l3-3z']],
  star: [['path', 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z']],
  ban: [['circle', 12, 12, 9], ['line', 5.6, 5.6, 18.4, 18.4]],
  'skip-forward': [['path', 'M5 5l10 7-10 7z'], ['line', 19, 5, 19, 19]],
  play: [['path', 'M7 4l13 8-13 8z']],
  stop: [['rect', 6, 6, 12, 12, 1.5]],
  trash: [
    ['polyline', '3 6 5 6 21 6'],
    ['path', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6'],
    ['path', 'M10 11v6M14 11v6'],
    ['path', 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2'],
  ],
  restore: [['polyline', '3 3 3 9 9 9'], ['path', 'M3.5 15a9 9 0 1 0 2.1-9.4L3 9']],
  copy: [['rect', 9, 9, 12, 12, 2], ['path', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1']],
  download: [['path', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'], ['polyline', '7 10 12 15 17 10'], ['line', 12, 15, 12, 3]],
  upload: [['path', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4'], ['polyline', '17 8 12 3 7 8'], ['line', 12, 3, 12, 15]],
  external: [['path', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'], ['polyline', '15 3 21 3 21 9'], ['line', 10, 14, 21, 3]],
  cloud: [['path', 'M17.5 19H8a6 6 0 1 1 1.3-11.9A7 7 0 0 1 21 10.5 4.5 4.5 0 0 1 17.5 19z']],
  git: [['circle', 6, 6, 2.5], ['circle', 6, 18, 2.5], ['circle', 18, 8, 2.5], ['path', 'M6 8.5v7M18 10.5c0 4-6 3-11 5.5']],
  gauge: [['path', 'M12 14l4-4'], ['path', 'M3.3 18a10 10 0 1 1 17.4 0']],
  mic: [['rect', 9, 3, 6, 11, 3], ['path', 'M5 11a7 7 0 0 0 14 0'], ['line', 12, 18, 12, 21]],
  sparkle: [['path', 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z']],
  tag: [['path', 'M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z'], ['circle', 7.5, 7.5, 1.2]],
  folder: [['path', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z']],
  filter: [['path', 'M3 5h18l-7 8v6l-4 2v-8z']],
  list: [['line', 8, 6, 21, 6], ['line', 8, 12, 21, 12], ['line', 8, 18, 21, 18], ['circle', 4, 6, 1], ['circle', 4, 12, 1], ['circle', 4, 18, 1]],
  info: [['circle', 12, 12, 9], ['line', 12, 11, 12, 16], ['circle', 12, 8, 0.8]],
  alert: [['path', 'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'], ['line', 12, 9, 12, 13], ['circle', 12, 17, 0.8]],
  sun: [['circle', 12, 12, 4], ['path', 'M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4']],
  moon: [['path', 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z']],
  sliders: [['line', 4, 21, 4, 14], ['line', 4, 10, 4, 3], ['line', 12, 21, 12, 12], ['line', 12, 8, 12, 3], ['line', 20, 21, 20, 16], ['line', 20, 12, 20, 3], ['line', 1, 14, 7, 14], ['line', 9, 8, 15, 8], ['line', 17, 16, 23, 16]],
  clip: [['path', 'M6 3h12v18l-6-4-6 4z']],
  flame: [['path', 'M12 22a7 7 0 0 0 7-7c0-4-3-6-4-10-2 2-3 4-3 6-1-1-2-2-2-4-3 2-5 5-5 8a7 7 0 0 0 7 7z']],
  queue: [['line', 4, 6, 20, 6], ['line', 4, 12, 14, 12], ['line', 4, 18, 11, 18], ['path', 'M16 15l5 3-5 3z']],
  logs: [['path', 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z'], ['polyline', '14 3 14 9 20 9'], ['line', 8, 13, 16, 13], ['line', 8, 17, 13, 17]],
  compare: [['rect', 3, 4, 7, 16, 1.5], ['rect', 14, 4, 7, 16, 1.5]],
  scissors: [['circle', 6, 6, 3], ['circle', 6, 18, 3], ['line', 20, 4, 8.1, 15.9], ['line', 14.5, 14.5, 20, 20], ['line', 8.1, 8.1, 12, 12]],
  paste: [['rect', 6, 4, 12, 17, 2], ['path', 'M9 4V3h6v1']],
  chat: [['path', 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z']],
  select: [['rect', 3, 3, 18, 18, 2.5], ['polyline', '8 12 11 15 16 9']],
  target: [['circle', 12, 12, 9], ['circle', 12, 12, 5], ['circle', 12, 12, 1.2]],
  camera: [['path', 'M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z'], ['circle', 12, 13, 3.5]],
  eye: [['path', 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z'], ['circle', 12, 12, 3]],
} as const satisfies Record<string, readonly Shape[]>;

export type IconName = keyof typeof ICONS;

export const ICON_NAMES = Object.keys(ICONS) as IconName[];

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Builds an aria-hidden SVG icon. `size` is in CSS pixels. */
export function icon(name: IconName, size = 16): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon', `icon-${name}`);
  for (const shape of ICONS[name] as readonly Shape[]) {
    const el = document.createElementNS(SVG_NS, shape[0]);
    switch (shape[0]) {
      case 'path':
        el.setAttribute('d', shape[1]);
        break;
      case 'circle':
        el.setAttribute('cx', String(shape[1]));
        el.setAttribute('cy', String(shape[2]));
        el.setAttribute('r', String(shape[3]));
        break;
      case 'line':
        el.setAttribute('x1', String(shape[1]));
        el.setAttribute('y1', String(shape[2]));
        el.setAttribute('x2', String(shape[3]));
        el.setAttribute('y2', String(shape[4]));
        break;
      case 'polyline':
        el.setAttribute('points', shape[1]);
        break;
      case 'rect':
        el.setAttribute('x', String(shape[1]));
        el.setAttribute('y', String(shape[2]));
        el.setAttribute('width', String(shape[3]));
        el.setAttribute('height', String(shape[4]));
        el.setAttribute('rx', String(shape[5]));
        break;
    }
    svg.appendChild(el);
  }
  return svg;
}

export function isIconName(name: string | undefined): name is IconName {
  return Boolean(name && Object.prototype.hasOwnProperty.call(ICONS, name));
}

/** Replaces every `[data-icon]` placeholder under `root` with its SVG (once). */
export function hydrateIcons(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
    const name = el.dataset.icon;
    if (!isIconName(name) || el.dataset.iconDone === '1') return;
    const size = Number(el.dataset.iconSize) || 16;
    el.textContent = '';
    el.appendChild(icon(name, size));
    el.dataset.iconDone = '1';
    el.setAttribute('aria-hidden', 'true');
  });
}
