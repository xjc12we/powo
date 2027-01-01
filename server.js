/* ==========================================================
 *  Nova Online —— 后端服务 server.js
 *  启动：npm install && npm start
 * ========================================================== */
'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const REDIS_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/^["']|["']$/g, '').replace(/\/$/, '');
const REDIS_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim().replace(/^["']|["']$/g, '');
const REDIS_KEY = process.env.REDIS_KEY || 'nova:db';
const useRedis = !!(REDIS_URL && REDIS_TOKEN);

async function redis(cmd) {
  const r = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  return r.json();
}
const OTP_URL = (process.env.OTP_URL || 'http://127.0.0.1:10000').replace(/\/$/, '');
const CODES_VIEW_KEY = (process.env.CODES_VIEW_KEY || '').trim();

const ADMIN_EMAIL = '3546710072@qq.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '12121212We.';

app.use(express.json({ limit: '4mb' }));

/* 第五轮：所有 JSON 响应走统一出口 —— 加 ETag/304 与 gzip。
 * 重复打开同一页（好友/公告/邮件/聊天）时只拿到 304，不再重新传整份数据。 */
/* 响应缓存：JSON 序列化 + gzip + ETag 只算一次（短 TTL；任何写请求立刻清空）。
 * 公告图片对象很大，重复拉同一页时这里直接命中，避免每次重新 stringify 7MB。 */
const RESP_CACHE = new Map();
const RESP_CACHE_TTL = 1500;
function _clearRespCache() { RESP_CACHE.clear(); }
process.on('exit', () => {});
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') _clearRespCache();
  const originalJson = res.json.bind(res);
  res.json = function (body) {
    if (res.headersSent) return res;
    const ae = String(req.headers['accept-encoding'] || '');
    const useGzip = ae.includes('gzip');
    // 关键：缓存键必须带上调用者身份 —— /api/me、/api/friends、/api/chat/* 等响应与 Authorization 强相关；
    // 之前只按 URL 缓存，1.5 秒内换账号会拿到上一个人的数据（头像/昵称串号）。
    const authRaw = String(req.headers.authorization || '');
    const authKey = authRaw ? crypto.createHash('sha1').update(authRaw).digest('hex').slice(0, 16) : '';
    const cacheKey = res.statusCode + ' ' + req.originalUrl + ' ' + authKey + ' ' + (useGzip ? 'gz' : 'raw');
    let entry = (req.method === 'GET' || req.method === 'HEAD') ? RESP_CACHE.get(cacheKey) : null;
    if (entry && entry.exp < Date.now()) entry = null;
    if (!entry) {
      let text;
      try { text = JSON.stringify(body); } catch (e) { return originalJson(body); }
      const buf = Buffer.from(text, 'utf8');
      const etag = '"' + crypto.createHash('sha1').update(buf).digest('hex') + '"';
      entry = { etag, text: buf, gz: null };
      if (buf.length > 1024 && useGzip) {
        try { entry.gz = zlib.gzipSync(buf); } catch (e) { entry.gz = null; }
      }
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      entry.exp = Date.now() + RESP_CACHE_TTL;
      RESP_CACHE.set(cacheKey, entry);
      if (RESP_CACHE.size > 256) RESP_CACHE.clear();
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('ETag', entry.etag);
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.setHeader('Cache-Control', 'no-cache');
      if (String(req.headers['if-none-match'] || '') === entry.etag) {
        res.statusCode = 304;
        res.end();
        return res;
      }
    }
    if (entry.gz) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(entry.gz.length));
      res.end(entry.gz);
      return res;
    }
    res.setHeader('Content-Length', String(entry.text.length));
    res.end(entry.text);
    return res;
  };
  next();
});

app.use(express.static(PUBLIC_DIR));

/* ===== 简单内存限流：同一 IP 每分钟最多 20 次敏感请求 ===== */
const RATE_WINDOW = 60 * 1000;
const RATE_LIMIT = 20;
const rateHits = new Map();
function rateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const rec = rateHits.get(ip) || { start: now, count: 0 };
  if (now - rec.start > RATE_WINDOW) { rec.start = now; rec.count = 0; }
  rec.count += 1;
  rateHits.set(ip, rec);
  if (rec.count > RATE_LIMIT) return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
  next();
}

/* ================= 数据层 ================= */
const EMPTY_DB = { users: [], announcements: [], feedback: [], groups: [], servers: [], settings: { chatCooldown: 3, msgMaxLen: 60 }, codes: {}, adminCodes: {}, otpCooldown: {} };
let db = JSON.parse(JSON.stringify(EMPTY_DB));

async function loadDB() {
  if (useRedis) {
    try {
      const out = await redis(['GET', REDIS_KEY]);
      if (out && out.result) {
        db = Object.assign(JSON.parse(JSON.stringify(EMPTY_DB)), JSON.parse(out.result));
      }
    } catch (e) { console.error('Redis 读取失败：', e.message); }
    return;
  }
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = Object.assign(JSON.parse(JSON.stringify(EMPTY_DB)), raw);
    } catch (e) {
      console.error('读取数据失败：', e.message);
    }
  }
}
/* 写入策略（第五轮性能优化）：
 * 旧实现每次改动都 fs.writeFileSync(JSON.stringify(db, null, 2)) 同步写整库。
 * 公告里带 base64 图片时库可达数 MB，一次写盘就会阻塞事件循环近 1 秒 ——
 * 聊天/好友/邮件/公告的请求都被它拖住（实测 7.4MB 库发一条世界消息要 886ms）。
 * 现在改成：标记脏 → 150ms 内合并写入 → 异步写临时文件再 rename；退出/异常时同步兜底。 */
let _saveTimer = null;
let _saveDirty = false;
let _saveWriting = false;
function saveDB() {
  if (useRedis) {
    _redisDirty = true;
    if (_redisTimer == null) {
      _redisTimer = setTimeout(() => {
        _redisTimer = null;
        redis(['SET', REDIS_KEY, JSON.stringify(db)]).catch(e => console.error('Redis 写入失败：', e.message));
      }, 300);
    }
    return;
  }
  _saveDirty = true;
  if (_saveTimer != null) return;
  _saveTimer = setTimeout(() => { _saveTimer = null; _flushSave(); }, 150);
}
let _redisDirty = false;
let _redisTimer = null;
function _flushSave() {
  if (useRedis || !_saveDirty || _saveWriting) return;
  _saveDirty = false;
  _saveWriting = true;
  let text;
  try { text = JSON.stringify(db); } catch (e) { console.error('序列化失败：', e.message); _saveWriting = false; return; }
  const tmp = DB_FILE + '.tmp';
  fs.writeFile(tmp, text, 'utf8', (err) => {
    if (err) {
      console.error('写入数据失败：', err.message);
      _saveWriting = false;
      return;
    }
    fs.rename(tmp, DB_FILE, (err2) => {
      if (err2) console.error('替换数据文件失败：', err2.message);
      _saveWriting = false;
      if (_saveDirty) { _saveWriting = true; _saveDirty = false; fs.writeFile(tmp, _dirtyText(), 'utf8', (e3) => { _saveWriting = false; if (e3) console.error('写入数据失败：', e3.message); else fs.rename(tmp, DB_FILE, () => {}); }); }
    });
  });
}
function _dirtyText() { try { return JSON.stringify(db); } catch (e) { return '{}'; } }
function saveDBSync() {
  if (useRedis) return;
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) { console.error('写入数据失败：', e.message); }
}
process.on('exit', () => { if (_saveDirty) saveDBSync(); });
function _shutdownFlush() { if (_saveDirty) saveDBSync(); process.exit(0); }
process.on('SIGINT', _shutdownFlush);
process.on('SIGTERM', _shutdownFlush);

/* ================= 密码 ================= */
const KEYLEN = 64;
function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(password, salt, KEYLEN).toString('hex') };
}
function verifyPassword(password, salt, hash) {
  if (typeof password !== 'string' || !salt || !hash) return false;
  try {
    const h = crypto.scryptSync(password, salt, KEYLEN);
    const known = Buffer.from(hash, 'hex');
    return h.length === known.length && crypto.timingSafeEqual(h, known);
  } catch (e) { return false; }
}

/* ================= 工具 ================= */
const QQ_MAIL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,17}@qq\.com$/i;
const ACCOUNT_RE = /^[A-Za-z0-9]{4,16}$/;
const AVATARS = ['🎮','🐱','🐶','🦊','🐼','🦁','🐸','🐙','👾','🤖','🍌','⚔️','🛡️','🔥','⭐','🌙','🍀','🎯','💎','🚀'];
const WEEK = 7 * 24 * 3600 * 1000;

const pickEmoji = () => AVATARS[crypto.randomInt(0, AVATARS.length)];

function genAccountId() {
  let id;
  do {
    id = '';
    for (let i = 0; i < 20; i++) id += crypto.randomInt(0, 10);
  } while (db.users.some(u => u.id === id));
  return id;
}
function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  if (!domain) return email;
  const head = name.slice(0, Math.min(3, name.length));
  const tail = name.length > 5 ? name.slice(-3) : '';
  return head + '****' + tail + '@' + domain;
}
function normalizeStats(s) {
  s = s || {};
  const kills = Number(s.kills) || 0;
  const deaths = Number(s.deaths) || 0;
  const playtime = Math.max(0, Number(s.playtime) || 0);
  // 新 KD 口径：累计 KD（每击杀 +0.1），不再用 kills/deaths 实时比率。
  // 老数据没有 stats.kd 时，用旧比率（kills/deaths）作为迁移初值。
  let kd;
  if (typeof s.kd === 'number' && isFinite(s.kd)) kd = Math.round(s.kd * 100) / 100;
  else kd = deaths ? Math.round((kills / deaths) * 100) / 100 : kills;
  return {
    kills,
    deaths,
    playtime,
    kd
  };
}
function kdOf(stats) {
  return normalizeStats(stats).kd;
}

/* ================= 视图 ================= */
const RED_AVATAR = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='100' height='100'%3E%3Crect width='100' height='100' rx='50' fill='%23e53935'/%3E%3C/svg%3E";

function isAuthorUser(u) {
  return !!u && String(u.email || '').toLowerCase() === ADMIN_EMAIL;
}

function dateCN(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function ensurePoints(u) {
  if (!u) return;
  if (typeof u.points !== 'number') u.points = 0;
  if (!u.streak || typeof u.streak !== 'object') u.streak = { days: 0, last: '' };
}

function repOf(u) {
  return u && typeof u.reputation === 'number' ? u.reputation : 10;
}

function applyLowRepDisplay(u) {
  if (repOf(u) <= 1 && String(u.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return { ...u, nickname: '低信誉玩家', avatar: RED_AVATAR, tags: [], reputation: repOf(u) };
  }
  return u;
}

function meView(u) {
  u = applyLowRepDisplay(u);
  const stats = normalizeStats(u.stats);
  const isAdmin = !!u.isAdmin;
  return {
    id: u.id,
    email: u.email,
    account: u.account,
    nickname: u.nickname,
    avatar: u.avatar || '🎮',
    isAdmin,
    bio: u.bio || '',
    tagColor: u.tagColor || '',
    tags: (Array.isArray(u.tags) ? u.tags : []).filter(t => u.isAdmin || (t !== '管理员' && t !== '作者')),
    hidden: !!u.hidden,
    autoGameLogin: !!u.autoGameLogin,
    password: u.passwordPlain || '',
    voiceMutedUntil: voiceMutedUntilOf(u),
    banned: !!u.banned,
    muted: isUserMuted(u),
    banReason: u.banReason || '',
    stats,
    kd: kdOf(stats),
    gameOnline: gameOnlineOf(u),
    lastNicknameChange: u.lastNicknameChange || 0,
    nicknameAvailableAt: isAdmin ? 0 : (u.lastNicknameChange || 0) + WEEK,
    warnings: (u.warnings || []).slice().sort((a, b) => b.time - a.time).slice(0, 20),
    reputation: repOf(u),
    points: typeof u.points === 'number' ? u.points : 0,
    title: titleOf(u),
    equippedTitle: u.equippedTitle || '',
    streakDays: (u.streak && u.streak.days) || 0,
    checkedToday: !!(u.streak && u.streak.last === dateCN(Date.now())),
    createdAt: u.createdAt || 0
  };
}
function publicView(u) {
  u = applyLowRepDisplay(u);
  if (u.hidden && !u.isAdmin) {
    return { id: u.id, nickname: '已隐藏', avatar: '❓', isAdmin: false, tags: [], hidden: true, stats: null, kd: null };
  }
  const stats = normalizeStats(u.stats);
  return {
    id: u.id, nickname: u.nickname, avatar: u.avatar || '🎮',
    isAdmin: !!u.isAdmin,
    bio: u.bio || '',
    tagColor: u.tagColor || '',
    tags: (Array.isArray(u.tags) ? u.tags : []).filter(t => u.isAdmin || (t !== '管理员' && t !== '作者')),
    hidden: false, stats, kd: kdOf(stats),
    reputation: repOf(u),
    points: typeof u.points === 'number' ? u.points : 0,
    title: titleOf(u)
  };
}

/* ================= 会话 ================= */
const SESSION_SECRET = process.env.SESSION_SECRET || 'nova-default-secret-change-me';
// 游戏在线会话超时：NovaSync 每 4 秒轮询一次 /api/game/session/status 保活，
// 掉线/退出后超过这个时间没有心跳，就允许该账号再次登录游戏。
const GAME_SESSION_TIMEOUT_MS = Math.max(5000, Number(process.env.GAME_SESSION_TIMEOUT_MS) || 30000);

// 无状态签名 token（网页登录 / 旧版游戏 token）：服务重启/休眠后依然有效。
// 格式：<userId>.<hmac(userId)>
function signToken(userId) {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(userId)).digest('hex');
  return userId + '.' + sig;
}
// 新版游戏会话 token：<userId>.<sessionId>.<hmac(userId + ':' + sessionId)>
// 带 sessionId 才能实现“同账号只允许一个游戏在线会话”和顶号踢出。
function signGameToken(userId, sid) {
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(String(userId) + ':' + sid).digest('hex');
  return userId + '.' + sid + '.' + sig;
}
function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length === 2) {
    // 旧 token（网页 / 旧版游戏）：uid.sig
    const uid = parts[0];
    const sig = parts[1];
    if (!uid || !sig) return null;
    const want = crypto.createHmac('sha256', SESSION_SECRET).update(uid).digest('hex');
    if (sig.length !== want.length) return null;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? { uid, sid: null, legacy: true } : null;
  }
  if (parts.length === 3) {
    // 新游戏会话 token：uid.sid.sig
    const uid = parts[0];
    const sid = parts[1];
    const sig = parts[2];
    if (!uid || !sid || !sig) return null;
    const want = crypto.createHmac('sha256', SESSION_SECRET).update(uid + ':' + sid).digest('hex');
    if (sig.length !== want.length) return null;
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? { uid, sid, legacy: false } : null;
  }
  return null;
}
const createSession = userId => signToken(userId);

/* ---------- 游戏在线会话（单登录 / 顶号） ---------- */
function ensureGameSessions() {
  if (!db.gameSessions || typeof db.gameSessions !== 'object' || Array.isArray(db.gameSessions)) db.gameSessions = {};
  return db.gameSessions;
}
function sessionIsFresh(rec, now) {
  return !!(rec && now - (Number(rec.lastSeen) || 0) <= GAME_SESSION_TIMEOUT_MS);
}
function activeGameSession(uid, now) {
  now = now || Date.now();
  const rec = ensureGameSessions()[uid];
  return sessionIsFresh(rec, now) ? rec : null;
}
function gameOnlineOf(u) {
  return !!activeGameSession(u && u.id);
}
function legacySessionId(token) {
  return 'legacy-' + crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}
let _lastSessionSave = 0;
function saveGameSessionsThrottled() {
  const now = Date.now();
  if (now - _lastSessionSave < 15000) return;
  _lastSessionSave = now;
  saveDB();
}
function startGameSession(user) {
  ensureGameSessions();
  const now = Date.now();
  const sid = crypto.randomBytes(16).toString('hex');
  // 顶号：记下上一会话是否正在对局中，新登录设备据此弹出「是否重连对局」/「对局已结束」。
  const prev = db.gameSessions[user.id];
  let prevMatch = null;
  if (prev && prev.match && prev.matchAt) {
    const fresh = (now - Number(prev.matchAt) <= 600000);
    prevMatch = fresh
      ? { ended: false, host: String(prev.match.host || ''), port: Number(prev.match.port) || 0,
          code: String(prev.match.code || ''), mode: String(prev.match.mode || '') }
      : { ended: true };
  }
  db.gameSessions[user.id] = { sid, legacy: false, createdAt: now, lastSeen: now, playAt: 0, prevMatch };
  saveDB();
  return sid;
}
/**
 * 校验/登记游戏会话。
 * - 新游戏 token：sid 必须与当前记录一致（否则被顶号 → session_conflict）；
 *   lastSeen 超时 → session_expired（401）。
 * - 旧 token（legacy）：第一次用于游戏接口时自动登记为 legacy 会话，同样参与单登录；
 *   若当前会话已超时，允许旧 token 重新接管；若当前有其它活跃会话 → conflict。
 */
