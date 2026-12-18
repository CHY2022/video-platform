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
const os = require('os');
const { exec } = require('child_process');

// 部分资源站使用自签名证书，关闭 TLS 严格校验以保证采集可用
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

/* 程序版本号：前台底部版权、后台「在线更新」都从这里取，不要再把版本号写死在页面里 */
const APP_VERSION = '2.1.0';
const APP_NAME = '视频搜索播放平台';

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
/* 配置自动备份目录：每次写入配置前都会把旧版本留档，文件被覆盖或写坏时可在后台一键恢复 */
const BACKUP_DIR = path.join(DATA_DIR, 'backup');
const BACKUP_KEEP = 40;

for (const d of [DATA_DIR, UPLOAD_DIR, PUBLIC_DIR, BACKUP_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

/* ------------------------- 工具函数 ------------------------- */

function rid() {
  return crypto.randomBytes(8).toString('hex');
}

function hash(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/* 解析配置文件文本：容忍记事本写入的 BOM、多余的尾随逗号等常见问题，
 * 避免因一点小瑕疵就把整份配置判为损坏而回退空配置 */
function parseConfigText(text) {
  let s = String(text == null ? '' : text);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  s = s.replace(/^\uFEFF/, '');
  if (!s.trim()) return null;
  try {
    return JSON.parse(s);
  } catch (e) { /* 继续做容错修复 */ }
  let t = s.replace(/,\s*([}\]])/g, '$1');
  try { return JSON.parse(t); } catch (e) { return null; }
}

/* 原子写文件：先写临时文件再改名，避免中途断电 / 崩溃把配置写成半截 */
function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch (e) { /* 某些文件系统不支持，忽略 */ }
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function backupStamp() {
  const d = new Date();
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + p(d.getMilliseconds(), 3);
}

/* 配置摘要：给后台备份列表展示，一眼能看出这份备份里有什么 */
function configSummary(c) {
  c = c || {};
  const site = c.site || {};
  const notice = c.notice || {};
  return {
    site: String(site.name || ''),
    resources: Array.isArray(c.resources) ? c.resources.length : 0,
    parseUrls: Array.isArray(c.parseUrls) ? c.parseUrls.length : (c.parseUrl ? 1 : 0),
    vipParses: Array.isArray(c.vipParses) ? c.vipParses.length : 0,
    ads: Array.isArray(c.ads) ? c.ads.length : 0,
    blockKeywords: Array.isArray(c.blockKeywords) ? c.blockKeywords.length : 0,
    admins: Array.isArray(c.admins) ? c.admins.length : 0,
    notice: String(notice.text || '').slice(0, 24)
  };
}

function backupDigest(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text)).digest('hex').slice(0, 16);
}

function listBackups() {
  let files = [];
  try { files = fs.readdirSync(BACKUP_DIR); } catch (e) { return []; }
  const out = [];
  for (const f of files) {
    if (!/^config-.+\.json$/i.test(f)) continue;
    const full = path.join(BACKUP_DIR, f);
    let st = null;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    let summary = null;
    try {
      const data = parseConfigText(fs.readFileSync(full, 'utf8'));
      summary = data ? configSummary(data) : null;
    } catch (e) { summary = null; }
    out.push({ file: f, size: st.size, mtime: st.mtimeMs || 0, summary: summary });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function trimBackups() {
  const list = listBackups();
  for (let i = BACKUP_KEEP; i < list.length; i++) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, list[i].file)); } catch (e) { /* 忽略 */ }
  }
}

/* 把当前 config.json 留档到备份目录；与最新一份内容相同则跳过，避免刷屏 */
function backupCurrentConfig(force) {
  let text = null;
  try { text = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch (e) { return null; }
  if (!text.trim()) return null;
  const digest = backupDigest(text);
  if (!force) {
    const list = listBackups();
    if (list.length) {
      try {
        if (backupDigest(fs.readFileSync(path.join(BACKUP_DIR, list[0].file), 'utf8')) === digest) return null;
      } catch (e) { /* 忽略 */ }
    }
  }
  const name = 'config-' + backupStamp() + '.json';
  try {
    writeBackupFile(path.join(BACKUP_DIR, name), text);
  } catch (e) { return null; }
  trimBackups();
  return name;
}

function writeBackupFile(full, text) {
  atomicWrite(full, text);
}

/* 从最近到最早，找一份能正常解析的备份（用于原配置损坏时的自动恢复） */
function latestValidBackup() {
  for (const item of listBackups()) {
    try {
      const data = parseConfigText(fs.readFileSync(path.join(BACKUP_DIR, item.file), 'utf8'));
      if (data && typeof data === 'object') return { file: item.file, data: data };
    } catch (e) { /* 继续向前找 */ }
  }
  return null;
}

/* 判断一份配置是否「与全新默认模板一致」：核心内容（资源站、解析地址、直播源、广告、测速评级）全空、
 * 站名仍是默认值、且管理员只有一个 admin。用于识别「升级覆盖把配置文件换成了默认模板」的事故；
 * 用户自己改过站名、或加过内容后再清空，不会被误判。 */
function looksLikeDefaultTemplate(c) {
  if (!c || typeof c !== 'object') return false;
  let core = 0;
  core += Array.isArray(c.resources) ? c.resources.length : 0;
  core += Array.isArray(c.parseUrls) ? c.parseUrls.length : 0;
  core += Array.isArray(c.vipParses) ? c.vipParses.length : 0;
  core += Array.isArray(c.liveSources) ? c.liveSources.length : 0;
  core += Array.isArray(c.ads) ? c.ads.length : 0;
  core += (c.speeds && typeof c.speeds === 'object') ? Object.keys(c.speeds).length : 0;
  core += Array.isArray(c.blockKeywords) ? c.blockKeywords.length : 0;
  if (core !== 0) return false;
  const site = c.site || {};
  if (String(site.name || '').trim() !== '视频搜索播放平台') return false;
  const adm = Array.isArray(c.admins) ? c.admins : [];
  if (adm.length !== 1 || adm[0].username !== 'admin') return false;
  return true;
}

/* 配置「丰富度」评分：用于判断一份配置是全新空模板，还是用户真正配置过。
 * 资源站权重最高，其次解析地址、直播源、广告、测速评级与公告内容。 */
function configRichness(c) {
  if (!c || typeof c !== 'object') return -1;
  let n = 0;
  n += (Array.isArray(c.resources) ? c.resources.length : 0) * 5;
  n += (Array.isArray(c.parseUrls) ? c.parseUrls.length : 0) * 3;
  n += (Array.isArray(c.vipParses) ? c.vipParses.length : 0) * 3;
  n += (Array.isArray(c.liveSources) ? c.liveSources.length : 0) * 3;
  n += (Array.isArray(c.ads) ? c.ads.length : 0) * 2;
  n += (c.speeds && typeof c.speeds === 'object') ? Object.keys(c.speeds).length : 0;
  n += (c.notice && c.notice.text) ? 1 : 0;
  n += (Array.isArray(c.blockKeywords) && c.blockKeywords.length) ? 1 : 0;
  return n;
}

/* 从备份里挑出「内容最完整」的一份（而不是最新一份），供覆盖事故后的自动恢复使用 */
function richestBackup() {
  let best = null;
  for (const item of listBackups()) {
    try {
      const data = parseConfigText(fs.readFileSync(path.join(BACKUP_DIR, item.file), 'utf8'));
      if (!data || typeof data !== 'object') continue;
      const r = configRichness(data);
      if (r >= 4 && (!best || r > best.richness)) best = { file: item.file, data: data, richness: r };
    } catch (e) { /* 跳过这一份 */ }
  }
  return best;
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
      /* 默认封面：资源站没有提供封面图片时，前台用这张图代替 */
      defaultCover: '',
      url: '',
      email: '',
      beian: '',
      copyright: '© ' + year + ' 视频搜索播放平台 版权所有',
      disclaimer: '本站为视频搜索播放平台，一切资源均采集于互联网，本站不存储、制作、上传等任何视频资源。'
    },
    /* 滚动公告栏：在视频播放页展示，可配置内容、字体、颜色、速度、闪烁与超链接 */
    notice: {
      enabled: false,
      text: '',
      fontFamily: '',
      fontSize: 14,
      color: '',
      bgColor: '',
      speed: 18,
      blinkMode: '',
      linkUrl: '',
      linkText: ''
    },
    resources: [],
    parseUrls: [],
    /* VIP 视频解析地址：每项含自定义名称与解析地址，用于前台「直链解析播放」 */
    vipParses: [],
    /* 直播源：TVBox 的 lives，或手工填写的 m3u / txt 频道列表，前台「直播」页签据此展示 */
    liveSources: [],
    /* 资源站测速评级：{ 资源站id: { level, score, latency, speed, at } }
     * 前台据此给搜索结果里的资源名称着色，并让播放页默认选中速度最好的资源站 */
    speeds: {},
    videoLogo: {
      enabled: false,
      url: '',
      width: 120,
      height: 60,
      position: 'top-right'
    },
    /* 播放设置：播完自动下一集、跳过片头 / 片尾（时间单位为秒） */
    play: {
      autoNext: true,
      skipIntro: 0,
      skipOutro: 0,
      autoSkipIntro: false,
      autoSkipOutro: false
    },
    /* 搜索关键词屏蔽：管理员在「视频设置」里配置，每行一个词。
     * 前台搜索词命中则不请求资源站并给出提示；结果片名命中这些词的条目也会被过滤掉。 */
    blockKeywords: [],
    /* 在线更新：读取站点上的版本发布文件（形如 http://yuming.cn/version.json），
     * 比对版本号，发现新版时后台给出提示，并可一键下载覆盖更新 */
    update: {
      url: 'http://yuming.cn/version.json',
      autoCheck: true,
      lastCheck: 0,
      lastVersion: ''
    },
    ads: [],
    admins: [{ id: rid(), username: 'admin', password: hash('admin123') }]
  };
}

