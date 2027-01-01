import {
  countXWeightedLength,
  formatToThread,
  renumberThreadTweets,
  formatToSinglePost,
  formatToXArticle,
  formatToMarkdown
} from './core/formatter.js';
import {
  renderCodeCardToDataUrl,
  renderTableCardToDataUrl
} from './core/card-renderer.js';

// Application State
const state = {
  doc: null,
  mode: 'thread', // 'thread' | 'single' | 'article'
  selectedImageIds: new Set(),
  excludedBlockIds: new Set(),
  renderedCardMap: {}, // blockId -> PNG dataUrl for code/table cards
  cardRenderCache: new Map(), // cacheKey -> PNG dataUrl (avoids re-rendering Canvas on every tweak)
  imageDataUrls: new Map(), // url -> dataUrl for CORS-free preview
  inFlightPreviews: new Map(), // url -> Promise<string>
  failedImageUrls: new Set(),
  dirtyModes: { thread: true, single: true, article: true },
  threadTweets: [],
  singlePost: { text: '', images: [], charCount: 0 },
  articleData: null,
  manualEdits: { thread: false, single: false },
  importing: false,
  history: []
};

function debounce(fn, waitMs = 150) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), waitMs);
  };
}

// DOM References
const el = {
  tabContextBadge: document.getElementById('tabContextBadge'),
  btnToggleSettings: document.getElementById('btnToggleSettings'),
  btnRefreshTab: document.getElementById('btnRefreshTab'),
  settingsPanel: document.getElementById('settingsPanel'),
  optFloatingBtn: document.getElementById('optFloatingBtn'),
  optCjkSpacing: document.getElementById('optCjkSpacing'),
  btnDiagnoseX: document.getElementById('btnDiagnoseX'),
  btnClearData: document.getElementById('btnClearData'),
  diagnoseResult: document.getElementById('diagnoseResult'),
  notionUrlInput: document.getElementById('notionUrlInput'),
  btnParseUrl: document.getElementById('btnParseUrl'),
  btnExtractTab: document.getElementById('btnExtractTab'),
  historyContainer: document.getElementById('historyContainer'),
  historyList: document.getElementById('historyList'),
  loadingBanner: document.getElementById('loadingBanner'),
  loadingText: document.getElementById('loadingText'),
  emptyState: document.getElementById('emptyState'),
  workspace: document.getElementById('workspace'),
  docTitleInput: document.getElementById('docTitleInput'),
  docEngineBadge: document.getElementById('docEngineBadge'),
  docStats: document.getElementById('docStats'),
  imageManager: document.getElementById('imageManager'),
  imageManagerTitle: document.getElementById('imageManagerTitle'),
  imageStrip: document.getElementById('imageStrip'),
  btnSelectAllImgs: document.getElementById('btnSelectAllImgs'),
  btnDeselectAllImgs: document.getElementById('btnDeselectAllImgs'),
  blockFilterSummary: document.getElementById('blockFilterSummary'),
  btnSelectAllBlocks: document.getElementById('btnSelectAllBlocks'),
  btnInvertBlocks: document.getElementById('btnInvertBlocks'),
  blockFilterList: document.getElementById('blockFilterList'),
  modeTabs: Array.from(document.querySelectorAll('.mode-tab')),
  threadOptionsRow: document.getElementById('threadOptionsRow'),
  articleOptionsRow: document.getElementById('articleOptionsRow'),
  optCoverMode: document.getElementById('optCoverMode'),
  optMaxChars: document.getElementById('optMaxChars'),
  optNumbering: document.getElementById('optNumbering'),
  optIncludeTitleWrap: document.getElementById('optIncludeTitleWrap'),
  optIncludeTitle: document.getElementById('optIncludeTitle'),
  optNormalizeHeadingsWrap: document.getElementById('optNormalizeHeadingsWrap'),
  optNormalizeHeadings: document.getElementById('optNormalizeHeadings'),
  optIncludeImages: document.getElementById('optIncludeImages'),
  optIncludeSource: document.getElementById('optIncludeSource'),
  optTableToCard: document.getElementById('optTableToCard'),
  optCodeToCard: document.getElementById('optCodeToCard'),
  optClearBeforeImport: document.getElementById('optClearBeforeImport'),
  templateDrawer: document.getElementById('templateDrawer'),
  optHookPrefix: document.getElementById('optHookPrefix'),
  optClosingSuffix: document.getElementById('optClosingSuffix'),
  previewThread: document.getElementById('previewThread'),
  threadSummary: document.getElementById('threadSummary'),
  threadDirtyBadge: document.getElementById('threadDirtyBadge'),
  btnResetThread: document.getElementById('btnResetThread'),
  threadList: document.getElementById('threadList'),
  btnAddTweet: document.getElementById('btnAddTweet'),
  previewSingle: document.getElementById('previewSingle'),
  singleCharBadge: document.getElementById('singleCharBadge'),
  singleDirtyBadge: document.getElementById('singleDirtyBadge'),
  btnResetSingle: document.getElementById('btnResetSingle'),
  singlePremiumHint: document.getElementById('singlePremiumHint'),
  singleTextArea: document.getElementById('singleTextArea'),
  singleImagesPreview: document.getElementById('singleImagesPreview'),
  previewArticle: document.getElementById('previewArticle'),
  articleSummary: document.getElementById('articleSummary'),
  articlePreviewBox: document.getElementById('articlePreviewBox'),
  actionFooter: document.getElementById('actionFooter'),
  progressBarWrap: document.getElementById('progressBarWrap'),
  progressText: document.getElementById('progressText'),
  progressFill: document.getElementById('progressFill'),
  btnCancelImport: document.getElementById('btnCancelImport'),
  btnImportToX: document.getElementById('btnImportToX'),
  btnCopyContent: document.getElementById('btnCopyContent'),
  btnExportMd: document.getElementById('btnExportMd'),
  btnDownloadImgs: document.getElementById('btnDownloadImgs'),
  toast: document.getElementById('toast')
};

let toastTimer = null;
function showToast(msg, type = 'info') {
  el.toast.textContent = msg;
  el.toast.className = `toast ${type}`;
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.add('hidden');
  }, 3600);
}