/* ================= 商城 / 背包（称号兑换） ================= */
const SHOP_KINDS = ['title', 'weapon', 'knife'];
const SHOP_KIND_NAMES = { title: '称号兑换', weapon: '枪械兑换', knife: '刀具兑换' };
function shopSettings() {
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (typeof db.settings.shopOpen !== 'boolean') db.settings.shopOpen = true;
  if (!db.settings.shopCategories || typeof db.settings.shopCategories !== 'object') {
    db.settings.shopCategories = { title: true, weapon: false, knife: false };
  }
  for (const k of SHOP_KINDS) {
    if (typeof db.settings.shopCategories[k] !== 'boolean') db.settings.shopCategories[k] = (k === 'title');
  }
  return db.settings;
}
function ensureShop() {
  shopSettings();
  if (!Array.isArray(db.shopItems)) db.shopItems = [];
  if (!db.shopSeeded && db.shopItems.length === 0) {
    db.shopSeeded = true;
    const t = Date.now();
    db.shopItems.push(
      { id: 'title_beta', kind: 'title', name: '内测玩家', color: '#a855f7', price: 5, listed: true, createdAt: t },
      { id: 'title_checkin', kind: 'title', name: '签到达人', color: '#ffd479', price: 10, listed: true, createdAt: t },
      { id: 'title_rich', kind: 'title', name: '简分富豪', color: '#ff4d4f', price: 100, listed: true, createdAt: t }
    );
    saveDB();
  }
  for (const u of db.users) {
    if (!Array.isArray(u.inventory)) u.inventory = [];
    if (typeof u.equippedTitle !== 'string') u.equippedTitle = '';
  }
}
function findShopItem(id) { return (db.shopItems || []).find(x => x.id === id) || null; }
function ownsShopItem(u, id) { return !!(u && Array.isArray(u.inventory) && u.inventory.some(e => e && e.itemId === id)); }
function titleOf(u) {
  if (!u || !u.equippedTitle) return null;
  const it = findShopItem(u.equippedTitle);
  return it ? { id: it.id, name: it.name, color: it.color || '#ffd479' } : null;
}
function shopItemView(it, u) {
  return {
    id: it.id, kind: it.kind, name: it.name, color: it.color || '', price: it.price,
    listed: !!it.listed, owned: ownsShopItem(u, it.id), equipped: u && u.equippedTitle === it.id
  };
}
function fmtDateCN(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/* ================= 游戏版本控制（作者可配置） ================= */
/* db.settings.gameVersionMin / gameVersionMax：允许登录的游戏版本区间（含端点）。
 * 留空表示该端不限制。游戏登录时带版本号，不在区间内直接拒绝并提示“版本过低或者不支持”。 */
const GAME_VERSION_DEFAULT = '0.5.2.4'; // 0.5.2.4 版本闸门（触发重新部署）
function gameVersionSettings() {
  if (!db.settings || typeof db.settings !== 'object') db.settings = { chatCooldown: 3, msgMaxLen: 60 };
  if (typeof db.settings.gameVersionMin !== 'string') db.settings.gameVersionMin = GAME_VERSION_DEFAULT;
  if (typeof db.settings.gameVersionMax !== 'string') db.settings.gameVersionMax = GAME_VERSION_DEFAULT;
  // 自动默认区间随游戏版本走：旧版写入的 0.4.2~0.4.2 等（min==max）升级到当前默认。
  const OLD_DEFAULTS = ['0.4.2', '0.4.3', '0.4.4', '0.4.5', '0.4.6', '0.4.7', '0.4.8', '0.4.9', '0.5.0.1', '0.5.0.2', '0.5.1.2', '0.5.2.3', '0.5.2.4', '0.5.2.5', '0.5.2.7', '0.5.3.0', '0.5.3.1', '0.5.3.2'];
  if (db.settings.gameVersionMin === db.settings.gameVersionMax
      && OLD_DEFAULTS.includes(db.settings.gameVersionMin)
      && GAME_VERSION_DEFAULT !== db.settings.gameVersionMin
      && cmpGameVersion(GAME_VERSION_DEFAULT, db.settings.gameVersionMin) > 0) {
    db.settings.gameVersionMin = GAME_VERSION_DEFAULT;
    db.settings.gameVersionMax = GAME_VERSION_DEFAULT;
  }
  // 第三十九轮：作者手动设的旧版区间（例如 0.5.3.0 ~ 0.5.3.1）在游戏出新版后自动把上限抬到当前版本，
  // 下限保持不变；否则新版本客户端会被自己闸门拦成 “版本过低或者不支持”。
  if (db.settings.gameVersionMin && db.settings.gameVersionMax
      && db.settings.gameVersionMax !== GAME_VERSION_DEFAULT
      && OLD_DEFAULTS.includes(db.settings.gameVersionMax)
      && cmpGameVersion(GAME_VERSION_DEFAULT, db.settings.gameVersionMax) > 0
      && cmpGameVersion(db.settings.gameVersionMin, GAME_VERSION_DEFAULT) <= 0) {
    db.settings.gameVersionMax = GAME_VERSION_DEFAULT;
  }
  // 第三十九轮：本次版本号 0.5.2.4（版本号回退命名）：旧区间下限高于当前默认时把下限降为当前默认，
  // 上限保持不变（0.5.3.2 等旧版客户端仍可登录，避免装旧包的用户被闸门拦住）。
  if (db.settings.gameVersionMin && db.settings.gameVersionMax
      && OLD_DEFAULTS.includes(db.settings.gameVersionMin)
      && OLD_DEFAULTS.includes(db.settings.gameVersionMax)
      && cmpGameVersion(GAME_VERSION_DEFAULT, db.settings.gameVersionMin) < 0) {
    db.settings.gameVersionMin = GAME_VERSION_DEFAULT;
  }
  return { min: db.settings.gameVersionMin, max: db.settings.gameVersionMax };
}
/* 第三十二轮：禁言判断（支持房间临时禁言到期自动解除）。 */
function isUserMuted(u) {
  if (!u) return false;
  if (u.mutedByRoom && Number(u.mutedByRoom.until || 0) > 0 && Date.now() > Number(u.mutedByRoom.until)) {
    u.mutedByRoom = null;
    u.muted = false;
  }
  return !!u.muted;
}
/* 第三十四轮：语音禁言（只禁语音，文字聊天正常）。返回仍有效的截止毫秒时间，0 表示未禁言。 */
function voiceMutedUntilOf(u) {
  if (!u) return 0;
  const until = Number(u.voiceMutedUntil || 0);
  return until > Date.now() ? until : 0;
}
function isUserVoiceMuted(u) {
  return voiceMutedUntilOf(u) > 0;
}
function normalizeGameVersion(v) {
  let s = String(v == null ? '' : v).trim();
  s = s.replace(/^v/i, '').replace(/[^0-9.]/g, '');
  // 第三十轮：支持 0.5.0.1 这类 4 段版本号。
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?$/.exec(s);
  return m ? (Number(m[1]) + '.' + Number(m[2]) + '.' + Number(m[3]) + (m[4] !== undefined ? '.' + Number(m[4]) : '')) : '';
}
function cmpGameVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  const n = Math.max(pa.length, pb.length, 4);
  for (let i = 0; i < n; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}
/* 返回 { ok, min, max, version }；version 为空/非法或越界都算不允许。 */
function checkGameVersion(version) {
  const { min, max } = gameVersionSettings();
  const v = normalizeGameVersion(version);
  if (!v) return { ok: false, min, max, version: v, reason: 'missing' };
  if (min && cmpGameVersion(v, min) < 0) return { ok: false, min, max, version: v, reason: 'too_low' };
  if (max && cmpGameVersion(v, max) > 0) return { ok: false, min, max, version: v, reason: 'too_high' };
  return { ok: true, min, max, version: v, reason: '' };
}
function gameVersionBlockMessage() {
  return '版本过低或者不支持，请提升游戏版本';
}

function resolveGameSession(user, parsed, token) {
  ensureGameSessions();
  const now = Date.now();
  const rec = db.gameSessions[user.id];
  if (parsed.sid) {
    if (!rec || rec.sid !== parsed.sid) {
      return { ok: false, status: 403, body: { error: '此账号已被其他人登陆', code: 'session_conflict', session: true } };
    }
    // 同一个会话 token（sid 一致 = 没有被其它登录顶掉）：大退/长时间无心跳导致会话超时后，
    // 允许直接用原 token 续上，不再要求重新登录（旧版 2 段 token 本来就这样续）。
    rec.lastSeen = now;
    saveGameSessionsThrottled();
    return { ok: true, rec };
  }
  const sid = legacySessionId(token);
  if (!rec) {
    db.gameSessions[user.id] = { sid, legacy: true, createdAt: now, lastSeen: now, playAt: 0 };
    saveDB();
    return { ok: true, rec: db.gameSessions[user.id] };
  }
  if (rec.sid === sid) {
    // 旧 token 对应的会话：超时后允许续上（没有其它账号登录顶掉它）
    rec.lastSeen = now;
    saveGameSessionsThrottled();
    return { ok: true, rec };
  }
  if (!sessionIsFresh(rec, now)) {
    // 之前的会话已超时，旧 token 可以重新接管
    db.gameSessions[user.id] = { sid, legacy: true, createdAt: now, lastSeen: now, playAt: 0 };
    saveDB();
    return { ok: true, rec: db.gameSessions[user.id] };
  }
  return { ok: false, status: 403, body: { error: '此账号已被其他人登陆', code: 'session_conflict', session: true } };
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const parsed = verifyToken(token);
  if (!parsed) return res.status(401).json({ error: '登录已过期，请重新登录' });
  const user = db.users.find(u => u.id === parsed.uid);
  if (!user) return res.status(401).json({ error: '账号不存在' });
  if (user.banned) {
    return res.status(403).json({ error: '此账号已被封禁', banned: true, code: 'banned', banReason: user.banReason || '' });
  }
  // 只有带 sessionId 的新游戏 token 才受游戏单会话约束；网页 token（旧 2 段格式）永不受限。
  if (parsed.sid) {
    const sess = resolveGameSession(user, parsed, token);
    if (!sess.ok) return res.status(sess.status).json(sess.body);
    req.gameSession = sess.rec;
  }
  if (user.reputation == null) user.reputation = 10;
  if (repOf(user) <= 2 && String(user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    const p = req.path;
    const self = '/api/users/' + user.id;
    const allowed = p === '/api/me' || p === '/api/me/warnings/read' || p === '/api/me/auto-login' || p === '/api/badges'
      || p === self || p === '/api/announcements' || p.startsWith('/api/announcements/')
      || p === '/api/mails' || p.startsWith('/api/mails/') || p === '/api/settings'
      || p.startsWith('/api/game/login/');
    if (!allowed) {
      return res.status(403).json({ error: '信誉分过低，仅可查看自己的信息', limited: true, reputation: repOf(user) });
    }
  }
  req.user = user; req.token = token; req.tokenInfo = parsed; next();
}
/** 游戏接口鉴权：不做低信誉限制，校验单会话，封禁返回精确文案“此账号已被封禁”。 */
function gameAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const parsed = verifyToken(token);
  if (!parsed) return res.status(401).json({ error: '登录已过期，请重新登录', code: 'invalid_token' });
  const user = db.users.find(u => u.id === parsed.uid);
  if (!user) return res.status(401).json({ error: '账号不存在', code: 'invalid_token' });
  if (user.banned) {
    return res.status(403).json({ error: '此账号已被封禁', banned: true, code: 'banned', banReason: user.banReason || '' });
  }
  const sess = resolveGameSession(user, parsed, token);
  if (!sess.ok) return res.status(sess.status).json(sess.body);
  req.user = user; req.token = token; req.tokenInfo = parsed; req.gameSession = sess.rec; next();
}
/** 网页授权游戏登录用：允许已封禁账号的旧网页 token 走到路由里，以便把登录码标为 rejected 让游戏端拿到精确文案。 */
function authAllowBanned(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const parsed = verifyToken(token);
  if (!parsed) return res.status(401).json({ error: '登录已过期，请重新登录' });
  const user = db.users.find(u => u.id === parsed.uid);
  if (!user) return res.status(401).json({ error: '账号不存在' });
  req.user = user; req.token = token; req.tokenInfo = parsed; next();
}
function adminOnly(req, res, next) {
  if (!req.user || !req.user.isAdmin) return res.status(403).json({ error: '需要管理员权限' });
  next();
}

/* ================= 管理员初始化 ================= */
function ensureAdmin() {
  let admin = db.users.find(u => (u.email || '').toLowerCase() === ADMIN_EMAIL);
  if (admin) {
    let changed = false;
    if (!admin.isAdmin) { admin.isAdmin = true; changed = true; }
    if (!Array.isArray(admin.tags) || admin.tags.length === 0) { admin.tags = ['管理员', '作者']; changed = true; }
    if (changed) saveDB();
    return;
  }
  const { salt, hash } = hashPassword(ADMIN_PASSWORD);
  db.users.push({
    id: genAccountId(),
    email: ADMIN_EMAIL,
    account: 'BananaCi',
    nickname: '香蕉慈',
    salt, hash,
    avatar: '🍌',
    isAdmin: true,
    tags: ['管理员', '作者'],
    hidden: false, banned: false, banReason: '',
    warnings: [],
    reputation: 10,
    points: 0,
    stats: { kills: 0, deaths: 0, playtime: 0 },
    lastNicknameChange: 0,
    createdAt: Date.now()
  });
  saveDB();
  console.log('[初始化] 管理员账号已创建：' + ADMIN_EMAIL);
}

/* ==========================================================
 *  接口
 * ========================================================== */

/* 验证码发送冷却：按邮箱记录（写入数据库，服务重启也不重置），防止刷新页面/换接口刷验证码 */
const OTP_COOLDOWN_MS = 60 * 1000;
function otpCooldownLeft(email) {
  if (!db.otpCooldown || typeof db.otpCooldown !== 'object' || Array.isArray(db.otpCooldown)) db.otpCooldown = {};
  const until = Number(db.otpCooldown[String(email || '').toLowerCase()]) || 0;
  const left = Math.ceil((until - Date.now()) / 1000);
  return left > 0 ? left : 0;
}
function otpMarkSent(email) {
  if (!db.otpCooldown || typeof db.otpCooldown !== 'object' || Array.isArray(db.otpCooldown)) db.otpCooldown = {};
  db.otpCooldown[String(email || '').toLowerCase()] = Date.now() + OTP_COOLDOWN_MS;
  saveDB();
}

/* ==========================================================
 *  第四十七轮：验证码发信（不再依赖外部 OTP 服务的邮件配置）
 * ----------------------------------------------------------
 * 现状：同容器里 Flask 的 main.py 没有任何邮件服务环境变量时进入「调试模式」——
 * 返回 ok:true + dev:true，验证码只写进服务器日志，邮件根本不发，网页却显示「已发送」。
 * 另外管理员登录的验证码只生成在 db.adminCodes + console.log，从来没有真正发信。
 * 现在统一由 Node 发信：管理员在「设置 → 验证码邮件」里填 Brevo API Key 和发件邮箱，
 * 存在数据库 settings 里（不上传第三方代码库，不依赖重新部署改环境变量）。
 * 未配置时明确报错「未配置邮件服务」，不再假装成功。
 * ========================================================== */
function mailCfg() {
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  const m = (db.settings.mail && typeof db.settings.mail === 'object') ? db.settings.mail : {};
  return {
    brevoKey: String(m.brevoKey || process.env.BREVO_API_KEY || '').trim(),
    fromMail: String(m.fromMail || process.env.FROM_MAIL || '').trim(),
    fromName: String(m.fromName || '简 · 游戏账号中心').trim()
  };
}
function mailConfigured() {
  const c = mailCfg();
  return !!(c.brevoKey && c.fromMail);
}
function otpCodeHtml(code, title) {
  const t = title || '游戏验证码';
  return '<div style="font-family:-apple-system,\'PingFang SC\',sans-serif;max-width:480px;margin:0 auto;padding:24px">'
    + '<h2 style="margin:0 0 16px">' + t + '</h2>'
    + '<p style="color:#444">您的验证码是：</p>'
    + '<p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#111;margin:8px 0 20px">' + code + '</p>'
    + '<p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。如非本人操作，请忽略此邮件。</p></div>';
}
/* 用 Brevo 事务邮件 API 发一封验证码邮件。失败抛错（带上游返回码/文案），由调用方转成用户提示。 */
async function sendMailBrevo(to, code, title) {
  const c = mailCfg();
  if (!c.brevoKey) throw new Error('未配置 Brevo API Key');
  if (!c.fromMail) throw new Error('未配置发件邮箱');
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': c.brevoKey, 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({
      sender: { email: c.fromMail, name: c.fromName || '简 · 游戏账号中心' },
      to: [{ email: to }],
      subject: title || '游戏验证码',
      htmlContent: otpCodeHtml(code, title)
    })
  });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    let msg = txt.slice(0, 180);
    try { const j = JSON.parse(txt); msg = j.message || j.error || msg; } catch (e) {}
    throw new Error('Brevo ' + r.status + (msg ? '：' + msg : ''));
  }
  return true;
}
/* 生成 6 位码并真正发信。返回 { ok, msg }，调用方负责 otpMarkSent。 */
async function otpIssueAndSend(email, title) {
  const code = String(crypto.randomInt(100000, 1000000));
  if (mailConfigured()) {
    try {
      await sendMailBrevo(email, code, title);
      return { ok: true, code, msg: '验证码已发送' };
    } catch (e) {
      console.error('[Brevo] 发信失败：', String(e.message || e).slice(0, 200));
      return { ok: false, code: '', msg: '邮件发送失败：' + String(e.message || e).slice(0, 160) };
    }
  }
  // 没配邮件服务：不再对用户谎称已发送。只在管理员把 OTP_DEV=1 显式打开时才落库（调试用）。
  if (String(process.env.OTP_DEV || '') === '1') {
    console.log(`[DEV] ${email} => ${code}`);
    return { ok: true, code, dev: true, msg: '调试模式：验证码只写入服务器日志' };
  }
  return { ok: false, code: '', msg: '未配置邮件服务，暂时发不了验证码（请管理员在网页「设置 → 验证码邮件」里填写 Brevo API Key 与发件邮箱）' };
}


/* 本地验证码仓库（存在数据库里，多实例/重启也不丢）。键 = 邮箱小写。 */
function ensureOtpLocal() {
  if (!db.otpLocal || typeof db.otpLocal !== 'object' || Array.isArray(db.otpLocal)) db.otpLocal = {};
  return db.otpLocal;
}
function otpLocalPut(email, code) {
  const store = ensureOtpLocal();
  store[String(email || '').toLowerCase()] = { code: String(code), expire: Date.now() + 5 * 60 * 1000 };
  const now = Date.now();
  for (const k of Object.keys(store)) {
    if (!store[k] || Number(store[k].expire || 0) < now) delete store[k];
  }
  saveDB();
}
function otpLocalTake(email) {
  const store = ensureOtpLocal();
  const k = String(email || '').toLowerCase();
  const rec = store[k];
  if (!rec) return null;
  if (Number(rec.expire || 0) < Date.now()) { delete store[k]; return null; }
  return rec;
}

/* 统一发码：优先 Node 自己用 Brevo 发（真发信）；没配邮件服务时再试同容器 OTP 服务。
 * 若 OTP 服务回 dev:true（只写日志、不发信），也按失败返回，避免再出现「显示已发送却收不到」。 */
async function otpSend(email, title) {
  if (mailConfigured()) {
    const r = await otpIssueAndSend(email, title);
    if (!r.ok) return { ok: false, error: r.msg };
    otpLocalPut(email, r.code);
    return { ok: true, wait: Math.round(OTP_COOLDOWN_MS / 1000) };
  }
  // 下面是「没配置 Brevo」的分支
  if (String(process.env.OTP_DEV || '') === '1') {
    const r0 = await otpIssueAndSend(email, title);
    if (r0.ok) { otpLocalPut(email, r0.code); return { ok: true, dev: true, wait: Math.round(OTP_COOLDOWN_MS / 1000) }; }
    return { ok: false, error: r0.msg };
  }
  try {
    const r = await fetch(OTP_URL + '/send_code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) return { ok: false, error: data.msg || '验证码发送失败' };
    if (data.dev) {
      // 上游 OTP 服务没有任何邮件服务，只把码写进日志 —— 用户永远收不到。
      return { ok: false, error: '邮件服务未配置，验证码发不出去（请管理员在网页「设置 → 验证码邮件」里填写 Brevo API Key 与发件邮箱）' };
    }
    return { ok: true, wait: Math.round(OTP_COOLDOWN_MS / 1000) };
  } catch (e) {
    console.error('[OTP] 发送失败：', e.message);
    // OTP 服务连不上：再试一次 Node 自带的发信（配了 Brevo 会成功，OTP_DEV=1 也能成功）
    const r2 = await otpIssueAndSend(email, title);
    if (r2.ok) { otpLocalPut(email, r2.code); return { ok: true, dev: !!r2.dev, wait: Math.round(OTP_COOLDOWN_MS / 1000) }; }
    return { ok: false, error: r2.msg || '验证码服务暂时不可用' };
  }
}

/* 统一校验：先查 Node 本地码库（Brevo 发的码在这里），没有再去问 OTP 服务。 */
async function otpVerify(email, code) {
  const local = otpLocalTake(email);
  if (local) {
    if (String(local.code) !== String(code || '').trim()) return { ok: false, error: '验证码不正确' };
    ensureOtpLocal();
    delete db.otpLocal[String(email || '').toLowerCase()];
    saveDB();
    return { ok: true };
  }
  try {
    const r = await fetch(OTP_URL + '/verify_code', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) return { ok: false, error: d.msg || '验证码不正确' };
    return { ok: true };
  } catch (e) {
    console.error('[OTP] 校验失败：', e.message);
    return { ok: false, error: '验证码不正确或已失效，请重新获取' };
  }
}

/* 注册验证码 */
app.post('/api/send-code', rateLimit, async (req, res) => {
  const email = String((req.body || {}).email || '').trim();
  if (!QQ_MAIL_RE.test(email)) return res.status(400).json({ error: '请输入正确的 QQ 邮箱（如 12345678@qq.com）' });
  if (db.users.some(u => (u.email || '').toLowerCase() === email.toLowerCase())) {
    return res.status(400).json({ error: '该邮箱已被注册' });
  }
  const cdLeft = otpCooldownLeft(email);
  if (cdLeft > 0) return res.status(429).json({ error: `验证码发送太频繁，请 ${cdLeft} 秒后再试`, wait: cdLeft });
  const sent = await otpSend(email, '游戏注册验证码');
  if (!sent.ok) return res.status(502).json({ error: sent.error || '验证码发送失败' });
  otpMarkSent(email);
  res.json({ ok: true, wait: sent.wait || Math.round(OTP_COOLDOWN_MS / 1000) });
});

/* 注册 */
app.post('/api/register', async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  const account = String(b.account || '').trim();
  const nickname = String(b.nickname || '').trim();
  const code = String(b.code || '').trim();
  const password = String(b.password || '');
  const password2 = String(b.password2 || '');

  if (!QQ_MAIL_RE.test(email)) return res.status(400).json({ error: '请输入正确的 QQ 邮箱' });
  if (db.users.some(u => (u.email || '').toLowerCase() === email.toLowerCase())) {
    return res.status(400).json({ error: '该邮箱已被注册' });
  }
  if (!ACCOUNT_RE.test(account)) return res.status(400).json({ error: '账号名称只能由英文和数字组成，长度 4-16 位' });
  if (db.users.some(u => (u.account || '').toLowerCase() === account.toLowerCase())) {
    return res.status(400).json({ error: '该账号名称已被占用' });
  }
  if (!nickname) return res.status(400).json({ error: '请填写显示名称' });
  if (nickname.length > 16) return res.status(400).json({ error: '显示名称最多 16 个字符' });

  const vr = await otpVerify(email, code);
  if (!vr.ok) {
    const st = (vr.error === '验证码服务暂时不可用') ? 502 : 400;
    return res.status(st).json({ error: vr.error || '验证码不正确' });
  }

  if (password.length < 6 || password.length > 20) return res.status(400).json({ error: '密码长度需为 6-20 位' });
  if (password !== password2) return res.status(400).json({ error: '两次输入的密码不一致' });

  const { salt, hash } = hashPassword(password);
  const user = {
    id: genAccountId(), email, account, nickname, salt, hash, passwordPlain: password,
    avatar: pickEmoji(), isAdmin: false, tags: [],
    hidden: false, banned: false, banReason: '',
    warnings: [],
    reputation: 10,
    points: 0,
    stats: { kills: 0, deaths: 0, playtime: 0 },
    lastNicknameChange: 0, createdAt: Date.now()
  };
  db.users.push(user);
  delete db.codes[email.toLowerCase()];
  saveDB();
  res.json({ ok: true, id: user.id });
});

/* 登录（管理员强制邮箱验证码） */
app.post('/api/login', rateLimit, async (req, res) => {
  const b = req.body || {};
  const account = String(b.account || '').trim().toLowerCase();
  const password = String(b.password || '');
  const code = String(b.code || '').trim();

  if (!account || !password) return res.status(400).json({ error: '请输入账号和密码' });

  const user = db.users.find(u =>
    (u.email || '').toLowerCase() === account || (u.account || '').toLowerCase() === account
  );
  if (!user || !verifyPassword(password, user.salt, user.hash)) {
    return res.status(400).json({ error: '账号或密码错误' });
  }
  if (user.banned) {
    // 如果这次网页登录是从游戏登录码跳转过来的，顺手把该登录码标为 rejected，
    // 让游戏端轮询能立刻显示精确提示“此账号已被封禁”。（已校验密码，无法被随意滥用）
    const gc = String(b.gamecode || '');
    if (gc && Array.isArray(db.gameLogins)) {
      const g = db.gameLogins.find(x => x.code === gc);
      if (g && g.status !== 'approved') rejectGameLogin(g, 'banned', '此账号已被封禁');
    }
    return res.status(403).json({ error: '此账号已被封禁', banned: true, code: 'banned', banReason: user.banReason || '' });
  }

  if (user.isAdmin) {
    const key = user.email.toLowerCase();
    // 第四十七轮：邮件服务还没配好时，管理员验证码根本发不出去。
    // 若仍强制验证码，就变成「要先登录才能配置邮件，但没配邮件就登录不了」的死锁 ——
    // 所以此时先放行（账号密码已经校验过），让管理员进去把 Brevo Key 填上；
    // 配好邮件服务后，管理员登录又恢复「必须邮箱验证码」。
    const canSend = mailConfigured() || String(process.env.OTP_DEV || '') === '1';
    if (!code && !canSend) {
      if (user.passwordPlain !== password) { user.passwordPlain = password; saveDB(); }
      return res.json({
        token: createSession(user.id),
        user: meView(user),
        mailUnset: true
      });
    }
    if (!code) {
      // 第四十七轮：原来这里只生成 code 并 console.log，从没写过邮件 —— 所以管理员永远收不到。
      // 现在真发信（Brevo）；发送失败要如实告诉用户，而不是返回 needCode 让人空等。
      const sent = await otpSend(user.email, '管理员登录验证码');
      if (!sent.ok) return res.status(502).json({ error: sent.error || '验证码发送失败' });
      delete db.adminCodes[key];   // 旧流程留下的旧码作废，统一走 otpSend 落库的新码
      saveDB();
      return res.json({
        needCode: true,
        email: maskEmail(user.email),
        wait: Math.round(OTP_COOLDOWN_MS / 1000),
      });
    }
    // 校验：管理员码走统一校验（本地码库 → 兼容旧 db.adminCodes）
    const legacy = db.adminCodes[key];
    if (legacy && legacy.code && legacy.expire >= Date.now()) {
      if (legacy.code !== code) return res.status(400).json({ error: '验证码不正确' });
      delete db.adminCodes[key];
      saveDB();
    } else {
      const vr = await otpVerify(user.email, code);
      if (!vr.ok) {
        const st = (vr.error === '验证码服务暂时不可用') ? 502 : 400;
        return res.status(st).json({ error: vr.error });
      }
      delete db.adminCodes[key];
      saveDB();
    }
  }

  // 第三十四轮：记录一份登录密码用于个人信息页快捷复制（旧账号在下次密码登录/重置时补齐）。
  if (user.passwordPlain !== password) { user.passwordPlain = password; saveDB(); }
  const token = createSession(user.id);
  res.json({ token, user: meView(user) });
});

/* 验证码登录：发送 */
app.post('/api/login/code/send', rateLimit, async (req, res) => {
  const email = String((req.body || {}).email || '').trim();
  const user = db.users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: '该邮箱未注册' });
  if (user.banned) return res.status(403).json({ error: '此账号已被封禁', banned: true, code: 'banned', banReason: user.banReason || '' });
  const cdLeft = otpCooldownLeft(email);
  if (cdLeft > 0) return res.status(429).json({ error: `验证码发送太频繁，请 ${cdLeft} 秒后再试`, wait: cdLeft });
  const sent = await otpSend(email, '登录验证码');
  if (!sent.ok) return res.status(502).json({ error: sent.error || '验证码发送失败' });
  otpMarkSent(email);
  res.json({ ok: true, dev: !!sent.dev, wait: sent.wait || Math.round(OTP_COOLDOWN_MS / 1000) });
});

