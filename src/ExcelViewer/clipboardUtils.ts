import type { MergeInfo } from './DataGrid';

function extractCellText(cellVal: any): string {
  if (cellVal === null || cellVal === undefined) return '';
  if (typeof cellVal === 'string' || typeof cellVal === 'number' || typeof cellVal === 'boolean') {
    return String(cellVal);
  }
  if (typeof cellVal === 'object' && 'name' in cellVal) {
    return extractCellText(cellVal.name);
  }
  return '';
}

function escapeTsv(val: string): string {
  if (val.includes('\t') || val.includes('\n') || val.includes('\r') || val.includes('"')) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

function escapeHtml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\n/g, '<br/>');
}

export const generateClipboardData = (
  data: any[][],
  rowsToCopy: number[],
  colsToCopy: number[],
  merges: MergeInfo[],
  getCellContent?: (r: number, c: number) => any
): { text: string; html: string } => {
  let text = '';
  let html = '<table>\n';

  const skipMap = new Set<string>();
  const selMinRow = Math.min(...rowsToCopy);
  const selMaxRow = Math.max(...rowsToCopy);
  const selMinCol = Math.min(...colsToCopy);
  const selMaxCol = Math.max(...colsToCopy);

  const activeMerges = new Map<string, { rowspan: number; colspan: number }>();

  for (const merge of merges) {
    const mTop = merge.row;
    const mBottom = merge.row + merge.rowspan - 1;
    const mLeft = merge.col;
    const mRight = merge.col + merge.colspan - 1;

    if (mBottom < selMinRow || mTop > selMaxRow || mRight < selMinCol || mLeft > selMaxCol) {
      continue;
    }

    let anchorRow = -1;
    let anchorCol = -1;

    for (const r of rowsToCopy) {
      if (r >= mTop && r <= mBottom) {
        anchorRow = r;
        break;
      }
    }
    for (const c of colsToCopy) {
      if (c >= mLeft && c <= mRight) {
        anchorCol = c;
        break;
      }
    }

    if (anchorRow !== -1 && anchorCol !== -1) {
      let countRows = 0;
      for (const r of rowsToCopy) {
        if (r >= anchorRow && r <= mBottom) countRows++;
      }
      let countCols = 0;
      for (const c of colsToCopy) {
        if (c >= anchorCol && c <= mRight) countCols++;
      }

      if (countRows > 1 || countCols > 1) {
        activeMerges.set(`${anchorRow},${anchorCol}`, {
          rowspan: countRows,
          colspan: countCols,
        });

        for (const r of rowsToCopy) {
          if (r >= anchorRow && r <= mBottom) {
            for (const c of colsToCopy) {
              if (c >= anchorCol && c <= mRight) {
                if (r !== anchorRow || c !== anchorCol) {
                  skipMap.add(`${r},${c}`);
                }
              }
            }
          }
        }
      }
    }
  }

  for (let i = 0; i < rowsToCopy.length; i++) {
    const r = rowsToCopy[i];
    const rowArr: string[] = [];
    html += '  <tr>\n';

    for (let j = 0; j < colsToCopy.length; j++) {
      const c = colsToCopy[j];

      let strVal = '';
      if (!skipMap.has(`${r},${c}`)) {
        const cellVal = getCellContent ? getCellContent(r, c) : data[r]?.[c];
        strVal = extractCellText(cellVal);
      }
      rowArr.push(escapeTsv(strVal));

      if (!skipMap.has(`${r},${c}`)) {
        const merge = activeMerges.get(`${r},${c}`);
        let tdTag = '    <td';
        if (merge) {
          if (merge.rowspan > 1) tdTag += ` rowspan="${merge.rowspan}"`;
          if (merge.colspan > 1) tdTag += ` colspan="${merge.colspan}"`;
        }
        tdTag += '>';
        html += `${tdTag}${escapeHtml(strVal)}</td>\n`;
      }
    }

    text += rowArr.join('\t') + (i < rowsToCopy.length - 1 ? '\n' : '');
    html += '  </tr>\n';
  }

  html += '</table>';
  return { text, html };
};
