export interface ExcelShapeTextRun {
  text: string;
  color?: string | null;
  fontFamily?: string | null;
  fontSize?: number | null;
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strike?: boolean | null;
}

export interface ExcelShapeParagraph {
  alignH?: string | null;
  runs: ExcelShapeTextRun[];
}

export interface ExcelShapeInfo {
  shapeKind: 'sp' | 'cxn' | 'group' | string;
  prstGeom: string;
  text?: string | null;
  paragraphs?: ExcelShapeParagraph[];
  fillColor?: string | null;
  noFill: boolean;
  strokeColor?: string | null;
  strokeWidthPx?: number | null;
  strokeDash?: string | null;
  noStroke: boolean;
  textColor?: string | null;
  fontSize?: number | null;
  bold?: boolean | null;
  alignH?: string | null;
  alignV?: string | null;
  rotDeg?: number | null;
  flipH: boolean;
  flipV: boolean;
  headEnd?: string | null;
  tailEnd?: string | null;
  relX?: number | null;
  relY?: number | null;
  relW?: number | null;
  relH?: number | null;
  children?: ExcelShapeInfo[];
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function dashToSvg(dash?: string | null): string | null {
  if (!dash || dash === 'solid') return null;
  switch (dash) {
    case 'dot':
    case 'sysDot':
      return '2,2.5';
    case 'dash':
    case 'sysDash':
    case 'lgDash':
      return '6,3.5';
    case 'dashDot':
    case 'sysDashDot':
    case 'lgDashDot':
      return '6,2.5,2,2.5';
    case 'lgDashDotDot':
    case 'sysDashDotDot':
      return '6,2,2,2,2,2';
    default:
      return '5,3';
  }
}

function renderSingleShapeContent(
  shape: ExcelShapeInfo,
  x: number,
  y: number,
  w: number,
  h: number,
  fontScale: number,
  idPrefix: string,
  defs: string[],
  skipText = false
): string {
  const safeW = Math.max(2, w);
  const safeH = Math.max(2, h);
  const cx = x + safeW / 2;
  const cy = y + safeH / 2;

  const isConnector = shape.shapeKind === 'cxn' || shape.prstGeom === 'line' || shape.prstGeom.includes('Connector');
  const fill = shape.noFill || isConnector ? 'none' : shape.fillColor || '#4472C4';
  const stroke = shape.noStroke ? 'none' : shape.strokeColor || (isConnector ? '#4472C4' : '#2f528f');
  const strokeW = shape.noStroke
    ? 0
    : Math.max(0.75, Math.min(8, (shape.strokeWidthPx ?? 1.25) * Math.max(0.6, Math.min(2, fontScale))));
  const dash = dashToSvg(shape.strokeDash);
  const dashAttr = dash ? ` stroke-dasharray="${dash}"` : '';

  const transforms: string[] = [];
  if (shape.rotDeg && Math.abs(shape.rotDeg) > 0.5) {
    transforms.push(`rotate(${shape.rotDeg.toFixed(1)} ${cx.toFixed(1)} ${cy.toFixed(1)})`);
  }
  if (shape.flipH || shape.flipV) {
    const sx = shape.flipH ? -1 : 1;
    const sy = shape.flipV ? -1 : 1;
    transforms.push(
      `translate(${cx.toFixed(1)} ${cy.toFixed(1)}) scale(${sx} ${sy}) translate(${(-cx).toFixed(1)} ${(-cy).toFixed(1)})`
    );
  }
  const transformAttr = transforms.length > 0 ? ` transform="${transforms.join(' ')}"` : '';

  const parts: string[] = [];
  parts.push(`<g${transformAttr}>`);

  if (isConnector) {
    let markerStartAttr = '';
    let markerEndAttr = '';
    const arrowColor = stroke === 'none' ? '#4472C4' : stroke;
    if (shape.headEnd && shape.headEnd !== 'none') {
      const mid = `${idPrefix}_h`;
      defs.push(
        `<marker id="${mid}" viewBox="0 0 10 10" refX="2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 10 1 L 0 5 L 10 9 z" fill="${arrowColor}"/></marker>`
      );
      markerStartAttr = ` marker-start="url(#${mid})"`;
    }
    if (shape.tailEnd && shape.tailEnd !== 'none') {
      const mid = `${idPrefix}_t`;
      defs.push(
        `<marker id="${mid}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" fill="${arrowColor}"/></marker>`
      );
      markerEndAttr = ` marker-end="url(#${mid})"`;
    }

    const x1 = x + 1;
    const y1 = y + 1;
    const x2 = x + safeW - 1;
    const y2 = y + safeH - 1;

    if (shape.prstGeom.includes('bentConnector')) {
      const mx = (x1 + x2) / 2;
      parts.push(
        `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${mx.toFixed(1)} ${y1.toFixed(1)} L ${mx.toFixed(1)} ${y2.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${arrowColor}" stroke-width="${strokeW.toFixed(2)}"${dashAttr}${markerStartAttr}${markerEndAttr}/>`
      );
    } else if (shape.prstGeom.includes('curvedConnector')) {
      const mx = (x1 + x2) / 2;
      parts.push(
        `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${mx.toFixed(1)} ${y1.toFixed(1)}, ${mx.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${arrowColor}" stroke-width="${strokeW.toFixed(2)}"${dashAttr}${markerStartAttr}${markerEndAttr}/>`
      );
    } else {
      parts.push(
        `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${arrowColor}" stroke-width="${strokeW.toFixed(2)}"${dashAttr}${markerStartAttr}${markerEndAttr}/>`
      );
    }
  } else {
    const pad = strokeW / 2 + 0.5;
    const bx = x + pad;
    const by = y + pad;
    const bw = Math.max(1, safeW - pad * 2);
    const bh = Math.max(1, safeH - pad * 2);
    const common = `fill="${fill}" stroke="${stroke}" stroke-width="${strokeW.toFixed(2)}"${dashAttr}`;
    const g = shape.prstGeom;

    if (g === 'ellipse' || g === 'oval') {
      parts.push(
        `<ellipse cx="${(bx + bw / 2).toFixed(1)}" cy="${(by + bh / 2).toFixed(1)}" rx="${(bw / 2).toFixed(1)}" ry="${(bh / 2).toFixed(1)}" ${common}/>`
      );
    } else if (g === 'roundRect' || g === 'snip2SameRect' || g === 'round2SameRect') {
      const r = Math.min(12, Math.min(bw, bh) * 0.18);
      parts.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="${r.toFixed(1)}" ry="${r.toFixed(1)}" ${common}/>`
      );
    } else if (g === 'diamond') {
      const pts = `${(bx + bw / 2).toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${(by + bh / 2).toFixed(1)} ${(bx + bw / 2).toFixed(1)},${(by + bh).toFixed(1)} ${bx.toFixed(1)},${(by + bh / 2).toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'triangle' || g === 'rtTriangle') {
      const pts =
        g === 'rtTriangle'
          ? `${bx.toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${(by + bh).toFixed(1)} ${bx.toFixed(1)},${(by + bh).toFixed(1)}`
          : `${(bx + bw / 2).toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${(by + bh).toFixed(1)} ${bx.toFixed(1)},${(by + bh).toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'parallelogram') {
      const off = bw * 0.18;
      const pts = `${(bx + off).toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${by.toFixed(1)} ${(bx + bw - off).toFixed(1)},${(by + bh).toFixed(1)} ${bx.toFixed(1)},${(by + bh).toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'rightArrow') {
      const headW = Math.min(bw * 0.4, bh * 0.7);
      const shaftTop = by + bh * 0.25;
      const shaftBot = by + bh * 0.75;
      const headX = bx + bw - headW;
      const pts = `${bx.toFixed(1)},${shaftTop.toFixed(1)} ${headX.toFixed(1)},${shaftTop.toFixed(1)} ${headX.toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${(by + bh / 2).toFixed(1)} ${headX.toFixed(1)},${(by + bh).toFixed(1)} ${headX.toFixed(1)},${shaftBot.toFixed(1)} ${bx.toFixed(1)},${shaftBot.toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'leftArrow') {
      const headW = Math.min(bw * 0.4, bh * 0.7);
      const shaftTop = by + bh * 0.25;
      const shaftBot = by + bh * 0.75;
      const headX = bx + headW;
      const pts = `${(bx + bw).toFixed(1)},${shaftTop.toFixed(1)} ${headX.toFixed(1)},${shaftTop.toFixed(1)} ${headX.toFixed(1)},${by.toFixed(1)} ${bx.toFixed(1)},${(by + bh / 2).toFixed(1)} ${headX.toFixed(1)},${(by + bh).toFixed(1)} ${headX.toFixed(1)},${shaftBot.toFixed(1)} ${(bx + bw).toFixed(1)},${shaftBot.toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'downArrow') {
      const headH = Math.min(bh * 0.4, bw * 0.7);
      const shaftL = bx + bw * 0.25;
      const shaftR = bx + bw * 0.75;
      const headY = by + bh - headH;
      const pts = `${shaftL.toFixed(1)},${by.toFixed(1)} ${shaftR.toFixed(1)},${by.toFixed(1)} ${shaftR.toFixed(1)},${headY.toFixed(1)} ${(bx + bw).toFixed(1)},${headY.toFixed(1)} ${(bx + bw / 2).toFixed(1)},${(by + bh).toFixed(1)} ${bx.toFixed(1)},${headY.toFixed(1)} ${shaftL.toFixed(1)},${headY.toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'upArrow') {
      const headH = Math.min(bh * 0.4, bw * 0.7);
      const shaftL = bx + bw * 0.25;
      const shaftR = bx + bw * 0.75;
      const headY = by + headH;
      const pts = `${shaftL.toFixed(1)},${(by + bh).toFixed(1)} ${shaftR.toFixed(1)},${(by + bh).toFixed(1)} ${shaftR.toFixed(1)},${headY.toFixed(1)} ${(bx + bw).toFixed(1)},${headY.toFixed(1)} ${(bx + bw / 2).toFixed(1)},${by.toFixed(1)} ${bx.toFixed(1)},${headY.toFixed(1)} ${shaftL.toFixed(1)},${headY.toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g === 'leftRightArrow') {
      const headW = Math.min(bw * 0.25, bh * 0.6);
      const shaftTop = by + bh * 0.25;
      const shaftBot = by + bh * 0.75;
      const pts = `${bx.toFixed(1)},${(by + bh / 2).toFixed(1)} ${(bx + headW).toFixed(1)},${by.toFixed(1)} ${(bx + headW).toFixed(1)},${shaftTop.toFixed(1)} ${(bx + bw - headW).toFixed(1)},${shaftTop.toFixed(1)} ${(bx + bw - headW).toFixed(1)},${by.toFixed(1)} ${(bx + bw).toFixed(1)},${(by + bh / 2).toFixed(1)} ${(bx + bw - headW).toFixed(1)},${(by + bh).toFixed(1)} ${(bx + bw - headW).toFixed(1)},${shaftBot.toFixed(1)} ${(bx + headW).toFixed(1)},${shaftBot.toFixed(1)} ${(bx + headW).toFixed(1)},${(by + bh).toFixed(1)}`;
      parts.push(`<polygon points="${pts}" ${common}/>`);
    } else if (g.includes('Callout')) {
      const bodyH = bh * 0.78;
      const r = g.includes('Round') ? Math.min(10, Math.min(bw, bodyH) * 0.2) : 2;
      const tipX = bx + bw * 0.22;
      const tipY = by + bh;
      const tailL = bx + bw * 0.22;
      const tailR = bx + bw * 0.36;
      const d = `M ${(bx + r).toFixed(1)} ${by.toFixed(1)} H ${(bx + bw - r).toFixed(1)} Q ${(bx + bw).toFixed(1)} ${by.toFixed(1)} ${(bx + bw).toFixed(1)} ${(by + r).toFixed(1)} V ${(by + bodyH - r).toFixed(1)} Q ${(bx + bw).toFixed(1)} ${(by + bodyH).toFixed(1)} ${(bx + bw - r).toFixed(1)} ${(by + bodyH).toFixed(1)} H ${tailR.toFixed(1)} L ${tipX.toFixed(1)} ${tipY.toFixed(1)} L ${tailL.toFixed(1)} ${(by + bodyH).toFixed(1)} H ${(bx + r).toFixed(1)} Q ${bx.toFixed(1)} ${(by + bodyH).toFixed(1)} ${bx.toFixed(1)} ${(by + bodyH - r).toFixed(1)} V ${(by + r).toFixed(1)} Q ${bx.toFixed(1)} ${by.toFixed(1)} ${(bx + r).toFixed(1)} ${by.toFixed(1)} Z`;
      parts.push(`<path d="${d}" ${common}/>`);
    } else {
      // Default rectangle / textBox
      parts.push(
        `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" ${common}/>`
      );
    }

    // Text inside shape (skipped when rendered as rich HTML overlay)
    if (!skipText && shape.text && shape.text.trim()) {
      const fontSizePx = Math.max(
        8,
        Math.min(40, (shape.fontSize ?? 10.5) * 1.25 * Math.max(0.5, Math.min(3, fontScale)))
      );
      const textColor =
        shape.textColor ||
        (fill === 'none' || fill.toLowerCase() === '#ffffff' ? '#111827' : '#ffffff');
      const fontWeight = shape.bold ? '700' : '400';
      const alignH = shape.alignH || 'center';
      const alignV = shape.alignV || 'center';

      const anchor = alignH === 'left' ? 'start' : alignH === 'right' ? 'end' : 'middle';
      const tx = alignH === 'left' ? bx + 6 : alignH === 'right' ? bx + bw - 6 : bx + bw / 2;

      const lines = shape.text.split(/\r?\n/);
      const lineH = fontSizePx * 1.25;
      const totalTextH = lines.length * lineH;
      let startY: number;
      if (alignV === 'top') {
        startY = by + fontSizePx + 4;
      } else if (alignV === 'bottom') {
        startY = by + bh - totalTextH + fontSizePx - 4;
      } else {
        startY = by + (bh - totalTextH) / 2 + fontSizePx * 0.85;
      }

      lines.forEach((line, idx) => {
        const ly = startY + idx * lineH;
        parts.push(
          `<text x="${tx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" font-size="${fontSizePx.toFixed(1)}" font-weight="${fontWeight}" fill="${textColor}" font-family="Malgun Gothic, Segoe UI, sans-serif">${esc(line)}</text>`
        );
      });
    }
  }

  parts.push('</g>');
  return parts.join('');
}

/**
 * Render an Excel floating shape, connector/arrow, text box, or grouped shape to an inline SVG Data URL.
 */
export function renderShapeToImageDataUrl(
  shape: ExcelShapeInfo,
  width: number,
  height: number,
  fontScale = 1,
  skipText = false
): string {
  const W = Math.max(8, Math.round(width));
  const H = Math.max(8, Math.round(height));
  const defs: string[] = [];
  const body: string[] = [];

  if (shape.shapeKind === 'group' && shape.children && shape.children.length > 0) {
    shape.children.forEach((child, idx) => {
      const cx = (child.relX ?? 0) * W;
      const cy = (child.relY ?? 0) * H;
      const cw = Math.max(4, (child.relW ?? 1) * W);
      const ch = Math.max(4, (child.relH ?? 1) * H);
      body.push(renderSingleShapeContent(child, cx, cy, cw, ch, fontScale, `g${idx}`, defs, skipText));
    });
  } else {
    body.push(renderSingleShapeContent(shape, 0, 0, W, H, fontScale, 's0', defs, skipText));
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" overflow="visible">`,
    defs.length > 0 ? `<defs>${defs.join('')}</defs>` : '',
    body.join(''),
    '</svg>',
  ].join('');

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
