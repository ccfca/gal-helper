'use strict';

const BASE_URL = 'https://fan2d.top';
const IMGBED_URL = 'https://17324728.my-imgbed-bs8.pages.dev';
const IMGBED_KEY = 'imgbed_f4415a36e06fd880ea32174be9d583311c6703b871b0be9bc232ab124fca5b54';
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label || '请求超时')), ms)),
  ]);
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function fetchText(url, cookie) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml',
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8',
  };
  if (cookie) headers.Cookie = cookie;
  const resp = await withTimeout(fetch(url, { headers }), 15000, '页面请求超时');
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  return resp.text();
}

async function proxyImage(imgUrl, cookie, referer) {
  try {
    let full = imgUrl;
    if (!full.startsWith('http')) {
      full = full.startsWith('//') ? 'https:' + full : BASE_URL + full;
    }
    const ref = referer || 'https://fan2d.top/';
    // 优先原生下载：img.achost.top 要求 Referer，且 CapacitorHttp 会把二进制按文本解码导致图片损坏
    const native = getImageBed();
    if (native && typeof native.downloadImage === 'function') {
      try {
        const res = await withTimeout(
          native.downloadImage({ url: full, referer: ref, cookie: cookie || '' }),
          15000,
          '原生图片下载超时'
        );
        if (res && res.base64) {
          return { base64: res.base64, mime: (res.mime || 'image/jpeg').split(';')[0].trim() };
        }
      } catch (e) { /* 原生失败时回退到 fetch */ }
    }
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
      'Referer': ref,
      'Accept': 'image/*,*/*;q=0.8',
    };
    if (cookie) headers.Cookie = cookie;
    const resp = await withTimeout(fetch(full, { headers }), 10000, '图片请求超时');
    if (!resp.ok) return null;
    const buf = await resp.arrayBuffer();
    const mime = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim();
    return { base64: arrayBufferToBase64(buf), mime };
  } catch (e) {
    return null;
  }
}

// 原生图床上传插件（Android 原生 HttpURLConnection，规避 CapacitorHttp 的 FormData 兼容问题）
function getImageBed() {
  if (typeof Capacitor !== 'undefined' && Capacitor.Plugins && Capacitor.Plugins.ImageBed) {
    return Capacitor.Plugins.ImageBed;
  }
  return null;
}

let lastUploadError = '';

// 单张图片：优先交给原生插件下载+上传（绕开 CapacitorHttp 的二进制解码缺陷）
async function uploadOneImage(url, cookie) {
  const native = getImageBed();
  if (native && typeof native.downloadAndUpload === 'function') {
    const res = await withTimeout(
      native.downloadAndUpload({ url, referer: 'https://fan2d.top/', cookie: cookie || '' }),
      60000,
      '原生下载上传超时'
    );
    if (res && res.url) return res.url;
    throw new Error('原生下载上传未返回链接');
  }
  // 兜底：原生插件不可用时，退回 JS 下载 + 原生上传（或 CapacitorHttp）
  const data = await proxyImage(url, cookie);
  if (!data) throw new Error('图片下载失败');
  return await uploadToImgBed(data.base64, data.mime);
}

async function uploadToImgBed(base64Data, mime) {
  const native = getImageBed();
  if (native && typeof native.uploadImage === 'function') {
    // 首选：原生 multipart 上传，与 PC 端 Node fetch 行为等价
    try {
      const res = await withTimeout(
        native.uploadImage({ base64: base64Data, mime: mime || 'image/jpeg' }),
        60000,
        '原生图床上传超时'
      );
      if (res && res.url) return res.url;
      throw new Error('原生上传未返回链接');
    } catch (e) {
      lastUploadError = (e && e.message) ? e.message : String(e);
      throw e;
    }
  }
  // 兜底：Web 环境 / 原生插件不可用时的 CapacitorHttp 路径
  const bin = atob(base64Data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const ext = (mime || '').includes('png') ? '.png' : '.jpg';
  const file = new File([bytes], 'upload' + ext, { type: mime || 'image/jpeg' });
  const form = new FormData();
  form.append('file', file);
  const resp = await withTimeout(fetch(IMGBED_URL + '/upload', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + IMGBED_KEY },
    body: form,
  }), 30000, '图床上传超时');
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const result = await resp.json();
  if (Array.isArray(result) && result[0] && result[0].src) return IMGBED_URL + result[0].src;
  return null;
}

// 解析 subject-card 列表（搜索页与本月新作页共用同一套卡片结构）
function parseSubjectCards(html) {
  const results = [];
  const cards = html.split('class="subject-card"');
  for (let i = 1; i < cards.length; i++) {
    const card = cards[i];
    const titleMatch = card.match(/href="\/subjects\/(\d+)"[^>]*>([^<]+)<\/a>/);
    if (!titleMatch) continue;
    const subjectId = titleMatch[1];
    const title = titleMatch[2].trim();
    const thumbMatch = card.match(/<img[^>]*src="([^"]+)"[^>]*alt="[^"]*"[^>]*\/>/) ||
      card.match(/<img[^>]*alt="[^"]*"[^>]*src="([^"]+)"/);
    const thumbnail = thumbMatch ? thumbMatch[1] : '';
    const brandMatch = card.match(/品牌:<\/span>[\s\S]*?<a[^>]*>([^<]+)<\/a>/);
    const brand = brandMatch ? brandMatch[1].trim() : '';
    const dateMatch = card.match(/发售日期:<\/span>[\s\S]*?<time[^>]*>\s*([^<]+)/);
    const releaseDate = dateMatch ? dateMatch[1].trim() : '';
    const hasIntro = card.includes('介绍:') && card.includes('href="/topics/');
    const introTopicMatch = card.match(/介绍:[\s\S]*?href="\/topics\/(\d+)"/);
    const introUrl = hasIntro && introTopicMatch ? '/topics/' + introTopicMatch[1] : '';
    const hasDownloads = card.includes('下载:') && card.includes('subject-card-btn');
    results.push({ subjectId, title, brand, releaseDate, thumbnail, topicUrl: introUrl, hasIntro, hasDownloads });
  }
  return results;
}

async function search2dfan(keyword, cookie) {
  const url = BASE_URL + '/subjects/search?keyword=' + encodeURIComponent(keyword);
  const html = await fetchText(url, cookie);
  return parseSubjectCards(html);
}

// 从 HTML 里的分页链接解析最大页码（支持 ?page=N 与 /page/N）
function getMaxPageFromHtml(html) {
  let max = 1;
  let m;
  // 站点分页链接形如 href="/search?keyword=X&amp;page=119"，注意 &amp;
  const re1 = /href="[^"]*page=(\d+)[^"]*"/g;
  while ((m = re1.exec(html)) !== null) {
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  const re2 = /href="[^"]*\/page\/(\d+)[^"]*"/g;
  while ((m = re2.exec(html)) !== null) {
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  return max;
}

// 搜索分页：原站每页最多 20 条，用 /search?keyword=X&page=N
async function search2dfanPage(keyword, cookie, page) {
  let url = BASE_URL + '/search?keyword=' + encodeURIComponent(keyword);
  if (page > 1) url += '&page=' + page;
  const html = await fetchText(url, cookie);
  return { items: parseSubjectCards(html), totalPages: getMaxPageFromHtml(html) };
}

// 本月新作：按年月抓取 incoming 页面；excludeSanyao=true 时加 filter_by=all（排除三无）
async function fetchIncoming(year, month, excludeSanyao, cookie) {
  let url = BASE_URL + '/incoming/' + year + '/' + month;
  if (excludeSanyao) url += '?filter_by=all';
  const html = await fetchText(url, cookie);
  return parseSubjectCards(html);
}

// ggb 下载资源搜索（ggb.dlgal.com 的移动版搜索接口，POST 表单，返回 JSON）
async function searchGgb(keyword) {
  const body = 'title=' + encodeURIComponent(keyword) + '&p=-1';
  const resp = await withTimeout(fetch('https://ggb.dlgal.com/search.so?json=1', {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': 'https://ggb.dlgal.com/',
    },
    body,
  }), 20000, '页面请求超时');
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const data = await resp.json();
  const items = Array.isArray(data && data.list) ? data.list : [];
  const total = (data && typeof data.countColumn === 'number') ? data.countColumn : items.length;
  return { items, total };
}

// 从 ggb 搜索结果项中提取资源 ID（兼容 id / gid / downid 字段）
function ggbItemId(item) {
  if (!item) return '';
  const v = item.id || item.gid || item.downid || item.hash;
  return String(v == null ? '' : v).trim();
}

// 从 POST 响应里提取 hash：兼容 JSON、JSONP、裸 hash、HTML 中的 magnet 链接
function parseGgbHash(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return '';
  try {
    const data = JSON.parse(raw);
    const hash = data && (data.hash || data.infoHash || data.infohash);
    if (hash) return String(hash).trim();
  } catch (e) { /* 继续用正则解析 */ }
  const magnet = raw.match(/magnet:\?xt=urn:btih:([0-9a-fA-F]{32,40})/i);
  if (magnet) return magnet[1];
  const jsonHash = raw.match(/"(?:hash|infoHash|infohash)"\s*:\s*"([0-9a-fA-F]{32,40})"/i);
  if (jsonHash) return jsonHash[1];
  const bare = raw.match(/^([0-9a-fA-F]{40})$/);
  if (bare) return bare[1];
  const assigned = raw.match(/(?:hash|infoHash|infohash)\s*[=:]\s*"?([0-9a-fA-F]{40})"?/i);
  if (assigned) return assigned[1];
  return '';
}

// 用原生 CapacitorHttp 发请求：补丁后的 fetch 对 GET/POST 走 WebView，
// 浏览器不允许 JS 读取 Set-Cookie，也不允许手动设置 Cookie 头（会导致 404 / 响应非 JSON）。
// 原生插件返回的 headers 才包含 Set-Cookie，且能带上我们手动透传的 Cookie。
function nativeHttpRequest(method, url, headers, data) {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  const plugin = plugins && plugins.CapacitorHttp;
  if (!plugin || typeof plugin.request !== 'function') {
    const opts = { method: method, headers: headers || {}, credentials: 'include' };
    if (data !== undefined) opts.body = data;
    return fetch(url, opts);
  }
  const options = { url: url, method: method, headers: headers || {}, responseType: 'text' };
  if (data !== undefined && data !== null) options.data = data;
  return plugin.request(options).then((res) => {
    const hs = res.headers || {};
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      url: res.url || url,
      text: () => Promise.resolve(typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '')),
      headers: {
        get: (name) => {
          const target = String(name).toLowerCase();
          for (const key of Object.keys(hs)) {
            if (key.toLowerCase() === target) return hs[key];
          }
          return null;
        },
      },
    };
  });
}

