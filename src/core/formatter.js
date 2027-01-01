// Document IR -> X Formatter (Thread / Single Post / X Articles)

const URL_REGEX = /https?:\/\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]+/gi;

function getCodePointWeight(cp) {
  if (
    (cp >= 0x1100 && cp <= 0x11ff) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf) || // CJK, Hiragana, Katakana, Bopomofo
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility
    (cp >= 0xfe10 && cp <= 0xfe6f) || // Vertical / Small forms
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000 // Emoji & Supplemental Ideographs
  ) {
    return 2;
  }
  return 1;
}

/**
 * Approximate X weighted character length:
 * - Any http(s) URL counts as 23 characters
 * - CJK / Fullwidth / Emoji counts as 2
 * - ASCII / Latin counts as 1
 */
export function countXWeightedLength(text) {
  if (!text) return 0;
  let total = 0;
  // Fast path: skip regex allocation when no URL protocol is present
  const body =
    text.includes('http://') || text.includes('https://') || text.includes('HTTP')
      ? text.replace(URL_REGEX, () => {
          total += 23;
          return '';
        })
      : text;

  for (let i = 0; i < body.length; i++) {
    const cp = body.codePointAt(i);
    if (cp > 0xffff) i += 1; // advance past surrogate pair
    total += getCodePointWeight(cp);
  }
  return total;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Insert spaces between CJK characters and ASCII alphanumerics without touching URLs.
 */
export function applyCjkSpacing(text) {
  if (!text) return '';
  const placeholders = [];
  const masked = String(text).replace(URL_REGEX, (m) => {
    const token = `\uE002U${placeholders.length}\uE003`;
    placeholders.push(m);
    return token;
  });

  const spaced = masked
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u4e00-\u9fff\u3400-\u4dbf])/g, '$1 $2');

  return spaced.replace(/\uE002U(\d+)\uE003/g, (_, idx) => placeholders[Number(idx)] || '');
}

export function richTextToPlain(runs, opts = {}) {
  if (!Array.isArray(runs)) return '';
  const raw = runs
    .map((r) => {
      const txt = r.text || '';
      if (r.link && /^https?:\/\//i.test(r.link) && !txt.includes(r.link)) {
        return `${txt} (${r.link})`;
      }
      return txt;
    })
    .join('');
  return opts.cjkSpacing ? applyCjkSpacing(raw) : raw;
}

export function richTextToHtml(runs, opts = {}) {
  if (!Array.isArray(runs)) return '';
  return runs
    .map((r) => {
      const textVal = opts.cjkSpacing && !r.code ? applyCjkSpacing(r.text || '') : (r.text || '');
      let out = escapeHtml(textVal).replace(/\n/g, '<br>');
      if (r.code) out = `<code>${out}</code>`;
      if (r.bold) out = `<strong>${out}</strong>`;
      if (r.italic) out = `<em>${out}</em>`;
      if (r.strike) out = `<s>${out}</s>`;
      if (r.link && /^https?:\/\//i.test(r.link)) {
        out = `<a href="${escapeHtml(r.link)}" target="_blank" rel="noopener noreferrer">${out}</a>`;
      }
      return out;
    })
    .join('');
}

function blockToPlainText(block, opts = {}) {
  const indent = block.depth > 0 ? '  '.repeat(Math.min(block.depth, 3)) : '';
  switch (block.type) {
    case 'heading': {
      const text = richTextToPlain(block.richText, opts).trim();
      if (!text) return '';
      if (opts.decorateHeadings !== false) {
        if (block.level === 1) return `【${text}】`;
        if (block.level === 2) return `▸ ${text}`;
        return `▪ ${text}`;
      }
      return text;
    }
    case 'paragraph':
      return `${indent}${richTextToPlain(block.richText, opts).trim()}`;
    case 'bulleted_list_item':
      return `${indent}• ${richTextToPlain(block.richText, opts).trim()}`;
    case 'numbered_list_item':
      return `${indent}${block.index || 1}. ${richTextToPlain(block.richText, opts).trim()}`;
    case 'to_do':
      return `${indent}${block.checked ? '[x]' : '[ ]'} ${richTextToPlain(block.richText, opts).trim()}`;
    case 'quote': {
      const text = richTextToPlain(block.richText, opts).trim();
      return text
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    }
    case 'callout': {
      const text = richTextToPlain(block.richText, opts).trim();
      const prefix = block.icon ? `${block.icon} ` : '[!] ';
      return `${prefix}${text}`;
    }
    case 'code': {
      const code = (block.code || '').trimEnd();
      const lang = block.language && block.language.toLowerCase() !== 'plain text' ? block.language : '';
      return lang ? `\`\`\`${lang}\n${code}\n\`\`\`` : `\`\`\`\n${code}\n\`\`\``;
    }
    case 'divider':
      return '———';
    case 'bookmark': {
      if (block.title && block.title !== block.url) {
        return `${block.title}\n${block.url}`;
      }
      return block.url || '';
    }
    case 'table': {
      if (!Array.isArray(block.rows) || !block.rows.length) return '';
      return block.rows.map((row) => row.join(' | ')).join('\n');
    }
    default:
      return '';
  }
}

