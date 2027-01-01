// Background Service Worker (Manifest V3)
import { parsePublicNotionPage } from './core/notion-api.js';

// Enable clicking the extension action icon to toggle the Side Panel directly
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.warn('[Notion->X] setPanelBehavior warning:', err));

// Register right-click context menus for 1-click Notion parsing
function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'notion-to-x-parse-link',
      title: '用 notion2x 解析此链接',
      contexts: ['link']
    });
    chrome.contextMenus.create({
      id: 'notion-to-x-extract-page',
      title: '抓取当前页面并导入到 X',
      contexts: ['page']
    });
  });
}

chrome.runtime.onInstalled.addListener(setupContextMenus);
chrome.runtime.onStartup.addListener(setupContextMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  let action = null;
  if (info.menuItemId === 'notion-to-x-parse-link' && info.linkUrl) {
    if (!isSafePublicHttpsUrl(info.linkUrl)) return;
    action = { kind: 'parse-url', url: info.linkUrl, ts: Date.now() };
  } else {
    if (!tab?.url || !isSafePublicHttpsUrl(tab.url)) return;
    action = { kind: 'extract-tab', url: tab.url, ts: Date.now() };
  }

  await chrome.storage.local.set({ pendingContextAction: action });

  if (tab?.windowId) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
  chrome.runtime.sendMessage({ type: 'PENDING_CONTEXT_ACTION', action }).catch(() => {});
});

const imageCache = new Map();
const inFlightImages = new Map();
const MAX_IMAGE_CACHE_ITEMS = 40;
const MAX_IMAGE_CACHE_BYTES = 24 * 1024 * 1024; // 24MB total decoded cache cap
let imageCacheBytes = 0;
const IMAGE_FETCH_TIMEOUT_MS = 12000;
const MAX_IMAGE_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25MB safety cap
const SAFE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
let activeImportTabId = null;

const ALLOWED_HTTPS_PORTS = new Set(['', '443', '8443']);

function isPrivateIpv4Parts(a, b) {
  if (a === 127 || a === 10 || a === 0) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0'
  ) {
    return true;
  }

  // IPv6 loopback / unique-local / link-local / IPv4-mapped (e.g. ::ffff:7f00:1 or ::ffff:127.0.0.1)
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host === '0:0:0:0:0:0:0:1' ||
      host === '0:0:0:0:0:0:0:0' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('ff')
    ) {
      return true;
    }

    // Handle IPv4-mapped IPv6 addresses in dotted or normalized hex form
    const mappedDotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedDotted) {
      return isPrivateIpv4Parts(Number(mappedDotted[1]), Number(mappedDotted[2]));
    }
    const mappedHex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      return isPrivateIpv4Parts(a, b);
    }
    if (host.startsWith('::ffff:')) return true;
    return false;
  }

  // IPv4 private / loopback / link-local / CGNAT / reserved ranges
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    return isPrivateIpv4Parts(Number(ipv4[1]), Number(ipv4[2]));
  }
  return false;
}

function isSafePublicHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!ALLOWED_HTTPS_PORTS.has(parsed.port)) return false;
    if (isPrivateOrLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function detectImageMimeByMagicBytes(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 32));
  if (b.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  // JPEG: FF D8 FF
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  // GIF: GIF8
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  // WEBP: RIFF....WEBP
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp';
  }
  // BMP: BM
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  // AVIF / HEIC: ....ftyp
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    return 'image/avif';
  }
  return null;
}