// 兼容旧调用
function nativeHttpGet(url, headers) { return nativeHttpRequest('GET', url, headers); }

// ggb 磁链：先取 magnet.so?id=... 页面里的 downid，再 POST 获取 hash，拼成 magnet URI
// 与网页脚本保持一致：downid 只取小写十六进制；POST 失败时重试镜像域名与 body 参数形式。
async function fetchGgbMagnet(id) {
  const resourceId = String(id || '').trim();
  if (!resourceId) throw new Error('缺少资源 ID');
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Referer': 'https://ggb.dlgal.com/',
  };
  const pageUrl = 'https://ggb.dlgal.com/magnet.so?id=' + encodeURIComponent(resourceId);
  const pageResp = await withTimeout(nativeHttpGet(pageUrl, headers), 15000, '磁力页请求超时');
  if (!pageResp.ok) throw new Error('磁力页 HTTP ' + pageResp.status);
  const pageHtml = await pageResp.text();
  // 页面若直接给出磁链，直接用；否则按网页脚本的正则提取 downid
  const direct = pageHtml.match(/magnet:\?xt=urn:btih:([0-9a-fA-F]{32,40})/);
  if (direct) return 'magnet:?xt=urn:btih:' + direct[1];
  const downMatch = pageHtml.match(/downid=([a-f0-9\-]+)/i) || pageHtml.match(/downid=([\w\-]+)/i);
  if (!downMatch) throw new Error('未找到 downid');
  const downid = downMatch[1];
  const finalUrl = pageResp.url || pageUrl;
  const bases = [];
  const candidates = [finalUrl ? new URL(finalUrl).origin : '', 'https://ggb.dlgal.com', 'https://www.ggbases.com', 'https://ggbases.com'];
  for (const candidate of candidates) {
    try {
      const origin = new URL(candidate).origin;
      if (origin && bases.indexOf(origin) === -1) bases.push(origin);
    } catch (e) { /* 跳过无效 URL */ }
  }
  const postHeaders = Object.assign({}, headers, { Referer: pageUrl });
  // 磁力页会下发 GGBASESSESSIONID，POST 必须带上同一会话 Cookie；
  // CapacitorHttp 不保证自动持久化 Cookie，这里手动透传。
  try {
    const setCookie = pageResp.headers && typeof pageResp.headers.get === 'function' ? pageResp.headers.get('set-cookie') : '';
    if (setCookie) postHeaders.Cookie = String(setCookie).split(';')[0];
  } catch (e) { /* 读不到响应头时继续 */ }
  const errors = [];
  // 与网页脚本完全一致：POST /magnet.so?downid=...&json=1&id=...，无 body，带会话 Cookie。
  // 关键：必须走原生插件，fetch 在 WebView 下无法携带 Cookie 头，会被服务器当无会话处理。
  for (const base of bases) {
    const queryUrl = base + '/magnet.so?downid=' + encodeURIComponent(downid) + '&json=1&id=' + encodeURIComponent(resourceId);
    try {
      const postResp = await withTimeout(nativeHttpRequest('POST', queryUrl, postHeaders), 15000, '获取磁链超时');
      const text = await postResp.text();
      if (!postResp.ok) { errors.push(new URL(base).host + ' HTTP ' + postResp.status); continue; }
      const hash = parseGgbHash(text);
      if (hash) return 'magnet:?xt=urn:btih:' + hash;
      errors.push(new URL(base).host + ' 响应无 hash：' + String(text || '').replace(/\s+/g, ' ').slice(0, 60));
    } catch (e) {
      errors.push(new URL(base).host + ' ' + (e.message || '请求失败'));
    }
  }
  throw new Error('获取磁链失败：' + (errors.join('；') || '所有域名均不可用'));
}

// 复制 ggb 单条结果的磁链
async function copyGgbMagnet(id) {
  showToast('正在获取磁链...', 0);
  try {
    const magnet = await fetchGgbMagnet(id);
    hideToast();
    await copyTitle(magnet);
  } catch (e) {
    hideToast();
    showToast('复制磁链失败：' + e.message, 3000);
  }
}

// Cookie 管理页：系统浏览器打开 ggb 站点（原生 ACTION_VIEW，失败回退 window.open）
function openGgbSite() {
  const CookieLogin = getCookieLogin();
  if (CookieLogin && typeof CookieLogin.openExternal === 'function') {
    CookieLogin.openExternal({ url: 'https://ggb.dlgal.com/' })
      .catch((e) => showToast('打开 ggb 失败：' + e.message, 2600));
    return;
  }
  window.open('https://ggb.dlgal.com/', '_blank');
}

// Cookie 管理页：分别检测首页与下载实际使用的搜索接口，便于定位「Connection reset」
async function checkGgbAccess() {
  const btn = $('ggbCheckBtn');
  const box = $('ggbCheckStatus');
  btn.disabled = true;
  box.className = 'status';
  box.textContent = '正在访问 ggb 首页...';
  let home = '';
  try {
    const resp = await withTimeout(fetch('https://ggb.dlgal.com/', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' },
    }), 15000, '首页请求超时');
    home = '首页 HTTP ' + resp.status;
    await resp.text();
  } catch (e) {
    btn.disabled = false;
    box.className = 'status error';
    box.textContent = '首页访问失败：' + e.message;
    return;
  }
  box.textContent = home + '\n正在检测搜索接口...';
  try {
    const { items, total } = await searchGgb('test');
    btn.disabled = false;
    box.className = 'status ok';
    box.textContent = home + '\n搜索接口正常：返回 ' + items.length + ' 条（共 ' + total + ' 条）';
  } catch (e) {
    btn.disabled = false;
    box.className = 'status error';
    box.textContent = home + '\n搜索接口失败：' + e.message;
  }
}

async function searchGalpic(keyword) {
  const url = 'https://www.galpic.xyz/spreview.so?name=' + encodeURIComponent(keyword);
  const html = await fetchText(url);
  const results = [];
  const rows = html.split('<tr>');
  for (const row of rows) {
    const titleMatch = row.match(/href="\/show\/([^"]+)"[^>]*>([\s\S]*?)<\/a><\/b>/);
    if (!titleMatch) continue;
    const gid = titleMatch[1];
    const title = titleMatch[2].replace(/<[^>]+>/g, '').trim();
    const resMatch = row.match(/glyphicon-download-alt/);
    let resourceCount = 0, resourceUrl = '';
    if (resMatch) {
      const resBtnMatch = row.match(/<a[^>]*href="([^"]*)"[^>]*><b>(\d+)<\/b>[\s\S]*?glyphicon-download-alt/);
      if (resBtnMatch) {
        resourceUrl = resBtnMatch[1];
        resourceCount = parseInt(resBtnMatch[2]);
      }
    }
    if (resourceUrl && !resourceUrl.startsWith('http')) resourceUrl = 'https:' + resourceUrl;
    const imgCountMatch = row.match(/glyphicon-picture/);
    let imageCount = 0;
    if (imgCountMatch) {
      const imgBtnMatch = row.match(/<a[^>]*href="\/show\/([^"]*)"[^>]*><b>(\d+)<\/b>[\s\S]*?glyphicon-picture/);
      if (imgBtnMatch) imageCount = parseInt(imgBtnMatch[2]);
    }
    results.push({ gid, title, resourceCount, resourceUrl, imageCount });
  }
  return results;
}

