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
  // 兼容普通卡片、榜单卡片（subject-card subject-card--ranked）等变体
  const cards = html.split(/<div class="subject-card(?:\s[^"]*)?"/);
  for (let i = 1; i < cards.length; i++) {
    const card = cards[i];
    const titleMatch = card.match(/href="\/subjects\/(\d+)"[^>]*>([^<]+)<\/a>/);
    if (!titleMatch) continue;
    const subjectId = titleMatch[1];
    const title = titleMatch[2].trim();
    const thumbMatch = card.match(/<img[^>]*src="([^"]+)"[^>]*alt="[^"]*"[^>]*\/>/) ||
      card.match(/<img[^>]*alt="[^"]*"[^>]*src="([^"]+)"/);
    const thumbnail = thumbMatch ? thumbMatch[1] : '';
    const brandMatch = card.match(/品牌:<\/span>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
    const brandHref = brandMatch ? brandMatch[1] : '';
    const brand = brandMatch ? brandMatch[2].trim() : '';
    const dateMatch = card.match(/发售日期:<\/span>[\s\S]*?<time[^>]*>\s*([^<]+)/);
    const releaseDate = dateMatch ? dateMatch[1].trim() : '';
    const hasIntro = card.includes('介绍:') && card.includes('href="/topics/');
    const introTopicMatch = card.match(/介绍:[\s\S]*?href="\/topics\/(\d+)"/);
    const introUrl = hasIntro && introTopicMatch ? '/topics/' + introTopicMatch[1] : '';
    const hasDownloads = card.includes('下载:') && card.includes('subject-card-btn');
    const rankMatch = card.match(/subject-card-rank-badge-number">\s*(\d+)\s*</);
    const rank = rankMatch ? rankMatch[1] : '';
    results.push({ subjectId, title, brand, brandHref, releaseDate, thumbnail, topicUrl: introUrl, hasIntro, hasDownloads, rank });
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
async function search2dfanPage(keyword, cookie, page, filters) {
  let url = BASE_URL + '/search?keyword=' + encodeURIComponent(keyword);
  if (filters) {
    if (filters.trans) url += '&trans_status=' + encodeURIComponent(filters.trans);
    if (filters.filter_by) url += '&filter_by=' + encodeURIComponent(filters.filter_by);
    if (filters.order) url += '&order=' + encodeURIComponent(filters.order);
  }
  if (page > 1) url += '&page=' + page;
  const html = await fetchText(url, cookie);
  return { items: parseSubjectCards(html), totalPages: getMaxPageFromHtml(html) };
}
function getSearchFilters() {
  return {
    trans: $('searchTrans') ? $('searchTrans').value : '',
    filter_by: $('searchFilterBy') ? $('searchFilterBy').value : '',
    order: $('searchOrder') ? $('searchOrder').value : '',
  };
}
function updateSearchFilterUi() {
  const row = $('searchFilterToggleRow');
  const box = $('searchFilters');
  if (!row || !box || !$('searchTrans') || !$('searchFilterBy') || !$('searchOrder')) return;
  const isGgb = getSearchSource() === 'ggb';
  row.style.display = isGgb ? 'none' : '';
  if (isGgb && box) box.style.display = 'none';
  const f = getSearchFilters();
  const parts = [$('searchTrans').selectedOptions[0].textContent, $('searchFilterBy').selectedOptions[0].textContent, $('searchOrder').selectedOptions[0].textContent]
    .filter((t) => !/^(汉化|内容|排序)：全部$|^排序：默认$/.test(t));
  const sum = $('searchFilterSummary');
  if (sum) sum.textContent = parts.length ? ' · ' + parts.join(' · ') : '';
}

// 本月新作：按年月抓取 incoming 页面；excludeSanyao=true 时加 filter_by=all（排除三无）
async function fetchIncoming(year, month, excludeSanyao, cookie) {
  let url = BASE_URL + '/incoming/' + year + '/' + month;
  if (excludeSanyao) url += '?filter_by=all';
  const html = await fetchText(url, cookie);
  return parseSubjectCards(html);
}

// ===== 2DFan 扩展内容：榜单 / 标签 / 动态 / 作品档案 / 评论 =====
function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function stripTags(s) {
  return String(s == null ? '' : s).replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
}
function fetchPageHtml(url) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml',
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8',
  };
  const cookie = getCookie();
  if (cookie) headers.Cookie = cookie;
  return withTimeout(nativeHttpRequest('GET', url, headers), 15000, '页面请求超时').then(async (resp) => {
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.text();
  });
}
function openExternalUrl(url) {
  if (!url) return;
  const CookieLogin = getCookieLogin();
  if (CookieLogin && typeof CookieLogin.openExternal === 'function') {
    CookieLogin.openExternal({ url: url }).catch((e) => showToast('打开失败：' + e.message, 2600));
    return;
  }
  window.open(url, '_blank');
}
function renderGenericPager(box, page, totalPages, onGo) {
  if (!box) return;
  box.innerHTML = '';
  if (!totalPages || totalPages <= 1) return;
  const prev = document.createElement('button');
  prev.className = 'small secondary';
  prev.textContent = '‹ 上一页';
  prev.disabled = page <= 1;
  prev.onclick = () => onGo(page - 1);
  const info = document.createElement('span');
  info.className = 'hint';
  info.style.margin = '0';
  info.textContent = page + ' / ' + totalPages;
  const next = document.createElement('button');
  next.className = 'small secondary';
  next.textContent = '下一页 ›';
  next.disabled = page >= totalPages;
  next.onclick = () => onGo(page + 1);
  box.appendChild(prev); box.appendChild(info); box.appendChild(next);
}

// 榜单 / 标签作品 / 动态共用解析
function parseActivityCards(html) {
  const out = [];
  const cards = html.split(/<article class="activity-card/);
  for (let i = 1; i < cards.length; i++) {
    const c = cards[i];
    const tm = c.match(/activity-card-title">[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!tm) continue;
    const author = (c.match(/activity-card-author-name">([^<]+)</) || [])[1] || '';
    const time = (c.match(/class="activity-card-time"[^>]*>([^<]+)</) || [])[1] || '';
    const context = (c.match(/activity-card-context-name">([^<]+)</) || [])[1] || '';
    const factsM = c.match(/class="activity-card-facts">([\s\S]*?)<\/div>/);
    const facts = factsM ? stripTags(factsM[1]).replace(/\s+/g, ' ') : '';
    const coverM = c.match(/class="activity-card-cover">[\s\S]*?<img[^>]*src="([^"]+)"/);
    out.push({ href: tm[1], title: stripTags(tm[2]), author, time, context, facts, cover: coverM ? coverM[1] : '' });
  }
  return out;
}
function parseTagDirectory(html) {
  const tiers = [];
  const tierRe = /<section class="tag-wall__tier[^"]*"[^>]*>([\s\S]*?)<\/section>/g;
  let m;
  while ((m = tierRe.exec(html)) !== null) {
    const block = m[1];
    const range = (block.match(/tag-wall__tier-range">([^<]+)</) || [])[1] || '';
    const count = (block.match(/tag-wall__tier-count">([^<]+)</) || [])[1] || '';
    const chips = [];
    const chipRe = /<a class="tag-chip[^"]*" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    let cm;
    while ((cm = chipRe.exec(block)) !== null) {
      const name = (cm[2].match(/tag-chip__name">([^<]+)</) || [])[1] || '';
      const cnt = (cm[2].match(/tag-chip__count">([^<]+)</) || [])[1] || '';
      if (name) chips.push({ name, count: cnt, href: cm[1] });
    }
    if (chips.length) tiers.push({ range, count, chips });
  }
  return tiers;
}
function parseComments(html) {
  const start = html.indexOf('id="comments-list"');
  const seg = start >= 0 ? html.slice(start) : html;
  const parts = seg.split(/<div class="comment-item(?:\s[^"]*)?"/);
  const out = [];
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    const author = (p.match(/comment-author-name">([^<]+)</) || [])[1] || '匿名';
    const time = (p.match(/class="comment-time"[^>]*>([^<]+)</) || [])[1] || '';
    const bodyM = p.match(/class="comment-content"[^>]*>([\s\S]*?)<\/div>/);
    const text = bodyM ? stripTags(bodyM[1].replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')) : '';
    if (text || author !== '匿名') out.push({ author, time, text });
  }
  return out;
}
function parseSubjectProfile(html) {
  const props = parseSubjectRatingProps(html) || {};
  const title = (html.match(/<h1 class="subject-title">([^<]+)<\/h1>/) || [])[1] || '';
  const cover = (html.match(/<img class="subject-cover-img"[^>]*src="([^"]+)"/) || [])[1] || '';
  const meta = {};
  const rowRe = /<div class="meta-row">\s*<dt>([^<]+)<\/dt>\s*<dd>([\s\S]*?)<\/dd>/g;
  let m;
  while ((m = rowRe.exec(html)) !== null) meta[m[1]] = stripTags(m[2]);
  const tags = [];
  const tagSec = html.match(/<div class="subject-tags-inline">([\s\S]*?)<\/div>/);
  if (tagSec) {
    const re = /<a class="nexus-tag" href="([^"]+)">([^<]+)<\/a>/g;
    let tm;
    while ((tm = re.exec(tagSec[1])) !== null) tags.push({ name: tm[2], href: tm[1] });
  }
  const navCounts = {};
  const navRe = /<span class="subject-nav-label">([^<]+)<\/span><span class="subject-nav-count">(\d+)<\/span>/g;
  while ((m = navRe.exec(html)) !== null) navCounts[m[1]] = m[2];
  return { subjectId: props.subjectId ? String(props.subjectId) : '', title, cover, meta, tags, navCounts, props };
}

// ggb / ggbases 下载资源搜索（移动版搜索接口，POST 表单，返回 JSON）
async function searchGgb(keyword, host) {
  const siteHost = String(host || 'ggb.dlgal.com').replace(/^https?:\/\//i, '').replace(/\/.*$/, '') || 'ggb.dlgal.com';
  const body = 'title=' + encodeURIComponent(keyword) + '&p=-1';
  const resp = await withTimeout(fetch('https://' + siteHost + '/search.so?json=1', {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': 'https://' + siteHost + '/',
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
async function fetchGgbMagnet(id, host) {
  const resourceId = String(id || '').trim();
  if (!resourceId) throw new Error('缺少资源 ID');
  const siteHost = String(host || 'ggb.dlgal.com').replace(/^https?:\/\//i, '').replace(/\/.*$/, '') || 'ggb.dlgal.com';
  const origin = 'https://' + siteHost;
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Referer': origin + '/',
  };
  const pageUrl = origin + '/magnet.so?id=' + encodeURIComponent(resourceId);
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
  const candidates = [finalUrl ? new URL(finalUrl).origin : '', origin, 'https://ggb.dlgal.com', 'https://www.ggbases.com', 'https://ggbases.com'];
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

// 复制 ggb 单条结果的磁链：带 20s 超时与「点此取消」
let magnetPending = false;
async function copyGgbMagnet(id, host) {
  if (magnetPending) return;
  magnetPending = true;
  let aborted = false;
  showToast('正在获取磁链…（点此取消）', 0, () => { aborted = true; hideToast(); });
  try {
    const magnet = await withTimeout(fetchGgbMagnet(id, host), 20000, '获取磁链超时');
    hideToast();
    if (aborted) return;
    await copyTitle(magnet);
  } catch (e) {
    hideToast();
    if (!aborted) showToast('复制磁链失败：' + e.message, 4500);
  } finally {
    magnetPending = false;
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
    box.textContent = '首页访问失败：' + e.message + '\n建议：切换网络源或开启代理';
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
    box.textContent = home + '\n搜索接口失败：' + e.message + '\n建议：切换网络源或开启代理';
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
async function inlineImagesAsDataUri(html, cookie, onProgress, maxImages) {
  const allRegex = /<img[^>]+src="(https?:\/\/[^"]+)"[^>]*>/g;
  const imgUrls = [];
  let m;
  while ((m = allRegex.exec(html)) !== null) {
    if (!imgUrls.includes(m[1])) imgUrls.push(m[1]);
  }
  const total = Math.min(imgUrls.length, maxImages || imgUrls.length);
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
  // 状态卡片已移除：错误信息改用顶部轻提示，长文案按字数延长停留，避免看不完
  if (msg && type === 'error') showToast(msg, Math.min(7000, Math.max(4000, String(msg).length * 90)));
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

function positionProgressBar() {
  const bar = $('progressBar');
  if (!bar) return;
  let host = $('appScreen');
  if (typeof pageStack !== 'undefined' && pageStack.length) {
    for (let i = pageStack.length - 1; i >= 0; i--) {
      const el = $(pageStack[i]);
      if (el && el.style.display !== 'none') { host = el; break; }
    }
  }
  const header = host && host.querySelector('header, .page-header');
  bar.style.top = header ? Math.round(header.getBoundingClientRect().bottom) + 'px' : '0px';
}
function setProgress(pct, text) {
  const bar = $('progressBar');
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (bar) {
    positionProgressBar();
    bar.style.display = p > 0 ? 'block' : 'none';
    const fill = $('progressFill');
    if (fill) fill.style.width = p + '%';
    const label = $('progressText');
    if (label && text) label.textContent = text;
  }
  // 进度文字仅做普通提示，不再依赖已移除的状态卡片；错误由 setStatus 走 toast
  if (text) setStatus(text, '');
}

// 页面栈：全屏子页面共用；返回时只隐藏当前页，保持上一页状态
const pageStack = [];
// 左边缘右滑返回：跟手拖动，超过 70px 触发返回，否则回弹
function bindSwipeBack(el) {
  if (el.dataset.swipeBound) return;
  el.dataset.swipeBound = '1';
  let startX = 0, startY = 0, dx = 0, tracking = false;
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    // CG 页左右滑动模式下，左边缘右滑属于「上一张」，不再触发侧滑返回
    if (el.id === 'galpicViewScreen' && typeof getCgSwipeMode === 'function' && getCgSwipeMode() === 'horizontal') return;
    const t = e.touches[0];
    startX = t.clientX; startY = t.clientY; dx = 0;
    tracking = startX <= 30;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!tracking || e.touches.length !== 1) return;
    const t = e.touches[0];
    const deltaX = t.clientX - startX;
    const deltaY = t.clientY - startY;
    if (deltaX < 0 || Math.abs(deltaY) > Math.abs(deltaX)) { tracking = false; return; }
    dx = deltaX;
    el.classList.remove('page-in');
    el.style.transform = 'translateX(' + dx + 'px)';
  }, { passive: true });
  const finishSwipe = (allowBack) => {
    if (!tracking) return;
    tracking = false;
    el.style.transform = '';
    if (allowBack && dx > 70) {
      goBack();
    } else if (dx > 0) {
      el.classList.remove('page-in');
      void el.offsetWidth;
      el.classList.add('page-in');
    }
  };
  el.addEventListener('touchend', () => finishSwipe(true), { passive: true });
  el.addEventListener('touchcancel', () => finishSwipe(false), { passive: true });
}
function openPage(id) {
  const el = $(id);
  if (!el) return;
  bindSwipeBack(el);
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

// ===== 介绍页 2DFan 收藏 =====
// 收藏状态来自 /subjects/{id} 页面 SubjectRatingPanel 的 data-props.isFavorited；
// 收藏/取消对应 POST/DELETE /subjects/{id}/(add|remove)_favorite，需带 X-CSRF-Token。
const detailFavState = { subjectId: '', favorited: false, csrf: '', loading: false, ready: false, reqSeq: 0 };
const subjectIdByUrlCache = {};

function extractSubjectIdFromUrl(url) {
  const m = String(url || '').match(/\/subjects\/(\d+)/);
  return m ? m[1] : '';
}

async function resolveDetailSubjectId(url) {
  const direct = extractSubjectIdFromUrl(url);
  if (direct) return direct;
  const key = String(url || '');
  if (!key) return '';
  if (subjectIdByUrlCache[key]) return subjectIdByUrlCache[key];
  try {
    const html = await fetchText(key, getCookie());
    // 优先面包屑/作品上下文条，避免误取侧栏推荐作品
    const m = html.match(/class="[^"]*breadcrumb-link[^"]*"[^>]*href="\/subjects\/(\d+)"/) ||
      html.match(/class="[^"]*subject-context-strip[^"]*"[^>]*href="\/subjects\/(\d+)"/) ||
      html.match(/\/subjects\/(\d+)/);
    if (m) { subjectIdByUrlCache[key] = m[1]; return m[1]; }
  } catch (e) { /* 解析不到则不显示收藏按钮 */ }
  return '';
}

function parseSubjectRatingProps(html) {
  const panel = html.match(/data-island="SubjectRatingPanel"[\s\S]{0,800}?data-props="([^"]+)"/);
  if (!panel) return null;
  const raw = panel[1]
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// 作品页 HTML 缓存：收藏状态、档案头、评论区共用同一份请求
const subjectPageHtmlCache = {};
async function getSubjectPageHtml(subjectId) {
  const sid = String(subjectId || '');
  if (!sid) return '';
  if (subjectPageHtmlCache[sid]) return subjectPageHtmlCache[sid];
  const url = BASE_URL + '/subjects/' + sid;
  const html = await fetchPageHtml(url);
  const keys = Object.keys(subjectPageHtmlCache);
  if (keys.length >= 8) delete subjectPageHtmlCache[keys[0]];
  subjectPageHtmlCache[sid] = html;
  return html;
}

function renderDetailFavBtn() {
  const btn = $('detailFavBtn');
  if (!btn) return;
  if (!detailFavState.ready || !detailFavState.subjectId) { btn.style.display = 'none'; return; }
  btn.style.display = '';
  btn.textContent = detailFavState.loading ? '处理中…' : (detailFavState.favorited ? '取消收藏' : '收藏');
  btn.classList.toggle('is-favorited', detailFavState.favorited);
  btn.disabled = detailFavState.loading;
}

function detailFavGetHeaders(accept) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
    'Accept': accept || 'text/html,application/xhtml+xml',
  };
  const cookie = getCookie();
  if (cookie) headers.Cookie = cookie;
  return headers;
}

async function loadDetailFavState(subjectId) {
  const seq = ++detailFavState.reqSeq;
  detailFavState.subjectId = subjectId || '';
  detailFavState.favorited = false;
  detailFavState.csrf = '';
  detailFavState.loading = false;
  detailFavState.ready = false;
  renderDetailFavBtn();
  if (!detailFavState.subjectId) return;
  try {
    const html = await getSubjectPageHtml(detailFavState.subjectId);
    if (seq !== detailFavState.reqSeq) return; // 已切到别的介绍页，丢弃旧结果
    const csrfMatch = html.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i);
    if (csrfMatch) detailFavState.csrf = csrfMatch[1];
    const props = parseSubjectRatingProps(html);
    detailFavState.favorited = !!(props && props.isFavorited);
    detailFavState.ready = true;
    renderDetailFavBtn();
  } catch (e) {
    if (seq !== detailFavState.reqSeq) return;
    // 检测失败仍显示按钮，点击时会重新获取 csrf 与状态
    detailFavState.ready = true;
    renderDetailFavBtn();
  }
}

async function toggleDetailFavorite() {
  const st = detailFavState;
  if (!st.subjectId || st.loading) return;
  if (!getCookie()) { showToast('请先登录并设置 Cookie', 3000); return; }
  st.loading = true;
  renderDetailFavBtn();
  let isFav = st.favorited;
  try {
    if (!st.csrf) {
      const r = await withTimeout(
        nativeHttpRequest('GET', BASE_URL + '/subjects/' + st.subjectId, detailFavGetHeaders()),
        15000, '页面请求超时'
      );
      const html = await r.text();
      const m = html.match(/<meta\s+name="csrf-token"\s+content="([^"]+)"/i);
      if (m) st.csrf = m[1];
      const props = parseSubjectRatingProps(html);
      if (props && 'isFavorited' in props) st.favorited = !!props.isFavorited;
      isFav = st.favorited;
    }
    const url = BASE_URL + '/subjects/' + st.subjectId + '/' + (isFav ? 'remove_favorite' : 'add_favorite');
    const headers = detailFavGetHeaders('application/json');
    headers['X-Requested-With'] = 'XMLHttpRequest';
    if (st.csrf) headers['X-CSRF-Token'] = st.csrf;
    const resp = await withTimeout(nativeHttpRequest(isFav ? 'DELETE' : 'POST', url, headers), 15000, '收藏请求超时');
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* 非 JSON 响应 */ }
    if (!resp.ok) {
      let msg = (data && data.message) ? data.message : ('HTTP ' + resp.status);
      if (Array.isArray(msg)) msg = msg.join('；');
      throw new Error(msg);
    }
    if (data && data.error) throw new Error(typeof data.error === 'string' ? data.error : '操作失败');
    st.favorited = !isFav;
    st.loading = false;
    renderDetailFavBtn();
    showFavStamp(st.favorited ? '已收藏' : '已取消');
    showToast(st.favorited ? '已收藏' : '已取消收藏', 2500);
  } catch (e) {
    st.loading = false;
    renderDetailFavBtn();
    showToast((isFav ? '取消收藏' : '收藏') + '失败：' + (e && e.message ? e.message : '未知错误'), 4000);
  }
}

// 手绘红章：收藏 / 取消收藏成功时盖一下
function showFavStamp(text) {
  document.querySelectorAll('.fav-stamp').forEach((el) => el.remove());
  const el = document.createElement('div');
  el.className = 'fav-stamp';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => { el.remove(); }, 950);
}

// ===== 作品档案头 + 右侧评论抽屉 =====
const COMMENT_ICON_SVG = '<svg viewBox="0 0 48 48" class="ico" aria-hidden="true"><path d="M6 8 Q6 5 10 5 L39 6 Q42 6 42 10 L41 39 Q41 42 37 42 L9 41 Q6 41 6 37 Z" fill="var(--c-blue)" stroke="var(--ink)" stroke-width="1.5" stroke-dasharray="3 2" transform="rotate(-4 24 24)"/><g transform="translate(0,1) scale(.86) translate(4,4)"><path d="M9 11 Q9 8 13 8 L35 9 Q39 9 39 13 L38 30 Q38 33 34 33 L21 33 L13 40 L14 33 L13 33 Q9 33 9 29 Z" fill="none" stroke="var(--ink)" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M16 19 l11 0 M16 25 l7 0" fill="none" stroke="var(--ink)" stroke-width="1.8" stroke-linecap="round"/></g></svg>';
let detailCommentsHtml = '';
let detailCommentsState = { subjectId: '', page: 1, totalPages: 1, loading: false, total: '' };

function renderDetailProfile(profile, subjectId) {
  const box = $('detailProfile');
  if (!box) return;
  const p = profile.props || {};
  const score = (p.score != null && p.score !== '') ? Number(p.score).toFixed(1) : '';
  const ranks = p.ranksCount || 0;
  const metaParts = [profile.meta['品牌'], profile.meta['发售日期']].filter(Boolean);
  let html = '<div class="profile-card"><div class="profile-top">';
  if (profile.cover && !noImageMode) html += '<img class="profile-cover" src="' + escapeHtml(profile.cover) + '" alt="">';
  else if (!noImageMode) html += '<div class="profile-cover-fallback">封面<br>暂无</div>';
  html += '<div class="profile-info"><div class="profile-name">' + escapeHtml(profile.title || '') + '</div>';
  if (score) html += '<div class="profile-score">★ ' + score + '<span class="cnt">' + ranks + ' 人评价</span></div>';
  if (metaParts.length) html += '<div class="profile-meta">' + metaParts.map(escapeHtml).join(' · ') + '</div>';
  html += '</div></div>';
  if (profile.tags.length) {
    html += '<div class="profile-tags">';
    for (const t of profile.tags.slice(0, 12)) {
      html += '<button class="profile-tag" data-tag-href="' + escapeHtml(t.href) + '" data-tag-name="' + escapeHtml(t.name) + '">' + escapeHtml(t.name) + '</button>';
    }
    html += '</div>';
  }
  const links = [['帖子', 'topics'], ['下载', 'downloads'], ['评论', 'comments'], ['目录', 'lists']];
  html += '<div class="profile-links">';
  for (const [label, path] of links) {
    const cnt = profile.navCounts[label];
    html += '<button class="small secondary" data-profile-link="' + path + '">' + label + (cnt ? ' ' + cnt : '') + '</button>';
  }
  html += '<button class="small secondary" data-profile-link="origin">打开原页</button></div></div>';
  box.innerHTML = html;
  box.querySelectorAll('[data-tag-href]').forEach((b) => {
    b.onclick = () => {
      switchMainModule('incoming');
      switchDiscover('tags');
      doTagSubjects(b.dataset.tagHref, b.dataset.tagName, 1);
    };
  });
  box.querySelectorAll('[data-profile-link]').forEach((b) => {
    b.onclick = () => {
      const path = b.dataset.profileLink;
      if (path === 'comments') { openCommentDrawer(); return; }
      const url = path === 'origin'
        ? (BASE_URL + '/subjects/' + subjectId)
        : (BASE_URL + '/subjects/' + subjectId + '/' + path);
      openExternalUrl(url);
    };
  });
}

async function loadDetailProfile(subjectId) {
  const box = $('detailProfile');
  const cbtn = $('detailCommentBtn');
  if (!box) return;
  if (!subjectId) { box.innerHTML = ''; if (cbtn) cbtn.style.display = 'none'; return; }
  detailCommentsHtml = '';
  detailCommentsState = { subjectId: subjectId, page: 1, totalPages: 1, loading: false, total: '' };
  try {
    const html = await getSubjectPageHtml(subjectId);
    if (detailFavState.subjectId !== subjectId) return;
    const profile = parseSubjectProfile(html);
    // 2DFan 封面图床 img.achost.top 校验 Referer，WebView 直连会 404；
    // 与介绍页正文图片一样通过原生下载转成 data URI 内嵌。
    if (profile.cover && !noImageMode) {
      try {
        const data = await proxyImage(profile.cover, getCookie(), 'https://fan2d.top/');
        profile.cover = (data && data.base64) ? ('data:' + data.mime + ';base64,' + data.base64) : '';
      } catch (e) { profile.cover = ''; }
    }
    if (detailFavState.subjectId !== subjectId) return;
    renderDetailProfile(profile, subjectId);
    detailCommentsHtml = html;
    const count = profile.navCounts['评论'] || '';
    detailCommentsState.total = count;
    if (cbtn) { cbtn.innerHTML = COMMENT_ICON_SVG + '评论' + (count ? ' ' + count : ''); cbtn.style.display = ''; }
  } catch (e) {
    box.innerHTML = '';
    if (cbtn) cbtn.style.display = 'none';
  }
}

function renderCommentItems(items, append) {
  const body = $('commentDrawerBody');
  if (!body) return;
  if (!append) body.innerHTML = '';
  if (!items.length) { body.innerHTML = emptyHtml('还没有评论', '去 2DFan 写下第一条吧'); return; }
  for (const c of items) {
    const el = document.createElement('div');
    el.className = 'comment-card';
    el.innerHTML = '<div class="comment-head"><span class="comment-author">' + escapeHtml(c.author) + '</span>'
      + '<span class="comment-time">' + escapeHtml(c.time) + '</span></div>'
      + '<div class="comment-text">' + escapeHtml(c.text) + '</div>';
    body.appendChild(el);
  }
}
function getMaxCommentPage(html) {
  let max = 1;
  const re = /\/subjects\/\d+\/comments\?page=(\d+)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const n = parseInt(m[1], 10);
    if (n > max) max = n;
  }
  return max;
}
function renderCommentDrawer(page, append) {
  const html = detailCommentsHtml;
  if (!html) { showToast('评论还在加载中', 2000); return; }
  const items = parseComments(html);
  detailCommentsState.page = page;
  detailCommentsState.totalPages = getMaxCommentPage(html);
  renderCommentItems(items, append);
  $('commentDrawerTitle').textContent = '全部评论' + (detailCommentsState.total ? ' · ' + detailCommentsState.total : '');
  const body = $('commentDrawerBody');
  const old = body.querySelector('.drawer-more');
  if (old) old.remove();
  if (detailCommentsState.page < detailCommentsState.totalPages) {
    const btn = document.createElement('button');
    btn.className = 'small drawer-more';
    btn.textContent = '加载更多评论';
    btn.onclick = loadMoreComments;
    body.appendChild(btn);
  }
}
async function loadMoreComments() {
  const st = detailCommentsState;
  if (!st.subjectId || st.loading || st.page >= st.totalPages) return;
  st.loading = true;
  const btn = $('commentDrawerBody').querySelector('.drawer-more');
  if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
  try {
    const url = BASE_URL + '/subjects/' + st.subjectId + '/comments?page=' + (st.page + 1);
    const html = await fetchPageHtml(url);
    detailCommentsHtml = html;
    renderCommentDrawer(st.page + 1, true);
  } catch (e) {
    showToast('加载评论失败：' + e.message, 3000);
    if (btn) { btn.disabled = false; btn.textContent = '加载更多评论'; }
  } finally { st.loading = false; }
}
function openCommentDrawer() {
  const mask = $('commentDrawer');
  const panel = $('commentDrawerPanel');
  if (!mask || !panel) return;
  if (!detailCommentsHtml) { showToast('评论还在加载中', 2000); return; }
  mask.style.display = 'block';
  panel.classList.remove('drawer-in', 'drawer-out');
  void panel.offsetWidth;
  panel.classList.add('drawer-in');
  renderCommentDrawer(1, false);
}
function closeCommentDrawer() {
  const mask = $('commentDrawer');
  const panel = $('commentDrawerPanel');
  if (!mask || mask.style.display === 'none') return;
  panel.classList.remove('drawer-in');
  panel.classList.add('drawer-out');
  setTimeout(() => { mask.style.display = 'none'; panel.classList.remove('drawer-out'); }, 200);
}

function showDetail(title, html, subjectId) {
  $('detailTitle').textContent = title || '介绍页';
  $('detailContent').innerHTML = html || '';
  $('detailProfile').innerHTML = '';
  $('detailCommentBtn').style.display = 'none';
  openPage('detailScreen');
  loadDetailFavState(subjectId || '');
  loadDetailProfile(subjectId || '');
}

// ===== 动态帖子详情页（帖子 / 下载 / 评论 原页在 App 内展示） =====
let postDetailHref = '';

function extractPostMeta(html, href) {
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]).replace(/_2DFan\s*$/, '').trim() : '帖子详情';
  const author = (html.match(/class="(?:post|download|comment)-author-name"[^>]*>([^<]+)</) || [])[1] || '';
  const timeM = html.match(/class="(?:post|download|comment)-time"[^>]*>([\s\S]*?)<\/time>/i);
  const time = timeM ? stripTags(timeM[1]).replace(/\s+/g, ' ').trim() : '';
  const context = (html.match(/class="context-summary-title"[^>]*>([^<]+)</) || [])[1] || '';
  return { title, author, time, context };
}

// 截到某个标记所在的整个标签开始之前，避免留下半个 <div / <nav
function cutBeforeTag(s, marker) {
  const idx = s.indexOf(marker);
  if (idx < 0) return s;
  const tagStart = s.lastIndexOf('<', idx);
  return tagStart >= 0 && idx - tagStart < 240 ? s.slice(0, tagStart) : s.slice(0, idx);
}
function tagStartOf(s, marker) {
  const idx = s.indexOf(marker);
  if (idx < 0) return -1;
  const tagStart = s.lastIndexOf('<', idx);
  return tagStart >= 0 && idx - tagStart < 240 ? tagStart : idx;
}
// 保证截取片段的 div 标签闭合，避免多余的 </div> 破坏外层容器
function balanceDivs(s) {
  let depth = 0;
  const re = /<(\/?)div\b/gi;
  let m;
  while ((m = re.exec(s)) !== null) depth += m[1] ? -1 : 1;
  while (depth < 0 && /<\/div>\s*$/i.test(s)) { s = s.replace(/<\/div>\s*$/i, ''); depth++; }
  if (depth > 0) s += '</div>'.repeat(depth);
  return s;
}

function extractPostBody(html, href) {
  const mainStart = html.indexOf('<main class="nexus-main"');
  const mainEnd = mainStart >= 0 ? html.indexOf('</main>', mainStart) : -1;
  const main = mainStart >= 0 ? html.slice(mainStart, mainEnd > mainStart ? mainEnd : undefined) : html;
  const clean = (s) => balanceDivs(s
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<button\b[\s\S]*?<\/button>/gi, '')
    .replace(/<form\b[\s\S]*?<\/form>/gi, '')
    .replace(/<nav\b[\s\S]*?<\/nav>/gi, '')
    .replace(/<a class="comment-back-link[\s\S]*?<\/a>/gi, '')
    .replace(/(href|src)="\/([^"]*)"/gi, '$1="' + BASE_URL + '/$2"')
    .replace(/(href|src)="\/\/([^"]*)"/gi, '$1="https://$2"'));

  if (/^\/posts\/\d+/.test(href)) {
    const start = main.indexOf('class="post-content"');
    if (start >= 0) {
      const tagEnd = main.indexOf('>', start);
      return clean(cutBeforeTag(main.slice(tagEnd + 1), 'class="detail-end-bar'));
    }
  }
  if (/^\/downloads\/\d+/.test(href)) {
    const start = tagStartOf(main, 'class="download-info-section"');
    if (start >= 0) {
      return clean(cutBeforeTag(main.slice(start), 'class="detail-next-hop'));
    }
  }
  if (/^\/comments\/\d+/.test(href)) {
    let start = tagStartOf(main, 'id="comments-list"');
    if (start < 0) start = tagStartOf(main, 'class="comment-item');
    if (start >= 0) {
      return clean(cutBeforeTag(main.slice(start), 'class="comment-composer'));
    }
  }
  // 通用兜底：正文区到评论区之前
  const start = tagStartOf(main, 'class="nexus-content');
  let body = start >= 0 ? main.slice(start) : main;
  for (const marker of ['id="comments-list"', 'class="comment-composer', 'class="detail-next-hop']) {
    body = cutBeforeTag(body, marker);
  }
  return clean(body);
}

function renderPostCommentsHtml(items) {
  if (!items || !items.length) return '';
  let s = '<div class="post-detail-comments"><div class="post-detail-comments-title">评论 · ' + items.length + '</div>';
  for (const c of items) {
    s += '<div class="comment-card"><div class="comment-head"><span class="comment-author">' + escapeHtml(c.author)
      + '</span><span class="comment-time">' + escapeHtml(c.time) + '</span></div>'
      + '<div class="comment-text">' + escapeHtml(c.text) + '</div></div>';
  }
  return s + '</div>';
}

async function openPostDetail(href) {
  if (!href) return;
  const fullUrl = href.startsWith('http') ? href : BASE_URL + href;
  const path = href.startsWith('http') ? (href.match(/^https?:\/\/fan2d\.top(\/[^?#]*)/) || [])[1] || href : href;
  postDetailHref = fullUrl;
  $('postDetailTitle').textContent = '帖子详情';
  $('postDetailMeta').textContent = '';
  $('postDetailContent').innerHTML = skeletonHtml(3);
  openPage('postDetailScreen');
  try {
    showToast('加载中…', 0);
    const html = await fetchPageHtml(fullUrl);
    const meta = extractPostMeta(html, path);
    $('postDetailTitle').textContent = meta.title || '帖子详情';
    $('postDetailMeta').textContent = [
      meta.author ? '作者：' + meta.author : '', meta.time, meta.context ? '关联：' + meta.context : '',
    ].filter(Boolean).join(' · ');
    let body = extractPostBody(html, path);
    if (noImageMode) body = stripImagesForNoImage(body);
    else body = await inlineImagesAsDataUri(body, getCookie(), null, 30);
    if (!/^\/comments\/\d+/.test(path)) body += renderPostCommentsHtml(parseComments(html));
    $('postDetailContent').innerHTML = '<div class="post-detail-body">'
      + (body || '<p class="hint">该页面暂无正文，可点击「在浏览器中打开原页」查看</p>') + '</div>';
    hideToast();
  } catch (e) {
    hideToast();
    $('postDetailContent').innerHTML = '<div class="post-detail-body">'
      + '<p class="hint status error">加载失败：' + escapeHtml(e.message) + '</p>'
      + '<p class="hint">可点击「在浏览器中打开原页」查看</p></div>';
  }
}

// 居中状态提示：GG 搜索时在「当前页面」中间显示，不跳转
let centerTimer = null;
function showCenterStatus(text, spinning, autoHideMs, actionLabel, actionFn) {
  if (centerTimer) { clearTimeout(centerTimer); centerTimer = null; }
  $('centerStatusText').textContent = text || '';
  $('centerSpinner').style.display = spinning ? 'block' : 'none';
  const act = $('centerStatusAction');
  if (act) {
    if (actionLabel && typeof actionFn === 'function') {
      act.textContent = actionLabel;
      act.style.display = '';
      act.onclick = (e) => { e.stopPropagation(); hideCenterStatus(); actionFn(); };
    } else {
      act.style.display = 'none';
      act.onclick = null;
    }
  }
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
// onClick 可选：传入后提示可点击（用于「点此取消」等场景）
let toastTimer = null;
let toastOutTimer = null;
function showToast(msg, ms, onClick) {
  const el = $('toast');
  if (!el) return;
  if (toastOutTimer) { clearTimeout(toastOutTimer); toastOutTimer = null; }
  el.classList.remove('toast-out');
  void el.offsetWidth;
  el.textContent = msg || '';
  el.onclick = typeof onClick === 'function' ? onClick : null;
  el.classList.toggle('toast-action', typeof onClick === 'function');
  el.style.display = 'block';
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  if (ms === 0) return;
  toastTimer = setTimeout(() => { hideToast(); }, ms > 0 ? ms : 3000);
}
function hideToast() {
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  const el = $('toast');
  if (!el || el.style.display === 'none') return;
  el.onclick = null;
  el.classList.remove('toast-action');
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
  setProgress(25, '正在搜索 CG...');
  showCenterStatus('正在搜索中...', true, 0);
  try {
    const items = await searchGalpic(keyword);
    if (!items.length) {
      setProgress(0, '');
      showCenterStatus('无结果', false, 2200);
      return;
    }
    setProgress(90, '找到 ' + items.length + ' 个 CG 结果');
    hideCenterStatus();
    $('galpicListTitle').textContent = 'galpic：' + keyword;
    renderGalpicList(items);
    openPage('galpicListScreen');
    setProgress(0, '');
  } catch (e) {
    setProgress(0, '');
    showCenterStatus('搜索失败：' + e.message, false, 2600);
  }
}

// ggb / ggbases 搜索：搜索中 / 无结果 居中提示，有结果才跳转到 ggb 列表页（行布局）
async function doGgbSearch(title, opts) {
  const keyword = (title || '').trim();
  if (!keyword) { showCenterStatus('无法获取游戏名称', false, 2200); return; }
  const siteHost = (opts && opts.host) ? String(opts.host).replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : 'ggb.dlgal.com';
  const label = (opts && opts.label) ? opts.label : 'ggb';
  setProgress(25, '正在搜索 ' + label + '...');
  showCenterStatus('正在搜索中...', true, 0);
  try {
    const { items, total } = await searchGgb(keyword, siteHost);
    if (!items.length) {
      setProgress(0, '');
      showCenterStatus('无结果', false, 2200);
      return;
    }
    setProgress(90, '找到 ' + items.length + ' 条下载结果');
    hideCenterStatus();
    $('ggbSearchTitle').textContent = label + '：' + keyword;
    renderGgbList(items, total, siteHost);
    openPage('ggbSearchScreen');
    setProgress(0, '');
  } catch (e) {
    setProgress(0, '');
    showCenterStatus('搜索失败：' + e.message, false, 6000, '检测 ggb 访问', () => {
      openPage('cookieManageScreen');
      checkGgbAccess();
    });
  }
}

function renderGgbList(items, total, host) {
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
    if (it.update_date) {
      const dt = new Date(Number(it.update_date));
      if (!isNaN(dt.getTime())) parts.push(dt.toISOString().slice(0, 10));
    }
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
    copyBtn.dataset.host = it.host || host || '';
    copyBtn.textContent = '复制磁链';
    row.appendChild(copyBtn);
    box.appendChild(row);
  }
}

async function doGgbSearchBySubject(subjectId) {
  setProgress(10, '正在获取游戏名称...');
  showCenterStatus('正在获取游戏名称...', true, 0);
  try {
    const info = await fetchSubjectInfo(subjectId);
    hideCenterStatus();
    if (info.title) doGgbSearch(info.title);
    else { setProgress(0, ''); showCenterStatus('无法获取游戏名称', false, 2200); }
  } catch (e) {
    setProgress(0, '');
    hideCenterStatus();
    showCenterStatus('获取游戏名称失败：' + e.message, false, 6000, '检测 ggb 访问', () => {
      openPage('cookieManageScreen');
      checkGgbAccess();
    });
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
    const btns = document.createElement('div');
    btns.className = 'row-btns';
    if (g.resourceCount > 0 && g.resourceUrl) {
      const resBtn = document.createElement('button');
      resBtn.className = 'small';
      resBtn.textContent = '资源';
      resBtn.dataset.action = 'galpicResource';
      resBtn.dataset.resourceUrl = g.resourceUrl;
      resBtn.dataset.title = g.title;
      btns.appendChild(resBtn);
    }
    const btn = document.createElement('button');
    btn.className = 'small';
    btn.textContent = '查看';
    btn.dataset.action = 'galpicView';
    btn.dataset.gid = g.gid;
    btns.appendChild(btn);
    row.appendChild(info);
    row.appendChild(btns);
    box.appendChild(row);
  }
}

// CG 结果里的「资源」按钮：按原网页资源链接的关键词，在 App 内展示 ggbases 搜索结果
async function doGalpicResource(g) {
  const rawUrl = String((g && g.resourceUrl) || '');
  let keyword = (g && g.title) || '';
  let host = 'ggbases.dlgal.com';
  try {
    const u = new URL(rawUrl.startsWith('//') ? 'https:' + rawUrl : rawUrl);
    if (u.host) host = u.host;
    const t = u.searchParams.get('title');
    if (t) keyword = t;
  } catch (e) { /* 解析失败时用标题兜底 */ }
  keyword = String(keyword || '').trim();
  if (!keyword) { showToast('无法获取资源关键词', 2500); return; }
  await doGgbSearch(keyword, { host: host, label: '资源' });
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

// CG 查看方式：vertical（上下滑动，默认）/ horizontal（左右滑动），状态持久记住
const CG_SWIPE_MODE_KEY = 'df_cg_swipe_mode';
let cgSwipeMode = 'vertical';
let cgState = null;
let cgViewToken = 0;

function getCgSwipeMode() { return cgSwipeMode; }
function loadCgSwipeMode() {
  try {
    const saved = localStorage.getItem(CG_SWIPE_MODE_KEY);
    cgSwipeMode = saved === 'horizontal' ? 'horizontal' : 'vertical';
  } catch (e) { cgSwipeMode = 'vertical'; }
  updateCgSwipeModeUi();
}
function saveCgSwipeMode(mode) {
  cgSwipeMode = mode === 'horizontal' ? 'horizontal' : 'vertical';
  try { localStorage.setItem(CG_SWIPE_MODE_KEY, cgSwipeMode); } catch (e) {}
  updateCgSwipeModeUi();
}
function toggleCgSwipeMode() {
  saveCgSwipeMode(cgSwipeMode === 'vertical' ? 'horizontal' : 'vertical');
  showToast(cgSwipeMode === 'vertical' ? '已切换：上下浏览全部图片' : '已切换：左右单图滑动', 1600);
  if (cgState && $('galpicViewScreen') && $('galpicViewScreen').style.display !== 'none') renderCgView();
}
function updateCgSwipeModeUi() {
  const btn = $('cgSwipeModeBtn');
  if (btn) btn.textContent = cgSwipeMode === 'vertical' ? '↕ 上下' : '↔ 左右';
  const hint = $('cgHintText');
  if (hint) hint.textContent = cgSwipeMode === 'vertical' ? '上下滚动浏览全部图片' : '左滑下一张 · 右滑上一张';
}

function updateCgLoadText() {
  const box = $('cgLoadText');
  if (!box || !cgState) return;
  box.textContent = cgState.loaded >= cgState.total
    ? '已全部加载 ' + cgState.total + ' 张'
    : '已加载 ' + cgState.loaded + ' / ' + cgState.total + ' 张';
}
function renderCgView() {
  const st = cgState;
  if (!st) return;
  const box = $('galpicViewContent');
  const isSingle = getCgSwipeMode() === 'horizontal';
  box.classList.toggle('cg-single', isSingle);
  const toolbar = '<div class="cg-toolbar"><span class="cg-counter" id="cgCounter"></span>'
    + '<span class="cg-load" id="cgLoadText"></span></div>';
  if (isSingle) {
    box.innerHTML = toolbar
      + '<div class="cg-stage" id="cgStage"></div>'
      + '<div class="cg-hint"><span id="cgHintText"></span></div>';
    updateCgSwipeModeUi();
    renderCgCurrent();
  } else {
    let html = toolbar + '<div id="cgAllList">';
    for (let i = 0; i < st.total; i++) {
      html += '<div class="cg-all-item" id="cgItem' + i + '"></div>';
    }
    html += '</div>';
    box.innerHTML = html;
    const counter = $('cgCounter');
    if (counter) counter.textContent = '共 ' + st.total + ' 张';
    for (let i = 0; i < st.total; i++) updateCgItem(i);
  }
  updateCgLoadText();
}
function updateCgItem(i) {
  const st = cgState;
  if (!st || getCgSwipeMode() === 'horizontal') return;
  const item = $('cgItem' + i);
  if (!item) return;
  const src = st.images[i];
  item.innerHTML = '<div class="cg-idx">第 ' + (i + 1) + ' 张</div>'
    + (src ? '<img src="' + src + '" alt="CG ' + (i + 1) + '">'
      : '<div class="cg-all-placeholder">' + (st.failed[i]
        ? '加载失败 <button type="button" class="small" data-cg-retry="' + i + '">重试</button>'
        : '<div class="spinner"></div>加载中...') + '</div>');
}
function renderCgCurrent() {
  const st = cgState;
  if (!st) return;
  const stage = $('cgStage');
  const counter = $('cgCounter');
  if (!stage || !counter) return;
  counter.textContent = '第 ' + (st.index + 1) + ' / 共 ' + st.total + ' 张';
  const src = st.images[st.index];
  if (src) {
    stage.innerHTML = '<img src="' + src + '" alt="CG ' + (st.index + 1) + '">';
  } else if (st.failed[st.index]) {
    stage.innerHTML = '<div class="cg-placeholder">第 ' + (st.index + 1) + ' 张加载失败<br>'
      + '<div class="cg-nav-row"><button type="button" class="small" id="cgRetryBtn">重试这张</button></div></div>';
    const retry = $('cgRetryBtn');
    if (retry) retry.onclick = () => loadCgOne(st.index);
  } else {
    stage.innerHTML = '<div class="cg-placeholder"><div class="spinner"></div>第 ' + (st.index + 1) + ' 张加载中...</div>';
  }
}
function cgStep(delta) {
  if (!cgState) return;
  const next = cgState.index + delta;
  if (next < 0 || next >= cgState.total) return;
  cgState.index = next;
  renderCgCurrent();
}
async function loadCgOne(i) {
  const st = cgState;
  if (!st || !st.urls[i]) return;
  const token = st.token;
  st.failed[i] = false;
  if (getCgSwipeMode() === 'horizontal' && i === st.index) renderCgCurrent();
  else updateCgItem(i);
  try {
    const data = await proxyImage(st.urls[i], '', 'https://www.galpic.xyz/');
    if (!cgState || cgState.token !== token) return;
    st.images[i] = data && data.base64 ? 'data:' + data.mime + ';base64,' + data.base64 : null;
    st.failed[i] = !st.images[i];
  } catch (e) {
    if (!cgState || cgState.token !== token) return;
    st.images[i] = null;
    st.failed[i] = true;
  }
  if (!st.counted[i]) { st.counted[i] = true; st.loaded++; }
  if (getCgSwipeMode() === 'horizontal' && i === st.index) renderCgCurrent();
  else updateCgItem(i);
  updateCgLoadText();
  const screen = $('galpicViewScreen');
  if (screen && screen.style.display !== 'none') {
    setProgress(Math.min(95, 10 + Math.round(85 * st.loaded / st.total)), 'CG 已加载 ' + st.loaded + ' / ' + st.total + ' 张');
    if (st.loaded >= st.total) setTimeout(() => {
      if (cgState && cgState.token === token && screen.style.display !== 'none') setProgress(0, '');
    }, 500);
  }
}
function bindCgGestures() {
  const el = $('galpicViewContent');
  if (!el || el.dataset.cgGestureBound) return;
  el.dataset.cgGestureBound = '1';
  el.addEventListener('click', (e) => {
    const retry = e.target.closest('button[data-cg-retry]');
    if (retry) loadCgOne(parseInt(retry.dataset.cgRetry, 10));
  });
  let sx = 0, sy = 0, lastDx = 0, active = false;
  el.addEventListener('touchstart', (e) => {
    if (getCgSwipeMode() !== 'horizontal' || e.touches.length !== 1 || !cgState || cgState.total <= 1) return;
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; lastDx = 0; active = true;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!active || e.touches.length !== 1 || !cgState) return;
    const t = e.touches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    lastDx = dx;
    if (Math.abs(dy) > Math.abs(dx)) { active = false; return; }
    const stage = $('cgStage');
    if (stage) {
      stage.classList.add('touch-drag');
      stage.style.transform = 'translateX(' + (dx * 0.3) + 'px)';
    }
  }, { passive: true });
  const finish = (allowSwitch) => {
    if (!active) return;
    active = false;
    const stage = $('cgStage');
    if (stage) { stage.classList.remove('touch-drag'); stage.style.transform = ''; }
    if (!allowSwitch || !cgState) return;
    if (Math.abs(lastDx) >= 45) cgStep(lastDx < 0 ? 1 : -1);
  };
  el.addEventListener('touchend', () => finish(true), { passive: true });
  el.addEventListener('touchcancel', () => finish(false), { passive: true });
}

async function doGalpicView(gid) {
  const token = ++cgViewToken;
  cgState = null;
  $('galpicViewTitle').textContent = gid;
  setProgress(10, '正在获取 CG 图片列表...');
  const box = $('galpicViewContent');
  box.innerHTML = '<div class="cg-toolbar"><span class="cg-counter" id="cgCounter">正在获取图片列表...</span>'
    + '<span class="cg-load" id="cgLoadText"></span></div>'
    + '<div class="cg-placeholder" style="padding-top:40px;"><div class="spinner"></div>正在加载...</div>';
  bindCgGestures();
  openPage('galpicViewScreen');
  try {
    const urls = await getGalpicImageUrls(gid);
    if (token !== cgViewToken) return;
    if (!urls.length) {
      setProgress(0, '');
      box.innerHTML = '<div class="cg-placeholder">无图片</div>';
      return;
    }
    cgState = {
      token, gid, urls, total: urls.length, index: 0,
      images: new Array(urls.length).fill(null),
      failed: new Array(urls.length).fill(false),
      counted: new Array(urls.length).fill(false),
      loaded: 0,
    };
    renderCgView();
    // 一次性把全部图片加载出来；上下模式铺开显示，左右模式只显示当前一张
    await loadCgOne(0);
    let cursor = 1;
    const workers = Array.from({ length: Math.min(3, urls.length - 1) }, async () => {
      while (cursor < urls.length) {
        const i = cursor++;
        await loadCgOne(i);
      }
    });
    await Promise.all(workers);
  } catch (e) {
    if (token !== cgViewToken) return;
    cgState = null;
    setProgress(0, '');
    box.innerHTML = '<div class="cg-placeholder status error">加载失败：' + escapeHtml(e.message) + '</div>';
  }
}

// 原生返回手势 / 返回键的统一入口：有上一页就返回并保留状态，栈空才退出应用回桌面
function setupBackButton() {
  window.__dfBack = function () {
    if (typeof hideCenterStatus === 'function') hideCenterStatus();
    const drawer = $('commentDrawer');
    if (drawer && drawer.style.display !== 'none') { closeCommentDrawer(); return true; }
    if (isSourceDrawerOpen()) { closeSourceDrawer(); return true; }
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
// ===== 发现区：本月新作 / 排行榜 / 标签 / 动态 =====
let discoverTab = 'incoming';
let topLoaded = false;
let tagLoaded = false;
let feedLoaded = false;
let topState = { year: '', by: '', page: 1, totalPages: 1 };
let tagState = { kind: '', page: 1, totalPages: 1, tagHref: '', tagName: '' };
let feedState = { tab: 'intro', page: 1, totalPages: 1 };

function switchDiscover(tab) {
  discoverTab = tab;
  document.querySelectorAll('.discover-tab').forEach((b) => b.classList.toggle('active', b.dataset.disc === tab));
  const panels = { incoming: 'incomingPanel', top: 'topPanel', tags: 'tagsPanel', feed: 'feedPanel' };
  for (const key of Object.keys(panels)) {
    const el = $(panels[key]);
    if (el) el.style.display = key === tab ? '' : 'none';
  }
  if (tab === 'top' && !topLoaded) { topLoaded = true; doTopFetch(1); }
  if (tab === 'tags' && !tagLoaded) { tagLoaded = true; doTagDirectory(''); }
  if (tab === 'feed' && !feedLoaded) { feedLoaded = true; doFeedFetch('intro', 1); }
}

function initTopYearSelect() {
  const sel = $('topYear');
  if (!sel || sel.options.length > 1) return;
  const now = new Date().getFullYear();
  for (let y = now; y >= now - 12; y--) {
    const o = document.createElement('option');
    o.value = String(y);
    o.textContent = y + ' 年';
    sel.appendChild(o);
  }
}

async function doTopFetch(page) {
  const p = page || 1;
  topState.year = $('topYear').value;
  topState.by = $('topBy').value;
  topState.page = p;
  const box = $('topResults');
  box.innerHTML = skeletonHtml(3);
  $('topPager').innerHTML = '';
  try {
    let url = BASE_URL + '/top';
    const qs = [];
    if (topState.year) qs.push('year=' + encodeURIComponent(topState.year));
    if (topState.by) qs.push('by=' + encodeURIComponent(topState.by));
    if (p > 1) qs.push('page=' + p);
    if (qs.length) url += '?' + qs.join('&');
    const html = await fetchPageHtml(url);
    const items = parseSubjectCards(html);
    topState.totalPages = Math.max(1, getMaxPageFromHtml(html));
    $('topCount').textContent = items.length + ' 条';
    renderSubjectCardsBlock(box, items, false);
    if (!items.length) box.innerHTML = emptyHtml('榜单暂无内容', '换个年份或排序试试');
    renderGenericPager($('topPager'), p, topState.totalPages, doTopFetch);
  } catch (e) {
    box.innerHTML = '<p class="hint status error">榜单加载失败：' + escapeHtml(e.message) + '</p>';
  }
}

function renderTagDirectory(tiers) {
  const box = $('tagTiers');
  if (!box) return;
  box.innerHTML = '';
  if (!tiers.length) { box.innerHTML = '<p class="hint">暂无标签</p>'; return; }
  for (const tier of tiers) {
    const sec = document.createElement('div');
    sec.className = 'tag-tier';
    const h = document.createElement('div');
    h.className = 'tag-tier-title';
    h.innerHTML = '<span>' + escapeHtml(tier.range) + '</span><span class="cnt">' + escapeHtml(tier.count) + '</span>';
    const chips = document.createElement('div');
    chips.className = 'tag-chips';
    for (const c of tier.chips) {
      const btn = document.createElement('button');
      btn.className = 'tag-chip';
      btn.innerHTML = escapeHtml(c.name) + '<span class="cnt">' + escapeHtml(c.count) + '</span>';
      btn.onclick = () => doTagSubjects(c.href, c.name, 1);
      chips.appendChild(btn);
    }
    sec.appendChild(h); sec.appendChild(chips); box.appendChild(sec);
  }
}

async function doTagDirectory(kind) {
  tagState.kind = kind || '';
  $('tagDirectoryCard').style.display = '';
  $('tagResultsCard').style.display = 'none';
  document.querySelectorAll('#tagKindChips .history-chip').forEach((b) => b.classList.toggle('active', b.dataset.kind === tagState.kind));
  $('tagTiers').innerHTML = skeletonHtml(2);
  try {
    const url = BASE_URL + '/tags' + (kind ? '?kind=' + encodeURIComponent(kind) : '');
    renderTagDirectory(parseTagDirectory(await fetchPageHtml(url)));
  } catch (e) {
    $('tagTiers').innerHTML = '<p class="hint status error">标签加载失败：' + escapeHtml(e.message) + '</p>';
  }
}

async function doTagSubjects(href, name, page) {
  if (!href) return;
  const p = page || 1;
  tagState.tagHref = href;
  tagState.tagName = name || '标签';
  tagState.page = p;
  $('tagDirectoryCard').style.display = 'none';
  $('tagResultsCard').style.display = '';
  $('tagResultsTitle').textContent = '标签：' + tagState.tagName;
  $('tagResults').innerHTML = skeletonHtml(3);
  $('tagPager').innerHTML = '';
  try {
    let url = BASE_URL + href;
    if (p > 1) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'page=' + p;
    const html = await fetchPageHtml(url);
    const items = parseSubjectCards(html);
    tagState.totalPages = Math.max(1, getMaxPageFromHtml(html));
    renderSubjectCardsBlock($('tagResults'), items, false);
    if (!items.length) $('tagResults').innerHTML = emptyHtml('该标签暂无作品', '换个标签看看');
    renderGenericPager($('tagPager'), p, tagState.totalPages, (np) => doTagSubjects(tagState.tagHref, tagState.tagName, np));
  } catch (e) {
    $('tagResults').innerHTML = '<p class="hint status error">标签作品加载失败：' + escapeHtml(e.message) + '</p>';
  }
}

function renderFeedCards(items) {
  const box = $('feedResults');
  box.innerHTML = '';
  if (!items.length) { box.innerHTML = emptyHtml('暂无动态', '换个栏目看看'); return; }
  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'feed-card';
    let html = '<a class="feed-title" href="' + escapeHtml(BASE_URL + it.href) + '" data-feed-href="' + escapeHtml(it.href) + '">' + escapeHtml(it.title) + '</a>';
    const meta = [it.facts, it.author ? ('由 ' + it.author) : '', it.time].filter(Boolean).join(' · ');
    if (meta) html += '<div class="feed-meta">' + escapeHtml(meta) + '</div>';
    if (it.context) html += '<div class="feed-context">关联：' + escapeHtml(it.context) + '</div>';
    card.innerHTML = html;
    box.appendChild(card);
  }
}

async function doFeedFetch(tab, page) {
  const t = tab || 'intro';
  const p = page || 1;
  feedState.tab = t;
  feedState.page = p;
  document.querySelectorAll('#feedTabs .history-chip').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  $('feedResults').innerHTML = skeletonHtml(3);
  $('feedPager').innerHTML = '';
  try {
    let url = BASE_URL + '/?tab=' + encodeURIComponent(t);
    if (p > 1) url += '&page=' + p;
    const html = await fetchPageHtml(url);
    const items = parseActivityCards(html);
    feedState.totalPages = Math.max(1, getMaxPageFromHtml(html));
    renderFeedCards(items);
    renderGenericPager($('feedPager'), p, feedState.totalPages, (np) => doFeedFetch(t, np));
  } catch (e) {
    $('feedResults').innerHTML = '<p class="hint status error">动态加载失败：' + escapeHtml(e.message) + '</p>';
  }
}

function switchMainModule(which) {
  $('navIncoming').classList.toggle('active', which === 'incoming');
  $('navSearch').classList.toggle('active', which === 'search');
  $('navMine').classList.toggle('active', which === 'mine');
  const isHome = which === 'incoming';
  if ($('quickFavCard')) $('quickFavCard').style.display = isHome ? '' : 'none';
  if ($('discoverTabs')) $('discoverTabs').style.display = isHome ? '' : 'none';
  if (isHome) switchDiscover(discoverTab);
  else ['topPanel', 'tagsPanel', 'feedPanel'].forEach((id) => { const el = $(id); if (el) el.style.display = 'none'; });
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
      ? '2DFan · GGbase 一站式资源助手'
      : which === 'search'
        ? '可切换 2DFan / GGbase 来源搜索'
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

// ===== 夜间纸色 =====
const NIGHT_THEME_KEY = 'gal_night_theme';
function loadNightTheme() {
  let on = false;
  try { on = localStorage.getItem(NIGHT_THEME_KEY) === '1'; } catch (e) {}
  setNightTheme(on);
}
function setNightTheme(on) {
  document.documentElement.classList.toggle('night', !!on);
  const t = $('nightThemeToggle');
  if (t) t.checked = !!on;
  try { localStorage.setItem(NIGHT_THEME_KEY, on ? '1' : '0'); } catch (e) {}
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

// 加载骨架屏与空态（手绘便签风格）
function skeletonHtml(n) {
  let s = '<div class="skeleton-list">';
  for (let i = 0; i < (n || 3); i++) {
    s += '<div class="skeleton-card"><div class="skeleton-line w60"></div><div class="skeleton-line w40"></div><div class="skeleton-line w85"></div></div>';
  }
  return s + '</div>';
}
function emptyHtml(title, hint) {
  return '<div class="empty-state"><div class="empty-doodle">?</div><div class="empty-title">' + title + '</div><div>' + hint + '</div></div>';
}

// 卡片 meta：社名在原版指向 /tags/... 品牌标签页，App 内点击复刻该跳转
function renderBrandMeta(r) {
  const parts = [];
  if (r.brand) {
    if (r.brandHref) {
      parts.push('<button type="button" class="brand-link" data-brand-href="' + escapeHtml(r.brandHref)
        + '" data-brand-name="' + escapeHtml(r.brand) + '">' + escapeHtml(r.brand) + '</button>');
    } else {
      parts.push(escapeHtml(r.brand));
    }
  }
  if (r.releaseDate) parts.push(escapeHtml(r.releaseDate));
  return '<div class="meta">' + parts.join(' · ') + '</div>';
}

// 本月新作结果渲染（与搜索结果的「介绍」按钮一致）
function renderIncoming(items) {
  const box = $('incResults');
  box.innerHTML = '';
  $('incCount').textContent = items.length + ' 条';
  if (!items.length) { box.innerHTML = emptyHtml('本月暂无新作', '换个年月，或取消「排除三无」试试'); return; }
  const showThumb = true;
  for (const r of items) {
    const div = document.createElement('div');
    div.className = 'result';
    const introUrl = r.topicUrl ? ('https://fan2d.top' + r.topicUrl) : ('https://fan2d.top/subjects/' + r.subjectId);
    let html = '<a href="https://fan2d.top/subjects/' + r.subjectId + '" data-subject-scrape="1" data-scrape-url="' + escapeHtml(introUrl) + '">' + (r.rank ? '[' + r.rank + '] ' : '') + r.title + '</a>';
    html += renderBrandMeta(r);
    if (showThumb && r.thumbnail) {
      html += '<img data-url="' + r.thumbnail + '" src=""' + (noImageMode ? ' style="display:none"' : '') + '>';
    }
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
  // 恢复上次筛选条件，避免每次打开都重新选择
  try {
    const saved = JSON.parse(localStorage.getItem(INC_FILTER_KEY) || 'null');
    if (saved && saved.year && ySel.querySelector('option[value="' + saved.year + '"]')) ySel.value = String(saved.year);
    if (saved && saved.month && mSel.querySelector('option[value="' + saved.month + '"]')) mSel.value = String(saved.month);
    if (saved && typeof saved.excludeSanyao === 'boolean') $('excludeSanyao').checked = saved.excludeSanyao;
  } catch (e) {}
  updateIncUrlHint();
}

const INC_FILTER_KEY = 'gal_inc_filter';
function updateIncUrlHint() {
  const y = $('incYear').value;
  const m = $('incMonth').value;
  const ex = $('excludeSanyao').checked;
  const url = BASE_URL + '/incoming/' + y + '/' + m + (ex ? '?filter_by=all' : '');
  $('incUrlHint').textContent = url;
  try { localStorage.setItem(INC_FILTER_KEY, JSON.stringify({ year: y, month: m, excludeSanyao: ex })); } catch (e) {}
}

async function doIncomingFetch() {
  const y = $('incYear').value;
  const m = $('incMonth').value;
  const ex = $('excludeSanyao').checked;
  setProgress(30, '正在抓取 ' + y + ' 年 ' + parseInt(m, 10) + ' 月新作...');
  $('incResults').innerHTML = skeletonHtml(3);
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

// 最近搜索历史（本地保存，最多 10 条，一键复用）
const SEARCH_HISTORY_KEY = 'gal_search_history';
let searchHistory = [];
function loadSearchHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
    searchHistory = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string' && x.trim()).slice(0, 10) : [];
  } catch (e) { searchHistory = []; }
  renderSearchHistory();
}
function saveSearchHistory() {
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(searchHistory)); } catch (e) {}
}
function addSearchHistory(keyword) {
  const k = String(keyword || '').trim();
  if (!k) return;
  searchHistory = [k, ...searchHistory.filter((x) => x !== k)].slice(0, 10);
  saveSearchHistory();
  renderSearchHistory();
}
function renderSearchHistory() {
  const card = $('searchHistoryCard');
  const box = $('searchHistoryList');
  if (!card || !box) return;
  card.style.display = searchHistory.length ? '' : 'none';
  box.innerHTML = '';
  for (const kw of searchHistory) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'history-chip';
    chip.textContent = kw;
    chip.dataset.keyword = kw;
    box.appendChild(chip);
  }
}

// 搜索来源切换：两个搜索框共用一个手账胶带抽屉，切换时互相同步并更新提示文案
let currentSearchSource = '2dfan';
let sourceDrawerHideTimer = null;
function getSearchSource() {
  return currentSearchSource;
}
function setSearchSource(value) {
  const source = value === 'ggb' ? 'ggb' : '2dfan';
  currentSearchSource = source;
  const name = source === 'ggb' ? 'ggb' : '2DFan';
  document.querySelectorAll('[data-source-trigger] [data-source-label]').forEach(el => { el.textContent = name; });
  document.querySelectorAll('[data-source-option]').forEach(el => { el.classList.toggle('active', el.dataset.src === source); });
  const placeholder = source === 'ggb' ? '搜索 ggb 资源名' : '搜索 2DFan 游戏名';
  $('searchKeyword').placeholder = placeholder;
  $('searchKeywordTop').placeholder = placeholder;
  updateSearchFilterUi();
}
function isSourceDrawerOpen() {
  const drawer = $('sourceDrawer');
  return !!drawer && drawer.style.display !== 'none';
}
function openSourceDrawer(anchor) {
  const drawer = $('sourceDrawer');
  const mask = $('sourceMask');
  if (!drawer || !mask) return;
  if (sourceDrawerHideTimer) { clearTimeout(sourceDrawerHideTimer); sourceDrawerHideTimer = null; }
  document.querySelectorAll('[data-source-trigger]').forEach(b => b.setAttribute('aria-expanded', b === anchor ? 'true' : 'false'));
  mask.style.display = '';
  drawer.style.display = '';
  const rect = anchor ? anchor.getBoundingClientRect() : { top: 100 };
  const h = drawer.offsetHeight || 190;
  drawer.style.top = Math.max(12, Math.min(window.innerHeight - h - 12, rect.top - 10)) + 'px';
  void drawer.offsetWidth;
  mask.classList.add('show');
  drawer.classList.add('show');
}
function closeSourceDrawer() {
  const drawer = $('sourceDrawer');
  const mask = $('sourceMask');
  if (!drawer || !mask || drawer.style.display === 'none') return;
  drawer.classList.remove('show');
  mask.classList.remove('show');
  document.querySelectorAll('[data-source-trigger]').forEach(b => b.setAttribute('aria-expanded', 'false'));
  if (sourceDrawerHideTimer) clearTimeout(sourceDrawerHideTimer);
  sourceDrawerHideTimer = setTimeout(() => {
    drawer.style.display = 'none';
    mask.style.display = 'none';
    sourceDrawerHideTimer = null;
  }, 240);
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
  if (!isPaging) addSearchHistory(keyword);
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
  $('searchResults').innerHTML = skeletonHtml(3);
  $('searchPager').innerHTML = '';
  if (isPaging) window.scrollTo({ top: 0, behavior: 'smooth' });
  try {
    const { items, totalPages } = await search2dfanPage(keyword, getCookie(), p, getSearchFilters());
    if (mySeq !== searchSeq) return;
    searchState.totalPages = Math.max(1, totalPages);
    renderSubjectCardsBlock($('searchResults'), items);
    $('searchCount').textContent = items.length + ' 条';
    if (!items.length) $('searchResults').innerHTML = emptyHtml('没有找到相关作品', '换个关键词，或切换搜索来源试试');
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
    const sid = r.subjectId;
    const introUrl = useSubjectId
      ? ('https://fan2d.top/subjects/' + sid)
      : (r.topicUrl ? ('https://fan2d.top' + r.topicUrl) : ('https://fan2d.top/subjects/' + sid));
    let html = '<a href="https://fan2d.top/subjects/' + sid + '" data-subject-scrape="1" data-scrape-url="' + escapeHtml(introUrl) + '">' + (r.rank ? '[' + r.rank + '] ' : '') + r.title + '</a>';
    html += renderBrandMeta(r);
    if (r.thumbnail) html += '<img data-url="' + r.thumbnail + '" src=""' + (noImageMode ? ' style="display:none"' : '') + '>';
    html += '<div class="actions">';
    if (useSubjectId) {
      html += '<button class="small" data-action="introBySubject" data-sid="' + sid + '">介绍</button>';
      html += '<button class="small secondary" data-action="galpicBySubject" data-sid="' + sid + '"' + (noImageMode ? ' style="display:none"' : '') + '>GG</button>';
      html += '<button class="small secondary" data-action="ggbBySubject" data-sid="' + sid + '">下载</button>';
      html += '<button class="small secondary" data-action="copyBySubject" data-sid="' + sid + '">复制</button>';
    } else {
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
    const brandMatch = ctx.match(/品牌:<\/span>[\s\S]{0,200}?<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
    const dateMatch = ctx.match(/发售日期:<\/span>[\s\S]{0,300}?<time[^>]*>\s*([^<]+)/);
    seen.add(subjectId);
    results.push({
      subjectId, title,
      brand: brandMatch ? brandMatch[2].trim() : '',
      brandHref: brandMatch ? brandMatch[1] : '',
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
  setProgress(30, '正在定位介绍页...');
  try {
    const info = await fetchSubjectInfo(m[1]);
    if (info.topicUrl) return BASE_URL + info.topicUrl;
  } catch (e) { /* 解析失败则按原链接继续 */ }
  return url;
}

// 收藏项：GG 按钮用可靠的 subjectId 解析准确游戏名后再搜索
async function doGalpicSearchBySubject(subjectId) {
  setProgress(10, '正在获取游戏名称...');
  showToast('加载中…', 0);
  try {
    const info = await fetchSubjectInfo(subjectId);
    hideToast();
    if (info.title) doGalpicSearch(info.title);
    else { setProgress(0, ''); showToast('无法获取游戏名称', 3000); }
  } catch (e) {
    setProgress(0, '');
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
  setProgress(10, '正在抓取介绍页...');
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
      setProgress(75, '无图模式，跳过图片');
      html = stripImagesForNoImage(html);
    } else {
      setProgress(70, '正在处理介绍页图片...');
      html = await inlineImagesAsDataUri(html, getCookie(), (msg) => setProgress(75, msg));
    }
    const titleMatch = html.match(/<a[^>]*>([^<]+)<\/a>/);
    const sid = extractSubjectIdFromUrl(url) || await resolveDetailSubjectId(introUrl);
    hideToast();
    showDetail(titleMatch ? titleMatch[1].trim() : '介绍页', html, sid);
    setProgress(0, '介绍页已加载');
  } catch (e) {
    hideToast();
    setProgress(0, '');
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
  document.querySelectorAll('[data-source-trigger]').forEach(btn => {
    btn.onclick = () => isSourceDrawerOpen() ? closeSourceDrawer() : openSourceDrawer(btn);
  });
  $('sourceMask').onclick = closeSourceDrawer;
  document.querySelectorAll('[data-source-option]').forEach(opt => {
    opt.onclick = () => { setSearchSource(opt.dataset.src); closeSourceDrawer(); };
  });
  setSearchSource('2dfan');
  loadSearchHistory();
  $('clearHistoryBtn').onclick = () => { searchHistory = []; saveSearchHistory(); renderSearchHistory(); };
  $('searchHistoryList').addEventListener('click', (e) => {
    const chip = e.target.closest('.history-chip');
    if (!chip) return;
    const kw = chip.dataset.keyword || '';
    $('searchKeyword').value = kw;
    $('searchKeywordTop').value = kw;
    doSearch();
  });
  $('quickFavBtn').onclick = openFavorites;
  $('mineFavorites').onclick = openFavorites;
  $('mineCookie').onclick = () => openPage('cookieManageScreen');
  $('mineImage').onclick = () => openPage('imageManageScreen');
  loadNightTheme();
  $('nightThemeToggle').onchange = (e) => setNightTheme(e.target.checked);
  loadNoImageMode();
  $('noImageToggle').onchange = (e) => setNoImageMode(e.target.checked);
  $('favOrder').onchange = () => doFavoritesFetch(1);
  $('saveCookieBtn').onclick = saveCookie;
  $('verifyCookieBtn').onclick = verifyCookie;
  $('loginBtn').onclick = openLogin;
  $('readCookieBtn').onclick = () => readCookieFromNative(true);
  $('detailBackBtn').onclick = goBack;
  $('detailFavBtn').onclick = toggleDetailFavorite;
  $('detailCommentBtn').onclick = openCommentDrawer;
  $('commentDrawerBack').onclick = closeCommentDrawer;
  $('commentDrawer').onclick = (e) => { if (e.target === $('commentDrawer')) closeCommentDrawer(); };
  initTopYearSelect();
  document.querySelectorAll('.discover-tab').forEach((b) => { b.onclick = () => switchDiscover(b.dataset.disc); });
  $('topFetchBtn').onclick = () => doTopFetch(1);
  $('topYear').onchange = () => doTopFetch(1);
  $('topBy').onchange = () => doTopFetch(1);
  document.querySelectorAll('#tagKindChips .history-chip').forEach((b) => { b.onclick = () => doTagDirectory(b.dataset.kind); });
  $('tagBackBtn').onclick = () => doTagDirectory(tagState.kind);
  document.querySelectorAll('#feedTabs .history-chip').forEach((b) => { b.onclick = () => doFeedFetch(b.dataset.tab, 1); });
  $('feedResults').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-feed-href]');
    if (!a) return;
    e.preventDefault();
    const href = a.dataset.feedHref || '';
    if (/^\/topics\/\d+/.test(href)) doScrape(BASE_URL + href);
    else if (/^\/subjects\/\d+/.test(href)) doScrape(BASE_URL + href);
    else openPostDetail(href);
  });
  $('postDetailBackBtn').onclick = goBack;
  const openPostOrigin = () => { if (postDetailHref) openExternalUrl(postDetailHref); };
  $('postDetailOriginBtn').onclick = openPostOrigin;
  $('postDetailOriginBtnBottom').onclick = openPostOrigin;
  $('postDetailContent').addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href || /^(?:data:|javascript:|#)/i.test(href)) { e.preventDefault(); return; }
    e.preventDefault();
    const full = href.startsWith('/') ? (BASE_URL + href) : href;
    const m = full.match(/^https?:\/\/fan2d\.top(\/[^?#]*)/);
    if (!m) { openExternalUrl(full); return; }
    const path = m[1];
    if (/^\/topics\/\d+/.test(path) || /^\/subjects\/\d+/.test(path)) doScrape(full);
    else if (/^\/(?:posts|downloads|comments)\/\d+/.test(path)) openPostDetail(path);
    else openExternalUrl(full);
  });
  $('searchFilterToggle').onclick = () => {
    const box = $('searchFilters');
    const open = box.style.display === 'none';
    box.style.display = open ? '' : 'none';
    $('searchFilterToggle').textContent = (open ? '▴' : '▾') + ' 高级筛选';
  };
  ['searchTrans', 'searchFilterBy', 'searchOrder'].forEach((id) => {
    $(id).onchange = () => { updateSearchFilterUi(); doSearch(); };
  });
  $('searchFilterReset').onclick = () => {
    $('searchTrans').value = '';
    $('searchFilterBy').value = '';
    $('searchOrder').value = '';
    updateSearchFilterUi();
    doSearch();
  };
  $('galpicListBackBtn').onclick = goBack;
  $('galpicViewBackBtn').onclick = goBack;
  loadCgSwipeMode();
  $('cgSwipeModeBtn').onclick = toggleCgSwipeMode;
  $('ggbSearchBackBtn').onclick = goBack;
  $('favoritesBackBtn').onclick = goBack;
  $('cookieManageBackBtn').onclick = goBack;
  $('ggbCheckBtn').onclick = checkGgbAccess;
  $('ggbOpenBtn').onclick = openGgbSite;
  $('imageManageBackBtn').onclick = goBack;
  $('centerStatus').onclick = hideCenterStatus;
  document.addEventListener('click', (e) => {
    // 点击游戏名称：不再跳浏览器，直接打开 App 内介绍页
    const titleLink = e.target.closest('a[data-subject-scrape]');
    if (titleLink) {
      e.preventDefault();
      doScrape(titleLink.dataset.scrapeUrl || titleLink.getAttribute('href'));
      return;
    }
    // 点击社名：复刻原版跳转到 /tags/... 品牌标签页，在 App 内展示该社作品
    const brandBtn = e.target.closest('button[data-brand-href]');
    if (brandBtn) {
      e.preventDefault();
      switchMainModule('incoming');
      switchDiscover('tags');
      doTagSubjects(brandBtn.dataset.brandHref, brandBtn.dataset.brandName, 1);
      return;
    }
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
    } else if (btn.dataset.action === 'galpicResource') {
      doGalpicResource({ resourceUrl: btn.dataset.resourceUrl, title: btn.dataset.title });
    } else if (btn.dataset.action === 'copyGgbMagnet') {
      copyGgbMagnet(btn.dataset.id, btn.dataset.host);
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