function isNotionOriginHost(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'notion.so' ||
      host.endsWith('.notion.so') ||
      host.endsWith('.notion.site') ||
      host.endsWith('.notion.com')
    );
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = IMAGE_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`图片拉取超时（>${Math.round(timeoutMs / 1000)}秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function guessMimeAndFileName(url, contentType) {
  let mime = (contentType || '').split(';')[0].trim().toLowerCase();
  if (!mime || !mime.startsWith('image/')) {
    const lower = url.toLowerCase();
    if (lower.includes('.jpg') || lower.includes('.jpeg')) mime = 'image/jpeg';
    else if (lower.includes('.webp')) mime = 'image/webp';
    else if (lower.includes('.gif')) mime = 'image/gif';
    else mime = 'image/png';
  }
  const rawExt = mime === 'image/jpeg' ? 'jpg' : (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
  const ext = SAFE_IMAGE_EXTS.has(rawExt) ? rawExt : 'png';
  let baseName = 'notion-image';
  try {
    const pathname = new URL(url).pathname;
    const seg = decodeURIComponent(pathname.split('/').pop() || '');
    const clean = seg.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '');
    if (clean && clean.length >= 2 && clean.length <= 48) {
      baseName = clean;
    }
  } catch {
    // keep default
  }
  return { mimeType: mime, fileName: `${baseName}.${ext}` };
}

async function fetchImageAsDataUrl(url) {
  if (!url) throw new Error('图片地址为空');
  if (!isSafePublicHttpsUrl(url)) {
    throw new Error('已拦截不安全或非公网 HTTPS 图片地址');
  }
  if (imageCache.has(url)) {
    // True LRU: refresh entry recency on hit
    const hit = imageCache.get(url);
    imageCache.delete(url);
    imageCache.set(url, hit);
    return hit;
  }

  // Coalesce concurrent requests for the exact same image URL
  if (inFlightImages.has(url)) {
    return inFlightImages.get(url);
  }

  const task = (async () => {
    // Security: default to credentials:'omit' so cookies are never sent to arbitrary third-party hosts
    let res = await fetchWithTimeout(url, { credentials: 'omit' });
    if (!res.ok && isNotionOriginHost(url)) {
      // Only send cookies for first-party Notion hosts when public unauthenticated fetch fails
      res = await fetchWithTimeout(url, { credentials: 'include' });
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} 无法拉取图片`);
    }
    // Verify post-redirect final URL is also a safe public HTTPS host
    if (res.url && !isSafePublicHttpsUrl(res.url)) {
      throw new Error('图片重定向到了不安全地址，已拦截');
    }

    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > MAX_IMAGE_DOWNLOAD_BYTES) {
      throw new Error('图片体积超过 25MB 安全上限，已跳过');
    }

    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_DOWNLOAD_BYTES) {
      throw new Error('图片体积超过 25MB 安全上限，已跳过');
    }

    // Validate binary magic bytes to prevent HTML/JS/malicious SVG masquerading as images
    const headerMime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const magicMime = detectImageMimeByMagicBytes(buf);
    if (!magicMime) {
      throw new Error(`目标资源并非有效位图文件（Content-Type: ${headerMime || 'unknown'}），已拦截`);
    }

    const { mimeType, fileName } = guessMimeAndFileName(url, magicMime);
    const dataUrl = `data:${mimeType};base64,${arrayBufferToBase64(buf)}`;
    const result = { ok: true, dataUrl, mimeType, fileName, byteLength: buf.byteLength };
    cacheImage(url, result);
    return result;
  })();

  inFlightImages.set(url, task);
  try {
    return await task;
  } finally {
    inFlightImages.delete(url);
  }
}

function cacheImage(url, value) {
  const entryBytes = (value?.dataUrl?.length || 0);
  if (entryBytes > MAX_IMAGE_CACHE_BYTES) return;

  if (imageCache.has(url)) {
    const old = imageCache.get(url);
    imageCacheBytes -= (old?.dataUrl?.length || 0);
    imageCache.delete(url);
  }

  while (
    imageCache.size >= MAX_IMAGE_CACHE_ITEMS ||
    (imageCache.size > 0 && imageCacheBytes + entryBytes > MAX_IMAGE_CACHE_BYTES)
  ) {
    const oldestKey = imageCache.keys().next().value;
    const oldestVal = imageCache.get(oldestKey);
    imageCacheBytes -= (oldestVal?.dataUrl?.length || 0);
    imageCache.delete(oldestKey);
  }

  imageCache.set(url, value);
  imageCacheBytes += entryBytes;
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error('等待页面加载超时'));
      }
    }, timeoutMs);

    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab?.status === 'complete' && !settled) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    });
  });
}

async function ensureScriptInjected(tabId, file, pingType) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: pingType });
    if (pong?.ok) return pong;
  } catch {
    // Not injected yet
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [file]
  });
  await new Promise((r) => setTimeout(r, 150));
  return chrome.tabs.sendMessage(tabId, { type: pingType });
}

async function extractNotionViaHiddenTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForTabComplete(tab.id, 22000);
    // Give Notion SPA time to hydrate blocks
    for (let attempt = 0; attempt < 10; attempt++) {
      await new Promise((r) => setTimeout(r, 600));
      await ensureScriptInjected(tab.id, 'src/content/notion-extractor.js', 'PING_NOTION_EXTRACTOR');
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_NOTION_DOM' });
      if (res?.ok && res.doc && res.doc.blocks && res.doc.blocks.length > 0) {
        res.doc.engine = 'notion-dom-fallback';
        return res.doc;
      }
    }
    throw new Error('后台渲染页面后未检测到正文块，请确认页面可公开访问。');
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function handleParseNotionUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!isSafePublicHttpsUrl(trimmed)) {
    throw new Error('请输入有效的公网 https:// Notion 公开页面链接（不支持内网或非 HTTPS 地址）');
  }

  try {
    const doc = await parsePublicNotionPage(trimmed);
    if (doc && (doc.blocks.length > 0 || doc.title)) {
      return doc;
    }
    throw new Error('API 返回内容为空');
  } catch (apiErr) {
    // Fallback: render in background tab and parse DOM (handles custom domain proxies & SPA slugs)
    try {
      return await extractNotionViaHiddenTab(trimmed);
    } catch (domErr) {
      throw new Error(`解析失败。API 原因：${apiErr.message}；DOM 兜底原因：${domErr.message}`);
    }
  }
}