function extractTopicContent(html) {
  const marker = 'topic-content-body';
  const start = html.indexOf(marker);
  if (start === -1) return '';
  const tagEnd = html.indexOf('>', start);
  if (tagEnd === -1) return '';
  let i = tagEnd + 1;
  let depth = 0, end = i;
  while (i < html.length) {
    const s4 = html.substring(i, i + 4);
    const s6 = html.substring(i, i + 6);
    if (s4 === '<div') { depth++; i += 4; }
    else if (s6 === '</div>') {
      if (depth === 0) { end = i; break; }
      depth--; i += 6;
    } else { i++; }
  }
  return html.substring(tagEnd + 1, end).trim();
}

function extractSidebar(html) {
  const s = {};
  const idx = html.indexOf('sidebar-content');
  if (idx >= 0) {
    const b = html.substring(idx, idx + 5000);
    const titleMatch = b.match(/<h1[^>]*>([^<]+)<\/h1>/);
    s.title = titleMatch ? titleMatch[1].trim() : '';
    if (!s.title) {
      const m = b.match(/<div class="caption">\s*<a[^>]*>([^<]+)<\/a>/);
      s.title = m ? m[1].trim() : '';
    }
    const sl = b.match(/href="(\/subjects\/\d+)"/);
    s.subjectUrl = sl ? sl[1] : '';
    if (s.title) return s;
  }
  const idx2 = html.indexOf('id="show_sidebar"');
  if (idx2 === -1) {
    const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
    if (h1Match) s.title = h1Match[1].trim();
    return s;
  }
  const b = html.substring(idx2, idx2 + 5000);
  const m = (re) => { const x = b.match(re); return x ? x[1].trim() : ''; };
  s.title = m(/<div class="caption">\s*<a[^>]*>([^<]+)<\/a>/);
  const sl = b.match(/href="(\/subjects\/\d+)"/);
  s.subjectUrl = sl ? sl[1] : '';
  return s;
}

function getPageCount(html) {
  const lp = html.match(/href="[^"]*\/page\/(\d+)">尾页/);
  if (lp) return parseInt(lp[1]);
  const ms = [...html.matchAll(/\/topics\/\d+\/page\/(\d+)/g)];
  return ms.length ? Math.max(...ms.map((m) => parseInt(m[1]))) : 1;
}

function formatHtml(raw) {
  if (!raw) return '';
  let c = raw.replace(/\r/g, '');
  c = c.replace(/<div class="pagination">[\s\S]*?<\/div>\s*<\/div>/g, '');
  c = c.replace(/<div class="video-player">[\s\S]*?<\/div>/g, '');
  c = c.replace(/ style="[^"]*"/g, '');
  c = c.replace(/^[\s>]+/, '');
  c = c.replace(/<\/p>\s*\n?\s*<p>/g, '<br>\n<br>\n');
  c = c.replace(/<p>/g, '');
  c = c.replace(/<\/p>/g, '<br>');
  c = c.replace(/<h4>/g, '\n<h4>');
  c = c.replace(/<\/h4>/g, '</h4>\n');
  c = c.replace(/\n{3,}/g, '\n\n');
  c = c.replace(/\s+<br>/g, '<br>');
  c = c.replace(/^\s+/, '');
  c = c.replace(/\s+$/, '');
  return c;
}

async function scrape2dfan(url, cookie) {
  const firstHtml = await fetchText(url, cookie);
  const pageCount = getPageCount(firstHtml);
  const sidebar = extractSidebar(firstHtml);
  let allContent = '';
  for (let page = 1; page <= pageCount; page++) {
    const pageUrl = page === 1 ? url : url + '/page/' + page;
    const html = page === 1 ? firstHtml : await fetchText(pageUrl, cookie);
    const content = extractTopicContent(html);
    if (content) allContent += '\n' + content;
    if (page < pageCount && pageCount < 20) await new Promise((r) => setTimeout(r, 200));
  }
  let result = '';
  if (sidebar.title) result += '<a href="' + url + '">' + sidebar.title + '</a><br>\n<br>\n';
  result += formatHtml(allContent);
  return result;
}

let uploadOk = 0, uploadFail = 0;

function updateUploadStats() {
  const el = $('uploadStats');
  if (!el) return;
  let text = '图床上传：' + uploadOk + ' 成功 / ' + uploadFail + ' 失败';
  if (lastUploadError) text += '（最近错误：' + lastUploadError.slice(0, 80) + '）';
  el.textContent = text;
}

function getScrapeMode() {
  const el = document.querySelector('input[name="scrapeMode"]:checked');
  return el ? el.value : 'imgbed';
}

async function inlineImages(html, cookie, mode, onProgress) {
  if (mode === 'text') {
    return html.replace(/<img[^>]*>/g, '');
  }

  // 图床模式：把介绍页里所有远程图片下载后上传自有图床，链接替换为图床地址
  const allRegex = /<img[^>]+src="(https?:\/\/[^"]+)"[^>]*>/g;
  const imgUrls = [];
  let m;
  while ((m = allRegex.exec(html)) !== null) {
    if (!m[1].startsWith(IMGBED_URL) && !imgUrls.includes(m[1])) imgUrls.push(m[1]);
  }

  uploadOk = 0; uploadFail = 0; lastUploadError = '';
  updateUploadStats();
  // 串行上传：图床后端（Telegram 通道）并发会全部 500，必须一张一张来。
  // 但不加人为 sleep —— 实测串行连续上传全部 200，PC 端也没有限速。
  const total = Math.min(imgUrls.length, 60);
  for (let i = 0; i < total; i++) {
    const url = imgUrls[i];
    if (onProgress) onProgress('上传图片 ' + (i + 1) + '/' + total + '...');
    let newUrl = null;
    for (let attempt = 0; attempt <= 1 && !newUrl; attempt++) {
      try {
        newUrl = await uploadOneImage(url, cookie);
      } catch (e) {
        lastUploadError = (e && e.message) ? e.message : String(e);
      }
      if (!newUrl && attempt < 1) await sleep(600);
    }
    if (newUrl) {
      uploadOk++;
      html = html.split('src="' + url + '"').join('src="' + newUrl + '"');
    } else {
      uploadFail++;
      // 上传失败保留原链接，保证链接可见可追溯
    }
    updateUploadStats();
  }
  return html;
}

// 介绍页图片：复用封面图的原生下载方式，直接转成 data URI 嵌入，不再上传图床
async function inlineImagesAsDataUri(html, cookie, onProgress) {
  const allRegex = /<img[^>]+src="(https?:\/\/[^"]+)"[^>]*>/g;
  const imgUrls = [];
  let m;
  while ((m = allRegex.exec(html)) !== null) {
    if (!imgUrls.includes(m[1])) imgUrls.push(m[1]);
  }
  const total = imgUrls.length;
  for (let i = 0; i < total; i++) {
    const url = imgUrls[i];
    if (onProgress) onProgress('处理图片 ' + (i + 1) + '/' + total + '...');
    try {
      const data = await proxyImage(url, cookie);
      if (data && data.base64) {
        const dataUri = 'data:' + data.mime + ';base64,' + data.base64;
        html = html.split('src="' + url + '"').join('src="' + dataUri + '"');
      }
    } catch (e) { /* 单张失败保留原链接，不影响其余图片 */ }
  }
  return html;
}

// 无图模式：移除介绍页里的全部图片标签；若移除后无实质文字则给出提示
function stripImagesForNoImage(html) {
  const stripped = (html || '').replace(/<img\b[^>]*>/gi, '');
  if (!hasDetailContent(stripped)) {
    return stripped + '<p class="hint">无图模式：已隐藏图片</p>';
  }
  return stripped;
}

function parseGalpicUrl(url) {
  const m = url.match(/(?:galpic|ggbase)\.xyz\/show\/(gc\d+|RJ\d+|VJ\d+)(?:\/(\d+))?/i);
  if (!m) return null;
  return { gid: m[1], page: m[2] ? parseInt(m[2]) : 0 };
}