function setLoading(active, text = '正在解析 Notion 页面...') {
  el.loadingText.textContent = text;
  el.loadingBanner.classList.toggle('hidden', !active);
  el.btnParseUrl.disabled = active;
  el.btnExtractTab.disabled = active;
}

async function refreshTabContext() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TAB_INFO' });
    if (!res?.ok || !res.info) return;
    const { url, isNotion, isX } = res.info;
    el.tabContextBadge.className = 'brand-sub';
    if (isNotion) {
      el.tabContextBadge.textContent = '已检测到 Notion 页面';
      el.tabContextBadge.classList.add('is-notion');
      if (!el.notionUrlInput.value && url) {
        el.notionUrlInput.placeholder = url;
      }
    } else if (isX) {
      el.tabContextBadge.textContent = '当前位于 X 页面，可直接导入';
      el.tabContextBadge.classList.add('is-x');
    } else {
      el.tabContextBadge.textContent = '粘贴 Notion 公开链接开始';
    }
  } catch {
    el.tabContextBadge.textContent = '就绪';
  }
}

async function loadHistory() {
  const data = await chrome.storage.local.get(['parseHistory']);
  const rawList = Array.isArray(data.parseHistory) ? data.parseHistory : [];
  state.history = rawList
    .filter((item) => item && typeof item.url === 'string' && /^https:\/\//i.test(item.url))
    .slice(0, 5)
    .map((item) => ({
      url: item.url.slice(0, 512),
      title: String(item.title || item.url).slice(0, 120),
      ts: Number(item.ts) || 0
    }));
  renderHistory();
}

async function saveHistory(url, title) {
  if (!url) return;
  const filtered = state.history.filter((item) => item.url !== url);
  filtered.unshift({ url, title: title || url, ts: Date.now() });
  state.history = filtered.slice(0, 5);
  await chrome.storage.local.set({ parseHistory: state.history });
  renderHistory();
}

function renderHistory() {
  if (!state.history.length) {
    el.historyContainer.classList.add('hidden');
    return;
  }
  el.historyContainer.classList.remove('hidden');
  el.historyList.innerHTML = '';
  for (const item of state.history) {
    const btn = document.createElement('button');
    btn.className = 'history-chip';
    btn.textContent = item.title || item.url;
    btn.title = item.url;
    btn.addEventListener('click', () => {
      el.notionUrlInput.value = item.url;
      parseByUrl(item.url);
    });
    el.historyList.appendChild(btn);
  }
}

async function resolvePreviewImageSrc(url, forceRetry = false) {
  if (!url) return '';
  if (url.startsWith('data:image/')) return url;
  if (!forceRetry && state.imageDataUrls.has(url)) {
    return state.imageDataUrls.get(url);
  }
  if (!forceRetry && state.inFlightPreviews.has(url)) {
    return state.inFlightPreviews.get(url);
  }

  const task = (async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_AS_DATAURL', url });
      if (res?.ok && res.dataUrl) {
        if (state.imageDataUrls.size >= 60) {
          const oldestKey = state.imageDataUrls.keys().next().value;
          state.imageDataUrls.delete(oldestKey);
        }
        state.imageDataUrls.set(url, res.dataUrl);
        state.failedImageUrls.delete(url);
        return res.dataUrl;
      }
      state.failedImageUrls.add(url);
    } catch {
      state.failedImageUrls.add(url);
    }
    return '';
  })();

  state.inFlightPreviews.set(url, task);
  try {
    return await task;
  } finally {
    state.inFlightPreviews.delete(url);
  }
}

function hydrateImageElements(container) {
  const imgs = Array.from(container.querySelectorAll('img[data-src]'));
  if (!imgs.length) return;

  // Concurrency-limited hydration (4 concurrent IPC fetches max) + async image decoding
  let cursor = 0;
  const maxWorkers = Math.min(4, imgs.length);
  const runWorker = async () => {
    while (cursor < imgs.length) {
      const imgEl = imgs[cursor++];
      if (!imgEl.isConnected) continue;
      imgEl.decoding = 'async';
      imgEl.loading = 'lazy';
      const raw = imgEl.getAttribute('data-src');
      if (!raw) continue;
      const resolved = await resolvePreviewImageSrc(raw);
      if (!imgEl.isConnected) continue;
      if (resolved) {
        imgEl.src = resolved;
        const card = imgEl.closest('.img-thumb-card');
        if (card) {
          card.classList.remove('failed');
          card.querySelector('.img-retry-badge')?.remove();
        }
      } else {
        const card = imgEl.closest('.img-thumb-card');
        if (card && !card.querySelector('.img-retry-badge')) {
          card.classList.add('failed');
          const retry = document.createElement('span');
          retry.className = 'img-retry-badge';
          retry.textContent = '重试';
          retry.title = '图片加载失败，点击重新拉取';
          retry.addEventListener('click', async (ev) => {
            ev.stopPropagation();
            retry.textContent = '...';
            const fresh = await resolvePreviewImageSrc(raw, true);
            if (fresh) {
              imgEl.src = fresh;
              card.classList.remove('failed');
              retry.remove();
            } else {
              retry.textContent = '重试';
              showToast('图片仍无法拉取，请检查网络或 Notion 权限', 'error');
            }
          });
          card.appendChild(retry);
        }
      }
    }
  };
  for (let i = 0; i < maxWorkers; i++) {
    runWorker();
  }
}

async function loadUserPrefs() {
  const data = await chrome.storage.local.get(['userPrefs', 'floatingBtnHidden']);
  el.optFloatingBtn.checked = !data.floatingBtnHidden;

  const prefs = data.userPrefs;
  if (!prefs || typeof prefs !== 'object') return;
  if (prefs.mode && ['thread', 'single', 'article'].includes(prefs.mode)) {
    state.mode = prefs.mode;
  }
  if (prefs.maxChars) el.optMaxChars.value = String(prefs.maxChars);
  if (prefs.numbering) el.optNumbering.value = prefs.numbering;
  if (prefs.coverMode) el.optCoverMode.value = prefs.coverMode;
  if (typeof prefs.includeTitle === 'boolean') el.optIncludeTitle.checked = prefs.includeTitle;
  if (typeof prefs.normalizeHeadings === 'boolean') el.optNormalizeHeadings.checked = prefs.normalizeHeadings;
  if (typeof prefs.includeImages === 'boolean') el.optIncludeImages.checked = prefs.includeImages;
  if (typeof prefs.includeSourceLink === 'boolean') el.optIncludeSource.checked = prefs.includeSourceLink;
  if (typeof prefs.tableToCard === 'boolean') el.optTableToCard.checked = prefs.tableToCard;
  if (typeof prefs.codeToCard === 'boolean') el.optCodeToCard.checked = prefs.codeToCard;
  if (typeof prefs.clearBeforeImport === 'boolean') el.optClearBeforeImport.checked = prefs.clearBeforeImport;
  if (typeof prefs.cjkSpacing === 'boolean') el.optCjkSpacing.checked = prefs.cjkSpacing;
  if (typeof prefs.hookPrefix === 'string') el.optHookPrefix.value = prefs.hookPrefix;
  if (typeof prefs.closingSuffix === 'string') el.optClosingSuffix.value = prefs.closingSuffix;
}

