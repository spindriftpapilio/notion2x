// Notion Public Page API Parser (MV3 Service Worker compatible)

const UUID_REGEX = /([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})/i;
const HEX32_REGEX = /([0-9a-f]{32})/i;

export function formatUuid(id) {
  if (!id) return null;
  const clean = String(id).replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) return null;
  return `${clean.slice(0, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}-${clean.slice(16, 20)}-${clean.slice(20)}`;
}

export function extractPageIdFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    // Check query params like ?p=xxxx (peek page in database)
    const pParam = url.searchParams.get('p');
    if (pParam) {
      const fromP = formatUuid(pParam);
      if (fromP) return fromP;
    }

    // Check pathname segments from right to left
    const pathParts = url.pathname.split('/').filter(Boolean).reverse();
    for (const part of pathParts) {
      // Often ends with -<32hex>
      const tailMatch = part.match(/([0-9a-f]{32})$/i);
      if (tailMatch) return formatUuid(tailMatch[1]);
      const uuidMatch = part.match(UUID_REGEX);
      if (uuidMatch) return formatUuid(uuidMatch[0]);
    }

    // Check hash
    if (url.hash) {
      const hashMatch = url.hash.match(UUID_REGEX) || url.hash.match(HEX32_REGEX);
      if (hashMatch) return formatUuid(hashMatch[0]);
    }
  } catch {
    const direct = formatUuid(rawUrl);
    if (direct) return direct;
  }
  return null;
}

function unwrapRecord(entry) {
  if (!entry) return null;
  // Notion V2 API sometimes nests { value: { value: { id, type, ... }, role } }
  if (entry.value && entry.value.value && typeof entry.value.value === 'object' && entry.value.value.id) {
    return entry.value.value;
  }
  if (entry.value && typeof entry.value === 'object' && entry.value.id) {
    return entry.value;
  }
  if (entry.id && entry.type) {
    return entry;
  }
  return null;
}

