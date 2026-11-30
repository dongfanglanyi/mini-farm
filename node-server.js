#!/usr/bin/env node
'use strict';

/**
 * 小小农场 · 联机服务器（Node.js 20 移植版）
 * 零第三方依赖：仅使用 http / crypto / fs。
 * 账号持久化：配置 Upstash Redis REST 时存到 Redis，否则落到本地临时目录文件。
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COLS = 6;
const ROWS = 4;
const PORT = parseInt(process.env.PORT, 10) || 8000;
const PAGE = path.join(__dirname, 'farm-game.html');

const CROP_ORDER = ['wheat', 'carrot', 'strawberry', 'corn', 'tomato', 'pumpkin', 'watermelon', 'star'];
const CROPS = new Set(CROP_ORDER);
const PLOTS = COLS * ROWS;
const ONLINE_LIMIT = 12;        // 超过多少秒没同步就算离线
const TARGET_ONLINE_LIMIT = 6;  // 偷菜时对方必须在线
const STEAL_DISTANCE = 1.35;
const STEAL_COOLDOWN = 1.2;
const PLOT_LOCK = 8;
const CHAT_LIMIT = 50;          // 全服聊天记录最多保留条数
const CHAT_SYNC_LIMIT = 30;     // 每次下发条数
const CHAT_COOLDOWN = 1.2;      // 同一玩家发言间隔
const ADMIN_TOKEN_TTL = 30 * 60;

const PLAYERS = new Map();
const PLOT_STOLEN_AT = new Map();
const CHAT = [];
let CHAT_SEQ = 0;
const ADMIN_TOKENS = new Map(); // 管理员令牌 -> 过期时间戳

function now() {
  return Date.now() / 1000;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function pyStr(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  return String(v);
}

function pyFloat(v) {
  if (typeof v === 'number') {
    if (Number.isNaN(v)) throw new Error('float');
    return v;
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) throw new Error('float');
    const n = Number(s);
    if (Number.isNaN(n)) throw new Error('float');
    return n;
  }
  throw new Error('float');
}

function pyInt(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('int');
    return Math.trunc(v);
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^[+-]?\d+$/.test(s)) throw new Error('int');
    return parseInt(s, 10);
  }
  throw new Error('int');
}

// Python str.isprintable 的近似：过滤控制符/格式符/私用区/分隔符（空格除外）。
const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/u;

function printableOnly(s) {
  return Array.from(s).filter((ch) => !NON_PRINTABLE.test(ch)).join('');
}

function sanitizeName(name) {
  let s = printableOnly(pyStr(name).trim());
  if (!s) s = '农夫' + (100 + Math.floor(Math.random() * 900));
  return Array.from(s).slice(0, 10).join('');
}

function accountName(raw) {
  const s = printableOnly(pyStr(raw).trim());
  return Array.from(s).slice(0, 12).join('');
}

function credentialsError(name, password) {
  if (Array.from(name).length < 2 || Array.from(name).length > 12) {
    return '用户名需要 2-12 个字符';
  }
  if (Array.from(password).length < 4 || Array.from(password).length > 32) {
    return '密码至少需要 4 位';
  }
  return null;
}

function toInt(value, fallback) {
  try {
    return pyInt(value);
  } catch (e) {
    return fallback;
  }
}

function saveRev(save) {
  if (!isPlainObject(save)) return 0;
  return Math.max(0, toInt(save.adminRev, 0));
}

function defaultSave(name) {
  const seeds = {};
  const bag = {};
  for (const crop of CROP_ORDER) {
    seeds[crop] = 0;
    bag[crop] = 0;
  }
  seeds.wheat = 2;
  return {
    coins: 50,
    day: 1,
    dayT: 0,
    unlocked: 8,
    hand: 'wheat',
    seeds,
    bag,
    plots: Array.from({ length: PLOTS }, () => ({ state: 'wild', crop: null, grow: 0, water: 0 })),
    tools: { hoe: 0, can: 0, sickle: 0 },
    owned: { hoe: [true, false, false, false, false], can: [true, false, false, false, false], sickle: [true, false, false, false, false] },
    name: name || '农夫',
    muted: false,
    harvests: 0,
    steals: 0,
    savedAt: 0,
  };
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function normalizeFarm(farm) {
  const result = [];
  const src = Array.isArray(farm) ? farm : [];
  for (let i = 0; i < PLOTS; i += 1) {
    const item = i < src.length && isPlainObject(src[i]) ? src[i] : {};
    let state = item.s;
    let crop = item.c;
    if (!['wild', 'soil', 'plant'].includes(state) || (state === 'plant' && !CROPS.has(crop))) {
      state = (state === 'soil' || state === 'plant') ? 'soil' : 'wild';
      crop = null;
    }
    let grow = 0;
    let water = 0;
    try {
      grow = pyFloat(item.g || 0);
      water = pyFloat(item.w || 0);
    } catch (e) {
      grow = 0;
      water = 0;
    }
    result.push({
      s: state,
      c: state === 'plant' ? crop : null,
      g: round3(clamp(grow, 0, 1)),
      w: round3(clamp(water, 0, 1)),
    });
  }
  return result;
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readyCount(farm) {
  let total = 0;
  if (!Array.isArray(farm)) return total;
  for (const plot of farm) {
    if (isPlainObject(plot) && plot.s === 'plant') {
      try {
        if (pyFloat(plot.g || 0) >= 1) total += 1;
      } catch (e) {
        /* 忽略坏数据 */
      }
    }
  }
  return total;
}

