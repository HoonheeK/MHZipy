export interface ExcelChartSeries {
  name: string;
  categories: string[];
  values: number[];
  color?: string | null;
}

export interface ExcelChartLineStyle {
  visible: boolean;
  color?: string | null;
  widthPx?: number | null;
  dash?: string | null;
}

export interface ExcelChartInfo {
  chartType: string; // "column" | "bar" | "line" | "pie" | "doughnut" | "area" | "scatter"
  title: string;
  series: ExcelChartSeries[];
  reverseCategories?: boolean;
  reverseValues?: boolean;
  valMin?: number | null;
  valMax?: number | null;
  valMajorUnit?: number | null;
  valMinorUnit?: number | null;
  valNumFmt?: string | null;
  catNumFmt?: string | null;
  valDispUnit?: string | null;
  valAxisTitle?: string | null;
  catAxisTitle?: string | null;
  showValAxis?: boolean;
  showCatAxis?: boolean;
  showMajorGridlines?: boolean;
  showMinorGridlines?: boolean;
  showCatGridlines?: boolean;
  showCatMinorGridlines?: boolean;
  showLegend?: boolean;
  titleFontSize?: number | null;
  valAxisFontSize?: number | null;
  catAxisFontSize?: number | null;
  valTitleFontSize?: number | null;
  catTitleFontSize?: number | null;
  legendFontSize?: number | null;
  titleColor?: string | null;
  valAxisColor?: string | null;
  catAxisColor?: string | null;
  valAxisBold?: boolean | null;
  catAxisBold?: boolean | null;
  catLabelRot?: number | null;
  valTickLblPos?: string | null;
  catTickLblPos?: string | null;
  valMajorTick?: string | null;
  catMajorTick?: string | null;
  valAxisLine?: ExcelChartLineStyle | null;
  catAxisLine?: ExcelChartLineStyle | null;
  majorGridLine?: ExcelChartLineStyle | null;
  minorGridLine?: ExcelChartLineStyle | null;
  catGridLine?: ExcelChartLineStyle | null;
}

const EXCEL_PALETTE = [
  '#4472C4',
  '#ED7D31',
  '#A5A5A5',
  '#FFC000',
  '#5B9BD5',
  '#70AD47',
  '#264478',
  '#9E480E',
  '#636363',
  '#997300',
];

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getDispUnitInfo(dispUnit?: string | null): { divisor: number; label: string } {
  switch (dispUnit) {
    case 'hundreds':
      return { divisor: 1e2, label: 'Hundreds' };
    case 'thousands':
      return { divisor: 1e3, label: 'Thousands' };
    case 'tenThousands':
      return { divisor: 1e4, label: '10 Thousands' };
    case 'hundredThousands':
      return { divisor: 1e5, label: '100 Thousands' };
    case 'millions':
      return { divisor: 1e6, label: 'Millions' };
    case 'tenMillions':
      return { divisor: 1e7, label: '10 Millions' };
    case 'hundredMillions':
      return { divisor: 1e8, label: '100 Millions' };
    case 'billions':
      return { divisor: 1e9, label: 'Billions' };
    case 'trillions':
      return { divisor: 1e12, label: 'Trillions' };
    default:
      return { divisor: 1, label: '' };
  }
}