function getGalpicImageUrl(gid, p) {
  if (gid.startsWith('RJ') || gid.startsWith('VJ')) {
    let did = gid.substring(2);
    let pre0 = null, dpre0 = null, npre = null;
    if (did.indexOf('0') === 0) npre = '0';
    try { did = parseInt(did); } catch (e) {}
    let rid = Math.ceil(did / 1000) * 1000;
    if (did < 10) pre0 = '00000';
    else if (did < 100) pre0 = '0000';
    else if (did < 1000) pre0 = '000';
    else if (did < 10000) pre0 = '00';
    else if (did < 100000) pre0 = '0';
    if (rid < 10000) dpre0 = '00';
    else if (rid < 100000) dpre0 = '0';
    if (pre0) did = pre0 + did;
    if (dpre0) rid = dpre0 + rid;
    if (npre && gid.length === 10) { did = npre + did; rid = npre + rid; }
    const prefix = gid.startsWith('VJ') ? 'VJ' : 'RJ';
    if (p === 0) return 'https://gp.galpic.xyz/_300_cover/dlsite/' + prefix + rid + '/' + gid + '_img_main.jpg';
    return 'https://gp.galpic.xyz/_400_cover/dlsite/' + prefix + rid + '/' + gid + '_' + p + '.jpg';
  }
  if (p === 0) return 'https://gp.galpic.xyz/_300_cover/getchu/' + gid + '.jpg';
  const num = gid.replace('gc', '');
  return 'https://gp.galpic.xyz/_400_cover/getchu/' + num + '/' + num + '_' + p + '.jpg';
}

async function scrapeGalpic(url) {
  const parsed = parseGalpicUrl(url);
  if (!parsed) throw new Error('无效的 galpic 链接');
  const { gid } = parsed;
  const html = await fetchText(url);
  const pnumMatch = html.match(/var\s+pnum\s*=\s*(\d+)/);
  if (!pnumMatch) throw new Error('无法获取图片数量');
  const pnum = parseInt(pnumMatch[1]);
  let result = '\n<!-- ' + gid + ' (' + (pnum + 1) + ' images) -->\n';
  for (let i = 0; i <= pnum; i++) {
    result += '<img src="' + getGalpicImageUrl(gid, i) + '"><br>\n';
  }
  return result;
}

function getCookie() {
  const parts = [];
  const s = $('cookieSession').value.trim();
  const r = $('cookieRemember').value.trim();
  if (s) parts.push('_project_hgc_session=' + s);
  if (r) parts.push('remember_me_token=' + r);
  return parts.join('; ');
}

// 原生登录插件：Capacitor 8 通过全局 Capacitor.Plugins 暴露
function getCookieLogin() {
  if (typeof Capacitor !== 'undefined' && Capacitor.Plugins && Capacitor.Plugins.CookieLogin) {
    return Capacitor.Plugins.CookieLogin;
  }
  return null;
}

function parseCookieValue(cookieStr, key) {
  if (!cookieStr) return '';
  for (const part of cookieStr.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.substring(0, idx).trim() === key) return part.substring(idx + 1).trim();
  }
  return '';
}

// 从 WebView CookieManager 读取并填入输入框
async function readCookieFromNative(showMsg) {
  const CookieLogin = getCookieLogin();
  if (!CookieLogin) {
    if (showMsg) setCookieStatus('当前不可用原生 Cookie 读取，请手动填写', 'error');
    return false;
  }
  try {
    const res = await CookieLogin.readCookie();
    const raw = res.cookie || '';
    const s = parseCookieValue(raw, '_project_hgc_session');
    const r = parseCookieValue(raw, 'remember_me_token');
    if (s) $('cookieSession').value = s;
    if (r) $('cookieRemember').value = r;
    if (s || r) {
      saveCookie();
      if (showMsg) setCookieStatus('已获取并保存 Cookie' + (s ? '（session）' : '（remember）'), 'ok');
      return true;
    }
    if (showMsg) setCookieStatus('尚未登录 2dfan 或 Cookie 已过期，请先登录', 'error');
    return false;
  } catch (e) {
    if (showMsg) setCookieStatus('读取 Cookie 失败：' + e.message, 'error');
    return false;
  }
}

// 打开内置浏览器登录，完成后自动读取 Cookie
async function openLogin() {
  const CookieLogin = getCookieLogin();
  if (!CookieLogin) { setCookieStatus('登录功能不可用', 'error'); return; }
  try {
    setCookieStatus('正在打开登录页...', '');
    await CookieLogin.openLogin({ url: 'https://fan2d.top/' });
    setCookieStatus('登录完成，正在读取 Cookie...', '');
    await sleep(300);
    const ok = await readCookieFromNative(false);
    if (ok) setCookieStatus('登录成功，Cookie 已自动保存，点「验证并进入」继续', 'ok');
    else setCookieStatus('未读取到登录 Cookie，请确认已登录后再点「手动获取」', 'error');
  } catch (e) {
    setCookieStatus('打开登录页失败：' + e.message, 'error');
  }
}

function setStatus(msg, type) {
  const el = $('status');
  if (el) {
    el.textContent = msg || '';
    el.className = 'status' + (type ? ' ' + type : '');
  }
  // 状态卡片已移除：错误信息改用顶部轻提示，避免失败时用户看不到反馈
  if (msg && type === 'error') showToast(msg, 4000);
}

function setCookieStatus(msg, type) {
  const el = $('cookieStatus');
  if (!el) return;
  el.textContent = msg || '';
  el.className = 'status' + (type ? ' ' + type : '');
}

function showChecking(msg) {
  $('checkingScreen').style.display = 'flex';
  $('checkingText').textContent = msg || '正在检测中...';
  $('authScreen').style.display = 'none';
  $('appScreen').style.display = 'none';
}

function setProgress(pct, text) {
  const bar = $('progressBar');
  if (bar) {
    bar.style.display = pct > 0 ? 'block' : 'none';
    const fill = $('progressFill');
    if (fill) fill.style.width = pct + '%';
  }
  // 进度文字仅做普通提示，不再依赖已移除的状态卡片；错误由 setStatus 走 toast
  if (text) setStatus(text, '');
}

// 页面栈：全屏子页面共用；返回时只隐藏当前页，保持上一页状态
const pageStack = [];
function openPage(id) {
  const el = $(id);
  if (!el) return;
  if (pageStack[pageStack.length - 1] !== id) pageStack.push(id);
  // 层级随栈深度递增：后打开的页面必须盖在之前的全屏页（如收藏页）之上，
  // 否则从收藏页点介绍/GG 时新页面会被收藏页盖住，看起来像没反应。
  el.style.zIndex = String(21 + pageStack.length);
  // 先清掉动画类并强制重排，确保再次打开同一页时滑入动画能重新触发
  el.classList.remove('page-in', 'page-out');
  void el.offsetWidth;
  el.style.display = 'flex';
  el.classList.add('page-in');
}
function goBack() {
  const id = pageStack.pop();
  if (id && $(id)) {
    const el = $(id);
    el.classList.remove('page-in', 'page-out');
    void el.offsetWidth;
    el.classList.add('page-out');
    let done = false;
    const onEnd = (e) => { if (e.target === el) finish(); };
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener('animationend', onEnd);
      el.classList.remove('page-out');
      el.style.display = 'none';
      el.style.zIndex = '';
    };
    el.addEventListener('animationend', onEnd);
    // 兜底：动画被减少动画设置禁用或被打断时，仍要隐藏页面
    setTimeout(finish, 260);
  }
}

function showDetail(title, html) {
  $('detailTitle').textContent = title || '介绍页';
  $('detailContent').innerHTML = html || '';
  openPage('detailScreen');
}

// 居中状态提示：GG 搜索时在「当前页面」中间显示，不跳转
let centerTimer = null;
function showCenterStatus(text, spinning, autoHideMs) {
  if (centerTimer) { clearTimeout(centerTimer); centerTimer = null; }
  $('centerStatusText').textContent = text || '';
  $('centerSpinner').style.display = spinning ? 'block' : 'none';
  $('centerStatus').style.display = 'flex';
  if (autoHideMs && autoHideMs > 0) {
    centerTimer = setTimeout(hideCenterStatus, autoHideMs);
  }
}
function hideCenterStatus() {
  if (centerTimer) { clearTimeout(centerTimer); centerTimer = null; }
  $('centerStatus').style.display = 'none';
}

// 顶部轻提示：显示指定毫秒后自动消失；ms 传 0 表示常驻，需手动 hideToast
let toastTimer = null;
let toastOutTimer = null;
function showToast(msg, ms) {
  const el = $('toast');
  if (!el) return;
  if (toastOutTimer) { clearTimeout(toastOutTimer); toastOutTimer = null; }
  el.classList.remove('toast-out');
  void el.offsetWidth;
  el.textContent = msg || '';
  el.style.display = 'block';
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  if (ms === 0) return;
  toastTimer = setTimeout(() => { hideToast(); }, ms > 0 ? ms : 3000);
}
function hideToast() {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  const el = $('toast');
  if (!el || el.style.display === 'none') return;
  el.classList.add('toast-out');
  if (toastOutTimer) { clearTimeout(toastOutTimer); toastOutTimer = null; }
  toastOutTimer = setTimeout(() => {
    el.style.display = 'none';
    el.classList.remove('toast-out');
    toastOutTimer = null;
  }, 180);
}

