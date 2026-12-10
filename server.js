/* =========================================================
 * 视频搜索播放平台 - 后端服务
 * 零第三方依赖，仅使用 Node.js 内置模块，无需 npm install
 * 启动方式：node server.js
 * ========================================================= */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { exec } = require('child_process');

// 部分资源站使用自签名证书，关闭 TLS 严格校验以保证采集可用
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

for (const d of [DATA_DIR, UPLOAD_DIR, PUBLIC_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

/* ------------------------- 工具函数 ------------------------- */

function rid() {
  return crypto.randomBytes(8).toString('hex');
}

function hash(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求内容过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ------------------------- 配置读写 ------------------------- */

function defaultConfig() {
  const year = new Date().getFullYear();
  return {
    site: {
      name: '视频搜索播放平台',
      icon: '',
      url: '',
      email: '',
      beian: '',
      copyright: '© ' + year + ' 视频搜索播放平台 版权所有'
    },
    resources: [],
    parseUrls: [],
    videoLogo: {
      enabled: false,
      url: '',
      width: 120,
      height: 60,
      position: 'top-right'
    },
    ads: [],
    admins: [{ id: rid(), username: 'admin', password: hash('admin123') }]
  };
}

function normalizeConfig(c) {
  const d = defaultConfig();
  const out = Object.assign({}, d, c || {});
  out.site = Object.assign({}, d.site, c && c.site ? c.site : {});
  out.videoLogo = Object.assign({}, d.videoLogo, c && c.videoLogo ? c.videoLogo : {});
  out.resources = Array.isArray(c && c.resources) ? c.resources.map(normalizeResource) : [];
  out.ads = Array.isArray(c && c.ads) ? c.ads.map(normalizeAd) : [];
  out.admins = Array.isArray(c && c.admins) && c.admins.length
    ? c.admins.map(normalizeAdmin).filter((a) => a.username)
    : d.admins;
  out.parseUrls = normalizeParseUrls(c && c.parseUrls, c && c.parseUrl);
  delete out.parseUrl;   // 兼容旧版单条 parseUrl，统一改用 parseUrls 数组
  return out;
}

/* 视频解析地址支持配置多条：按顺序依次尝试，前一条不可用自动切下一条 */
function normalizeParseUrls(arr, legacy) {
  let list = [];
  if (Array.isArray(arr)) list = arr;
  else if (typeof arr === 'string') list = [arr];
  if (!list.length && typeof legacy === 'string' && legacy.trim()) list = [legacy];
  return list.map((u) => String(u == null ? '' : u).trim()).filter(Boolean);
}

/* 资源站频道（分类）配置：每项 { id, name, on }，on 为 false 时不参与前台搜索 */
function normalizeChannels(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((c) => ({
    id: String(c && c.id != null ? c.id : ''),
    name: String(c && c.name ? c.name : '').trim() || '未命名频道',
    on: !!(c && c.on)
  }));
}

function isHashedPwd(p) {
  return /^[0-9a-f]{64}$/i.test(String(p || ''));
}

/* 兼容历史版本：旧配置里若存的是明文密码，这里自动转成加密值 */
function normalizeAdmin(a) {
  a = a || {};
  let pw = String(a.password == null ? '' : a.password);
  if (pw && !isHashedPwd(pw)) pw = hash(pw);
  return { id: a.id || rid(), username: String(a.username || '').trim(), password: pw };
}

function normalizeResource(r) {
  r = r || {};
  return {
    id: r.id || rid(),
    name: String(r.name || '').trim() || '未命名资源站',
    xmlUrl: String(r.xmlUrl || '').trim(),
    jsonUrl: String(r.jsonUrl || '').trim(),
    channels: normalizeChannels(r.channels)
  };
}

function normalizeAd(a) {
  a = a || {};
  return {
    id: a.id || rid(),
    order: Number(a.order) || 1,
    imageUrl: String(a.imageUrl || '').trim(),
    linkUrl: String(a.linkUrl || '').trim(),
    startDate: String(a.startDate || '').trim(),
    endDate: String(a.endDate || '').trim(),
    duration: Math.max(1, Number(a.duration) || 5)
  };
}

let configCache = null;

function getConfig() {
  if (configCache) return configCache;
  let needSave = false;
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    configCache = normalizeConfig(parsed);
    if (JSON.stringify(parsed) !== JSON.stringify(configCache)) needSave = true;
  } catch (e) {
    configCache = defaultConfig();
    needSave = true;
  }
  if (needSave) saveConfig(configCache);
  return configCache;
}

function saveConfig(c) {
  configCache = normalizeConfig(c);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(configCache, null, 2), 'utf8');
  return configCache;
}

/* ------------------------- 登录令牌 ------------------------- */

const tokens = new Map();
const TOKEN_TTL = 12 * 3600 * 1000;

function issueToken() {
  const t = crypto.randomBytes(24).toString('hex');
  tokens.set(t, Date.now() + TOKEN_TTL);
  return t;
}

function checkAuth(req) {
  const t = req.headers['x-admin-token'];
  if (!t) return false;
  const exp = tokens.get(t);
  if (!exp) return false;
  if (Date.now() > exp) {
    tokens.delete(t);
    return false;
  }
  return true;
}

/* ------------------------- 采集与搜索 ------------------------- */

function buildApi(base, params) {
  const u = new URL(base);
  for (const k of Object.keys(params)) {
    u.searchParams.set(k, params[k]);
  }
  return u.toString();
}

async function httpGet(url, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || 12000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Accept': '*/*'
      }
    });
    if (!r.ok) throw new Error('接口返回状态码 ' + r.status);
    return await r.text();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('接口请求超时');
    throw new Error(e.message || '接口请求失败');
  } finally {
    clearTimeout(timer);
  }
}

function stripCdata(s) {
  return String(s || '').replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '');
}

function pickUrl(v) {
  return String(v || '').trim().replace(/\s+/g, '');
}

/* 判断是否为可直接播放的媒体地址（m3u8 / mp4 等），而不是网页播放页 */
function isDirectMedia(u) {
  return /\.(m3u8|mp4|flv|m4v|mov|ts|mkv)(\?|#|$)/i.test(String(u || '').trim());
}

/* 苹果CMS 采集接口返回的播放地址有时省略了协议头（以 // 开头），这里补全为 https */
function fixUrl(u) {
  let s = String(u || '').trim();
  if (/^\/\//.test(s)) s = 'https:' + s;
  return s;
}

/* 解析播放串：$$$ 分隔多条线路，线路内 # 分隔剧集
 * 返回 [{ name, from, direct, episodes:[{name,url}] }]
 * 说明：资源站的 vod_play_url 常含多条线路，其中既有“网页播放页”，也有真正的 m3u8 直链，
 *       这里全部解析出来，并优先把可直接播放的线路排到前面。 */
function parseLines(raw, playFrom) {
  const lines = [];
  if (!raw) return lines;
  const fromNames = String(playFrom || '').split('$$$');
  const groups = String(raw).split('$$$');
  for (let gi = 0; gi < groups.length; gi++) {
    const eps = [];
    for (const seg of groups[gi].split('#')) {
      const s = seg.trim();
      if (!s) continue;
      const i = s.indexOf('$');
      let name;
      let url;
      if (i === -1) {
        name = '第' + (eps.length + 1) + '集';
        url = fixUrl(s);
      } else {
        name = s.slice(0, i).trim() || ('第' + (eps.length + 1) + '集');
        url = fixUrl(s.slice(i + 1).trim());
      }
      if (!/^https?:\/\//i.test(url)) continue;
      eps.push({ name, url });
    }
    if (!eps.length) continue;
    const from = String(fromNames[gi] || '').trim();
    lines.push({
      name: '线路' + (lines.length + 1),
      from: from,
      direct: eps.filter((e) => isDirectMedia(e.url)).length,
      episodes: eps
    });
  }
  // 可直接播放的线路优先，减少默认播放失败
  lines.sort((a, b) => b.direct - a.direct);
  return lines;
}

function toItem(o) {
  return {
    id: String(o.id || ''),
    name: String(o.name || '').trim(),
    pic: pickUrl(o.pic),
    type: String(o.type || '').trim(),
    typeId: String(o.typeId == null ? '' : o.typeId).trim(),
    year: String(o.year || '').trim(),
    area: String(o.area || '').trim(),
    note: String(o.note || '').trim(),
    playFrom: String(o.playFrom || '').trim(),
    lines: parseLines(o.playUrl, o.playFrom)
  };
}

function parseJsonList(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('接口返回内容不是合法 JSON');
  }
  const list = data.list || data.data || (Array.isArray(data) ? data : []);
  return list.map((v) => toItem({
    id: v.vod_id,
    name: v.vod_name,
    pic: v.vod_pic,
    type: v.type_name || v.vod_class || '',
    typeId: v.type_id != null ? v.type_id : (v.vod_class_id != null ? v.vod_class_id : ''),
    year: v.vod_year,
    area: v.vod_area,
    note: v.vod_remarks || v.vod_note || '',
    playUrl: v.vod_play_url,
    playFrom: v.vod_play_from
  }));
}

/* 苹果CMS XML 采集接口解析：
 * <rss><list><video>
 *   <id>..</id><name>..</name><pic>..</pic><type>..</type><year>..</year>
 *   <area>..</area><note>..</note>
 *   <dl><dt>线路名</dt><dd>第01集$播放地址#第02集$播放地址</dd>...</dl>
 * </video></list></rss>
 * 多条线路（多组 dt/dd）会合并成 $$$ 分隔的播放串，交给 parseLines 统一处理。 */
function parseXmlList(xml) {
  const out = [];
  const re = /<video>([\s\S]*?)<\/video>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const one = (tag) => {
      const mm = block.match(new RegExp('<' + tag + '>([\\s\\S]*?)<\\/' + tag + '>', 'i'));
      return mm ? stripCdata(mm[1]).trim() : '';
    };

    let playUrl = '';
    let playFrom = '';
    const dl = block.match(/<dl[^>]*>([\s\S]*?)<\/dl>/i);
    if (dl) {
      const urls = [];
      const froms = [];
      let curFrom = '';
      const re2 = /<(dt|dd)([^>]*)>([\s\S]*?)<\/\1>/gi;
      let m2;
      while ((m2 = re2.exec(dl[1])) !== null) {
        const tag = m2[1].toLowerCase();
        const txt = stripCdata(m2[3]).trim();
        if (tag === 'dt') {
          curFrom = txt;
        } else if (txt) {
          urls.push(txt);
          froms.push(curFrom);
        }
      }
      playUrl = urls.join('$$$');
      playFrom = froms.join('$$$');
    }
    if (!playUrl) {
      const dd = block.match(/<dd[^>]*>([\s\S]*?)<\/dd>/i);
      playUrl = dd ? stripCdata(dd[1]).trim() : '';
    }

    out.push(toItem({
      id: one('id'),
      name: one('name'),
      pic: one('pic'),
      type: one('type'),
      typeId: one('tid') || one('type_id'),
      year: one('year'),
      area: one('area'),
      note: one('note'),
      playUrl: playUrl,
      playFrom: playFrom
    }));
  }
  return out;
}

/* 按返回内容自动识别采集格式：
 * 不少资源站即使填了 XML 地址，实际返回的也是 JSON，这里不再依赖用户填在哪一栏。 */
function autoParseList(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!t) throw new Error('接口未返回数据');

  const asJson = () => { try { return { ok: true, list: parseJsonList(t) }; } catch (e) { return { ok: false, list: [] }; } };
  const asXml = () => { try { return { ok: true, list: parseXmlList(t) }; } catch (e) { return { ok: false, list: [] }; } };

  const jsonFirst = t[0] !== '<';
  const first = jsonFirst ? asJson : asXml;
  const second = jsonFirst ? asXml : asJson;

  const r1 = first();
  if (r1.ok && r1.list.length) return r1.list;

  const r2 = second();
  if (r2.ok && r2.list.length) return r2.list;

  if (r1.ok || r2.ok) return [];   // 能解析，但没有影片数据
  throw new Error('接口返回内容无法识别（既不是合法 JSON，也不是苹果CMS 的 XML）');
}

async function searchOneResource(resource, wd) {
  const apis = [];
  if (resource.jsonUrl) apis.push({ type: 'json', url: resource.jsonUrl });
  if (resource.xmlUrl) apis.push({ type: 'xml', url: resource.xmlUrl });
  if (!apis.length) throw new Error('未配置采集接口地址');

  let lastErr = null;
  for (const api of apis) {
    try {
      const apiUrl = buildApi(api.url, { ac: 'videolist', wd: wd });
      const text = await httpGet(apiUrl);
      const list = autoParseList(text);
      if (list.length) return list;
      lastErr = new Error('接口未返回数据');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('采集失败');
}

/* ------------------- 资源站频道（分类）识别 -------------------
 * 苹果CMS 采集接口的 ac=list 会返回该站的全部分类：
 *   JSON 形如 { "class":[{"type_id":1,"type_name":"电影"}, ...] }
 *   XML  形如 <class><ty id="1">电影</ty><ty id="2">连续剧</ty></class>
 * 拿不到 class 字段时，退而从影片列表里的 type_id / type_name 去重收集。 */

function parseJsonChannels(text) {
  const data = JSON.parse(text);
  const out = [];
  const cls = (data && (data.class || (data.data && data.data.class))) || null;
  if (Array.isArray(cls)) {
    for (const c of cls) {
      const name = String((c && (c.type_name || c.name)) || '').trim();
      if (!name) continue;
      const id = c && (c.type_id != null ? c.type_id : c.id);
      out.push({ id: String(id == null ? name : id), name: name });
    }
  }
  if (!out.length) {
    const list = (data && (data.list || data.data)) || [];
    const seen = new Set();
    for (const v of (Array.isArray(list) ? list : [])) {
      const name = String((v && (v.type_name || v.vod_class)) || '').trim();
      if (!name) continue;
      const id = v && v.type_id;
      const key = String(id == null ? name : id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ id: key, name: name });
    }
  }
  return out;
}

function parseXmlChannels(xml) {
  const out = [];
  const block = xml.match(/<class>([\s\S]*?)<\/class>/i);
  if (!block) return out;
  const re = /<ty[^>]*\bid="([^"]*)"[^>]*>([\s\S]*?)<\/ty>/gi;
  let m;
  while ((m = re.exec(block[1])) !== null) {
    const name = stripCdata(m[2]).trim();
    if (!name) continue;
    out.push({ id: String(m[1] || name), name: name });
  }
  return out;
}

function autoParseChannels(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!t) return [];
  const jsonFirst = t[0] !== '<';
  const first = () => (jsonFirst ? parseJsonChannels(t) : parseXmlChannels(t));
  const second = () => (jsonFirst ? parseXmlChannels(t) : parseJsonChannels(t));
  try { const r = first(); if (r.length) return r; } catch (e) { /* 换另一种格式 */ }
  try { return second(); } catch (e) { return []; }
}