function splitLineIntoSentences(line) {
  // Protect URLs so periods inside https://example.com/a.b never split a sentence
  const placeholders = [];
  const masked = line.replace(URL_REGEX, (m) => {
    const token = `\uE000URL${placeholders.length}\uE001`;
    placeholders.push(m);
    return token;
  });

  // Split on CJK sentence-ending punctuation or ASCII sentence-ending punctuation followed by whitespace/end
  const rawParts = masked.split(/(?<=[。！？；])|(?<=[.!?])(?=\s+|$)/g).filter(Boolean);
  return rawParts.map((part) =>
    part.replace(/\uE000URL(\d+)\uE001/g, (_, idx) => placeholders[Number(idx)] || '')
  );
}

function tokenizePreservingUrls(text) {
  const tokens = [];
  let lastIndex = 0;
  URL_REGEX.lastIndex = 0;
  let match;
  while ((match = URL_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      for (const ch of text.slice(lastIndex, match.index)) {
        tokens.push(ch);
      }
    }
    tokens.push(match[0]);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    for (const ch of text.slice(lastIndex)) {
      tokens.push(ch);
    }
  }
  return tokens;
}

function splitLongText(text, maxChars) {
  if (countXWeightedLength(text) <= maxChars) return [text];

  const chunks = [];
  // First split by newlines
  const lines = text.split('\n');
  let buffer = '';

  const flushBuffer = () => {
    if (buffer.trim()) {
      chunks.push(buffer.trim());
    }
    buffer = '';
  };

  for (const line of lines) {
    const candidate = buffer ? `${buffer}\n${line}` : line;
    if (countXWeightedLength(candidate) <= maxChars) {
      buffer = candidate;
      continue;
    }

    flushBuffer();

    if (countXWeightedLength(line) <= maxChars) {
      buffer = line;
      continue;
    }

    // Split a single overly long line by sentences without breaking URLs
    const sentences = splitLineIntoSentences(line);
    let sentBuf = '';
    for (const sent of sentences) {
      const nextSent = sentBuf ? `${sentBuf}${sent}` : sent;
      if (countXWeightedLength(nextSent) <= maxChars) {
        sentBuf = nextSent;
        continue;
      }

      if (sentBuf.trim()) {
        chunks.push(sentBuf.trim());
        sentBuf = '';
      }

      if (countXWeightedLength(sent) <= maxChars) {
        sentBuf = sent;
      } else {
        // O(n) hard split while keeping URLs atomic
        const tokens = tokenizePreservingUrls(sent);
        let piece = '';
        let pieceWeight = 0;
        for (const tok of tokens) {
          const tokWeight =
            tok.length > 7 && (tok.startsWith('http://') || tok.startsWith('https://'))
              ? 23
              : getCodePointWeight(tok.codePointAt(0));
          if (piece && pieceWeight + tokWeight > maxChars) {
            if (piece.trim()) chunks.push(piece.trim());
            piece = tok;
            pieceWeight = tokWeight;
          } else {
            piece += tok;
            pieceWeight += tokWeight;
          }
        }
        sentBuf = piece;
      }
    }
    if (sentBuf.trim()) {
      buffer = sentBuf;
    }
  }

  flushBuffer();
  return chunks.length ? chunks : [text];
}

