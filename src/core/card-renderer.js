// Pure Canvas High-DPI Card Renderer for Notion Code & Table Blocks (Zero External Dependencies)

const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for',
  'from', 'func', 'function', 'go', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match',
  'new', 'nil', 'None', 'null', 'package', 'private', 'pub', 'public', 'raise', 'return', 'self',
  'static', 'struct', 'super', 'switch', 'this', 'throw', 'true', 'True', 'False', 'try', 'type',
  'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'SELECT', 'FROM', 'WHERE', 'JOIN'
]);

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function wrapTextByWidth(ctx, text, maxWidth) {
  const str = String(text || '');
  if (!str) return [''];
  const lines = [];
  for (const rawLine of str.split('\n')) {
    if (ctx.measureText(rawLine).width <= maxWidth) {
      lines.push(rawLine);
      continue;
    }
    let current = '';
    for (const ch of rawLine) {
      if (current && ctx.measureText(current + ch).width > maxWidth) {
        lines.push(current);
        current = ch;
      } else {
        current += ch;
      }
    }
    lines.push(current);
  }
  return lines.length ? lines : [''];
}

function tokenizeCodeLine(line) {
  const tokens = [];
  // Lightweight tokenizer for comments, strings, numbers, identifiers, and punctuation
  const regex = /(\/\/.*$|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
  let lastIdx = 0;
  let m;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > lastIdx) {
      tokens.push({ text: line.slice(lastIdx, m.index), color: '#c9d1d9' });
    }
    const tok = m[0];
    let color = '#e6edf3';
    if (tok.startsWith('//') || tok.startsWith('#')) {
      color = '#8b949e';
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      color = '#a5d6ff';
    } else if (/^\d/.test(tok)) {
      color = '#79c0ff';
    } else if (CODE_KEYWORDS.has(tok)) {
      color = '#ff7b72';
    }
    tokens.push({ text: tok, color });
    lastIdx = m.index + tok.length;
  }
  if (lastIdx < line.length) {
    tokens.push({ text: line.slice(lastIdx), color: '#c9d1d9' });
  }
  return tokens;
}

export function renderCodeCardToDataUrl({ code = '', language = '', caption = '' }) {
  const dpr = 2;
  const width = 960;
  const outerPad = 28;
  const innerPadX = 24;
  const headerH = 44;
  const lineH = 24;
  const fontSize = 14;
  const monoFont = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  const uiFont = `600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');
  mctx.font = monoFont;

  const rawLines = String(code || '').replace(/\t/g, '  ').split('\n').slice(0, 65);
  const gutterW = Math.max(36, String(rawLines.length).length * 10 + 18);
  const maxCodeW = width - outerPad * 2 - innerPadX * 2 - gutterW;

  const wrappedRows = [];
  rawLines.forEach((rawLine, idx) => {
    const parts = wrapTextByWidth(mctx, rawLine, maxCodeW);
    parts.forEach((part, pIdx) => {
      wrappedRows.push({
        lineNo: pIdx === 0 ? String(idx + 1) : '',
        text: part
      });
    });
  });

  const maxVisibleRows = 75;
  const clipped = wrappedRows.length > maxVisibleRows;
  const visibleRows = wrappedRows.slice(0, maxVisibleRows);
  if (clipped) {
    visibleRows.push({ lineNo: '...', text: '// (代码过长已截断)' });
  }

  const captionH = caption ? 30 : 0;
  const cardH = headerH + visibleRows.length * lineH + 30;
  const height = outerPad * 2 + cardH + captionH;

  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // Subtle dark slate backdrop
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, '#0d1321');
  bgGrad.addColorStop(1, '#162033');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Card body
  const cardX = outerPad;
  const cardY = outerPad;
  const cardW = width - outerPad * 2;

  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 8;
  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 14);
  ctx.fillStyle = '#0d1117';
  ctx.fill();
  ctx.restore();

  drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 14);
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  // Header bar separator
  ctx.beginPath();
  ctx.moveTo(cardX, cardY + headerH);
  ctx.lineTo(cardX + cardW, cardY + headerH);
  ctx.strokeStyle = '#21262d';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Window dots
  const dotY = cardY + headerH / 2;
  const dotColors = ['#ff5f56', '#ffbd2e', '#27c93f'];
  dotColors.forEach((col, i) => {
    ctx.beginPath();
    ctx.arc(cardX + 22 + i * 18, dotY, 5.5, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();
  });

  // Language pill
  const langText = (language || 'code').toUpperCase();
  ctx.font = uiFont;
  const pillTextW = ctx.measureText(langText).width;
  const pillW = pillTextW + 18;
  const pillX = cardX + cardW - innerPadX - pillW;
  const pillY = cardY + 11;
  drawRoundedRect(ctx, pillX, pillY, pillW, 22, 6);
  ctx.fillStyle = '#1f2937';
  ctx.fill();
  ctx.fillStyle = '#79c0ff';
  ctx.textBaseline = 'middle';
  ctx.fillText(langText, pillX + 9, pillY + 11);

  // Code lines
  ctx.font = monoFont;
  ctx.textBaseline = 'top';
  const codeStartY = cardY + headerH + 14;
  visibleRows.forEach((row, idx) => {
    const y = codeStartY + idx * lineH;
    if (row.lineNo) {
      ctx.fillStyle = '#484f58';
      ctx.textAlign = 'right';
      ctx.fillText(row.lineNo, cardX + innerPadX + gutterW - 14, y);
      ctx.textAlign = 'left';
    }
    let cursorX = cardX + innerPadX + gutterW;
    const tokens = tokenizeCodeLine(row.text);
    for (const tok of tokens) {
      ctx.fillStyle = tok.color;
      ctx.fillText(tok.text, cursorX, y);
      cursorX += ctx.measureText(tok.text).width;
    }
  });

  // Optional caption
  if (caption) {
    ctx.font = `500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
    ctx.fillStyle = '#8b98ad';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(caption.slice(0, 80), width / 2, cardY + cardH + captionH / 2 + 4);
    ctx.textAlign = 'left';
  }

  return canvas.toDataURL('image/png');
}