async function saveUserPrefs() {
  await chrome.storage.local.set({
    userPrefs: {
      mode: state.mode,
      maxChars: Number(el.optMaxChars.value) || 280,
      numbering: el.optNumbering.value,
      coverMode: el.optCoverMode.value,
      includeTitle: el.optIncludeTitle.checked,
      normalizeHeadings: el.optNormalizeHeadings.checked,
      includeImages: el.optIncludeImages.checked,
      includeSourceLink: el.optIncludeSource.checked,
      tableToCard: el.optTableToCard.checked,
      codeToCard: el.optCodeToCard.checked,
      clearBeforeImport: el.optClearBeforeImport.checked,
      cjkSpacing: el.optCjkSpacing.checked,
      hookPrefix: el.optHookPrefix.value,
      closingSuffix: el.optClosingSuffix.value
    }
  });
}

function rebuildRenderedCards() {
  state.renderedCardMap = {};
  if (!state.doc) return;
  const wantTable = el.optTableToCard.checked;
  const wantCode = el.optCodeToCard.checked;
  if (!wantTable && !wantCode) return;

  for (const blk of state.doc.blocks || []) {
    if (state.excludedBlockIds.has(blk.id)) continue;
    try {
      if (wantTable && blk.type === 'table' && blk.rows?.length) {
        const key = `tbl:${state.doc.pageId}:${blk.id}`;
        let url = state.cardRenderCache.get(key);
        if (!url) {
          url = renderTableCardToDataUrl({ rows: blk.rows });
          if (url) state.cardRenderCache.set(key, url);
        }
        if (url) state.renderedCardMap[blk.id] = url;
      } else if (wantCode && blk.type === 'code' && blk.code) {
        const key = `code:${state.doc.pageId}:${blk.id}`;
        let url = state.cardRenderCache.get(key);
        if (!url) {
          url = renderCodeCardToDataUrl({
            code: blk.code,
            language: blk.language,
            caption: blk.caption
          });
          if (url) state.cardRenderCache.set(key, url);
        }
        if (url) state.renderedCardMap[blk.id] = url;
      }
    } catch (err) {
      console.warn('[notion2x] Card render failed for block:', blk.id, err);
    }
  }
}

function getOptions() {
  return {
    maxChars: Number(el.optMaxChars.value) || 280,
    numbering: el.optNumbering.value,
    coverMode: el.optCoverMode.value,
    includeTitle: el.optIncludeTitle.checked,
    normalizeHeadings: el.optNormalizeHeadings.checked,
    includeImages: el.optIncludeImages.checked,
    includeSourceLink: el.optIncludeSource.checked,
    clearBeforeImport: el.optClearBeforeImport.checked,
    cjkSpacing: el.optCjkSpacing.checked,
    hookPrefix: el.optHookPrefix.value,
    closingSuffix: el.optClosingSuffix.value,
    selectedImageIds: Array.from(state.selectedImageIds),
    excludedBlockIds: Array.from(state.excludedBlockIds),
    renderedCardMap: state.renderedCardMap
  };
}

function loadDocument(doc) {
  state.doc = doc;
  state.selectedImageIds = new Set((doc.images || []).map((img) => img.id));
  state.excludedBlockIds = new Set();
  state.cardRenderCache.clear();
  state.manualEdits = { thread: false, single: false };
  state.dirtyModes = { thread: true, single: true, article: true };
  updateDirtyBadges();

  el.emptyState.classList.add('hidden');
  el.workspace.classList.remove('hidden');
  el.actionFooter.classList.remove('hidden');

  el.docTitleInput.value = doc.title || '';
  const engineLabel =
    doc.engine === 'notion-api'
      ? 'API 解析'
      : doc.engine === 'notion-dom'
      ? 'DOM 抓取'
      : '页面解析';
  el.docEngineBadge.textContent = engineLabel;

  const totalPlain = formatToSinglePost(doc, { includeTitle: false, includeImages: false }).text;
  el.docStats.textContent = `${doc.blocks?.length || 0} 个内容块 · 约 ${totalPlain.length} 字 · ${doc.images?.length || 0} 张图片`;

  renderImageManager();
  renderBlockFilter();
  rebuildOutputs();
}

function getBlockPreviewLabel(blk) {
  const typeNames = {
    heading: `H${blk.level || 2}`,
    paragraph: '段落',
    bulleted_list_item: '列表',
    numbered_list_item: '序号',
    to_do: '待办',
    quote: '引用',
    callout: '提示',
    code: '代码',
    table: '表格',
    image: '图片',
    divider: '分割线',
    bookmark: '链接'
  };
  let snippet = '';
  if (blk.richText) snippet = blk.richText.map((r) => r.text).join('').trim();
  else if (blk.code) snippet = blk.code.split('\n')[0].trim();
  else if (blk.type === 'table') snippet = `${blk.rows?.length || 0} 行表格`;
  else if (blk.type === 'image') snippet = blk.caption || '图片';
  else if (blk.type === 'bookmark') snippet = blk.title || blk.url;
  else if (blk.type === 'divider') snippet = '———';
  return { tag: typeNames[blk.type] || blk.type, snippet: snippet || '(空)' };
}

