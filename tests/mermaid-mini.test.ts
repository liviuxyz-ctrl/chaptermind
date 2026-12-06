import { describe, expect, it } from 'vitest';
import { isMermaidSource, parseMermaidFlowchart, renderMermaidMiniSvg } from '../src/shared/mermaid-mini';

describe('mermaid-mini offline SVG renderer', () => {
  it('detects Mermaid graph/flowchart headers', () => {
    expect(isMermaidSource('graph LR\n  A --> B')).toBe(true);
    expect(isMermaidSource('flowchart TD\n  Start --> End')).toBe(true);
    expect(isMermaidSource('npm run typecheck && npm test')).toBe(false);
    expect(isMermaidSource('')).toBe(false);
  });

  it('parses chained LR nodes and bracketed labels', () => {
    const g = parseMermaidFlowchart('graph LR\n  Triage --> Spec --> Implement --> Verify --> Review --> Ship');
    expect(g.direction).toBe('LR');
    expect(g.nodes).toEqual(['Triage', 'Spec', 'Implement', 'Verify', 'Review', 'Ship']);
    expect(g.edges.length).toBe(5);

    const td = parseMermaidFlowchart('flowchart TD\n  A["00 Factory.yaml"] -->|Runs| B["01 Sandbox"]');
    expect(td.direction).toBe('TD');
    expect(td.nodes).toEqual(['00 Factory.yaml', '01 Sandbox']);
    expect(td.edges[0]?.label).toBe('Runs');
  });

  it('renders valid SVG and escapes XML injection safely', () => {
    const svg = renderMermaidMiniSvg('graph LR\n  A["<script>alert(1)</script>"] --> Ship', '#10b981');
    expect(svg).toContain('<svg ');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('Ship');
  });
});
