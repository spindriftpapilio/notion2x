// Notion DOM Extractor Content Script
// Extracts structured Document IR directly from a rendered Notion public page (including custom domains)

(() => {
  if (window.__NOTION_TO_X_EXTRACTOR_LOADED__) return;
  window.__NOTION_TO_X_EXTRACTOR_LOADED__ = true;

  function isNotionPage() {
    if (
      document.querySelector('.notion-app-inner') ||
      document.querySelector('.notion-page-content') ||
      document.querySelector('.notion-frame') ||
      document.querySelector('[data-block-id]')
    ) {
      return true;
    }
    return false;
  }

  function extractInlineRuns(rootEl) {
    const runs = [];

    function walk(node, style) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue || '';
        if (text) {
          runs.push({ text, ...style });
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const el = node;
      const tag = el.tagName.toLowerCase();

      // Skip UI chrome buttons / copy buttons / icons inside blocks
      if (
        tag === 'button' ||
        tag === 'svg' ||
        el.getAttribute('role') === 'button' ||
        el.classList.contains('notion-overlay-container')
      ) {
        return;
      }

      if (tag === 'br') {
        runs.push({ text: '\n' });
        return;
      }

      const nextStyle = { ...style };
      const inlineStyle = el.style || {};

      if (tag === 'b' || tag === 'strong' || inlineStyle.fontWeight === '600' || inlineStyle.fontWeight === '700' || inlineStyle.fontWeight === 'bold') {
        nextStyle.bold = true;
      }
      if (tag === 'i' || tag === 'em' || inlineStyle.fontStyle === 'italic') {
        nextStyle.italic = true;
      }
      if (tag === 's' || tag === 'del' || (inlineStyle.textDecoration || '').includes('line-through')) {
        nextStyle.strike = true;
      }
      if (tag === 'u' || (inlineStyle.borderBottom && inlineStyle.borderBottom.includes('solid'))) {
        nextStyle.underline = true;
      }
      if (tag === 'code' || (inlineStyle.fontFamily || '').toLowerCase().includes('monospace')) {
        nextStyle.code = true;
      }
      if (tag === 'a') {
        const href = el.getAttribute('href');
        if (href) {
          try {
            nextStyle.link = new URL(href, window.location.href).href;
          } catch {
            nextStyle.link = href;
          }
        }
      }

      for (const child of el.childNodes) {
        walk(child, nextStyle);
      }
    }

    walk(rootEl, {});

    // Merge adjacent runs with identical formatting
    const merged = [];
    for (const run of runs) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        !!prev.bold === !!run.bold &&
        !!prev.italic === !!run.italic &&
        !!prev.strike === !!run.strike &&
        !!prev.code === !!run.code &&
        !!prev.underline === !!run.underline &&
        (prev.link || '') === (run.link || '')
      ) {
        prev.text += run.text;
      } else {
        merged.push(run);
      }
    }

    // Trim leading/trailing pure whitespace from ends
    if (merged.length > 0) {
      merged[0].text = merged[0].text.replace(/^\s+/, '');
      merged[merged.length - 1].text = merged[merged.length - 1].text.replace(/\s+$/, '');
    }
    return merged.filter((r) => r.text.length > 0);
  }

  function getTitle() {
    const selectors = [
      '.notion-page-block h1',
      '.notion-page-block [contenteditable="true"]',
      '.notion-page-block [data-content-editable-leaf="true"]',
      'main h1',
      'h1'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const txt = el?.innerText?.trim();
      if (txt) return txt;
    }
    return document.title.replace(/\s*\|\s*Notion$/i, '').trim() || '未命名 Notion 文档';
  }

  function getCoverUrl() {
    const coverImg =
      document.querySelector('.layout-full img[src]') ||
      document.querySelector('.notion-frame > div img[style*="object-position"]');
    if (!coverImg) return '';
    const src = coverImg.currentSrc || coverImg.src || '';
    if (src && !src.startsWith('data:image/svg')) return src;
    return '';
  }

  function resolveImageUrl(imgEl) {
    if (!imgEl) return '';
    const src = imgEl.currentSrc || imgEl.getAttribute('src') || '';
    if (!src || src.startsWith('data:image/svg')) return '';
    try {
      return new URL(src, window.location.href).href;
    } catch {
      return src;
    }
  }

  function stripLeadingListMarker(runs, type) {
    if (!runs.length) return runs;
    const first = runs[0];
    if (!first || !first.text) return runs;
    if (type === 'bullet') {
      first.text = first.text.replace(/^[•▪▸◦‣\-]\s+/, '');
    } else if (type === 'numbered') {
      first.text = first.text.replace(/^\d+[.)、]\s*/, '');
    }
    return runs.filter((r) => r.text.length > 0);
  }

  function extractCodeBlockLanguage(el) {
    const btns = Array.from(el.querySelectorAll('[role="button"], button'));
    const ignored = /^(copy|copied|caption|wrap|unwrap|复制|已复制|自动换行)$/i;
    for (const btn of btns) {
      const txt = (btn.innerText || '').trim();
      if (txt && txt.length <= 24 && !ignored.test(txt)) {
        return txt;
      }
    }
    return '';
  }

  function extractBlockContentEl(blockEl) {
    // Prefer the direct editable / leaf container without picking up nested child blocks
    const clone = blockEl.cloneNode(true);
    // Remove nested data-block-id elements from the clone so we only parse this block's own text
    clone.querySelectorAll('[data-block-id]').forEach((nested) => nested.remove());
    // Remove Notion pseudo bullet/number marker containers in read-only views
    clone.querySelectorAll('.pseudoBefore, .pseudoAfter').forEach((marker) => marker.remove());
    return clone;
  }

  function extractFromNotionDom() {
    const title = getTitle();
    const coverUrl = getCoverUrl();
    const contentRoot =
      document.querySelector('.notion-page-content') ||
      document.querySelector('main') ||
      document.body;

    const blocks = [];
    const images = [];
    const seenIds = new Set();

    const blockNodes = contentRoot.querySelectorAll('[data-block-id]');
    let numberedCounter = 0;

    if (blockNodes.length > 0) {
      blockNodes.forEach((el, idx) => {
        const blockId = el.getAttribute('data-block-id') || `dom-block-${idx}`;
        if (seenIds.has(blockId)) return;

        const cls = el.className || '';
        // Skip wrapper containers whose children are also [data-block-id]
        if (
          cls.includes('notion-column_list-block') ||
          cls.includes('notion-column-block') ||
          cls.includes('notion-page-block') ||
          cls.includes('notion-synced_block') ||
          cls.includes('notion-table_row-block')
        ) {
          return;
        }

        seenIds.add(blockId);

        if (!cls.includes('notion-numbered_list-block')) {
          numberedCounter = 0;
        }

        if (cls.includes('notion-header-block')) {
          const own = extractBlockContentEl(el);
          const runs = extractInlineRuns(own);
          if (runs.length) blocks.push({ id: blockId, type: 'heading', level: 1, richText: runs, depth: 0 });
        } else if (cls.includes('notion-sub_header-block')) {
          const own = extractBlockContentEl(el);
          const runs = extractInlineRuns(own);
          if (runs.length) blocks.push({ id: blockId, type: 'heading', level: 2, richText: runs, depth: 0 });
        } else if (cls.includes('notion-sub_sub_header-block')) {
          const own = extractBlockContentEl(el);
          const runs = extractInlineRuns(own);
          if (runs.length) blocks.push({ id: blockId, type: 'heading', level: 3, richText: runs, depth: 0 });
        } else if (cls.includes('notion-bulleted_list-block')) {
          const own = extractBlockContentEl(el);
          const textContainer = own.querySelector('[data-content-editable-leaf="true"]')?.parentElement || own;
          const runs = stripLeadingListMarker(extractInlineRuns(textContainer), 'bullet');
          if (runs.length) blocks.push({ id: blockId, type: 'bulleted_list_item', richText: runs, depth: 0 });
        } else if (cls.includes('notion-numbered_list-block')) {
          numberedCounter += 1;
          const own = extractBlockContentEl(el);
          const textContainer = own.querySelector('[data-content-editable-leaf="true"]')?.parentElement || own;
          const runs = stripLeadingListMarker(extractInlineRuns(textContainer), 'numbered');
          if (runs.length) {
            blocks.push({
              id: blockId,
              type: 'numbered_list_item',
              index: numberedCounter,
              richText: runs,
              depth: 0
            });
          }
        } else if (cls.includes('notion-to_do-block')) {
          const checked = !!el.querySelector('input[type="checkbox"]:checked');
          const own = extractBlockContentEl(el);
          const textContainer = own.querySelector('[data-content-editable-leaf="true"]')?.parentElement || own;
          const runs = extractInlineRuns(textContainer);
          if (runs.length) blocks.push({ id: blockId, type: 'to_do', checked, richText: runs, depth: 0 });
        } else if (cls.includes('notion-quote-block')) {
          const own = extractBlockContentEl(el);
          const runs = extractInlineRuns(own);
          if (runs.length) blocks.push({ id: blockId, type: 'quote', richText: runs, depth: 0 });
        } else if (cls.includes('notion-callout-block')) {
          const own = extractBlockContentEl(el);
          const textContainer = own.querySelector('[data-content-editable-leaf="true"]')?.parentElement || own;
          const runs = extractInlineRuns(textContainer);
          if (runs.length) blocks.push({ id: blockId, type: 'callout', icon: '', richText: runs, depth: 0 });
        } else if (cls.includes('notion-code-block')) {
          const codeClone = extractBlockContentEl(el);
          codeClone.querySelectorAll('button, [role="button"]').forEach((btn) => btn.remove());
          const codeEl =
            codeClone.querySelector('code') ||
            codeClone.querySelector('.line-numbers') ||
            codeClone.querySelector('[data-content-editable-leaf="true"]') ||
            codeClone;
          const codeText = (codeEl?.textContent || '').replace(/^\n+|\s+$/g, '');
          const language = extractCodeBlockLanguage(el);
          if (codeText) {
            blocks.push({ id: blockId, type: 'code', language, code: codeText, caption: '', depth: 0 });
          }
        } else if (cls.includes('notion-divider-block')) {
          blocks.push({ id: blockId, type: 'divider', depth: 0 });
        } else if (cls.includes('notion-image-block')) {
          const img = el.querySelector('img[src]');
          const url = resolveImageUrl(img);
          const captionEl = el.querySelector('figcaption') || el.querySelector('[placeholder*="caption" i]');
          const caption = captionEl?.innerText?.trim() || img?.alt?.trim() || '';
          if (url) {
            blocks.push({ id: blockId, type: 'image', url, caption, depth: 0 });
            images.push({ id: blockId, url, caption, selected: true });
          }
        } else if (cls.includes('notion-bookmark-block')) {
          const a = el.querySelector('a[href]');
          if (a?.href) {
            const bmTitle = a.innerText?.split('\n')[0]?.trim() || a.href;
            blocks.push({ id: blockId, type: 'bookmark', url: a.href, title: bmTitle, description: '', depth: 0 });
          }
        } else if (cls.includes('notion-table-block')) {
          const rows = [];
          el.querySelectorAll('tr').forEach((tr) => {
            const cells = Array.from(tr.querySelectorAll('td, th')).map((cell) => cell.innerText.trim());
            if (cells.some(Boolean)) rows.push(cells);
          });
          if (rows.length) {
            blocks.push({ id: blockId, type: 'table', rows, depth: 0 });
          }
        } else if (cls.includes('notion-text-block') || cls.includes('notion-toggle-block')) {
          const own = extractBlockContentEl(el);
          const runs = extractInlineRuns(own);
          if (runs.length) blocks.push({ id: blockId, type: 'paragraph', richText: runs, depth: 0 });
        }
      });
    } else {
      // Generic fallback for custom-hosted Notion renderers (Super.so, Potion, Next.js Notion sites)
      const article = document.querySelector('article, main, .super-content') || document.body;
      const children = article.querySelectorAll('h1, h2, h3, p, blockquote, pre, li, img, hr');
      let counter = 0;
      let olCounter = 0;
      let lastOlParent = null;
      children.forEach((node) => {
        const tag = node.tagName.toLowerCase();
        const id = `generic-${counter++}`;
        if (tag !== 'li') {
          olCounter = 0;
          lastOlParent = null;
        }
        if (tag === 'h1' || tag === 'h2' || tag === 'h3') {
          const runs = extractInlineRuns(node);
          if (runs.length) {
            blocks.push({ id, type: 'heading', level: Number(tag[1]), richText: runs, depth: 0 });
          }
        } else if (tag === 'p') {
          const runs = extractInlineRuns(node);
          if (runs.length) blocks.push({ id, type: 'paragraph', richText: runs, depth: 0 });
        } else if (tag === 'blockquote') {
          const runs = extractInlineRuns(node);
          if (runs.length) blocks.push({ id, type: 'quote', richText: runs, depth: 0 });
        } else if (tag === 'pre') {
          const code = node.innerText.trimEnd();
          if (code) blocks.push({ id, type: 'code', language: '', code, caption: '', depth: 0 });
        } else if (tag === 'li') {
          const runs = extractInlineRuns(node);
          if (runs.length) {
            const isOrdered = node.parentElement?.tagName.toLowerCase() === 'ol';
            if (isOrdered) {
              if (node.parentElement !== lastOlParent) {
                olCounter = 1;
                lastOlParent = node.parentElement;
              } else {
                olCounter += 1;
              }
            } else {
              olCounter = 0;
              lastOlParent = null;
            }
            blocks.push({
              id,
              type: isOrdered ? 'numbered_list_item' : 'bulleted_list_item',
              index: olCounter || 1,
              richText: runs,
              depth: 0
            });
          }
        } else if (tag === 'hr') {
          blocks.push({ id, type: 'divider', depth: 0 });
        } else if (tag === 'img') {
          const url = resolveImageUrl(node);
          if (url && (node.naturalWidth === 0 || node.naturalWidth >= 100)) {
            const caption = node.alt || '';
            blocks.push({ id, type: 'image', url, caption, depth: 0 });
            images.push({ id, url, caption, selected: true });
          }
        }
      });
    }

    // Extract pageId from URL if possible
    const urlMatch = window.location.href.match(/([0-9a-f]{32})/i);
    const pageId = urlMatch ? urlMatch[1] : `dom-${Date.now()}`;

    return {
      pageId,
      sourceUrl: window.location.href,
      engine: isNotionPage() ? 'notion-dom' : 'generic-dom',
      title,
      coverUrl,
      blocks,
      images,
      extractedAt: Date.now()
    };
  }

  // Lightweight Shadow-DOM floating trigger button on Notion public pages
  async function mountFloatingTrigger() {
    if (!isNotionPage()) return;
    if (document.getElementById('notion-to-x-float-host')) return;

    try {
      const data = await chrome.storage.local.get(['floatingBtnHidden']);
      if (data.floatingBtnHidden) return;
    } catch {
      // Ignore storage read error
    }

    const host = document.createElement('div');
    host.id = 'notion-to-x-float-host';
    host.style.cssText = 'position:fixed;right:18px;bottom:20px;z-index:2147483640;';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: rgba(15, 20, 29, 0.92);
          color: #eef2f8;
          border: 1px solid rgba(59, 75, 102, 0.75);
          border-radius: 999px;
          padding: 7px 10px 7px 13px;
          font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
          backdrop-filter: blur(8px);
          transition: transform 0.15s, border-color 0.15s;
        }
        .pill:hover {
          border-color: #1d9bf0;
          transform: translateY(-1px);
        }
        .action {
          background: none;
          border: none;
          color: inherit;
          font: inherit;
          cursor: pointer;
          padding: 0;
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #1d9bf0;
          display: inline-block;
        }
        .close {
          background: none;
          border: none;
          color: #8b98ad;
          cursor: pointer;
          font-size: 14px;
          line-height: 1;
          padding: 0 2px;
        }
        .close:hover {
          color: #fff;
        }
      </style>
      <div class="pill">
        <button class="action" id="btnOpen" title="抓取此 Notion 页面并导入到 X">
          <span class="dot"></span>
          <span>导入 X</span>
        </button>
        <button class="close" id="btnHide" title="隐藏此悬浮按钮（可在插件侧边栏重新开启）">×</button>
      </div>
    `;

    shadow.getElementById('btnOpen').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'OPEN_SIDEPANEL_FROM_PAGE' }).catch(() => {});
    });

    shadow.getElementById('btnHide').addEventListener('click', async () => {
      host.remove();
      try {
        await chrome.storage.local.set({ floatingBtnHidden: true });
      } catch {
        // Ignore
      }
    });

    document.body.appendChild(host);
  }

  // Wait briefly for Notion SPA shell to mount
  setTimeout(mountFloatingTrigger, 1200);

  function getNotionScrollContainer() {
    const scroller =
      document.querySelector('.notion-scroller.vertical') ||
      document.querySelector('.notion-frame .notion-scroller') ||
      document.scrollingElement ||
      document.documentElement;
    return scroller;
  }

  async function preloadLongPageLazyImages() {
    const scroller = getNotionScrollContainer();
    if (!scroller) return;
    const totalH = scroller.scrollHeight || 0;
    const viewH = scroller.clientHeight || window.innerHeight || 800;
    // Only auto-scroll when the page is substantially taller than 2 viewports
    if (totalH <= viewH * 2.2) return;

    const originalTop = scroller.scrollTop;
    const step = Math.max(500, Math.round(viewH * 0.85));
    const maxSteps = 18;
    let pos = step;
    for (let i = 0; i < maxSteps && pos < totalH; i++) {
      scroller.scrollTop = pos;
      await new Promise((r) => setTimeout(r, 110));
      pos += step;
    }
    scroller.scrollTop = totalH;
    await new Promise((r) => setTimeout(r, 180));
    scroller.scrollTop = originalTop;
    await new Promise((r) => setTimeout(r, 80));
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return;
    if (sender?.id && sender.id !== chrome.runtime.id) return;

    if (message.type === 'PING_NOTION_EXTRACTOR') {
      sendResponse({ ok: true, isNotion: isNotionPage(), url: window.location.href });
      return;
    }

    if (message.type === 'TOGGLE_FLOATING_BUTTON') {
      const existing = document.getElementById('notion-to-x-float-host');
      if (message.visible) {
        mountFloatingTrigger();
      } else if (existing) {
        existing.remove();
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'EXTRACT_NOTION_DOM') {
      (async () => {
        try {
          if (isNotionPage() && message.preloadScroll !== false) {
            await preloadLongPageLazyImages();
          }
          const doc = extractFromNotionDom();
          sendResponse({ ok: true, doc });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        }
      })();
      return true;
    }
  });
})();