async function fetchChannels(resource) {
  const apis = [];
  if (resource.jsonUrl) apis.push(resource.jsonUrl);
  if (resource.xmlUrl) apis.push(resource.xmlUrl);
  if (!apis.length) throw new Error('请先填写采集接口地址');
  let lastErr = null;
  for (const api of apis) {
    try {
      const apiUrl = buildApi(api, { ac: 'list' });
      const text = await httpGet(apiUrl);
      const ch = autoParseChannels(text);
      if (ch.length) return ch;
      lastErr = new Error('接口未返回频道数据');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('频道识别失败');
}

/* 按资源站勾选的频道过滤影片：未识别过频道（chs 为空）时不过滤，保持兼容 */
function passChannels(item, resource) {
  const chs = Array.isArray(resource.channels) ? resource.channels : [];
  if (!chs.length) return true;
  const ons = chs.filter((c) => c.on);
  if (!ons.length) return false;
  const ids = new Set(ons.map((c) => String(c.id)));
  const names = new Set(ons.map((c) => String(c.name)));
  return (item.typeId && ids.has(String(item.typeId))) || (item.type && names.has(String(item.type)));
}

function normTitle(s) {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/[《》【】\[\]（）()：:·•,，.。!！?？\-—_/\\|]/g, '')
    .toLowerCase();
}

async function doSearch(wd) {
  const cfg = getConfig();
  if (!cfg.resources.length) {
    throw new Error('后台还没有配置资源站，请先进入「资源及解析」添加采集接口');
  }
  const jobs = cfg.resources.map(async (r) => {
    try {
      const raw = await searchOneResource(r, wd);
      return { r, list: raw.filter((it) => passChannels(it, r)), err: null };
    } catch (e) {
      return { r, list: [], err: e.message };
    }
  });
  const settled = await Promise.all(jobs);

  const map = new Map();
  const errors = [];
  for (const s of settled) {
    if (s.err) errors.push(s.r.name + '：' + s.err);
    for (const it of s.list) {
      const key = normTitle(it.name);
      if (!key) continue;
      let g = map.get(key);
      if (!g) {
        g = {
          key: key,
          title: it.name,
          pic: '',
          type: '',
          year: '',
          area: '',
          note: '',
          sources: []
        };
        map.set(key, g);
      }
      if (!g.pic && it.pic) g.pic = it.pic;
      if (!g.type && it.type) g.type = it.type;
      if (!g.year && it.year) g.year = it.year;
      if (!g.area && it.area) g.area = it.area;
      if (!g.note && it.note) g.note = it.note;
      if (it.lines.length) {
        g.sources.push({
          sourceId: s.r.id,
          sourceName: s.r.name,
          vodId: it.id,
          playFrom: it.playFrom,
          lines: it.lines,
          line: 0
        });
      }
    }
  }

  const list = Array.from(map.values()).filter((g) => g.sources.length > 0);
  return { list, errors };
}

/* ------------------------- 上传解析 ------------------------- */

const ALLOWED_EXT = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico'];
const MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico'
};