export function formatToThread(doc, options = {}) {
  const {
    maxChars = 280,
    includeTitle = true,
    numbering = 'suffix', // 'none' | 'suffix' | 'prefix'
    includeSourceLink = false,
    includeImages = true,
    maxImagesPerTweet = 4,
    selectedImageIds = null,
    excludedBlockIds = null,
    renderedCardMap = null,
    hookPrefix = '',
    closingSuffix = '',
    cjkSpacing = false
  } = options;

  const allowedImgSet = selectedImageIds ? new Set(selectedImageIds) : null;
  const excludedSet = excludedBlockIds ? new Set(excludedBlockIds) : null;
  const numberingReserve = numbering === 'none' ? 0 : 9; // e.g. "\n\n12/12"
  const effectiveMax = Math.max(80, maxChars - numberingReserve);

  const tweets = [];
  let current = { text: '', images: [] };

  const pushCurrent = () => {
    if (current.text.trim() || current.images.length > 0) {
      tweets.push({
        text: current.text.trim(),
        images: current.images.slice()
      });
    }
    current = { text: '', images: [] };
  };

  const introPieces = [];
  if (hookPrefix && hookPrefix.trim()) introPieces.push(cjkSpacing ? applyCjkSpacing(hookPrefix.trim()) : hookPrefix.trim());
  if (includeTitle && doc.title) introPieces.push(cjkSpacing ? applyCjkSpacing(doc.title.trim()) : doc.title.trim());

  if (introPieces.length) {
    const introText = introPieces.join('\n\n');
    const titleParts = splitLongText(introText, effectiveMax);
    for (let i = 0; i < titleParts.length; i++) {
      if (i < titleParts.length - 1) {
        tweets.push({ text: titleParts[i], images: [] });
      } else {
        current.text = titleParts[i];
      }
    }
  }

  const isCompactListBlock = (t) =>
    t === 'bulleted_list_item' || t === 'numbered_list_item' || t === 'to_do';

  let prevType = includeTitle ? 'heading' : null;

  for (const block of doc.blocks || []) {
    if (excludedSet && excludedSet.has(block.id)) continue;

    // Support replacing table/code blocks with rendered high-DPI card PNGs
    const cardDataUrl = renderedCardMap && renderedCardMap[block.id];
    if (cardDataUrl && includeImages) {
      const imgObj = {
        id: `card-${block.id}`,
        url: cardDataUrl,
        caption: block.caption || ''
      };
      if (current.images.length >= maxImagesPerTweet) {
        pushCurrent();
      }
      current.images.push(imgObj);
      prevType = 'image';
      continue;
    }

    if (block.type === 'image') {
      if (!includeImages || !block.url) continue;
      if (allowedImgSet && !allowedImgSet.has(block.id)) continue;

      const imgObj = {
        id: block.id,
        url: block.url,
        caption: block.caption || ''
      };

      // Attach to current tweet if it has room
      if (current.images.length >= maxImagesPerTweet) {
        pushCurrent();
      }
      current.images.push(imgObj);
      if (block.caption && !current.text.includes(block.caption)) {
        const sep = current.text ? '\n\n' : '';
        const withCap = `${current.text}${sep}${block.caption}`;
        if (countXWeightedLength(withCap) <= effectiveMax) {
          current.text = withCap;
        }
      }
      prevType = 'image';
      continue;
    }

    const plain = blockToPlainText(block, { decorateHeadings: true, cjkSpacing });
    if (!plain) continue;

    // Start a fresh tweet on major H1 heading if current tweet already has substantial content
    if (block.type === 'heading' && block.level === 1 && current.text.trim() && countXWeightedLength(current.text) > effectiveMax * 0.45) {
      pushCurrent();
    }

    const separator =
      !current.text
        ? ''
        : isCompactListBlock(block.type) && isCompactListBlock(prevType)
        ? '\n'
        : '\n\n';

    const combined = `${current.text}${separator}${plain}`;
    if (countXWeightedLength(combined) <= effectiveMax) {
      current.text = combined;
    } else {
      if (current.text.trim() || current.images.length > 0) {
        pushCurrent();
      }
      const parts = splitLongText(plain, effectiveMax);
      for (let i = 0; i < parts.length; i++) {
        if (i < parts.length - 1) {
          tweets.push({ text: parts[i], images: [] });
        } else {
          current.text = parts[i];
        }
      }
    }
    prevType = block.type;
  }

  pushCurrent();

  // Optionally append source URL and custom closing CTA/hashtags
  const tailLines = [];
  if (includeSourceLink && doc.sourceUrl) tailLines.push(`原文链接：${doc.sourceUrl}`);
  if (closingSuffix && closingSuffix.trim()) tailLines.push(closingSuffix.trim());

  if (tailLines.length) {
    const suffix = tailLines.join('\n\n');
    if (tweets.length > 0) {
      const last = tweets[tweets.length - 1];
      const merged = last.text ? `${last.text}\n\n${suffix}` : suffix;
      if (countXWeightedLength(merged) <= effectiveMax) {
        last.text = merged;
      } else {
        for (const piece of splitLongText(suffix, effectiveMax)) {
          tweets.push({ text: piece, images: [] });
        }
      }
    } else {
      for (const piece of splitLongText(suffix, effectiveMax)) {
        tweets.push({ text: piece, images: [] });
      }
    }
  }

  // Apply numbering if more than 1 tweet
  const total = tweets.length;
  return tweets.map((t, idx) => {
    let text = t.text;
    if (total > 1 && numbering !== 'none') {
      const tag = `${idx + 1}/${total}`;
      if (numbering === 'prefix') {
        text = text ? `${tag}\n${text}` : tag;
      } else {
        text = text ? `${text}\n\n${tag}` : tag;
      }
    }
    return {
      id: `tweet-${idx}`,
      text,
      images: t.images,
      charCount: countXWeightedLength(text)
    };
  });
}