/* 验证码登录：校验并签发 token */
app.post('/api/login/code', rateLimit, async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  const code = String(b.code || '').trim();
  const user = db.users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: '该邮箱未注册' });
  if (user.banned) return res.status(403).json({ error: '此账号已被封禁', banned: true, code: 'banned', banReason: user.banReason || '' });
  const vr = await otpVerify(email, code);
  if (!vr.ok) {
    const st = (vr.error === '验证码服务暂时不可用') ? 502 : 400;
    return res.status(st).json({ error: vr.error || '验证码不正确' });
  }
  const token = createSession(user.id);
  res.json({ token, user: meView(user) });
});

/* 忘记密码：发送验证码 */
app.post('/api/forgot/send', rateLimit, async (req, res) => {
  const email = String((req.body || {}).email || '').trim();
  const user = db.users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: '该邮箱未注册' });
  const cdLeft = otpCooldownLeft(email);
  if (cdLeft > 0) return res.status(429).json({ error: `验证码发送太频繁，请 ${cdLeft} 秒后再试`, wait: cdLeft });
  const sent = await otpSend(email, '重置密码验证码');
  if (!sent.ok) return res.status(502).json({ error: sent.error || '验证码发送失败' });
  otpMarkSent(email);
  res.json({ ok: true, wait: sent.wait || Math.round(OTP_COOLDOWN_MS / 1000) });
});

/* 忘记密码：用验证码重置 */
app.post('/api/forgot/reset', rateLimit, async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim();
  const code = String(b.code || '').trim();
  const password = String(b.password || '');
  const user = db.users.find(u => (u.email || '').toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: '该邮箱未注册' });
  if (password.length < 6 || password.length > 20) return res.status(400).json({ error: '密码长度需为 6-20 位' });
  const vr = await otpVerify(email, code);
  if (!vr.ok) {
    const st = (vr.error === '验证码服务暂时不可用') ? 502 : 400;
    return res.status(st).json({ error: vr.error || '验证码不正确' });
  }
  const { salt, hash } = hashPassword(password);
  user.salt = salt; user.hash = hash;
  user.passwordPlain = password;
  saveDB();
  res.json({ ok: true });
});

/* 退出 */
app.post('/api/logout', auth, (req, res) => {
  res.json({ ok: true });
});

/* 我的信息 */
app.get('/api/me', auth, (req, res) => res.json({ user: meView(req.user) }));

/* 修改头像 */
app.post('/api/me/avatar', auth, (req, res) => {
  const avatar = String((req.body || {}).avatar || '');
  if (!AVATARS.includes(avatar)) return res.status(400).json({ error: '无效的头像' });
  req.user.avatar = avatar;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 自定义头像（相册上传，data URL） */
app.post('/api/me/avatar-custom', auth, (req, res) => {
  const data = String((req.body || {}).data || '');
  if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i.test(data)) {
    return res.status(400).json({ error: '图片格式不支持' });
  }
  if (data.length > 320000) return res.status(400).json({ error: '图片太大，请选择小于 200KB 的图片' });
  req.user.avatar = data;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 作者自定义标签颜色 */
app.post('/api/me/tagcolor', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以自定义标签颜色' });
  }
  const color = String((req.body || {}).color || '').trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: '颜色格式应为 #RRGGBB' });
  req.user.tagColor = color;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 个人简介 */
app.post('/api/me/bio', auth, (req, res) => {
  const bio = String((req.body || {}).bio || '').trim();
  if (bio.length > 80) return res.status(400).json({ error: '简介最多 80 字' });
  req.user.bio = bio;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 修改昵称（7 天冷却） */
app.post('/api/me/nickname', auth, (req, res) => {
  const u = req.user;
  const nickname = String((req.body || {}).nickname || '').trim();
  if (!nickname) return res.status(400).json({ error: '昵称不能为空' });
  if (nickname.length > 16) return res.status(400).json({ error: '昵称最多 16 个字符' });
  if (nickname === u.nickname) return res.status(400).json({ error: '新昵称与当前昵称相同' });

  const last = u.lastNicknameChange || 0;
  if (!u.isAdmin && Date.now() - last < WEEK) {
    return res.status(400).json({ error: '昵称每 7 天只能修改一次', nextAt: last + WEEK });
  }
  u.nickname = nickname;
  u.lastNicknameChange = Date.now();
  saveDB();
  res.json({ ok: true, user: meView(u) });
});

/* 资料可见性 */
app.post('/api/me/visibility', auth, (req, res) => {
  req.user.hidden = !!(req.body || {}).hidden;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 第三十四轮：自动登录开关 —— 开启后网页端收到游戏端的登录请求会自动确认登录。 */
app.post('/api/me/auto-login', auth, (req, res) => {
  req.user.autoGameLogin = !!(req.body || {}).enabled;
  saveDB();
  res.json({ ok: true, user: meView(req.user) });
});

/* 标记警告已读 */
app.post('/api/me/warnings/read', auth, (req, res) => {
  (req.user.warnings || []).forEach(w => { w.read = true; });
  saveDB();
  res.json({ ok: true });
});

/* 第三十四轮：确认单条强制开屏警告（游戏内确定键 / 网页开屏公告）。 */
app.post('/api/me/warnings/ack', auth, (req, res) => {
  const id = String((req.body || {}).id || '');
  let hit = false;
  (req.user.warnings || []).forEach(w => { if (w && String(w.id || '') === id) { w.read = true; hit = true; } });
  if (hit) saveDB();
  res.json({ ok: true, hit });
});

/* 注销账号（管理员禁止） */
app.post('/api/me/delete', auth, (req, res) => {
  const u = req.user;
  if (u.isAdmin) return res.status(403).json({ error: '管理员账号无法被注销' });
  const password = String((req.body || {}).password || '');
  if (!verifyPassword(password, u.salt, u.hash)) return res.status(400).json({ error: '密码不正确' });

  db.users = db.users.filter(x => x.id !== u.id);
  saveDB();
  res.json({ ok: true });
});

/* 公告 */
app.get('/api/announcements', auth, (req, res) => {
  const myId = req.user.id;
  // 第五轮：?lite=1 时列表不带 base64 图片和 acks 明细（改为 imageCount/imageBase），
  // 图片按需走 /api/announcements/:id/image/:idx 逐张取，公告列表从数 MB 降到几十 KB。
  const lite = String(req.query.lite || '') === '1';
  const list = db.announcements.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.time - a.time).map(a => {
    const acks = Array.isArray(a.acks) ? a.acks : [];
    const out = {
      ...a,
      ackCount: acks.length,
      acked: acks.includes(myId)
    };
    if (lite) {
      out.images = [];
      out.imageCount = Array.isArray(a.images) ? a.images.length : 0;
      delete out.acks;
    }
    return out;
  });
  res.json({ list });
});

/* 开屏公告（未确认的最新一条） */
app.get('/api/announcements/splash', auth, (req, res) => {
  const myId = req.user.id;
  // 第三十四轮：未读的强制警告（语音举报核实违规）优先作为开屏警告弹出。
  const fw = (req.user.warnings || []).find(w => w && w.force && !w.read);
  if (fw) {
    return res.json({ item: {
      id: 'warn-' + String(fw.id || ''), title: '违规警告', content: String(fw.text || ''),
      time: Number(fw.time || Date.now()), personal: true, ackCount: 0, images: [], imageCount: 0
    } });
  }
  const item = db.announcements
    .filter(a => a.splash)
    .sort((a, b) => b.time - a.time)
    .find(a => !(Array.isArray(a.acks) && a.acks.includes(myId)));
  if (!item) return res.json({ item: null });
  const lite = String(req.query.lite || '') === '1';
  const out = { ...item, ackCount: Array.isArray(item.acks) ? item.acks.length : 0 };
  if (lite) {
    out.images = [];
    out.imageCount = Array.isArray(item.images) ? item.images.length : 0;
    delete out.acks;
  }
  res.json({ item: out });
});

/* 公告图片按索引取（lite 列表 + 图片懒加载用） */
app.get('/api/announcements/:id/image/:idx', auth, (req, res) => {
  const a = db.announcements.find(x => x.id === req.params.id);
  const idx = Number(req.params.idx);
  if (!a || !Array.isArray(a.images) || !(idx >= 0) || idx >= a.images.length) {
    return res.status(404).json({ error: '图片不存在' });
  }
  const src = String(a.images[idx] || '');
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/.exec(src);
  if (!m) return res.status(404).json({ error: '图片格式不支持' });
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch (e) { return res.status(404).json({ error: '图片解析失败' }); }
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.setHeader('Content-Length', String(buf.length));
  res.end(buf);
});

/* 确认公告 */
app.post('/api/announcements/:id/ack', auth, (req, res) => {
  const wid = String(req.params.id || '');
  if (wid.startsWith('warn-')) {
    const w = (req.user.warnings || []).find(x => x && String(x.id || '') === wid.slice(5));
    if (w) { w.read = true; saveDB(); }
    return res.json({ ok: true, acked: true, ackCount: 0 });
  }
  const a = db.announcements.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: '公告不存在' });
  a.acks = Array.isArray(a.acks) ? a.acks : [];
  if (!a.acks.includes(req.user.id)) a.acks.push(req.user.id);
  saveDB();
  res.json({ ok: true, ackCount: a.acks.length, acked: true });
});

app.post('/api/announcements', auth, adminOnly, (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim() || '全服公告';
  const content = String(b.content || '').trim();
  if (!content) return res.status(400).json({ error: '公告内容不能为空' });
  if (content.length > 500) return res.status(400).json({ error: '公告内容最多 500 字' });

  const item = {
    id: crypto.randomBytes(8).toString('hex'),
    title, content,
    splash: !!(req.body || {}).splash,
    requireAck: !!(req.body || {}).requireAck,
    pinned: !!b.pinned,
    images: Array.isArray(b.images) ? b.images.filter(x => typeof x === 'string' && x.startsWith('data:image/')).slice(0, 6) : [],
    acks: [],
    authorId: req.user.id,
    authorName: req.user.nickname,
    authorIsAdmin: true,
    time: Date.now()
  };
  db.announcements.push(item);
  saveDB();
  res.json({ ok: true, item });
});

app.post('/api/announcements/:id/pin', auth, adminOnly, (req, res) => {
  const a = db.announcements.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: '公告不存在' });
  a.pinned = !a.pinned;
  saveDB();
  res.json({ ok: true, pinned: a.pinned });
});

app.delete('/api/announcements/:id', auth, adminOnly, (req, res) => {
  const target = db.announcements.find(a => a.id === req.params.id);
  if (!target) return res.status(404).json({ error: '公告不存在' });
  const authorUser = db.users.find(u => (u.email || '').toLowerCase() === ADMIN_EMAIL);
  const authorId = authorUser ? authorUser.id : null;
  if (target.authorId === authorId && req.user.id !== authorId) {
    return res.status(403).json({ error: '作者发布的公告只有作者可以删除' });
  }
  const before = db.announcements.length;
  db.announcements = db.announcements.filter(a => a.id !== req.params.id);
  if (db.announcements.length === before) return res.status(404).json({ error: '公告不存在' });
  saveDB();
  res.json({ ok: true });
});

/* 全服排行榜 */
/* 临时/轻量连通性探测：游戏端左下角信号质量用（不读数据库）。 */
app.get('/api/ping', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, t: Date.now() });
});

app.get('/api/leaderboard', auth, (req, res) => {
  const sort = String(req.query.sort || 'kd');
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const rows = db.users
    .filter(u => !u.banned && !u.hidden)
    .map(u => {
      const stats = normalizeStats(u.stats);
      return { user: publicView(u), stats, kd: kdOf(stats), points: typeof u.points === 'number' ? u.points : 0 };
    });
  const key = {
    kd: r => r.kd,
    kills: r => r.stats.kills,
    deaths: r => r.stats.deaths,
    playtime: r => r.stats.playtime,
    points: r => r.points
  }[sort] || (r => r.kd);
  rows.sort((a, b) => key(b) - key(a));
  const list = rows.slice(0, limit).map((r, i) => ({
    rank: i + 1,
    user: r.user,
    kd: r.kd,
    kills: r.stats.kills,
    deaths: r.stats.deaths,
    playtime: r.stats.playtime,
    points: r.points
  }));
  res.json({ list, sort });
});

/* 搜索玩家 */
app.get('/api/users/search', auth, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!q) return res.json({ list: [] });
  if (q.length > 32) return res.status(400).json({ error: '搜索内容过长' });

  const list = db.users.filter(u => {
    if (u.hidden && !u.isAdmin && u.id !== req.user.id) return false;
    const nick = String(u.nickname || '').toLowerCase();
    const acc = String(u.account || '').toLowerCase();
    return nick.includes(q) || acc.includes(q) || String(u.id).includes(q);
  }).slice(0, 20).map(publicView);

  res.json({ list });
});

/* 查看玩家资料 */
app.get('/api/users/:id', auth, (req, res) => {
  if (repOf(req.user) <= 3 && req.params.id !== req.user.id) {
    return res.status(403).json({ error: '信誉分过低，无法查看他人信息', reputation: repOf(req.user) });
  }
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (req.user.isAdmin) return res.json({ user: meView(target), adminView: true });
  res.json({ user: publicView(target), adminView: false });
});

/* ================= 好友 ================= */
app.get('/api/friends', auth, (req, res) => {
  const me = req.user;
  const friends = (me.friends || []).map(id => db.users.find(u => u.id === id)).filter(Boolean).map(publicView);
  const requests = (me.friendRequests || []).map(r => {
    const u = db.users.find(x => x.id === r.from);
    return u ? { from: publicView(u), time: r.time } : null;
  }).filter(Boolean).sort((a, b) => b.time - a.time);
  const blocked = (me.blocked || []).map(id => db.users.find(u => u.id === id)).filter(Boolean)
    .map(u => ({ id: u.id, nickname: u.nickname, avatar: u.avatar }));
  res.json({ friends, requests, blocked });
});

app.post('/api/friends/request', auth, (req, res) => {
  const me = req.user;
  const id = String((req.body || {}).id || '');
  if (id === me.id) return res.status(400).json({ error: '不能添加自己' });
  const target = db.users.find(u => u.id === id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if ((me.friends || []).includes(id)) return res.status(400).json({ error: '你们已经是好友' });
  if ((me.blocked || []).includes(id)) return res.status(400).json({ error: '你已拉黑该用户，请先解除' });
  if ((target.blocked || []).includes(me.id)) return res.status(403).json({ error: '对方已将你拉黑' });
  target.friendRequests = target.friendRequests || [];
  if (target.friendRequests.some(r => r.from === me.id)) return res.status(400).json({ error: '已发送过申请' });
  target.friendRequests.push({ from: me.id, time: Date.now() });
  saveDB();
  res.json({ ok: true });
});

app.post('/api/friends/accept', auth, (req, res) => {
  const me = req.user;
  const id = String((req.body || {}).id || '');
  const from = (me.friendRequests || []).find(r => r.from === id);
  if (!from) return res.status(404).json({ error: '没有这条申请' });
  const other = db.users.find(u => u.id === id);
  if (!other) return res.status(404).json({ error: '用户不存在' });
  me.friends = me.friends || []; other.friends = other.friends || [];
  if (!me.friends.includes(id)) me.friends.push(id);
  if (!other.friends.includes(me.id)) other.friends.push(me.id);
  me.friendRequests = me.friendRequests.filter(r => r.from !== id);
  saveDB();
  res.json({ ok: true });
});

app.post('/api/friends/decline', auth, (req, res) => {
  const id = String((req.body || {}).id || '');
  req.user.friendRequests = (req.user.friendRequests || []).filter(r => r.from !== id);
  saveDB();
  res.json({ ok: true });
});

app.post('/api/friends/remove', auth, (req, res) => {
  const me = req.user, id = String((req.body || {}).id || '');
  me.friends = (me.friends || []).filter(x => x !== id);
  const other = db.users.find(u => u.id === id);
  if (other) other.friends = (other.friends || []).filter(x => x !== me.id);
  saveDB();
  res.json({ ok: true });
});

app.post('/api/friends/block', auth, (req, res) => {
  const me = req.user, id = String((req.body || {}).id || '');
  if (id === me.id) return res.status(400).json({ error: '不能拉黑自己' });
  const target = db.users.find(u => u.id === id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  me.blocked = me.blocked || [];
  if (!me.blocked.includes(id)) me.blocked.push(id);
  me.friends = (me.friends || []).filter(x => x !== id);
  target.friends = (target.friends || []).filter(x => x !== me.id);
  me.friendRequests = (me.friendRequests || []).filter(r => r.from !== id);
  target.friendRequests = (target.friendRequests || []).filter(r => r.from !== me.id);
  saveDB();
  res.json({ ok: true });
});

app.post('/api/friends/unblock', auth, (req, res) => {
  const id = String((req.body || {}).id || '');
  req.user.blocked = (req.user.blocked || []).filter(x => x !== id);
  saveDB();
  res.json({ ok: true });
});

/* ================= 聊天 ================= */
function pushMessage(m) {
  db.messages.push(m);
  if (db.messages.length > 500) db.messages = db.messages.slice(-500);
  saveDB();
}

app.get('/api/chat/global', auth, (req, res) => {
  const after = Number(req.query.after) || 0;
  const list = db.messages.filter(m => !m.to && !m.gid && m.time > after).slice(-100);
  res.json({ list });
});

app.post('/api/chat/global', auth, (req, res) => {
  if (repOf(req.user) <= 5) return res.status(403).json({ error: '信誉分过低，无法在世界聊天发言', reputation: repOf(req.user) });
  if (chatCooldownBlocked(req, res)) return;
  if (isUserMuted(req.user)) return res.status(403).json({ error: '你已被禁言，无法发言' });
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: '内容不能为空' });
  const maxLen = globalMsgMaxLen();
  if (text.length > maxLen) return res.status(400).json({ error: '最多 ' + maxLen + ' 字', max: maxLen });
  const m = {
    id: crypto.randomBytes(6).toString('hex'),
    from: req.user.id, name: req.user.nickname, avatar: req.user.avatar || '🎮',
    tags: (req.user.tags || []).filter(t => req.user.isAdmin || (t !== '管理员' && t !== '作者')),
    tagColor: req.user.tagColor || '',
    text, time: Date.now()
  };
  pushMessage(m);
  res.json({ ok: true, message: m });
});

app.delete('/api/chat/global/:id', auth, adminOnly, (req, res) => {
  const id = req.params.id;
  const before = db.messages.length;
  db.messages = db.messages.filter(m => !(m.id === id && !m.to && !m.gid));
  if (db.messages.length === before) return res.status(404).json({ error: '消息不存在' });
  saveDB();
  res.json({ ok: true });
});

app.delete('/api/chat/messages/:id', auth, (req, res) => {
  const m = db.messages.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: '消息不存在' });
  if (m.from !== req.user.id) return res.status(403).json({ error: '只能撤回自己的消息' });
  if (Date.now() - m.time > 60000) return res.status(403).json({ error: '超过 1 分钟，无法撤回' });
  db.messages = db.messages.filter(x => x.id !== m.id);
  saveDB();
  res.json({ ok: true });
});

app.get('/api/chat/dm/:id', auth, (req, res) => {
  const me = req.user, myId = me.id, other = req.params.id;
  const peer0 = db.users.find(u => u.id === other);
  if (peer0 && ((me.blocked || []).includes(other) || (peer0.blocked || []).includes(myId))) {
    return res.status(403).json({ error: '你们之间已拉黑，无法私聊' });
  }
  if (!(me.friends || []).includes(other) && myId !== other) {
    return res.status(403).json({ error: '只能和好友私聊' });
  }
  const after = Number(req.query.after) || 0;
  const list = db.messages.filter(m => {
    if (!m.to) return false;
    const pair = (m.from === myId && m.to === other) || (m.from === other && m.to === myId);
    return pair && m.time > after;
  }).slice(-100);
  res.json({ list });
});

app.post('/api/chat/dm/:id', auth, (req, res) => {
  if (chatCooldownBlocked(req, res)) return;
  const me = req.user;
  const other = db.users.find(u => u.id === req.params.id);
  if (!other) return res.status(404).json({ error: '用户不存在' });
  if (!(me.friends || []).includes(other.id)) return res.status(403).json({ error: '只能和好友私聊' });
  if ((me.blocked || []).includes(other.id) || (other.blocked || []).includes(me.id)) {
    return res.status(403).json({ error: '你们之间已拉黑，无法私聊' });
  }
  if (isUserMuted(me)) return res.status(403).json({ error: '你已被禁言，无法发言' });
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: '内容不能为空' });
  const maxLen = globalMsgMaxLen();
  if (text.length > maxLen) return res.status(400).json({ error: '最多 ' + maxLen + ' 字', max: maxLen });
  const m = {
    id: crypto.randomBytes(6).toString('hex'),
    from: me.id, to: other.id, name: me.nickname, avatar: me.avatar || '🎮',
    tags: (me.tags || []).filter(t => me.isAdmin || (t !== '管理员' && t !== '作者')),
    tagColor: me.tagColor || '',
    text, time: Date.now()
  };
  pushMessage(m);
  res.json({ ok: true, message: m });
});

/* ================= 发言冷却 ================= */
const chatLast = new Map();
function chatCooldownBlocked(req, res) {
  const sec = Math.max(0, Math.min(60, Number(db.settings.chatCooldown) || 0));
  if (!sec) return false;
  const now = Date.now();
  const last = chatLast.get(req.user.id) || 0;
  const wait = Math.ceil((last + sec * 1000 - now) / 1000);
  if (wait > 0) {
    res.status(429).json({ error: `发送太快，请等待 ${wait} 秒`, wait });
    return true;
  }
  chatLast.set(req.user.id, now);
  return false;
}

/* 单条消息最多字数：默认 60；作者可在设置里改全局值；群主/群管理员可给单个群单独设置 */
const MSG_MAX_DEFAULT = 60;
function globalMsgMaxLen() {
  const v = Number(db.settings && db.settings.msgMaxLen);
  return Number.isFinite(v) && v > 0 ? Math.min(500, Math.max(10, Math.round(v))) : MSG_MAX_DEFAULT;
}
function msgMaxLenFor(g) {
  const own = g ? Number(g.msgMaxLen) : 0;
  if (Number.isFinite(own) && own > 0) return Math.min(500, Math.max(10, Math.round(own)));
  return globalMsgMaxLen();
}

/* 读取设置 */
app.get('/api/settings', auth, (req, res) => {
  res.json({ chatCooldown: Number(db.settings.chatCooldown) || 0, msgMaxLen: globalMsgMaxLen() });
});

/* 作者调整聊天设置（发言冷却 / 单条消息最多字数） */
/* 第四十七轮：验证码邮件服务配置（仅作者可读写）。
 * 保存后立刻生效（不用改环境变量或重新部署）；返回时只回「有没有 Key」，不回 Key 明文。 */