function safeExt(filename, mime) {
  const ext = path.extname(filename || '').toLowerCase();
  if (ALLOWED_EXT.includes(ext)) return ext;
  if (mime && MIME_EXT[mime]) return MIME_EXT[mime];
  return '.png';
}

function parseMultipartFile(buf, boundary) {
  const delim = Buffer.from('--' + boundary);
  let start = buf.indexOf(delim);
  while (start !== -1) {
    const next = buf.indexOf(delim, start + delim.length);
    if (next === -1) break;
    const part = buf.slice(start + delim.length, next);
    const sep = part.indexOf('\r\n\r\n');
    if (sep !== -1) {
      const head = part.slice(0, sep).toString('utf8');
      let body = part.slice(sep + 4);
      if (body.length >= 2 && body[body.length - 2] === 13 && body[body.length - 1] === 10) {
        body = body.slice(0, body.length - 2);
      }
      const fm = /filename="([^"]*)"/i.exec(head);
      const cm = /Content-Type:\s*([^\r\n;]+)/i.exec(head);
      if (fm && fm[1] && body.length) {
        return { filename: fm[1], mime: cm ? cm[1].trim() : '', data: body };
      }
    }
    start = next;
  }
  return null;
}

/* ------------------------- 静态资源 ------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t'
};

function serveStatic(pathname, res) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel === '/admin' || rel === '/admin/') rel = '/admin.html';

  let baseDir;
  let target;
  if (rel.indexOf('/uploads/') === 0) {
    baseDir = UPLOAD_DIR;
    target = path.join(UPLOAD_DIR, rel.slice('/uploads/'.length));
  } else {
    baseDir = PUBLIC_DIR;
    target = path.join(PUBLIC_DIR, rel);
  }

  const resolved = path.resolve(target);
  if (resolved.indexOf(path.resolve(baseDir) + path.sep) !== 0) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  fs.stat(resolved, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h3>404 页面不存在</h3><p><a href="/">返回首页</a></p>');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
    });
    fs.createReadStream(resolved).pipe(res);
  });
}

/* ------------------- 视频中转代理（解决跨域与防盗链） -------------------
 * 苹果CMS 资源站返回的 m3u8 直链，常有两个拦路问题：
 *   1) 服务器不返回 CORS 头，浏览器里 hls.js 直接请求会被拦截 → 点了没反应；
 *   2) 做了 Referer 防盗链，不带来源直接请求返回 403。
 * 这里由本机服务做一次中转：带上合适的 Referer 去取内容，
 * 并把 m3u8 里的子清单 / 分片 / 密钥地址全部改写成代理地址，
 * 浏览器只需访问本站同源地址，即可正常播放。 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';
const PROXY_PATH = '/api/proxy';

/* 只允许代理公网 http/https，禁止代理内网与本机地址 */
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 127 || a === 0) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