// 介绍页是否有实质内容（排除仅有标题链接的空壳）
function hasDetailContent(html) {
  if (!html) return false;
  const body = html.replace(/^\s*<a[^>]*>[\s\S]*?<\/a>\s*(?:<br\s*\/?>\s*){0,3}/, '');
  if (/<img\b/i.test(body)) return true;
  const text = body.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, '').trim();
  return text.length > 0;
}

// 复制游戏名称：优先 Clipboard API，失败回退 execCommand
async function copyTitle(title) {
  const text = (title || '').trim();
  if (!text) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast('复制成功', 3000);
      return;
    }
  } catch (e) { /* 回退到 execCommand */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    showToast(ok ? '复制成功' : '复制失败', 3000);
  } catch (e) {
    showToast('复制失败', 3000);
  }
}

// GG 搜索：搜索中 / 无结果 停留在原页面居中显示，只有有结果才跳转到 galpic 列表页
async function doGalpicSearch(title) {
  const keyword = (title || '').trim();
  if (!keyword) { setStatus('无法获取游戏名称', 'error'); return; }
  showCenterStatus('正在搜索中...', true, 0);
  try {
    const items = await searchGalpic(keyword);
    if (!items.length) {
      showCenterStatus('无结果', false, 2200);
      return;
    }
    hideCenterStatus();
    $('galpicListTitle').textContent = 'galpic：' + keyword;
    renderGalpicList(items);
    openPage('galpicListScreen');
  } catch (e) {
    showCenterStatus('搜索失败：' + e.message, false, 2600);
  }
}

// ggb 搜索：搜索中 / 无结果 居中提示，有结果才跳转到 ggb 列表页（行布局）
async function doGgbSearch(title) {
  const keyword = (title || '').trim();
  if (!keyword) { showCenterStatus('无法获取游戏名称', false, 2200); return; }
  showCenterStatus('正在搜索中...', true, 0);
  try {
    const { items, total } = await searchGgb(keyword);
    if (!items.length) {
      showCenterStatus('无结果', false, 2200);
      return;
    }
    hideCenterStatus();
    $('ggbSearchTitle').textContent = 'ggb：' + keyword;
    renderGgbList(items, total);
    openPage('ggbSearchScreen');
  } catch (e) {
    showCenterStatus('搜索失败：' + e.message, false, 2600);
  }
}

function renderGgbList(items, total) {
  const box = $('ggbSearchContent');
  box.innerHTML = '';
  if (total > items.length) {
    const tip = document.createElement('p');
    tip.className = 'hint';
    tip.textContent = '共 ' + total + ' 条，显示前 ' + items.length + ' 条';
    box.appendChild(tip);
  }
  for (const it of items) {
    const row = document.createElement('div');
    row.className = 'galpic-row ggb-row';
    const info = document.createElement('div');
    info.className = 'galpic-info';
    const name = document.createElement('div');
    name.className = 'galpic-name ggb-name';
    name.textContent = it.title || '(无标题)';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const parts = [];
    if (it.size) parts.push('大小 ' + String(it.size).replace(/iB$/, 'B'));
    if (it.seeders != null) parts.push('S ' + it.seeders);
    if (it.leechers != null) parts.push('L ' + it.leechers);
    meta.textContent = parts.join(' · ');
    info.appendChild(name);
    if (parts.length) info.appendChild(meta);
    row.appendChild(info);
    const copyBtn = document.createElement('button');
    copyBtn.className = 'small';
    copyBtn.dataset.action = 'copyGgbMagnet';
    copyBtn.dataset.id = ggbItemId(it);
    copyBtn.textContent = '复制磁链';
    row.appendChild(copyBtn);
    box.appendChild(row);
  }
}

async function doGgbSearchBySubject(subjectId) {
  showCenterStatus('正在获取游戏名称...', true, 0);
  try {
    const info = await fetchSubjectInfo(subjectId);
    hideCenterStatus();
    if (info.title) doGgbSearch(info.title);
    else showCenterStatus('无法获取游戏名称', false, 2200);
  } catch (e) {
    hideCenterStatus();
    showCenterStatus('获取游戏名称失败：' + e.message, false, 2600);
  }
}

function renderGalpicList(items) {
  const box = $('galpicListContent');
  box.innerHTML = '';
  for (const g of items) {
    const row = document.createElement('div');
    row.className = 'galpic-row';
    const info = document.createElement('div');
    info.className = 'galpic-info';
    const name = document.createElement('div');
    name.className = 'galpic-name';
    name.textContent = g.title;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = '图片 ' + g.imageCount + ' · 资源 ' + g.resourceCount;
    info.appendChild(name);
    info.appendChild(meta);
    const btn = document.createElement('button');
    btn.className = 'small';
    btn.textContent = '查看';
    btn.dataset.action = 'galpicView';
    btn.dataset.gid = g.gid;
    row.appendChild(info);
    row.appendChild(btn);
    box.appendChild(row);
  }
}

async function getGalpicImageUrls(gid) {
  const html = await fetchText('https://www.galpic.xyz/show/' + gid);
  const m = html.match(/var\s+pnum\s*=\s*(\d+)/);
  if (!m) throw new Error('无法获取图片数量');
  const pnum = parseInt(m[1]);
  const urls = [];
  for (let i = 0; i <= pnum; i++) urls.push(getGalpicImageUrl(gid, i));
  return urls;
}

async function doGalpicView(gid) {
  $('galpicViewTitle').textContent = gid;
  $('galpicViewContent').innerHTML = '<p class="hint">正在加载图片...</p>';
  openPage('galpicViewScreen');
  try {
    const urls = await getGalpicImageUrls(gid);
    const box = $('galpicViewContent');
    box.innerHTML = '';
    for (let i = 0; i < urls.length; i++) {
      const data = await proxyImage(urls[i], '', 'https://www.galpic.xyz/');
      const img = document.createElement('img');
      if (data && data.base64) img.src = 'data:' + data.mime + ';base64,' + data.base64;
      else img.alt = '图片加载失败 ' + (i + 1);
      box.appendChild(img);
    }
    if (!urls.length) box.innerHTML = '<p class="hint">无图片</p>';
  } catch (e) {
    $('galpicViewContent').innerHTML = '<p class="hint status error">加载失败：' + e.message + '</p>';
  }
}

// 原生返回手势 / 返回键的统一入口：有上一页就返回并保留状态，栈空才退出应用回桌面
function setupBackButton() {
  window.__dfBack = function () {
    if (typeof hideCenterStatus === 'function') hideCenterStatus();
    if (pageStack.length > 0) {
      goBack();
      return true;
    }
    if (window.DFBridge && typeof window.DFBridge.exitApp === 'function') {
      window.DFBridge.exitApp();
    } else {
      const Plugins = (typeof Capacitor !== 'undefined' && Capacitor.Plugins) ? Capacitor.Plugins : null;
      if (Plugins && Plugins.App && typeof Plugins.App.exitApp === 'function') {
        Plugins.App.exitApp();
      }
    }
    return false;
  };
}

// 顶层模块切换：本月新作 / 搜索 / 我的（底部导航）
function switchMainModule(which) {
  $('navIncoming').classList.toggle('active', which === 'incoming');
  $('navSearch').classList.toggle('active', which === 'search');
  $('navMine').classList.toggle('active', which === 'mine');
  const panels = { incoming: $('incomingPanel'), search: $('searchPanel'), mine: $('minePanel') };
  for (const key of Object.keys(panels)) {
    const p = panels[key];
    const visible = key === which;
    p.style.display = visible ? '' : 'none';
    if (visible) {
      p.classList.remove('module-fade');
      void p.offsetWidth;
      p.classList.add('module-fade');
    }
  }
  const subtitle = $('headerSubtitle');
  if (subtitle) {
    subtitle.textContent = which === 'incoming'
      ? '2DFan · galpic · ggb 一站式资源助手'
      : which === 'search'
        ? '可切换 2DFan / ggb 来源搜索'
        : '收藏、Cookie 与图片设置';
  }
  // 清除上一模块遗留的状态文字（如「本月新作：X 条」），避免搜索模块下方出现无关提示
  if (which !== 'incoming') setStatus('', '');
}

function updateCookieStatus() {
  const ok = !!(getCookie());
  setCookieStatus(ok ? '已保存 Cookie（可点验证）' : '未登录', ok ? 'ok' : '');
}

function saveCookie() {
  localStorage.setItem('df_session', $('cookieSession').value.trim());
  localStorage.setItem('df_remember', $('cookieRemember').value.trim());
  updateCookieStatus();
}