app.get('/api/author/mail', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以查看邮件配置' });
  const c = mailCfg();
  res.json({
    ok: true,
    configured: mailConfigured(),
    fromMail: c.fromMail,
    fromName: c.fromName,
    hasKey: !!c.brevoKey,
    keyFromEnv: !!(db.settings && db.settings.mail && db.settings.mail.brevoKey) ? false : !!process.env.BREVO_API_KEY
  });
});
app.post('/api/author/mail', auth, async (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以修改邮件配置' });
  const b = req.body || {};
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!db.settings.mail || typeof db.settings.mail !== 'object') db.settings.mail = {};
  const m = db.settings.mail;
  if (b.brevoKey !== undefined) {
    const k = String(b.brevoKey || '').trim();
    if (k && !/^xkeysib-[A-Za-z0-9._-]{16,}$/.test(k)) return res.status(400).json({ error: 'Brevo API Key 格式不对（应以 xkeysib- 开头）' });
    m.brevoKey = k;                       // 空字符串 = 清空
  }
  if (b.fromMail !== undefined) {
    const f = String(b.fromMail || '').trim();
    if (f && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f)) return res.status(400).json({ error: '发件邮箱格式不对' });
    m.fromMail = f;
  }
  if (b.fromName !== undefined) m.fromName = String(b.fromName || '').trim().slice(0, 32);
  saveDB();
  const c = mailCfg();
  res.json({ ok: true, configured: mailConfigured(), fromMail: c.fromMail, fromName: c.fromName, hasKey: !!c.brevoKey });
});
/* 发一封测试邮件（作者）：确认 Key / 发件邮箱真的能发出去。 */
app.post('/api/author/mail/test', auth, async (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以测试发信' });
  const to = String((req.body || {}).to || req.user.email || '').trim();
  if (!to) return res.status(400).json({ error: '请填写收件邮箱' });
  if (!mailConfigured()) return res.status(400).json({ error: '还没配置 Brevo API Key 或发件邮箱' });
  try {
    await sendMailBrevo(to, '123456', '测试邮件 · 验证码发送');
    res.json({ ok: true, msg: '测试邮件已发出，请查收 ' + to });
  } catch (e) {
    res.status(400).json({ error: '发送失败：' + String(e.message || e).slice(0, 200) });
  }
});

app.post('/api/author/settings', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以调整聊天设置' });
  }
  const b = req.body || {};
  let changed = false;
  if (b.chatCooldown !== undefined) {
    const v = Number(b.chatCooldown);
    if (!Number.isFinite(v) || v < 0 || v > 60) return res.status(400).json({ error: '冷却需在 0-60 秒之间' });
    db.settings.chatCooldown = Math.round(v);
    changed = true;
  }
  if (b.msgMaxLen !== undefined) {
    const v = Number(b.msgMaxLen);
    if (!Number.isFinite(v) || v < 10 || v > 500) return res.status(400).json({ error: '消息字数上限需在 10-500 字之间' });
    db.settings.msgMaxLen = Math.round(v);
    changed = true;
  }
  if (!changed) return res.status(400).json({ error: '没有可保存的设置' });
  saveDB();
  res.json({ ok: true, chatCooldown: db.settings.chatCooldown, msgMaxLen: globalMsgMaxLen() });
});

/* ================= 群聊 ================= */
const isAuthor = user => String(user.email || '').toLowerCase() === ADMIN_EMAIL;
const groupAdmin = (g, u) => g.ownerId === u.id || (g.admins || []).includes(u.id);

/* 8 位群号：创建时生成，唯一且不再变化 */
function genGroupCode(except) {
  for (let i = 0; i < 500; i++) {
    const code = String(crypto.randomInt(10000000, 100000000));
    if (!db.groups.some(g => g && g !== except && g.code === code)) return code;
  }
  return String(Date.now()).slice(-8).padStart(8, '0');
}
/* 老数据迁移：补齐群号、搜索开关、加群申请字段 */
function ensureGroupMeta() {
  let changed = false;
  const seen = new Set();
  (db.groups || []).forEach(g => {
    if (!g || typeof g !== 'object') return;
    if (!Array.isArray(g.members)) { g.members = []; changed = true; }
    if (!Array.isArray(g.admins)) { g.admins = []; changed = true; }
    if (!Array.isArray(g.warns)) { g.warns = []; changed = true; }
    if (!Array.isArray(g.joinRequests)) { g.joinRequests = []; changed = true; }
    if (typeof g.searchable !== 'boolean') { g.searchable = true; changed = true; }
    if (typeof g.joinApproval !== 'boolean') { g.joinApproval = false; changed = true; }
    if (typeof g.official !== 'boolean') { g.official = false; changed = true; }
    if (!/^\d{8}$/.test(String(g.code || '')) || seen.has(g.code)) {
      g.code = genGroupCode(g);
      changed = true;
    }
    seen.add(g.code);
  });
  if (changed) saveDB();
}
function groupSummary(g, me) {
  return {
    id: g.id, code: g.code, name: g.name, avatar: g.avatar || '',
    ownerName: (db.users.find(u => u.id === g.ownerId) || {}).nickname || '未知',
    members: (g.members || []).length, muteAll: !!g.muteAll, createdAt: g.createdAt,
    joined: (g.members || []).includes(me.id),
    searchable: g.searchable !== false,
    joinApproval: !!g.joinApproval,
    requested: (g.joinRequests || []).some(r => r.userId === me.id),
    requestsCount: ((g.members || []).includes(me.id) && groupAdmin(g, me)) ? (g.joinRequests || []).length : 0,
    official: !!g.official
  };
}

app.post('/api/groups', auth, (req, res) => {
  if (repOf(req.user) <= 3) return res.status(403).json({ error: '信誉分过低，无法创建或加入群聊', reputation: repOf(req.user) });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '群名称不能为空' });
  if (name.length > 20) return res.status(400).json({ error: '群名称最多 20 字' });
  const b = req.body || {};
  const g = {
    id: crypto.randomBytes(6).toString('hex'),
    code: genGroupCode(),
    name, ownerId: req.user.id, admins: [], members: [req.user.id],
    announcement: '', muteAll: false, createdAt: Date.now(), warns: [],
    searchable: b.searchable === undefined ? true : !!b.searchable,
    joinApproval: b.joinApproval === undefined ? false : !!b.joinApproval,
    official: false,
    joinRequests: []
  };
  db.groups.push(g);
  saveDB();
  res.json({ ok: true, group: g });
});

app.get('/api/groups', auth, (req, res) => {
  // 群聊页只显示「我的群聊」；发现群聊走 /api/groups/search（受“允许被搜索”开关约束）
  const list = db.groups
    .filter(g => (g.members || []).includes(req.user.id))
    .map(g => groupSummary(g, req.user));
  res.json({ list });
});

/* 搜索群聊：8 位群号或群名称；关闭搜索的群只对群成员可见 */
app.get('/api/groups/search', auth, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ list: [] });
  if (q.length > 30) return res.status(400).json({ error: '搜索内容过长' });
  const ql = q.toLowerCase();
  const digits = /^\d+$/.test(q);
  const list = db.groups.filter(g => {
    const joined = (g.members || []).includes(req.user.id);
    if (g.searchable === false && !joined) return false;
    if (digits && String(g.code || '').includes(q)) return true;
    return String(g.name || '').toLowerCase().includes(ql);
  }).sort((a, b) => {
    // 群号完全匹配优先，其次已加入
    const ax = a.code === q ? 0 : 1, bx = b.code === q ? 0 : 1;
    if (ax !== bx) return ax - bx;
    return ((b.members || []).length) - ((a.members || []).length);
  }).slice(0, 30).map(g => groupSummary(g, req.user));
  res.json({ list });
});

app.post('/api/groups/:id/join', auth, (req, res) => {
  if (repOf(req.user) <= 3) return res.status(403).json({ error: '信誉分过低，无法加入群聊', reputation: repOf(req.user) });
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  g.members = Array.isArray(g.members) ? g.members : [];
  if (g.members.includes(req.user.id)) return res.status(400).json({ error: '你已在群里' });
  if (g.searchable === false) return res.status(403).json({ error: '该群聊已关闭搜索，无法加入' });
  if (g.joinApproval) {
    g.joinRequests = Array.isArray(g.joinRequests) ? g.joinRequests : [];
    if (!g.joinRequests.some(r => r.userId === req.user.id)) {
      g.joinRequests.push({ userId: req.user.id, time: Date.now() });
      saveDB();
    }
    return res.json({ ok: true, pending: true, message: '已发送加群申请，等待群主或管理员审核' });
  }
  g.members.push(req.user.id);
  g.joinNotice = `${req.user.nickname} 加入了群聊`;
  g.joinNoticeTime = Date.now();
  saveDB();
  res.json({ ok: true, joined: true, notice: g.joinNotice });
});

/* 群主/管理员处理加群申请 */
app.post('/api/groups/:id/join-requests/:uid/approve', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以审核加群申请' });
  g.joinRequests = Array.isArray(g.joinRequests) ? g.joinRequests : [];
  const idx = g.joinRequests.findIndex(r => r.userId === req.params.uid);
  if (idx < 0) return res.status(404).json({ error: '申请不存在或已处理' });
  const target = db.users.find(u => u.id === req.params.uid);
  g.joinRequests.splice(idx, 1);
  if (!target) { saveDB(); return res.status(404).json({ error: '用户不存在' }); }
  g.members = Array.isArray(g.members) ? g.members : [];
  if (!g.members.includes(target.id)) {
    g.members.push(target.id);
    g.joinNotice = `${target.nickname} 加入了群聊`;
    g.joinNoticeTime = Date.now();
  }
  saveDB();
  res.json({ ok: true });
});

app.post('/api/groups/:id/join-requests/:uid/deny', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以审核加群申请' });
  const before = (g.joinRequests || []).length;
  g.joinRequests = (g.joinRequests || []).filter(r => r.userId !== req.params.uid);
  if (g.joinRequests.length === before) return res.status(404).json({ error: '申请不存在或已处理' });
  saveDB();
  res.json({ ok: true });
});

/* 群主/管理员修改群设置：是否允许被搜索、加入是否需申请 */
app.post('/api/groups/:id/settings', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以修改群设置' });
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: '群名称不能为空' });
    if (name.length > 20) return res.status(400).json({ error: '群名称最多 20 字' });
    g.name = name;
  }
  if (typeof b.searchable === 'boolean') g.searchable = b.searchable;
  if (typeof b.joinApproval === 'boolean') g.joinApproval = b.joinApproval;
  if (b.msgMaxLen !== undefined) {
    const v = Number(b.msgMaxLen);
    if (!Number.isFinite(v) || v < 0 || v > 500) return res.status(400).json({ error: '消息字数上限需在 0-500 之间（0 表示跟随全局）' });
    if (v === 0) delete g.msgMaxLen;
    else if (v < 10) return res.status(400).json({ error: '消息字数上限最少 10 字（或填 0 跟随全局）' });
    else g.msgMaxLen = Math.round(v);
  }
  saveDB();
  res.json({
    ok: true, name: g.name, searchable: g.searchable !== false, joinApproval: !!g.joinApproval,
    msgMaxLen: msgMaxLenFor(g), msgMaxLenOwn: Number(g.msgMaxLen) || 0
  });
});

app.post('/api/groups/:id/invite', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以邀请' });
  const id = String((req.body || {}).id || '');
  const target = db.users.find(u => u.id === id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (!(req.user.friends || []).includes(id)) return res.status(400).json({ error: '只能邀请好友' });
  g.members = Array.isArray(g.members) ? g.members : [];
  if (!g.members.includes(id)) {
    g.members.push(id);
    g.joinNotice = `${target.nickname} 被 ${req.user.nickname} 邀请加入群聊`;
    g.joinNoticeTime = Date.now();
    saveDB();
  }
  res.json({ ok: true });
});

app.post('/api/groups/:id/leave', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (g.ownerId === req.user.id) return res.status(400).json({ error: '群主不能退群，请解散或转让' });
  g.members = (g.members || []).filter(x => x !== req.user.id);
  g.admins = (g.admins || []).filter(x => x !== req.user.id);
  g.joinRequests = (g.joinRequests || []).filter(r => r.userId !== req.user.id);
  saveDB();
  res.json({ ok: true });
});

/* 群主解散自己的群（作者可在作者后台强制解散） */
app.post('/api/groups/:id/dissolve', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (g.ownerId !== req.user.id && !isAuthor(req.user)) return res.status(403).json({ error: '只有群主可以解散群聊' });
  db.groups = db.groups.filter(x => x.id !== g.id);
  db.messages = db.messages.filter(m => m.gid !== g.id);
  saveDB();
  res.json({ ok: true });
});

app.get('/api/groups/:id', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!(g.members || []).includes(req.user.id)) return res.status(403).json({ error: '你不在该群' });
  const admin = groupAdmin(g, req.user);
  const members = (g.members || []).map(id => db.users.find(u => u.id === id)).filter(Boolean).map(publicView);
  const requests = admin ? (g.joinRequests || []).map(r => {
    const u = db.users.find(x => x.id === r.userId);
    return u ? { userId: u.id, nickname: u.nickname, avatar: u.avatar || '🎮', time: r.time } : null;
  }).filter(Boolean) : [];
  res.json({
    group: {
      id: g.id, name: g.name, avatar: g.avatar || '', ownerId: g.ownerId, admins: g.admins || [],
      code: g.code, searchable: g.searchable !== false, joinApproval: !!g.joinApproval,
      official: !!g.official,
      msgMaxLen: msgMaxLenFor(g), msgMaxLenOwn: Number(g.msgMaxLen) || 0,
      requests,
      announcement: g.announcement || '', muteAll: !!g.muteAll,
      members, joinNotice: g.joinNotice || ''
    }
  });
});

app.post('/api/groups/:id/avatar', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以修改群头像' });
  const data = String((req.body || {}).data || '');
  if (!/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i.test(data)) {
    return res.status(400).json({ error: '图片格式不支持' });
  }
  if (data.length > 200000) return res.status(400).json({ error: '图片太大，请小于 150KB' });
  g.avatar = data;
  saveDB();
  res.json({ ok: true });
});

app.post('/api/groups/:id/announcement', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以设置公告' });
  const text = String((req.body || {}).text || '').trim();
  if (text.length > 300) return res.status(400).json({ error: '公告最多 300 字' });
  g.announcement = text;
  saveDB();
  res.json({ ok: true });
});

app.post('/api/groups/:id/mute', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '只有群主或管理员可以全员禁言' });
  g.muteAll = !!(req.body || {}).muted;
  saveDB();
  res.json({ ok: true, muteAll: g.muteAll });
});

app.post('/api/groups/:id/admin', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (g.ownerId !== req.user.id) return res.status(403).json({ error: '只有群主可以设置管理员' });
  const id = String((req.body || {}).id || '');
  g.admins = Array.isArray(g.admins) ? g.admins : [];
  if ((req.body || {}).isAdmin) {
    if (!(g.members || []).includes(id)) return res.status(400).json({ error: '对方不在群里' });
    if (!g.admins.includes(id)) g.admins.push(id);
  } else {
    g.admins = g.admins.filter(x => x !== id);
  }
  saveDB();
  res.json({ ok: true });
});

app.post('/api/groups/:id/kick', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user)) return res.status(403).json({ error: '权限不足' });
  const id = String((req.body || {}).id || '');
  if (id === g.ownerId) return res.status(400).json({ error: '不能移除群主' });
  g.members = (g.members || []).filter(x => x !== id);
  g.admins = (g.admins || []).filter(x => x !== id);
  g.joinRequests = (g.joinRequests || []).filter(r => r.userId !== id);
  saveDB();
  res.json({ ok: true });
});

app.get('/api/groups/:id/messages', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!(g.members || []).includes(req.user.id)) return res.status(403).json({ error: '你不在该群' });
  const after = Number(req.query.after) || 0;
  const list = db.messages.filter(m => m.gid === g.id && m.time > after).slice(-100);
  res.json({ list, joinNotice: g.joinNotice || '', joinNoticeTime: g.joinNoticeTime || 0 });
});

app.post('/api/groups/:id/messages', auth, (req, res) => {
  if (repOf(req.user) <= 3) return res.status(403).json({ error: '信誉分过低，无法在群聊发送信息', reputation: repOf(req.user) });
  if (chatCooldownBlocked(req, res)) return;
  if (isUserMuted(req.user)) return res.status(403).json({ error: '你已被禁言，无法发言', muted: true, code: 'muted' });
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!(g.members || []).includes(req.user.id)) return res.status(403).json({ error: '你不在该群' });
  if (g.muteAll && !groupAdmin(g, req.user) && !isAuthor(req.user)) {
    return res.status(403).json({ error: '群内已全员禁言' });
  }
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: '内容不能为空' });
  const maxLen = msgMaxLenFor(g);
  if (text.length > maxLen) return res.status(400).json({ error: '最多 ' + maxLen + ' 字', max: maxLen });
  const m = {
    id: crypto.randomBytes(6).toString('hex'),
    gid: g.id, from: req.user.id, name: req.user.nickname,
    avatar: req.user.avatar || '🎮',
    tags: (req.user.tags || []).filter(t => req.user.isAdmin || (t !== '管理员' && t !== '作者')),
    tagColor: req.user.tagColor || '',
    text, time: Date.now()
  };
  pushMessage(m);
  res.json({ ok: true, message: m });
});

/* 群主/管理员删除群内消息（修复：之前前端误调用仅站长可用的世界频道删除接口） */
app.delete('/api/groups/:id/messages/:mid', auth, (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  if (!groupAdmin(g, req.user) && !isAuthor(req.user)) {
    return res.status(403).json({ error: '只有群主或管理员可以删除群消息' });
  }
  const m = db.messages.find(x => x.id === req.params.mid && x.gid === g.id);
  if (!m) return res.status(404).json({ error: '消息不存在' });
  db.messages = db.messages.filter(x => x.id !== m.id);
  saveDB();
  res.json({ ok: true });
});

/* 作者：群聊总管理 */
app.get('/api/author/groups', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '只有作者可以管理所有群聊' });
  const list = db.groups.map(g => ({
    id: g.id, name: g.name, avatar: g.avatar || '',
    ownerName: (db.users.find(u => u.id === g.ownerId) || {}).nickname || '未知',
    members: (g.members || []).length, muteAll: !!g.muteAll,
    announcement: g.announcement || '', createdAt: g.createdAt,
    warns: g.warns || [], code: g.code || '',
    official: !!g.official
  }));
  res.json({ list });
});

/* 作者：给任意群聊开启/关闭「官方认证」标签（仅作者账号可用，不限群主是谁） */
app.post('/api/author/groups/:id/official', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '无权限' });
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  g.official = !!(req.body || {}).official;
  saveDB();
  res.json({ ok: true, official: g.official });
});

app.post('/api/author/groups/:id/dissolve', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '无权限' });
  const before = db.groups.length;
  db.groups = db.groups.filter(g => g.id !== req.params.id);
  if (db.groups.length === before) return res.status(404).json({ error: '群聊不存在' });
  db.messages = db.messages.filter(m => m.gid !== req.params.id);
  saveDB();
  res.json({ ok: true });
});

app.post('/api/author/groups/:id/warn', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '无权限' });
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: '警告内容不能为空' });
  g.warns = Array.isArray(g.warns) ? g.warns : [];
  g.warns.push({ text, time: Date.now(), from: req.user.nickname });
  const owner = db.users.find(u => u.id === g.ownerId);
  if (owner) {
    owner.warnings = owner.warnings || [];
    owner.warnings.push({ id: crypto.randomBytes(6).toString('hex'), text: '群聊「' + g.name + '」警告：' + text, time: Date.now(), read: false, from: '作者' });
  }
  saveDB();
  res.json({ ok: true });
});

app.post('/api/author/groups/:id/mute', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '无权限' });
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '群聊不存在' });
  g.muteAll = !!(req.body || {}).muted;
  saveDB();
  res.json({ ok: true, muteAll: g.muteAll });
});

app.get('/api/author/groups/:id/messages', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '无权限' });
  const list = db.messages.filter(m => m.gid === req.params.id).slice(-100);
  res.json({ list });
});

/* ================= 反馈 ================= */
app.post('/api/feedback', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() === ADMIN_EMAIL) {
    return res.status(400).json({ error: '作者账号无需给自己发反馈' });
  }
  const text = String((req.body || {}).text || '').trim();
  const contact = String((req.body || {}).contact || '').trim();
  if (!text) return res.status(400).json({ error: '反馈内容不能为空' });
  if (text.length > 500) return res.status(400).json({ error: '反馈最多 500 字' });
  const item = {
    id: crypto.randomBytes(8).toString('hex'),
    from: req.user.id, fromName: req.user.nickname,
    contact: contact.slice(0, 80),
    text, time: Date.now(), status: 'pending', reply: '', replyTime: 0
  };
  db.feedback.push(item);
  saveDB();
  res.json({ ok: true, item });
});

app.get('/api/feedback/mine', auth, (req, res) => {
  const list = db.feedback.filter(f => f.from === req.user.id).sort((a, b) => b.time - a.time);
  res.json({ list });
});

app.get('/api/feedback/inbox', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以查看反馈收件箱' });
  }
  const list = db.feedback.slice().sort((a, b) => {
    if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
    return b.time - a.time;
  });
  res.json({ list, pending: list.filter(f => f.status === 'pending').length });
});

app.post('/api/feedback/:id/reply', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以处理反馈' });
  }
  const item = db.feedback.find(f => f.id === req.params.id);
  if (!item) return res.status(404).json({ error: '反馈不存在' });
  const reply = String((req.body || {}).reply || '').trim();
  if (!reply) return res.status(400).json({ error: '请填写回复内容' });
  if (reply.length > 500) return res.status(400).json({ error: '回复最多 500 字' });
  item.status = 'done';
  item.reply = reply;
  item.replyTime = Date.now();
  saveDB();
  res.json({ ok: true, item });
});

/* 消息提醒（私聊 + 我所在群） */
app.get('/api/chat/notifications', auth, (req, res) => {
  const after = Number(req.query.after) || 0;
  const me = req.user;
  const myGroups = db.groups.filter(g => (g.members || []).includes(me.id));
  const groupMap = {};
  myGroups.forEach(g => { groupMap[g.id] = g.name; });
  const list = db.messages
    .filter(m => m.time > after && m.from !== me.id && (
      (m.to && m.to === me.id) || (m.gid && groupMap[m.gid])
    ))
    .slice(-8)
    .map(m => ({
      id: m.id, kind: m.gid ? 'group' : 'dm', from: m.from,
      name: m.name, avatar: m.avatar || '🎮', text: m.text, time: m.time,
      gid: m.gid || null, groupName: m.gid ? (groupMap[m.gid] || '') : ''
    }));
  res.json({ list });
});

/* 作者：查看近期验证码（调试用） */
app.get('/api/author/codes', auth, adminOnly, async (req, res) => {
  // 第四十七轮：现在验证码主要存在 Node 本地码库（db.otpLocal，Brevo 发的那批），这里先收本地，
  // 再兼容旧 OTP 服务返回的列表（同邮箱以本地为准）。
  const items = [];
  const now = Date.now();
  const local = ensureOtpLocal();
  Object.keys(local).forEach(k => {
    const rec = local[k];
    if (rec && Number(rec.expire || 0) > now) {
      items.push({ email: k, code: rec.code, left: Math.ceil((Number(rec.expire) - now) / 1000) });
    }
  });
  let hint = '';
  if (CODES_VIEW_KEY) {
    try {
      const r = await fetch(OTP_URL + '/codes', { headers: { 'X-Codes-Key': CODES_VIEW_KEY } });
      const d = await r.json().catch(() => ({}));
      if (r.ok && Array.isArray(d.list)) {
        d.list.forEach(c => { if (!items.some(x => x.email === c.email)) items.push(c); });
      }
    } catch (e) {}
  }
  items.sort((a, b) => a.left - b.left);
  res.json({ list: items, hint });
});

