/**
 * Offline, MV3 CSP-safe Mermaid flowchart mini-renderer (graph LR / TD / TB).
 * Produces crisp inline SVG with zero external CDN and zero eval/Function calls.
 */

export interface MermaidGraph {
  direction: 'LR' | 'TD';
  nodes: string[];
  edges: Array<{ from: string; to: string; label?: string }>;
}

const MERMAID_HEADER_RE = /^\s*(graph|flowchart)\s+(LR|RL|TD|TB)\b/i;

export function isMermaidSource(src: string | undefined | null): boolean {
  return typeof src === 'string' && MERMAID_HEADER_RE.test(src);
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanNodeToken(raw: string): { id: string; label: string } {
  const trimmed = raw.trim();
  const bracketMatch = /^([A-Za-z0-9_-]+)\s*[\[\(\{]["']?([^\]\)\}"']+)["']?[\]\)\}]$/.exec(trimmed);
  if (bracketMatch) {
    return { id: bracketMatch[1]!, label: bracketMatch[2]!.trim() };
  }
  const clean = trimmed.replace(/^["']|["']$/g, '').trim();
  return { id: clean, label: clean };
}

export function parseMermaidFlowchart(src: string): MermaidGraph {
  const lines = src
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));

  let direction: 'LR' | 'TD' = 'LR';
  const bodyLines: string[] = [];
  for (const line of lines) {
    const hm = MERMAID_HEADER_RE.exec(line);
    if (hm) {
      const dir = hm[2]!.toUpperCase();
      direction = dir === 'TD' || dir === 'TB' ? 'TD' : 'LR';
      continue;
    }
    bodyLines.push(line);
  }

  const labelById = new Map<string, string>();
  const order: string[] = [];
  const edges: Array<{ from: string; to: string; label?: string }> = [];

  const register = (raw: string): string => {
    const { id, label } = cleanNodeToken(raw);
    if (!id) return '';
    if (!labelById.has(id)) {
      labelById.set(id, label);
      order.push(id);
    } else if (label !== id) {
      labelById.set(id, label);
    }
    return id;
  };

  for (const line of bodyLines) {
    // Support chains like: A --> B -->|Yes| C
    const tokens: Array<{ node: string; edgeLabel?: string }> = [];
    const arrowRe = /\s*-->(?:\|([^|]+)\|)?\s*/g;
    let lastIndex = 0;
    let pendingLabel: string | undefined;
    let match: RegExpExecArray | null;
    while ((match = arrowRe.exec(line)) !== null) {
      const segment = line.slice(lastIndex, match.index).trim();
      if (segment) tokens.push({ node: segment, edgeLabel: pendingLabel });
      pendingLabel = match[1]?.trim() || undefined;
      lastIndex = match.index + match[0].length;
    }
    const tail = line.slice(lastIndex).trim();
    if (tail) tokens.push({ node: tail, edgeLabel: pendingLabel });

    if (tokens.length === 1) {
      register(tokens[0]!.node);
      continue;
    }
    for (let i = 0; i < tokens.length - 1; i++) {
      const fromId = register(tokens[i]!.node);
      const toId = register(tokens[i + 1]!.node);
      if (fromId && toId) {
        edges.push({
          from: labelById.get(fromId) ?? fromId,
          to: labelById.get(toId) ?? toId,
          ...(tokens[i + 1]!.edgeLabel ? { label: tokens[i + 1]!.edgeLabel } : {}),
        });
      }
    }
  }

  const nodes = order.map((id) => labelById.get(id) ?? id).slice(0, 10);
  return { direction, nodes, edges };
}

export function renderMermaidMiniSvg(src: string, accent = '#10b981'): string {
  const safeAccent = /^#[0-9a-fA-F]{6}$/.test(accent.trim()) ? accent.trim() : '#10b981';
  const parsed = parseMermaidFlowchart(src);
  const nodes = parsed.nodes.length > 0 ? parsed.nodes : ['Step 1', 'Step 2'];

  if (parsed.direction === 'TD') {
    const padX = 16;
    const padY = 14;
    const boxH = 28;
    const gapY = 20;
    const maxW = Math.max(220, ...nodes.map((n) => Math.min(340, n.length * 7 + 28)));
    const svgW = maxW + padX * 2;
    const svgH = padY * 2 + nodes.length * boxH + (nodes.length - 1) * gapY;
    let body = '';
    nodes.forEach((label, i) => {
      const y = padY + i * (boxH + gapY);
      const isLast = i === nodes.length - 1;
      const clipped = label.length > 44 ? `${label.slice(0, 41)}...` : label;
      body += `<rect x="${padX}" y="${y}" width="${maxW}" height="${boxH}" rx="6" fill="${isLast ? safeAccent : 'rgba(148,163,184,0.12)'}" fill-opacity="${isLast ? '0.2' : '1'}" stroke="${isLast ? safeAccent : 'rgba(148,163,184,0.38)'}" stroke-width="1.2"/>`;
      body += `<text x="${svgW / 2}" y="${y + 18}" text-anchor="middle" fill="currentColor" font-family="Inter,system-ui,sans-serif" font-size="11" font-weight="600">${escapeXml(clipped)}</text>`;
      if (!isLast) {
        const xMid = svgW / 2;
        const y1 = y + boxH + 2;
        const y2 = y + boxH + gapY - 4;
        body += `<line x1="${xMid}" y1="${y1}" x2="${xMid}" y2="${y2}" stroke="${safeAccent}" stroke-width="1.5"/>`;
        body += `<polygon points="${xMid - 3.5},${y2} ${xMid + 3.5},${y2} ${xMid},${y2 + 5}" fill="${safeAccent}"/>`;
      }
    });
    return `<svg class="cm-mermaid-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" role="img" aria-label="Flowchart diagram">${body}</svg>`;
  }

  const gap = 22;
  const padX = 14;
  const boxH = 30;
  const y = 20;
  const clippedNodes = nodes.map((n) => (n.length > 26 ? `${n.slice(0, 23)}...` : n));
  const widths = clippedNodes.map((n) => Math.max(66, Math.round(n.length * 6.8 + 20)));
  const totalW = Math.max(360, padX * 2 + widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, nodes.length - 1));
  let x = padX;
  let body = '';

  clippedNodes.forEach((label, i) => {
    const w = widths[i]!;
    const isLast = i === clippedNodes.length - 1;
    body += `<rect x="${x}" y="${y}" width="${w}" height="${boxH}" rx="6" fill="${isLast ? safeAccent : 'rgba(148,163,184,0.12)'}" fill-opacity="${isLast ? '0.2' : '1'}" stroke="${isLast ? safeAccent : 'rgba(148,163,184,0.38)'}" stroke-width="1.2"/>`;
    body += `<text x="${x + w / 2}" y="${y + 18.5}" text-anchor="middle" fill="currentColor" font-family="Inter,system-ui,sans-serif" font-size="10.5" font-weight="600">${escapeXml(label)}</text>`;
    if (!isLast) {
      const ax1 = x + w + 3;
      const ax2 = x + w + gap - 5;
      const ay = y + boxH / 2;
      body += `<line x1="${ax1}" y1="${ay}" x2="${ax2}" y2="${ay}" stroke="${safeAccent}" stroke-width="1.5"/>`;
      body += `<polygon points="${ax2},${ay - 3.5} ${ax2 + 5},${ay} ${ax2},${ay + 3.5}" fill="${safeAccent}"/>`;
    }
    x += w + gap;
  });

  return `<svg class="cm-mermaid-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} 70" role="img" aria-label="Flowchart diagram">${body}</svg>`;
}