function publicPlayer(p) {
  return {
    id: p.id,
    name: p.name,
    x: round2(p.x || 0),
    y: round2(p.y || 0),
    view: p.view === undefined ? null : p.view,
    ready: readyCount(p.farm),
    score: p.harvests || 0,
  };
}

function prunePlayers() {
  const t = now();
  for (const [pid, p] of PLAYERS) {
    if (t - (p.last || 0) > ONLINE_LIMIT) PLAYERS.delete(pid);
  }
}

function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(password, Buffer.from(salt, 'hex'), 120000, 32, 'sha256').toString('hex');
}

function findAccountKey(accounts, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(accounts)) {
    if (key.toLowerCase() === lower) return key;
  }
  return null;
}

/* ---------------- 账号存储 ---------------- */

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const USE_REDIS = !!(UPSTASH_URL && UPSTASH_TOKEN);
const REDIS_KEY = 'minifarm:accounts';
const REDIS_ANNOUNCE_KEY = 'minifarm:announcement';
const DATA_DIR = process.env.TMPDIR || '/tmp';
const ACCOUNTS_FILE = path.join(DATA_DIR, 'mini-farm-accounts.json');
const ANNOUNCE_FILE = path.join(DATA_DIR, 'mini-farm-announcement.json');

async function redisCommand(command) {
  const base = UPSTASH_URL.replace(/\/+$/, '');
  const res = await fetch(base, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + UPSTASH_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error('Upstash 返回了无法解析的响应: ' + text.slice(0, 200));
  }
  if (!res.ok || (data && data.error)) {
    throw new Error('Upstash 请求失败: ' + (data && data.error ? data.error : res.status));
  }
  return data;
}

async function loadAccounts() {
  if (USE_REDIS) {
    const data = await redisCommand(['GET', REDIS_KEY]);
    const raw = data ? data.result : null;
    if (!raw) return {};
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = null;
    }
    return isPlainObject(parsed) ? parsed : {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch (e) {
    return {};
  }
}

async function storeAccounts(accounts) {
  if (USE_REDIS) {
    await redisCommand(['SET', REDIS_KEY, JSON.stringify(accounts)]);
    return;
  }
  fs.mkdirSync(path.dirname(ACCOUNTS_FILE), { recursive: true });
  const tmp = ACCOUNTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(accounts), 'utf8');
  fs.renameSync(tmp, ACCOUNTS_FILE);
}

// 账号读改写串行化，避免并发丢更新。
let accountQueue = Promise.resolve();

function withAccountLock(fn) {
  const run = accountQueue.then(fn, fn);
  accountQueue = run.then(() => undefined, () => undefined);
  return run;
}

/* ---------------- 公告存储 ---------------- */