function loadCookie() {
  $('cookieSession').value = localStorage.getItem('df_session') || '';
  $('cookieRemember').value = localStorage.getItem('df_remember') || '';
  updateCookieStatus();
}

// Cookie 卡片在「验证页」与「我的 > Cookie 管理」之间复用同一个 DOM，避免重复 id
function mountCookieCard(toManage) {
  const card = $('cookieCard');
  if (!card) return;
  if (toManage) {
    $('cookieManageSlot').appendChild(card);
  } else {
    $('authScreen').appendChild(card);
  }
}

function showAuth(msg) {
  $('checkingScreen').style.display = 'none';
  $('appScreen').style.display = 'none';
  $('authScreen').style.display = 'flex';
  mountCookieCard(false);
  setCookieStatus(msg || '未登录', msg ? 'error' : '');
}

function enterApp(autoFetch) {
  $('checkingScreen').style.display = 'none';
  $('authScreen').style.display = 'none';
  $('appScreen').style.display = '';
  mountCookieCard(true);
  // 进入主页面默认本月新作 + 排除三无 + 当前年月
  $('excludeSanyao').checked = true;
  updateIncUrlHint();
  switchMainModule('incoming');
  updateCookieStatus();
  if (autoFetch) doIncomingFetch();
}

// 通过首页登录态判断 Cookie 是否有效：未登录时首页会有 href="/login" 的「登录」入口
async function checkCookieValid(cookie) {
  if (!cookie) return false;
  try {
    const html = await fetchText(BASE_URL + '/', cookie);
    const hasLoginLink = /href="\/login"[^>]*>\s*登录\s*<\/a>/.test(html);
    const hasLogout = /href="\/logout"|退出登录|个人中心|用户中心|href="\/user\b|href="\/account\b/i.test(html);
    if (hasLogout) return true;
    if (!hasLoginLink) {
      try {
        const results = await search2dfan('test', cookie);
        if (results.length) return true;
      } catch (e) { /* 搜索兜底失败不影响下面的判断 */ }
    }
    return false;
  } catch (e) {
    return false;
  }
}

async function verifyCookie() {
  const cookie = getCookie();
  if (!cookie) { setCookieStatus('请先填写 Cookie', 'error'); return; }
  saveCookie();
  setCookieStatus('正在验证...', '');
  try {
    const ok = await checkCookieValid(cookie);
    if (ok) {
      setCookieStatus('Cookie 有效，正在进入...', 'ok');
      await sleep(300);
      enterApp(true);
    } else {
      setCookieStatus('Cookie 无效或已过期，请重新填写', 'error');
    }
  } catch (e) {
    setCookieStatus('验证失败：' + e.message, 'error');
  }
}

function loadThumb(img, url, cookie) {
  proxyImage(url, cookie).then((data) => {
    if (data && img) img.src = 'data:' + data.mime + ';base64,' + data.base64;
  });
}

// ===== 无图模式 =====
const NO_IMAGE_KEY = 'df_no_image';
let noImageMode = false;

function loadNoImageMode() {
  try { noImageMode = localStorage.getItem(NO_IMAGE_KEY) === '1'; } catch (e) { noImageMode = false; }
  const t = $('noImageToggle');
  if (t) t.checked = noImageMode;
}

// 切换后即时作用于已渲染的列表：隐藏/恢复封面与 GG 按钮；关闭时补加载未请求过的封面
function applyNoImageDom() {
  document.querySelectorAll('button[data-action="galpicSearch"], button[data-action="galpicBySubject"]').forEach((b) => {
    b.style.display = noImageMode ? 'none' : '';
  });
  document.querySelectorAll('.result img[data-url]').forEach((img) => {
    if (noImageMode) {
      img.style.display = 'none';
    } else {
      img.style.display = '';
      if (!img.getAttribute('src')) loadThumb(img, img.dataset.url, getCookie());
    }
  });
}

function setNoImageMode(on) {
  noImageMode = !!on;
  try { localStorage.setItem(NO_IMAGE_KEY, noImageMode ? '1' : '0'); } catch (e) {}
  applyNoImageDom();
}

// 本月新作结果渲染（与搜索结果的「介绍」按钮一致）
function renderIncoming(items) {
  const box = $('incResults');
  box.innerHTML = '';
  $('incCount').textContent = items.length + ' 条';
  const showThumb = true;
  for (const r of items) {
    const div = document.createElement('div');
    div.className = 'result';
    let html = '<a href="https://fan2d.top/subjects/' + r.subjectId + '" target="_blank">' + r.title + '</a>';
    html += '<div class="meta">' + [r.brand, r.releaseDate].filter(Boolean).join(' · ') + '</div>';
    if (showThumb && r.thumbnail) {
      html += '<img data-url="' + r.thumbnail + '" src=""' + (noImageMode ? ' style="display:none"' : '') + '>';
    }
    const introUrl = r.topicUrl ? ('https://fan2d.top' + r.topicUrl) : ('https://fan2d.top/subjects/' + r.subjectId);
    html += '<div class="actions">';
    html += '<button class="small" data-action="scrape2d" data-url="' + introUrl + '">介绍</button>';
    html += '<button class="small secondary" data-action="galpicSearch" data-title="' + encodeURIComponent(r.title) + '"' + (noImageMode ? ' style="display:none"' : '') + '>GG</button>';
    html += '<button class="small secondary" data-action="ggbSearch" data-title="' + encodeURIComponent(r.title) + '">下载</button>';
    html += '<button class="small secondary" data-action="copyTitle" data-title="' + encodeURIComponent(r.title) + '">复制</button>';
    html += '</div>';
    div.innerHTML = html;
    box.appendChild(div);
    if (showThumb && r.thumbnail && !noImageMode) loadThumb(div.querySelector('img'), r.thumbnail, getCookie());
  }
}

// 初始化年月下拉框：年 2010..当前年+1，月 1..12；默认当前年月
function initIncomingSelects() {
  const now = new Date();
  const curYear = now.getFullYear();
  const curMonth = now.getMonth() + 1;
  const ySel = $('incYear');
  const mSel = $('incMonth');
  ySel.innerHTML = '';
  for (let y = curYear + 1; y >= 2010; y--) {
    const o = document.createElement('option');
    o.value = String(y); o.textContent = String(y) + ' 年';
    ySel.appendChild(o);
  }
  ySel.value = String(curYear);
  mSel.innerHTML = '';
  for (let m = 1; m <= 12; m++) {
    const o = document.createElement('option');
    o.value = String(m).padStart(2, '0'); o.textContent = String(m) + ' 月';
    mSel.appendChild(o);
  }
  mSel.value = String(curMonth).padStart(2, '0');
  updateIncUrlHint();
}

function updateIncUrlHint() {
  const y = $('incYear').value;
  const m = $('incMonth').value;
  const ex = $('excludeSanyao').checked;
  const url = BASE_URL + '/incoming/' + y + '/' + m + (ex ? '?filter_by=all' : '');
  $('incUrlHint').textContent = url;
}

async function doIncomingFetch() {
  const y = $('incYear').value;
  const m = $('incMonth').value;
  const ex = $('excludeSanyao').checked;
  setProgress(30, '正在抓取 ' + y + ' 年 ' + parseInt(m, 10) + ' 月新作...');
  try {
    const items = await fetchIncoming(y, m, ex, getCookie());
    renderIncoming(items);
    setProgress(0, '本月新作：' + items.length + ' 条（' + (ex ? '排除三无' : '全部') + '）');
  } catch (e) {
    setStatus('抓取失败：' + e.message, 'error');
  }
}

// ===== 搜索模块 =====
let searchSeq = 0;
let searchState = { keyword: '', page: 1, totalPages: 1 };

// 搜索来源切换：两个搜索框各有一个下拉，切换时互相同步并更新提示文案
function getSearchSource() {
  const activeVisible = $('searchActive').style.display !== 'none';
  return (activeVisible ? $('searchSourceTop') : $('searchSource')).value;
}
function setSearchSource(value) {
  const source = value === 'ggb' ? 'ggb' : '2dfan';
  $('searchSource').value = source;
  $('searchSourceTop').value = source;
  const placeholder = source === 'ggb' ? '搜索 ggb 资源名' : '搜索 2DFan 游戏名';
  $('searchKeyword').placeholder = placeholder;
  $('searchKeywordTop').placeholder = placeholder;
}