/** Split an Excel number format string by `;` outside double quotes. */
function splitExcelFormatSections(fmt: string): string[] {
  const sections: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i];
    if (ch === '\\' && i + 1 < fmt.length) {
      cur += ch + fmt[i + 1];
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (ch === ';' && !inQuote) {
      sections.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  sections.push(cur);
  return sections;
}

/** Extract readable literal text (currency, quoted text, escaped chars) from a format fragment. */
function extractLiteralFragment(frag: string): string {
  let out = '';
  let i = 0;
  while (i < frag.length) {
    const ch = frag[i];
    if (ch === '"') {
      const end = frag.indexOf('"', i + 1);
      if (end !== -1) {
        out += frag.slice(i + 1, end);
        i = end + 1;
        continue;
      }
      i++;
    } else if (ch === '[') {
      const end = frag.indexOf(']', i + 1);
      if (end !== -1) {
        const inner = frag.slice(i + 1, end);
        if (inner.startsWith('$')) {
          const sym = inner.slice(1).split('-')[0];
          out += sym;
        }
        i = end + 1;
        continue;
      }
      i++;
    } else if (ch === '\\' && i + 1 < frag.length) {
      out += frag[i + 1];
      i += 2;
    } else if (ch === '_' && i + 1 < frag.length) {
      // Excel padding character (e.g. `_)` or `_ `) -> skip
      i += 2;
    } else if (ch === '*' && i + 1 < frag.length) {
      // Excel repeat fill character -> skip
      i += 2;
    } else if (ch === '@') {
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function formatAxisNum(n: number, numFmt?: string | null, dispUnit?: string | null): string {
  const { divisor } = getDispUnitInfo(dispUnit);
  const val = divisor !== 1 ? n / divisor : n;

  if (numFmt && numFmt.trim() && numFmt.trim().toLowerCase() !== 'general') {
    const sections = splitExcelFormatSections(numFmt);
    let sec = sections[0] || '';
    let explicitNegSection = false;
    if (val < 0 && sections.length >= 2 && sections[1].trim()) {
      sec = sections[1];
      explicitNegSection = true;
    } else if (val === 0 && sections.length >= 3 && sections[2].trim()) {
      sec = sections[2];
    }

    // Locate numeric placeholder span (0, #, ?) outside quotes & brackets
    let inQuote = false;
    let inBracket = false;
    let firstNumIdx = -1;
    let lastNumIdx = -1;
    for (let i = 0; i < sec.length; i++) {
      const ch = sec[i];
      if (ch === '\\' && i + 1 < sec.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        inQuote = !inQuote;
        continue;
      }
      if (!inQuote && ch === '[') {
        inBracket = true;
        continue;
      }
      if (!inQuote && ch === ']') {
        inBracket = false;
        continue;
      }
      if (!inQuote && !inBracket && (ch === '0' || ch === '#' || ch === '?')) {
        if (firstNumIdx === -1) firstNumIdx = i;
        lastNumIdx = i;
      }
    }

    // Pure literal zero section (e.g. `"-"`)
    if (firstNumIdx === -1) {
      const lit = extractLiteralFragment(sec).trim();
      return lit || '0';
    }

    // Include trailing commas right after lastNumIdx (Excel thousand-scaling commas)
    let scaleEnd = lastNumIdx + 1;
    let trailingCommas = 0;
    while (scaleEnd < sec.length && sec[scaleEnd] === ',') {
      trailingCommas++;
      scaleEnd++;
    }

    const prefixFrag = sec.slice(0, firstNumIdx);
    const numPattern = sec.slice(firstNumIdx, lastNumIdx + 1);
    const suffixFrag = sec.slice(scaleEnd);

    const hasPercent = sec.includes('%') && !prefixFrag.includes('"%"') && !suffixFrag.includes('"%"');
    let scaled = explicitNegSection ? Math.abs(val) : val;
    if (trailingCommas > 0) {
      scaled = scaled / Math.pow(1000, trailingCommas);
    }
    if (hasPercent) {
      scaled = scaled * 100;
    }

    const useComma = numPattern.includes(',');
    const dotIdx = numPattern.indexOf('.');
    let minDecimals = 0;
    let maxDecimals = 0;
    if (dotIdx !== -1) {
      const decPart = numPattern.slice(dotIdx + 1);
      for (const ch of decPart) {
        if (ch === '0') {
          minDecimals++;
          maxDecimals++;
        } else if (ch === '#' || ch === '?') {
          maxDecimals++;
        }
      }
      minDecimals = Math.min(minDecimals, 4);
      maxDecimals = Math.min(maxDecimals, 4);
    }

    const prefix = extractLiteralFragment(prefixFrag);
    const suffix = extractLiteralFragment(suffixFrag);

    const isNeg = !explicitNegSection && scaled < 0;
    const absScaled = Math.abs(scaled);
    const numStr = useComma
      ? absScaled.toLocaleString(undefined, {
          minimumFractionDigits: minDecimals,
          maximumFractionDigits: maxDecimals,
        })
      : maxDecimals > 0
        ? Number(absScaled.toFixed(maxDecimals)).toFixed(minDecimals)
        : String(Math.round(absScaled));

    return `${isNeg ? '-' : ''}${prefix}${numStr}${suffix}`;
  }

  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return Number.isInteger(val) ? val.toLocaleString() : Number(val.toFixed(2)).toString();
}

function isExcelDateFormat(fmt: string): boolean {
  // Strip quoted text and bracketed blocks before checking date tokens
  const stripped = fmt
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '');
  if (/[#0?]/.test(stripped) && !/[ymdhs]/i.test(stripped)) return false;
  return /[ymd]/i.test(stripped);
}

function formatExcelSerialDate(serial: number, fmt: string): string {
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial * 86400000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);

  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const mins = d.getUTCMinutes();
  const secs = d.getUTCSeconds();
  const pad2 = (v: number) => String(v).padStart(2, '0');
  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fullMonths = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  // Use first section, strip [$-...] locale / color tags
  const sec = splitExcelFormatSections(fmt)[0].replace(/\[[^\]]*\]/g, '');
  let out = '';
  let i = 0;
  let afterHour = false;
  while (i < sec.length) {
    const ch = sec[i];
    if (ch === '"') {
      const end = sec.indexOf('"', i + 1);
      if (end !== -1) {
        out += sec.slice(i + 1, end);
        i = end + 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < sec.length) {
      out += sec[i + 1];
      i += 2;
      continue;
    }
    if (ch === '_' && i + 1 < sec.length) {
      i += 2;
      continue;
    }
    const rest = sec.slice(i);
    const lower = rest.toLowerCase();
    if (lower.startsWith('yyyy')) {
      out += String(year);
      i += 4;
      afterHour = false;
    } else if (lower.startsWith('yy')) {
      out += String(year).slice(-2);
      i += 2;
      afterHour = false;
    } else if (lower.startsWith('mmmm')) {
      out += fullMonths[month - 1];
      i += 4;
      afterHour = false;
    } else if (lower.startsWith('mmm')) {
      out += shortMonths[month - 1];
      i += 3;
      afterHour = false;
    } else if (lower.startsWith('mm')) {
      out += afterHour ? pad2(mins) : pad2(month);
      i += 2;
      afterHour = false;
    } else if (lower.startsWith('m')) {
      out += afterHour ? String(mins) : String(month);
      i += 1;
      afterHour = false;
    } else if (lower.startsWith('dd')) {
      out += pad2(day);
      i += 2;
      afterHour = false;
    } else if (lower.startsWith('d')) {
      out += String(day);
      i += 1;
      afterHour = false;
    } else if (lower.startsWith('hh')) {
      out += pad2(hours);
      i += 2;
      afterHour = true;
    } else if (lower.startsWith('h')) {
      out += String(hours);
      i += 1;
      afterHour = true;
    } else if (lower.startsWith('ss')) {
      out += pad2(secs);
      i += 2;
      afterHour = false;
    } else if (lower.startsWith('s')) {
      out += String(secs);
      i += 1;
      afterHour = false;
    } else {
      out += ch;
      i++;
    }
  }
  return out.trim() || `${year}-${pad2(month)}-${pad2(day)}`;
}

function formatCategoryLabel(raw: string, catNumFmt?: string | null): string {
  if (!catNumFmt || !catNumFmt.trim() || catNumFmt.trim().toLowerCase() === 'general') {
    return raw;
  }
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return raw;

  if (isExcelDateFormat(catNumFmt) && num > 1 && num < 100000) {
    return formatExcelSerialDate(num, catNumFmt);
  }
  return formatAxisNum(num, catNumFmt);
}

function dashToSvgArray(dash?: string | null): string | null {
  if (!dash || dash === 'solid') return null;
  switch (dash) {
    case 'dot':
    case 'sysDot':
      return '1.5,2.5';
    case 'dash':
    case 'sysDash':
    case 'lgDash':
      return '5,3';
    case 'dashDot':
    case 'sysDashDot':
    case 'lgDashDot':
      return '5,2.5,1.5,2.5';
    case 'lgDashDotDot':
    case 'sysDashDotDot':
      return '5,2,1.5,2,1.5,2';
    default:
      return '4,3';
  }
}

/**
 * Returns SVG stroke attributes string, or `null` if the line is explicitly hidden (`<a:noFill/>`).
 */
function resolveLineAttrs(
  ls: ExcelChartLineStyle | null | undefined,
  fallbackColor: string,
  fallbackWidth: number,
  fallbackDash?: string
): string | null {
  if (ls && ls.visible === false) return null;
  const stroke = ls?.color || fallbackColor;
  const width = ls?.widthPx && ls.widthPx > 0 ? Math.min(6, Math.max(0.5, ls.widthPx)) : fallbackWidth;
  const dashArr = ls?.dash ? dashToSvgArray(ls.dash) : fallbackDash || null;
  return `stroke="${stroke}" stroke-width="${width.toFixed(2)}"${dashArr ? ` stroke-dasharray="${dashArr}"` : ''}`;
}

function computeAxisTicks(
  dataMin: number,
  dataMax: number,
  explicitMin?: number | null,
  explicitMax?: number | null,
  explicitUnit?: number | null
): { minVal: number; maxVal: number; ticks: number[] } {
  let minVal = explicitMin !== null && explicitMin !== undefined ? explicitMin : Math.min(0, dataMin);
  let maxVal = explicitMax !== null && explicitMax !== undefined ? explicitMax : Math.max(0, dataMax);
  if (maxVal <= minVal) maxVal = minVal + 1;

  if (explicitUnit && explicitUnit > 0) {
    const ticks: number[] = [];
    const maxCount = 24;
    let cur = minVal;
    let guard = 0;
    while (cur <= maxVal + explicitUnit * 1e-6 && guard < maxCount) {
      ticks.push(Math.round(cur * 1e8) / 1e8);
      cur += explicitUnit;
      guard++;
    }
    if (ticks.length >= 2) {
      return { minVal, maxVal, ticks };
    }
  }

  // Nice step calculation (Excel-like 1, 2, 5 multiples)
  const rawStep = (maxVal - minVal) / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep || 1)));
  const norm = rawStep / mag;
  const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const step = niceNorm * mag;

  if (explicitMin === null || explicitMin === undefined) {
    minVal = Math.floor(minVal / step) * step;
  }
  if (explicitMax === null || explicitMax === undefined) {
    maxVal = Math.ceil(maxVal / step) * step;
  }
  if (maxVal <= minVal) maxVal = minVal + step;

  const ticks: number[] = [];
  for (let v = minVal; v <= maxVal + step * 1e-6 && ticks.length < 16; v += step) {
    ticks.push(Math.round(v * 1e8) / 1e8);
  }
  return { minVal, maxVal, ticks };
}

/**
 * Excel 차트 XML 파싱 결과(축 서식/눈금/그리드선/선 스타일/표시 서식 포함)를 SVG 이미지 Data URL로 변환합니다.
 */
export function renderChartToImageDataUrl(
  chart: ExcelChartInfo,
  width = 480,
  height = 300
): string {
  const W = Math.max(240, Math.round(width));
  const H = Math.max(160, Math.round(height));
  const parts: string[] = [];

  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Segoe UI, Malgun Gothic, sans-serif">`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="6" fill="#ffffff" stroke="#cbd5e1"/>`
  );

  // Resolve exact Excel pt -> px font sizes (clamped for crisp SVG rendering)
  const ptToPx = (pt: number | null | undefined, fallbackPt: number) =>
    Math.round(Math.max(8, Math.min(28, (pt && pt > 0 ? pt : fallbackPt) * 1.25)) * 10) / 10;

  const titlePx = ptToPx(chart.titleFontSize, 13);
  const valAxisPx = ptToPx(chart.valAxisFontSize, 9);
  const catAxisPx = ptToPx(chart.catAxisFontSize, 9);
  const valTitlePx = ptToPx(chart.valTitleFontSize, 10);
  const catTitlePx = ptToPx(chart.catTitleFontSize, 10);
  const legendPx = ptToPx(chart.legendFontSize, 9);

  const titleColor = chart.titleColor || '#1e293b';
  const valAxisColor = chart.valAxisColor || '#595959';
  const catAxisColor = chart.catAxisColor || '#595959';
  const valWeightAttr = chart.valAxisBold ? ' font-weight="700"' : '';
  const catWeightAttr = chart.catAxisBold ? ' font-weight="700"' : '';

  // Title
  const hasTitle = Boolean(chart.title && chart.title.trim());
  const topPad = hasTitle ? Math.max(30, Math.round(titlePx + 18)) : 16;
  if (hasTitle) {
    parts.push(
      `<text x="${W / 2}" y="${Math.round(titlePx + 8)}" text-anchor="middle" font-size="${titlePx}" font-weight="700" fill="${titleColor}">${esc(
        chart.title.slice(0, 60)
      )}</text>`
    );
  }

  const series = chart.series || [];
  if (series.length === 0) {
    parts.push(
      `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="12" fill="#94a3b8">No chart data</text></svg>`
    );
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(parts.join(''))}`;
  }

  const showLegend =
    chart.showLegend !== undefined
      ? chart.showLegend
      : series.length > 1 || chart.chartType === 'pie' || chart.chartType === 'doughnut';
  const showValAxis = chart.showValAxis !== false;
  const showCatAxis = chart.showCatAxis !== false;
  const showValLabels = showValAxis && chart.valTickLblPos !== 'none';
  const showCatLabels = showCatAxis && chart.catTickLblPos !== 'none';
  const showMajorGrid = chart.showMajorGridlines !== false;
  const showMinorGrid = Boolean(chart.showMinorGridlines);
  const showCatGrid = Boolean(chart.showCatGridlines);
  const showCatMinorGrid = Boolean(chart.showCatMinorGridlines);
  const legendH = showLegend ? Math.max(22, Math.round(legendPx + 12)) : 6;

  // --- PIE / DOUGHNUT ---
  if (chart.chartType === 'pie' || chart.chartType === 'doughnut') {
    const s0 = series[0];
    const vals = s0.values.map((v) => Math.max(0, Number.isFinite(v) ? v : 0));
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    const cx = showLegend ? W * 0.38 : W * 0.5;
    const cy = topPad + (H - topPad - 12) / 2;
    const r = Math.max(24, Math.min(showLegend ? W * 0.28 : W * 0.38, (H - topPad - 24) / 2));
    const innerR = chart.chartType === 'doughnut' ? r * 0.52 : 0;

    let angle = -Math.PI / 2;
    vals.forEach((v, i) => {
      if (v <= 0) return;
      const slice = (v / total) * Math.PI * 2;
      const endAngle = angle + slice;
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(endAngle);
      const y2 = cy + r * Math.sin(endAngle);
      const largeArc = slice > Math.PI ? 1 : 0;
      const color = EXCEL_PALETTE[i % EXCEL_PALETTE.length];

      if (slice >= Math.PI * 1.999) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>`);
      } else {
        parts.push(
          `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(
            1
          )} ${y2.toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>`
        );
      }
      angle = endAngle;
    });

    if (innerR > 0) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${innerR}" fill="#ffffff"/>`);
    }

    if (showLegend) {
      const legX = Math.max(cx + r + 18, W * 0.68);
      const maxItems = Math.min(vals.length, Math.floor((H - topPad - 16) / 18));
      for (let i = 0; i < maxItems; i++) {
        const ly = topPad + 12 + i * 18;
        const label = formatCategoryLabel(s0.categories[i] || `Item ${i + 1}`, chart.catNumFmt);
        const pct = Math.round((vals[i] / total) * 100);
        parts.push(
          `<rect x="${legX}" y="${ly - 9}" width="10" height="10" rx="2" fill="${EXCEL_PALETTE[i % EXCEL_PALETTE.length]}"/>`,
          `<text x="${legX + 15}" y="${ly}" font-size="${legendPx}" fill="#334155">${esc(
            `${label.slice(0, 14)} (${pct}%)`
          )}</text>`
        );
      }
    }

    parts.push('</svg>');
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(parts.join(''))}`;
  }

  // Common min/max data range & formatted labels
  const categories = series[0].categories;
  const count = Math.max(...series.map((s) => s.values.length), 1);
  const formattedCategories = Array.from({ length: count }, (_, i) =>
    formatCategoryLabel(categories[i] || String(i + 1), chart.catNumFmt)
  );

  let dataMin = 0;
  let dataMax = 0;
  for (const s of series) {
    for (const v of s.values) {
      if (Number.isFinite(v)) {
        if (v < dataMin) dataMin = v;
        if (v > dataMax) dataMax = v;
      }
    }
  }
  const { minVal, maxVal, ticks } = computeAxisTicks(
    dataMin,
    dataMax,
    chart.valMin,
    chart.valMax,
    chart.valMajorUnit
  );
  const valRange = maxVal - minVal || 1;
  const formattedTicks = ticks.map((t) => formatAxisNum(t, chart.valNumFmt, chart.valDispUnit));
  const dispUnitInfo = getDispUnitInfo(chart.valDispUnit);

  // Resolved line styles (null means `<a:noFill/>` -> hidden)
  const majorGridAttrs = resolveLineAttrs(chart.majorGridLine, '#d9d9d9', 1);
  const minorGridAttrs = resolveLineAttrs(chart.minorGridLine, '#e2e8f0', 0.75, '2,2');
  const catGridAttrs = resolveLineAttrs(chart.catGridLine, '#d9d9d9', 1);
  const valAxisLineAttrs = resolveLineAttrs(chart.valAxisLine, '#bfbfbf', 1);
  const catAxisLineAttrs = resolveLineAttrs(chart.catAxisLine, '#bfbfbf', 1);

  const valTickMark = chart.valMajorTick || 'none';
  const catTickMark = chart.catMajorTick || 'none';

  // --- HORIZONTAL BAR CHART (<c:barDir val="bar"/>) ---
  if (chart.chartType === 'bar') {
    const maxCatLen = Math.min(18, Math.max(4, ...formattedCategories.map((c) => c.length)));
    const estCatW = showCatLabels ? Math.min(120, Math.max(54, Math.round(maxCatLen * catAxisPx * 0.62 + 12))) : 16;
    const leftPad = estCatW + (chart.catAxisTitle ? Math.round(catTitlePx + 10) : 0);
    const rightPad = 22;
    const bottomPad =
      (showValLabels ? Math.round(valAxisPx + 16) : 8) +
      (chart.valAxisTitle ? Math.round(valTitlePx + 10) : 0) +
      (dispUnitInfo.label ? 12 : 0) +
      legendH;
    const plotW = Math.max(60, W - leftPad - rightPad);
    const plotH = Math.max(50, H - topPad - bottomPad);

    const valToX = (v: number) => {
      const ratio = (v - minVal) / valRange;
      return chart.reverseValues ? leftPad + plotW * (1 - ratio) : leftPad + plotW * ratio;
    };

    // Value Axis (X-axis) Minor + Major Gridlines + Ticks
    if (showMinorGrid && minorGridAttrs) {
      const majorStep = ticks.length >= 2 ? ticks[1] - ticks[0] : valRange / 4;
      const minorStep =
        chart.valMinorUnit && chart.valMinorUnit > 0 ? chart.valMinorUnit : majorStep / 5;
      if (minorStep > 0) {
        let guard = 0;
        for (let mv = minVal + minorStep; mv < maxVal - minorStep * 0.1 && guard < 120; mv += minorStep, guard++) {
          const mx = valToX(mv);
          parts.push(
            `<line x1="${mx.toFixed(1)}" y1="${topPad}" x2="${mx.toFixed(1)}" y2="${(topPad + plotH).toFixed(
              1
            )}" ${minorGridAttrs}/>`
          );
        }
      }
    }
    ticks.forEach((tickVal, idx) => {
      const x = valToX(tickVal);
      if (showMajorGrid && majorGridAttrs) {
        parts.push(
          `<line x1="${x.toFixed(1)}" y1="${topPad}" x2="${x.toFixed(1)}" y2="${(topPad + plotH).toFixed(
            1
          )}" ${majorGridAttrs}/>`
        );
      }
      if (showValAxis && valTickMark !== 'none' && valAxisLineAttrs) {
        const yBase = topPad + plotH;
        const y1 = valTickMark === 'in' || valTickMark === 'cross' ? yBase - 4 : yBase;
        const y2 = valTickMark === 'out' || valTickMark === 'cross' ? yBase + 4 : yBase;
        parts.push(`<line x1="${x.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y2.toFixed(1)}" ${valAxisLineAttrs}/>`);
      }
      if (showValLabels) {
        const labelY = chart.valTickLblPos === 'high' ? topPad - 5 : topPad + plotH + valAxisPx + 5;
        parts.push(
          `<text x="${x.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-size="${valAxisPx}"${valWeightAttr} fill="${valAxisColor}">${esc(
            formattedTicks[idx]
          )}</text>`
        );
      }
    });

    const zeroX = valToX(0);
    const groupH = plotH / count;

    // Category Gridlines (horizontal) if enabled in Excel
    if ((showCatGrid || showCatMinorGrid) && catGridAttrs) {
      for (let i = 0; i <= count; i++) {
        const gy = topPad + i * groupH;
        parts.push(
          `<line x1="${leftPad}" y1="${gy.toFixed(1)}" x2="${leftPad + plotW}" y2="${gy.toFixed(
            1
          )}" ${catGridAttrs}/>`
        );
      }
    }

    // Axis Lines
    if (showCatAxis && catAxisLineAttrs) {
      parts.push(
        `<line x1="${zeroX.toFixed(1)}" y1="${topPad}" x2="${zeroX.toFixed(1)}" y2="${(topPad + plotH).toFixed(
          1
        )}" ${catAxisLineAttrs}/>`
      );
    }
    if (showValAxis && valAxisLineAttrs) {
      parts.push(
        `<line x1="${leftPad}" y1="${(topPad + plotH).toFixed(1)}" x2="${leftPad + plotW}" y2="${(
          topPad + plotH
        ).toFixed(1)}" ${valAxisLineAttrs}/>`
      );
    }

    const barGap = 2;
    const usableH = Math.max(4, groupH * 0.72);
    const barH = Math.max(2, (usableH - barGap * (series.length - 1)) / series.length);
    const mapBarIdx = (i: number) => (chart.reverseCategories ? i : count - 1 - i);

    series.forEach((s, sIdx) => {
      const color = s.color || EXCEL_PALETTE[sIdx % EXCEL_PALETTE.length];
      s.values.forEach((v, i) => {
        const val = Number.isFinite(v) ? v : 0;
        const dispIdx = mapBarIdx(i);
        const y = topPad + dispIdx * groupH + (groupH - usableH) / 2 + sIdx * (barH + barGap);
        const xVal = valToX(val);
        const rectX = Math.min(xVal, zeroX);
        const rectW = Math.max(1, Math.abs(xVal - zeroX));
        parts.push(
          `<rect x="${rectX.toFixed(1)}" y="${y.toFixed(1)}" width="${rectW.toFixed(1)}" height="${barH.toFixed(
            1
          )}" rx="1.5" fill="${color}"/>`
        );
      });
    });

    // Y-axis category labels & tick marks
    if (showCatAxis) {
      const labelStep = Math.max(1, Math.ceil(count / Math.max(2, Math.floor(plotH / Math.max(14, catAxisPx + 4)))));
      for (let i = 0; i < count; i += labelStep) {
        const label = formattedCategories[i];
        const dispIdx = mapBarIdx(i);
        const cy = topPad + (dispIdx + 0.5) * groupH;
        if (catTickMark !== 'none' && catAxisLineAttrs) {
          const x1 = catTickMark === 'out' || catTickMark === 'cross' ? leftPad - 4 : leftPad;
          const x2 = catTickMark === 'in' || catTickMark === 'cross' ? leftPad + 4 : leftPad;
          parts.push(`<line x1="${x1.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${cy.toFixed(1)}" ${catAxisLineAttrs}/>`);
        }
        if (showCatLabels) {
          parts.push(
            `<text x="${leftPad - 6}" y="${(cy + catAxisPx * 0.35).toFixed(1)}" text-anchor="end" font-size="${catAxisPx}"${catWeightAttr} fill="${catAxisColor}">${esc(
              label.slice(0, 18)
            )}</text>`
          );
        }
      }
    }

    // Display Unit badge & Axis Titles
    if (dispUnitInfo.label) {
      parts.push(
        `<text x="${leftPad + plotW}" y="${(topPad + plotH + valAxisPx + 14).toFixed(
          1
        )}" text-anchor="end" font-size="${Math.max(8, valAxisPx - 1)}" font-style="italic" fill="${valAxisColor}">${esc(
          dispUnitInfo.label
        )}</text>`
      );
    }
    if (chart.valAxisTitle) {
      parts.push(
        `<text x="${leftPad + plotW / 2}" y="${(topPad + plotH + valAxisPx + valTitlePx + 8).toFixed(
          1
        )}" text-anchor="middle" font-size="${valTitlePx}" font-weight="600" fill="${valAxisColor}">${esc(
          chart.valAxisTitle
        )}</text>`
      );
    }
    if (chart.catAxisTitle) {
      const cy = topPad + plotH / 2;
      parts.push(
        `<text x="14" y="${cy.toFixed(1)}" text-anchor="middle" font-size="${catTitlePx}" font-weight="600" fill="${catAxisColor}" transform="rotate(-90 14 ${cy.toFixed(
          1
        )})">${esc(chart.catAxisTitle)}</text>`
      );
    }

    if (showLegend) {
      const legY = H - 8;
      let curX = leftPad;
      series.slice(0, 6).forEach((s, sIdx) => {
        const color = s.color || EXCEL_PALETTE[sIdx % EXCEL_PALETTE.length];
        const lbl = s.name.slice(0, 16);
        parts.push(
          `<rect x="${curX}" y="${legY - 8}" width="10" height="8" rx="2" fill="${color}"/>`,
          `<text x="${curX + 14}" y="${legY}" font-size="${legendPx}" fill="#334155">${esc(lbl)}</text>`
        );
        curX += Math.min(130, 26 + lbl.length * (legendPx * 0.65));
      });
    }

    parts.push('</svg>');
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(parts.join(''))}`;
  }

  // --- COLUMN / LINE / AREA / SCATTER ---
  const maxTickLen = Math.max(3, ...formattedTicks.map((t) => t.length));
  const estValW = showValLabels ? Math.min(108, Math.max(44, Math.round(maxTickLen * valAxisPx * 0.62 + 12))) : 16;
  const leftPad = estValW + (chart.valAxisTitle ? Math.round(valTitlePx + 10) : 0);
  const rightPad = 18;

  const catRot = chart.catLabelRot && Math.abs(chart.catLabelRot) > 2 ? Math.max(-90, Math.min(90, chart.catLabelRot)) : 0;
  const extraRotPad = showCatLabels && catRot !== 0 ? Math.min(46, Math.round(Math.abs(Math.sin((catRot * Math.PI) / 180)) * 38 + 8)) : 0;
  const bottomPad =
    (showCatLabels ? Math.round(catAxisPx + 16 + extraRotPad) : 8) +
    (chart.catAxisTitle ? Math.round(catTitlePx + 10) : 0) +
    legendH;
  const plotTop = topPad + (dispUnitInfo.label ? 13 : 0);
  const plotW = Math.max(60, W - leftPad - rightPad);
  const plotH = Math.max(50, H - plotTop - bottomPad);

  const valToY = (v: number) => {
    const ratio = (v - minVal) / valRange;
    return chart.reverseValues ? plotTop + plotH * ratio : plotTop + plotH * (1 - ratio);
  };

  if (dispUnitInfo.label) {
    parts.push(
      `<text x="${leftPad - 4}" y="${(plotTop - 4).toFixed(
        1
      )}" text-anchor="end" font-size="${Math.max(8, valAxisPx - 1)}" font-style="italic" fill="${valAxisColor}">${esc(
        dispUnitInfo.label
      )}</text>`
    );
  }

  // Value Axis (Y-axis) Minor + Major Gridlines + Ticks
  if (showMinorGrid && minorGridAttrs) {
    const majorStep = ticks.length >= 2 ? ticks[1] - ticks[0] : valRange / 4;
    const minorStep =
      chart.valMinorUnit && chart.valMinorUnit > 0 ? chart.valMinorUnit : majorStep / 5;
    if (minorStep > 0) {
      let guard = 0;
      for (let mv = minVal + minorStep; mv < maxVal - minorStep * 0.1 && guard < 120; mv += minorStep, guard++) {
        const my = valToY(mv);
        parts.push(
          `<line x1="${leftPad}" y1="${my.toFixed(1)}" x2="${leftPad + plotW}" y2="${my.toFixed(
            1
          )}" ${minorGridAttrs}/>`
        );
      }
    }
  }
  ticks.forEach((tickVal, idx) => {
    const y = valToY(tickVal);
    if (showMajorGrid && majorGridAttrs) {
      parts.push(
        `<line x1="${leftPad}" y1="${y.toFixed(1)}" x2="${leftPad + plotW}" y2="${y.toFixed(
          1
        )}" ${majorGridAttrs}/>`
      );
    }
    if (showValAxis && valTickMark !== 'none' && valAxisLineAttrs) {
      const x1 = valTickMark === 'out' || valTickMark === 'cross' ? leftPad - 4 : leftPad;
      const x2 = valTickMark === 'in' || valTickMark === 'cross' ? leftPad + 4 : leftPad;
      parts.push(`<line x1="${x1.toFixed(1)}" y1="${y.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y.toFixed(1)}" ${valAxisLineAttrs}/>`);
    }
    if (showValLabels) {
      const isRight = chart.valTickLblPos === 'high';
      const tx = isRight ? leftPad + plotW + 6 : leftPad - 6;
      const anchor = isRight ? 'start' : 'end';
      parts.push(
        `<text x="${tx}" y="${(y + valAxisPx * 0.35).toFixed(1)}" text-anchor="${anchor}" font-size="${valAxisPx}"${valWeightAttr} fill="${valAxisColor}">${esc(
          formattedTicks[idx]
        )}</text>`
      );
    }
  });

  // Category Axis Gridlines (vertical) if enabled in Excel
  if ((showCatGrid || showCatMinorGrid) && catGridAttrs) {
    const groupW = plotW / count;
    for (let i = 0; i <= count; i++) {
      const gx = leftPad + i * groupW;
      parts.push(
        `<line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${(plotTop + plotH).toFixed(
          1
        )}" ${catGridAttrs}/>`
      );
    }
  }

  const zeroY = valToY(0);
  const mapColIdx = (i: number) => (chart.reverseCategories ? count - 1 - i : i);

  // Axis Lines (skip if `<a:noFill/>`)
  if (showValAxis && valAxisLineAttrs) {
    parts.push(
      `<line x1="${leftPad}" y1="${plotTop}" x2="${leftPad}" y2="${(plotTop + plotH).toFixed(
        1
      )}" ${valAxisLineAttrs}/>`
    );
  }
  if (showCatAxis && catAxisLineAttrs) {
    const catLineY = Math.max(plotTop, Math.min(plotTop + plotH, zeroY));
    parts.push(
      `<line x1="${leftPad}" y1="${catLineY.toFixed(1)}" x2="${leftPad + plotW}" y2="${catLineY.toFixed(
        1
      )}" ${catAxisLineAttrs}/>`
    );
  }

  if (chart.chartType === 'line' || chart.chartType === 'area' || chart.chartType === 'scatter') {
    series.forEach((s, sIdx) => {
      const color = s.color || EXCEL_PALETTE[sIdx % EXCEL_PALETTE.length];
      const pts: Array<[number, number]> = [];
      s.values.forEach((v, i) => {
        const dispIdx = mapColIdx(i);
        const x =
          count === 1
            ? leftPad + plotW / 2
            : leftPad + (dispIdx / (count - 1)) * plotW;
        const y = valToY(Number.isFinite(v) ? v : 0);
        pts.push([x, y]);
      });

      if (pts.length > 0) {
        const poly = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
        if (chart.chartType === 'area' && pts.length > 1) {
          const areaPts = `${pts[0][0].toFixed(1)},${zeroY.toFixed(1)} ${poly} ${pts[pts.length - 1][0].toFixed(
            1
          )},${zeroY.toFixed(1)}`;
          parts.push(`<polygon points="${areaPts}" fill="${color}" fill-opacity="0.22"/>`);
        }
        if (chart.chartType !== 'scatter') {
          parts.push(`<polyline points="${poly}" fill="none" stroke="${color}" stroke-width="2.2"/>`);
        }
        if (pts.length <= 40) {
          pts.forEach(([x, y]) => {
            parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="${color}"/>`);
          });
        }
      }
    });
  } else {
    // Column chart
    const groupW = plotW / count;
    const barGap = 2;
    const usableW = Math.max(4, groupW * 0.72);
    const barW = Math.max(2, (usableW - barGap * (series.length - 1)) / series.length);

    series.forEach((s, sIdx) => {
      const color = s.color || EXCEL_PALETTE[sIdx % EXCEL_PALETTE.length];
      s.values.forEach((v, i) => {
        const val = Number.isFinite(v) ? v : 0;
        const dispIdx = mapColIdx(i);
        const x = leftPad + dispIdx * groupW + (groupW - usableW) / 2 + sIdx * (barW + barGap);
        const yVal = valToY(val);
        const rectY = Math.min(yVal, zeroY);
        const rectH = Math.max(1, Math.abs(zeroY - yVal));
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${rectY.toFixed(1)}" width="${barW.toFixed(1)}" height="${rectH.toFixed(
            1
          )}" rx="1.5" fill="${color}"/>`
        );
      });
    });
  }

  // X-axis category labels & tick marks
  if (showCatAxis) {
    const minSlotW = catRot !== 0 ? Math.max(18, catAxisPx + 6) : Math.max(42, catAxisPx * 5);
    const labelStep = Math.max(1, Math.ceil(count / Math.max(2, Math.floor(plotW / minSlotW))));
    const baseAxisY = plotTop + plotH;

    for (let i = 0; i < count; i += labelStep) {
      const label = formattedCategories[i];
      const dispIdx = mapColIdx(i);
      const x =
        chart.chartType === 'line' || chart.chartType === 'area' || chart.chartType === 'scatter'
          ? count === 1
            ? leftPad + plotW / 2
            : leftPad + (dispIdx / (count - 1)) * plotW
          : leftPad + (dispIdx + 0.5) * (plotW / count);

      if (catTickMark !== 'none' && catAxisLineAttrs) {
        const y1 = catTickMark === 'in' || catTickMark === 'cross' ? baseAxisY - 4 : baseAxisY;
        const y2 = catTickMark === 'out' || catTickMark === 'cross' ? baseAxisY + 4 : baseAxisY;
        parts.push(`<line x1="${x.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x.toFixed(1)}" y2="${y2.toFixed(1)}" ${catAxisLineAttrs}/>`);
      }

      if (showCatLabels) {
        const ly = chart.catTickLblPos === 'high' ? plotTop - 5 : baseAxisY + catAxisPx + 5;
        if (catRot !== 0) {
          const anchor = catRot < 0 ? 'end' : 'start';
          parts.push(
            `<text x="${x.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" font-size="${catAxisPx}"${catWeightAttr} fill="${catAxisColor}" transform="rotate(${catRot.toFixed(
              1
            )} ${x.toFixed(1)} ${ly.toFixed(1)})">${esc(label.slice(0, 18))}</text>`
          );
        } else {
          parts.push(
            `<text x="${x.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-size="${catAxisPx}"${catWeightAttr} fill="${catAxisColor}">${esc(
              label.slice(0, 16)
            )}</text>`
          );
        }
      }
    }
  }

  // Axis Titles
  if (chart.catAxisTitle) {
    parts.push(
      `<text x="${leftPad + plotW / 2}" y="${(plotTop + plotH + catAxisPx + extraRotPad + catTitlePx + 8).toFixed(
        1
      )}" text-anchor="middle" font-size="${catTitlePx}" font-weight="600" fill="${catAxisColor}">${esc(
        chart.catAxisTitle
      )}</text>`
    );
  }
  if (chart.valAxisTitle) {
    const cy = plotTop + plotH / 2;
    parts.push(
      `<text x="14" y="${cy.toFixed(1)}" text-anchor="middle" font-size="${valTitlePx}" font-weight="600" fill="${valAxisColor}" transform="rotate(-90 14 ${cy.toFixed(
        1
      )})">${esc(chart.valAxisTitle)}</text>`
    );
  }

  // Bottom Legend
  if (showLegend) {
    const legY = H - 8;
    let curX = leftPad;
    series.slice(0, 6).forEach((s, sIdx) => {
      const color = s.color || EXCEL_PALETTE[sIdx % EXCEL_PALETTE.length];
      const lbl = s.name.slice(0, 16);
      parts.push(
        `<rect x="${curX}" y="${legY - 8}" width="10" height="8" rx="2" fill="${color}"/>`,
        `<text x="${curX + 14}" y="${legY}" font-size="${legendPx}" fill="#334155">${esc(lbl)}</text>`
      );
      curX += Math.min(130, 26 + lbl.length * (legendPx * 0.65));
    });
  }

  parts.push('</svg>');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(parts.join(''))}`;
}