function normalizeConfig(c) {
  const d = defaultConfig();
  const out = Object.assign({}, d, c || {});
  out.site = Object.assign({}, d.site, c && c.site ? c.site : {});
  out.notice = normalizeNotice(c && c.notice);
  out.play = normalizePlay(c && c.play);
  out.blockKeywords = normalizeBlockKeywords(c && c.blockKeywords);
  out.videoLogo = Object.assign({}, d.videoLogo, c && c.videoLogo ? c.videoLogo : {});
  out.resources = Array.isArray(c && c.resources) ? c.resources.map(normalizeResource) : [];
  out.ads = Array.isArray(c && c.ads) ? c.ads.map(normalizeAd) : [];
  out.admins = Array.isArray(c && c.admins) && c.admins.length
    ? c.admins.map(normalizeAdmin).filter((a) => a.username)
    : d.admins;
  out.parseUrls = normalizeParseUrls(c && c.parseUrls, c && c.parseUrl);
  out.vipParses = normalizeVipParses(c && c.vipParses);
  out.speeds = normalizeSpeeds(c && c.speeds);
  out.update = normalizeUpdate(c && c.update);
  out.liveSources = Array.isArray(c && c.liveSources)
    ? c.liveSources.map(normalizeLiveSource).filter((r) => r.url)
    : [];
  delete out.parseUrl;   // 兼容旧版单条 parseUrl，统一改用 parseUrls 数组
  return out;
}

/* 在线更新配置：版本发布文件地址 / 是否进入后台时自动检查 / 上次检查时间与查到的版本 */
function normalizeUpdate(u) {
  u = u || {};
  return {
    url: String(u.url || '').trim() || 'http://yuming.cn/version.json',
    autoCheck: u.autoCheck == null ? true : !!u.autoCheck,
    lastCheck: Number(u.lastCheck) || 0,
    lastVersion: String(u.lastVersion || '')
  };
}

/* 视频解析地址支持配置多条：按顺序依次尝试，前一条不可用自动切下一条 */
function normalizeParseUrls(arr, legacy) {
  let list = [];
  if (Array.isArray(arr)) list = arr;
  else if (typeof arr === 'string') list = [arr];
  if (!list.length && typeof legacy === 'string' && legacy.trim()) list = [legacy];
  return list.map((u) => String(u == null ? '' : u).trim()).filter(Boolean);
}

/* VIP 视频解析地址：每项含类型、自定义名称与解析地址（用于前台「直链解析播放」）。
 *   type = 'link'：只解析「视频链接」——前台粘贴视频直链 / 视频网站播放页链接时使用；
 *   type = 'name'：只解析「视频名称」——前台直接输入影片名时使用。
 * 兼容两种写法：字符串（等价于只填地址，类型按 link）或 { name, url, type } 对象。
 * 地址为空的条目会被丢弃；type 只认 'name'，其余一律按 'link'。 */
function normalizeVipParses(arr) {
  const list = Array.isArray(arr) ? arr : [];
  return list.map((it) => {
    if (typeof it === 'string') return { name: '', url: it.trim(), type: 'link' };
    it = it || {};
    return {
      name: String(it.name == null ? '' : it.name).trim(),
      url: String(it.url == null ? '' : it.url).trim(),
      type: it.type === 'name' ? 'name' : 'link'
    };
  }).filter((v) => v.url);
}

/* 搜索关键词屏蔽：每行一个词，也支持中英文逗号、顿号、分号分隔；自动去空、去重（忽略大小写） */
function normalizeBlockKeywords(arr) {
  let list = [];
  if (Array.isArray(arr)) list = arr;
  else if (typeof arr === 'string') list = arr.split(/[\n\r,，、;；]+/);
  const out = [];
  for (const it of list) {
    const s = String(it == null ? '' : it).trim();
    if (!s) continue;
    const low = s.toLowerCase();
    if (out.some((x) => x.toLowerCase() === low)) continue;
    out.push(s);
  }
  return out.slice(0, 500);
}

/* 文本是否命中屏蔽词（大小写不敏感）：搜索词命中则不搜，结果片名命中则过滤掉 */
function blockedBy(list, text) {
  const t = String(text == null ? '' : text).toLowerCase();
  if (!t || !Array.isArray(list) || !list.length) return false;
  for (const k of list) {
    if (k && t.indexOf(String(k).toLowerCase()) >= 0) return true;
  }
  return false;
}

/* 滚动公告栏闪烁效果：不闪 / 黑白 / 红黄 / 红蓝 / 红蓝黄 / 七彩虹色 */
const BLINK_MODES = ['', 'mono', 'ry', 'rb', 'ryb', 'rainbow'];
function normBlinkMode(v) {
  const s = String(v == null ? '' : v).trim();
  return BLINK_MODES.indexOf(s) >= 0 ? s : '';
}

/* 滚动公告栏配置：内容、字体、颜色、速度、闪烁、超链接 */
function normalizeNotice(n) {
  n = n || {};
  return {
    enabled: !!n.enabled,
    text: String(n.text == null ? '' : n.text).trim(),
    fontFamily: String(n.fontFamily == null ? '' : n.fontFamily).trim(),
    fontSize: Math.min(48, Math.max(10, Number(n.fontSize) || 14)),
    color: String(n.color == null ? '' : n.color).trim(),
    bgColor: String(n.bgColor == null ? '' : n.bgColor).trim(),
    speed: Math.min(600, Math.max(1, Number(n.speed) || 18)),
    /* 兼容旧版布尔 blink：true 视作「黑白闪烁」 */
    blinkMode: normBlinkMode(n.blinkMode != null ? n.blinkMode : (n.blink ? 'mono' : '')),
    linkUrl: String(n.linkUrl == null ? '' : n.linkUrl).trim(),
    linkText: String(n.linkText == null ? '' : n.linkText).trim()
  };
}

/* 播放设置：播完是否自动下一集、跳过片头 / 片尾的默认秒数与自动跳过开关 */
function normalizePlay(p) {
  p = p || {};
  const sec = (v) => Math.min(3600, Math.max(0, Math.round(Number(v) || 0)));
  return {
    autoNext: p.autoNext == null ? true : !!p.autoNext,
    skipIntro: sec(p.skipIntro),
    skipOutro: sec(p.skipOutro),
    autoSkipIntro: !!p.autoSkipIntro,
    autoSkipOutro: !!p.autoSkipOutro
  };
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

/* 资源站测速等级：best 优秀 / good 良好 / mid 一般 / slow 偏慢（没测过的资源站不记录） */
const SPEED_LEVELS = ['best', 'good', 'mid', 'slow'];

function normalizeSpeeds(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const k of Object.keys(obj)) {
    const v = obj[k] || {};
    const level = String(v.level || '');
    if (SPEED_LEVELS.indexOf(level) === -1) continue;
    out[String(k)] = {
      level: level,
      score: Math.max(0, Math.min(100, Math.round(Number(v.score) || 0))),
      latency: Math.max(0, Math.round(Number(v.latency) || 0)),
      speed: Math.max(0, Math.round(Number(v.speed) || 0)),
      at: Number(v.at) || 0
    };
  }
  return out;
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
    channels: normalizeChannels(r.channels),
    /* 是否启用：取消勾选后前台搜索与首页推荐不再请求该资源站（TVBox 导入的站默认启用） */
    on: r.on == null ? true : !!r.on
  };
}

/* 取配置里「已启用」的资源站，前台搜索与首页推荐只用这些 */
function enabledResources(cfg) {
  return (cfg && Array.isArray(cfg.resources) ? cfg.resources : []).filter((r) => r.on !== false);
}

/* 直播源配置：{ id, name, url, type, on }
 * type 可选 auto（自动判断）/ m3u / txt / single（地址本身就是一条直播流） */
const LIVE_TYPES = ['auto', 'm3u', 'txt', 'single'];