async function doSearch(page) {
  const isPaging = (typeof page === 'number' && page > 0);
  let keyword;
  if (isPaging) {
    // 翻页沿用上次关键词，不重新读取输入框
    keyword = (searchState.keyword || '').trim();
  } else {
    // 新搜索：只取当前可见的搜索框（激活态用顶部框，空闲态用中间框），
    // 避免隐藏的中间框残留旧关键词覆盖新输入
    const activeVisible = $('searchActive').style.display !== 'none';
    keyword = ((activeVisible ? $('searchKeywordTop') : $('searchKeyword')).value || '').trim();
  }
  if (!keyword) { setStatus('请输入游戏名称', 'error'); return; }
  $('searchKeyword').value = keyword;
  $('searchKeywordTop').value = keyword;
  // ggb 来源：与点击「下载」走同一套搜索流程，关键词来自手动输入
  if (!isPaging && getSearchSource() === 'ggb') {
    doGgbSearch(keyword);
    return;
  }
  // 搜索框与按钮从页面中间移到最上面
  $('searchIdle').style.display = 'none';
  $('searchActive').style.display = '';
  const p = isPaging ? page : 1;
  searchState = { keyword, page: p, totalPages: searchState.totalPages };
  const mySeq = ++searchSeq;
  $('searchCount').textContent = '0 条';
  $('searchResults').innerHTML = '<p class="hint">正在搜索中...</p>';
  $('searchPager').innerHTML = '';
  try {
    const { items, totalPages } = await search2dfanPage(keyword, getCookie(), p);
    if (mySeq !== searchSeq) return;
    searchState.totalPages = Math.max(1, totalPages);
    renderSubjectCardsBlock($('searchResults'), items);
    $('searchCount').textContent = items.length + ' 条';
    if (!items.length) $('searchResults').innerHTML = '<p class="hint">无结果</p>';
    renderSearchPager();
  } catch (e) {
    if (mySeq !== searchSeq) return;
    $('searchResults').innerHTML = '<p class="hint status error">搜索失败：' + e.message + '</p>';
  }
}

function renderSearchPager() {
  const box = $('searchPager');
  box.innerHTML = '';
  if (searchState.totalPages <= 1) return;
  const prev = document.createElement('button');
  prev.className = 'small secondary';
  prev.textContent = '‹ 上一页';
  prev.disabled = searchState.page <= 1;
  prev.onclick = () => doSearch(searchState.page - 1);
  const label = document.createElement('span');
  label.className = 'hint';
  label.style.margin = '0 4px';
  label.textContent = searchState.page + ' / ' + searchState.totalPages;
  const next = document.createElement('button');
  next.className = 'small secondary';
  next.textContent = '下一页 ›';
  next.disabled = searchState.page >= searchState.totalPages;
  next.onclick = () => doSearch(searchState.page + 1);
  box.appendChild(prev);
  box.appendChild(label);
  box.appendChild(next);
}

// 通用卡片渲染（搜索 / 收藏共用），保留介绍与 GG 按钮
// useSubjectId=true（收藏）：按钮一律以 subjectId 为准，点击时实时解析准确标题/介绍帖，避免收藏卡片解析错位
function renderSubjectCardsBlock(box, items, useSubjectId) {
  box.innerHTML = '';
  for (const r of items) {
    const div = document.createElement('div');
    div.className = 'result';
    let html = '<a href="https://fan2d.top/subjects/' + r.subjectId + '" target="_blank">' + r.title + '</a>';
    html += '<div class="meta">' + [r.brand, r.releaseDate].filter(Boolean).join(' · ') + '</div>';
    if (r.thumbnail) html += '<img data-url="' + r.thumbnail + '" src=""' + (noImageMode ? ' style="display:none"' : '') + '>';
    const sid = r.subjectId;
    html += '<div class="actions">';
    if (useSubjectId) {
      html += '<button class="small" data-action="introBySubject" data-sid="' + sid + '">介绍</button>';
      html += '<button class="small secondary" data-action="galpicBySubject" data-sid="' + sid + '"' + (noImageMode ? ' style="display:none"' : '') + '>GG</button>';
      html += '<button class="small secondary" data-action="ggbBySubject" data-sid="' + sid + '">下载</button>';
      html += '<button class="small secondary" data-action="copyBySubject" data-sid="' + sid + '">复制</button>';
    } else {
      const introUrl = r.topicUrl ? ('https://fan2d.top' + r.topicUrl) : ('https://fan2d.top/subjects/' + sid);
      html += '<button class="small" data-action="scrape2d" data-url="' + introUrl + '">介绍</button>';
      html += '<button class="small secondary" data-action="galpicSearch" data-title="' + encodeURIComponent(r.title) + '"' + (noImageMode ? ' style="display:none"' : '') + '>GG</button>';
      html += '<button class="small secondary" data-action="ggbSearch" data-title="' + encodeURIComponent(r.title) + '">下载</button>';
      html += '<button class="small secondary" data-action="copyTitle" data-title="' + encodeURIComponent(r.title) + '">复制</button>';
    }
    html += '</div>';
    div.innerHTML = html;
    box.appendChild(div);
    if (r.thumbnail && !noImageMode) loadThumb(div.querySelector('img'), r.thumbnail, getCookie());
  }
}

// ===== 我的收藏 =====
const FAV_USER_ID = '341074';
let favState = { order: 'recent', page: 1, totalPages: 1 };

function getFavTotalPages(html) {
  // 收藏页分页链接形如 ?order=recent&amp;page=2，复用通用解析
  return getMaxPageFromHtml(html);
}

// 收藏页卡片结构与搜索页不同（nexus-favorite-grid-card / nexus-favorite-list-card），
// 这里用通用方式提取所有 /subjects/ID 链接，兼容任意包装结构。
function parseFavoriteItems(html) {
  // 先试标准 subject-card
  let items = parseSubjectCards(html);
  if (items.length) return items;

  // 通用兜底：抓取所有指向 /subjects/ID 的标题链接
  const results = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="\/subjects\/(\d+)"[^>]*>([\s\S]{0,200}?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const subjectId = m[1];
    if (seen.has(subjectId)) continue;
    const title = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    // 在链接附近窗口里找封面与介绍链接
    const ctx = html.slice(Math.max(0, m.index - 2500), m.index + 2500);
    const thumbMatch = ctx.match(/<img[^>]*src="(https?:\/\/[^"]+)"/);
    const topicMatch = ctx.match(/href="\/topics\/(\d+)"/);
    const brandMatch = ctx.match(/品牌:<\/span>[\s\S]{0,200}?<a[^>]*>([^<]+)<\/a>/);
    const dateMatch = ctx.match(/发售日期:<\/span>[\s\S]{0,300}?<time[^>]*>\s*([^<]+)/);
    seen.add(subjectId);
    results.push({
      subjectId, title,
      brand: brandMatch ? brandMatch[1].trim() : '',
      releaseDate: dateMatch ? dateMatch[1].trim() : '',
      thumbnail: thumbMatch ? thumbMatch[1] : '',
      topicUrl: topicMatch ? '/topics/' + topicMatch[1] : '',
      hasDownloads: false,
    });
  }
  return results;
}

async function fetchFavorites(order, page) {
  let url = BASE_URL + '/users/' + FAV_USER_ID + '/favorites?order=' + encodeURIComponent(order);
  if (page > 1) url += '&page=' + page;
  const html = await fetchText(url, getCookie());
  return { items: parseFavoriteItems(html), totalPages: getFavTotalPages(html), html };
}

function renderFavPager() {
  const box = $('favPager');
  box.innerHTML = '';
  if (favState.totalPages <= 1) return;
  const prev = document.createElement('button');
  prev.className = 'small secondary';
  prev.textContent = '‹ 上一页';
  prev.disabled = favState.page <= 1;
  prev.onclick = () => doFavoritesFetch(favState.page - 1);
  const label = document.createElement('span');
  label.className = 'hint';
  label.style.margin = '0 4px';
  label.textContent = favState.page + ' / ' + favState.totalPages;
  const next = document.createElement('button');
  next.className = 'small secondary';
  next.textContent = '下一页 ›';
  next.disabled = favState.page >= favState.totalPages;
  next.onclick = () => doFavoritesFetch(favState.page + 1);
  box.appendChild(prev);
  box.appendChild(label);
  box.appendChild(next);
}

async function doFavoritesFetch(page) {
  const order = $('favOrder').value || 'recent';
  const p = (typeof page === 'number' && page > 0) ? page : 1;
  favState.order = order;
  favState.page = p;
  $('favResults').innerHTML = '<p class="hint">正在加载...</p>';
  $('favPager').innerHTML = '';
  try {
    const { items, totalPages, html } = await fetchFavorites(order, p);
    favState.totalPages = Math.max(1, totalPages);
    renderSubjectCardsBlock($('favResults'), items, true);
    if (!items.length) {
      // 诊断：区分「无收藏」与「未登录/解析失败」，便于定位问题
      let diag = '无结果';
      const isLogin = /<title>登录/.test(html) || /href="\/login"/.test(html);
      if (isLogin) diag = ' Cookie 可能已失效（页面跳转到了登录页），请到「Cookie 管理」更新';
      else if (/favorites-container|nexus-favorite/.test(html)) diag = ' 已打开收藏页但未解析到作品，可能是收藏为空或结构有变化';
      $('favResults').innerHTML = '<p class="hint">' + diag + '</p>';
    }
    renderFavPager();
  } catch (e) {
    $('favResults').innerHTML = '<p class="hint status error">加载失败：' + e.message + '</p>';
  }
}