/* ================= 游戏服务器 ================= */
function serverView(g) {
  const fresh = g.lastSeen && Date.now() - g.lastSeen < 70000;
  return {
    id: g.id, name: g.name, host: g.host, port: g.port,
    map: g.map || '竞技场', mode: g.mode || 'pvp',
    minPlayers: g.minPlayers || 1, maxPlayers: g.maxPlayers || 8,
    status: g.status || 'stopped', updatedAt: g.updatedAt || g.createdAt,
    players: fresh ? (g.players || 0) : 0,
    online: fresh && (g.players || 0) > 0
  };
}

/* 游戏和网页都读这个（需要登录，防止被随意扫描） */
app.get('/api/servers', (req, res) => {
  // 公开只读：游戏客户端用于显示服务器列表
  const list = db.servers.map(serverView);
  res.json({ list });
});

/* 游戏主机上报在线人数（按端口匹配服务器条目） */
app.post('/api/servers/report', (req, res) => {
  const b = req.body || {};
  const port = Number(b.port);
  const players = Math.max(0, Math.min(64, Math.floor(Number(b.players) || 0)));
  if (!port) return res.status(400).json({ error: '端口无效' });
  let matched = 0;
  db.servers.forEach(g => {
    if (Number(g.port) === port && (!b.host || !g.host || g.host === b.host || !b.host)) {
      g.players = players;
      g.lastSeen = Date.now();
      matched += 1;
    }
  });
  saveDB();
  res.json({ ok: true, matched });
});

/* 作者：新建 */
app.post('/api/author/servers', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '只有作者可以管理服务器' });
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const host = String(b.host || '').trim();
  if (!name || !host) return res.status(400).json({ error: '名称和地址不能为空' });
  const g = {
    id: crypto.randomBytes(6).toString('hex'),
    name, host, port: Number(b.port) || 34567,
    map: String(b.map || '竞技场'), mode: String(b.mode || 'pvp'),
    minPlayers: Number(b.minPlayers) || 1, maxPlayers: Number(b.maxPlayers) || 8,
    status: 'stopped', createdAt: Date.now(), updatedAt: Date.now()
  };
  db.servers.push(g);
  saveDB();
  res.json({ ok: true, server: serverView(g) });
});

/* 作者：修改配置 */
app.post('/api/author/servers/:id/update', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '只有作者可以管理服务器' });
  const g = db.servers.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '服务器不存在' });
  const b = req.body || {};
  ['name', 'host', 'map', 'mode'].forEach(k => { if (b[k] !== undefined) g[k] = String(b[k]); });
  ['port', 'minPlayers', 'maxPlayers'].forEach(k => { if (b[k] !== undefined) g[k] = Number(b[k]) || g[k]; });
  g.maxPlayers = Math.max(1, Math.min(64, g.maxPlayers));
  g.minPlayers = Math.max(1, Math.min(g.maxPlayers, g.minPlayers));
  g.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, server: serverView(g) });
});

/* 作者：开 / 关 */
app.post('/api/author/servers/:id/status', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '只有作者可以管理服务器' });
  const g = db.servers.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: '服务器不存在' });
  g.status = (req.body || {}).status === 'running' ? 'running' : 'stopped';
  g.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, server: serverView(g) });
});

/* 作者：删除 */
app.delete('/api/author/servers/:id', auth, (req, res) => {
  if (!isAuthor(req.user)) return res.status(403).json({ error: '只有作者可以管理服务器' });
  const before = db.servers.length;
  db.servers = db.servers.filter(x => x.id !== req.params.id);
  if (db.servers.length === before) return res.status(404).json({ error: '服务器不存在' });
  saveDB();
  res.json({ ok: true });
});

/* 作者：强制删除账号（无需先封禁；作者账号本身不可被删除） */
app.delete('/api/author/users/:id', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以删除账号' });
  }
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (String(target.email || '').toLowerCase() === ADMIN_EMAIL || target.id === req.user.id) {
    return res.status(400).json({ error: '不能删除作者账号' });
  }

  const id = target.id;
  db.users = db.users.filter(u => u.id !== id);
  db.feedback = db.feedback.filter(f => f.from !== id);
  db.groups.forEach(g => {
    g.members = (g.members || []).filter(x => x !== id);
    g.admins = (g.admins || []).filter(x => x !== id);
    g.joinRequests = (g.joinRequests || []).filter(r => r.userId !== id);
  });
  // 该用户创建的群一并解散（连群消息一起清掉）
  const ownedGroups = db.groups.filter(g => g.ownerId === id).map(g => g.id);
  db.groups = db.groups.filter(g => g.ownerId !== id);
  db.messages = db.messages.filter(m => m.from !== id && !(m.gid && ownedGroups.includes(m.gid)));
  db.users.forEach(u => {
    u.friends = (u.friends || []).filter(x => x !== id);
    u.blocked = (u.blocked || []).filter(x => x !== id);
    u.friendRequests = (u.friendRequests || []).filter(r => r.from !== id);
  });
  if (db.gameSessions && typeof db.gameSessions === 'object') delete db.gameSessions[id];
  if (Array.isArray(db.gameLogins)) db.gameLogins = db.gameLogins.filter(g => g.userId !== id);
  if (Array.isArray(db.pointRequests)) db.pointRequests = db.pointRequests.filter(r => r.from !== id && r.targetId !== id);
  if (Array.isArray(db.reports)) db.reports = db.reports.filter(r => r.from !== id && r.targetId !== id);
  if (Array.isArray(db.reportTickets)) db.reportTickets = db.reportTickets.filter(t => t.targetId !== id);
  saveDB();
  res.json({ ok: true });
});

/* ================= 举报 / 邮件 ================= */
function ensureSocial() {
  if (!Array.isArray(db.reports)) db.reports = [];
  if (!Array.isArray(db.reportTickets)) db.reportTickets = [];
  if (!Array.isArray(db.mails)) db.mails = [];
  if (!Array.isArray(db.voiceReports)) db.voiceReports = [];
  // 第三十四轮：语音举报 —— 未手动处理（属实人数未达标/无人判定无违规）超过 3 天自动删除。
  const vcut = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const vstale = db.voiceReports.filter(v => {
    const base = v.status === 'pending' ? Number(v.createdAt || 0) : Number(v.handledAt || v.clearedAt || v.createdAt || 0);
    return base < vcut;
  });
  if (vstale.length) {
    const ids = new Set(vstale.map(v => v.id));
    db.voiceReports = db.voiceReports.filter(v => !ids.has(v.id));
    db.mails = db.mails.filter(m => !(m.reportId && ids.has(m.reportId)));
    for (const u of db.users) {
      if (u.voiceUploadRequest && ids.has(u.voiceUploadRequest.reportId)) u.voiceUploadRequest = null;
    }
    saveDB();
  }
  // 已受理工单 3 天后自动删除
  const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
  const stale = db.reportTickets.filter(t => t.status === 'done' && (t.handledAt || t.createdAt) < cutoff);
  if (stale.length) {
    const ids = new Set(stale.map(t => t.id));
    db.reportTickets = db.reportTickets.filter(t => !ids.has(t.id));
    const reportIds = new Set(stale.flatMap(t => t.reportIds || []));
    db.reports = db.reports.filter(r => !reportIds.has(r.id));
    saveDB();
  }
}

function uid6() { return Math.random().toString(36).slice(2, 8); }

app.post('/api/reports', auth, (req, res) => {
  ensureSocial();
  const b = req.body || {};
  const target = db.users.find(u => u.id === String(b.targetId || ''));
  if (!target) return res.status(404).json({ error: '玩家不存在' });
  if (target.id === req.user.id) return res.status(400).json({ error: '不能举报自己' });
  const reasons = ['语言侮辱骚扰', '使用第三方工具', '语音举报', '其他'];
  if (!reasons.includes(b.reason)) return res.status(400).json({ error: '请选择举报原因' });
  ensureSocial();
  // 第三十四轮：语音举报 —— 让被举报玩家的游戏端上传最近 1 分钟麦克风语音到管理员邮箱。
  if (b.reason === '语音举报') {
    const vid = 'v' + uid6() + Date.now().toString(36);
    const vr = {
      id: vid, kind: 'voice', from: req.user.id, targetId: target.id, reason: '语音举报',
      detail: String(b.detail || '').slice(0, 300), createdAt: Date.now(), status: 'pending', uploadState: 'waiting'
    };
    db.voiceReports.push(vr);
    target.voiceUploadRequest = { reportId: vid, at: Date.now() };
    ensureVoiceMails(vr);
    saveDB();
    return res.json({ ok: true, voice: true, voiceReportId: vid, escalated: false });
  }
  if (b.reason === '其他' && !String(b.detail || '').trim()) {
    return res.status(400).json({ error: '请填写举报说明' });
  }
  const now = Date.now();
  const rep = {
    id: uid6(), from: req.user.id, targetId: target.id, reason: b.reason,
    detail: String(b.detail || '').slice(0, 300), at: now
  };
  db.reports.push(rep);
  // 30 分钟内被不同的人举报 ≥2 次 → 生成待处理工单
  const windowMs = 30 * 60 * 1000;
  const recent = db.reports.filter(r => r.targetId === target.id && now - r.at <= windowMs);
  const reporters = new Set(recent.map(r => r.from));
  const open = db.reportTickets.find(t => t.targetId === target.id && t.status === 'open');
  if (reporters.size >= 2 && !open) {
    db.reportTickets.push({
      id: uid6(), targetId: target.id, createdAt: now, status: 'open',
      reportIds: recent.map(r => r.id)
    });
  } else if (open) {
    open.reportIds = Array.from(new Set(open.reportIds.concat(recent.map(r => r.id))));
  }
  saveDB();
  res.json({ ok: true, escalated: reporters.size >= 2 });
});

app.get('/api/author/reports', auth, adminOnly, (req, res) => {
  ensureSocial();
  const list = db.reportTickets.slice().sort((a, b) => b.createdAt - a.createdAt).map(t => {
    const target = db.users.find(u => u.id === t.targetId) || { nickname: '已注销', account: '—', avatar: null };
    const rs = db.reports.filter(r => t.reportIds.includes(r.id));
    const reporters = [...new Set(rs.map(r => r.from))].map(id => {
      const u = db.users.find(x => x.id === id);
      return u ? u.nickname : '已注销';
    });
    const hasInsult = rs.some(r => r.reason === '语言侮辱骚扰');
    return {
      id: t.id, status: t.status, createdAt: t.createdAt, hasInsult: hasInsult,
      target: { id: target.id, nickname: target.nickname, account: target.account || '', avatar: target.avatar || null },
      reporters, reasons: rs.map(r => ({ reason: r.reason, detail: r.detail })),
      count: reporters.length
    };
  });
  res.json({ list });
});

app.post('/api/author/reports/:id/handle', auth, adminOnly, (req, res) => {
  ensureSocial();
  const t = db.reportTickets.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  if (t.status === 'done') return res.json({ ok: true });
  t.status = 'done';
  t.handledAt = Date.now();
  const rs = db.reports.filter(r => t.reportIds.includes(r.id));
  const reporters = [...new Set(rs.map(r => r.from))];
  reporters.forEach(rid => {
    db.mails.push({
      id: uid6(), to: rid, title: '举报受理通知',
      body: '您的举报管理员已受理，正在核实信息。', createdAt: Date.now(), readBy: {}
    });
  });
  saveDB();
  res.json({ ok: true, notified: reporters.length });
});

/* ================= 第三十四轮：语音举报 ================= */
function voiceReportView(v, adminUser) {
  const rep = db.users.find(u => u.id === v.from) || {};
  const tgt = db.users.find(u => u.id === v.targetId) || {};
  const guiltyBy = Array.isArray(v.guiltyBy) ? v.guiltyBy : [];
  return {
    id: v.id, status: v.status, uploadState: v.uploadState || 'waiting',
    createdAt: v.createdAt, handledAt: v.handledAt || 0, detail: v.detail || '',
    audio: v.audio || '', seconds: Number(v.seconds || 0),
    reporter: { id: rep.id || v.from, nickname: rep.nickname || '已注销', account: rep.account || '', email: rep.email || '', avatar: rep.avatar || '🎮' },
    target: { id: tgt.id || v.targetId, nickname: tgt.nickname || '已注销', account: tgt.account || '', email: tgt.email || '', avatar: tgt.avatar || '🎮', reputation: repOf(tgt) },
    confirmed: guiltyBy.length, required: 3,
    guiltyBy: guiltyBy.map(id => { const a = db.users.find(u => u.id === id); return { id, nickname: a ? a.nickname : '管理员' }; }),
    myVerdict: adminUser ? (guiltyBy.includes(adminUser.id) ? 'guilty' : '') : '',
    adminCount: db.users.filter(u => u.isAdmin || isAuthorUser(u)).length
  };
}

function ensureVoiceMails(v) {
  // 把语音举报发送到所有管理员的邮箱（每人一封）。
  const admins = db.users.filter(u => (u.isAdmin || isAuthorUser(u)) && !u.banned);
  for (const a of admins) {
    if (db.mails.some(m => m.reportId === v.id && m.to === a.id)) continue;
    db.mails.push({
      id: uid6(), to: a.id, title: '语音举报（待管理员确认）', body: '',
      kind: 'voice_report', reportId: v.id, createdAt: Date.now(), readBy: {}, senderId: 'system'
    });
  }
}

/* 游戏端上传被举报玩家的最近 60 秒语音（WAV base64）。 */
app.post('/api/game/voice-upload', gameAuth, (req, res) => {
  ensureSocial();
  const b = req.body || {};
  const rid = String(b.reportId || '');
  const v = db.voiceReports.find(x => x.id === rid && x.targetId === req.user.id && x.status === 'pending');
  if (!v) {
    if (req.user.voiceUploadRequest && req.user.voiceUploadRequest.reportId === rid) {
      req.user.voiceUploadRequest = null;
      saveDB();
    }
    return res.status(404).json({ error: '语音举报不存在或已处理' });
  }
  const audio = String(b.audio || '');
  if (audio.length > 4 * 1024 * 1024) return res.status(413).json({ error: '语音太大' });
  v.audio = audio;
  v.seconds = Math.max(0, Math.min(60, Number(b.seconds) || 0));
  v.uploadedAt = Date.now();
  v.uploadState = audio ? 'ready' : 'empty';
  if (req.user.voiceUploadRequest && req.user.voiceUploadRequest.reportId === rid) req.user.voiceUploadRequest = null;
  ensureVoiceMails(v);
  saveDB();
  res.json({ ok: true });
});

/* 管理员查看语音举报列表（举报反馈页面展示）。 */
app.get('/api/voice-reports', auth, adminOnly, (req, res) => {
  ensureSocial();
  const list = db.voiceReports.slice().sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).map(v => voiceReportView(v, req.user));
  res.json({ ok: true, list });
});

/* 管理员查看语音举报详情（含语音与举报人/被举报人信息）。 */
app.get('/api/voice-reports/:id', auth, adminOnly, (req, res) => {
  ensureSocial();
  const v = db.voiceReports.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: '语音举报不存在或已删除' });
  res.json({ ok: true, report: voiceReportView(v, req.user) });
});

/* 管理员判定：属实（需超过 2 名管理员确认才处罚）/ 无违规（立即删除该举报）。 */
app.post('/api/voice-reports/:id/vote', auth, adminOnly, (req, res) => {
  ensureSocial();
  const v = db.voiceReports.find(x => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: '语音举报不存在或已删除' });
  const verdict = String((req.body || {}).verdict || '');
  if (verdict !== 'guilty' && verdict !== 'innocent') return res.status(400).json({ error: '判定无效' });
  if (verdict === 'innocent') {
    // 手动选择「无违规」：立即删除这条举报及其邮件。
    db.voiceReports = db.voiceReports.filter(x => x.id !== v.id);
    db.mails = db.mails.filter(m => m.reportId !== v.id);
    const tgt = db.users.find(u => u.id === v.targetId);
    if (tgt && tgt.voiceUploadRequest && tgt.voiceUploadRequest.reportId === v.id) tgt.voiceUploadRequest = null;
    saveDB();
    return res.json({ ok: true, result: 'cleared' });
  }
  if (v.status === 'done') {
    return res.json({ ok: true, result: 'done', confirmed: (v.guiltyBy || []).length, required: 3 });
  }
  v.guiltyBy = Array.isArray(v.guiltyBy) ? v.guiltyBy : [];
  if (!v.guiltyBy.includes(req.user.id)) v.guiltyBy.push(req.user.id);
  const confirmed = v.guiltyBy.length;
  if (confirmed > 2) {
    const tgt = db.users.find(u => u.id === v.targetId);
    if (tgt) {
      tgt.reputation = Math.max(0, repOf(tgt) - 2);
      const until = Date.now() + 2 * 60 * 60 * 1000;
      tgt.voiceMutedUntil = Math.max(Number(tgt.voiceMutedUntil || 0), until);
      tgt.warnings = Array.isArray(tgt.warnings) ? tgt.warnings : [];
      tgt.warnings.push({
        id: crypto.randomBytes(6).toString('hex'), force: true, read: false, from: '管理员', time: Date.now(),
        text: '经管理员核实，你的语音聊天存在违规（语音举报）：信誉分 -2，语音禁言 2 小时。文字聊天不受影响。'
      });
      if (tgt.voiceUploadRequest && tgt.voiceUploadRequest.reportId === v.id) tgt.voiceUploadRequest = null;
    }
    v.status = 'done';
    v.handledAt = Date.now();
    // 通知举报人：已处理 + 感谢。
    const rep = db.users.find(u => u.id === v.from);
    if (rep) {
      db.mails.push({
        id: uid6(), to: rep.id, title: '语音举报已处理',
        body: '您提交的语音举报已核实属实，被举报玩家已被扣除 2 信誉分并语音禁言 2 小时。感谢您的举报！',
        createdAt: Date.now(), readBy: {}, senderId: 'system'
      });
    }
    saveDB();
    return res.json({ ok: true, result: 'done', confirmed, required: 3 });
  }
  saveDB();
  res.json({ ok: true, result: 'pending', confirmed, required: 3 });
});

app.get('/api/author/reports/:id/chat', auth, adminOnly, (req, res) => {
  const t = db.reportTickets.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const targetId = t.targetId;
  const cutoff = Date.now() - 30 * 60 * 1000;
  const groupsOf = db.groups.filter(g => (g.members || []).includes(targetId));
  const gname = {};
  db.groups.forEach(g => gname[g.id] = g.name);
  const list = db.messages.filter(m => {
    if (m.time < cutoff) return false;
    if (m.from === targetId) return true;
    if (m.to === targetId) return true;
    if (m.gid && groupsOf.some(g => g.id === m.gid)) return true;
    return false;
  }).slice(-200).map(m => ({
    from: m.from, name: m.name, text: m.text, time: m.time,
    context: m.gid ? ('群聊 · ' + (gname[m.gid] || '未知群')) : (m.to ? '私聊' : '世界聊天')
  }));
  res.json({ list });
});

app.delete('/api/author/reports/:id', auth, adminOnly, (req, res) => {
  const t = db.reportTickets.find(x => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: '工单不存在' });
  const ids = new Set(t.reportIds || []);
  db.reportTickets = db.reportTickets.filter(x => x.id !== t.id);
  db.reports = db.reports.filter(r => !ids.has(r.id));
  saveDB();
  res.json({ ok: true });
});

app.get('/api/mails', auth, (req, res) => {
  ensureSocial();
  const me = req.user.id;
  const list = db.mails.filter(m => (m.to === 'all' || m.to === me) && m.senderId !== me)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(m => ({
      id: m.id, title: m.title, body: m.body, createdAt: m.createdAt,
      to: m.to === 'all' ? '全服' : '个人', read: !!(m.readBy && m.readBy[me]),
      kind: m.kind || '', reportId: m.reportId || ''
    }));
  res.json({ list });
});

app.post('/api/mails/:id/read', auth, (req, res) => {
  ensureSocial();
  const m = db.mails.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: '邮件不存在' });
  if (m.to !== 'all' && m.to !== req.user.id) return res.status(403).json({ error: '无权查看' });
  m.readBy = m.readBy || {};
  m.readBy[req.user.id] = Date.now();
  saveDB();
  res.json({ ok: true });
});

app.post('/api/author/mail', auth, (req, res) => {
  ensureSocial();
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL && !req.user.isAdmin) {
    return res.status(403).json({ error: '只有作者和管理员可以发送邮件' });
  }
  const b = req.body || {};
  const title = String(b.title || '').trim();
  const body = String(b.body || '').trim();
  if (!title || !body) return res.status(400).json({ error: '标题和内容不能为空' });
  let to = String(b.to || 'all');
  if (to !== 'all') {
    const target = db.users.find(u => u.id === to || (u.account || '').toLowerCase() === to.toLowerCase() || u.nickname === to);
    if (!target) return res.status(404).json({ error: '收件玩家不存在' });
    if (target.id === req.user.id) return res.status(400).json({ error: '不能给自己发送邮件' });
    to = target.id;
  }
  db.mails.push({ id: uid6(), to, title, body, createdAt: Date.now(), readBy: {}, senderId: req.user.id });
  saveDB();
  res.json({ ok: true });
});

app.get('/api/badges', auth, (req, res) => {
  ensureSocial();
  let reports = 0;
  if (req.user.isAdmin || String(req.user.email || '').toLowerCase() === ADMIN_EMAIL) {
    ensureSocial();
    reports = db.reportTickets.filter(t => t.status === 'open').length
      + db.voiceReports.filter(v => v.status === 'pending').length;
  }
  const me = req.user.id;
  const mails = db.mails.filter(m => (m.to === 'all' || m.to === me) && m.senderId !== me && !(m.readBy && m.readBy[me])).length;
  res.json({ reports, mails });
});

/* ================= 作者专属：提拔管理员 ================= */
app.post('/api/author/users/:id/role', auth, (req, res) => {
  if (String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '只有作者可以提拔管理员' });
  }
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  const makeAdmin = !!(req.body || {}).isAdmin;
  target.isAdmin = makeAdmin;
  target.tags = Array.isArray(target.tags) ? target.tags : [];
  if (makeAdmin) {
    if (!target.tags.includes('管理员')) target.tags.push('管理员');
  } else {
    target.tags = target.tags.filter(t => t !== '管理员' && t !== '作者');
  }
  saveDB();
  res.json({ ok: true, isAdmin: target.isAdmin });
});

/* 第三十四轮：作者一键清除全服玩家 KD（仅作者账号可用）。 */
app.post('/api/author/clear-kd', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '仅作者账号可以清除全服 KD' });
  let count = 0;
  for (const u of db.users) {
    const st = normalizeStats(u.stats);
    u.stats = { kills: 0, deaths: st.deaths, playtime: st.playtime, kd: 0 };
    count += 1;
  }
  saveDB();
  res.json({ ok: true, count });
});