function inflate(buf, enc) {
  if (!enc || enc === 'identity') return buf;
  if (enc === 'gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  return buf;
}

/* 请求上游，自动跟随跳转；extraHeaders 里的 Range 用于 mp4 拖动进度 */
function upstreamGet(target, referer, extraHeaders, depth, cb) {
  if (depth > 5) return cb(new Error('上游重定向次数过多'));
  const mod = target.protocol === 'https:' ? https : http;
  const headers = {
    'User-Agent': UA,
    'Accept': '*/*',
    'Accept-Encoding': 'identity',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };
  if (referer) headers['Referer'] = referer;
  if (extraHeaders && extraHeaders.range) headers['Range'] = extraHeaders.range;

  const req = mod.request(target, { method: 'GET', headers: headers }, (resp) => {
    const code = resp.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(code) && resp.headers.location) {
      resp.resume();
      let next;
      try { next = new URL(resp.headers.location, target); } catch (e) { return cb(new Error('跳转地址无效')); }
      if (!/^https?:$/.test(next.protocol) || isPrivateHost(next.hostname)) {
        return cb(new Error('跳转目标不被允许'));
      }
      return upstreamGet(next, referer, extraHeaders, depth + 1, cb);
    }
    cb(null, { status: code, headers: resp.headers, stream: resp });
  });
  req.setTimeout(15000, () => req.destroy(new Error('上游请求超时')));
  req.on('error', cb);
  req.end();
}