export function formatToSinglePost(doc, options = {}) {
  const {
    includeTitle = true,
    includeSourceLink = false,
    includeImages = true,
    maxImages = 4,
    selectedImageIds = null,
    excludedBlockIds = null,
    renderedCardMap = null,
    hookPrefix = '',
    closingSuffix = '',
    cjkSpacing = false
  } = options;

  const allowedImgSet = selectedImageIds ? new Set(selectedImageIds) : null;
  const excludedSet = excludedBlockIds ? new Set(excludedBlockIds) : null;
  const parts = [];
  const images = [];

  if (hookPrefix && hookPrefix.trim()) {
    parts.push(cjkSpacing ? applyCjkSpacing(hookPrefix.trim()) : hookPrefix.trim());
  }
  if (includeTitle && doc.title) {
    parts.push(cjkSpacing ? applyCjkSpacing(doc.title.trim()) : doc.title.trim());
  }

  let prevList = false;
  for (const block of doc.blocks || []) {
    if (excludedSet && excludedSet.has(block.id)) continue;

    const cardDataUrl = renderedCardMap && renderedCardMap[block.id];
    if (cardDataUrl && includeImages) {
      if (images.length < maxImages) {
        images.push({ id: `card-${block.id}`, url: cardDataUrl, caption: block.caption || '' });
      }
      continue;
    }

    if (block.type === 'image') {
      if (includeImages && block.url && (!allowedImgSet || allowedImgSet.has(block.id))) {
        if (images.length < maxImages) {
          images.push({ id: block.id, url: block.url, caption: block.caption || '' });
        }
      }
      continue;
    }

    const plain = blockToPlainText(block, { decorateHeadings: true, cjkSpacing });
    if (!plain) continue;

    const isList =
      block.type === 'bulleted_list_item' ||
      block.type === 'numbered_list_item' ||
      block.type === 'to_do';

    if (parts.length > 0 && isList && prevList) {
      parts[parts.length - 1] += `\n${plain}`;
    } else {
      parts.push(plain);
    }
    prevList = isList;
  }

  if (includeSourceLink && doc.sourceUrl) {
    parts.push(`原文链接：${doc.sourceUrl}`);
  }
  if (closingSuffix && closingSuffix.trim()) {
    parts.push(closingSuffix.trim());
  }

  const text = parts.join('\n\n').trim();
  return {
    text,
    images,
    charCount: countXWeightedLength(text)
  };
}

export function renumberThreadTweets(tweets, numbering = 'suffix') {
  if (!Array.isArray(tweets)) return [];
  const total = tweets.length;
  return tweets.map((t, idx) => {
    let text = String(t.text || '');
    // Strip existing prefix or suffix numbering markers before re-applying
    text = text
      .replace(/^\d+\/\d+\s*\n+/, '')
      .replace(/\n+\d+\/\d+\s*$/, '')
      .trim();

    if (total > 1 && numbering !== 'none') {
      const tag = `${idx + 1}/${total}`;
      if (numbering === 'prefix') {
        text = text ? `${tag}\n${text}` : tag;
      } else {
        text = text ? `${text}\n\n${tag}` : tag;
      }
    }

    return {
      ...t,
      text,
      charCount: countXWeightedLength(text)
    };
  });
}