function renderBlockFilter() {
  const blocks = state.doc?.blocks || [];
  const activeCount = blocks.length - state.excludedBlockIds.size;
  el.blockFilterSummary.textContent = `筛选内容块（已选 ${activeCount} / ${blocks.length}）`;
  el.blockFilterList.innerHTML = '';

  blocks.forEach((blk) => {
    const { tag, snippet } = getBlockPreviewLabel(blk);
    const label = document.createElement('label');
    label.className = 'block-filter-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !state.excludedBlockIds.has(blk.id);
    cb.addEventListener('change', () => {
      if (cb.checked) state.excludedBlockIds.delete(blk.id);
      else state.excludedBlockIds.add(blk.id);
      el.blockFilterSummary.textContent = `筛选内容块（已选 ${blocks.length - state.excludedBlockIds.size} / ${blocks.length}）`;
      rebuildOutputs();
    });

    const tagSpan = document.createElement('span');
    tagSpan.className = 'block-type-tag';
    tagSpan.textContent = tag;

    const textSpan = document.createElement('span');
    textSpan.className = 'block-filter-text';
    textSpan.textContent = snippet;

    label.appendChild(cb);
    label.appendChild(tagSpan);
    label.appendChild(textSpan);
    el.blockFilterList.appendChild(label);
  });
}

function renderImageManager() {
  const images = state.doc?.images || [];
  if (!images.length) {
    el.imageManager.classList.add('hidden');
    el.btnDownloadImgs.disabled = true;
    return;
  }

  el.imageManager.classList.remove('hidden');
  el.btnDownloadImgs.disabled = false;
  el.imageManagerTitle.textContent = `文章图片（已选 ${state.selectedImageIds.size} / ${images.length}）`;
  el.imageStrip.innerHTML = '';

  images.forEach((img) => {
    const selected = state.selectedImageIds.has(img.id);
    const card = document.createElement('div');
    card.className = `img-thumb-card ${selected ? 'selected' : ''}`;
    card.title = img.caption || '点击勾选/取消导入此图片';

    const imgTag = document.createElement('img');
    imgTag.setAttribute('data-src', img.url);
    imgTag.alt = img.caption || '';

    const check = document.createElement('span');
    check.className = 'img-thumb-check';
    check.textContent = selected ? '✓' : '';

    card.appendChild(imgTag);
    card.appendChild(check);
    card.addEventListener('click', () => {
      if (state.selectedImageIds.has(img.id)) {
        state.selectedImageIds.delete(img.id);
      } else {
        state.selectedImageIds.add(img.id);
      }
      renderImageManager();
      rebuildOutputs();
    });

    el.imageStrip.appendChild(card);
  });

  hydrateImageElements(el.imageStrip);
}

function updateDirtyBadges() {
  el.threadDirtyBadge.classList.toggle('hidden', !state.manualEdits.thread);
  el.btnResetThread.classList.toggle('hidden', !state.manualEdits.thread);
  el.singleDirtyBadge.classList.toggle('hidden', !state.manualEdits.single);
  el.btnResetSingle.classList.toggle('hidden', !state.manualEdits.single);
}

function ensureModeBuilt(mode, { forceReset = false } = {}) {
  if (!state.doc) return;
  if (!forceReset && !state.dirtyModes[mode]) return;

  rebuildRenderedCards();
  const opts = getOptions();
  if (mode === 'thread') {
    if (forceReset || !state.manualEdits.thread) {
      state.threadTweets = formatToThread(state.doc, opts);
      if (forceReset) state.manualEdits.thread = false;
    }
    state.dirtyModes.thread = false;
  } else if (mode === 'single') {
    if (forceReset || !state.manualEdits.single) {
      state.singlePost = formatToSinglePost(state.doc, opts);
      if (forceReset) state.manualEdits.single = false;
    }
    state.dirtyModes.single = false;
  } else if (mode === 'article') {
    state.articleData = formatToXArticle(state.doc, opts);
    state.dirtyModes.article = false;
  }
}

function rebuildOutputs({ forceReset = false } = {}) {
  if (!state.doc) return;
  // Mark all modes dirty, but compute only the currently visible mode immediately (lazy for inactive tabs)
  state.dirtyModes = { thread: true, single: true, article: true };
  if (forceReset) {
    state.manualEdits = { thread: false, single: false };
  }
  ensureModeBuilt(state.mode, { forceReset });
  updateDirtyBadges();
  renderActiveMode();
}

function rebuildWithGuard() {
  if (!state.doc) return;
  const activeDirty =
    (state.mode === 'thread' && state.manualEdits.thread) ||
    (state.mode === 'single' && state.manualEdits.single);
  if (activeDirty) {
    const confirmed = window.confirm('当前模式已有手动修改的文案，是否按新设置重新排版（会覆盖手改内容）？');
    if (confirmed) {
      rebuildOutputs({ forceReset: true });
    } else {
      // Keep manual edits for the active mode, still refresh non-edited modes
      rebuildOutputs({ forceReset: false });
    }
    return;
  }
  rebuildOutputs({ forceReset: true });
}

function renderActiveMode() {
  if (state.doc) {
    ensureModeBuilt(state.mode);
  }
  el.modeTabs.forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.mode === state.mode);
  });

  el.threadOptionsRow.classList.toggle('hidden', state.mode !== 'thread');
  el.articleOptionsRow.classList.toggle('hidden', state.mode !== 'article');
  el.templateDrawer.classList.toggle('hidden', state.mode === 'article');
  el.optIncludeTitleWrap.classList.toggle('hidden', state.mode === 'article');
  el.optNormalizeHeadingsWrap.classList.toggle('hidden', state.mode !== 'article');

  el.previewThread.classList.toggle('hidden', state.mode !== 'thread');
  el.previewSingle.classList.toggle('hidden', state.mode !== 'single');
  el.previewArticle.classList.toggle('hidden', state.mode !== 'article');

  if (state.mode === 'thread') {
    el.btnImportToX.textContent = `一键导入 ${state.threadTweets.length} 条连推到 X`;
    renderThreadList();
  } else if (state.mode === 'single') {
    el.btnImportToX.textContent = '一键导入单条推文到 X';
    renderSinglePreview();
  } else {
    el.btnImportToX.textContent = '一键导入到 X Articles';
    renderArticlePreview();
  }
}