function toProxyUrl(abs) {
  return PROXY_PATH + '?url=' + encodeURIComponent(abs);
}

/* 把 m3u8 文本里的分片、子清单、密钥地址改写成代理地址 */
function rewriteM3u8(text, baseUrl) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) { out.push(raw); continue; }
    if (t.charAt(0) === '#') {
      out.push(raw.replace(/URI="([^"]+)"/g, (mm, uri) => {
        let abs;
        try { abs = new URL(uri, baseUrl).toString(); } catch (e) { return mm; }
        return 'URI="' + toProxyUrl(abs) + '"';
      }));
      continue;
    }
    let abs;
    try { abs = new URL(t, baseUrl).toString(); } catch (e) { out.push(raw); continue; }
    out.push(toProxyUrl(abs));
  }
  return out.join('\n');
}

function writePlain(res, code, msg) {
  const body = Buffer.from(String(msg || ''), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function deliverProxy(res, up, target) {
  const ctype = String(up.headers['content-type'] || '');
  const pathLower = String(target.pathname || '').toLowerCase();
  const isM3u8 = /mpegurl|vnd\.apple/i.test(ctype) || pathLower.endsWith('.m3u8');

  if (isM3u8) {
    const chunks = [];
    up.stream.on('data', (c) => chunks.push(c));
    up.stream.on('error', () => { if (!res.headersSent) writePlain(res, 502, '读取上游内容失败'); });
    up.stream.on('end', () => {
      let buf = Buffer.concat(chunks);
      try { buf = inflate(buf, String(up.headers['content-encoding'] || '').toLowerCase()); } catch (e) { /* 按原文处理 */ }
      const text = buf.toString('utf8');
      if (!/#EXTM3U/.test(text)) {
        const body = Buffer.from(text, 'utf8');
        res.writeHead(up.status, {
          'Content-Type': ctype || 'application/octet-stream',
          'Content-Length': body.length,
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store'
        });
        res.end(body);
        return;
      }
      const body = Buffer.from(rewriteM3u8(text, target.toString()), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
      });
      res.end(body);
    });
    return;
  }

  const h = {
    'Content-Type': ctype || 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': up.headers['accept-ranges'] || 'bytes',
    'Cache-Control': 'no-store'
  };
  if (up.headers['content-range']) h['Content-Range'] = up.headers['content-range'];
  if (up.headers['content-length']) h['Content-Length'] = up.headers['content-length'];
  if (up.headers['content-encoding']) h['Content-Encoding'] = up.headers['content-encoding'];
  res.writeHead(up.status, h);
  up.stream.pipe(res);
}

function handleProxy(req, res, u, clientRange) {
  const raw = u.searchParams.get('url');
  if (!raw) return writePlain(res, 400, '缺少 url 参数');
  let target;
  try { target = new URL(raw); } catch (e) { return writePlain(res, 400, '播放地址无效'); }
  if (!/^https?:$/.test(target.protocol)) return writePlain(res, 400, '仅支持 http/https 播放地址');
  if (isPrivateHost(target.hostname)) return writePlain(res, 403, '不允许代理内网地址');

  const refParam = u.searchParams.get('ref');
  const referers = [];
  if (refParam) referers.push(refParam);
  referers.push(target.origin + '/');
  referers.push('');

  let idx = 0;
  const attempt = () => {
    if (idx >= referers.length) return writePlain(res, 502, '上游资源请求失败，请换一个播放线路或资源源');
    const referer = referers[idx++];
    upstreamGet(target, referer, { range: clientRange }, 0, (err, up) => {
      if (err) return writePlain(res, 502, '上游资源请求失败：' + err.message);
      if ((up.status === 403 || up.status === 401 || up.status === 404) && idx < referers.length) {
        up.stream.resume();
        return attempt();
      }
      deliverProxy(res, up, target);
    });
  };
  attempt();
}

/* ------------------------- 路由 ------------------------- */

function inAdDateRange(ad) {
  const now = Date.now();
  if (ad.startDate) {
    const s = new Date(ad.startDate + 'T00:00:00').getTime();
    if (!isNaN(s) && now < s) return false;
  }
  if (ad.endDate) {
    const e = new Date(ad.endDate + 'T23:59:59').getTime();
    if (!isNaN(e) && now > e) return false;
  }
  return true;
}

function publicConfig() {
  const c = getConfig();
  return {
    site: c.site,
    parseUrls: c.parseUrls,
    videoLogo: c.videoLogo,
    ads: c.ads.filter(inAdDateRange).sort((a, b) => a.order - b.order),
    sourceCount: c.resources.length
  };
}

async function handleApi(req, res, pathname, u) {
  /* ---- 公开接口 ---- */

  if (pathname === '/api/config' && req.method === 'GET') {
    return json(res, 200, { ok: true, config: publicConfig() });
  }

  if (pathname === '/api/search' && req.method === 'GET') {
    const wd = (u.searchParams.get('wd') || '').trim();
    if (!wd) return json(res, 200, { ok: false, error: '请输入搜索关键词' });
    try {
      const r = await doSearch(wd);
      return json(res, 200, {
        ok: true,
        keyword: wd,
        count: r.list.length,
        list: r.list,
        errors: r.errors
      });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/proxy' && req.method === 'GET') {
    return handleProxy(req, res, u, req.headers.range);
  }

  if (pathname === '/api/admin/login' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const c = getConfig();
    const un = String(body.username || '').trim();
    const raw = String(body.password || '');
    const admin = c.admins.find((a) => a.username === un
      && (a.password === hash(raw) || (!isHashedPwd(a.password) && a.password === raw)));
    if (!admin) return json(res, 200, { ok: false, error: '用户名或密码错误' });
    if (!isHashedPwd(admin.password)) { admin.password = hash(raw); saveConfig(c); }
    return json(res, 200, { ok: true, token: issueToken(), username: admin.username });
  }

  /* ---- 需要登录的接口 ---- */

  if (pathname.indexOf('/api/admin/') === 0) {
    if (!checkAuth(req)) {
      return json(res, 200, { ok: false, code: 401, error: '登录状态已失效，请重新登录' });
    }
  }

  if (pathname === '/api/admin/config' && req.method === 'GET') {
    const c = getConfig();
    return json(res, 200, {
      ok: true,
      config: {
        site: c.site,
        resources: c.resources,
        parseUrls: c.parseUrls,
        videoLogo: c.videoLogo,
        ads: c.ads
      }
    });
  }

  if (pathname === '/api/admin/config' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 4e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const c = getConfig();
    if (body.site && typeof body.site === 'object') {
      c.site = Object.assign({}, c.site, body.site);
    }
    if (Array.isArray(body.resources)) {
      c.resources = body.resources.map(normalizeResource);
    }
    if (Array.isArray(body.parseUrls)) {
      c.parseUrls = normalizeParseUrls(body.parseUrls, '');
    } else if (typeof body.parseUrl === 'string') {
      c.parseUrls = normalizeParseUrls([], body.parseUrl);
    }
    if (body.videoLogo && typeof body.videoLogo === 'object') {
      c.videoLogo = Object.assign({}, c.videoLogo, body.videoLogo);
      c.videoLogo.enabled = !!c.videoLogo.enabled;
      c.videoLogo.width = Math.max(10, Number(c.videoLogo.width) || 120);
      c.videoLogo.height = Math.max(10, Number(c.videoLogo.height) || 60);
    }
    if (Array.isArray(body.ads)) {
      c.ads = body.ads.map(normalizeAd);
    }
    saveConfig(c);
    return json(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/admins' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const c = getConfig();
    const action = body.action;

    if (action === 'list') {
      return json(res, 200, {
        ok: true,
        admins: c.admins.map((a) => ({ id: a.id, username: a.username }))
      });
    }

    if (action === 'add') {
      const un = String(body.username || '').trim();
      const pw = String(body.password || '');
      if (!un) return json(res, 200, { ok: false, error: '用户名不能为空' });
      if (pw.length < 4) return json(res, 200, { ok: false, error: '密码至少 4 位' });
      if (c.admins.some((a) => a.username === un)) {
        return json(res, 200, { ok: false, error: '该用户名已存在' });
      }
      c.admins.push({ id: rid(), username: un, password: hash(pw) });
      saveConfig(c);
      return json(res, 200, { ok: true });
    }

    if (action === 'delete') {
      if (c.admins.length <= 1) {
        return json(res, 200, { ok: false, error: '至少需要保留一个管理员账号' });
      }
      const idx = c.admins.findIndex((a) => a.id === body.id);
      if (idx === -1) return json(res, 200, { ok: false, error: '管理员不存在' });
      c.admins.splice(idx, 1);
      saveConfig(c);
      return json(res, 200, { ok: true });
    }

    if (action === 'password') {
      const a = c.admins.find((x) => x.id === body.id);
      if (!a) return json(res, 200, { ok: false, error: '管理员不存在' });
      const pw = String(body.password || '');
      if (pw.length < 4) return json(res, 200, { ok: false, error: '密码至少 4 位' });
      a.password = hash(pw);
      saveConfig(c);
      return json(res, 200, { ok: true });
    }

    return json(res, 200, { ok: false, error: '未知操作' });
  }

  if (pathname === '/api/admin/upload' && req.method === 'POST') {
    const ct = req.headers['content-type'] || '';
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!m) return json(res, 200, { ok: false, error: '上传格式不正确' });
    const boundary = (m[1] || m[2]).trim();
    let buf;
    try {
      buf = await readBody(req, 20 * 1024 * 1024);
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
    const file = parseMultipartFile(buf, boundary);
    if (!file) return json(res, 200, { ok: false, error: '没有读取到图片内容' });
    const ext = safeExt(file.filename, file.mime);
    const name = Date.now().toString(36) + crypto.randomBytes(4).toString('hex') + ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), file.data);
    return json(res, 200, { ok: true, url: '/uploads/' + name });
  }

  if (pathname === '/api/admin/test-resource' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const wd = String(body.wd || '').trim() || '电影';
    const resource = normalizeResource({
      name: '测试',
      jsonUrl: body.jsonUrl,
      xmlUrl: body.xmlUrl
    });
    try {
      const list = await searchOneResource(resource, wd);
      return json(res, 200, {
        ok: true,
        count: list.length,
        sample: list.slice(0, 3).map((x) => ({
          name: x.name,
          pic: x.pic,
          episodes: x.lines.reduce((n, l) => n + l.episodes.length, 0),
          lines: x.lines.length
        }))
      });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/admin/resource-channels' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const resource = normalizeResource({
      name: '频道识别',
      jsonUrl: body.jsonUrl,
      xmlUrl: body.xmlUrl
    });
    try {
      const channels = await fetchChannels(resource);
      return json(res, 200, { ok: true, count: channels.length, channels: channels });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  return json(res, 404, { ok: false, error: '接口不存在' });
}

/* ------------------------- 启动服务 ------------------------- */

const server = http.createServer((req, res) => {
  let u;
  try {
    u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch (e) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const pathname = decodeURIComponent(u.pathname);

  if (pathname.indexOf('/api/') === 0) {
    handleApi(req, res, pathname, u).catch((e) => {
      json(res, 200, { ok: false, error: '服务器内部错误：' + e.message });
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    res.end('Method Not Allowed');
    return;
  }

  serveStatic(pathname, res);
});

function openBrowser(url) {
  let cmd;
  if (process.platform === 'win32') {
    cmd = 'start "" "' + url + '"';
  } else if (process.platform === 'darwin') {
    cmd = 'open "' + url + '"';
  } else {
    cmd = 'xdg-open "' + url + '"';
  }
  exec(cmd, () => {});
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('');
    console.error('[错误] 端口 ' + PORT + ' 已被占用，服务无法启动。');
    console.error('解决办法：关闭占用该端口的程序；');
    console.error('或换一个端口启动，例如：set PORT=3001 && node server.js');
    console.error('');
  } else {
    console.error('[错误] ' + err.message);
  }
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('[未捕获异常] ' + (err && err.stack ? err.stack : err));
});

process.on('unhandledRejection', (reason) => {
  console.error('[未处理的异步异常] ' + reason);
});

server.listen(PORT, HOST, () => {
  const url = 'http://localhost:' + PORT;
  console.log('');
  console.log('==================================================');
  console.log('   视频搜索播放平台 已启动');
  console.log('--------------------------------------------------');
  console.log('   前台地址 :  ' + url);
  console.log('   后台地址 :  ' + url + '/admin');
  console.log('   默认账号 :  admin');
  console.log('   默认密码 :  admin123');
  console.log('--------------------------------------------------');
  console.log('   请不要关闭本窗口，关闭窗口即停止服务');
  console.log('==================================================');
  console.log('');
  if (process.env.NO_OPEN !== '1') openBrowser(url);
});