const FETCH_TIMEOUT_MS = 12000;
const MAX_NOTION_RESPONSE_BYTES = 15 * 1024 * 1024; // 15MB safety cap against memory exhaustion

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    if (res.url && !res.url.startsWith('https://')) {
      throw new Error('拒绝非 HTTPS 重定向响应');
    }
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_NOTION_RESPONSE_BYTES) {
      throw new Error('页面响应体积超过 15MB 安全上限');
    }
    return res;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}秒）：${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function readSafeText(res) {
  const txt = await res.text();
  if (txt.length > MAX_NOTION_RESPONSE_BYTES) {
    throw new Error('页面响应体积超过 15MB 安全上限');
  }
  return txt;
}

async function postNotionJson(endpoint, body) {
  const res = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(body),
    credentials: 'omit'
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${endpoint}: ${text.slice(0, 180)}`);
  }
  return res.json();
}

async function resolvePageIdAndOrigin(rawUrl) {
  const parsed = new URL(rawUrl);
  const origin = parsed.origin;
  let pageId = extractPageIdFromUrl(rawUrl);

  // If URL has no 32-hex ID (e.g. root of *.notion.site or custom slug/domain), inspect public endpoint or HTML
  if (!pageId) {
    const pathnameTrimmed = parsed.pathname.replace(/^\/+|\/+$/g, '');
    // Only query space root via blockId:'' when URL actually points to the site root
    if (!pathnameTrimmed && (parsed.hostname.endsWith('.notion.site') || parsed.hostname.endsWith('notion.so'))) {
      try {
        const spaceDomain = parsed.hostname.replace(/\.notion\.site$/i, '');
        const data = await postNotionJson(`${origin}/api/v3/getPublicPageData`, {
          type: 'block-space',
          name: 'page',
          blockId: '',
          spaceDomain,
          requestedOnPublicDomain: true,
          showMoveTo: false,
          saveParent: false,
          shouldDuplicate: false,
          projectManagementLaunch: false,
          configureOpenInDesktopApp: false,
          mobileData: { isPush: false }
        });
        if (data?.blockId) {
          pageId = formatUuid(data.blockId);
        }
      } catch {
        // Fallback to HTML inspection below
      }
    }
  }

  if (!pageId) {
    const htmlRes = await fetchWithTimeout(rawUrl, { credentials: 'omit' });
    if (htmlRes.ok) {
      const html = await readSafeText(htmlRes);
      // Look for canonical/og:url or Notion block IDs embedded in SSR/HTML
      const patterns = [
        /"pageId"\s*:\s*"([0-9a-f-]{32,36})"/i,
        /"blockId"\s*:\s*"([0-9a-f-]{32,36})"/i,
        /data-block-id="([0-9a-f-]{32,36})"/i,
        /property="og:url"\s+content="[^"]*?([0-9a-f]{32})/i,
        /notion\.so\/(?:[^/"'\s]+\/)*[^/"'\s]*?([0-9a-f]{32})/i
      ];
      for (const re of patterns) {
        const m = html.match(re);
        if (m && m[1]) {
          pageId = formatUuid(m[1]);
          if (pageId) break;
        }
      }
    }
  }

  const apiOrigin =
    parsed.hostname.endsWith('.notion.site') || parsed.hostname.endsWith('notion.so')
      ? origin
      : 'https://www.notion.so';

  return { pageId, apiOrigin, originalOrigin: origin };
}

async function fetchAllChunks(apiOrigin, pageId) {
  const blockMap = {};
  const originsToTry = [apiOrigin];
  if (apiOrigin !== 'https://www.notion.so') {
    originsToTry.push('https://www.notion.so');
  }

  const strategies = [];
  for (const orig of originsToTry) {
    strategies.push({
      url: `${orig}/api/v3/loadCachedPageChunkV2`,
      makeBody: (cursor, chunkNumber) => ({
        page: { id: pageId },
        limit: 100,
        cursor: cursor || { stack: [] },
        chunkNumber,
        verticalColumns: false
      })
    });
    strategies.push({
      url: `${orig}/api/v3/loadPageChunk`,
      makeBody: (cursor, chunkNumber) => ({
        pageId,
        limit: 100,
        cursor: cursor || { stack: [] },
        chunkNumber,
        verticalColumns: false
      })
    });
  }

  let activeStrategy = null;
  let firstData = null;
  let lastError = null;

  for (const strategy of strategies) {
    try {
      const data = await postNotionJson(strategy.url, strategy.makeBody({ stack: [] }, 0));
      const blocks = data?.recordMap?.block;
      if (blocks && Object.keys(blocks).length > 0) {
        activeStrategy = strategy;
        firstData = data;
        break;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (!activeStrategy || !firstData) {
    throw new Error(
      `无法通过 Notion API 读取页面数据（请确认页面已开启公开发布）。${lastError ? lastError.message : ''}`
    );
  }

  const mergeBlocks = (recordMap) => {
    const blocks = recordMap?.block || {};
    for (const [id, entry] of Object.entries(blocks)) {
      const unwrapped = unwrapRecord(entry);
      if (unwrapped) {
        blockMap[id] = unwrapped;
      }
    }
  };

  mergeBlocks(firstData.recordMap);

  let cursor = firstData.cursor;
  let chunkNumber = 1;
  while (cursor && Array.isArray(cursor.stack) && cursor.stack.length > 0 && chunkNumber < 25) {
    try {
      const nextData = await postNotionJson(
        activeStrategy.url,
        activeStrategy.makeBody(cursor, chunkNumber)
      );
      mergeBlocks(nextData.recordMap);
      cursor = nextData.cursor;
      chunkNumber += 1;
    } catch {
      break;
    }
  }

  // Resolve missing nested child blocks iteratively (handles deep synced_block, tables, columns, toggles)
  const attemptedIds = new Set();
  for (let round = 0; round < 3; round++) {
    const missingIds = new Set();
    const collectMissing = (id, visited = new Set()) => {
      if (!id || visited.has(id)) return;
      visited.add(id);
      const blk = blockMap[id];
      if (!blk) {
        if (!attemptedIds.has(id)) missingIds.add(id);
        return;
      }
      if (Array.isArray(blk.content)) {
        for (const childId of blk.content) {
          collectMissing(childId, visited);
        }
      }
      const syncedId = blk.format?.transclusion_reference_pointer?.id;
      if (syncedId) {
        collectMissing(syncedId, visited);
      }
    };
    collectMissing(pageId);

    if (missingIds.size === 0) break;

    const ids = Array.from(missingIds);
    ids.forEach((id) => attemptedIds.add(id));
    const batches = [];
    for (let i = 0; i < ids.length; i += 50) {
      batches.push(ids.slice(i, i + 50));
    }

    // Fetch missing block batches concurrently (up to 3 in parallel)
    let cursorIdx = 0;
    const workers = Array.from({ length: Math.min(3, batches.length) }, async () => {
      while (cursorIdx < batches.length) {
        const batch = batches[cursorIdx++];
        try {
          const syncRes = await postNotionJson(`${apiOrigin}/api/v3/syncRecordValues`, {
            requests: batch.map((id) => ({
              pointer: { table: 'block', id },
              version: -1
            }))
          });
          mergeBlocks(syncRes.recordMap);
        } catch {
          // Ignore non-critical missing child fetch failures
        }
      }
    });
    await Promise.all(workers);
  }

  return blockMap;
}

async function resolveSignedImageUrls(apiOrigin, imageRequests) {
  const signedMap = new Map();
  if (!imageRequests.length) return signedMap;

  // Filter items that need Notion signed URL resolution (attachment: or private S3)
  const needsSigning = imageRequests.filter(
    (item) =>
      item.rawUrl.startsWith('attachment:') ||
      item.rawUrl.includes('prod-files-secure.s3') ||
      item.rawUrl.includes('s3.us-west-2.amazonaws.com') ||
      item.rawUrl.includes('s3-us-west-2.amazonaws.com')
  );

  if (needsSigning.length > 0) {
    const endpoints = [`${apiOrigin}/api/v3/getSignedFileUrls`];
    if (apiOrigin !== 'https://www.notion.so') {
      endpoints.push('https://www.notion.so/api/v3/getSignedFileUrls');
    }

    for (const endpoint of endpoints) {
      try {
        const payload = {
          urls: needsSigning.map((item) => ({
            url: item.rawUrl,
            permissionRecord: {
              table: 'block',
              id: item.blockId
            }
          }))
        };
        const res = await postNotionJson(endpoint, payload);
        if (Array.isArray(res?.signedUrls)) {
          res.signedUrls.forEach((signed, idx) => {
            if (signed) {
              signedMap.set(needsSigning[idx].key, signed);
            }
          });
          break;
        }
      } catch {
        // Fallback below
      }
    }
  }

  return signedMap;
}

function buildFallbackImageUrl(apiOrigin, rawUrl, blockId, spaceId) {
  if (!rawUrl) return '';
  if (rawUrl.startsWith('/')) {
    return `${apiOrigin}${rawUrl}`;
  }
  if (
    rawUrl.startsWith('attachment:') ||
    rawUrl.includes('amazonaws.com') ||
    rawUrl.includes('notion-static.com')
  ) {
    const params = new URLSearchParams({
      table: 'block',
      id: blockId,
      cache: 'v2'
    });
    if (spaceId) params.set('spaceId', spaceId);
    return `${apiOrigin}/image/${encodeURIComponent(rawUrl)}?${params.toString()}`;
  }
  return rawUrl;
}

function resolveSafeNotionLink(href, baseOrigin) {
  if (!href || typeof href !== 'string') return '';
  const trimmed = href.trim();
  let full = '';
  if (/^https?:\/\//i.test(trimmed)) {
    full = trimmed;
  } else if (trimmed.startsWith('/') && baseOrigin) {
    // Convert Notion relative internal page links (e.g. "/4450f8c1...") to full https URLs
    try {
      full = new URL(trimmed, baseOrigin).href;
    } catch {
      return '';
    }
  } else {
    return '';
  }

  try {
    const parsed = new URL(full);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    if (parsed.username || parsed.password) return '';
    const h = parsed.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.local') || h === '127.0.0.1' || h === '::1') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function parseNotionRichText(rawRichText, baseOrigin = '') {
  if (!Array.isArray(rawRichText)) return [];
  const runs = [];
  for (const segment of rawRichText) {
    if (!Array.isArray(segment) || segment.length === 0) continue;
    const text = typeof segment[0] === 'string' ? segment[0] : '';
    const decorations = Array.isArray(segment[1]) ? segment[1] : [];

    // Handle inline equation or mention
    if (text === '‣') {
      const equation = decorations.find((d) => d[0] === 'e');
      if (equation && equation[1]) {
        runs.push({ text: equation[1], code: true });
        continue;
      }
      const dateDec = decorations.find((d) => d[0] === 'd');
      if (dateDec && dateDec[1]?.start_date) {
        runs.push({ text: dateDec[1].start_date });
        continue;
      }
      continue;
    }

    if (!text) continue;
    const run = { text };
    for (const dec of decorations) {
      if (!Array.isArray(dec) || !dec[0]) continue;
      switch (dec[0]) {
        case 'b':
          run.bold = true;
          break;
        case 'i':
          run.italic = true;
          break;
        case 's':
          run.strike = true;
          break;
        case 'c':
          run.code = true;
          break;
        case '_':
          run.underline = true;
          break;
        case 'a': {
          const resolved = resolveSafeNotionLink(dec[1], baseOrigin);
          if (resolved) run.link = resolved;
          break;
        }
        default:
          break;
      }
    }
    runs.push(run);
  }
  return runs;
}

export function richTextToPlain(runs) {
  if (!Array.isArray(runs)) return '';
  return runs
    .map((r) => {
      if (r.link && r.text && !r.text.includes(r.link) && /^https?:\/\//i.test(r.link)) {
        // Keep link inline cleanly only if anchor text isn't already the URL
        return `${r.text} (${r.link})`;
      }
      return r.text || '';
    })
    .join('');
}

function getBlockPlainTitle(block) {
  return parseNotionRichText(block?.properties?.title)
    .map((r) => r.text)
    .join('')
    .trim();
}

export async function parsePublicNotionPage(rawUrl) {
  const { pageId, apiOrigin, originalOrigin } = await resolvePageIdAndOrigin(rawUrl);
  const linkBaseOrigin = originalOrigin || apiOrigin;
  if (!pageId) {
    throw new Error('未能从该链接识别出 Notion Page ID，请确认链接是有效的 Notion 公开页面，或直接打开该页面后点击「抓取当前页」。');
  }

  const blockMap = await fetchAllChunks(apiOrigin, pageId);
  const rootBlock = blockMap[pageId];
  if (!rootBlock) {
    throw new Error('已连接 Notion 接口，但未找到根页面数据，请确认页面已在 Share -> Publish 中设为公开。');
  }

  const spaceId = rootBlock.space_id || '';
  const title = getBlockPlainTitle(rootBlock) || '未命名 Notion 文档';
  const blocks = [];
  const imageRequests = [];

  // Optional cover image
  let coverUrl = '';
  const rawCover = rootBlock.format?.page_cover;
  if (rawCover && typeof rawCover === 'string') {
    const key = `cover:${pageId}`;
    imageRequests.push({ key, rawUrl: rawCover, blockId: pageId });
    coverUrl = key;
  }

  const MAX_WALK_DEPTH = 16;
  const MAX_TOTAL_BLOCKS = 3000;
  const visited = new Set();
  const walkChildren = (childIds, depth = 0) => {
    if (!Array.isArray(childIds) || depth > MAX_WALK_DEPTH || blocks.length >= MAX_TOTAL_BLOCKS) return;
    let numberedIndex = 0;

    for (const childId of childIds) {
      if (blocks.length >= MAX_TOTAL_BLOCKS) break;
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);

      const blk = blockMap[childId];
      if (!blk || blk.alive === false) continue;

      const type = blk.type;
      if (type !== 'numbered_list') {
        numberedIndex = 0;
      }

      if (type === 'header' || type === 'sub_header' || type === 'sub_sub_header') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        const level = type === 'header' ? 1 : type === 'sub_header' ? 2 : 3;
        if (runs.length) {
          blocks.push({ id: childId, type: 'heading', level, richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'text') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        if (runs.length) {
          blocks.push({ id: childId, type: 'paragraph', richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'bulleted_list') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        if (runs.length) {
          blocks.push({ id: childId, type: 'bulleted_list_item', richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'numbered_list') {
        numberedIndex += 1;
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        if (runs.length) {
          blocks.push({
            id: childId,
            type: 'numbered_list_item',
            index: numberedIndex,
            richText: runs,
            depth
          });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'to_do') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        const checked = blk.properties?.checked?.[0]?.[0] === 'Yes';
        if (runs.length) {
          blocks.push({ id: childId, type: 'to_do', checked, richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'quote') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        if (runs.length) {
          blocks.push({ id: childId, type: 'quote', richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'callout') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        const icon = typeof blk.format?.page_icon === 'string' && !blk.format.page_icon.startsWith('http') && !blk.format.page_icon.startsWith('/')
          ? blk.format.page_icon
          : '';
        if (runs.length) {
          blocks.push({ id: childId, type: 'callout', icon, richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'code') {
        const codeText = parseNotionRichText(blk.properties?.title)
          .map((r) => r.text)
          .join('');
        const language = blk.properties?.language?.[0]?.[0] || '';
        const caption = parseNotionRichText(blk.properties?.caption)
          .map((r) => r.text)
          .join('')
          .trim();
        if (codeText.trim()) {
          blocks.push({ id: childId, type: 'code', language, code: codeText, caption, depth });
        }
      } else if (type === 'divider') {
        blocks.push({ id: childId, type: 'divider', depth });
      } else if (type === 'image') {
        const rawSrc = blk.properties?.source?.[0]?.[0] || blk.format?.display_source || '';
        const caption = parseNotionRichText(blk.properties?.caption)
          .map((r) => r.text)
          .join('')
          .trim();
        if (rawSrc) {
          const key = `img:${childId}`;
          imageRequests.push({ key, rawUrl: rawSrc, blockId: childId });
          blocks.push({
            id: childId,
            type: 'image',
            imageKey: key,
            rawUrl: rawSrc,
            url: '',
            caption,
            depth
          });
        }
      } else if (type === 'bookmark' || type === 'embed' || type === 'video' || type === 'tweet') {
        const rawLink = blk.properties?.link?.[0]?.[0] || blk.properties?.source?.[0]?.[0] || blk.format?.display_source || '';
        const link = resolveSafeNotionLink(rawLink, linkBaseOrigin);
        const bmTitle = parseNotionRichText(blk.properties?.title, linkBaseOrigin)
          .map((r) => r.text)
          .join('')
          .trim();
        const bmDesc = parseNotionRichText(blk.properties?.description, linkBaseOrigin)
          .map((r) => r.text)
          .join('')
          .trim();
        if (link) {
          blocks.push({
            id: childId,
            type: 'bookmark',
            url: link,
            title: bmTitle || link,
            description: bmDesc,
            depth
          });
        }
      } else if (type === 'equation') {
        const expr = blk.properties?.title?.[0]?.[0] || '';
        if (expr.trim()) {
          blocks.push({ id: childId, type: 'code', language: 'latex', code: expr, caption: '', depth });
        }
      } else if (type === 'toggle') {
        const runs = parseNotionRichText(blk.properties?.title, linkBaseOrigin);
        if (runs.length) {
          blocks.push({ id: childId, type: 'paragraph', richText: runs, depth });
        }
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth + 1);
        }
      } else if (type === 'column_list' || type === 'column') {
        if (Array.isArray(blk.content) && blk.content.length) {
          walkChildren(blk.content, depth);
        }
      } else if (type === 'synced_block') {
        const refId = blk.format?.transclusion_reference_pointer?.id;
        if (refId && blockMap[refId]?.content) {
          walkChildren(blockMap[refId].content, depth);
        } else if (Array.isArray(blk.content)) {
          walkChildren(blk.content, depth);
        }
      } else if (type === 'table') {
        const colOrder = blk.format?.table_block_column_order || [];
        const rows = [];
        for (const rowId of blk.content || []) {
          const rowBlk = blockMap[rowId];
          if (!rowBlk || rowBlk.type !== 'table_row') continue;
          const props = rowBlk.properties || {};
          const keys = colOrder.length ? colOrder : Object.keys(props);
          const cells = keys.map((colKey) =>
            parseNotionRichText(props[colKey])
              .map((r) => r.text)
              .join('')
              .trim()
          );
          if (cells.some(Boolean)) rows.push(cells);
        }
        if (rows.length) {
          blocks.push({ id: childId, type: 'table', rows, depth });
        }
      } else if (type === 'page') {
        // Child sub-page reference
        const subTitle = getBlockPlainTitle(blk);
        if (subTitle) {
          const subUrl = `${apiOrigin}/${childId.replace(/-/g, '')}`;
          blocks.push({
            id: childId,
            type: 'bookmark',
            url: subUrl,
            title: subTitle,
            description: '',
            depth
          });
        }
      }
    }
  };

  walkChildren(rootBlock.content || [], 0);

  // Resolve image URLs
  const signedMap = await resolveSignedImageUrls(apiOrigin, imageRequests);
  const resolveFinalUrl = (key, rawUrl, blockId) => {
    if (signedMap.has(key)) return signedMap.get(key);
    return buildFallbackImageUrl(apiOrigin, rawUrl, blockId, spaceId);
  };

  let resolvedCoverUrl = '';
  if (coverUrl) {
    resolvedCoverUrl = resolveFinalUrl(coverUrl, rawCover, pageId);
  }

  const images = [];
  for (const b of blocks) {
    if (b.type === 'image') {
      b.url = resolveFinalUrl(b.imageKey, b.rawUrl, b.id);
      delete b.imageKey;
      images.push({
        id: b.id,
        url: b.url,
        caption: b.caption || '',
        selected: true
      });
    }
  }

  return {
    pageId,
    sourceUrl: rawUrl,
    engine: 'notion-api',
    title,
    coverUrl: resolvedCoverUrl,
    blocks,
    images,
    extractedAt: Date.now()
  };
}