function renderThreadList() {
  const maxChars = Number(el.optMaxChars.value) || 280;
  const totalImgs = state.threadTweets.reduce((sum, t) => sum + (t.images?.length || 0), 0);
  el.threadSummary.textContent = `共 ${state.threadTweets.length} 条推文 · ${totalImgs} 张附图`;
  el.threadList.innerHTML = '';

  state.threadTweets.forEach((tweet, idx) => {
    const card = document.createElement('div');
    card.className = 'tweet-card';

    const header = document.createElement('div');
    header.className = 'tweet-card-header';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'tweet-index';
    titleSpan.textContent = `推文 #${idx + 1}`;

    const rightBox = document.createElement('div');
    rightBox.className = 'tweet-header-right';

    const countBadge = document.createElement('span');
    const weighted = countXWeightedLength(tweet.text);
    countBadge.className = `char-badge ${weighted > maxChars ? 'over' : ''}`;
    countBadge.textContent = `${weighted} / ${maxChars}`;

    rightBox.appendChild(countBadge);

    if (idx > 0) {
      const mergeBtn = document.createElement('button');
      mergeBtn.className = 'tweet-mini-btn';
      mergeBtn.textContent = '合并↑';
      mergeBtn.title = '合并到上一条推文';
      mergeBtn.addEventListener('click', () => {
        const prev = state.threadTweets[idx - 1];
        const cleanPrev = (prev.text || '').replace(/^\d+\/\d+\s*\n+/, '').replace(/\n+\d+\/\d+\s*$/, '').trim();
        const cleanCur = (tweet.text || '').replace(/^\d+\/\d+\s*\n+/, '').replace(/\n+\d+\/\d+\s*$/, '').trim();
        prev.text = [cleanPrev, cleanCur].filter(Boolean).join('\n\n');
        prev.images = [...(prev.images || []), ...(tweet.images || [])].slice(0, 4);
        state.threadTweets.splice(idx, 1);
        state.threadTweets = renumberThreadTweets(state.threadTweets, el.optNumbering.value);
        state.manualEdits.thread = true;
        updateDirtyBadges();
        renderThreadList();
        el.btnImportToX.textContent = `一键导入 ${state.threadTweets.length} 条连推到 X`;
      });
      rightBox.appendChild(mergeBtn);

      const upBtn = document.createElement('button');
      upBtn.className = 'tweet-mini-btn';
      upBtn.textContent = '↑';
      upBtn.title = '上移';
      upBtn.addEventListener('click', () => {
        const tmp = state.threadTweets[idx - 1];
        state.threadTweets[idx - 1] = state.threadTweets[idx];
        state.threadTweets[idx] = tmp;
        state.threadTweets = renumberThreadTweets(state.threadTweets, el.optNumbering.value);
        state.manualEdits.thread = true;
        updateDirtyBadges();
        renderThreadList();
      });
      rightBox.appendChild(upBtn);
    }

    if (idx < state.threadTweets.length - 1) {
      const downBtn = document.createElement('button');
      downBtn.className = 'tweet-mini-btn';
      downBtn.textContent = '↓';
      downBtn.title = '下移';
      downBtn.addEventListener('click', () => {
        const tmp = state.threadTweets[idx + 1];
        state.threadTweets[idx + 1] = state.threadTweets[idx];
        state.threadTweets[idx] = tmp;
        state.threadTweets = renumberThreadTweets(state.threadTweets, el.optNumbering.value);
        state.manualEdits.thread = true;
        updateDirtyBadges();
        renderThreadList();
      });
      rightBox.appendChild(downBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.className = 'link-btn danger-text';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      state.threadTweets.splice(idx, 1);
      state.threadTweets = renumberThreadTweets(state.threadTweets, el.optNumbering.value);
      state.manualEdits.thread = true;
      updateDirtyBadges();
      renderThreadList();
      el.btnImportToX.textContent = `一键导入 ${state.threadTweets.length} 条连推到 X`;
    });

    if (state.threadTweets.length > 1) {
      rightBox.appendChild(delBtn);
    }

    header.appendChild(titleSpan);
    header.appendChild(rightBox);

    const textarea = document.createElement('textarea');
    textarea.className = 'tweet-textarea';
    textarea.rows = Math.max(3, Math.min(8, Math.ceil((tweet.text || '').length / 36)));
    textarea.value = tweet.text || '';
    textarea.addEventListener('input', () => {
      tweet.text = textarea.value;
      state.manualEdits.thread = true;
      updateDirtyBadges();
      const len = countXWeightedLength(tweet.text);
      tweet.charCount = len;
      countBadge.textContent = `${len} / ${maxChars}`;
      countBadge.className = `char-badge ${len > maxChars ? 'over' : ''}`;
    });

    card.appendChild(header);
    card.appendChild(textarea);

    if (tweet.images && tweet.images.length > 0) {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'tweet-images';
      tweet.images.forEach((img, imgIdx) => {
        const box = document.createElement('div');
        box.className = 'mini-img-wrap';

        const imgEl = document.createElement('img');
        imgEl.setAttribute('data-src', img.url);
        imgEl.alt = img.caption || '';

        const rmBtn = document.createElement('button');
        rmBtn.className = 'mini-img-remove';
        rmBtn.textContent = '×';
        rmBtn.title = '从此推文移除图片';
        rmBtn.addEventListener('click', () => {
          tweet.images.splice(imgIdx, 1);
          renderThreadList();
        });

        box.appendChild(imgEl);
        box.appendChild(rmBtn);
        imgWrap.appendChild(box);
      });
      card.appendChild(imgWrap);
    }

    el.threadList.appendChild(card);
  });

  hydrateImageElements(el.threadList);
}

function renderSinglePreview() {
  el.singleTextArea.value = state.singlePost.text || '';
  updateSingleCharCount();

  el.singleImagesPreview.innerHTML = '';
  (state.singlePost.images || []).forEach((img, idx) => {
    const box = document.createElement('div');
    box.className = 'mini-img-wrap';

    const imgEl = document.createElement('img');
    imgEl.setAttribute('data-src', img.url);
    imgEl.alt = img.caption || '';

    const rmBtn = document.createElement('button');
    rmBtn.className = 'mini-img-remove';
    rmBtn.textContent = '×';
    rmBtn.addEventListener('click', () => {
      state.singlePost.images.splice(idx, 1);
      renderSinglePreview();
    });

    box.appendChild(imgEl);
    box.appendChild(rmBtn);
    el.singleImagesPreview.appendChild(box);
  });
  hydrateImageElements(el.singleImagesPreview);
}