function normalizeLiveSource(r) {
  r = r || {};
  const t = String(r.type || '').toLowerCase();
  return {
    id: r.id || rid(),
    name: String(r.name || '').trim() || '未命名直播源',
    url: String(r.url || '').trim(),
    type: LIVE_TYPES.indexOf(t) >= 0 ? t : 'auto',
    on: r.on == null ? true : !!r.on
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

/* 搜索结果短时缓存：同一关键词在有效期内直接复用，不必重复打各资源站接口，
 * 明显加快重复搜索与返回首页后的再次展示；资源站或频道配置变更时会自动清空。 */
const searchCache = new Map();
const SEARCH_CACHE_TTL = 60 * 1000;

function cacheGet(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > SEARCH_CACHE_TTL) { searchCache.delete(key); return null; }
  return hit.v;
}

function cacheSet(key, v) {
  searchCache.set(key, { t: Date.now(), v: v });
  while (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
}

function clearCache() { searchCache.clear(); }

function getConfig() {
  if (configCache) return configCache;
  let needSave = false;
  let parsed = null;
  let exists = false;
  try { exists = fs.existsSync(CONFIG_FILE); } catch (e) { exists = false; }
  if (!exists) {
    /* 配置文件不见了（被误删，或升级时整个目录被覆盖）：先从备份里找回一份内容完整的配置，
     * 不要直接落成空的默认配置，避免用户以为「数据全没了」 */
    const rec0 = latestValidBackup();
    if (rec0 && configRichness(rec0.data) > 0) {
      console.log('[配置] 未找到 data/config.json，已自动从备份恢复：' + rec0.file);
      parsed = rec0.data;
      needSave = true;   /* 恢复出来的配置必须立刻落盘，否则每次启动都要重新找一遍 */
    }
  }
  if (exists) {
    let raw = null;
    try { raw = fs.readFileSync(CONFIG_FILE, 'utf8'); } catch (e) { raw = null; }
    if (raw != null) parsed = parseConfigText(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      /* 读不出配置：把坏文件改名留证，再从最近的备份自动恢复，绝不直接覆盖用户数据 */
      const corrupt = path.join(DATA_DIR, 'config.corrupt-' + backupStamp() + '.json');
      try { if (raw != null && String(raw).trim()) fs.writeFileSync(corrupt, raw, 'utf8'); } catch (e) { /* 忽略 */ }
      try { fs.unlinkSync(CONFIG_FILE); } catch (e) { /* 忽略 */ }
      const rec = latestValidBackup();
      if (rec) {
        console.log('[配置] 原配置文件损坏，已自动从备份恢复：' + rec.file);
        parsed = rec.data;
      } else {
        console.log('[配置] 原配置文件损坏且没有可用备份，已改用默认配置；损坏文件留档于 data/' + path.basename(corrupt));
      }
      needSave = true;
    }
  }
  if (parsed) {
    /* 覆盖事故兜底：若当前配置已是「全新空模板」，而备份目录里有更完整的配置，
     * 自动从最完整的一份备份找回，避免升级覆盖导致资源站 / 管理员 / 广告一起丢失 */
    if (looksLikeDefaultTemplate(parsed)) {
      const rich = richestBackup();
      if (rich) {
        console.log('[配置] 检测到当前配置为空模板，已自动从备份恢复：' + rich.file);
        parsed = rich.data;
        needSave = true;   /* 同上：找回的配置立即写回磁盘 */
      }
    }
    configCache = normalizeConfig(parsed);
    if (JSON.stringify(parsed) !== JSON.stringify(configCache)) needSave = true;
  } else {
    configCache = defaultConfig();
    needSave = true;
  }
  if (needSave) saveConfig(configCache);
  return configCache;
}

function saveConfig(c) {
  configCache = normalizeConfig(c);
  const text = JSON.stringify(configCache, null, 2);
  /* 覆盖前先把旧版本留档，任何一次改动都能回溯 */
  try { backupCurrentConfig(false); } catch (e) { /* 忽略 */ }
  atomicWrite(CONFIG_FILE, text);
  clearCache();
  return configCache;
}

/* ------------------------- 授权注册（一机一码 + 30 天试用） ------------------------- */

const LICENSE_FILE = path.join(DATA_DIR, 'license.json');
const LICENSE_BAK = path.join(DATA_DIR, '.license.bak');
/* 授权密钥：与「注册机」中的 SECRET 严格保持一致，请勿外泄或修改 */
const LICENSE_SECRET = 'VSP-LIC-6f3a91c05d7b42e8a1f6c9d04b7e2f83-2026';
const TRIAL_DAYS = 30;
const LIC_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/* 生成机器码：取主机名、CPU 型号、网卡 MAC、系统与架构，哈希后取 16 位
 * 同一台机器上稳定不变，换机器即变化，由此实现「一机一码」 */
function machineId() {
  const cpus = os.cpus() || [];
  const cpu = (cpus[0] && cpus[0].model) || '';
  const macs = [];
  const nis = os.networkInterfaces();
  for (const name of Object.keys(nis)) {
    for (const ni of (nis[name] || [])) {
      if (!ni.internal && ni.mac && ni.mac !== '00:00:00:00:00:00') macs.push(ni.mac.toLowerCase());
    }
  }
  macs.sort();
  const raw = [os.hostname(), cpu, macs[0] || '', os.platform(), os.arch()].join('|');
  const h = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16).toUpperCase();
  return h.match(/.{4}/g).join('-');
}

function licBase32(buf) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += LIC_B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += LIC_B32[(value << (5 - bits)) & 31];
  return out;
}