function parseAnnouncement(raw) {
  let data = null;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return null;
  }
  if (!isPlainObject(data)) return null;
  const text = typeof data.text === 'string' ? data.text.trim() : '';
  if (!text) return null;
  const ts = pyFloatOrDefault(data.ts, 0);
  return { text: text.slice(0, 200), ts };
}

function pyFloatOrDefault(value, fallback) {
  try {
    return pyFloat(value || 0);
  } catch (e) {
    return fallback;
  }
}

async function loadAnnouncement() {
  if (USE_REDIS) {
    try {
      const data = await redisCommand(['GET', REDIS_ANNOUNCE_KEY]);
      return parseAnnouncement(data ? data.result : null);
    } catch (e) {
      console.error('读取公告失败:', e.message);
      return null;
    }
  }
  try {
    return parseAnnouncement(fs.readFileSync(ANNOUNCE_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

async function storeAnnouncement(text) {
  const clean = pyStr(text).trim().slice(0, 200);
  if (!clean) {
    if (USE_REDIS) {
      await redisCommand(['DEL', REDIS_ANNOUNCE_KEY]);
    } else {
      try { fs.unlinkSync(ANNOUNCE_FILE); } catch (e) { /* 已不存在 */ }
    }
    return null;
  }
  const payload = { text: clean, ts: now() };
  if (USE_REDIS) {
    await redisCommand(['SET', REDIS_ANNOUNCE_KEY, JSON.stringify(payload)]);
  } else {
    fs.mkdirSync(path.dirname(ANNOUNCE_FILE), { recursive: true });
    const tmp = ANNOUNCE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, ANNOUNCE_FILE);
  }
  return payload;
}

/* ---------------- 管理员令牌 ---------------- */

const ADMIN_KEY = process.env.FARM_ADMIN_KEY || '';

function safeEqual(a, b) {
  const bufA = Buffer.from(pyStr(a), 'utf8');
  const bufB = Buffer.from(pyStr(b), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function pruneAdminTokens() {
  const t = now();
  for (const [token, expires] of ADMIN_TOKENS) {
    if (expires <= t) ADMIN_TOKENS.delete(token);
  }
}

function adminTokenValid(token) {
  pruneAdminTokens();
  return !!token && ADMIN_TOKENS.has(token);
}

/* ---------------- HTTP 工具 ---------------- */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

function sendJson(res, code, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, CORS_HEADERS));
  res.end(body);
}

function sendHtml(res, code, body) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, CORS_HEADERS));
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve) => {
    const length = parseInt(req.headers['content-length'] || '0', 10) || 0;
    if (length <= 0 || length > 500000) {
      resolve({});
      return;
    }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(isPlainObject(parsed) ? parsed : {});
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

/* ---------------- 接口实现 ---------------- */

async function handleRegister(body, res) {
  const name = accountName(body.username);
  const password = pyStr(body.password);
  const err = credentialsError(name, password);
  if (err) {
    sendJson(res, 200, { ok: false, code: 'INVALID', msg: err });
    return;
  }
  const result = await withAccountLock(async () => {
    const accounts = await loadAccounts();
    if (findAccountKey(accounts, name)) {
      return { ok: false, code: 'USER_EXISTS', msg: '这个用户名已经被注册了' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const token = crypto.randomUUID().replace(/-/g, '');
    accounts[name] = {
      salt,
      hash: hashPassword(password, salt),
      token,
      created: now(),
      banned: false,
      save: null,
    };
    await storeAccounts(accounts);
    return { ok: true, name, token };
  });
  if (result.ok) {
    console.log('[%s] 新账号注册：%s', new Date().toLocaleTimeString('zh-CN', { hour12: false }), result.name);
  }
  sendJson(res, 200, result);
}

async function handleLogin(body, res) {
  const name = accountName(body.username);
  const password = pyStr(body.password);
  const result = await withAccountLock(async () => {
    const accounts = await loadAccounts();
    const key = findAccountKey(accounts, name);
    if (!key) {
      return { ok: false, code: 'NO_USER', msg: '用户名或密码不正确' };
    }
    const acc = accounts[key];
    const salt = acc.salt || '';
    if (!salt || hashPassword(password, salt) !== acc.hash) {
      return { ok: false, code: 'BAD_PASS', msg: '用户名或密码不正确' };
    }
    if (acc.banned) {
      return { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' };
    }
    if (!acc.token) {
      acc.token = crypto.randomUUID().replace(/-/g, '');
      await storeAccounts(accounts);
    }
    return {
      ok: true,
      name: key,
      token: acc.token,
      save: acc.save === undefined ? null : acc.save,
      saveRev: saveRev(acc.save),
    };
  });
  sendJson(res, 200, result);
}

async function handleSave(body, res) {
  const token = pyStr(body.token) || '';
  const save = body.save;
  if (!isPlainObject(save)) {
    sendJson(res, 200, { ok: false, code: 'BAD_SAVE', msg: '存档格式不正确' });
    return;
  }
  if (JSON.stringify(save).length > 300000) {
    sendJson(res, 200, { ok: false, code: 'SAVE_TOO_LARGE', msg: '存档过大' });
    return;
  }
  const result = await withAccountLock(async () => {
    const accounts = await loadAccounts();
    let key = null;
    if (token) {
      for (const k of Object.keys(accounts)) {
        if (accounts[k] && accounts[k].token === token) {
          key = k;
          break;
        }
      }
    }
    if (!key) {
      return { ok: false, code: 'BAD_TOKEN', msg: '登录状态已失效，请重新登录' };
    }
    if (accounts[key].banned) {
      return { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' };
    }
    accounts[key].save = save;
    await storeAccounts(accounts);
    return { ok: true };
  });
  sendJson(res, 200, result);
}

async function handleSaveFetch(body, res) {
  const token = pyStr(body.token) || '';
  const accounts = await loadAccounts();
  let key = null;
  if (token) {
    for (const k of Object.keys(accounts)) {
      if (accounts[k] && accounts[k].token === token) {
        key = k;
        break;
      }
    }
  }
  if (!key) {
    sendJson(res, 200, { ok: false, code: 'BAD_TOKEN', msg: '登录状态已失效，请重新登录' });
    return;
  }
  if (accounts[key].banned) {
    sendJson(res, 200, { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' });
    return;
  }
  const save = accounts[key].save === undefined ? null : accounts[key].save;
  sendJson(res, 200, { ok: true, save, rev: saveRev(save) });
}

async function handleJoin(body, res) {
  const rawName = body.name;
  const pid = crypto.randomBytes(4).toString('hex');
  const player = {
    id: pid,
    name: sanitizeName(rawName),
    last: now(),
    x: COLS / 2 - 0.5,
    y: ROWS / 2 - 0.5,
    view: null,
    farm: normalizeFarm([]),
    unlocked: 8,
    day: 1,
    harvests: 0,
    notices: [],
    steal_at: 0,
  };
  const accounts = await loadAccounts();
  let key = findAccountKey(accounts, accountName(rawName));
  if (!key && player.name) key = findAccountKey(accounts, player.name);
  if (key && accounts[key].banned) {
    sendJson(res, 200, { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' });
    return;
  }
  prunePlayers();
  PLAYERS.set(pid, player);
  console.log('[%s] %s 加入了农场（在线 %d 人）',
    new Date().toLocaleTimeString('zh-CN', { hour12: false }), player.name, PLAYERS.size);
  sendJson(res, 200, { ok: true, id: pid, name: player.name });
}

async function handleSync(body, res) {
  const pid = body.id;
  prunePlayers();
  const p = typeof pid === 'string' ? PLAYERS.get(pid) : undefined;
  if (!p) {
    sendJson(res, 404, { ok: false, msg: '会话失效，请刷新页面' });
    return;
  }

  p.last = now();
  p.name = sanitizeName(body.name || p.name);

  try {
    p.x = clamp(pyFloat(body.x || 0), 0, COLS - 1);
    p.y = clamp(pyFloat(body.y || 0), 0, ROWS - 1);
  } catch (e) {
    /* 保留旧坐标 */
  }

  try {
    p.unlocked = pyInt(clamp(pyInt(body.unlocked || 8), 1, PLOTS));
    p.day = Math.max(1, pyInt(body.day || 1));
    p.harvests = Math.max(0, pyInt(body.harvests || 0));
  } catch (e) {
    /* 保留旧值 */
  }

  const view = body.view;
  p.view = (typeof view === 'string' && PLAYERS.has(view) && view !== pid) ? view : null;

  const farm = body.farm;
  if (Array.isArray(farm) && farm.length === PLOTS) {
    p.farm = normalizeFarm(farm);
  }

  const players = Array.from(PLAYERS.values()).map(publicPlayer);
  const notices = Array.isArray(p.notices) ? p.notices : [];
  p.notices = [];

  const accounts = await loadAccounts();
  let accKey = findAccountKey(accounts, accountName(body.name));
  if (!accKey) accKey = findAccountKey(accounts, p.name || '');
  if (accKey && accounts[accKey].banned) {
    PLAYERS.delete(pid);
    sendJson(res, 200, { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' });
    return;
  }
  const rev = accKey ? saveRev(accounts[accKey].save) : 0;
  const announcement = await loadAnnouncement();

  sendJson(res, 200, {
    ok: true,
    id: pid,
    players,
    notices,
    online: PLAYERS.size,
    saveRev: rev,
    announcement,
    chat: CHAT.slice(-CHAT_SYNC_LIMIT),
  });
}

function handleSteal(body, res) {
  const pid = body.id;
  const targetId = body.target;
  let error = null;
  let crop = null;
  let plotIndex = -1;

  prunePlayers();
  const thief = typeof pid === 'string' ? PLAYERS.get(pid) : undefined;
  const target = typeof targetId === 'string' ? PLAYERS.get(targetId) : undefined;

  if (!thief) {
    error = '会话失效，请刷新页面';
  } else if (!target) {
    error = '对方不在线';
  } else if (targetId === pid) {
    error = '不能偷自己的菜';
  } else if (thief.view !== targetId) {
    error = '先拜访对方的农场';
  } else if (now() - (target.last || 0) > TARGET_ONLINE_LIMIT) {
    error = '对方已经下线了';
  } else {
    try {
      plotIndex = pyInt(body.plot);
    } catch (e) {
      plotIndex = -1;
    }
    try {
      if (body.x !== null && body.x !== undefined) {
        thief.x = clamp(pyFloat(body.x), 0, COLS - 1);
      }
      if (body.y !== null && body.y !== undefined) {
        thief.y = clamp(pyFloat(body.y), 0, ROWS - 1);
      }
    } catch (e) {
      /* 保留旧坐标 */
    }

    if (!(plotIndex >= 0 && plotIndex < PLOTS)) {
      error = '这块地不存在';
    } else {
      const px = plotIndex % COLS;
      const py = Math.floor(plotIndex / COLS);
      if (Math.abs((thief.x || 0) - px) > STEAL_DISTANCE || Math.abs((thief.y || 0) - py) > STEAL_DISTANCE) {
        error = '再靠近作物一点';
      }
    }

    if (!error && now() - (thief.steal_at || 0) < STEAL_COOLDOWN) {
      error = '手速太快了，缓一缓';
    } else if (!error) {
      const lockKey = targetId + '\u0000' + plotIndex;
      if (now() - (PLOT_STOLEN_AT.get(lockKey) || 0) < PLOT_LOCK) {
        error = '这块地刚被偷过，换个目标吧';
      } else {
        const farm = Array.isArray(target.farm) ? target.farm : [];
        const plot = (plotIndex >= 0 && plotIndex < farm.length) ? farm[plotIndex] : null;
        if (!plot || plot.s !== 'plant') {
          error = '这里没有作物';
        } else {
          let ready = false;
          try {
            ready = pyFloat(plot.g || 0) >= 1;
          } catch (e) {
            ready = false;
          }
          if (!ready) {
            error = '这个作物还没成熟';
          } else {
            crop = plot.c;
            if (!CROPS.has(crop)) {
              error = '作物数据异常';
            } else {
              farm[plotIndex] = { s: 'soil', c: null, g: 0, w: 0 };
              thief.steal_at = now();
              PLOT_STOLEN_AT.set(lockKey, now());
              if (!Array.isArray(target.notices)) target.notices = [];
              target.notices.push({ t: 'stolen', by: thief.name, crop, plot: plotIndex });
            }
          }
        }
      }
    }
  }

  if (error) {
    sendJson(res, 200, { ok: false, msg: error });
    return;
  }

  const thiefName = (PLAYERS.get(pid) || {}).name || '?';
  const targetName = (PLAYERS.get(targetId) || {}).name || '?';
  console.log('[%s] %s 偷走了 %s 的 1 个 %s',
    new Date().toLocaleTimeString('zh-CN', { hour12: false }), thiefName, targetName, crop);
  sendJson(res, 200, { ok: true, crop, plot: plotIndex });
}

/* ---------------- 聊天 ---------------- */

async function handleChat(body, res) {
  const pid = body.id;
  let text = printableOnly(pyStr(body.text)).trim();
  text = Array.from(text).slice(0, 100).join('');

  prunePlayers();
  const player = typeof pid === 'string' ? PLAYERS.get(pid) : undefined;
  if (!player) {
    sendJson(res, 200, { ok: false, code: 'NO_SESSION', msg: '会话失效，请刷新页面' });
    return;
  }

  const accounts = await loadAccounts();
  let key = findAccountKey(accounts, accountName(player.name));
  if (!key) key = findAccountKey(accounts, player.name || '');
  if (key && accounts[key].banned) {
    PLAYERS.delete(pid);
    sendJson(res, 200, { ok: false, code: 'BANNED', msg: '该账号已被管理员封禁，解封请联系管理员 QQ：2531451577' });
    return;
  }

  if (!text) {
    sendJson(res, 200, { ok: false, code: 'EMPTY', msg: '消息不能为空' });
    return;
  }
  if (now() - (player.chat_at || 0) < CHAT_COOLDOWN) {
    sendJson(res, 200, { ok: false, code: 'TOO_FAST', msg: '说太快了，缓一缓' });
    return;
  }

  player.chat_at = now();
  CHAT_SEQ += 1;
  CHAT.push({
    seq: CHAT_SEQ,
    name: sanitizeName(player.name),
    text,
    ts: now(),
  });
  if (CHAT.length > CHAT_LIMIT) CHAT.splice(0, CHAT.length - CHAT_LIMIT);

  sendJson(res, 200, { ok: true, chat: CHAT.slice(-CHAT_SYNC_LIMIT) });
}

/* ---------------- 管理员接口 ---------------- */

async function handleAdminLogin(body, res) {
  const password = pyStr(body.password);
  if (!ADMIN_KEY) {
    sendJson(res, 200, { ok: false, code: 'NO_ADMIN', msg: '管理员功能未启用' });
    return;
  }
  if (!password || !safeEqual(password, ADMIN_KEY)) {
    sendJson(res, 200, { ok: false, code: 'BAD_ADMIN_KEY', msg: '管理员密钥不正确' });
    return;
  }
  const token = crypto.randomUUID().replace(/-/g, '');
  pruneAdminTokens();
  ADMIN_TOKENS.set(token, now() + ADMIN_TOKEN_TTL);
  sendJson(res, 200, { ok: true, token, expiresIn: ADMIN_TOKEN_TTL });
}

async function handleAdminState(body, res) {
  const token = pyStr(body.token);
  if (!adminTokenValid(token)) {
    sendJson(res, 200, { ok: false, code: 'BAD_TOKEN', msg: '管理员登录已过期，请重新验证' });
    return;
  }
  if (!ADMIN_KEY) {
    sendJson(res, 200, { ok: false, code: 'NO_ADMIN', msg: '管理员功能未启用' });
    return;
  }
  const accounts = await loadAccounts();
  const stamp = now();
  const players = [];
  for (const name of Object.keys(accounts)) {
    const acc = accounts[name];
    if (!isPlainObject(acc)) continue;
    const save = isPlainObject(acc.save) ? acc.save : {};
    const seeds = isPlainObject(save.seeds) ? save.seeds : {};
    const bag = isPlainObject(save.bag) ? save.bag : {};
    const shown = sanitizeName(name);
    let online = false;
    for (const p of PLAYERS.values()) {
      if (p.name === shown && stamp - (p.last || 0) <= ONLINE_LIMIT) {
        online = true;
        break;
      }
    }
    const seedCounts = {};
    const harvestCounts = {};
    for (const crop of CROP_ORDER) {
      seedCounts[crop] = Math.max(0, toInt(seeds[crop], 0));
      harvestCounts[crop] = Math.max(0, toInt(bag[crop], 0));
    }
    players.push({
      name,
      coins: Math.max(0, toInt(save.coins, 0)),
      banned: !!acc.banned,
      online,
      seeds: seedCounts,
      harvest: harvestCounts,
    });
  }
  players.sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : (a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0)));
  const announcement = await loadAnnouncement();
  sendJson(res, 200, {
    ok: true,
    announcement,
    players,
    adminName: '管理员',
  });
}

async function handleAdminAction(body, res) {
  const token = pyStr(body.token);
  const action = pyStr(body.action);
  const target = pyStr(body.target);
  const crop = pyStr(body.crop);
  const text = body.text;

  const result = await withAccountLock(async () => {
    if (!adminTokenValid(token)) {
      return { ok: false, code: 'BAD_TOKEN', msg: '管理员登录已过期，请重新验证' };
    }
    if (!ADMIN_KEY) {
      return { ok: false, code: 'NO_ADMIN', msg: '管理员功能未启用' };
    }
    const accounts = await loadAccounts();
    const stamp = now() * 1000;

    function bump(save) {
      save.adminRev = Math.max(0, toInt(save.adminRev, 0)) + 1;
      save.savedAt = stamp;
    }

    function targetKey() {
      return target ? findAccountKey(accounts, target) : null;
    }

    if (action === 'set_coins' || action === 'add_seeds' || action === 'add_harvest') {
      const key = targetKey();
      const amount = toInt(body.amount, null);
      if (!key) {
        return { ok: false, code: 'NO_USER', msg: '找不到该玩家' };
      }
      if (amount === null) {
        return { ok: false, code: 'INVALID', msg: '数量不正确' };
      }
      let value = amount;
      if (action === 'set_coins') {
        value = clamp(value, 0, 9999999);
      } else {
        if (!CROPS.has(crop)) {
          return { ok: false, code: 'INVALID', msg: '未知作物' };
        }
        value = clamp(value, 1, 999);
      }
      let save = accounts[key].save;
      if (!isPlainObject(save)) {
        save = defaultSave(key);
        accounts[key].save = save;
      }
      if (action === 'set_coins') {
        save.coins = value;
      } else {
        const field = action === 'add_seeds' ? 'seeds' : 'bag';
        let bucket = save[field];
        if (!isPlainObject(bucket)) {
          bucket = {};
          save[field] = bucket;
        }
        bucket[crop] = Math.max(0, toInt(bucket[crop], 0) + value);
      }
      bump(save);
      await storeAccounts(accounts);
      return { ok: true };
    }

    if (action === 'ban' || action === 'unban') {
      const key = targetKey();
      if (!key) {
        return { ok: false, code: 'NO_USER', msg: '找不到该玩家' };
      }
      accounts[key].banned = action === 'ban';
      await storeAccounts(accounts);
      return { ok: true };
    }

    if (action === 'announce') {
      return { ok: true, announcement: await storeAnnouncement(pyStr(text)) };
    }

    if (action === 'wipe_all') {
      await storeAccounts({});
      await storeAnnouncement('');
      PLAYERS.clear();
      PLOT_STOLEN_AT.clear();
      return { ok: true, announcement: null };
    }

    return { ok: false, code: 'UNKNOWN_ACTION', msg: '未知操作' };
  });

  sendJson(res, 200, result);
}

async function handleAdminCoins(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'set_coins' }), res);
}

async function handleAdminSeeds(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'add_seeds' }), res);
}

async function handleAdminHarvest(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'add_harvest' }), res);
}