export function formatToXArticle(doc, options = {}) {
  const {
    includeSourceLink = false,
    includeImages = true,
    normalizeHeadings = true,
    coverMode = 'notion', // 'notion' | 'first-image' | 'none'
    selectedImageIds = null,
    excludedBlockIds = null,
    renderedCardMap = null,
    cjkSpacing = false
  } = options;
  const rtOpts = { cjkSpacing };

  const allowedImgSet = selectedImageIds ? new Set(selectedImageIds) : null;
  const excludedSet = excludedBlockIds ? new Set(excludedBlockIds) : null;
  const segments = [];
  const fullHtmlParts = [];
  const fullPlainParts = [];

  // Determine effective cover URL based on user's coverMode
  let resolvedCoverUrl = '';
  let coverUsedImageId = null;
  if (coverMode === 'notion') {
    resolvedCoverUrl = doc.coverUrl || '';
  } else if (coverMode === 'first-image') {
    const firstSelectedImg = (doc.blocks || []).find(
      (b) =>
        b.type === 'image' &&
        b.url &&
        (!excludedSet || !excludedSet.has(b.id)) &&
        (!allowedImgSet || allowedImgSet.has(b.id))
    );
    if (firstSelectedImg) {
      resolvedCoverUrl = firstSelectedImg.url;
      coverUsedImageId = firstSelectedImg.id;
    } else if (doc.coverUrl) {
      resolvedCoverUrl = doc.coverUrl;
    }
  }

  // Detect the highest heading level actually used in active body blocks
  const headingLevels = (doc.blocks || [])
    .filter((b) => (!excludedSet || !excludedSet.has(b.id)) && b.type === 'heading' && typeof b.level === 'number')
    .map((b) => b.level);
  const minHeadingLevel = headingLevels.length ? Math.min(...headingLevels) : 1;

  let htmlBuf = [];
  let plainBuf = [];
  let openListTag = null;

  const closeList = () => {
    if (openListTag) {
      htmlBuf.push(`</${openListTag}>`);
      fullHtmlParts.push(`</${openListTag}>`);
      openListTag = null;
    }
  };

  const flushTextSegment = () => {
    closeList();
    if (htmlBuf.length > 0) {
      segments.push({
        type: 'html',
        html: htmlBuf.join('\n'),
        plain: plainBuf.join('\n\n')
      });
      htmlBuf = [];
      plainBuf = [];
    }
  };

  for (const block of doc.blocks || []) {
    if (excludedSet && excludedSet.has(block.id)) continue;

    const cardDataUrl = renderedCardMap && renderedCardMap[block.id];
    if (cardDataUrl && includeImages) {
      flushTextSegment();
      segments.push({
        type: 'image',
        id: `card-${block.id}`,
        url: cardDataUrl,
        caption: block.caption || ''
      });
      const captionHtml = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : '';
      fullHtmlParts.push(`<figure><img src="${escapeHtml(cardDataUrl)}" alt="${escapeHtml(block.caption || '')}" />${captionHtml}</figure>`);
      continue;
    }

    if (block.type === 'image') {
      if (!includeImages || !block.url) continue;
      if (allowedImgSet && !allowedImgSet.has(block.id)) continue;

      flushTextSegment();
      segments.push({
        type: 'image',
        id: block.id,
        url: block.url,
        caption: block.caption || ''
      });
      const captionHtml = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : '';
      fullHtmlParts.push(`<figure><img src="${escapeHtml(block.url)}" alt="${escapeHtml(block.caption || '')}" />${captionHtml}</figure>`);
      if (block.caption) {
        fullPlainParts.push(`[图片: ${block.caption}]`);
      }
      continue;
    }

    if (block.type === 'heading') {
      const plain = richTextToPlain(block.richText, rtOpts).trim();
      if (!plain) continue;

      flushTextSegment();

      // Normalize Notion heading levels to X Articles Heading (level 1 -> h2) and Subheading (level 2 -> h3)
      const normLevel = normalizeHeadings
        ? Math.min(2, Math.max(1, block.level - minHeadingLevel + 1))
        : (block.level === 1 ? 1 : 2);
      const tag = normLevel === 1 ? 'h2' : 'h3';

      // Strip redundant outer bold on headings so X Articles applies clean native heading typography
      const cleanedRuns = (block.richText || []).map((r) => ({ ...r, bold: false }));
      const innerHtml = richTextToHtml(cleanedRuns, rtOpts);
      const headingHtml = `<${tag}>${innerHtml}</${tag}>`;

      segments.push({
        type: 'heading',
        level: normLevel, // 1 = Heading (main section), 2 = Subheading
        originalLevel: block.level,
        text: plain,
        html: headingHtml,
        h1Html: `<h1>${innerHtml}</h1>`,
        h2Html: `<h2>${innerHtml}</h2>`,
        h3Html: `<h3>${innerHtml}</h3>`
      });
      fullHtmlParts.push(headingHtml);
      fullPlainParts.push(plain);
      continue;
    }

    if (block.type === 'bulleted_list_item' || block.type === 'numbered_list_item') {
      const targetTag = block.type === 'bulleted_list_item' ? 'ul' : 'ol';
      if (openListTag && openListTag !== targetTag) {
        closeList();
      }
      if (!openListTag) {
        openListTag = targetTag;
        htmlBuf.push(`<${targetTag}>`);
        fullHtmlParts.push(`<${targetTag}>`);
      }
      const liHtml = `<li>${richTextToHtml(block.richText, rtOpts)}</li>`;
      htmlBuf.push(liHtml);
      fullHtmlParts.push(liHtml);
      const plain = blockToPlainText(block, { decorateHeadings: false, cjkSpacing });
      plainBuf.push(plain);
      fullPlainParts.push(plain);
      continue;
    }

    closeList();

    let blockHtml = '';
    let blockPlain = '';

    switch (block.type) {
      case 'paragraph': {
        blockHtml = `<p>${richTextToHtml(block.richText, rtOpts)}</p>`;
        blockPlain = richTextToPlain(block.richText, rtOpts).trim();
        break;
      }
      case 'to_do': {
        const mark = block.checked ? '[x]' : '[ ]';
        blockHtml = `<p>${mark} ${richTextToHtml(block.richText, rtOpts)}</p>`;
        blockPlain = `${mark} ${richTextToPlain(block.richText, rtOpts).trim()}`;
        break;
      }
      case 'quote':
      case 'callout': {
        blockHtml = `<blockquote><p>${richTextToHtml(block.richText, rtOpts)}</p></blockquote>`;
        blockPlain = `> ${richTextToPlain(block.richText, rtOpts).trim()}`;
        break;
      }
      case 'code': {
        const code = (block.code || '').trimEnd();
        blockHtml = `<pre><code>${escapeHtml(code)}</code></pre>`;
        blockPlain = `\`\`\`\n${code}\n\`\`\``;
        break;
      }
      case 'divider': {
        blockHtml = `<p>———</p>`;
        blockPlain = '———';
        break;
      }
      case 'bookmark': {
        const label = escapeHtml(block.title || block.url);
        const href = escapeHtml(block.url);
        blockHtml = `<p><a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a></p>`;
        blockPlain = `${block.title || ''}\n${block.url}`.trim();
        break;
      }
      case 'table': {
        if (Array.isArray(block.rows) && block.rows.length) {
          const textLines = block.rows.map((r) => r.join(' | '));
          blockHtml = `<pre><code>${escapeHtml(textLines.join('\n'))}</code></pre>`;
          blockPlain = textLines.join('\n');
        }
        break;
      }
      default:
        break;
    }

    if (blockHtml) {
      htmlBuf.push(blockHtml);
      fullHtmlParts.push(blockHtml);
      if (blockPlain) {
        plainBuf.push(blockPlain);
        fullPlainParts.push(blockPlain);
      }
    }
  }

  if (includeSourceLink && doc.sourceUrl) {
    closeList();
    const href = escapeHtml(doc.sourceUrl);
    const linkHtml = `<p>原文链接：<a href="${href}" target="_blank" rel="noopener noreferrer">${href}</a></p>`;
    htmlBuf.push(linkHtml);
    fullHtmlParts.push(linkHtml);
    plainBuf.push(`原文链接：${doc.sourceUrl}`);
    fullPlainParts.push(`原文链接：${doc.sourceUrl}`);
  }

  flushTextSegment();

  const finalTitle = doc.title
    ? (cjkSpacing ? applyCjkSpacing(doc.title.trim()) : doc.title.trim())
    : '未命名文章';

  return {
    title: finalTitle,
    coverUrl: resolvedCoverUrl,
    coverUsedImageId,
    minHeadingLevel,
    segments,
    fullHtml: fullHtmlParts.join('\n'),
    fullPlain: fullPlainParts.join('\n\n'),
    wordCount: countXWeightedLength(fullPlainParts.join('\n\n'))
  };
}