/* 归一化：去分隔符、统一大写，并把容易看错的 O/I/L 修正回来 */
function licNormalize(s) {
  return String(s || '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
}

/* 由机器码推导注册码：与注册机完全相同的算法，注册码只对这台机器有效 */
function licenseCode(mid) {
  const mac = crypto.createHmac('sha256', LICENSE_SECRET).update(licNormalize(mid)).digest();
  return licBase32(mac).slice(0, 20).match(/.{5}/g).join('-');
}

/* 授权文件签名：防止手工改写安装时间或注册码 */
function licSign(rec) {
  return crypto.createHmac('sha256', LICENSE_SECRET + '#sig')
    .update([rec.mid, rec.installAt, rec.code, rec.lastSeen].join('|')).digest('hex');
}

let licenseCache = null;

function loadLicense() {
  if (licenseCache) return licenseCache;
  const mid = machineId();
  const now = Date.now();
  let best = null;
  for (const f of [LICENSE_FILE, LICENSE_BAK]) {
    let item = null;
    try {
      const o = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (o && o.mid === mid && o.sig === licSign(o)) {
        item = { installAt: o.installAt || now, code: o.code || '', activatedAt: o.activatedAt || 0, lastSeen: o.lastSeen || 0 };
      } else {
        /* 内容被改写或来自其它机器：一律以文件自身时间为准，防止删档重算试用期 */
        item = { installAt: fs.statSync(f).mtimeMs || now, code: '', activatedAt: 0, lastSeen: 0 };
      }
    } catch (e) { item = null; }
    if (!item) continue;
    if (!best) best = item;
    else {
      if (item.installAt < best.installAt) best.installAt = item.installAt;
      if (item.lastSeen > best.lastSeen) best.lastSeen = item.lastSeen;
    }
  }
  if (!best) best = { installAt: now, code: '', activatedAt: 0, lastSeen: 0 };
  best.lastSeen = Math.max(best.lastSeen, now);
  licenseCache = best;
  saveLicense();
  return licenseCache;
}

function saveLicense() {
  const lic = licenseCache;
  if (!lic) return;
  const rec = {
    mid: machineId(),
    installAt: lic.installAt,
    code: lic.code || '',
    activatedAt: lic.activatedAt || 0,
    lastSeen: lic.lastSeen || 0
  };
  rec.sig = licSign(rec);
  const text = JSON.stringify(rec, null, 2);
  try { fs.writeFileSync(LICENSE_FILE, text, 'utf8'); } catch (e) { /* 忽略 */ }
  try { fs.writeFileSync(LICENSE_BAK, text, 'utf8'); } catch (e) { /* 忽略 */ }
}

function licenseStatus() {
  const mid = machineId();
  const lic = loadLicense();
  const now = Date.now();
  /* 取「当前时间」与「见过的最大时间」中较晚者，避免把系统时间调早来延长试用 */
  const effNow = Math.max(now, lic.lastSeen || 0);
  const activated = !!(lic.code && licNormalize(lic.code) === licNormalize(licenseCode(mid)));
  const trialEnd = (lic.installAt || now) + TRIAL_DAYS * 86400000;
  const leftMs = trialEnd - effNow;
  const expired = !activated && leftMs <= 0;
  return {
    machineId: mid,
    activated,
    activatedAt: lic.activatedAt || 0,
    installAt: lic.installAt || now,
    trialDays: TRIAL_DAYS,
    trialEnd,
    daysLeft: Math.max(0, Math.ceil(leftMs / 86400000)),
    expired,
    usable: activated || !expired
  };
}

function activateCode(code) {
  const mid = machineId();
  const clean = licNormalize(code);
  if (!clean) return { ok: false, error: '请输入注册码' };
  if (clean !== licNormalize(licenseCode(mid))) {
    return { ok: false, error: '注册码无效，请核对机器码后重新获取注册码' };
  }
  const lic = loadLicense();
  lic.code = String(code).toUpperCase().replace(/\s+/g, '');
  lic.activatedAt = Date.now();
  saveLicense();
  return { ok: true, status: licenseStatus() };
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
  const timer = setTimeout(() => ctrl.abort(), timeout || 9000);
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

/* 视频简介清理：资源站的简介常带 HTML 标签与转义实体，这里转成纯文本并压掉多余空白 */
function cleanDesc(s) {
  let t = stripCdata(s);
  t = String(t).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '');
  t = t.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;/gi, "'").replace(/&#x27;/gi, "'")
    .replace(/&amp;/gi, '&');
  t = t.replace(/[ \t\r\u3000]+/g, ' ').replace(/\n{3,}/g, '\n\n').replace(/^\s+|\s+$/g, '');
  if (t.length > 800) t = t.slice(0, 800) + '…';
  return t;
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
    desc: cleanDesc(o.desc),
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
    desc: v.vod_content || v.vod_blurb || v.vod_des || '',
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
      desc: one('content') || one('des') || one('blurb'),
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

  /* 多个接口并行请求，谁先返回有效数据就用谁：
   * 避免“JSON 接口慢慢超时后，才回头去试 XML 地址”把整体搜索拖慢。 */
  return await new Promise((resolve, reject) => {
    let pending = apis.length;
    let lastErr = null;
    let done = false;
    for (const api of apis) {
      (async () => {
        try {
          const apiUrl = buildApi(api.url, { ac: 'videolist', wd: wd });
          const text = await httpGet(apiUrl, 7000);
          const list = autoParseList(text);
          if (done) return;
          if (list.length) { done = true; resolve(list); return; }
          lastErr = new Error('接口未返回数据');
        } catch (e) {
          if (!done) lastErr = e;
        } finally {
          pending -= 1;
          if (pending <= 0 && !done) { done = true; reject(lastErr || new Error('采集失败')); }
        }
      })();
    }
  });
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

/* 搜索主流程。onStep 可选：每完成一个资源站就回调一次，用于前台显示搜索进度。
 * 结果做 60 秒短时缓存，重复搜索或返回首页再次展示时可直接复用，明显更快。 */
async function doSearch(wd, onStep) {
  const cfg = getConfig();
  /* 搜索词命中屏蔽词：直接返回空结果，不去请求任何资源站 */
  if (blockedBy(cfg.blockKeywords, wd)) {
    if (onStep) onStep({ done: 1, total: 1, name: '', count: 0, blocked: true });
    return { list: [], errors: [], blocked: true };
  }
  const res = enabledResources(cfg);
  if (!cfg.resources.length) {
    throw new Error('后台还没有配置资源站，请先进入「资源及解析」添加采集接口');
  }
  if (!res.length) {
    throw new Error('后台所有资源站都处于停用状态，请到「资源及解析 → 视频站列表」勾选启用至少一个资源站');
  }
  const ck = 's:' + normTitle(wd);
  const cached = cacheGet(ck);
  if (cached) {
    if (onStep) onStep({ done: res.length, total: res.length, name: '', count: cached.list.length, cached: true });
    return cached;
  }

  const total = res.length;
  let done = 0;
  const jobs = res.map(async (r) => {
    let list = [];
    let err = null;
    try {
      const raw = await searchOneResource(r, wd);
      list = raw.filter((it) => passChannels(it, r) && !blockedBy(cfg.blockKeywords, it.name));
    } catch (e) {
      err = e.message;
    }
    done += 1;
    if (onStep) onStep({ done: done, total: total, name: r.name, count: list.length, error: err });
    return { r: r, list: list, err: err };
  });
  const settled = await Promise.all(jobs);
  const out = { list: buildGroups(settled), errors: collectErrors(settled) };
  cacheSet(ck, out);
  return out;
}

/* 并发查询所有资源站的最新发布资源（不带关键词即取各站最新列表），用于首页未搜索时的推荐 */
async function fetchLatest() {
  const cfg = getConfig();
  const res = enabledResources(cfg);
  if (!cfg.resources.length) {
    throw new Error('后台还没有配置资源站，请先进入「资源及解析」添加采集接口');
  }
  if (!res.length) {
    throw new Error('后台所有资源站都处于停用状态，请到「资源及解析 → 视频站列表」勾选启用至少一个资源站');
  }
  const cached = cacheGet('latest');
  if (cached) return cached;

  const jobs = res.map(async (r) => {
    try {
      const raw = await searchOneResource(r, '');
      return { r, list: raw.slice(0, 30).filter((it) => passChannels(it, r) && !blockedBy(cfg.blockKeywords, it.name)), err: null };
    } catch (e) {
      return { r, list: [], err: e.message };
    }
  });
  const settled = await Promise.all(jobs);
  const out = { list: buildGroups(settled) };
  cacheSet('latest', out);
  return out;
}

function collectErrors(settled) {
  const errors = [];
  for (const s of settled) {
    if (s.err) errors.push(s.r.name + '：' + s.err);
  }
  return errors;
}

/* 把各资源站的返回按片名聚合：同一部片子的多个播放源合并到一条，
 * 每条都带上所有有资源的资源名称（后台搜索与首页推荐共用此逻辑） */
function buildGroups(settled) {
  const map = new Map();
  for (const s of settled) {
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
          desc: '',
          sources: []
        };
        map.set(key, g);
      }
      if (!g.pic && it.pic) g.pic = it.pic;
      if (!g.type && it.type) g.type = it.type;
      if (!g.year && it.year) g.year = it.year;
      if (!g.area && it.area) g.area = it.area;
      if (!g.note && it.note) g.note = it.note;
      if (!g.desc && it.desc) g.desc = it.desc;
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
  return Array.from(map.values()).filter((g) => g.sources.length > 0);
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

/* ------------------- 直链解析播放：解析线路探测 -------------------
 * 前台「直链解析播放」把用户填的视频直链按后台配置的多个解析地址逐条拼接，
 * 再由这里判断这条解析线路到底返回了什么：
 *   kind = 'media'：本身就是媒体流（解析接口 302 到真实地址、或直接吐出 m3u8 内容），前台用播放器播；
 *   kind = 'page' ：是一个网页播放页，前台用内嵌窗口打开（frameOk 表示该页是否允许被内嵌）。
 * 只读取响应开头的一小段内容判断类型，避免大页面把探测拖慢。 */
const LINK_PROBE_TIMEOUT = 9000;
const LINK_PROBE_MAX_BYTES = 65536;

async function probeLinkUrl(rawUrl) {
  let target;
  try { target = new URL(String(rawUrl || '')); } catch (e) { return { ok: false, error: '解析地址无效' }; }
  if (!/^https?:$/.test(target.protocol)) return { ok: false, error: '仅支持 http/https 地址' };
  if (isPrivateHost(target.hostname)) return { ok: false, error: '不允许解析内网地址' };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LINK_PROBE_TIMEOUT);
  try {
    let cur = target;
    let resp = null;
    for (let hop = 0; hop <= 5; hop++) {
      resp = await fetch(cur.toString(), {
        signal: ctrl.signal,
        redirect: 'manual',
        headers: { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', 'Referer': cur.origin + '/' }
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        let next;
        try { next = new URL(loc, cur); } catch (e) { break; }
        if (isPrivateHost(next.hostname)) return { ok: false, error: '解析地址跳转到内网地址' };
        cur = next;
        try { if (resp.body) resp.body.cancel(); } catch (e) { /* 忽略 */ }
        continue;
      }
      break;
    }
    if (!resp) return { ok: false, error: '解析地址没有响应' };
    if (resp.status < 200 || resp.status >= 300) return { ok: false, error: '解析地址返回 HTTP ' + resp.status };

    const finalUrl = cur.toString();
    const ctype = String(resp.headers.get('content-type') || '').toLowerCase();
    const pathLower = String(cur.pathname || '').toLowerCase();

    let text = '';
    if (resp.body) {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let bytes = 0;
      while (bytes < LINK_PROBE_MAX_BYTES) {
        const step = await reader.read();
        if (step.done) break;
        bytes += step.value.length;
        text += decoder.decode(step.value, { stream: true });
        if (/^#EXTM3U/.test(text.replace(/^\uFEFF/, '').replace(/^\s+/, '')) && bytes >= 1280) break;
      }
      try { reader.cancel(); } catch (e) { /* 忽略 */ }
    }

    const head = text.replace(/^\uFEFF/, '').replace(/^\s+/, '');
    const isM3u8Body = /^#EXTM3U/.test(head);
    const isM3u8Type = /mpegurl/.test(ctype) || pathLower.endsWith('.m3u8');
    const isHtml = /text\/html|application\/xhtml/.test(ctype) || /^(<!doctype|<html|<head|<meta|<\?xml)/i.test(head);
    const isMediaType = /^(video\/|audio\/|application\/octet-stream|application\/vnd\.apple|application\/x-mpegurl|binary\/octet-stream)/.test(ctype);

    if (isM3u8Body || isM3u8Type || (isMediaType && !isHtml)) {
      return { ok: true, kind: 'media', url: finalUrl, status: resp.status };
    }
    if (isHtml) {
      if (/(解析失败|无法解析|解析出错|播放失败|无法播放|视频不存在|内容不存在|链接失效|已失效|资源不存在|页面不存在|not\s*found)/i.test(text.slice(0, 4000))) {
        return { ok: false, error: '该解析线路返回的是失败提示页' };
      }
      const xfo = String(resp.headers.get('x-frame-options') || '').toLowerCase();
      const csp = String(resp.headers.get('content-security-policy') || '').toLowerCase();
      let frameOk = true;
      if (/deny|sameorigin/.test(xfo)) frameOk = false;
      if (/frame-ancestors/.test(csp) && !/frame-ancestors[^;]*\*/.test(csp)) frameOk = false;
      return { ok: true, kind: 'page', url: finalUrl, frameOk, status: resp.status };
    }
    return { ok: false, error: '该解析线路返回的内容不是可播放的格式' };
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, error: '解析线路请求超时' };
    return { ok: false, error: '解析线路请求失败：' + ((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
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
    version: APP_VERSION,
    site: c.site,
    notice: c.notice,
    parseUrls: c.parseUrls,
    vipParses: c.vipParses,
    videoLogo: c.videoLogo,
    play: c.play,
    ads: c.ads.filter(inAdDateRange).sort((a, b) => a.order - b.order),
    sourceCount: c.resources.filter((r) => r.on !== false).length,
    resources: c.resources.filter((r) => r.on !== false).map((r) => ({ id: r.id, name: r.name })),
    speeds: c.speeds,
    /* 只把「已启用且有地址」的直播源报给前台，用于决定是否显示「直播」页签 */
    liveSources: c.liveSources.filter((r) => r.on && r.url).map((r) => ({ id: r.id, name: r.name }))
  };
}

/* 列出本机可被局域网访问的 IPv4 地址，供前台生成「手机访问」二维码。
 * 手机要和运行本服务的电脑处在同一个局域网（同一个路由器 / 同一个 WiFi）才能打开。 */
function lanAddresses() {
  const rank = (ip) => {
    if (ip.indexOf('192.168.') === 0) return 0;   // 家用 / 办公最常见的网段，优先
    if (ip.indexOf('10.') === 0) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    return 3;
  };
  const out = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const ni of (nets[name] || [])) {
      const isV4 = ni.family === 'IPv4' || ni.family === 4;
      if (!isV4 || ni.internal) continue;
      const ip = ni.address;
      if (!ip || ip.indexOf('169.254.') === 0) continue;   // 无效的自分配地址
      out.push({ name, address: ip, url: 'http://' + ip + ':' + PORT });
    }
  }
  out.sort((a, b) => rank(a.address) - rank(b.address));
  return out;
}

/* 生成指定大小的测速数据：内容随机，避免被压缩或缓存后测出虚高速度 */
function speedBuffer(bytes) {
  return crypto.randomBytes(bytes);
}

/* ------------------- 资源站测速 -------------------
 * 测的是「运行本服务的这台机器到各个资源站」的响应速度与下载速度：
 * 连续请求该资源站的采集接口若干次，统计首字节耗时（延迟）与整体吞吐（下载速度），
 * 再折算成 优秀 / 良好 / 一般 / 偏慢 四个等级：前台据此给资源名称着色，
 * 并让播放页默认选中等级最高的资源站作为播放源。 */

async function probeOnce(url, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || 12000);
  const t0 = process.hrtime.bigint();
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        'Accept': '*/*',
        'Cache-Control': 'no-cache'
      }
    });
    const ttfb = Number(process.hrtime.bigint() - t0) / 1e6;
    const buf = await r.arrayBuffer();
    const total = Number(process.hrtime.bigint() - t0) / 1e6;
    return { ok: r.ok, status: r.status, ttfb: ttfb, total: total, bytes: buf.byteLength };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('接口请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* 综合评级打分：延迟权重 55%、下载速度权重 45%
 * 分数 >=88 优秀 / >=72 良好 / >=56 一般 / 其余偏慢 */
function scoreSpeedLevel(latency, kbps) {
  const ls = latency <= 200 ? 100 : latency <= 400 ? 90 : latency <= 700 ? 80
    : latency <= 1000 ? 70 : latency <= 1500 ? 55 : latency <= 2500 ? 40 : 25;
  const ss = kbps >= 1024 ? 100 : kbps >= 512 ? 90 : kbps >= 256 ? 80
    : kbps >= 128 ? 70 : kbps >= 64 ? 55 : kbps >= 32 ? 40 : 25;
  const score = Math.round(ls * 0.55 + ss * 0.45);
  const level = score >= 88 ? 'best' : score >= 72 ? 'good' : score >= 56 ? 'mid' : 'slow';
  return { score: score, level: level };
}

async function testResourceSpeed(resource) {
  const base = resource.jsonUrl || resource.xmlUrl;
  if (!base) throw new Error('未配置采集接口地址');
  const apiUrl = buildApi(base, { ac: 'videolist' });
  const ROUNDS = 5;
  const lat = [];
  let bytes = 0;
  let ms = 0;
  let ok = 0;
  for (let i = 0; i < ROUNDS; i++) {
    try {
      const p = await probeOnce(apiUrl, 12000);
      if (!p.ok) throw new Error('接口返回状态码 ' + p.status);
      ok += 1;
      bytes += p.bytes;
      ms += p.total;
      if (i > 0) lat.push(p.ttfb);   // 第一次请求含 DNS 与建连开销，只作参考
    } catch (e) { /* 单次失败忽略，全部失败才报错 */ }
  }
  if (!ok) throw new Error('资源站无响应或请求超时');
  lat.sort((a, b) => a - b);
  const latency = lat.length ? lat[Math.floor(lat.length / 2)] : 0;
  const speed = Math.max(1, Math.round(bytes / (ms / 1000) / 1024));   // 单位 KB/s
  const g = scoreSpeedLevel(latency, speed);
  return { latency: Math.round(latency), speed: speed, score: g.score, level: g.level };
}

/* ------------------- 直播源（TVBox lives / m3u / txt 频道列表） -------------------
 * 三种形态都能识别：
 *   1) m3u / m3u8 播放列表：#EXTINF 行描述频道与分组，紧随其后一行是播放地址；
 *   2) txt 频道表：每行「频道名,播放地址」，用「分组名,#genre#」单独一行标记分组；
 *   3) 地址本身就是一条直播流（TVBox 的 lives type=1）：直接当作单个频道。
 * 拉到的频道按源缓存 30 分钟，避免每次打开直播页都重复拉取。 */

const LIVE_CACHE_FILE = path.join(DATA_DIR, 'live-cache.json');
const LIVE_CACHE_TTL = 30 * 60 * 1000;
let liveCache = null;

function loadLiveCache() {
  if (liveCache) return liveCache;
  try {
    const o = JSON.parse(fs.readFileSync(LIVE_CACHE_FILE, 'utf8'));
    liveCache = (o && typeof o === 'object') ? o : {};
  } catch (e) { liveCache = {}; }
  return liveCache;
}

function saveLiveCache() {
  try { fs.writeFileSync(LIVE_CACHE_FILE, JSON.stringify(liveCache || {}), 'utf8'); } catch (e) { /* 忽略 */ }
}

/* 判断直播源类型：显式指定优先，否则按地址后缀推断 */
function liveTypeOf(url, type) {
  const t = String(type || '').toLowerCase();
  if (t === 'm3u' || t === 'txt' || t === 'single') return t;
  const u = String(url || '').toLowerCase().split(/[?#]/)[0];
  if (/\.m3u8?$/.test(u)) return 'm3u';
  if (/\.txt$/.test(u)) return 'txt';
  return 'auto';
}

function parseLiveM3u(text) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  let pending = null;
  for (const raw of lines) {
    const line = String(raw).trim();
    if (!line) continue;
    if (line.indexOf('#EXTINF') === 0) {
      const info = line.slice(line.indexOf(':') >= 0 ? line.indexOf(':') + 1 : 0);
      const comma = info.lastIndexOf(',');
      const attrs = comma >= 0 ? info.slice(0, comma) : info;
      const nm = comma >= 0 ? info.slice(comma + 1).trim() : '';
      const g = (attrs.match(/group-title="([^"]*)"/i) || [])[1] || '';
      const logo = (attrs.match(/tvg-logo="([^"]*)"/i) || [])[1] || '';
      pending = { name: nm || '未命名频道', group: String(g).trim(), logo: String(logo).trim() };
      continue;
    }
    if (line.charAt(0) === '#') continue;
    if (pending) {
      out.push({ name: pending.name, group: pending.group, logo: pending.logo, url: line });
      pending = null;
    }
  }
  return out;
}

function parseLiveTxt(text) {
  const out = [];
  let group = '';
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = String(raw).trim();
    if (!line || line.charAt(0) === '#') continue;
    const idx = line.indexOf(',');
    if (idx < 0) continue;
    const name = line.slice(0, idx).trim();
    const rest = line.slice(idx + 1).trim();
    if (rest === '#genre#') { group = name; continue; }
    if (!/^(https?|rtmp|rtsp):\/\//i.test(rest)) continue;
    out.push({ name: name || '未命名频道', group: group, logo: '', url: rest });
  }
  return out;
}

function parseLiveText(text, type) {
  const t = liveTypeOf('', type);
  const raw = String(text || '');
  if (t === 'm3u') return parseLiveM3u(raw);
  if (t === 'txt') return parseLiveTxt(raw);
  if (raw.indexOf('#EXTM3U') >= 0 || raw.indexOf('#EXTINF') >= 0) return parseLiveM3u(raw);
  return parseLiveTxt(raw);
}

/* 取一个直播源的频道列表；正常走 30 分钟缓存，force 为 true 时强制重新拉取 */
async function fetchLiveChannels(src, force) {
  const cache = loadLiveCache();
  const key = src.id || ('url:' + src.url);
  const hit = cache[key];
  if (!force && hit && Array.isArray(hit.channels) && (Date.now() - (hit.at || 0)) < LIVE_CACHE_TTL) {
    return { channels: hit.channels, cached: true, at: hit.at || 0 };
  }
  let channels = [];
  if (src.type === 'single') {
    channels = [{ name: src.name || '直播频道', group: '', logo: '', url: src.url }];
  } else {
    const text = await httpGet(src.url, 20000);
    channels = parseLiveText(text, src.type);
    /* 地址本身就是一条直播流，也当成一个频道，避免只有一条流时列表为空 */
    if (!channels.length && /\.(m3u8|mp4|flv|ts)($|[?#])/i.test(src.url)) {
      channels = [{ name: src.name || '直播频道', group: '', logo: '', url: src.url }];
    }
  }
  channels = channels.filter((c) => c.url).slice(0, 8000);
  cache[key] = { at: Date.now(), channels: channels };
  saveLiveCache();
  return { channels: channels, cached: false, at: cache[key].at };
}

/* ------------------- TVBox 接口解析 -------------------
 * TVBox 订阅返回一个 JSON，常见字段：
 *   sites  —— 影视站：type 0 为 XML 采集、type 1 / 4 为 JSON 采集（苹果 CMS 规范）；
 *             依赖 jar 包或内置规则的条目（api 不是 http 地址）在纯 Node 环境下无法运行，自动跳过并计数；
 *   lives  —— 直播源：type 0 为 m3u / txt 频道列表，type 1 为单条直播流；
 *   parses —— 解析接口：type 1 为「拼接式」解析地址（形如 https://jx.example.com/?url=）。
 * 既可填写接口地址，也可把接口 JSON 整段粘贴进来，便于离线导入。 */

async function loadTvboxObject(source) {
  const s = String(source || '').trim();
  if (!s) throw new Error('请填写 TVBox 接口地址，或直接粘贴接口 JSON 内容');
  if (s.charAt(0) === '{' || s.charAt(0) === '[') {
    try { return JSON.parse(s); } catch (e) { throw new Error('粘贴的内容不是合法 JSON'); }
  }
  if (!/^https?:\/\//i.test(s)) throw new Error('接口地址需以 http:// 或 https:// 开头');
  let text = '';
  try {
    text = await httpGet(s, 20000);
  } catch (e) {
    throw new Error('接口请求失败：' + e.message);
  }
  try { return JSON.parse(text); } catch (e) { throw new Error('接口返回的不是合法 JSON（接口可能已失效，或内容需要先做 Base64 解码）'); }
}

function parseTvbox(obj) {
  const out = { sites: [], parses: [], lives: [], skipped: 0 };
  if (!obj || typeof obj !== 'object') return out;
  const sites = Array.isArray(obj.sites) ? obj.sites : [];
  for (const s of sites) {
    if (!s || typeof s !== 'object') continue;
    const api = String(s.api || '').trim();
    const nm = String(s.name || s.key || '').trim();
    if (!/^https?:\/\//i.test(api)) { out.skipped += 1; continue; }
    if (Number(s.type) === 0) out.sites.push({ name: nm || '影视站', jsonUrl: '', xmlUrl: api });
    else out.sites.push({ name: nm || '影视站', jsonUrl: api, xmlUrl: '' });
  }
  const parses = Array.isArray(obj.parses) ? obj.parses : [];
  for (const p of parses) {
    if (!p || typeof p !== 'object') continue;
    if (Number(p.type) !== 1) continue;
    let url = String(p.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    if (url.indexOf('?') < 0) url += '?url=';
    out.parses.push(url);
  }
  const lives = Array.isArray(obj.lives) ? obj.lives : [];
  for (const l of lives) {
    if (!l || typeof l !== 'object') continue;
    const url = String(l.url || '').trim();
    if (!/^(https?|rtmp|rtsp):\/\//i.test(url)) { out.skipped += 1; continue; }
    const nm = String(l.name || l.key || '').trim() || '直播源';
    out.lives.push({ name: nm, url: url, type: Number(l.type) === 0 ? liveTypeOf(url, 'auto') : 'single' });
  }
  return out;
}

/* 正在测速的资源站集合：避免多个访客同时点测速把同一个站反复打 */
const speedBusy = new Set();

/* ------------------------- 在线更新 -------------------------
 * 程序读取站点上的版本发布文件（version.json，形如 http://yuming.cn/version.json）：
 *   { "version": "2.1.0", "release_date": "2026-12-18",
 *     "download_url": "https://.../2.1.0.zip", "update_notes": "本次更新内容" }
 * 与当前版本比对后，后台提示有新版本、显示版本号与更新说明；
 * 点一下即可下载更新包并覆盖程序文件。
 * 更新一律不触碰 data 与 uploads 目录，账号、资源站、直播源、广告等配置全部保留。 */

/* 版本号比较：1.10.0 > 1.9.0（逐段按数值比较，而不是按字符串比） */
function compareVersion(a, b) {
  const pa = String(a || '0').split(/[.\-_+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split(/[.\-_+]/).map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/* 读取版本发布文件：字段名做了兼容，version / ver / tag 都能认 */
async function fetchVersionJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache'
      }
    });
    if (!r.ok) throw new Error('版本发布文件返回状态码 ' + r.status);
    const txt = await r.text();
    const d = parseConfigText(txt);
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('版本发布文件不是有效的 JSON');
    const version = String(d.version || d.ver || d.tag || '').trim().replace(/^v/i, '');
    if (!version) throw new Error('版本发布文件里没有 version 字段');
    return {
      version: version,
      releaseDate: String(d.release_date || d.releaseDate || d.date || '').trim(),
      downloadUrl: String(d.download_url || d.downloadUrl || d.url || d.package || '').trim(),
      notes: String(d.update_notes || d.updateNotes || d.notes || d.changelog || '').trim()
    };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('读取版本发布文件超时');
    throw new Error(e.message || '读取版本发布文件失败');
  } finally {
    clearTimeout(timer);
  }
}

/* 下载更新包：限 200MB，避免误填地址把磁盘写满 */
async function downloadBuffer(url, maxBytes, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout || 180000);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': UA, 'Accept': 'application/zip, application/octet-stream, */*' }
    });
    if (!r.ok) throw new Error('下载地址返回状态码 ' + r.status);
    const len = Number(r.headers.get('content-length') || 0);
    if (len && len > maxBytes) throw new Error('更新包过大（约 ' + Math.round(len / 1048576) + ' MB）');
    const ab = await r.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error('更新包过大（约 ' + Math.round(ab.byteLength / 1048576) + ' MB）');
    if (!ab.byteLength) throw new Error('下载到的内容是空的');
    return Buffer.from(ab);
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('下载超时');
    throw new Error(e.message || '下载失败');
  } finally {
    clearTimeout(timer);
  }
}

/* ---- 极简 ZIP 解压：只用 Node 内置 zlib，够解开更新包，不需要任何第三方依赖 ---- */

function findEocd(buf) {
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/* ZIP64 扩展字段：字段按 未压缩大小 → 压缩大小 → 本地头偏移 的顺序出现，
 * 且只有对应的普通字段为占位值（0xFFFFFFFF）时该字段才存在 */
function readZip64Extra(extra, needUsize, needCsize, needOffset) {
  let body = null;
  let p = 0;
  while (p + 4 <= extra.length) {
    const id = extra.readUInt16LE(p);
    const len = extra.readUInt16LE(p + 2);
    if (id === 0x0001) { body = extra.slice(p + 4, p + 4 + len); break; }
    p += 4 + len;
  }
  if (!body) return null;
  let q = 0;
  const res = {};
  if (needUsize) { res.usize = Number(body.readBigUInt64LE(q)); q += 8; }
  if (needCsize) { res.csize = Number(body.readBigUInt64LE(q)); q += 8; }
  if (needOffset) { res.offset = Number(body.readBigUInt64LE(q)); q += 8; }
  return res;
}

function unzipEntries(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（找不到中央目录）');
  let cdOffset = buf.readUInt32LE(eocd + 16);
  let cdCount = buf.readUInt16LE(eocd + 10);

  /* ZIP64：中央目录偏移或条目数为占位值时，改从 ZIP64 记录里取 */
  if (cdOffset === 0xFFFFFFFF || cdCount === 0xFFFF) {
    const loc = eocd - 20;
    if (loc >= 0 && buf.readUInt32LE(loc) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(loc + 8));
      if (z64 >= 0 && z64 + 56 <= buf.length && buf.readUInt32LE(z64) === 0x06064b50) {
        cdCount = Number(buf.readBigUInt64LE(z64 + 32));
        cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }

  const out = [];
  let p = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20);
    let usize = buf.readUInt32LE(p + 24);
    const fnLen = buf.readUInt16LE(p + 28);
    const exLen = buf.readUInt16LE(p + 30);
    const cmLen = buf.readUInt16LE(p + 32);
    let lho = buf.readUInt32LE(p + 42);
    const nameBuf = buf.slice(p + 46, p + 46 + fnLen);
    const extra = buf.slice(p + 46 + fnLen, p + 46 + fnLen + exLen);

    if (usize === 0xFFFFFFFF || csize === 0xFFFFFFFF || lho === 0xFFFFFFFF) {
      const z = readZip64Extra(extra, usize === 0xFFFFFFFF, csize === 0xFFFFFFFF, lho === 0xFFFFFFFF);
      if (z) {
        if (z.usize != null) usize = z.usize;
        if (z.csize != null) csize = z.csize;
        if (z.offset != null) lho = z.offset;
      }
    }

    let name = nameBuf.toString('utf8');
    if (name.indexOf('\uFFFD') >= 0) name = nameBuf.toString('latin1');

    if (lho + 30 <= buf.length && buf.readUInt32LE(lho) === 0x04034b50) {
      const lfn = buf.readUInt16LE(lho + 26);
      const lex = buf.readUInt16LE(lho + 28);
      const start = lho + 30 + lfn + lex;
      out.push({ name: name, method: method, data: buf.slice(start, start + csize), usize: usize });
    }
    p += 46 + fnLen + exLen + cmLen;
  }
  return out;
}

/* 解压单个条目：只支持 stored(0) 与 deflate(8)，这两种覆盖了绝大多数打包工具的输出 */
function inflateEntry(entry) {
  if (entry.method === 0) return entry.data;
  if (entry.method === 8) {
    try { return zlib.inflateRawSync(entry.data); }
    catch (e) { throw new Error('解压 ' + entry.name + ' 失败：' + e.message); }
  }
  throw new Error('更新包里的 ' + entry.name + ' 使用了不支持的压缩方式（' + entry.method + '）');
}

/* 更新包若整体套了一层目录（如 video-platform/...），统一剥掉这层前缀 */
function commonTopDir(names) {
  const files = (names || []).filter((n) => n && !/\/$/.test(n));
  if (files.length < 2) return '';
  for (const n of files) { if (n.indexOf('/') <= 0) return ''; }
  const top = files[0].split('/')[0];
  for (const n of files) { if (n.split('/')[0] !== top) return ''; }
  return top + '/';
}

async function handleUpdateCheck(req, res, u) {
  let url = String(u.searchParams.get('url') || '').trim();
  if (req.method === 'POST') {
    try {
      const body = JSON.parse((await readBody(req, 1e5)).toString('utf8') || '{}');
      if (body && body.url) url = String(body.url).trim();
    } catch (e) { /* 取不到就用地址栏里的参数 */ }
  }
  const c = getConfig();
  if (!url) url = c.update.url;
  if (!url) {
    return json(res, 200, { ok: false, error: '请先填写版本发布文件地址（如 http://yuming.cn/version.json）', current: APP_VERSION });
  }
  if (!/^https?:\/\//i.test(url)) {
    return json(res, 200, { ok: false, error: '版本发布文件地址需以 http:// 或 https:// 开头', current: APP_VERSION });
  }

  let info;
  try {
    info = await fetchVersionJson(url);
  } catch (e) {
    return json(res, 200, { ok: false, error: e.message, url: url, current: APP_VERSION });
  }

  const cmp = compareVersion(info.version, APP_VERSION);
  /* 记住这次用的地址与查到的版本，免得每次都要重新填 */
  if (c.update.url !== url || c.update.lastVersion !== info.version) {
    c.update.url = url;
    c.update.lastVersion = info.version;
    c.update.lastCheck = Date.now();
    saveConfig(c);
  }
  return json(res, 200, {
    ok: true,
    url: url,
    current: APP_VERSION,
    latest: info.version,
    hasUpdate: cmp > 0,
    upToDate: cmp === 0,
    releaseDate: info.releaseDate,
    notes: info.notes,
    downloadUrl: info.downloadUrl,
    checkedAt: Date.now()
  });
}

async function handleUpdateApply(req, res) {
  let body = {};
  try { body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}'); } catch (e) { /* 忽略 */ }
  let downloadUrl = String(body.url || '').trim();
  let latest = String(body.version || '').trim();
  const c = getConfig();

  /* 没带下载地址，就按版本发布文件里的 download_url 现取一次 */
  if (!downloadUrl) {
    const src = String(body.source || '').trim() || c.update.url;
    if (!src) return json(res, 200, { ok: false, error: '请先点「检查更新」，拿到新版本的下载地址' });
    try {
      const info = await fetchVersionJson(src);
      downloadUrl = info.downloadUrl;
      latest = latest || info.version;
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }
  if (!/^https?:\/\//i.test(downloadUrl)) {
    return json(res, 200, { ok: false, error: '更新包下载地址无效：' + (downloadUrl || '（空）') });
  }

  let zipBuf;
  try {
    zipBuf = await downloadBuffer(downloadUrl, 200 * 1024 * 1024, 180000);
  } catch (e) {
    return json(res, 200, { ok: false, error: '下载更新包失败：' + e.message, downloadUrl: downloadUrl });
  }

  let entries;
  try { entries = unzipEntries(zipBuf); }
  catch (e) { return json(res, 200, { ok: false, error: '解析更新包失败：' + e.message }); }
  if (!entries.length) return json(res, 200, { ok: false, error: '更新包里没有可用的文件' });

  const top = commonTopDir(entries.map((e) => e.name));
  const written = [];
  let skipped = 0;
  for (const e of entries) {
    let rel = top ? e.name.slice(top.length) : e.name;
    rel = rel.replace(/^\/+/, '');
    if (!rel || /\/$/.test(rel)) continue;                                     // 目录条目
    if (rel.indexOf('..') >= 0 || /^[a-zA-Z]:/.test(rel)) { skipped++; continue; }
    const first = rel.split('/')[0].toLowerCase();
    if (first === 'data' || first === 'uploads') { skipped++; continue; }       // 用户数据一律不动
    const dest = path.join(ROOT, rel);
    if (path.resolve(dest).indexOf(path.resolve(ROOT) + path.sep) !== 0) { skipped++; continue; }

    let content;
    try { content = inflateEntry(e); }
    catch (err) { return json(res, 200, { ok: false, error: err.message, written: written.length }); }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
      written.push(rel);
    } catch (err) {
      return json(res, 200, { ok: false, error: '写入 ' + rel + ' 失败：' + err.message, written: written.length });
    }
  }

  /* 留一份更新记录与更新包，便于事后核对更新了什么 */
  try {
    const dir = path.join(DATA_DIR, 'update');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'last-package.zip'), zipBuf);
    fs.appendFileSync(path.join(DATA_DIR, 'update.log'),
      JSON.stringify({ at: new Date().toISOString(), from: APP_VERSION, to: latest || '', url: downloadUrl, files: written.length, skipped: skipped }) + '\n',
      'utf8');
  } catch (e) { /* 记录失败不影响更新结果 */ }

  return json(res, 200, {
    ok: true,
    from: APP_VERSION,
    version: latest,
    files: written.length,
    skipped: skipped,
    needRestart: true,
    message: '更新完成，共覆盖 ' + written.length + ' 个文件（跳过 ' + skipped + ' 个）。请重启服务后生效。'
  });
}

async function handleApi(req, res, pathname, u) {
  /* ---- 授权校验 ----
   * 试用期结束且未注册时，搜索、播放、资源站测速等业务接口一律拒绝；
   * 后台管理与授权相关接口保留放行，方便管理员查看机器码并完成注册。 */
  const openPath = pathname.indexOf('/api/admin') === 0 || pathname.indexOf('/api/license') === 0;
  if (!openPath) {
    const restricted = ['/api/search', '/api/latest', '/api/proxy', '/api/speedtest/site', '/api/live', '/api/link'];
    if (restricted.some((p) => pathname.indexOf(p) === 0) && !licenseStatus().usable) {
      return json(res, 200, {
        ok: false,
        code: 'TRIAL_EXPIRED',
        error: '试用期已结束，请输入注册码完成注册后继续使用'
      });
    }
  }

  /* ---- 公开接口 ---- */

  /* 程序版本：前台底部版权、后台更新提示都读这里，避免版本号散落在多处 */
  if (pathname === '/api/version' && req.method === 'GET') {
    return json(res, 200, { ok: true, version: APP_VERSION, name: APP_NAME });
  }

  /* 授权状态：前台与后台据此判断试用中 / 已注册 */
  if (pathname === '/api/license' && req.method === 'GET') {
    return json(res, 200, { ok: true, license: licenseStatus() });
  }

  /* 提交注册码完成注册 */
  if (pathname === '/api/license/activate' && req.method === 'POST') {
    let code = '';
    try {
      const body = JSON.parse((await readBody(req, 1e4)).toString('utf8') || '{}');
      code = body.code || '';
    } catch (e) { /* 忽略，按空注册码处理 */ }
    const r = activateCode(code);
    if (!r.ok) return json(res, 200, { ok: false, error: r.error, license: licenseStatus() });
    return json(res, 200, { ok: true, license: r.status });
  }

  /* 心跳：前台测速时用来测延迟，返回体极小 */
  if (pathname === '/api/ping' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': 11,
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    return res.end('{"ok":true}');
  }

  /* 下载测速：按请求的大小返回随机数据，前台据此算下载速度 */
  if (pathname === '/api/speedtest' && req.method === 'GET') {
    let want = Number(u.searchParams.get('bytes')) || 2 * 1024 * 1024;
    want = Math.max(64 * 1024, Math.min(want, 20 * 1024 * 1024));   // 限 64KB ~ 20MB
    const buf = speedBuffer(want);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    return res.end(buf);
  }

  /* 局域网地址：给「手机访问」二维码用 */
  if (pathname === '/api/lan-address' && req.method === 'GET') {
    const port = Number(req.headers.host && req.headers.host.split(':')[1]) || PORT;
    const list = lanAddresses().map((x) => ({ ...x, url: 'http://' + x.address + ':' + port }));
    return json(res, 200, { ok: true, port, addresses: list });
  }

  /* 资源站测速：测本机到指定资源站的响应速度与下载速度，给出综合评级并记进配置 */
  if (pathname === '/api/speedtest/site' && (req.method === 'GET' || req.method === 'POST')) {
    let id = u.searchParams.get('id') || '';
    if (req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req, 1e5)).toString('utf8') || '{}');
        if (body && body.id) id = body.id;
      } catch (e) { /* 取不到就用地址栏里的 id */ }
    }
    const c = getConfig();
    const r = c.resources.find((x) => String(x.id) === String(id));
    if (!r) return json(res, 200, { ok: false, error: '未找到该资源站' });
    if (speedBusy.has(String(r.id))) {
      return json(res, 200, { ok: false, id: r.id, name: r.name, error: '该资源站正在测速中，请稍候' });
    }
    speedBusy.add(String(r.id));
    try {
      const m = await testResourceSpeed(r);
      const fresh = getConfig();
      fresh.speeds[String(r.id)] = { level: m.level, score: m.score, latency: m.latency, speed: m.speed, at: Date.now() };
      saveConfig(fresh);
      return json(res, 200, { ok: true, id: r.id, name: r.name, latency: m.latency, speed: m.speed, score: m.score, level: m.level });
    } catch (e) {
      return json(res, 200, { ok: false, id: r.id, name: r.name, error: e.message });
    } finally {
      speedBusy.delete(String(r.id));
    }
  }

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
        blocked: !!r.blocked,
        count: r.list.length,
        list: r.list,
        errors: r.errors
      });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  /* 带进度的搜索：以 NDJSON 逐行输出，每完成一个资源站回报一次进度，
   * 前台据此显示搜索进度条，不用干等着不知道搜到哪一步了。
   * 行格式：{"type":"start|progress|done|error", ...} */
  if (pathname === '/api/search/stream' && req.method === 'GET') {
    const wd = (u.searchParams.get('wd') || '').trim();
    const head = {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    };
    res.writeHead(200, head);
    let closed = false;
    req.on('close', () => { closed = true; });
    const send = (o) => { if (closed) return; try { res.write(JSON.stringify(o) + '\n'); } catch (e) { /* 连接已断开 */ } };

    if (!wd) {
      send({ type: 'error', error: '请输入搜索关键词' });
      return res.end();
    }
    const cfg = getConfig();
    const blocked = blockedBy(cfg.blockKeywords, wd);
    send({ type: 'start', keyword: wd, total: blocked ? 0 : cfg.resources.filter((r) => r.on !== false).length });
    try {
      const r = await doSearch(wd, (st) => send({
        type: 'progress',
        done: st.done,
        total: st.total,
        name: st.name || '',
        count: st.count || 0,
        cached: !!st.cached
      }));
      send({ type: 'done', keyword: wd, count: r.list.length, list: r.list, errors: r.errors, blocked: !!r.blocked });
    } catch (e) {
      send({ type: 'error', error: e.message });
    }
    return res.end();
  }

  if (pathname === '/api/latest' && req.method === 'GET') {
    const limit = Math.min(60, Math.max(4, Number(u.searchParams.get('limit')) || 24));
    try {
      const r = await fetchLatest();
      return json(res, 200, {
        ok: true,
        count: Math.min(r.list.length, limit),
        list: r.list.slice(0, limit)
      });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  /* 直播频道列表：合并所有已启用直播源的频道，供前台「直播」页签展示。
   * 按源分别返回，单个源失败不影响其它源；refresh=1 时强制跳过 30 分钟缓存。 */
  if (pathname === '/api/live' && req.method === 'GET') {
    const force = u.searchParams.get('refresh') === '1';
    const c = getConfig();
    const srcs = c.liveSources.filter((r) => r.on && r.url);
    if (!srcs.length) return json(res, 200, { ok: true, count: 0, groups: [] });
    const settled = await Promise.all(srcs.map(async (r) => {
      try {
        const got = await fetchLiveChannels(r, force);
        return { id: r.id, name: r.name, channels: got.channels, cached: !!got.cached };
      } catch (e) {
        return { id: r.id, name: r.name, channels: [], error: e.message };
      }
    }));
    return json(res, 200, {
      ok: true,
      count: settled.reduce((n, g) => n + g.channels.length, 0),
      groups: settled
    });
  }

  if (pathname === '/api/proxy' && req.method === 'GET') {
    return handleProxy(req, res, u, req.headers.range);
  }

  /* 直链解析播放：判断某条拼接好的解析线路返回的是媒体流还是网页播放页 */
  if (pathname === '/api/link/probe' && req.method === 'GET') {
    const raw = u.searchParams.get('url');
    if (!raw) return json(res, 200, { ok: false, error: '缺少 url 参数' });
    return json(res, 200, await probeLinkUrl(raw));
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

  /* ---- 在线更新：检查版本发布文件 / 下载并覆盖更新 ---- */

  if (pathname === '/api/admin/update/check' && (req.method === 'GET' || req.method === 'POST')) {
    return handleUpdateCheck(req, res, u);
  }

  if (pathname === '/api/admin/update/apply' && req.method === 'POST') {
    return handleUpdateApply(req, res);
  }

  if (pathname === '/api/admin/config' && req.method === 'GET') {
    const c = getConfig();
    return json(res, 200, {
      ok: true,
      config: {
        site: c.site,
        notice: c.notice,
        resources: c.resources,
        parseUrls: c.parseUrls,
        vipParses: c.vipParses,
        liveSources: c.liveSources,
        videoLogo: c.videoLogo,
        play: c.play,
        blockKeywords: c.blockKeywords,
        update: c.update,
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
    if (body.notice && typeof body.notice === 'object') {
      c.notice = normalizeNotice(Object.assign({}, c.notice, body.notice));
    }
    if (Array.isArray(body.resources)) {
      c.resources = body.resources.map(normalizeResource);
    }
    if (Array.isArray(body.parseUrls)) {
      c.parseUrls = normalizeParseUrls(body.parseUrls, '');
    } else if (typeof body.parseUrl === 'string') {
      c.parseUrls = normalizeParseUrls([], body.parseUrl);
    }
    if (Array.isArray(body.vipParses)) {
      c.vipParses = normalizeVipParses(body.vipParses);
    }
    if (body.videoLogo && typeof body.videoLogo === 'object') {
      c.videoLogo = Object.assign({}, c.videoLogo, body.videoLogo);
      c.videoLogo.enabled = !!c.videoLogo.enabled;
      c.videoLogo.width = Math.max(10, Number(c.videoLogo.width) || 120);
      c.videoLogo.height = Math.max(10, Number(c.videoLogo.height) || 60);
    }
    if (body.play && typeof body.play === 'object') {
      c.play = normalizePlay(Object.assign({}, c.play, body.play));
    }
    if (Array.isArray(body.ads)) {
      c.ads = body.ads.map(normalizeAd);
    }
    if (Array.isArray(body.liveSources)) {
      c.liveSources = body.liveSources.map(normalizeLiveSource).filter((r) => r.url);
    }
    if (body.blockKeywords !== undefined) {
      c.blockKeywords = normalizeBlockKeywords(body.blockKeywords);
    }
    if (body.update && typeof body.update === 'object') {
      c.update = normalizeUpdate(Object.assign({}, c.update, body.update));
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

  /* ---- 数据备份与恢复：防止升级覆盖或误操作丢配置 ---- */

  if (pathname === '/api/admin/backups' && req.method === 'GET') {
    let cur = null;
    try {
      const st = fs.statSync(CONFIG_FILE);
      cur = { size: st.size, mtime: st.mtimeMs || 0, summary: configSummary(getConfig()) };
    } catch (e) { /* 忽略 */ }
    return json(res, 200, { ok: true, backups: listBackups(), current: cur, keep: BACKUP_KEEP, dir: 'data/backup' });
  }

  if (pathname === '/api/admin/backups/create' && req.method === 'POST') {
    const name = backupCurrentConfig(true);
    return json(res, 200, { ok: true, file: name, backups: listBackups() });
  }

  if (pathname === '/api/admin/backups/restore' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}');
    } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const file = String(body.file || '').trim();
    if (!file) return json(res, 200, { ok: false, error: '请选择要恢复的备份' });
    if (!/^config-.+\.json$/i.test(file) || file.indexOf('/') >= 0 || file.indexOf('\\') >= 0) {
      return json(res, 200, { ok: false, error: '备份文件名不合法' });
    }
    let text = null;
    try { text = fs.readFileSync(path.join(BACKUP_DIR, file), 'utf8'); }
    catch (e) { return json(res, 200, { ok: false, error: '备份文件不存在或无法读取' }); }
    const data = parseConfigText(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return json(res, 200, { ok: false, error: '这份备份内容已损坏，无法恢复' });
    }
    /* 恢复前先把当前配置另存一份，覆盖后也能反悔 */
    const before = backupCurrentConfig(true);
    configCache = normalizeConfig(data);
    saveConfig(configCache);
    return json(res, 200, { ok: true, restored: file, before: before, summary: configSummary(configCache) });
  }

  if (pathname === '/api/admin/config/export' && req.method === 'GET') {
    const buf = Buffer.from(JSON.stringify(getConfig(), null, 2), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Content-Disposition': 'attachment; filename="config.json"',
      'Cache-Control': 'no-store'
    });
    return res.end(buf);
  }

  if (pathname === '/api/admin/config/import' && req.method === 'POST') {
    let raw = '';
    try {
      raw = (await readBody(req, 8 * 1024 * 1024)).toString('utf8');
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
    let data = parseConfigText(raw);
    if (data && typeof data === 'object' && typeof data.text === 'string' && !data.resources && !data.site) {
      data = parseConfigText(data.text);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return json(res, 200, { ok: false, error: '文件不是有效的配置文件（应为 JSON 格式）' });
    }
    if (!data.site && !data.resources && !data.admins && !data.notice) {
      return json(res, 200, { ok: false, error: '文件内容不像本程序的配置，已拒绝导入' });
    }
    const before = backupCurrentConfig(true);
    configCache = normalizeConfig(data);
    saveConfig(configCache);
    return json(res, 200, { ok: true, before: before, summary: configSummary(configCache) });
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

  /* 测试直播源：立即拉一次频道列表，返回频道数、分组与示例频道名 */
  if (pathname === '/api/admin/test-live' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse((await readBody(req, 1e6)).toString('utf8') || '{}'); } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    const src = normalizeLiveSource({ name: body.name || '临时直播源', url: body.url, type: body.type });
    if (!src.url) return json(res, 200, { ok: false, error: '请先填写直播源地址' });
    try {
      const got = await fetchLiveChannels(src, true);
      const groups = [];
      for (const c of got.channels) {
        if (c.group && groups.indexOf(c.group) < 0 && groups.length < 10) groups.push(c.group);
      }
      return json(res, 200, {
        ok: true,
        count: got.channels.length,
        groups: groups,
        sample: got.channels.slice(0, 10).map((c) => c.name)
      });
    } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
  }

  /* TVBox 接口：解析预览 / 一键导入
   * action=preview 只把解析结果回给后台预览；action=import 按 pick 勾选写入配置。 */
  if (pathname === '/api/admin/tvbox' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse((await readBody(req, 4e6)).toString('utf8') || '{}'); } catch (e) {
      return json(res, 200, { ok: false, error: '请求格式错误' });
    }
    let obj = null;
    try { obj = await loadTvboxObject(body.source); } catch (e) {
      return json(res, 200, { ok: false, error: e.message });
    }
    const p = parseTvbox(obj);
    if (body.action !== 'import') {
      return json(res, 200, {
        ok: true,
        preview: { sites: p.sites, parses: p.parses, lives: p.lives, skipped: p.skipped }
      });
    }
    const c = getConfig();
    const pick = body.pick || {};
    const added = { resources: 0, parses: 0, lives: 0 };
    if (pick.sites !== false) {
      for (const s of p.sites) {
        const dup = c.resources.some((r) => (s.jsonUrl && r.jsonUrl === s.jsonUrl) || (s.xmlUrl && r.xmlUrl === s.xmlUrl));
        if (dup) continue;
        c.resources.push(normalizeResource({ name: s.name, jsonUrl: s.jsonUrl, xmlUrl: s.xmlUrl, channels: [] }));
        added.resources += 1;
      }
    }
    if (pick.parses !== false) {
      for (const u of p.parses) {
        if (c.parseUrls.indexOf(u) >= 0) continue;
        c.parseUrls.push(u);
        added.parses += 1;
      }
    }
    if (pick.lives !== false) {
      for (const l of p.lives) {
        if (c.liveSources.some((x) => x.url === l.url)) continue;
        c.liveSources.push(normalizeLiveSource({ name: l.name, url: l.url, type: l.type, on: true }));
        added.lives += 1;
      }
    }
    saveConfig(c);
    clearCache();
    return json(res, 200, {
      ok: true,
      added: added,
      preview: { sites: p.sites.length, parses: p.parses.length, lives: p.lives.length, skipped: p.skipped }
    });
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
  getConfig(); // 首次启动即生成 data/config.json，方便随时备份
  /* 启动时留一份配置备份：以后误覆盖、误改坏都能在后台一键恢复 */
  try { backupCurrentConfig(false); } catch (e) { /* 忽略 */ }
  const lic = licenseStatus();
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
  console.log('   授权状态 :  ' + (lic.activated ? '已注册' : (lic.expired ? '试用已结束，请输入注册码' : '试用中，剩余 ' + lic.daysLeft + ' 天')));
  console.log('   机器码   :  ' + lic.machineId);
  console.log('--------------------------------------------------');
  console.log('   数据目录 :  ' + DATA_DIR);
  console.log('   升级提示 :  请勿删除或覆盖 data 目录，账号、资源站、直播源、广告都在其中');
  console.log('--------------------------------------------------');
  console.log('   请不要关闭本窗口，关闭窗口即停止服务');
  console.log('==================================================');
  console.log('');
  if (process.env.NO_OPEN !== '1') openBrowser(url);
});