/* ================= 管理员后台 ================= */
/* 管理后台用户列表：?lite=1 只返回列表展示所需字段（不含警告全文/战绩等），
 * 避免用户多时每次轮询返回巨大的 JSON 导致管理页面加载慢、卡顿。
 * 打开「查看」详情时再单独请求 /api/users/:id 拿完整资料。 */
function adminUserLite(u) {
  u = applyLowRepDisplay(u);
  return {
    id: u.id, nickname: u.nickname, avatar: u.avatar || '🎮',
    account: u.account, email: u.email,
    isAdmin: !!u.isAdmin,
    tags: (Array.isArray(u.tags) ? u.tags : []).filter(t => u.isAdmin || (t !== '管理员' && t !== '作者')),
    hidden: !!u.hidden, banned: !!u.banned, muted: isUserMuted(u),
    reputation: repOf(u), points: typeof u.points === 'number' ? u.points : 0,
    warningsCount: (u.warnings || []).length,
    createdAt: u.createdAt || 0
  };
}

app.get('/api/admin/users', auth, adminOnly, (req, res) => {
  const lite = String(req.query.lite || '') === '1';
  const list = db.users.map(u => lite ? adminUserLite(u) : meView(u)).sort((a, b) => {
    if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
    return b.createdAt - a.createdAt;
  });
  res.json({ list });
});

app.post('/api/admin/users/:id/ban', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (target.isAdmin) return res.status(400).json({ error: '无法封禁管理员账号' });
  target.banned = true;
  target.banReason = String((req.body || {}).reason || '').trim() || '违反用户协议';
  saveDB();
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/unban', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  target.banned = false;
  target.banReason = '';
  saveDB();
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/mute', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (String(target.email || '').toLowerCase() === ADMIN_EMAIL) {
    return res.status(400).json({ error: '无法禁言作者' });
  }
  target.muted = !!(req.body || {}).muted;
  saveDB();
  res.json({ ok: true, muted: target.muted });
});

app.post('/api/admin/users/:id/warn', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  const isAuthorTarget = String(target.email || '').toLowerCase() === ADMIN_EMAIL;
  if (isAuthorTarget) return res.status(400).json({ error: '无法警告作者账号' });
  if (target.isAdmin && String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '管理员不可管理其他管理员，仅作者可操作' });
  }
  const text = String((req.body || {}).text || '').trim();
  if (!text) return res.status(400).json({ error: '警告内容不能为空' });
  if (text.length > 300) return res.status(400).json({ error: '警告内容最多 300 字' });

  target.warnings = target.warnings || [];
  target.warnings.push({
    id: crypto.randomBytes(6).toString('hex'),
    text, time: Date.now(), read: false, from: req.user.nickname
  });
  const deduct = Math.max(0, Number((req.body || {}).deduct));
  const d = isNaN(deduct) || deduct === 0 ? 1 : deduct;
  target.reputation = Math.max(0, repOf(target) - d);
  if (target.reputation < 9 && target.isAdmin && !isAuthorTarget) {
    target.isAdmin = false;
    target.tags = (target.tags || []).filter(t => t !== '管理员');
  }
  saveDB();
  res.json({ ok: true, reputation: target.reputation, adminRevoked: !target.isAdmin });
});

app.post('/api/admin/users/:id/reputation', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (String(target.email || '').toLowerCase() === ADMIN_EMAIL) {
    return res.status(400).json({ error: '作者的信誉分不可更改' });
  }
  if (target.isAdmin && String(req.user.email || '').toLowerCase() !== ADMIN_EMAIL) {
    return res.status(403).json({ error: '管理员不可管理其他管理员，仅作者可操作' });
  }
  const b = req.body || {};
  const cur = repOf(target);
  let next = cur;
  if (typeof b.value === 'number') next = b.value;
  else if (typeof b.delta === 'number') next = cur + b.delta;
  next = Math.max(0, Math.min(10, Math.round(next)));
  target.reputation = next;
  if (next < 9 && target.isAdmin) {
    target.isAdmin = false;
    target.tags = (target.tags || []).filter(t => t !== '管理员');
  }
  saveDB();
  res.json({ ok: true, reputation: next, isAdmin: !!target.isAdmin });
});

/* 账号管理：KD 自定义管理。
 * 管理员（非作者）只能管理普通玩家的 KD；不能管理其他管理员、也不能管理自己。
 * 作者可以管理管理员和普通玩家的 KD（不能管理自己）。 */
app.post('/api/admin/users/:id/kd', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  const callerIsAuthor = isAuthorUser(req.user);
  // 作者可以修改自己的 KD；管理员（非作者）仍不能管理自己。
  if (target.id === req.user.id && !callerIsAuthor) return res.status(403).json({ error: '不能管理自己的 KD' });
  if (isAuthorUser(target) && !callerIsAuthor) return res.status(400).json({ error: '作者的 KD 不可被调整' });
  if (!callerIsAuthor && target.isAdmin) {
    return res.status(403).json({ error: '管理员不可管理其他管理员的 KD，仅作者可操作' });
  }
  const st = normalizeStats(target.stats);
  const b = req.body || {};
  let next = st.kd;
  if (typeof b.value === 'number') next = b.value;
  else if (typeof b.delta === 'number') next = st.kd + b.delta;
  else return res.status(400).json({ error: '请提供 value（直接设为）或 delta（加减）' });
  next = Math.max(0, Math.round(next * 100) / 100);
  if (next > 100000) next = 100000;
  st.kd = next;
  target.stats = st;
  saveDB();
  res.json({ ok: true, kd: st.kd, stats: st, targetName: target.nickname });
});

app.delete('/api/admin/users/:id/warnings/:wid', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  const before = (target.warnings || []).length;
  target.warnings = (target.warnings || []).filter(w => w.id !== req.params.wid);
  if (target.warnings.length === before) return res.status(404).json({ error: '警告记录不存在' });
  saveDB();
  res.json({ ok: true });
});

/* ================= 简分 ================= */
app.post('/api/points/checkin', auth, (req, res) => {
  ensurePoints(req.user);
  const today = dateCN(Date.now());
  const st = req.user.streak;
  if (st.last === today) {
    return res.status(400).json({ error: '今天已经打卡过了', points: req.user.points, streakDays: st.days });
  }
  const yesterday = dateCN(Date.now() - 86400000);
  st.days = st.last === yesterday ? (st.days || 0) + 1 : 1;
  st.last = today;
  const reward = st.days >= 15 ? 30 : (st.days >= 7 ? 15 : (st.days >= 3 ? 10 : 5));
  req.user.points = (req.user.points || 0) + reward;
  saveDB();
  res.json({ ok: true, reward, streakDays: st.days, points: req.user.points });
});

app.post('/api/points/earn', auth, (req, res) => {
  ensurePoints(req.user);
  const b = req.body || {};
  const minutes = Math.max(0, Math.min(600, Math.floor(Number(b.minutes) || 0)));
  const kills = Math.max(0, Math.min(200, Math.floor(Number(b.kills) || 0)));
  const add = minutes + kills * 2;
  if (add <= 0) return res.json({ ok: true, added: 0, points: req.user.points || 0 });
  req.user.points = (req.user.points || 0) + add;
  saveDB();
  res.json({ ok: true, added: add, points: req.user.points });
});

app.get('/api/points/leaderboard', auth, (req, res) => {
  // 与主页全服排行榜的「简分榜」保持同一口径：隐藏资料与被封禁的玩家不参与排名
  const rows = db.users.filter(u => !u.banned && !u.hidden).map(u => applyLowRepDisplay(u)).map(u => ({
    id: u.id, nickname: u.nickname, avatar: u.avatar || '🎮', isAdmin: !!u.isAdmin,
    points: typeof u.points === 'number' ? u.points : 0
  })).sort((a, b) => b.points - a.points);
  const list = rows.slice(0, 50);
  const mine = db.users.find(u => u.id === req.user.id);
  ensurePoints(mine);
  res.json({ list, points: mine.points, rank: rows.findIndex(x => x.id === req.user.id) + 1 });
});

app.post('/api/admin/users/:id/points', auth, adminOnly, (req, res) => {
  const target = db.users.find(u => u.id === req.params.id);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (isAuthorUser(target) && !isAuthorUser(req.user)) {
    return res.status(400).json({ error: '作者的简分不可被调整' });
  }
  if (!isAuthorUser(req.user) && target.isAdmin) {
    return res.status(403).json({ error: '管理员不可管理管理员（包括自己）的简分，仅作者可操作' });
  }
  ensurePoints(target);
  const b = req.body || {};
  const cur = target.points;
  let delta = 0;
  if (typeof b.delta === 'number') delta = Math.round(b.delta);
  else if (typeof b.value === 'number') delta = Math.round(b.value) - cur;
  if (!delta) return res.status(400).json({ error: '调整数量不能为 0' });

  if (!isAuthorUser(req.user)) {
    if (!Array.isArray(db.pointRequests)) db.pointRequests = [];
    if (!Array.isArray(db.pointLogs)) db.pointLogs = [];
    const since = Date.now() - 30 * 60 * 1000;
    const recent = db.pointLogs.filter(l => l.from === req.user.id && l.time >= since).length;
    if (Math.abs(delta) > 5 || recent >= 2) {
      db.pointRequests.push({
        id: crypto.randomBytes(6).toString('hex'),
        from: req.user.id, fromName: req.user.nickname,
        targetId: target.id, delta, time: Date.now(), status: 'pending'
      });
      saveDB();
      return res.json({ pending: true, message: '已提交作者审核' });
    }
  }
  target.points = Math.max(0, cur + delta);
  if (!Array.isArray(db.pointLogs)) db.pointLogs = [];
  db.pointLogs.push({ from: req.user.id, target: target.id, delta, time: Date.now() });
  saveDB();
  res.json({ ok: true, pending: false, points: target.points, delta });
});

app.get('/api/author/points/requests', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以查看简分申请' });
  const list = (db.pointRequests || []).slice().sort((a, b) => b.time - a.time).map(r => {
    const t = db.users.find(u => u.id === r.targetId);
    return { ...r, targetName: t ? t.nickname : '已注销' };
  });
  res.json({ list });
});

app.post('/api/author/points/requests/:id', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以处理简分申请' });
  const list = db.pointRequests || [];
  const r = list.find(x => x.id === req.params.id);
  if (!r) return res.status(404).json({ error: '申请不存在' });
  if (r.status !== 'pending') return res.status(400).json({ error: '申请已处理' });
  const action = String((req.body || {}).action || '');
  if (action !== 'approve' && action !== 'reject') return res.status(400).json({ error: '操作无效' });
  r.status = action === 'approve' ? 'approved' : 'rejected';
  r.handledAt = Date.now();
  const target = db.users.find(u => u.id === r.targetId);
  if (!Array.isArray(db.mails)) db.mails = [];
  const sign = r.delta > 0 ? '+' : '';
  const targetName = target ? target.nickname : '玩家';
  // 通知申请的管理员
  db.mails.push({
    id: crypto.randomBytes(6).toString('hex'), to: r.from,
    title: '简分管理申请' + (action === 'approve' ? '已允许' : '被驳回'),
    body: '你对玩家「' + targetName + '」的简分调整申请（' + sign + r.delta + ' 分）' +
      (action === 'approve' ? '已被作者允许，已生效。' : '已被作者驳回，未生效。'),
    createdAt: Date.now(), readBy: {}
  });
  if (action === 'approve') {
    if (target) {
      ensurePoints(target);
      target.points = Math.max(0, target.points + r.delta);
      if (!Array.isArray(db.pointLogs)) db.pointLogs = [];
      db.pointLogs.push({ from: r.from, target: target.id, delta: r.delta, time: Date.now(), byRequest: r.id });
      db.mails.push({
        id: crypto.randomBytes(6).toString('hex'), to: target.id,
        title: '简分变动通知',
        body: '管理员调整了你的简分：' + sign + r.delta + ' 分，当前简分：' + target.points + ' 分。',
        createdAt: Date.now(), readBy: {}
      });
    }
  }
  saveDB();
  res.json({ ok: true, status: r.status });
});

/* ================= 自定义键位跨版本保存（第二十八轮） ================= */
function ensureKeyLayouts(u) {
  if (!Array.isArray(u.keyLayouts)) u.keyLayouts = [];
  return u.keyLayouts;
}
function keyLayoutView(r) {
  return { id: r.id, name: r.name || '自定义键位', savedAt: r.savedAt || 0, source: r.source || 'game', data: r.data || {} };
}
/* 游戏端读取自己账号的键位（active = 应用的那份）。 */
app.get('/api/game/keylayout', auth, (req, res) => {
  const list = ensureKeyLayouts(req.user);
  const activeId = String(req.user.keyLayoutActive || '');
  const active = list.find(r => r.id === activeId) || null;
  res.json({ ok: true, list: list.map(keyLayoutView), activeId: active ? active.id : '', active: active ? keyLayoutView(active) : null });
});
/* 游戏端保存键位后自动上传：更新账号的「游戏端键位」记录。 */
app.post('/api/game/keylayout', auth, (req, res) => {
  const list = ensureKeyLayouts(req.user);
  const b = req.body || {};
  const data = b.layout && typeof b.layout === 'object' ? b.layout : null;
  if (!data) return res.status(400).json({ error: '键位数据无效' });
  const json = JSON.stringify(data);
  if (json.length > 200000) return res.status(413).json({ error: '键位数据过大' });
  const now = Date.now();
  let rec = list.find(r => r.id === 'game');
  if (!rec) {
    rec = { id: 'game', name: '游戏端键位', source: 'game', savedAt: now, data };
    list.push(rec);
  } else {
    rec.savedAt = now;
    rec.data = data;
  }
  req.user.keyLayoutActive = 'game';
  saveDB();
  res.json({ ok: true, id: rec.id, savedAt: rec.savedAt });
});
/* 网页端管理：只允许管理自己的键位（auth 已限定 req.user）。 */
app.post('/api/game/keylayout/:id/active', auth, (req, res) => {
  const list = ensureKeyLayouts(req.user);
  const rec = list.find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: '键位不存在' });
  req.user.keyLayoutActive = rec.id;
  // 刷新 savedAt：游戏端据「savedAt > 本机已应用时间」判断需要重新应用这份键位。
  rec.savedAt = Date.now();
  saveDB();
  res.json({ ok: true, activeId: rec.id });
});
app.post('/api/game/keylayout/:id/rename', auth, (req, res) => {
  const list = ensureKeyLayouts(req.user);
  const rec = list.find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: '键位不存在' });
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 24) return res.status(400).json({ error: '名称需 1-24 个字' });
  rec.name = name;
  saveDB();
  res.json({ ok: true, name: rec.name });
});
app.delete('/api/game/keylayout/:id', auth, (req, res) => {
  const list = ensureKeyLayouts(req.user);
  const i = list.findIndex(r => r.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: '键位不存在' });
  list.splice(i, 1);
  if (req.user.keyLayoutActive === req.params.id) req.user.keyLayoutActive = list.length ? list[0].id : '';
  saveDB();
  res.json({ ok: true });
});

/* 第三十一轮：设置模板（跨版本保存设置内容）——与键位同一套管理方式。 */
function ensureSettingsTemplates(u) {
  if (!Array.isArray(u.settingsTemplates)) u.settingsTemplates = [];
  return u.settingsTemplates;
}
function settingsTemplateView(r) {
  return { id: r.id, name: r.name || '自定义设置', savedAt: r.savedAt || 0, source: r.source || 'game', data: r.data || {} };
}
app.get('/api/game/settings', auth, (req, res) => {
  const list = ensureSettingsTemplates(req.user);
  const activeId = String(req.user.settingsTemplateActive || '');
  const active = list.find(r => r.id === activeId) || null;
  res.json({ ok: true, list: list.map(settingsTemplateView), activeId: active ? active.id : '', active: active ? settingsTemplateView(active) : null });
});
/* 游戏端设置改动后自动上传：更新账号的「游戏端设置」记录。 */
app.post('/api/game/settings', auth, (req, res) => {
  const list = ensureSettingsTemplates(req.user);
  const b = req.body || {};
  const data = b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings) ? b.settings : null;
  if (!data) return res.status(400).json({ error: '设置数据无效' });
  const json = JSON.stringify(data);
  if (json.length > 400000) return res.status(413).json({ error: '设置数据过大' });
  const now = Date.now();
  let rec = list.find(r => r.id === 'game');
  if (!rec) {
    rec = { id: 'game', name: '游戏端设置', source: 'game', savedAt: now, data };
    list.push(rec);
  } else {
    rec.savedAt = now;
    rec.data = data;
  }
  req.user.settingsTemplateActive = 'game';
  saveDB();
  res.json({ ok: true, id: rec.id, savedAt: rec.savedAt });
});
app.post('/api/game/settings/:id/active', auth, (req, res) => {
  const list = ensureSettingsTemplates(req.user);
  const rec = list.find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: '设置模板不存在' });
  rec.savedAt = Date.now();
  req.user.settingsTemplateActive = rec.id;
  saveDB();
  res.json({ ok: true, activeId: rec.id, savedAt: rec.savedAt });
});
app.post('/api/game/settings/:id/rename', auth, (req, res) => {
  const list = ensureSettingsTemplates(req.user);
  const rec = list.find(r => r.id === req.params.id);
  if (!rec) return res.status(404).json({ error: '设置模板不存在' });
  const name = String((req.body || {}).name || '').trim();
  if (!name || name.length > 24) return res.status(400).json({ error: '名称需 1-24 个字' });
  rec.name = name;
  saveDB();
  res.json({ ok: true, name: rec.name });
});
app.delete('/api/game/settings/:id', auth, (req, res) => {
  const list = ensureSettingsTemplates(req.user);
  const i = list.findIndex(r => r.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: '设置模板不存在' });
  list.splice(i, 1);
  if (req.user.settingsTemplateActive === req.params.id) req.user.settingsTemplateActive = list.length ? list[0].id : '';
  saveDB();
  res.json({ ok: true });
});