function richTextToMarkdown(runs) {
  if (!Array.isArray(runs)) return '';
  return runs
    .map((r) => {
      let out = r.text || '';
      if (r.code) out = `\`${out}\``;
      if (r.bold) out = `**${out}**`;
      if (r.italic) out = `*${out}*`;
      if (r.strike) out = `~~${out}~~`;
      if (r.link && /^https?:\/\//i.test(r.link)) {
        out = `[${out}](${r.link})`;
      }
      return out;
    })
    .join('');
}

export function formatToMarkdown(doc, options = {}) {
  const {
    includeSourceLink = true,
    includeImages = true,
    selectedImageIds = null,
    excludedBlockIds = null
  } = options;

  const allowedImgSet = selectedImageIds ? new Set(selectedImageIds) : null;
  const excludedSet = excludedBlockIds ? new Set(excludedBlockIds) : null;
  const lines = [];

  if (doc.title) {
    lines.push(`# ${doc.title.trim()}`);
  }
  if (doc.coverUrl && includeImages) {
    lines.push(`![cover](${doc.coverUrl})`);
  }

  for (const block of doc.blocks || []) {
    if (excludedSet && excludedSet.has(block.id)) continue;
    const indent = block.depth > 0 ? '  '.repeat(Math.min(block.depth, 3)) : '';

    switch (block.type) {
      case 'heading': {
        const prefix = '#'.repeat(Math.min(6, Math.max(2, (block.level || 2) + 1)));
        lines.push(`${prefix} ${richTextToMarkdown(block.richText).trim()}`);
        break;
      }
      case 'paragraph':
        lines.push(`${indent}${richTextToMarkdown(block.richText).trim()}`);
        break;
      case 'bulleted_list_item':
        lines.push(`${indent}- ${richTextToMarkdown(block.richText).trim()}`);
        break;
      case 'numbered_list_item':
        lines.push(`${indent}${block.index || 1}. ${richTextToMarkdown(block.richText).trim()}`);
        break;
      case 'to_do':
        lines.push(`${indent}- [${block.checked ? 'x' : ' '}] ${richTextToMarkdown(block.richText).trim()}`);
        break;
      case 'quote':
      case 'callout':
        lines.push(
          richTextToMarkdown(block.richText)
            .trim()
            .split('\n')
            .map((l) => `> ${l}`)
            .join('\n')
        );
        break;
      case 'code': {
        const lang = block.language && block.language.toLowerCase() !== 'plain text' ? block.language : '';
        lines.push(`\`\`\`${lang}\n${(block.code || '').trimEnd()}\n\`\`\``);
        break;
      }
      case 'divider':
        lines.push('---');
        break;
      case 'image':
        if (includeImages && block.url && (!allowedImgSet || allowedImgSet.has(block.id))) {
          lines.push(`![${block.caption || ''}](${block.url})`);
        }
        break;
      case 'bookmark':
        lines.push(`[${block.title || block.url}](${block.url})`);
        break;
      case 'table':
        if (Array.isArray(block.rows) && block.rows.length) {
          const cols = Math.max(...block.rows.map((r) => r.length));
          const header = block.rows[0].map((c) => String(c || '').replace(/\|/g, '\\|'));
          while (header.length < cols) header.push('');
          const sep = new Array(cols).fill('---');
          const bodyRows = block.rows.slice(1).map((r) => {
            const cells = r.map((c) => String(c || '').replace(/\|/g, '\\|'));
            while (cells.length < cols) cells.push('');
            return `| ${cells.join(' | ')} |`;
          });
          lines.push([`| ${header.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...bodyRows].join('\n'));
        }
        break;
      default:
        break;
    }
  }

  if (includeSourceLink && doc.sourceUrl) {
    lines.push(`---\n原文链接：${doc.sourceUrl}`);
  }

  return lines.filter(Boolean).join('\n\n') + '\n';
}