async function handleAdminAnnounce(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'announce' }), res);
}

async function handleAdminBan(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'ban' }), res);
}

async function handleAdminUnban(body, res) {
  await handleAdminAction(Object.assign({}, body, { action: 'unban' }), res);
}

/* ---------------- 路由 ---------------- */

async function handleRequest(req, res) {
  const parsed = new URL(req.url, 'http://localhost');
  const pathname = parsed.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method === 'GET') {
    if (pathname === '/' || pathname === '/index.html' || pathname === '/farm-game.html') {
      try {
        const body = fs.readFileSync(PAGE);
        sendHtml(res, 200, body);
      } catch (e) {
        sendJson(res, 500, { ok: false, msg: '找不到 farm-game.html' });
      }
      return;
    }

    if (pathname === '/api/farm') {
      const id = parsed.searchParams.get('id') || '';
      prunePlayers();
      const p = PLAYERS.get(id);
      if (!p) {
        sendJson(res, 404, { ok: false, msg: '该玩家不在线' });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        id: p.id,
        name: p.name,
        unlocked: p.unlocked === undefined ? 8 : p.unlocked,
        day: p.day === undefined ? 1 : p.day,
        plots: p.farm || [],
      });
      return;
    }

    if (pathname === '/api/ping') {
      prunePlayers();
      const announcement = await loadAnnouncement();
      sendJson(res, 200, { ok: true, online: PLAYERS.size, time: now(), announcement });
      return;
    }

    sendJson(res, 404, { ok: false, msg: 'not found' });
    return;
  }

  if (req.method === 'POST') {
    const body = await readJson(req);
    if (pathname === '/api/join') {
      await handleJoin(body, res);
    } else if (pathname === '/api/sync') {
      await handleSync(body, res);
    } else if (pathname === '/api/steal') {
      handleSteal(body, res);
    } else if (pathname === '/api/chat') {
      await handleChat(body, res);
    } else if (pathname === '/api/auth/register') {
      await handleRegister(body, res);
    } else if (pathname === '/api/auth/login') {
      await handleLogin(body, res);
    } else if (pathname === '/api/save') {
      await handleSave(body, res);
    } else if (pathname === '/api/save/fetch') {
      await handleSaveFetch(body, res);
    } else if (pathname === '/api/admin/login') {
      await handleAdminLogin(body, res);
    } else if (pathname === '/api/admin/state') {
      await handleAdminState(body, res);
    } else if (pathname === '/api/admin/action') {
      await handleAdminAction(body, res);
    } else if (pathname === '/api/admin/announce') {
      await handleAdminAnnounce(body, res);
    } else if (pathname === '/api/admin/coins') {
      await handleAdminCoins(body, res);
    } else if (pathname === '/api/admin/seeds') {
      await handleAdminSeeds(body, res);
    } else if (pathname === '/api/admin/harvest') {
      await handleAdminHarvest(body, res);
    } else if (pathname === '/api/admin/ban') {
      await handleAdminBan(body, res);
    } else if (pathname === '/api/admin/unban') {
      await handleAdminUnban(body, res);
    } else {
      sendJson(res, 404, { ok: false, msg: 'not found' });
    }
    return;
  }

  sendJson(res, 404, { ok: false, msg: 'not found' });
}