async function handleExtractActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    throw new Error('未找到当前活动标签页');
  }
  if (!tab.url || !isSafePublicHttpsUrl(tab.url)) {
    throw new Error('当前标签页不是公网 HTTPS 网页，无法安全抓取内容');
  }

  await ensureScriptInjected(tab.id, 'src/content/notion-extractor.js', 'PING_NOTION_EXTRACTOR');
  const res = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_NOTION_DOM' });
  if (!res?.ok || !res.doc) {
    throw new Error(res?.error || '未能从当前页面提取到有效内容');
  }
  return res.doc;
}

function isXUrl(url) {
  return /^https:\/\/(x\.com|twitter\.com)(\/|$)/i.test(url || '');
}

async function handleImportToX({ mode, payload, options = {} }) {
  const targetUrl =
    mode === 'article' ? 'https://x.com/compose/articles' : 'https://x.com/compose/post';

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let targetTab = null;

  if (activeTab && isXUrl(activeTab.url)) {
    const ping = await ensureScriptInjected(
      activeTab.id,
      'src/content/x-importer.js',
      'PING_X_IMPORTER'
    ).catch(() => null);

    if (mode === 'article') {
      if (ping?.isArticleEditor || (activeTab.url || '').includes('/compose/articles')) {
        targetTab = activeTab;
      }
    } else {
      const onArticlesPage = (activeTab.url || '').includes('/compose/articles');
      if (!onArticlesPage && (ping?.isTweetEditor || (activeTab.url || '').includes('/compose/') || !ping?.isArticleEditor)) {
        targetTab = activeTab;
      }
    }
  }

  if (!targetTab) {
    targetTab = await chrome.tabs.create({ url: targetUrl, active: true });
    await waitForTabComplete(targetTab.id, 25000);
    await new Promise((r) => setTimeout(r, 1500));
  }

  activeImportTabId = targetTab.id;
  await ensureScriptInjected(targetTab.id, 'src/content/x-importer.js', 'PING_X_IMPORTER');
  const result = await chrome.tabs.sendMessage(targetTab.id, {
    type: 'RUN_X_IMPORT',
    mode,
    payload,
    options
  });

  activeImportTabId = null;
  if (!result || !result.ok) {
    throw new Error(result?.error || '导入 X 失败');
  }
  return result;
}

async function handleDownloadImages({ title, images }) {
  if (!Array.isArray(images) || !images.length) {
    throw new Error('没有可下载的图片');
  }
  const safeFolder = String(title || 'notion-export')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 40) || 'notion-export';

  let count = 0;
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const idx = String(i + 1).padStart(2, '0');
    try {
      const data = await fetchImageAsDataUrl(img.url);
      const rawExt = data.mimeType === 'image/jpeg' ? 'jpg' : (data.mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '');
      const ext = SAFE_IMAGE_EXTS.has(rawExt) ? rawExt : 'png';
      const filename = `notion2x/${safeFolder}/image-${idx}.${ext}`;
      // Always download from the verified local dataUrl rather than re-fetching untrusted remote URL
      await chrome.downloads.download({
        url: data.dataUrl,
        filename,
        saveAs: false
      });
      count += 1;
    } catch (err) {
      console.warn('[Notion->X] Download image failed:', img.url, err);
    }
  }
  return { count };
}

async function handleGetActiveTabInfo() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return { url: '', title: '', isNotion: false, isX: false };
  const url = tab.url || '';
  const isNotion =
    /notion\.site|notion\.so/i.test(url) ||
    (tab.title || '').includes('Notion');
  const isX = isXUrl(url);
  return { url, title: tab.title || '', isNotion, isX };
}

async function handleDiagnoseXTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    throw new Error('未找到当前活动标签页');
  }
  if (!isXUrl(tab.url)) {
    return {
      isX: false,
      url: tab.url || '',
      diagnostics: null
    };
  }
  const pong = await ensureScriptInjected(tab.id, 'src/content/x-importer.js', 'PING_X_IMPORTER');
  return {
    isX: true,
    url: tab.url || '',
    diagnostics: pong?.diagnostics || null
  };
}