function updateSingleCharCount() {
  const len = countXWeightedLength(state.singlePost.text || '');
  state.singlePost.charCount = len;
  el.singleCharBadge.textContent = `${len} 权重字符`;
  el.singleCharBadge.className = `char-badge ${len > 280 ? 'over' : ''}`;
  el.singlePremiumHint.classList.toggle('hidden', len <= 280);
}

const ALLOWED_PREVIEW_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE',
  'STRONG', 'EM', 'S', 'BR', 'A', 'FIGURE', 'IMG', 'FIGCAPTION'
]);

function buildSafeArticlePreviewFragment(rawHtml) {
  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(rawHtml || '<p>暂无正文内容</p>', 'text/html');
  const frag = document.createDocumentFragment();

  function cloneSafeNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.nodeValue || '');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;

    const tag = node.tagName.toUpperCase();
    if (!ALLOWED_PREVIEW_TAGS.has(tag)) {
      const span = document.createDocumentFragment();
      for (const child of node.childNodes) {
        const safeChild = cloneSafeNode(child);
        if (safeChild) span.appendChild(safeChild);
      }
      return span;
    }

    const out = document.createElement(tag.toLowerCase());
    if (tag === 'A') {
      const href = node.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        out.setAttribute('href', href);
        out.setAttribute('target', '_blank');
        out.setAttribute('rel', 'noopener noreferrer');
      }
    } else if (tag === 'IMG') {
      const src = node.getAttribute('src') || '';
      if (/^(https?:\/\/|data:image\/)/i.test(src)) {
        out.setAttribute('data-src', src);
      }
      out.setAttribute('alt', node.getAttribute('alt') || '');
    }

    for (const child of node.childNodes) {
      const safeChild = cloneSafeNode(child);
      if (safeChild) out.appendChild(safeChild);
    }
    return out;
  }

  for (const child of parsedDoc.body.childNodes) {
    const safeChild = cloneSafeNode(child);
    if (safeChild) frag.appendChild(safeChild);
  }
  return frag;
}

function renderArticlePreview() {
  const art = state.articleData;
  if (!art) return;
  const imgCount = (art.segments || []).filter((s) => s.type === 'image').length;
  const coverTag = art.coverUrl ? ' · 含封面图' : '';
  el.articleSummary.textContent = `约 ${art.wordCount} 权重字 · ${imgCount} 张内联插图${coverTag}`;

  el.articlePreviewBox.innerHTML = '';

  if (art.coverUrl) {
    const coverImg = document.createElement('img');
    coverImg.className = 'article-cover-preview';
    coverImg.setAttribute('data-src', art.coverUrl);
    coverImg.alt = '文章封面图';
    el.articlePreviewBox.appendChild(coverImg);
  }

  const safeTitle = document.createElement('h1');
  safeTitle.textContent = art.title || '';
  el.articlePreviewBox.appendChild(safeTitle);

  const bodyContainer = document.createElement('div');
  bodyContainer.appendChild(buildSafeArticlePreviewFragment(art.fullHtml));

  el.articlePreviewBox.appendChild(bodyContainer);
  hydrateImageElements(el.articlePreviewBox);
}

async function parseByUrl(url) {
  const trimmed = (url || '').trim();
  if (!trimmed) {
    showToast('请先输入 Notion 公开发布页面链接', 'error');
    return;
  }
  setLoading(true, '正在解析 Notion 公开页结构与图片...');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'PARSE_NOTION_URL', url: trimmed });
    if (!res?.ok || !res.doc) {
      throw new Error(res?.error || '解析失败');
    }
    loadDocument(res.doc);
    await saveHistory(trimmed, res.doc.title);
    showToast(`解析完成：${res.doc.title}`, 'success');
  } catch (err) {
    showToast(err.message || '解析失败', 'error');
  } finally {
    setLoading(false);
  }
}

async function extractCurrentTab() {
  setLoading(true, '正在抓取当前标签页 Notion 内容...');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'EXTRACT_ACTIVE_TAB' });
    if (!res?.ok || !res.doc) {
      throw new Error(res?.error || '抓取失败');
    }
    el.notionUrlInput.value = res.doc.sourceUrl || '';
    loadDocument(res.doc);
    if (res.doc.sourceUrl) {
      await saveHistory(res.doc.sourceUrl, res.doc.title);
    }
    showToast(`抓取完成：${res.doc.title}`, 'success');
  } catch (err) {
    showToast(err.message || '抓取当前页面失败', 'error');
  } finally {
    setLoading(false);
  }
}

async function startImportToX() {
  if (!state.doc || state.importing) return;

  let payload = null;
  if (state.mode === 'thread') {
    const tweets = state.threadTweets.filter((t) => (t.text || '').trim() || (t.images && t.images.length));
    if (!tweets.length) {
      showToast('没有可导入的推文', 'error');
      return;
    }
    payload = { tweets };
  } else if (state.mode === 'single') {
    if (!state.singlePost.text.trim() && !state.singlePost.images.length) {
      showToast('没有可导入的内容', 'error');
      return;
    }
    payload = {
      tweets: [
        {
          text: state.singlePost.text,
          images: state.singlePost.images
        }
      ]
    };
  } else {
    if (!state.articleData) return;
    payload = state.articleData;
  }

  state.importing = true;
  el.btnImportToX.disabled = true;
  el.progressBarWrap.classList.remove('hidden');
  el.progressFill.style.width = '5%';
  el.progressText.textContent = '正在打开或连接 X 编辑器...';

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'IMPORT_TO_X',
      mode: state.mode,
      payload,
      options: {
        clearBeforeImport: el.optClearBeforeImport.checked
      }
    });
    if (!res?.ok) {
      throw new Error(res?.error || '导入失败');
    }
    el.progressFill.style.width = '100%';
    if (state.mode === 'article' && res.result?.titleFilled === false) {
      el.progressText.textContent = '正文已导入，请将标题手动粘贴到页面顶部标题栏';
      showToast('正文已导入，但未定位到页面顶部主标题框', 'info');
    } else {
      el.progressText.textContent = '导入完成，请在 X 页面核对后发布';
      showToast('已成功导入到 X 编辑器', 'success');
    }
  } catch (err) {
    showToast(err.message || '导入失败', 'error');
    el.progressText.textContent = `导入中断：${err.message || ''}`;
  } finally {
    state.importing = false;
    el.btnImportToX.disabled = false;
    setTimeout(() => {
      if (!state.importing) {
        el.progressBarWrap.classList.add('hidden');
      }
    }, 3500);
  }
}

