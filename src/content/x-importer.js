// X (x.com / twitter.com) Automated Importer Content Script
// Supports Thread composer, Single/Long Post composer, and X Articles rich-text editor

(() => {
  if (window.__NOTION_TO_X_IMPORTER_LOADED__) return;
  window.__NOTION_TO_X_IMPORTER_LOADED__ = true;

  let cancelRequested = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function reportProgress(stage, percent, detail = '') {
    chrome.runtime
      .sendMessage({
        type: 'X_IMPORT_PROGRESS',
        stage,
        percent,
        detail
      })
      .catch(() => {});
  }

  function checkCancelled() {
    if (cancelRequested) {
      throw new Error('IMPORT_CANCELLED');
    }
  }

  async function waitForSelector(selectorFn, timeoutMs = 12000, intervalMs = 180) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      checkCancelled();
      const el = typeof selectorFn === 'function' ? selectorFn() : document.querySelector(selectorFn);
      if (el) return el;
      await sleep(intervalMs);
    }
    return null;
  }

  function setNativeValue(element, value) {
    const proto =
      element.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function moveCaretToEnd(el) {
    try {
      el.focus();
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      // Ignore selection errors on empty Draft.js blocks
    }
  }

  function findEditableInside(container) {
    if (!container) return null;
    if (container.getAttribute('contenteditable') === 'true') return container;
    return container.querySelector('[contenteditable="true"]') || container;
  }

  function getCleanEditorTextLength(editor) {
    return (editor.textContent || '').replace(/[\u200b\ufeff]/g, '').trim().length;
  }

  async function waitForTextGrowth(editor, beforeLen, timeoutMs = 220) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (getCleanEditorTextLength(editor) > beforeLen) return true;
      await sleep(35);
    }
    return getCleanEditorTextLength(editor) > beforeLen;
  }

  async function insertContentIntoDraftEditor(targetEl, { plain = '', html = '' }) {
    const editor = findEditableInside(targetEl);
    if (!editor) throw new Error('未找到可编辑的 X 输入框');

    editor.click();
    await sleep(40);
    moveCaretToEnd(editor);

    const beforeLen = getCleanEditorTextLength(editor);

    // Strategy 1: Synthetic ClipboardEvent('paste') with DataTransfer (best for Draft.js rich text & plain text)
    try {
      const dt = new DataTransfer();
      if (plain) dt.setData('text/plain', plain);
      if (html) dt.setData('text/html', html);

      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEvent);
    } catch {
      // Fall through to fallback strategies
    }

    if (!plain.trim() || (await waitForTextGrowth(editor, beforeLen, 200))) {
      return true;
    }

    // Strategy 2: InputEvent('beforeinput') with insertFromPaste
    try {
      moveCaretToEnd(editor);
      const dt = new DataTransfer();
      if (plain) dt.setData('text/plain', plain);
      if (html) dt.setData('text/html', html);
      const inputEv = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertFromPaste',
        data: plain,
        dataTransfer: dt
      });
      editor.dispatchEvent(inputEv);
    } catch {
      // Ignore
    }

    if (await waitForTextGrowth(editor, beforeLen, 180)) {
      return true;
    }

    // Strategy 3: execCommand('insertText') fallback (reliable for plain text in Chromium Draft.js)
    moveCaretToEnd(editor);
    const inserted = document.execCommand('insertText', false, plain);
    if (inserted || (await waitForTextGrowth(editor, beforeLen, 160))) {
      return true;
    }

    throw new Error('向 X 编辑器写入内容失败，请手动点击一下输入框后重试。');
  }

  const MAX_X_STATIC_IMAGE_BYTES = 4.5 * 1024 * 1024;
  const X_SUPPORTED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

  async function normalizeImageForX(blob, initialMime, fileName) {
    const mime = (initialMime || blob.type || 'image/png').toLowerCase();

    // Preserve animated GIFs up to X's 15MB GIF limit
    if (mime === 'image/gif' && blob.size <= 14.5 * 1024 * 1024) {
      return new File([blob], fileName, { type: 'image/gif', lastModified: Date.now() });
    }

    const needsTranscode = !X_SUPPORTED_MIMES.has(mime);
    const needsCompress = blob.size > MAX_X_STATIC_IMAGE_BYTES;
    if (!needsTranscode && !needsCompress) {
      return new File([blob], fileName, { type: mime, lastModified: Date.now() });
    }

    // Decode into canvas to transcode (AVIF/SVG/BMP) or compress images > 4.5MB
    const imgUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });

      const maxEdge = 3840;
      let targetW = img.naturalWidth || img.width || 1200;
      let targetH = img.naturalHeight || img.height || 800;
      const scale0 = Math.min(1, maxEdge / Math.max(targetW, targetH));
      targetW = Math.max(1, Math.round(targetW * scale0));
      targetH = Math.max(1, Math.round(targetH * scale0));

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      const targetMime = mime === 'image/svg+xml' ? 'image/png' : 'image/jpeg';
      const qualities = targetMime === 'image/jpeg' ? [0.9, 0.82, 0.72, 0.6] : [1.0];

      let outBlob = null;
      let currentScale = 1.0;

      for (let attempt = 0; attempt < 5; attempt++) {
        canvas.width = Math.max(1, Math.round(targetW * currentScale));
        canvas.height = Math.max(1, Math.round(targetH * currentScale));
        if (targetMime === 'image/jpeg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        } else {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        for (const q of qualities) {
          const candidate = await new Promise((resolve) => canvas.toBlob(resolve, targetMime, q));
          if (candidate) {
            outBlob = candidate;
            if (candidate.size <= MAX_X_STATIC_IMAGE_BYTES) {
              const ext = targetMime === 'image/png' ? 'png' : 'jpg';
              const cleanBase = String(fileName || 'notion-img').replace(/\.[^.]+$/, '');
              return new File([candidate], `${cleanBase}.${ext}`, {
                type: targetMime,
                lastModified: Date.now()
              });
            }
          }
        }
        currentScale *= 0.8;
      }

      if (outBlob) {
        const ext = targetMime === 'image/png' ? 'png' : 'jpg';
        const cleanBase = String(fileName || 'notion-img').replace(/\.[^.]+$/, '');
        return new File([outBlob], `${cleanBase}.${ext}`, {
          type: targetMime,
          lastModified: Date.now()
        });
      }
    } catch (err) {
      console.warn('[Notion->X] Image transcode/compress fallback failed, using original:', err);
    } finally {
      URL.revokeObjectURL(imgUrl);
    }

    return new File([blob], fileName, { type: mime, lastModified: Date.now() });
  }

  const SAFE_BITMAP_DATAURL_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i;

  async function fetchImageAsFile(url, index = 0) {
    let dataUrl = '';
    let mime = '';
    let fileName = '';

    if (String(url || '').startsWith('data:')) {
      if (!SAFE_BITMAP_DATAURL_RE.test(url)) {
        throw new Error('拒绝非位图 DataURL（禁止 SVG/脚本载荷）');
      }
      dataUrl = url;
      const mimeMatch = url.match(/^data:(image\/[a-z0-9.+-]+);/i);
      mime = mimeMatch ? mimeMatch[1] : 'image/png';
      fileName = `notion-card-${index + 1}.png`;
    } else {
      const res = await chrome.runtime.sendMessage({
        type: 'FETCH_IMAGE_AS_DATAURL',
        url
      });
      if (!res || !res.ok || !res.dataUrl) {
        throw new Error(res?.error || `下载图片失败: ${url}`);
      }
      dataUrl = res.dataUrl;
      mime = res.mimeType || '';
      fileName = res.fileName || '';
    }

    const fetchRes = await fetch(dataUrl);
    const blob = await fetchRes.blob();
    const resolvedMime = mime || blob.type || 'image/png';
    const ext = resolvedMime.includes('jpeg') || resolvedMime.includes('jpg')
      ? 'jpg'
      : resolvedMime.includes('webp')
      ? 'webp'
      : resolvedMime.includes('gif')
      ? 'gif'
      : 'png';
    const resolvedName = fileName || `notion-img-${index + 1}.${ext}`;
    return normalizeImageForX(blob, resolvedMime, resolvedName);
  }

  function findFileInputForTweet(tweetIndex, tweetTextareaEl) {
    // Walk up from tweetTextareaEl to find its enclosing composer container's file input
    let node = tweetTextareaEl;
    for (let depth = 0; depth < 12 && node; depth++) {
      const input = node.querySelector('input[type="file"][data-testid="fileInput"], input[type="file"][accept*="image"]');
      if (input) return input;
      node = node.parentElement;
    }
    const allInputs = Array.from(
      document.querySelectorAll('input[type="file"][data-testid="fileInput"], input[type="file"][accept*="image"]')
    );
    if (!allInputs.length) return null;
    return allInputs[Math.min(tweetIndex, allInputs.length - 1)];
  }

  async function waitForCondition(predicate, timeoutMs = 5000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      checkCancelled();
      try {
        if (predicate()) return true;
      } catch {
        // Ignore transient DOM errors
      }
      await sleep(intervalMs);
    }
    return false;
  }

  async function clearEditableElement(targetEl) {
    const editor = findEditableInside(targetEl);
    if (!editor) return;
    if (getCleanEditorTextLength(editor) === 0 && editor.querySelectorAll('img, figure').length === 0) {
      return;
    }
    editor.focus();
    editor.click();
    await sleep(60);
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
      await sleep(100);
      if (getCleanEditorTextLength(editor) > 0) {
        editor.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8, bubbles: true })
        );
        await sleep(80);
      }
    } catch {
      // Ignore selection cleanup errors
    }
  }

  function findTweetContainer(tweetTextareaEl) {
    let node = tweetTextareaEl;
    for (let depth = 0; depth < 12 && node; depth++) {
      if (
        node.querySelector('input[type="file"][data-testid="fileInput"], input[type="file"][accept*="image"]')
      ) {
        return node;
      }
      node = node.parentElement;
    }
    return document.body;
  }

  function countAttachmentsInContainer(container) {
    if (!container) return 0;
    return container.querySelectorAll(
      '[data-testid="attachments"] img, [data-testid="attachments"] [aria-label*="Media" i], [data-testid="attachments"] [role="button"][aria-label*="Remove" i], [data-testid="attachments"] [aria-label*="移除"]'
    ).length;
  }

  const prefetchedImageFiles = new Map(); // url -> Promise<File>

  function prefetchImageUrls(urls, concurrency = 3) {
    const queue = Array.from(new Set((urls || []).filter(Boolean)));
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (cursor < queue.length && !cancelRequested) {
        const idx = cursor++;
        const url = queue[idx];
        if (!prefetchedImageFiles.has(url)) {
          const p = fetchImageAsFile(url, idx).catch(() => null);
          prefetchedImageFiles.set(url, p);
          await p;
        }
      }
    });
    return Promise.all(workers);
  }

  async function getPreparedImageFile(url, index = 0) {
    if (prefetchedImageFiles.has(url)) {
      const cached = await prefetchedImageFiles.get(url);
      if (cached) return cached;
    }
    return fetchImageAsFile(url, index);
  }

  async function uploadImagesToTweet(tweetIndex, tweetTextareaEl, images) {
    if (!images || !images.length) return;

    // Kick off parallel download/compression while focusing the tweet composer
    const limited = images.slice(0, 4);
    const filesPromise = Promise.all(
      limited.map((img, i) =>
        getPreparedImageFile(img.url, i).catch((err) => {
          console.warn('[Notion->X] Skip failed image:', img.url, err);
          return null;
        })
      )
    );

    // Focus the specific tweet composer first so X mounts its dedicated toolbar & fileInput
    const editable = findEditableInside(tweetTextareaEl);
    if (editable) {
      editable.click();
      await sleep(120);
    }

    const fileInput = await waitForSelector(
      () => findFileInputForTweet(tweetIndex, tweetTextareaEl),
      4000
    );
    if (!fileInput) {
      throw new Error(`未找到第 ${tweetIndex + 1} 条推文的图片上传控件`);
    }

    const validFiles = (await filesPromise).filter(Boolean);
    if (!validFiles.length) return;

    const container = findTweetContainer(tweetTextareaEl);

    // Upload files one by one with DOM-aware attachment mount waiting
    for (let i = 0; i < validFiles.length; i++) {
      checkCancelled();
      const beforeCount = countAttachmentsInContainer(container);
      try {
        fileInput.value = '';
      } catch {
        // Ignore read-only reset restrictions
      }
      const dt = new DataTransfer();
      dt.items.add(validFiles[i]);
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));

      const mounted = await waitForCondition(
        () => countAttachmentsInContainer(container) > beforeCount,
        5000,
        150
      );
      await sleep(mounted ? 260 : 600);
    }
  }

  function findTweetTextarea(index) {
    return (
      document.querySelector(`[data-testid="tweetTextarea_${index}"]`) ||
      document.querySelector(`[data-testid="tweetTextarea_${index}_label"] [contenteditable="true"]`)
    );
  }

  function findAddTweetButton() {
    const direct = document.querySelector('[data-testid="addButton"]');
    if (direct) return direct;
    const candidates = Array.from(document.querySelectorAll('button, a[role="button"]'));
    return candidates.find((btn) => {
      const label = (btn.getAttribute('aria-label') || btn.innerText || '').toLowerCase();
      return label.includes('add post') || label.includes('add another') || label.includes('添加帖子') || label.includes('添加推文');
    });
  }

  const MAX_IMPORT_TWEETS = 150;
  const MAX_IMPORT_SEGMENTS = 600;

  async function importThreadOrSingle(tweets, options = {}) {
    if (!Array.isArray(tweets) || !tweets.length) {
      throw new Error('没有可导入的推文内容');
    }
    if (tweets.length > MAX_IMPORT_TWEETS) {
      throw new Error(`单次导入推文数超过安全上限（${MAX_IMPORT_TWEETS} 条），请调大每条字数上限或分批导入。`);
    }
    const { clearBeforeImport = true } = options;

    // Background-prefetch all images across the thread while locating/filling editors
    prefetchedImageFiles.clear();
    const allThreadImgUrls = tweets.flatMap((t) => (t.images || []).slice(0, 4).map((img) => img.url));
    if (allThreadImgUrls.length) {
      prefetchImageUrls(allThreadImgUrls, 3);
    }

    reportProgress('准备中', 5, '正在定位 X 发推编辑器...');

    // Wait for either the tweet composer textarea or the SideNav compose button (handles slow SPA boot)
    let firstBox = await waitForSelector(() => findTweetTextarea(0), 6000);
    if (!firstBox) {
      const composeBtn = await waitForSelector(
        () => document.querySelector('[data-testid="SideNav_NewTweet_Button"]'),
        4000
      );
      if (composeBtn) {
        composeBtn.click();
        firstBox = await waitForSelector(() => findTweetTextarea(0), 8000);
      }
    }

    if (!firstBox) {
      throw new Error('未检测到 X 发推输入框，请先打开 x.com/compose/post 页面。');
    }

    if (clearBeforeImport) {
      await clearEditableElement(firstBox);
    }

    const total = tweets.length;
    for (let i = 0; i < total; i++) {
      checkCancelled();
      const tweet = tweets[i];
      const basePct = Math.round(((i) / total) * 85) + 10;
      reportProgress('导入推文', basePct, `正在填入第 ${i + 1}/${total} 条推文...`);

      let box = findTweetTextarea(i);
      if (!box && i > 0) {
        const addBtn = await waitForSelector(() => findAddTweetButton(), 5000);
        if (!addBtn) {
          throw new Error(`未找到「添加下一条推文」按钮（第 ${i + 1} 条）。请确认当前处于发推页面。`);
        }
        addBtn.click();
        await sleep(300);
        box = await waitForSelector(() => findTweetTextarea(i), 8000);
        if (!box) {
          throw new Error(`等待第 ${i + 1} 条推文输入框超时`);
        }
      }

      box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await sleep(150);

      if (clearBeforeImport && i > 0) {
        await clearEditableElement(box);
      }

      if (tweet.text) {
        await insertContentIntoDraftEditor(box, { plain: tweet.text });
      }

      if (Array.isArray(tweet.images) && tweet.images.length > 0) {
        reportProgress(
          '上传图片',
          Math.min(95, basePct + 5),
          `正在为第 ${i + 1}/${total} 条推文上传 ${tweet.images.length} 张图片...`
        );
        await uploadImagesToTweet(i, box, tweet.images);
      }

      await sleep(250);
    }

    reportProgress('完成', 100, `已成功导入 ${total} 条推文到 X 编辑器，请预览无误后手动发布。`);
    return { ok: true, count: total };
  }

  function isVisibleElement(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function isLikelyTitleElement(el) {
    if (!el) return false;
    const attrs = [
      el.getAttribute('data-testid'),
      el.getAttribute('placeholder'),
      el.getAttribute('aria-label'),
      el.getAttribute('aria-placeholder'),
      el.getAttribute('name'),
      el.closest('[data-testid]')?.getAttribute('data-testid')
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    if (/title|标题|タイトル|título|titre/.test(attrs)) {
      return true;
    }

    // Check Draft.js sibling placeholder text in the same editor wrapper
    const wrapper = el.closest('.DraftEditor-root') || el.parentElement?.parentElement;
    if (wrapper) {
      const ph = wrapper.querySelector('.public-DraftEditorPlaceholder-root, [class*="placeholder" i]');
      const phText = (ph?.textContent || '').trim().toLowerCase();
      if (/^(add a title|title|添加标题|输入标题|标题|タイトルを追加)/.test(phText)) {
        return true;
      }
    }
    return false;
  }

  function unwrapInputTarget(el) {
    if (!el) return null;
    if (
      el.tagName === 'TEXTAREA' ||
      el.tagName === 'INPUT' ||
      el.getAttribute('contenteditable') === 'true'
    ) {
      return el;
    }
    return el.querySelector('textarea, input[type="text"], input:not([type]), [contenteditable="true"]');
  }

  function findArticleTitleInput(bodyEditor = null) {
    const directSelectors = [
      'textarea[data-testid="twitter-article-title"]',
      'input[data-testid="twitter-article-title"]',
      '[data-testid="twitter-article-title"][contenteditable="true"]',
      '[data-testid="twitter-article-title"]',
      '[data-testid="article-title"]',
      '[data-testid*="article-title" i]',
      'textarea[placeholder*="Add a title" i]',
      'textarea[placeholder*="Title" i]',
      'textarea[placeholder*="标题"]',
      'textarea[placeholder*="タイトル"]',
      'input[placeholder*="Add a title" i]',
      'input[placeholder*="Title" i]',
      'input[placeholder*="标题"]',
      '[contenteditable="true"][aria-label*="Add a title" i]',
      '[contenteditable="true"][aria-label*="Title" i]',
      '[contenteditable="true"][aria-label*="标题"]',
      '[contenteditable="true"][aria-placeholder*="title" i]',
      '[contenteditable="true"][aria-placeholder*="标题"]',
      'textarea[aria-label*="Title" i]',
      'textarea[aria-label*="标题"]',
      'textarea[name="title"]'
    ];

    for (const sel of directSelectors) {
      const nodes = Array.from(document.querySelectorAll(sel));
      for (const node of nodes) {
        const target = unwrapInputTarget(node);
        if (target && target !== bodyEditor && isVisibleElement(target)) {
          return target;
        }
      }
    }

    // Strategy 2: Find Draft.js placeholder container that says "Add a title" / "添加标题"
    const placeholders = Array.from(
      document.querySelectorAll('.public-DraftEditorPlaceholder-root, [class*="placeholder" i]')
    );
    for (const ph of placeholders) {
      const txt = (ph.textContent || '').trim().toLowerCase();
      if (/^(add a title|title|添加标题|输入标题|标题|タイトルを追加)/.test(txt)) {
        const root = ph.closest('.DraftEditor-root') || ph.parentElement?.parentElement;
        const target = unwrapInputTarget(root);
        if (target && target !== bodyEditor && isVisibleElement(target)) {
          return target;
        }
      }
    }

    // Strategy 3: Geometric fallback — visible textarea / large-font editable directly above bodyEditor inside main
    const scope = document.querySelector('main, [role="main"]') || document.body;
    const candidates = Array.from(
      scope.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]')
    ).filter((el) => {
      if (!isVisibleElement(el)) return false;
      if (el === bodyEditor || (bodyEditor && (el.contains(bodyEditor) || bodyEditor.contains(el)))) {
        return false;
      }
      const tid = (el.getAttribute('data-testid') || '').toLowerCase();
      if (tid.includes('search')) return false;
      return true;
    });

    if (bodyEditor && isVisibleElement(bodyEditor)) {
      const bodyTop = bodyEditor.getBoundingClientRect().top;
      const aboveBody = candidates
        .filter((el) => el.getBoundingClientRect().top < bodyTop - 4)
        .sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      if (aboveBody.length) {
        // Prefer textarea or high-font-size heading input closest above body
        const preferred = aboveBody.find((el) => {
          const fs = parseFloat(window.getComputedStyle(el).fontSize || '14');
          return el.tagName === 'TEXTAREA' || fs >= 22 || isLikelyTitleElement(el);
        });
        return preferred || aboveBody[0];
      }
    }

    // Last resort: first visible textarea inside main
    const firstTextarea = candidates.find((el) => el.tagName === 'TEXTAREA');
    return firstTextarea || null;
  }

  function findArticleBodyEditor() {
    const selectors = [
      '[data-testid="twitter-article-rich-text-editor"] [contenteditable="true"]',
      '[data-testid="twitter-article-body"] [contenteditable="true"]',
      '[data-testid="twitter-article-body"][contenteditable="true"]',
      '[data-testid="composer"] [contenteditable="true"]',
      '.DraftEditor-editorContainer [contenteditable="true"]',
      'main [role="textbox"][contenteditable="true"]',
      '[role="textbox"][contenteditable="true"]'
    ];

    const seen = new Set();
    const candidates = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (seen.has(el) || !isVisibleElement(el)) continue;
        seen.add(el);
        if (isLikelyTitleElement(el)) continue;
        candidates.push(el);
      }
    }

    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];

    // Prefer the editor positioned lower on the page (below title) or with larger box height
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.top - ra.top;
    });
    return candidates[0];
  }

  async function fillArticleTitle(titleInput, title) {
    const cleanTitle = String(title || '').replace(/\r?\n+/g, ' ').trim();
    if (!cleanTitle || !titleInput) return false;

    titleInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    titleInput.focus();
    titleInput.click();
    await sleep(100);

    if (titleInput.tagName === 'TEXTAREA' || titleInput.tagName === 'INPUT') {
      // Clear existing text cleanly
      setNativeValue(titleInput, '');
      await sleep(50);

      // Method 1: Native value setter + InputEvent (React controlled textarea standard)
      const proto =
        titleInput.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor && descriptor.set) {
        descriptor.set.call(titleInput, cleanTitle);
      } else {
        titleInput.value = cleanTitle;
      }

      try {
        titleInput.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            cancelable: true,
            inputType: 'insertText',
            data: cleanTitle
          })
        );
      } catch {
        titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
      titleInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(120);

      if ((titleInput.value || '').trim() === cleanTitle) {
        return true;
      }

      // Method 2: execCommand insertText fallback
      titleInput.focus();
      titleInput.select();
      document.execCommand('insertText', false, cleanTitle);
      titleInput.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(120);
      return (titleInput.value || '').trim().length > 0;
    }

    // Contenteditable / Draft.js title field
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(titleInput);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
    } catch {
      // Ignore
    }
    await sleep(60);
    await insertContentIntoDraftEditor(titleInput, { plain: cleanTitle });
    return getCleanEditorTextLength(titleInput) > 0;
  }

  function pressEnterInEditor(editor) {
    moveCaretToEnd(editor);
    try {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })
      );
      editor.dispatchEvent(
        new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertParagraph' })
      );
      editor.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true })
      );
    } catch {
      document.execCommand('insertParagraph', false);
    }
  }

  function getLastBlockElement(editor) {
    const blocks = editor.querySelectorAll('[data-block="true"], h1, h2, h3, p, blockquote, pre');
    if (blocks.length) return blocks[blocks.length - 1];
    return editor.lastElementChild;
  }

  function isElementRenderedAsHeading(blockEl, bodyFontSize = 16) {
    if (!blockEl) return false;
    if (/^H[1-3]$/.test(blockEl.tagName)) return true;
    if (blockEl.querySelector('h1, h2, h3')) return true;
    const cls = (blockEl.className || '').toLowerCase();
    if (cls.includes('header-one') || cls.includes('header-two') || cls.includes('heading')) {
      return true;
    }
    const textNode = blockEl.querySelector('span[data-text="true"]') || blockEl;
    const fs = parseFloat(window.getComputedStyle(textNode).fontSize || '0');
    const fw = parseInt(window.getComputedStyle(textNode).fontWeight || '400', 10);
    return fs >= bodyFontSize + 3 || (fs >= bodyFontSize + 2 && fw >= 600);
  }

  function findArticleHeadingStyleButton(level) {
    // Look for X Articles toolbar buttons / dropdown items for Heading / Subheading
    const buttons = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"]'));
    const level1Re = /^(heading|h1|h2|标题|大标题)$/i;
    const level2Re = /^(subheading|h2|h3|副标题|小标题)$/i;
    const targetRe = level === 1 ? level1Re : level2Re;
    return buttons.find((btn) => {
      if (!isVisibleElement(btn)) return false;
      const text = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
      return targetRe.test(text);
    });
  }

  async function selectAndDeleteLastBlock(editor) {
    const lastBlock = getLastBlockElement(editor);
    if (!lastBlock) return;
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(lastBlock);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
      await sleep(80);
    } catch {
      // Ignore
    }
  }

  async function insertHeadingIntoArticleEditor(editor, seg, preferredHeadingTagRef, baseFontSize) {
    const currentLen = getCleanEditorTextLength(editor);
    if (currentLen > 0) {
      pressEnterInEditor(editor);
      await sleep(100);
    }

    // Build ordered HTML tag attempts based on learned preference (h2 -> h1 for level 1; h3 -> h2 for level 2)
    const tagOrder =
      seg.level === 1
        ? (preferredHeadingTagRef.level1 === 'h1' ? ['h1', 'h2'] : ['h2', 'h1'])
        : (preferredHeadingTagRef.level2 === 'h2' ? ['h2', 'h3'] : ['h3', 'h2']);

    const htmlByTag = {
      h1: seg.h1Html || `<h1>${seg.text}</h1>`,
      h2: seg.h2Html || `<h2>${seg.text}</h2>`,
      h3: seg.h3Html || `<h3>${seg.text}</h3>`
    };

    for (let attempt = 0; attempt < tagOrder.length; attempt++) {
      const tag = tagOrder[attempt];
      await insertContentIntoDraftEditor(editor, {
        plain: seg.text,
        html: htmlByTag[tag]
      });
      await sleep(160);

      const lastBlock = getLastBlockElement(editor);
      if (isElementRenderedAsHeading(lastBlock, baseFontSize)) {
        if (seg.level === 1) {
          preferredHeadingTagRef.level1 = tag;
          preferredHeadingTagRef.level2 = tag === 'h1' ? 'h2' : 'h3';
        } else {
          preferredHeadingTagRef.level2 = tag;
        }
        preferredHeadingTagRef.nativeHtmlVerified = true;
        return;
      }

      // If this wasn't rendered as a heading and we have another tag to try, replace it
      if (attempt < tagOrder.length - 1) {
        await selectAndDeleteLastBlock(editor);
      }
    }

    // Fallback: try clicking X Articles toolbar Heading / Subheading button on the current block
    const styleBtn = findArticleHeadingStyleButton(seg.level);
    if (styleBtn) {
      const lastBlock = getLastBlockElement(editor);
      if (lastBlock) {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(lastBlock);
          sel.removeAllRanges();
          sel.addRange(range);
          styleBtn.click();
          await sleep(120);
          moveCaretToEnd(editor);
          return;
        } catch {
          // Ignore
        }
      }
    }

    // Final fallback: Markdown shortcut trigger (`# ` / `## `) which X Articles Draft.js supports natively
    await selectAndDeleteLastBlock(editor);
    const mdPrefix = seg.level === 1 ? '# ' : '## ';
    moveCaretToEnd(editor);
    document.execCommand('insertText', false, mdPrefix);
    await sleep(90);
    document.execCommand('insertText', false, seg.text);
    await sleep(120);
  }

  function countEditorMediaNodes(editor) {
    return editor.querySelectorAll('img, figure, [data-testid*="media" i]').length;
  }

  function findArticleCoverFileInput(bodyEditor) {
    const allInputs = Array.from(document.querySelectorAll('input[type="file"][accept*="image"]'));
    if (!allInputs.length) return null;

    // Prefer a file input associated with cover/header area above bodyEditor
    const bodyTop = bodyEditor ? bodyEditor.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
    for (const inp of allInputs) {
      const testId = (inp.getAttribute('data-testid') || '').toLowerCase();
      const aria = (inp.getAttribute('aria-label') || '').toLowerCase();
      if (testId.includes('cover') || testId.includes('header') || aria.includes('cover') || aria.includes('header') || aria.includes('封面')) {
        return inp;
      }
      const parentRect = inp.parentElement?.getBoundingClientRect();
      if (parentRect && parentRect.height > 0 && parentRect.top < bodyTop - 10) {
        return inp;
      }
    }

    // In X Articles, when 2 image inputs exist, the first is usually header/cover media and the last is inline body media
    if (allInputs.length >= 2) {
      return allInputs[0];
    }
    return null;
  }

  async function uploadArticleCoverImage(coverUrl, bodyEditor) {
    if (!coverUrl) return false;
    const coverInput = findArticleCoverFileInput(bodyEditor);
    if (!coverInput) return false;

    const file = await getPreparedImageFile(coverUrl, 0);
    const scope = document.querySelector('main, [role="main"]') || document.body;
    const beforeImgs = scope.querySelectorAll('img[src^="blob:"], img[src*="pbs.twimg.com"]').length;

    try {
      coverInput.value = '';
    } catch {
      // Ignore
    }
    const dt = new DataTransfer();
    dt.items.add(file);
    coverInput.files = dt.files;
    coverInput.dispatchEvent(new Event('change', { bubbles: true }));

    const mounted = await waitForCondition(
      () => scope.querySelectorAll('img[src^="blob:"], img[src*="pbs.twimg.com"]').length > beforeImgs,
      5500,
      180
    );
    await sleep(mounted ? 400 : 800);
    return mounted;
  }

  async function insertImageIntoArticleEditor(editor, imageSegment, index) {
    const file = await getPreparedImageFile(imageSegment.url, index);
    moveCaretToEnd(editor);

    const imgCountBefore = countEditorMediaNodes(editor);

    // Strategy 1: Paste image File directly into Draft.js / X Articles body
    let pasted = false;
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEv = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      editor.dispatchEvent(pasteEv);
      pasted = true;
    } catch {
      pasted = false;
    }

    let mounted = false;
    if (pasted) {
      mounted = await waitForCondition(
        () => countEditorMediaNodes(editor) > imgCountBefore,
        3200,
        150
      );
    }

    // Compare against imgCountBefore so 2nd+ images also fall back cleanly when paste is ignored
    if (!mounted) {
      const fileInputs = Array.from(
        document.querySelectorAll('input[type="file"][accept*="image"]')
      );
      // Prefer an image input that is NOT the cover image input (usually the second one or toolbar one)
      const targetInput = fileInputs.length > 1 ? fileInputs[fileInputs.length - 1] : fileInputs[0];
      if (targetInput) {
        try {
          targetInput.value = '';
        } catch {
          // Ignore
        }
        const dt = new DataTransfer();
        dt.items.add(file);
        targetInput.files = dt.files;
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        mounted = await waitForCondition(
          () => countEditorMediaNodes(editor) > imgCountBefore,
          5000,
          160
        );
      }
    }

    await sleep(mounted ? 350 : 600);

    // Move caret below inserted media block by pressing Enter
    pressEnterInEditor(editor);
    await sleep(140);

    // Append optional image caption in italic below image
    if (imageSegment.caption) {
      const safeCap = String(imageSegment.caption)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      await insertContentIntoDraftEditor(editor, {
        plain: imageSegment.caption,
        html: `<p><em>${safeCap}</em></p>`
      });
      await sleep(140);
    }
  }

  async function importArticle(article, options = {}) {
    const { clearBeforeImport = true } = options;
    if ((article?.segments?.length || 0) > MAX_IMPORT_SEGMENTS) {
      throw new Error(`文章分段数超过安全上限（${MAX_IMPORT_SEGMENTS} 段），请使用内容块筛选拆分后再导入。`);
    }
    reportProgress('准备中', 5, '正在定位 X Articles 编辑器...');

    // Background-prefetch cover + inline images immediately while preparing editor & typing title
    prefetchedImageFiles.clear();
    const articleImgUrls = [
      ...(article.coverUrl ? [article.coverUrl] : []),
      ...(article.segments || []).filter((s) => s.type === 'image').map((s) => s.url)
    ];
    if (articleImgUrls.length) {
      prefetchImageUrls(articleImgUrls, 3);
    }

    // If user is on articles list page, see if there is a "Write" / "Create" button
    let bodyEditor = await waitForSelector(() => findArticleBodyEditor(), 5000);
    if (!bodyEditor) {
      const writeBtn = Array.from(document.querySelectorAll('a, button')).find((el) => {
        const txt = (el.innerText || el.getAttribute('aria-label') || '').trim().toLowerCase();
        return txt === 'write' || txt === 'create' || txt === '撰写' || txt === '写文章';
      });
      if (writeBtn) {
        writeBtn.click();
        bodyEditor = await waitForSelector(() => findArticleBodyEditor(), 9000);
      }
    }

    if (!bodyEditor) {
      throw new Error(
        '未检测到 X Articles 编辑器。请确认你的 X 账号已开通 Articles（Premium）并已进入新建文章编辑界面。'
      );
    }

    const baseFontSize = parseFloat(window.getComputedStyle(bodyEditor).fontSize || '16') || 16;

    // 0. Clear existing body content if clearBeforeImport is enabled
    if (clearBeforeImport) {
      reportProgress('清理旧内容', 8, '正在清空编辑器原有内容...');
      await clearEditableElement(bodyEditor);
    }

    // 1. Upload optional cover image
    if (article.coverUrl) {
      reportProgress('上传封面', 10, '正在上传文章封面图...');
      try {
        await uploadArticleCoverImage(article.coverUrl, bodyEditor);
      } catch (err) {
        console.warn('[Notion->X] Cover image upload skipped:', err);
      }
    }

    // 2. Wait for and fill article title input
    let titleFilled = false;
    if (article.title) {
      reportProgress('写入标题', 14, '正在自动适配并填入文章主标题...');
      const titleInput = await waitForSelector(() => findArticleTitleInput(bodyEditor), 4000);
      if (titleInput) {
        titleFilled = await fillArticleTitle(titleInput, article.title);
        await sleep(220);
      } else {
        console.warn('[Notion->X] Could not locate X Articles title input.');
      }
    }

    // 3. Fill body segments sequentially with smart heading probe + batch HTML paste optimization
    const segments = article.segments || [];
    const total = Math.max(segments.length, 1);
    const preferredHeadingTagRef = { level1: 'h2', level2: 'h3', nativeHtmlVerified: false };

    const getHeadingHtmlForSeg = (seg) => {
      const tag = seg.level === 1 ? preferredHeadingTagRef.level1 : preferredHeadingTagRef.level2;
      if (tag === 'h1') return seg.h1Html || `<h1>${seg.text}</h1>`;
      if (tag === 'h2') return seg.h2Html || `<h2>${seg.text}</h2>`;
      return seg.h3Html || `<h3>${seg.text}</h3>`;
    };

    for (let i = 0; i < segments.length; i++) {
      checkCancelled();
      const seg = segments[i];
      const pct = Math.round(((i + 1) / total) * 80) + 16;

      if (seg.type === 'image') {
        reportProgress('上传插图', pct, `正在插入文章图片 (${i + 1}/${segments.length})...`);
        try {
          await insertImageIntoArticleEditor(bodyEditor, seg, i);
        } catch (err) {
          console.warn('[Notion->X] Article image upload failed:', seg.url, err);
        }
        continue;
      }

      // After first heading verifies native HTML heading paste works, batch consecutive heading + html runs up to next image
      if (preferredHeadingTagRef.nativeHtmlVerified) {
        const htmlBatch = [];
        const plainBatch = [];
        const startIdx = i;
        while (i < segments.length && segments[i].type !== 'image') {
          const cur = segments[i];
          if (cur.type === 'heading') {
            htmlBatch.push(getHeadingHtmlForSeg(cur));
            plainBatch.push(cur.text);
          } else {
            htmlBatch.push(cur.html);
            plainBatch.push(cur.plain);
          }
          i += 1;
        }
        i -= 1; // compensate loop increment

        reportProgress(
          '极速写入',
          Math.round(((i + 1) / total) * 80) + 16,
          `正在合并写入富文本段 (${startIdx + 1}-${i + 1}/${segments.length})...`
        );
        if (getCleanEditorTextLength(bodyEditor) > 0 && startIdx > 0 && segments[startIdx - 1].type !== 'image') {
          pressEnterInEditor(bodyEditor);
          await sleep(80);
        }
        await insertContentIntoDraftEditor(bodyEditor, {
          plain: plainBatch.join('\n\n'),
          html: htmlBatch.join('\n')
        });
        await sleep(240);
        continue;
      }

      if (seg.type === 'heading') {
        reportProgress('写入标题', pct, `正在探测并适配章节标题 (${i + 1}/${segments.length})...`);
        await insertHeadingIntoArticleEditor(bodyEditor, seg, preferredHeadingTagRef, baseFontSize);
        await sleep(160);
      } else if (seg.type === 'html') {
        reportProgress('写入正文', pct, `正在填入富文本片段 (${i + 1}/${segments.length})...`);
        if (getCleanEditorTextLength(bodyEditor) > 0 && i > 0 && segments[i - 1].type === 'heading') {
          pressEnterInEditor(bodyEditor);
          await sleep(90);
        }
        await insertContentIntoDraftEditor(bodyEditor, {
          plain: seg.plain,
          html: seg.html
        });
        await sleep(220);
      }
    }

    const doneMsg =
      article.title && !titleFilled
        ? '正文已导入，但未定位到页面顶部主标题框，请将标题手动粘贴到顶部标题栏。'
        : '已将文章主标题、章节标题与正文导入到 X Articles 编辑器，请检查排版后手动发布。';

    reportProgress('完成', 100, doneMsg);
    return { ok: true, segments: segments.length, titleFilled };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return;
    if (sender?.id && sender.id !== chrome.runtime.id) return;

    if (message.type === 'PING_X_IMPORTER') {
      const bodyEditor = findArticleBodyEditor();
      const titleInput = findArticleTitleInput(bodyEditor);
      const coverInput = findArticleCoverFileInput(bodyEditor);
      const tweetBox = findTweetTextarea(0);
      const addTweetBtn = findAddTweetButton();
      const anyFileInput = document.querySelector(
        'input[type="file"][data-testid="fileInput"], input[type="file"][accept*="image"]'
      );
      sendResponse({
        ok: true,
        url: window.location.href,
        isArticleEditor: !!bodyEditor,
        isTweetEditor: !!tweetBox,
        diagnostics: {
          url: window.location.href,
          hasTitleInput: !!titleInput,
          titleTag: titleInput ? titleInput.tagName.toLowerCase() : '',
          hasBodyEditor: !!bodyEditor,
          hasCoverInput: !!coverInput,
          hasTweetTextarea: !!tweetBox,
          hasAddTweetButton: !!addTweetBtn,
          hasFileInput: !!anyFileInput
        }
      });
      return;
    }

    if (message.type === 'CANCEL_X_IMPORT') {
      cancelRequested = true;
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'RUN_X_IMPORT') {
      cancelRequested = false;
      (async () => {
        try {
          const opts = message.options || {};
          if (message.mode === 'article') {
            const res = await importArticle(message.payload, opts);
            sendResponse(res);
          } else {
            const res = await importThreadOrSingle(message.payload.tweets, opts);
            sendResponse(res);
          }
        } catch (err) {
          const msg = err?.message === 'IMPORT_CANCELLED' ? '已取消导入' : (err?.message || String(err));
          reportProgress('错误', 0, msg);
          sendResponse({ ok: false, error: msg });
        } finally {
          // Always release prefetched media File references from X tab memory after import finishes or fails
          prefetchedImageFiles.clear();
        }
      })();
      return true; // keep message channel open for async sendResponse
    }
  });
})();