function openFavorites() {
  openPage('favoritesScreen');
  doFavoritesFetch(1);
}

// 从作品详情页解析准确标题 + 介绍帖链接（收藏页卡片结构特殊，title/topicUrl 可能抓错，一律以此为准）
const subjectInfoCache = {};
async function fetchSubjectInfo(subjectId) {
  const key = String(subjectId);
  if (subjectInfoCache[key]) return subjectInfoCache[key];
  const html = await fetchText(BASE_URL + '/subjects/' + key, getCookie());
  const titleMatch = html.match(/<h1[^>]*class="[^"]*subject-title[^"]*"[^>]*>([\s\S]{0,160}?)<\/h1>/) ||
    html.match(/<h1[^>]*>([\s\S]{0,160}?)<\/h1>/);
  const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
  let t = html.match(/<a[^>]*class="[^"]*view-more-link[^"]*"[^>]*href="(\/topics\/\d+)"/);
  if (!t) t = html.match(/<a[^>]*href="(\/topics\/\d+)"[^>]*class="[^"]*view-more-link/);
  if (!t) {
    const topics = [...html.matchAll(/href="(\/topics\/\d+)"[^>]*>([\s\S]{0,160}?)<\/a>/g)];
    const intro = topics.find((x) => /介绍/.test(x[2].replace(/<[^>]+>/g, '')));
    if (intro) t = [intro[0], intro[1]];
  }
  const info = { title, topicUrl: t ? t[1] : '' };
  subjectInfoCache[key] = info;
  return info;
}

// 作品详情页本身没有 topic-content-body，需要从其"继续阅读"/介绍帖链接解析出真正的介绍页
async function resolveIntroUrl(url) {
  if (/\/topics\/\d+/.test(url)) return url;
  const m = url.match(/\/subjects\/(\d+)/);
  if (!m) return url;
  setProgress(15, '正在定位介绍页...');
  try {
    const info = await fetchSubjectInfo(m[1]);
    if (info.topicUrl) return BASE_URL + info.topicUrl;
  } catch (e) { /* 解析失败则按原链接继续 */ }
  return url;
}

// 收藏项：GG 按钮用可靠的 subjectId 解析准确游戏名后再搜索
async function doGalpicSearchBySubject(subjectId) {
  showToast('加载中…', 0);
  try {
    const info = await fetchSubjectInfo(subjectId);
    hideToast();
    if (info.title) doGalpicSearch(info.title);
    else showToast('无法获取游戏名称', 3000);
  } catch (e) {
    hideToast();
    showToast('获取游戏名称失败：' + e.message, 3000);
  }
}

// 收藏项：复制按钮用可靠的 subjectId 解析准确游戏名
async function copyTitleBySubject(subjectId) {
  try {
    const info = await fetchSubjectInfo(subjectId);
    if (info.title) copyTitle(info.title);
    else showToast('无法获取游戏名称', 3000);
  } catch (e) {
    showToast('获取游戏名称失败：' + e.message, 3000);
  }
}

async function doScrape(urlArg) {
  const url = (typeof urlArg === 'string' && urlArg.trim()) ? urlArg.trim() : '';
  if (!url) { showToast('无详情页', 3000); return; }
  showToast('加载中…', 0); // 常驻，直到成功跳转或失败
  setProgress(20, '正在抓取介绍页...');
  try {
    const introUrl = await resolveIntroUrl(url);
    let html = await scrape2dfan(introUrl, getCookie());
    if (!hasDetailContent(html)) {
      hideToast();
      setProgress(0, '');
      showToast('无详情页', 3000);
      return;
    }
    if (noImageMode) {
      // 无图模式：不下载任何介绍页图片，直接移除 img 标签，避免 WebView 自行加载原链接
      setProgress(60, '无图模式，跳过图片');
      html = stripImagesForNoImage(html);
    } else {
      setProgress(60, '正在处理介绍页图片...');
      html = await inlineImagesAsDataUri(html, getCookie(), (msg) => setProgress(60, msg));
    }
    const titleMatch = html.match(/<a[^>]*>([^<]+)<\/a>/);
    hideToast();
    showDetail(titleMatch ? titleMatch[1].trim() : '介绍页', html);
    setProgress(0, '介绍页已加载');
  } catch (e) {
    hideToast();
    setStatus('抓取失败：' + e.message, 'error');
    showToast('无详情页', 3000);
  }
}

function wire() {
  document.querySelectorAll('.group-title').forEach((title) => {
    title.onclick = () => {
      const body = $(title.dataset.group);
      const collapsed = title.classList.toggle('collapsed');
      body.classList.toggle('collapsed', collapsed);
    };
  });
  $('navIncoming').onclick = () => switchMainModule('incoming');
  $('navSearch').onclick = () => switchMainModule('search');
  $('navMine').onclick = () => switchMainModule('mine');
  $('incFetchBtn').onclick = doIncomingFetch;
  $('incYear').onchange = updateIncUrlHint;
  $('incMonth').onchange = updateIncUrlHint;
  $('excludeSanyao').onchange = updateIncUrlHint;
  $('searchBtn').onclick = doSearch;
  $('searchBtnTop').onclick = doSearch;
  $('searchKeyword').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('searchKeywordTop').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('searchSource').onchange = (e) => setSearchSource(e.target.value);
  $('searchSourceTop').onchange = (e) => setSearchSource(e.target.value);
  setSearchSource('2dfan');
  $('mineFavorites').onclick = openFavorites;
  $('mineCookie').onclick = () => openPage('cookieManageScreen');
  $('mineImage').onclick = () => openPage('imageManageScreen');
  loadNoImageMode();
  $('noImageToggle').onchange = (e) => setNoImageMode(e.target.checked);
  $('favOrder').onchange = () => doFavoritesFetch(1);
  $('saveCookieBtn').onclick = saveCookie;
  $('verifyCookieBtn').onclick = verifyCookie;
  $('loginBtn').onclick = openLogin;
  $('readCookieBtn').onclick = () => readCookieFromNative(true);
  $('detailBackBtn').onclick = goBack;
  $('galpicListBackBtn').onclick = goBack;
  $('galpicViewBackBtn').onclick = goBack;
  $('ggbSearchBackBtn').onclick = goBack;
  $('favoritesBackBtn').onclick = goBack;
  $('cookieManageBackBtn').onclick = goBack;
  $('ggbCheckBtn').onclick = checkGgbAccess;
  $('ggbOpenBtn').onclick = openGgbSite;
  $('imageManageBackBtn').onclick = goBack;
  $('centerStatus').onclick = hideCenterStatus;
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'scrape2d') {
      doScrape(btn.dataset.url);
    } else if (btn.dataset.action === 'introBySubject') {
      doScrape(BASE_URL + '/subjects/' + btn.dataset.sid);
    } else if (btn.dataset.action === 'galpicSearch') {
      doGalpicSearch(decodeURIComponent(btn.dataset.title || ''));
    } else if (btn.dataset.action === 'galpicBySubject') {
      doGalpicSearchBySubject(btn.dataset.sid);
    } else if (btn.dataset.action === 'ggbSearch') {
      doGgbSearch(decodeURIComponent(btn.dataset.title || ''));
    } else if (btn.dataset.action === 'ggbBySubject') {
      doGgbSearchBySubject(btn.dataset.sid);
    } else if (btn.dataset.action === 'copyTitle') {
      copyTitle(decodeURIComponent(btn.dataset.title || ''));
    } else if (btn.dataset.action === 'copyBySubject') {
      copyTitleBySubject(btn.dataset.sid);
    } else if (btn.dataset.action === 'galpicView') {
      doGalpicView(btn.dataset.gid);
    } else if (btn.dataset.action === 'copyGgbMagnet') {
      copyGgbMagnet(btn.dataset.id);
    }
  });
  setupBackButton();
  boot();
}

async function boot() {
  showChecking('正在检测中...');
  loadCookie();
  initIncomingSelects();
  let cookie = getCookie();
  // 本地没保存时，静默尝试从 WebView 读取已登录的 Cookie
  if (!cookie && getCookieLogin()) {
    showChecking('正在读取登录状态...');
    await readCookieFromNative(false);
    cookie = getCookie();
  }
  if (!cookie) {
    showAuth('请填写 Cookie 并点「验证并进入」');
    return;
  }
  showChecking('正在验证 Cookie...');
  const ok = await checkCookieValid(cookie);
  if (ok) {
    showChecking('检测成功，正在进入...');
    await sleep(250);
    enterApp(true);
  } else {
    showAuth('已保存的 Cookie 无效，请重新填写');
  }
}

wire();