async function copyCurrentContent() {
  if (!state.doc) return;
  try {
    if (state.mode === 'article' && state.articleData) {
      // Serialize through the whitelist sanitizer so clipboard HTML never carries untrusted attributes
      const tempWrap = document.createElement('div');
      const h1 = document.createElement('h1');
      h1.textContent = state.articleData.title || '';
      tempWrap.appendChild(h1);
      const safeFrag = buildSafeArticlePreviewFragment(state.articleData.fullHtml);
      // Restore src from data-src on sanitized img nodes for rich clipboard output
      safeFrag.querySelectorAll('img[data-src]').forEach((imgEl) => {
        const src = imgEl.getAttribute('data-src');
        if (src && /^(https:\/\/|data:image\/)/i.test(src)) {
          imgEl.setAttribute('src', src);
        }
        imgEl.removeAttribute('data-src');
      });
      tempWrap.appendChild(safeFrag);

      const htmlBlob = new Blob([tempWrap.innerHTML], { type: 'text/html' });
      const plainBlob = new Blob(
        [`${state.articleData.title}\n\n${state.articleData.fullPlain}`],
        { type: 'text/plain' }
      );
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': plainBlob })
      ]);
      showToast('已复制富文本（可直接粘贴到 X Articles）', 'success');
    } else if (state.mode === 'single') {
      await navigator.clipboard.writeText(state.singlePost.text || '');
      showToast('已复制单条推文文本', 'success');
    } else {
      const joined = state.threadTweets
        .map((t, i) => `--- 推文 ${i + 1} ---\n${t.text}`)
        .join('\n\n');
      await navigator.clipboard.writeText(joined);
      showToast(`已复制全部 ${state.threadTweets.length} 条 Thread 文本`, 'success');
    }
  } catch (err) {
    showToast(`复制失败：${err.message}`, 'error');
  }
}