export function renderTableCardToDataUrl({ rows = [] }) {
  if (!Array.isArray(rows) || !rows.length) return '';

  const dpr = 2;
  const width = 980;
  const outerPad = 26;
  const cellPadX = 14;
  const cellPadY = 11;
  const lineH = 21;
  const colCount = Math.max(...rows.map((r) => r.length), 1);
  const tableW = width - outerPad * 2;

  const headerFont = `700 14px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;
  const cellFont = `400 13.5px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif`;

  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d');

  // Compute proportional column widths based on max text width in each column
  const colNaturalWidths = new Array(colCount).fill(80);
  rows.forEach((row, rIdx) => {
    mctx.font = rIdx === 0 ? headerFont : cellFont;
    for (let c = 0; c < colCount; c++) {
      const txt = String(row[c] || '');
      const w = Math.min(340, mctx.measureText(txt).width + cellPadX * 2 + 8);
      if (w > colNaturalWidths[c]) colNaturalWidths[c] = w;
    }
  });
  const totalNatural = colNaturalWidths.reduce((a, b) => a + b, 0);
  const colWidths = colNaturalWidths.map((w) => Math.max(72, (w / totalNatural) * tableW));

  // Normalize rounding drift so sum === tableW
  const drift = tableW - colWidths.reduce((a, b) => a + b, 0);
  colWidths[colWidths.length - 1] += drift;

  // Wrap every cell and measure row heights
  const maxRows = 40;
  const limitedRows = rows.slice(0, maxRows);
  const layoutRows = limitedRows.map((row, rIdx) => {
    mctx.font = rIdx === 0 ? headerFont : cellFont;
    const wrappedCells = [];
    let maxLines = 1;
    for (let c = 0; c < colCount; c++) {
      const lines = wrapTextByWidth(mctx, row[c] || '', Math.max(40, colWidths[c] - cellPadX * 2));
      wrappedCells.push(lines);
      if (lines.length > maxLines) maxLines = lines.length;
    }
    return {
      isHeader: rIdx === 0,
      wrappedCells,
      height: maxLines * lineH + cellPadY * 2
    };
  });

  const tableH = layoutRows.reduce((sum, r) => sum + r.height, 0);
  const height = outerPad * 2 + tableH;

  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // Backdrop
  const bgGrad = ctx.createLinearGradient(0, 0, width, height);
  bgGrad.addColorStop(0, '#0c111b');
  bgGrad.addColorStop(1, '#141d2e');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, width, height);

  // Clip rounded table container
  ctx.save();
  drawRoundedRect(ctx, outerPad, outerPad, tableW, tableH, 12);
  ctx.fillStyle = '#0f141e';
  ctx.fill();
  ctx.clip();

  let curY = outerPad;
  layoutRows.forEach((row, rIdx) => {
    // Row background
    if (row.isHeader) {
      ctx.fillStyle = '#1b2638';
    } else if (rIdx % 2 === 1) {
      ctx.fillStyle = '#101622';
    } else {
      ctx.fillStyle = '#141b29';
    }
    ctx.fillRect(outerPad, curY, tableW, row.height);

    // Bottom horizontal border
    if (rIdx > 0) {
      ctx.beginPath();
      ctx.moveTo(outerPad, curY);
      ctx.lineTo(outerPad + tableW, curY);
      ctx.strokeStyle = '#253146';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Draw cells
    let curX = outerPad;
    ctx.font = row.isHeader ? headerFont : cellFont;
    ctx.fillStyle = row.isHeader ? '#f0f6fc' : '#d0d7e2';
    ctx.textBaseline = 'top';

    for (let c = 0; c < colCount; c++) {
      if (c > 0) {
        ctx.beginPath();
        ctx.moveTo(curX, curY);
        ctx.lineTo(curX, curY + row.height);
        ctx.strokeStyle = '#222d40';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      const lines = row.wrappedCells[c];
      lines.forEach((line, lIdx) => {
        ctx.fillText(line, curX + cellPadX, curY + cellPadY + lIdx * lineH);
      });
      curX += colWidths[c];
    }

    curY += row.height;
  });

  ctx.restore();

  // Outer crisp border
  drawRoundedRect(ctx, outerPad, outerPad, tableW, tableH, 12);
  ctx.strokeStyle = '#32415a';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  return canvas.toDataURL('image/png');
}