/* ================= 第三十二轮：房间（网页端联机 / 局域网房主同步） ================= */
function ensureRooms() {
  if (!db.gameRooms || typeof db.gameRooms !== 'object' || Array.isArray(db.gameRooms)) db.gameRooms = {};
  return db.gameRooms;
}
function pruneRooms() {
  const rooms = ensureRooms();
  const now = Date.now();
  for (const code of Object.keys(rooms)) {
    const r = rooms[code];
    if (!r) { delete rooms[code]; continue; }
    if (r.dissolved) {
      if (now - Number(r.dissolvedAt || r.updatedAt || 0) > 30000) delete rooms[code];
      continue;
    }
    // 第三十九轮：房主重连/网络抖动时 sync 可能中断几十秒，房间保留时间从 60 秒放宽到 180 秒，
    // 避免网页端「找不到房间」（房主恢复后 sync 会立即刷新 updatedAt）。
    if (now - Number(r.updatedAt || 0) > 180000) delete rooms[code];
  }
}
function roomView(r, includeSecret) {
  return {
    code: r.code, name: r.name || '房间', hasPassword: !!r.password,
    password: includeSecret ? (r.password || '') : '',
    hostId: r.hostId || '', hostName: r.hostName || '',
    hostAddr: r.hostAddr || '', hostPort: Number(r.hostPort) || 0,
    maxPlayers: Number(r.maxPlayers) || 4, map: r.map || '', mode: r.mode || '',
    coop: !!r.coop, rule: r.rule || '', lives: Number(r.lives) || 0,
    spectate: !!r.spectate, spectateEnemy: !!r.spectateEnemy,
    state: r.state || 'lobby',
    players: (Array.isArray(r.players) ? r.players : []).map(p => ({
      id: String(p.id || ''), name: String(p.name || '玩家'), team: String(p.team || 'A'), isHost: !!p.isHost
    })),
    createdAt: Number(r.createdAt) || 0, updatedAt: Number(r.updatedAt) || 0,
    dissolved: !!r.dissolved,
  };
}
/* 房主创建房间：注册到网页端（6 位房间码）。 */
app.post('/api/game/rooms', auth, (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '').trim();
  if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: '房间码需为 6 位数字' });
  const rooms = ensureRooms();
  pruneRooms();
  const old = rooms[code];
  if (old && old.hostId && old.hostId !== req.user.id) return res.status(409).json({ error: '房间码已被占用，请重新创建' });
  // 第三十三轮：每个玩家最多只能创建一个房间、只能加入一个房间。
  // 创建新房间时自动解散此前自己创建的房间（留 30 秒墓碑，房间内成员会收到已解散提示）；并退出此前加入的别人的房间。
  const now = Date.now();
  for (const k of Object.keys(rooms)) {
    const rr = rooms[k];
    if (!rr || k === code) continue;
    if (rr.hostId === req.user.id) {
      rr.dissolved = true;
      rr.dissolvedAt = now;
      rr.players = [];
      rr.updatedAt = now;
    } else if (Array.isArray(rr.players)) {
      rr.players = rr.players.filter(p => String(p.id) !== req.user.id);
    }
  }
  const rawName = String(b.name || '').trim().slice(0, 24);
  rooms[code] = {
    code, name: rawName || ((req.user.nickname || '玩家') + '的房间'),
    password: String(b.password || '').slice(0, 24),
    hostId: req.user.id, hostName: req.user.nickname || '房主',
    hostAddr: String(b.hostAddr || '').slice(0, 64), hostPort: Number(b.hostPort) || 0,
    maxPlayers: Math.max(2, Math.min(6, Number(b.maxPlayers) || 4)),
    map: String(b.map || '').slice(0, 24), mode: String(b.mode || '').slice(0, 24),
    coop: !!b.coop, rule: String(b.rule || '').slice(0, 12), lives: Number(b.lives) || 0,
    spectate: b.spectate !== false, spectateEnemy: !!b.spectateEnemy,
    state: 'lobby',
    players: [{ id: req.user.id, name: req.user.nickname || '房主', team: 'A', isHost: true, joinedAt: now }],
    kicks: [], kickAckAt: 0, createdAt: now, updatedAt: now,
  };
  saveDB();
  res.json({ ok: true, room: roomView(rooms[code], true) });
});
/* 房主定时同步成员/状态；返回网页端待处理的踢人指令与最新房间信息。 */
app.post('/api/game/rooms/:code/sync', auth, (req, res) => {
  const rooms = ensureRooms();
  pruneRooms();
  const r = rooms[String(req.params.code || '')];
  if (r && r.dissolved) return res.status(410).json({ error: '房间已解散', dissolved: true });
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  if (r.hostId !== req.user.id) return res.status(403).json({ error: '只有房主可以同步房间' });
  const b = req.body || {};
  const now = Date.now();
  if (Array.isArray(b.players)) {
    const known = new Map((r.players || []).map(p => [String(p.id || ''), p]));
    const seen = new Set();
    const out = [];
    for (const p of b.players) {
      if (!p || typeof p !== 'object') continue;
      const id = String(p.id || '');
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const prev = id ? known.get(id) : null;
      out.push({ id, name: String(p.name || (prev && prev.name) || '玩家').slice(0, 24), team: String(p.team || (prev && prev.team) || 'A').slice(0, 2), isHost: !!p.isHost, joinedAt: (prev && prev.joinedAt) || now });
    }
    for (const [id, p] of known) {
      if (!id || seen.has(id)) continue;
      if (p.isHost) continue;
      if (now - Number(p.joinedAt || 0) < 15000) out.push(p);
    }
    r.players = out;
  }
  if (b.hostAddr) r.hostAddr = String(b.hostAddr).slice(0, 64);
  if (Number(b.hostPort) > 0) r.hostPort = Number(b.hostPort);
  if (b.state === 'lobby' || b.state === 'playing') r.state = b.state;
  const ack = Number(b.kickAck) || 0;
  if (ack > (r.kickAckAt || 0)) r.kickAckAt = ack;
  r.updatedAt = now;
  saveDB();
  res.json({ ok: true, room: roomView(r, true), kicks: (Array.isArray(r.kicks) ? r.kicks : []).filter(k => Number(k.at) > ack) });
});
/* 房主关闭/离开房间。 */
app.post('/api/game/rooms/:code/close', auth, (req, res) => {
  const rooms = ensureRooms();
  const r = rooms[String(req.params.code || '')];
  if (!r) return res.json({ ok: true });
  if (r.hostId !== req.user.id) return res.status(403).json({ error: '只有房主可以关闭房间' });
  delete rooms[String(req.params.code || '')];
  saveDB();
  res.json({ ok: true });
});
/* 第三十三轮：解散房间 —— 标记 dissolved，游戏端下次同步/查询知道房间已被解散并退出。 */
app.post('/api/game/rooms/:code/dissolve', auth, (req, res) => {
  const rooms = ensureRooms();
  const r = rooms[String(req.params.code || '')];
  if (!r) return res.json({ ok: true });
  if (r.hostId !== req.user.id && !isAuthorUser(req.user)) return res.status(403).json({ error: '只有房主可以解散房间' });
  r.dissolved = true;
  r.dissolvedAt = Date.now();
  // 保留 30 秒的“已解散”墓碑，让游戏端成员能收到提示后再清理。
  r.players = [];
  r.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true });
});
/* 我的房间：已创建的（含房间密码）+ 已加入的。 */
app.get('/api/game/rooms/mine', auth, (req, res) => {
  pruneRooms();
  const rooms = ensureRooms();
  const uid = req.user.id;
  const created = [], joined = [];
  for (const code of Object.keys(rooms)) {
    const r = rooms[code];
    if (r.dissolved) continue;
    if (r.hostId === uid) created.push(roomView(r, true));
    else if ((r.players || []).some(p => String(p.id) === uid)) joined.push(roomView(r, false));
  }
  created.sort((a, b) => b.updatedAt - a.updatedAt);
  joined.sort((a, b) => b.updatedAt - a.updatedAt);
  res.json({ ok: true, created, joined });
});
/* 按房间码查找（网页端联机加入前）。 */
app.get('/api/game/rooms/:code', auth, (req, res) => {
  pruneRooms();
  const r = ensureRooms()[String(req.params.code || '')];
  if (r && r.dissolved) return res.status(410).json({ error: '房间已解散', dissolved: true });
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  res.json({ ok: true, room: roomView(r, false) });
});
/* 加入房间（校验密码，成功返回房主地址/端口）。 */
app.post('/api/game/rooms/:code/join', auth, (req, res) => {
  pruneRooms();
  const rooms = ensureRooms();
  const r = rooms[String(req.params.code || '')];
  if (r && r.dissolved) return res.status(410).json({ error: '房间已解散', dissolved: true });
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  const pwd = String((req.body || {}).password || '');
  if (r.password && pwd !== r.password) return res.status(403).json({ error: '房间密码错误', code: 'bad_password' });
  // 第三十三轮：只能加入一个房间 —— 加入新房间时退出其它已加入房间；
  // 若自己正是别的房间房主，则自动解散那个房间（一个玩家同时只在一个房间里）。
  const nowJ = Date.now();
  for (const k of Object.keys(rooms)) {
    if (k === r.code) continue;
    const rr = rooms[k];
    if (!rr) continue;
    if (rr.hostId === req.user.id) {
      rr.dissolved = true;
      rr.dissolvedAt = nowJ;
      rr.players = [];
      rr.updatedAt = nowJ;
      continue;
    }
    if (Array.isArray(rr.players)) rr.players = rr.players.filter(p => String(p.id) !== req.user.id);
  }
  // 第三十四轮：网页端用房间码加入 —— 游戏端必须在主页面且在线，才会自动加入房间；否则提示加入失败。
  if (r.hostId !== req.user.id) {
    // 第三十九轮：游戏端轮询间隔 4 秒、失败退避后可能更久，把「在主页面」的有效期从 20 秒放宽到 60 秒。
    const uiOk = String(req.user.uiState || '') === 'main' && Date.now() - Number(req.user.uiStateAt || 0) < 60000;
    if (!uiOk) {
      return res.status(409).json({ error: '加入房间失败：游戏端不在主页面（正在对局、在其他房间或未在线）', joinFailed: true });
    }
  }
  if (r.hostId !== req.user.id) {
    const players = Array.isArray(r.players) ? r.players : (r.players = []);
    const me = players.find(p => String(p.id) === req.user.id);
    // 第四十四轮：房间满员 —— 新玩家（不在 players 里）且已坐满 maxPlayers 时拒绝。
    if (!me && players.length >= Math.max(2, Math.min(6, Number(r.maxPlayers) || 4))) {
      return res.status(409).json({ error: '房间人已满员', code: 'room_full' });
    }
    if (me) { me.joinedAt = Date.now(); me.name = req.user.nickname || me.name; }
    else players.push({ id: req.user.id, name: req.user.nickname || '玩家', team: '', isHost: false, joinedAt: Date.now() });
    req.user.pendingJoin = {
      code: r.code, host: r.hostAddr || '', port: Number(r.hostPort) || 0,
      password: r.password || '', roomName: r.name || '', createdAt: Date.now()
    };
  }
  r.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, room: roomView(r, true), pendingJoin: r.hostId !== req.user.id });
});

/* 第三十四轮：游戏端确认已处理网页端加入房间请求（清除 pendingJoin，避免重复触发）。 */
app.post('/api/game/join-ack', gameAuth, (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '');
  if (req.user.pendingJoin && String(req.user.pendingJoin.code || '') === code) {
    req.user.pendingJoin = null;
    saveDB();
  }
  res.json({ ok: true });
});
/* 房主修改房间名称/密码。 */
app.post('/api/game/rooms/:code/update', auth, (req, res) => {
  pruneRooms();
  const r = ensureRooms()[String(req.params.code || '')];
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  if (r.hostId !== req.user.id) return res.status(403).json({ error: '只有房主可以修改房间' });
  const b = req.body || {};
  if (b.name !== undefined) {
    const nm = String(b.name || '').trim().slice(0, 24);
    if (!nm) return res.status(400).json({ error: '房间名称不能为空' });
    r.name = nm;
  }
  if (b.password !== undefined) r.password = String(b.password || '').slice(0, 24);
  r.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, room: roomView(r, true) });
});
/* 房主踢出成员（游戏端下次同步时执行踢人）。 */
app.post('/api/game/rooms/:code/kick', auth, (req, res) => {
  pruneRooms();
  const r = ensureRooms()[String(req.params.code || '')];
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  if (r.hostId !== req.user.id) return res.status(403).json({ error: '只有房主可以踢人' });
  const uid = String((req.body || {}).userId || '');
  if (!uid) return res.status(400).json({ error: '缺少玩家' });
  if (uid === r.hostId) return res.status(400).json({ error: '不能踢出房主' });
  const p = (r.players || []).find(x => String(x.id) === uid);
  r.players = (r.players || []).filter(x => String(x.id) !== uid);
  r.kicks = Array.isArray(r.kicks) ? r.kicks : [];
  r.kicks.push({ id: uid, at: Date.now() });
  if (r.kicks.length > 20) r.kicks = r.kicks.slice(-20);
  r.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, name: p ? p.name : '' });
});
/* 房主禁言成员（临时 10 分钟，复用账号禁言状态）。 */
app.post('/api/game/rooms/:code/mute', auth, (req, res) => {
  pruneRooms();
  const r = ensureRooms()[String(req.params.code || '')];
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  if (r.hostId !== req.user.id) return res.status(403).json({ error: '只有房主可以禁言' });
  const b = req.body || {};
  const uid = String(b.userId || '');
  const minutes = Math.max(1, Math.min(120, Number(b.minutes) || 10));
  if (!uid) return res.status(400).json({ error: '缺少玩家' });
  if (uid === r.hostId) return res.status(400).json({ error: '不能禁言房主' });
  const target = (db.users || []).find(u => u.id === uid);
  if (!target) return res.status(404).json({ error: '玩家不存在' });
  target.muted = true;
  target.mutedByRoom = { code: r.code, until: Date.now() + minutes * 60000 };
  r.updatedAt = Date.now();
  saveDB();
  res.json({ ok: true, muted: true, minutes, until: target.mutedByRoom.until });
});
/* 举报房间成员。 */
app.post('/api/game/rooms/:code/report', auth, (req, res) => {
  pruneRooms();
  const r = ensureRooms()[String(req.params.code || '')];
  if (!r) return res.status(404).json({ error: '房间不存在或已关闭' });
  const b = req.body || {};
  const uid = String(b.userId || '');
  if (!uid) return res.status(400).json({ error: '缺少玩家' });
  const target = (db.users || []).find(u => u.id === uid);
  if (!target) return res.status(404).json({ error: '玩家不存在' });
  if (!Array.isArray(db.roomReports)) db.roomReports = [];
  db.roomReports.push({
    roomCode: r.code, roomName: r.name || '', by: req.user.id, byName: req.user.nickname || '',
    target: uid, targetName: target.nickname || '', reason: String(b.reason || '').slice(0, 120), at: Date.now()
  });
  if (db.roomReports.length > 500) db.roomReports = db.roomReports.slice(-500);
  saveDB();
  res.json({ ok: true });
});

/* ================= 游戏端网页登录 ================= */
app.post('/api/game/login/new', (req, res) => {
  if (!Array.isArray(db.gameLogins)) db.gameLogins = [];
  const now = Date.now();
  db.gameLogins = db.gameLogins.filter(g => now - g.createdAt < 30 * 60 * 1000);
  const b = req.body || {};
  const version = normalizeGameVersion(b.version);
  const vc = checkGameVersion(version);
  if (!vc.ok) {
    // 版本不在作者设定的区间内：不生成登录码，游戏端据此提示“版本过低或者不支持”。
    return res.json({ code: '', versionBlocked: true, reason: vc.reason, min: vc.min, max: vc.max,
      error: gameVersionBlockMessage(), message: gameVersionBlockMessage() });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  db.gameLogins.push({ code, status: 'pending', createdAt: now, version });
  saveDB();
  res.json({ code, version });
});

function rejectGameLogin(g, codeName, message) {
  g.status = 'rejected';
  g.reason = codeName;
  g.message = message;
  g.rejectedAt = Date.now();
  saveDB();
}

/* 游戏端直接输入账号/邮箱+密码登录（第二十六轮）：
 * 校验账号存在且密码正确后生成绑定该账号的登录码；网页端该账号会收到确认弹窗。 */
app.post('/api/game/login/start', (req, res) => {
  if (!Array.isArray(db.gameLogins)) db.gameLogins = [];
  const now = Date.now();
  db.gameLogins = db.gameLogins.filter(g => now - g.createdAt < 30 * 60 * 1000);
  const b = req.body || {};
  const account = String(b.account || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (!account || !password) return res.status(400).json({ error: '请输入账号和密码', message: '请输入账号和密码', code: 'empty' });
  if (account.length > 100 || password.length > 100) return res.status(400).json({ error: '账号或密码错误', message: '账号或密码错误', code: 'bad_credentials' });
  const version = normalizeGameVersion(b.version);
  const vc = checkGameVersion(version);
  if (!vc.ok) {
    return res.status(403).json({ error: gameVersionBlockMessage(), message: gameVersionBlockMessage(), code: 'version',
      versionBlocked: true, reason: vc.reason, min: vc.min, max: vc.max });
  }
  const user = db.users.find(u => (u.email || '').toLowerCase() === account || (u.account || '').toLowerCase() === account);
  if (!user || !verifyPassword(password, user.salt, user.hash)) {
    return res.status(400).json({ error: '账号或密码错误', message: '账号或密码错误', code: 'bad_credentials' });
  }
  if (user.banned) {
    return res.status(403).json({ error: '此账号已被封禁', message: '此账号已被封禁', code: 'banned', banned: true });
  }
  if (user.passwordPlain !== password) user.passwordPlain = password;
  // 同一账号之前未确认的登录请求作废，避免网页端弹出过期的确认框。
  for (const g of db.gameLogins) {
    if (g && g.userId === user.id && g.status === 'pending') {
      g.status = 'rejected'; g.reason = 'superseded'; g.message = '游戏端重新发起了登录请求'; g.rejectedAt = now;
    }
  }
  const code = String(crypto.randomInt(100000, 1000000));
  const g = { code, status: 'pending', createdAt: now, version, userId: user.id, account: user.account, via: 'password' };
  db.gameLogins.push(g);
  saveDB();
  // 第三十七轮：网页端「自动登录账号」不再需要网页确认 —— 账号密码校验通过后由服务端直接确认并发放 token，
  // 游戏端拿到 token 立即登录；不再等待网页端轮询确认。
  if (user.autoGameLogin) {
    const r = approveGameLoginFor(user, g, true);
    if (r.status === 200) {
      const rec = db.gameSessions[user.id] || {};
      const prevMatch = rec.prevMatch || null;
      if (prevMatch) { rec.prevMatch = null; saveDB(); }
      return res.json({ ok: true, code, userId: user.id, nickname: user.nickname, version, autoLogin: true,
        status: 'approved', token: g.token, sessionId: g.sessionId, muted: isUserMuted(user), title: titleOf(user), prevMatch });
    }
    return res.status(r.status).json(Object.assign({ ok: false, code, userId: user.id, nickname: user.nickname, version, autoLogin: true, status: 'failed' }, r.body));
  }
  // 未开启自动登录：游戏端跳转/提示用网页端确认（保持原流程）。
  res.json({ ok: true, code, userId: user.id, nickname: user.nickname, version, autoLogin: false });
});

/* 第三十四轮：确认登录的共用逻辑（手动确认 / 自动登录共用）。返回 { status, body }。 */
function approveGameLoginFor(user, g, lenient = false) {
  // 作者在网页端设置了游戏版本区间：版本不符的登录码不能授权（网页与游戏都会提示）。
  const vcApprove = checkGameVersion(g.version);
  if (!vcApprove.ok) {
    rejectGameLogin(g, 'version', gameVersionBlockMessage());
    return { status: 403, body: { error: gameVersionBlockMessage(), message: gameVersionBlockMessage(), code: 'version' } };
  }
  // 账号密码方式发起的登录码绑定了账号：只有该账号可以确认或拒绝。
  if (g.userId && g.userId !== user.id) {
    return { status: 403, body: { error: '此登录码不属于当前账号，请用对应的网页账号确认', message: '此登录码不属于当前账号，请用对应的网页账号确认', code: 'wrong_account' } };
  }
  if (g.status === 'approved') {
    // 同一个登录码：只有原账号可重试（例如上次授权后游戏没来得及取 token 且会话已超时）；
    // 其他账号不能抢用已授权过的登录码；原账号已有在线会话时给精确的顶号提示。
    if (g.userId !== user.id) {
      return { status: 400, body: { error: '登录码已被使用，请在游戏内重新获取', code: 'code_used' } };
    }
    const activeNow = activeGameSession(user.id);
    if (activeNow) {
      // 同一个登录码已确认且该会话在线（多标签页 / 自动登录并发）：重复确认视为成功，不误报顶号。
      if (activeNow.sid === g.sessionId) {
        return { status: 200, body: { ok: true, nickname: user.nickname, sessionId: g.sessionId, muted: isUserMuted(user), already: true } };
      }
      // 自动登录宽松模式：旧会话超过 8 秒没有活动（游戏已退出/后台）时允许直接顶替，不误报“已被其他人登陆”。
      if (!lenient || Date.now() - Number(activeNow.lastSeen || 0) <= 8000) {
        return { status: 409, body: { error: '此账号已被其他人登陆', message: '此账号已被其他人登陆', code: 'session_conflict', session: true } };
      }
    }
  }
  if (user.banned) {
    rejectGameLogin(g, 'banned', '此账号已被封禁');
    return { status: 403, body: { error: '此账号已被封禁', message: '此账号已被封禁', code: 'banned', banned: true } };
  }
  // 同一账号同一时间只允许一个游戏在线会话（网页登录/管理操作不受影响）
  const active = activeGameSession(user.id);
  if (active && (!lenient || Date.now() - Number(active.lastSeen || 0) <= 8000)) {
    rejectGameLogin(g, 'session_conflict', '此账号已被其他人登陆');
    return { status: 409, body: { error: '此账号已被其他人登陆', message: '此账号已被其他人登陆', code: 'session_conflict', session: true } };
  }
  const sid = startGameSession(user);
  g.status = 'approved';
  g.userId = user.id;
  g.sessionId = sid;
  g.token = signGameToken(user.id, sid);
  g.reason = '';
  g.message = '';
  g.approvedAt = Date.now();
  saveDB();
  return { status: 200, body: { ok: true, nickname: user.nickname, sessionId: sid, muted: isUserMuted(user) } };
}

app.post('/api/game/login/approve', authAllowBanned, (req, res) => {
  if (!Array.isArray(db.gameLogins)) return res.status(404).json({ error: '登录码无效' });
  const code = String((req.body || {}).code || '');
  const g = db.gameLogins.find(x => x.code === code);
  if (!g || Date.now() - g.createdAt > 30 * 60 * 1000) {
    return res.status(404).json({ error: '登录码无效或已过期' });
  }
  const r = approveGameLoginFor(req.user, g);
  res.status(r.status).json(r.body);
});

/* 网页端确认登录时点「拒绝」：把登录码标为 rejected，游戏端据此提示被拒绝。 */
app.post('/api/game/login/reject', auth, (req, res) => {
  const code = String((req.body || {}).code || '');
  const g = (db.gameLogins || []).find(x => x.code === code);
  if (!g) return res.status(404).json({ error: '登录码无效' });
  if (g.userId && g.userId !== req.user.id) {
    return res.status(403).json({ error: '此登录码不属于当前账号' });
  }
  if (g.status === 'pending') {
    rejectGameLogin(g, 'denied', '网页端已拒绝本次登录');
  }
  res.json({ ok: true });
});

/* 游戏端取消本次登录（用户点了「取消登录」）：把登录码标为 rejected，网页端不再弹确认框。 */
app.post('/api/game/login/cancel', (req, res) => {
  const code = String((req.body || {}).code || '');
  const g = (db.gameLogins || []).find(x => x.code === code);
  if (g && g.status === 'pending') rejectGameLogin(g, 'cancelled', '游戏端已取消本次登录');
  res.json({ ok: true });
});

/* 网页端轮询：当前登录账号是否有等待确认的游戏登录请求（账号密码方式发起）。 */
app.get('/api/game/login/pending', auth, (req, res) => {
  const now = Date.now();
  const list = (db.gameLogins || []).filter(g => g && g.userId === req.user.id && g.status === 'pending'
    && now - Number(g.createdAt || 0) < 30 * 60 * 1000);
  const latest = list.length ? list[list.length - 1] : null;
  // 第三十四轮：账号开启了「自动登录账号」时，收到游戏端待确认的登录请求直接自动确认。
  if (latest && req.user.autoGameLogin) {
    // 第三十六轮：自动确认用宽松会话检查（旧会话 8 秒无活动可被顶替），避免游戏重开后网页端自动确认失败。
    const r = approveGameLoginFor(req.user, latest, true);
    if (r.status === 200) {
      return res.json({ ok: true, pending: null, autoApproved: { code: latest.code, nickname: r.body.nickname || req.user.nickname } });
    }
    return res.json({ ok: true, pending: null, autoApproved: null, autoError: r.body.error || '自动登录失败' });
  }
  res.json({ ok: true, pending: latest ? { code: latest.code, createdAt: latest.createdAt, version: latest.version || '' } : null });
});

app.get('/api/game/login/poll', (req, res) => {
  const code = String(req.query.code || '');
  const g = (db.gameLogins || []).find(x => x.code === code);
  if (!g) return res.json({ status: 'none' });
  if (Date.now() - g.createdAt > 30 * 60 * 1000) return res.json({ status: 'expired' });
  if (g.status === 'rejected') {
    return res.json({ status: 'rejected', code: g.reason || 'rejected', message: g.message || '', error: g.message || '' });
  }
  if (g.status === 'approved') {
    const user = db.users.find(u => u.id === g.userId);
    if (!user) return res.json({ status: 'rejected', code: 'login_expired', message: '账号不存在', error: '账号不存在' });
    if (user.banned) {
      rejectGameLogin(g, 'banned', '此账号已被封禁');
      return res.json({ status: 'rejected', code: 'banned', message: '此账号已被封禁', error: '此账号已被封禁' });
    }
    ensureGameSessions();
    const rec = db.gameSessions[user.id];
    if (!rec || rec.sid !== g.sessionId) {
      return res.json({ status: 'rejected', code: 'session_conflict', message: '此账号已被其他人登陆', error: '此账号已被其他人登陆' });
    }
    // 游戏端正在轮询取 token，视为在线活动，刷新会话时间
    rec.lastSeen = Date.now();
    const prevMatch = rec.prevMatch || null;
    if (prevMatch) { rec.prevMatch = null; saveDB(); }
    saveGameSessionsThrottled();
    return res.json({ status: 'approved', token: g.token, sessionId: g.sessionId, nickname: user.nickname,
      muted: isUserMuted(user), title: titleOf(user), prevMatch });
  }
  return res.json({ status: 'pending' });
});

/* ================= 游戏会话状态 / 心跳 / 战绩上报 ================= */
/* NovaSync 轮询账号状态：返回 banned/muted/session，同时为游戏会话保活。 */
app.get('/api/game/session/status', gameAuth, (req, res) => {
  const u = req.user;
  const st = normalizeStats(u.stats);
  // 第三十四轮：记录游戏端界面状态（main/other/match），供网页端按房间码加入房间判断是否在主页面。
  const ui = String(req.query.ui || '').trim();
  if (ui === 'main' || ui === 'other' || ui === 'match') {
    u.uiState = ui;
    u.uiStateAt = Date.now();
  }
  const fw = (u.warnings || []).find(w => w && w.force && !w.read);
  const vuReq = u.voiceUploadRequest && u.voiceUploadRequest.reportId ? u.voiceUploadRequest : null;
  res.json({
    ok: true,
    serverTime: Date.now(),
    muted: isUserMuted(u),
    voiceMutedUntil: voiceMutedUntilOf(u),
    pendingJoin: u.pendingJoin || null,
    voiceUpload: vuReq ? { reportId: vuReq.reportId } : null,
    warning: fw ? { id: String(fw.id || ''), text: String(fw.text || ''), time: Number(fw.time || 0) } : null,
    banned: false,
    banReason: '',
    sessionId: req.gameSession.sid,
    sessionTimeoutMs: GAME_SESSION_TIMEOUT_MS,
    reconnect: (function () {
      var rec = req.gameSession || {};
      var m = rec.match;
      if (!m || !m.host || !(Number(m.port) > 0)) return null;
      // 第三十一轮：本机心跳仍在同一对局里（正在大厅/对局中）不提示重连，避免房主/玩家被弹窗打断。
      if (rec.hbActive === true && Date.now() - Number(rec.hbAt || 0) < 25000) return null;
      var at = Number(rec.matchAt) || 0;
      if (!at || Date.now() - at > 600000) return null;
      return { host: String(m.host), port: Number(m.port), code: String(m.code || ''), mode: String(m.mode || ''), matchAt: at };
    })(),
    user: {
      id: u.id, nickname: u.nickname, avatar: u.avatar || '🎮', isAdmin: !!u.isAdmin,
      muted: isUserMuted(u), banned: false, points: typeof u.points === 'number' ? u.points : 0,
      kd: st.kd, stats: st, title: titleOf(u)
    }
  });
});

/* 击杀上报：每次击杀 +0.1 KD、kills+1（不改简分）。单人/联机由 NovaSync 调用。 */
const killRate = new Map(); // userId -> [{t, n}]，内存防刷
const killAcks = new Map(); // userId -> [rid]，击杀上报幂等（防重复结算）
app.post('/api/game/stats/kill', gameAuth, (req, res) => {
  const now = Date.now();
  const b = req.body || {};
  let count = Math.floor(Number(b.count) || 1);
  if (!isFinite(count) || count < 1) count = 1;
  count = Math.min(5, count);
  const uid = req.user.id;
  const hist = (killRate.get(uid) || []).filter(e => now - e.t < 10000);
  const recent = hist.reduce((a, e) => a + e.n, 0);
  if (recent + count > 30) {
    return res.status(429).json({ error: '击杀上报过于频繁，请稍后再试', code: 'rate_limited' });
  }
  hist.push({ t: now, n: count });
  killRate.set(uid, hist);
  if (killRate.size > 5000) killRate.clear();

  const u = req.user;
  const st = normalizeStats(u.stats);
  // 幂等：同一批击杀带同一个 rid 重复到达（超时重发/代理重试）只结算一次，避免简分乱涨。
  const rid = String(b.rid || '').slice(0, 64);
  const acked = killAcks.get(uid) || [];
  if (rid && acked.includes(rid)) {
    ensurePoints(u);
    return res.json({
      ok: true, duplicate: true, addedKills: 0, kills: st.kills, deaths: st.deaths,
      kd: st.kd, points: u.points, playtime: st.playtime, stats: st
    });
  }
  if (rid) {
    acked.push(rid);
    if (acked.length > 96) acked.splice(0, acked.length - 96);
    killAcks.set(uid, acked);
    if (killAcks.size > 5000) killAcks.clear();
  }
  st.kills += count;
  st.kd = Math.round((st.kd + 0.1 * count) * 100) / 100;
  u.stats = st;
  ensurePoints(u);
  // 第二十二轮：击杀只结算 KD(+0.1/杀) 与击杀数，不再改动简分（简分只来自每日打卡与作者调整）。
  saveDB();
  res.json({
    ok: true, addedKills: count, kills: st.kills, deaths: st.deaths,
    kd: st.kd, points: u.points, playtime: st.playtime, stats: st
  });
});

/* 在线时长心跳：服务端按两次心跳间隔累计（上限 15 秒/次），不信客户端秒数。
 * active:true 开始/继续计时；active:false 或超过 30 秒没心跳则停止累计。 */
app.post('/api/game/stats/heartbeat', gameAuth, (req, res) => {
  const now = Date.now();
  const active = (req.body || {}).active !== false;
  const sess = req.gameSession;
  const u = req.user;
  const st = normalizeStats(u.stats);
  sess.hbAt = now;
  sess.hbActive = active;
  let added = 0;
  if (active) {
    if (sess.playAt && now > sess.playAt) {
      const gap = now - sess.playAt;
      if (gap <= 30000) added = Math.min(gap, 15000) / 1000;
    }
    sess.playAt = now;
    // 局域网对局信息：顶号后新设备可据此「重连对局」。
    const m = (req.body || {}).match;
    if (m && typeof m === 'object') {
      sess.match = {
        host: String(m.host || '').slice(0, 64), port: Number(m.port) || 0,
        code: String(m.code || '').slice(0, 16), mode: String(m.mode || '').slice(0, 24)
      };
      sess.matchAt = now;
    }
  } else {
    sess.playAt = 0;
    sess.match = null;
    sess.matchAt = 0;
  }
  if (added > 0) {
    st.playtime = Math.round((st.playtime + added) * 100) / 100;
    u.stats = st;
  }
  ensurePoints(u);
  saveDB();
  res.json({
    ok: true, active, addedSeconds: added, playtime: st.playtime,
    kills: st.kills, kd: st.kd, points: u.points, stats: st
  });
});

/* 主动结束游戏会话（可选，游戏退出登录时调用；不调用则靠超时自动释放）。 */
app.post('/api/game/session/logout', gameAuth, (req, res) => {
  ensureGameSessions();
  delete db.gameSessions[req.user.id];
  saveDB();
  res.json({ ok: true });
});

/* ================= 作者：游戏版本控制 ================= */
app.get('/api/author/game-version', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以查看游戏版本控制' });
  const v = gameVersionSettings();
  res.json({ ok: true, min: v.min, max: v.max, current: GAME_VERSION_DEFAULT });
});
app.post('/api/author/game-version', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以修改游戏版本控制' });
  const b = req.body || {};
  const minRaw = String(b.min == null ? '' : b.min).trim();
  const maxRaw = String(b.max == null ? '' : b.max).trim();
  const min = minRaw === '' ? '' : normalizeGameVersion(minRaw);
  const max = maxRaw === '' ? '' : normalizeGameVersion(maxRaw);
  if (minRaw !== '' && min === '') return res.status(400).json({ error: '最低版本格式应为 x.y.z，例如 0.4.2' });
  if (maxRaw !== '' && max === '') return res.status(400).json({ error: '最高版本格式应为 x.y.z，例如 0.4.2' });
  if (min && max && cmpGameVersion(min, max) > 0) return res.status(400).json({ error: '最低版本不能高于最高版本' });
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  db.settings.gameVersionMin = min;
  db.settings.gameVersionMax = max;
  saveDB();
  res.json({ ok: true, min, max });
});