/* ---------------- 启动 ---------------- */

function main() {
  if (!fs.existsSync(PAGE)) {
    throw new Error('找不到 farm-game.html，请把 node-server.js 和 farm-game.html 放在同一目录。');
  }
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error(err && err.stack ? err.stack : err);
      try {
        if (!res.headersSent) sendJson(res, 500, { ok: false, msg: 'server error' });
        else res.end();
      } catch (e) {
        try { res.end(); } catch (e2) { /* ignore */ }
      }
    });
  });
  server.on('error', (err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  });
  server.listen(PORT, '0.0.0.0', () => {
    console.log('='.repeat(48));
    console.log('  🌾 小小农场 · 联机服务器（Node.js）已启动');
    console.log('  监听端口: %d', PORT);
    console.log('  账号存储: %s', USE_REDIS ? 'Upstash Redis (' + REDIS_KEY + ')' : '本地文件 ' + ACCOUNTS_FILE);
    console.log('  公告存储: %s', USE_REDIS ? 'Upstash Redis (' + REDIS_ANNOUNCE_KEY + ')' : '本地文件 ' + ANNOUNCE_FILE);
    console.log('  管理后台: %s', ADMIN_KEY ? '已启用' : '未启用（缺少 FARM_ADMIN_KEY）');
    console.log('='.repeat(48));
  });
}

try {
  main();
} catch (err) {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
}