async function exportMarkdownFile() {
  if (!state.doc) return;
  try {
    const md = formatToMarkdown(state.doc, getOptions());
    const safeName =
      String(state.doc.title || 'notion-export')
        .replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, '_')
        .replace(/\.\.+/g, '_')
        .replace(/^\.+|\.+$/g, '')
        .trim()
        .slice(0, 60) || 'notion-export';
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已导出 ${safeName}.md`, 'success');
  } catch (err) {
    showToast(`导出 Markdown 失败：${err.message}`, 'error');
  }
}

async function downloadSelectedImages() {
  if (!state.doc) return;
  const selected = (state.doc.images || []).filter((img) => state.selectedImageIds.has(img.id));
  if (!selected.length) {
    showToast('当前未勾选任何图片', 'error');
    return;
  }
  el.btnDownloadImgs.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_IMAGES',
      title: state.doc.title,
      images: selected
    });
    if (!res?.ok) throw new Error(res?.error || '下载失败');
    showToast(`已开始下载 ${res.count} 张图片到 notion2x 目录`, 'success');
  } catch (err) {
    showToast(err.message || '下载图片失败', 'error');
  } finally {
    el.btnDownloadImgs.disabled = false;
  }
}

async function runXDiagnostics() {
  el.diagnoseResult.classList.remove('hidden');
  el.diagnoseResult.textContent = '正在检测当前标签页...';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'DIAGNOSE_X_TAB' });
    if (!res?.ok) throw new Error(res?.error || '检测失败');
    if (!res.isX) {
      el.diagnoseResult.textContent = '当前标签页不是 x.com，请先切换到 X 发推或 X Articles 页面后再检测。';
      return;
    }
    const d = res.diagnostics || {};
    const rows = [
      ['Articles 主标题框', d.hasTitleInput ? `就绪 (${d.titleTag || 'el'})` : '未检测到', d.hasTitleInput],
      ['Articles 正文编辑器', d.hasBodyEditor ? '就绪' : '未检测到', d.hasBodyEditor],
      ['Articles 封面上传控件', d.hasCoverInput ? '就绪' : '未检测到', d.hasCoverInput],
      ['发推输入框', d.hasTweetTextarea ? '就绪' : '未检测到', d.hasTweetTextarea],
      ['添加连推 (+) 按钮', d.hasAddTweetButton ? '就绪' : '未检测到', d.hasAddTweetButton],
      ['图片上传控件', d.hasFileInput ? '就绪' : '未检测到', d.hasFileInput]
    ];
    el.diagnoseResult.innerHTML = '';
    for (const [label, statusText, ok] of rows) {
      const row = document.createElement('div');
      row.className = 'diag-row';
      const l = document.createElement('span');
      l.textContent = label;
      const r = document.createElement('span');
      r.className = ok ? 'diag-ok' : 'diag-miss';
      r.textContent = statusText;
      row.appendChild(l);
      row.appendChild(r);
      el.diagnoseResult.appendChild(row);
    }
  } catch (err) {
    el.diagnoseResult.textContent = `检测失败：${err.message}`;
  }
}

// Event Bindings
el.btnToggleSettings.addEventListener('click', () => {
  const hidden = el.settingsPanel.classList.toggle('hidden');
  el.btnToggleSettings.classList.toggle('active', !hidden);
});

el.optFloatingBtn.addEventListener('change', async () => {
  const visible = el.optFloatingBtn.checked;
  await chrome.runtime.sendMessage({ type: 'SET_FLOATING_BTN_VISIBLE', visible }).catch(() => {});
  showToast(visible ? '已开启 Notion 页面悬浮按钮' : '已隐藏 Notion 页面悬浮按钮', 'info');
});

el.optCjkSpacing.addEventListener('change', () => {
  saveUserPrefs();
  rebuildWithGuard();
});

el.btnDiagnoseX.addEventListener('click', runXDiagnostics);

el.btnClearData.addEventListener('click', async () => {
  state.history = [];
  state.imageDataUrls.clear();
  state.failedImageUrls.clear();
  await chrome.storage.local.remove(['parseHistory']);
  await chrome.runtime.sendMessage({ type: 'CLEAR_CACHES' }).catch(() => {});
  renderHistory();
  showToast('已清空解析历史与图片缓存', 'success');
});

el.btnRefreshTab.addEventListener('click', refreshTabContext);

el.btnParseUrl.addEventListener('click', () => parseByUrl(el.notionUrlInput.value));
el.notionUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    parseByUrl(el.notionUrlInput.value);
  }
});

// Auto-trigger parsing when pasting a Notion URL into the input box
el.notionUrlInput.addEventListener('paste', (e) => {
  const pasted = (e.clipboardData?.getData('text') || '').trim();
  if (/^https?:\/\/.+(notion\.site|notion\.so|[0-9a-f]{32})/i.test(pasted)) {
    setTimeout(() => {
      if (el.notionUrlInput.value.trim() === pasted) {
        parseByUrl(pasted);
      }
    }, 60);
  }
});

el.btnExtractTab.addEventListener('click', extractCurrentTab);

const debouncedTitleRebuild = debounce(() => {
  rebuildOutputs({ forceReset: false });
}, 140);

const debouncedTemplateRebuild = debounce(() => {
  saveUserPrefs();
  rebuildOutputs({ forceReset: false });
}, 160);

el.docTitleInput.addEventListener('input', () => {
  if (!state.doc) return;
  state.doc.title = el.docTitleInput.value;
  debouncedTitleRebuild();
});

el.btnSelectAllImgs.addEventListener('click', () => {
  if (!state.doc) return;
  state.selectedImageIds = new Set((state.doc.images || []).map((i) => i.id));
  renderImageManager();
  rebuildWithGuard();
});

el.btnDeselectAllImgs.addEventListener('click', () => {
  state.selectedImageIds.clear();
  renderImageManager();
  rebuildWithGuard();
});

el.btnSelectAllBlocks.addEventListener('click', () => {
  state.excludedBlockIds.clear();
  renderBlockFilter();
  rebuildWithGuard();
});

el.btnInvertBlocks.addEventListener('click', () => {
  if (!state.doc) return;
  for (const blk of state.doc.blocks || []) {
    if (state.excludedBlockIds.has(blk.id)) state.excludedBlockIds.delete(blk.id);
    else state.excludedBlockIds.add(blk.id);
  }
  renderBlockFilter();
  rebuildWithGuard();
});

el.modeTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    state.mode = tab.dataset.mode;
    saveUserPrefs();
    renderActiveMode();
  });
});

[
  el.optMaxChars,
  el.optNumbering,
  el.optCoverMode,
  el.optIncludeTitle,
  el.optNormalizeHeadings,
  el.optIncludeImages,
  el.optIncludeSource,
  el.optTableToCard,
  el.optCodeToCard,
  el.optClearBeforeImport
].forEach((control) => {
  control.addEventListener('change', () => {
    saveUserPrefs();
    rebuildWithGuard();
  });
});

[el.optHookPrefix, el.optClosingSuffix].forEach((inputEl) => {
  inputEl.addEventListener('input', debouncedTemplateRebuild);
});

el.btnResetThread.addEventListener('click', () => {
  state.manualEdits.thread = false;
  state.dirtyModes.thread = true;
  ensureModeBuilt('thread', { forceReset: true });
  updateDirtyBadges();
  renderActiveMode();
  showToast('已重置为自动切分排版', 'info');
});

el.btnResetSingle.addEventListener('click', () => {
  state.manualEdits.single = false;
  state.dirtyModes.single = true;
  ensureModeBuilt('single', { forceReset: true });
  updateDirtyBadges();
  renderActiveMode();
  showToast('已重置为自动排版', 'info');
});

el.btnAddTweet.addEventListener('click', () => {
  state.threadTweets.push({
    id: `tweet-custom-${Date.now()}`,
    text: '',
    images: [],
    charCount: 0
  });
  state.threadTweets = renumberThreadTweets(state.threadTweets, el.optNumbering.value);
  state.manualEdits.thread = true;
  updateDirtyBadges();
  renderThreadList();
  el.btnImportToX.textContent = `一键导入 ${state.threadTweets.length} 条连推到 X`;
});

el.singleTextArea.addEventListener('input', () => {
  state.singlePost.text = el.singleTextArea.value;
  state.manualEdits.single = true;
  updateDirtyBadges();
  updateSingleCharCount();
});

el.btnImportToX.addEventListener('click', startImportToX);
el.btnCopyContent.addEventListener('click', copyCurrentContent);
el.btnExportMd.addEventListener('click', exportMarkdownFile);
el.btnDownloadImgs.addEventListener('click', downloadSelectedImages);

el.btnCancelImport.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CANCEL_X_IMPORT' }).catch(() => {});
  el.progressText.textContent = '正在取消...';
});

let lastHandledContextTs = 0;
async function consumeContextAction(action) {
  if (!action || (action.ts && action.ts === lastHandledContextTs)) return;
  lastHandledContextTs = action.ts || Date.now();
  await chrome.storage.local.remove('pendingContextAction');
  // Ignore stale actions older than 30 seconds
  if (Date.now() - (action.ts || 0) > 30000) return;

  if (action.kind === 'parse-url' && action.url) {
    el.notionUrlInput.value = action.url;
    parseByUrl(action.url);
  } else if (action.kind === 'extract-tab') {
    extractCurrentTab();
  }
}

// Listen for live progress & right-click context actions
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'X_IMPORT_PROGRESS') {
    el.progressBarWrap.classList.remove('hidden');
    if (typeof message.percent === 'number') {
      el.progressFill.style.width = `${Math.max(0, Math.min(100, message.percent))}%`;
    }
    el.progressText.textContent = message.detail || message.stage || '';
  } else if (message?.type === 'PENDING_CONTEXT_ACTION' && message.action) {
    consumeContextAction(message.action);
  }
});

// Auto-update context badge when user switches browser tabs
chrome.tabs.onActivated?.addListener(refreshTabContext);
chrome.tabs.onUpdated?.addListener((_id, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab?.active) refreshTabContext();
});

// Initialize
(async () => {
  await loadUserPrefs();
  renderActiveMode();
  refreshTabContext();
  await loadHistory();
  const pending = await chrome.storage.local.get(['pendingContextAction']);
  if (pending.pendingContextAction) {
    await consumeContextAction(pending.pendingContextAction);
  }
})();