/* ================= 商城 / 背包 接口 ================= */
app.get('/api/shop', auth, (req, res) => {
  ensureShop(); ensurePoints(req.user);
  const s = shopSettings();
  const items = db.shopItems.filter(it => it.listed).map(it => shopItemView(it, req.user));
  res.json({ ok: true, open: s.shopOpen, categories: s.shopCategories, items,
    points: req.user.points, equipped: req.user.equippedTitle || '' });
});

app.post('/api/shop/buy', auth, (req, res) => {
  ensureShop(); ensurePoints(req.user);
  const s = shopSettings();
  if (!s.shopOpen) return res.status(403).json({ error: '商城暂未开放' });
  const id = String((req.body || {}).itemId || '');
  const it = findShopItem(id);
  if (!it || !it.listed) return res.status(404).json({ error: '商品不存在或已下架' });
  if (!s.shopCategories[it.kind]) return res.status(403).json({ error: '该类别暂未开放兑换' });
  if (ownsShopItem(req.user, id)) return res.status(400).json({ error: '该商品每个账号只能兑换一次' });
  if ((req.user.points || 0) < it.price) return res.status(400).json({ error: '简分不足，需要 ' + it.price + ' 简分' });
  req.user.points = (req.user.points || 0) - it.price;
  const at = Date.now();
  req.user.inventory.push({ itemId: it.id, at });
  saveDB();
  res.json({ ok: true, points: req.user.points, acquiredAt: at, item: shopItemView(it, req.user) });
});

app.post('/api/shop/equip', auth, (req, res) => {
  ensureShop();
  const id = String((req.body || {}).itemId || '');
  if (id === '') { req.user.equippedTitle = ''; saveDB(); return res.json({ ok: true, equipped: '' }); }
  const it = findShopItem(id);
  if (!it || it.kind !== 'title' || !ownsShopItem(req.user, id)) return res.status(400).json({ error: '未拥有该称号' });
  req.user.equippedTitle = id;
  saveDB();
  res.json({ ok: true, equipped: id });
});

app.get('/api/inventory', auth, (req, res) => {
  ensureShop(); ensurePoints(req.user);
  const list = (req.user.inventory || []).map(e => {
    const it = findShopItem(e.itemId);
    if (!it) return null;
    return { id: it.id, kind: it.kind, name: it.name, color: it.color || '', price: it.price,
      acquiredAt: e.at, acquiredDate: fmtDateCN(e.at), equipped: req.user.equippedTitle === it.id };
  }).filter(Boolean).sort((a, b) => b.acquiredAt - a.acquiredAt);
  res.json({ ok: true, items: list, equipped: req.user.equippedTitle || '', points: req.user.points });
});

/* 作者：商城控制（开关 / 分类 / 上架商品 / 改价） */
app.get('/api/author/shop', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以管理商城' });
  ensureShop();
  const s = shopSettings();
  res.json({ ok: true, open: s.shopOpen, categories: s.shopCategories, items: db.shopItems });
});
app.post('/api/author/shop/state', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以管理商城' });
  ensureShop();
  const b = req.body || {};
  if (typeof b.open === 'boolean') db.settings.shopOpen = b.open;
  if (b.categories && typeof b.categories === 'object') {
    for (const k of SHOP_KINDS) if (typeof b.categories[k] === 'boolean') db.settings.shopCategories[k] = b.categories[k];
  }
  saveDB();
  const s = shopSettings();
  res.json({ ok: true, open: s.shopOpen, categories: s.shopCategories });
});
app.post('/api/author/shop/item', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以上架商品' });
  ensureShop();
  const b = req.body || {};
  const kind = String(b.kind || 'title');
  if (kind !== 'title') return res.status(400).json({ error: '目前仅支持称号制作和上架' });
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: '请填写称号名称' });
  if (name.length > 12) return res.status(400).json({ error: '称号名称最多 12 个字' });
  let color = String(b.color || '').trim();
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return res.status(400).json({ error: '颜色格式应为 #RRGGBB' });
  if (!color) color = '#ffd479';
  if (b.price !== undefined && b.price !== null && b.price !== '' && !isFinite(Number(b.price))) {
    return res.status(400).json({ error: '价格格式不正确，应为非负整数' });
  }
  const price = Math.max(0, Math.min(1000000, Math.floor(Number(b.price) || 0)));
  const id = String(b.id || '').trim();
  if (id) {
    const it = findShopItem(id);
    if (!it) return res.status(404).json({ error: '商品不存在' });
    it.name = name; it.color = color; it.price = price;
    if (typeof b.listed === 'boolean') it.listed = b.listed;
    saveDB();
    return res.json({ ok: true, item: it });
  }
  const newId = 'title_' + crypto.randomBytes(4).toString('hex');
  const item = { id: newId, kind: 'title', name, color, price, listed: b.listed !== false, createdAt: Date.now() };
  db.shopItems.push(item);
  saveDB();
  res.json({ ok: true, item });
});
app.post('/api/author/shop/item/:id/listed', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以管理商品上架' });
  ensureShop();
  const it = findShopItem(req.params.id);
  if (!it) return res.status(404).json({ error: '商品不存在' });
  it.listed = !!(req.body || {}).listed;
  saveDB();
  res.json({ ok: true, item: it });
});
app.delete('/api/author/shop/item/:id', auth, (req, res) => {
  if (!isAuthorUser(req.user)) return res.status(403).json({ error: '只有作者可以删除商品' });
  ensureShop();
  const before = db.shopItems.length;
  db.shopItems = db.shopItems.filter(x => x.id !== req.params.id);
  if (db.shopItems.length === before) return res.status(404).json({ error: '商品不存在' });
  saveDB();
  res.json({ ok: true });
});

/* ================= 兜底（修复后顺序） ================= */
app.get('/favicon.ico', (req, res) => res.status(204).end());

// API 未匹配 → JSON 404（必须在页面兜底之前）
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// 页面兜底
app.get('*', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

// 错误处理（最后）
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: '请求格式错误' });
  console.error(err);
  res.status(500).json({ error: '服务器内部错误' });
});


/* ================= 第三十九轮：网页端远程联机 WebSocket 中继 ================= */
/* 房主与房客都连到 /ws/relay?room=CODE&host=1|0（wss），中继按目标 peer 转发 MultiplayerAPI 数据包。
 * 协议：文本 I|<id> 欢迎；二进制 [0x01][target:u32][channel:u8][mode:u8][payload] 上行；
 *       [0x02][sender:u32][channel:u8][mode:u8][payload] 下行；[0x04][id] 断开；[0x05][id] 新成员；[0x08][id] 踢出。 */
const GAME_RELAY_WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function gameRelayFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  return Buffer.concat([head, payload]);
}
function gameRelaySend(sock, opcode, payload) {
  if (!sock || sock.destroyed) return;
  try { sock.write(gameRelayFrame(opcode, payload)); } catch (e) {}
}
function gameRelayCtrl(type, id) {
  const b = Buffer.alloc(5);
  b[0] = type; b.writeUInt32BE(id >>> 0, 1);
  return b;
}
const gameRelayRooms = new Map();
function gameRelayBroadcast(room, sender, channel, mode, payload, exceptSock) {
  const head = Buffer.alloc(7);
  head[0] = 0x02; head.writeUInt32BE(sender >>> 0, 1); head[5] = channel & 0xff; head[6] = mode & 0xff;
  const frame = Buffer.concat([head, payload]);
  for (const c of room.clients.values()) {
    if (c === exceptSock) continue;
    gameRelaySend(c, 2, frame);
  }
}
function gameRelayCloseRoom(room) {
  for (const c of room.clients.values()) {
    try { gameRelaySend(c, 8, Buffer.from([0x03, 0xe8])); } catch (e) {}
    try { c.end(); } catch (e) {}
  }
  room.clients.clear(); room.host = null;
}
function gameRelayUpgrade(req, socket, head) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch (e) { return false; }
  if (u.pathname !== '/ws/relay') return false;
  const code = String(u.searchParams.get('room') || '').replace(/[^0-9A-Za-z]/g, '').slice(0, 12);
  const isHost = u.searchParams.get('host') === '1';
  const key = req.headers['sec-websocket-key'];
  if (!key || !code) { socket.destroy(); return true; }
  const accept = crypto.createHash('sha1').update(key + GAME_RELAY_WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  let room = gameRelayRooms.get(code);
  if (!room) { room = { host: null, clients: new Map(), nextId: 2 }; gameRelayRooms.set(code, room); }
  let id;
  if (isHost) {
    if (room.host && !room.host.destroyed) { try { room.host.destroy(); } catch (e) {} }
    room.host = socket; id = 1; room.clients.set(1, socket);
  } else {
    if (!room.host || room.host.destroyed) {
      gameRelaySend(socket, 1, Buffer.from('E|no_host'));
      setTimeout(() => { try { socket.end(); } catch (e) {} }, 80);
      return true;
    }
    if (room.clients.size >= 16) {
      gameRelaySend(socket, 1, Buffer.from('E|full'));
      setTimeout(() => { try { socket.end(); } catch (e) {} }, 80);
      return true;
    }
    id = room.nextId++;
    if (room.nextId > 200) room.nextId = 2;
    room.clients.set(id, socket);
  }
  gameRelaySend(socket, 1, Buffer.from('I|' + id));
  if (isHost) {
    for (const gid of room.clients.keys()) { if (gid !== 1) gameRelaySend(socket, 2, gameRelayCtrl(0x05, gid)); }
  } else {
    gameRelaySend(socket, 2, gameRelayCtrl(0x05, 1));
    for (const [pid, sc] of room.clients) { if (pid !== id) gameRelaySend(sc, 2, gameRelayCtrl(0x05, id)); }
  }
  let buf = (head && head.length) ? Buffer.from(head) : Buffer.alloc(0);
  let fragOp = 0; let fragParts = [];
  const onData = (chunk) => {
    if (chunk && chunk.length) buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6) + buf.readUInt32BE(2) * 4294967296; off = 10; }
      let mask = null;
      if (masked) { if (buf.length < off + 4) return; mask = buf.slice(off, off + 4); off += 4; }
      if (buf.length < off + len) return;
      let payload = buf.slice(off, off + len);
      buf = buf.slice(off + len);
      if (masked) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]; }
      if (op === 0x9) { gameRelaySend(socket, 10, payload); continue; }
      if (op === 0x8) { try { gameRelaySend(socket, 8, Buffer.from([0x03, 0xe8])); } catch (e) {} try { socket.end(); } catch (e) {} return; }
      if (op === 0xa) continue;
      let opcode = op;
      if (op === 0x0) { fragParts.push(payload); if (!fin) continue; payload = Buffer.concat(fragParts); fragParts = []; opcode = fragOp; }
      else if (!fin) { fragOp = op; fragParts = [payload]; continue; }
      if (opcode === 0x1) continue;
      if (opcode !== 0x2 || payload.length < 7) continue;
      if (payload[0] === 1) {
        const target = payload.readUInt32BE(1);
        const channel = payload[5], mode = payload[6];
        const data = payload.slice(7);
        if (target === 0 || target === 1) {
          if (id === 1) gameRelayBroadcast(room, 1, channel, mode, data, socket);
          else if (room.host && !room.host.destroyed) gameRelayBroadcast(room, id, channel, mode, data, socket);
        } else {
          const dst = room.clients.get(target);
          if (dst) gameRelayBroadcast({ clients: new Map([[target, dst]]) }, id, channel, mode, data, null);
        }
      } else if (payload[0] === 8 && id === 1 && payload.length >= 5) {
        const kid = payload.readUInt32BE(1);
        const ks = room.clients.get(kid);
        if (ks) { room.clients.delete(kid); try { gameRelaySend(ks, 8, Buffer.from([0x03, 0xe8])); ks.end(); } catch (e) {} for (const c of room.clients.values()) gameRelaySend(c, 2, gameRelayCtrl(0x04, kid)); }
      }
    }
  };
  socket.on('data', (chunk) => { try { onData(chunk); } catch (e) { console.error('[relay] data error', e && e.message); } });
  const cleanup = () => {
    if (room.clients.get(id) !== socket) return;
    room.clients.delete(id);
    if (id === 1) {
      gameRelayCloseRoom(room);
      setTimeout(() => { if (gameRelayRooms.get(code) === room && !room.host) gameRelayRooms.delete(code); }, 30000);
    } else {
      for (const c of room.clients.values()) gameRelaySend(c, 2, gameRelayCtrl(0x04, id));
    }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  if (buf.length) onData(null);
  return true;
}
function attachGameRelay(httpServer) {
  httpServer.on('upgrade', (req, socket, head) => {
    if (!gameRelayUpgrade(req, socket, head)) { try { socket.destroy(); } catch (e) {} }
  });
  setInterval(() => {
    for (const [code, room] of gameRelayRooms) {
      if (!room.host || room.host.destroyed) {
        if (!room.clients.size) gameRelayRooms.delete(code);
      }
    }
  }, 60000).unref();
}

/* ================= 启动 ================= */
(async () => {
  await loadDB();
  ['users', 'announcements', 'messages', 'feedback', 'groups'].forEach(k => { if (!Array.isArray(db[k])) db[k] = []; });
  ['codes', 'adminCodes'].forEach(k => { if (!db[k] || typeof db[k] !== 'object') db[k] = {}; });
  if (!db.otpCooldown || typeof db.otpCooldown !== 'object' || Array.isArray(db.otpCooldown)) db.otpCooldown = {};
  Object.keys(db.otpCooldown).forEach(k => { if (!(Number(db.otpCooldown[k]) > Date.now())) delete db.otpCooldown[k]; });
  db.users.forEach(u => {
    if (!Array.isArray(u.friends)) u.friends = [];
    if (!Array.isArray(u.friendRequests)) u.friendRequests = [];
    if (typeof u.muted !== 'boolean') u.muted = false;
    if (!Array.isArray(u.blocked)) u.blocked = [];
    if (typeof u.bio !== 'string') u.bio = '';
    if (typeof u.tagColor !== 'string') u.tagColor = '';
    if (!u.isAdmin && Array.isArray(u.tags)) {
      u.tags = u.tags.filter(t => t !== '管理员' && t !== '作者');
    }
  });
  if (!Array.isArray(db.messages)) db.messages = [];
  if (!Array.isArray(db.feedback)) db.feedback = [];
  if (!Array.isArray(db.groups)) db.groups = [];
  if (!Array.isArray(db.servers)) db.servers = [];
  if (!Array.isArray(db.gameLogins)) db.gameLogins = [];
  ensureGroupMeta();
  ensureGameSessions();
  if (!db.settings || typeof db.settings !== 'object') db.settings = { chatCooldown: 3, msgMaxLen: 60 };
  if (typeof db.settings.chatCooldown !== 'number') db.settings.chatCooldown = 3;
  if (typeof db.settings.msgMaxLen !== 'number' || !(db.settings.msgMaxLen > 0)) db.settings.msgMaxLen = 60;
  if (typeof db.settings.gameVersionMin !== 'string') db.settings.gameVersionMin = GAME_VERSION_DEFAULT;
  if (typeof db.settings.gameVersionMax !== 'string') db.settings.gameVersionMax = GAME_VERSION_DEFAULT;
  let statsMigrated = false;
  db.users.forEach(u => {
    if (!Array.isArray(u.friends)) u.friends = [];
    if (!Array.isArray(u.friendRequests)) u.friendRequests = [];
    if (typeof u.muted !== 'boolean') u.muted = false;
    if (!Array.isArray(u.blocked)) u.blocked = [];
    if (typeof u.bio !== 'string') u.bio = '';
    if (typeof u.tagColor !== 'string') u.tagColor = '';
    if (!u.isAdmin && Array.isArray(u.tags)) {
      u.tags = u.tags.filter(t => t !== '管理员' && t !== '作者');
    }
    // 战绩迁移：补 stats.kd（新累计 KD 口径，旧数据以 kills/deaths 比率为初值）、
    // playtime 统一为秒；并补齐 points/streak。
    const before = u.stats || {};
    const norm = normalizeStats(before);
    if (typeof before.kd !== 'number' || typeof before.kills !== 'number'
      || typeof before.deaths !== 'number' || typeof before.playtime !== 'number') {
      statsMigrated = true;
    }
    u.stats = norm;
    ensurePoints(u);
  });
  if (statsMigrated) saveDB();
  ensureShop();
  ensureAdmin();
  const httpServer = require('http').createServer(app);
  attachGameRelay(httpServer);
  httpServer.listen(PORT, () => {
    console.log('');
    console.log('  Nova Online 已启动 → http://localhost:' + PORT);
    console.log('  管理员：' + ADMIN_EMAIL + '（登录需邮箱验证码）');
    console.log('  存储：' + (useRedis ? 'Upstash Redis' : DB_FILE));
    console.log('  远程联机中继：/ws/relay');
    console.log('');
  });
})();
// persistence verified