async function handleSetFloatingBtnVisible(visible) {
  await chrome.storage.local.set({ floatingBtnHidden: !visible });
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id && /notion\.site|notion\.so/i.test(tab.url || '')) {
      chrome.tabs
        .sendMessage(tab.id, { type: 'TOGGLE_FLOATING_BUTTON', visible: !!visible })
        .catch(() => {});
    }
  }
  return { visible: !!visible };
}

// Privilege separation: only trusted extension UI pages (sidepanel) may invoke privileged actions
const EXTENSION_UI_ONLY_TYPES = new Set([
  'PARSE_NOTION_URL',
  'EXTRACT_ACTIVE_TAB',
  'IMPORT_TO_X',
  'CANCEL_X_IMPORT',
  'DOWNLOAD_IMAGES',
  'GET_ACTIVE_TAB_INFO',
  'DIAGNOSE_X_TAB',
  'SET_FLOATING_BTN_VISIBLE',
  'CLEAR_CACHES'
]);

const CONTENT_SCRIPT_ALLOWED_TYPES = new Set([
  'FETCH_IMAGE_AS_DATAURL',
  'OPEN_SIDEPANEL_FROM_PAGE'
]);

function isTrustedExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  const extOrigin = chrome.runtime.getURL('');
  return typeof sender.url === 'string' && sender.url.startsWith(extOrigin);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;

  const isUiSender = isTrustedExtensionPageSender(sender);
  if (EXTENSION_UI_ONLY_TYPES.has(message.type)) {
    if (!isUiSender) {
      sendResponse({ ok: false, error: '拒绝未授权的跨上下文特权调用' });
      return false;
    }
  } else if (CONTENT_SCRIPT_ALLOWED_TYPES.has(message.type)) {
    // Allow from extension UI or valid content scripts (restrict FETCH_IMAGE to X pages and OPEN_SIDEPANEL to public HTTPS tabs)
    if (!isUiSender && message.type === 'FETCH_IMAGE_AS_DATAURL' && !isXUrl(sender.tab?.url)) {
      sendResponse({ ok: false, error: '仅允许扩展侧边栏或 X 导入页请求图片代理' });
      return false;
    }
    if (!isUiSender && message.type === 'OPEN_SIDEPANEL_FROM_PAGE' && !isSafePublicHttpsUrl(sender.tab?.url)) {
      sendResponse({ ok: false, error: '仅允许公网 HTTPS 页面触发侧边栏' });
      return false;
    }
  } else {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'OPEN_SIDEPANEL_FROM_PAGE': {
          const action = { kind: 'extract-tab', url: sender?.tab?.url || '', ts: Date.now() };
          await chrome.storage.local.set({ pendingContextAction: action });
          if (sender?.tab?.windowId) {
            await chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
          }
          chrome.runtime.sendMessage({ type: 'PENDING_CONTEXT_ACTION', action }).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        case 'PARSE_NOTION_URL': {
          const doc = await handleParseNotionUrl(message.url);
          sendResponse({ ok: true, doc });
          break;
        }
        case 'EXTRACT_ACTIVE_TAB': {
          const doc = await handleExtractActiveTab();
          sendResponse({ ok: true, doc });
          break;
        }
        case 'FETCH_IMAGE_AS_DATAURL': {
          const res = await fetchImageAsDataUrl(message.url);
          sendResponse(res);
          break;
        }
        case 'IMPORT_TO_X': {
          const res = await handleImportToX(message);
          sendResponse({ ok: true, result: res });
          break;
        }
        case 'CANCEL_X_IMPORT': {
          if (activeImportTabId) {
            await chrome.tabs.sendMessage(activeImportTabId, { type: 'CANCEL_X_IMPORT' }).catch(() => {});
          }
          sendResponse({ ok: true });
          break;
        }
        case 'DOWNLOAD_IMAGES': {
          const res = await handleDownloadImages(message);
          sendResponse({ ok: true, ...res });
          break;
        }
        case 'GET_ACTIVE_TAB_INFO': {
          const info = await handleGetActiveTabInfo();
          sendResponse({ ok: true, info });
          break;
        }
        case 'DIAGNOSE_X_TAB': {
          const data = await handleDiagnoseXTab();
          sendResponse({ ok: true, ...data });
          break;
        }
        case 'SET_FLOATING_BTN_VISIBLE': {
          const data = await handleSetFloatingBtnVisible(message.visible);
          sendResponse({ ok: true, ...data });
          break;
        }
        case 'CLEAR_CACHES': {
          imageCache.clear();
          imageCacheBytes = 0;
          sendResponse({ ok: true });
          break;
        }
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
