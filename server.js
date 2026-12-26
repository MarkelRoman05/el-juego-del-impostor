'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { CATEGORIES, PISTAS } = require('./words');
const fs = require('fs');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3111;
const MIN_PLAYERS = 3;
const MAX_IMPOSTORS = 3;
const MAX_PLAYERS = 20;
const ROOM_MAX_AGE_MS = 2 * 60 * 60 * 1000;   // una sala vive 2h desde la última actividad
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;     // y se borra 10min después de quedarse vacía
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const DATA_DIR = process.env.DATA_DIR || __dirname;
const ADMIN_TOKEN_FILE = path.join(DATA_DIR, 'admin-tokens.json');
const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'admin-config.json');
const ADMIN_CREDENTIALS_FILE = path.join(DATA_DIR, 'admin-credentials.json');
let fileCredentials = {};
try {
  fileCredentials = JSON.parse(fs.readFileSync(ADMIN_CREDENTIALS_FILE, 'utf8'));
} catch {}
const ADMIN_USER = process.env.ADMIN_USER || fileCredentials.username || '';
const ADMIN_PASS = process.env.ADMIN_PASS || fileCredentials.password || '';
const SSO_ALLOWED_USER = (process.env.SSO_ALLOWED_USER || '').trim();
const SSO_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const SSO_LOGOUT_URL = 'https://sso.markel05.me/logout';
const ssoSessions = new Map(); // sid -> { username, csrfToken, expiresAt }
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const JOIN_WINDOW_MS = 60 * 1000;
const JOIN_MAX_ATTEMPTS = 30;
const loginAttempts = new Map();
const joinAttempts = new Map();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 128 * 1024,
});

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/admin', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(express.static(path.join(__dirname, 'dist', 'el-impostor', 'browser'), {
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  },
}));
app.get('/healthz', (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

app.get('/api/categories', (_req, res) => {
  res.json({ categories: getAllCategories() });
});

/* ------------------------------------------------------------------ */
/* admin: endpoints                                                    */
/* ------------------------------------------------------------------ */

app.get('/api/admin/sso', (req, res) => {
  const ssoUser = getSsoUser(req);
  if (!ssoUser) {
    return res.status(401).json({ error: 'SSO requerido' });
  }
  ensureSsoSession(req, res, ssoUser);
  return res.redirect(302, '/#/admin');
});

app.get('/api/admin/me', (req, res) => {
  if (SSO_ALLOWED_USER) {
    const ssoUser = getSsoUser(req);
    if (!ssoUser) {
      return res.status(401).json({ error: 'SSO requerido' });
    }
    const session = ensureSsoSession(req, res, ssoUser);
    return res.json({
      authenticated: true,
      username: ssoUser,
      csrfToken: session.csrfToken,
      sso: true,
    });
  }
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (validateAdminToken(token)) {
    return res.json({ authenticated: true, username: ADMIN_USER, sso: false });
  }
  return res.status(401).json({ authenticated: false, error: 'No autorizado' });
});

app.post('/api/admin/login', (req, res) => {
  if (SSO_ALLOWED_USER) {
    return res.status(403).json({ error: 'Usa el inicio de sesión SSO.' });
  }
  const now = Date.now();
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const attempts = (loginAttempts.get(ip) || []).filter((at) => now - at < LOGIN_WINDOW_MS);
  if (attempts.length >= LOGIN_MAX_ATTEMPTS) {
    loginAttempts.set(ip, attempts);
    return res.status(429).json({ error: 'Demasiados intentos. Inténtalo más tarde' });
  }
  const { username, password } = req.body;
  if (username === ADMIN_USER && password === ADMIN_PASS) {
    loginAttempts.delete(ip);
    const token = generateAdminToken();
    return res.json({ token });
  }
  attempts.push(now);
  loginAttempts.set(ip, attempts);
  res.status(401).json({ error: 'Credenciales incorrectas' });
});

app.post('/api/admin/logout', adminAuth, (req, res) => {
  if (req.ssoSessionId) {
    ssoSessions.delete(req.ssoSessionId);
  }
  clearSsoCookie(req, res);
  const rd = `${isSecureRequest(req) ? 'https' : 'http'}://${req.headers.host || 'impostor.markel05.me'}/`;
  res.json({ ok: true, logoutUrl: `${SSO_LOGOUT_URL}?rd=${encodeURIComponent(rd)}` });
});

app.get('/api/admin/rooms', adminAuth, (_req, res) => {
  const roomList = [...rooms.values()].map((r) => ({
    code: r.code,
    phase: r.phase,
    players: r.players.size,
    connected: [...r.players.values()].filter((p) => p.connected).length,
    category: r.config.category,
    impostors: r.config.impostors,
    customWordsCount: parseCustomWords(r.config.customWords).length,
    createdAt: r.startedAt || Date.now(),
  }));
  res.json({ rooms: roomList });
});

app.delete('/api/admin/rooms/:code', adminAuth, (req, res) => {
  const code = normalizeCode(req.params.code);
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Sala no encontrada' });
  io.to(code).emit('game:ended');
  for (const playerSocket of io.sockets.sockets.values()) {
    if (playerSocket.data.roomCode !== code) continue;
    playerSocket.data.roomCode = null;
    playerSocket.data.playerId = null;
    playerSocket.leave(code);
  }
  rooms.delete(code);
  res.json({ ok: true });
});

app.get('/api/admin/categories', adminAuth, (_req, res) => {
  res.json({ categories: getAdminCategories() });
});

app.post('/api/admin/categories', adminAuth, (req, res) => {
  const { key, label, words, pistas, infos } = req.body || {};
  const cleanKey = sanitizeCategoryKey(key);
  if (!cleanKey) return res.status(400).json({ error: 'Clave de categoría inválida' });
  if (CATEGORIES[cleanKey]) return res.status(400).json({ error: 'Esa categoría ya existe como built-in' });
  if (adminConfig.customCategories[cleanKey]) return res.status(400).json({ error: 'Esa categoría personalizada ya existe' });
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 30) : '';
  if (!cleanLabel) return res.status(400).json({ error: 'El nombre es obligatorio' });
   const cleanWords = Array.isArray(words) ? cleanCategoryWords(words) : [];
  if (!cleanWords.length) return res.status(400).json({ error: 'Añade al menos una palabra' });
  adminConfig.customCategories[cleanKey] = { label: cleanLabel, words: cleanWords, pistas: Array.isArray(pistas) ? pistas : [], infos: Array.isArray(infos) ? infos : [] };
  saveAdminConfig(adminConfig);
  res.json({ ok: true, categories: getAdminCategories() });
});

app.put('/api/admin/categories/order', adminAuth, (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order)) return res.status(400).json({ error: 'Orden inválido' });
  const valid = new Set([
    ...Object.keys(CATEGORIES),
    ...Object.keys(adminConfig.customCategories || {}),
  ]);
  adminConfig.categoryOrder = order
    .filter((k) => typeof k === 'string')
    .map((k) => sanitizeCategoryKey(k))
    .filter((k) => valid.has(k));
  saveAdminConfig(adminConfig);
  res.json({ ok: true, categories: getAdminCategories() });
});

app.put('/api/admin/categories/:key', adminAuth, (req, res) => {
  const key = sanitizeCategoryKey(req.params.key);
  const isBuiltIn = Boolean(CATEGORIES[key] && key !== 'mezcla');
  const isCustom = Boolean(adminConfig.customCategories?.[key]);
  if (!isBuiltIn && !isCustom) return res.status(404).json({ error: 'Categoría no encontrada' });
  const { label, words, pistas, infos } = req.body || {};
  const category = isBuiltIn
    ? (adminConfig.categoryOverrides[key] ||= { label: CATEGORIES[key].label, words: [...CATEGORIES[key].words] })
    : adminConfig.customCategories[key];
  if (typeof label === 'string' && label.trim()) {
    category.label = label.trim().slice(0, 30);
  }
  if (Array.isArray(words)) {
    const cleanWords = cleanCategoryWords(words);
    if (!cleanWords.length) return res.status(400).json({ error: 'La categoría debe tener al menos una palabra' });
    category.words = cleanWords;
  }
  if (Array.isArray(pistas)) {
    category.pistas = pistas;
  }
  if (Array.isArray(infos)) {
    category.infos = infos;
  }
  saveAdminConfig(adminConfig);
  res.json({ ok: true, categories: getAdminCategories() });
});

app.delete('/api/admin/categories/:key', adminAuth, (req, res) => {
  const key = sanitizeCategoryKey(req.params.key);
  const isBuiltIn = Boolean(CATEGORIES[key] && key !== 'mezcla');
  const isCustom = Boolean(adminConfig.customCategories?.[key]);
  if (!isBuiltIn && !isCustom) return res.status(404).json({ error: 'Categoría no encontrada' });
  if (isBuiltIn) {
    adminConfig.disabledCategories[key] = true;
    delete adminConfig.categoryOverrides[key];
  } else {
    delete adminConfig.customCategories[key];
  }
  if (Array.isArray(adminConfig.categoryOrder)) {
    adminConfig.categoryOrder = adminConfig.categoryOrder.filter((k) => k !== key);
  }
  saveAdminConfig(adminConfig);
  for (const room of rooms.values()) {
    const keys = room.config.category.split(',').filter((k) => k !== key);
    room.config.category = keys.join(',');
    broadcastLobby(room);
  }
  res.json({ ok: true, categories: getAdminCategories() });
});

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const shuffle = (arr) => {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};
const sanitizeName = (raw) => {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ').slice(0, 20);
  return name.length >= 1 ? name : null;
};
const normalizeCode = (raw) => (typeof raw === 'string' ? raw.trim().toUpperCase().slice(0, 4) : '');
const parseCustomWords = (raw) => {
  if (typeof raw !== 'string') return [];
  return [...new Set(
    raw.split(/[\n,;]+/).map((w) => w.trim()).filter((w) => w.length >= 2 && w.length <= 40)
  )].slice(0, 200);
};
const sanitizeCategoryKey = (raw) => {
  if (typeof raw !== 'string') return '';
  const key = raw.trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 30);
  return key.length >= 2 ? key : '';
};
const isPlayingPlayer = (room, playerId) =>
  !room.eliminatedIds.has(playerId) &&
  !room.waitingIds.has(playerId) &&
  (room.config.hostPlays !== false || playerId !== room.hostId);
const cleanCategoryWords = (words) => {
  const seen = new Set();
  return words
    .map((w) => String(w).trim())
    .filter((w) => w.length >= 2 && w.length <= 40)
    .filter((w) => {
      const normalized = w.toLocaleLowerCase();
      if (seen.has(normalized)) return false;
      seen.add(normalized);
      return true;
    })
    .slice(0, 200);
};
function getAllCategories() {
  const builtIn = {};
  for (const [key, cat] of Object.entries(CATEGORIES)) {
    if (key === 'mezcla' || adminConfig.disabledCategories?.[key]) continue;
    const override = adminConfig.categoryOverrides?.[key];
    const words = cleanCategoryWords(override?.words || cat.words);
    builtIn[key] = { label: override?.label || cat.label, wordCount: words.length, custom: false };
  }
  const custom = {};
  for (const [key, cat] of Object.entries(adminConfig.customCategories || {})) {
    const words = cleanCategoryWords(cat.words);
    custom[key] = { label: cat.label, wordCount: words.length, custom: true };
  }
  return orderCategories({ ...builtIn, ...custom });
}
function getAdminCategories() {
  const categories = {};
  for (const [key, cat] of Object.entries(CATEGORIES)) {
    if (key === 'mezcla' || adminConfig.disabledCategories?.[key]) continue;
    const override = adminConfig.categoryOverrides?.[key];
    categories[key] = {
      label: override?.label || cat.label,
      words: cleanCategoryWords(override?.words || cat.words),
      pistas: override?.pistas || cat.pistas,
      infos: override?.infos || cat.infos || [],
      custom: false,
    };
  }
  for (const [key, cat] of Object.entries(adminConfig.customCategories || {})) {
     categories[key] = { label: cat.label, words: cleanCategoryWords(cat.words), pistas: cat.pistas, infos: cat.infos || [], custom: true };
  }
  return orderCategories(categories);
}

function orderCategories(categories) {
  const order = adminConfig.categoryOrder || [];
  const keys = Object.keys(categories);
  const ordered = order.filter((k) => keys.includes(k));
  const rest = keys.filter((k) => !order.includes(k));
  const result = {};
  for (const key of [...ordered, ...rest]) result[key] = categories[key];
  return result;
}

/* ------------------------------------------------------------------ */
/* admin: tokens y configuración                                       */
/* ------------------------------------------------------------------ */

const adminTokens = new Map();

function loadAdminTokens() {
  try {
    if (fs.existsSync(ADMIN_TOKEN_FILE)) {
      const data = JSON.parse(fs.readFileSync(ADMIN_TOKEN_FILE, 'utf8'));
      for (const [token, expiry] of Object.entries(data)) {
        if (expiry > Date.now()) adminTokens.set(token, expiry);
      }
    }
  } catch {}
}

function saveAdminTokens() {
  const data = Object.fromEntries([...adminTokens.entries()].filter(([, exp]) => exp > Date.now()));
  writeJsonFile(ADMIN_TOKEN_FILE, data);
}

function writeJsonFile(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(temporary, file);
}

function loadAdminConfig() {
  try {
    if (fs.existsSync(ADMIN_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8'));
    }
  } catch {}
  return { customCategories: {}, categoryOverrides: {} };
}

function saveAdminConfig(config) {
  writeJsonFile(ADMIN_CONFIG_FILE, config);
}

let adminConfig = loadAdminConfig();
adminConfig.customCategories ||= {};
adminConfig.categoryOverrides ||= {};
adminConfig.disabledCategories ||= {};
if (process.env.ADMIN_USER && process.env.ADMIN_PASS) {
  writeJsonFile(ADMIN_CREDENTIALS_FILE, { username: ADMIN_USER, password: ADMIN_PASS });
}
loadAdminTokens();

function generateAdminToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const expiry = Date.now() + 24 * 60 * 60 * 1000;
  adminTokens.set(token, expiry);
  saveAdminTokens();
  return token;
}

function validateAdminToken(token) {
  if (!token || !adminTokens.has(token)) return false;
  if (adminTokens.get(token) < Date.now()) {
    adminTokens.delete(token);
    saveAdminTokens();
    return false;
  }
  return true;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return req.secure || proto === 'https';
}

function ssoCookieName(req) {
  return isSecureRequest(req) ? '__Host-impostor_admin_session' : 'impostor_admin_session';
}

function setSsoCookie(req, res, value, maxAgeSec) {
  const parts = [
    `${ssoCookieName(req)}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecureRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSsoCookie(req, res) {
  setSsoCookie(req, res, '', 0);
}

function getSsoUser(req) {
  if (!SSO_ALLOWED_USER) return null;
  const headerVal = req.headers['remote-user'];
  if (typeof headerVal !== 'string') return null;
  const candidate = headerVal.trim();
  if (!candidate) return null;
  return timingSafeEqualStr(candidate, SSO_ALLOWED_USER) ? candidate : null;
}

function getSsoSession(req, expectedUser) {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies[ssoCookieName(req)] || cookies['__Host-impostor_admin_session'] || cookies.impostor_admin_session;
  if (!sid) return null;
  const session = ssoSessions.get(sid);
  if (!session) return null;
  if (Date.now() > session.expiresAt || (expectedUser && !timingSafeEqualStr(session.username, expectedUser))) {
    ssoSessions.delete(sid);
    return null;
  }
  return { sessionId: sid, ...session };
}

function ensureSsoSession(req, res, username) {
  const existing = getSsoSession(req, username);
  if (existing) return existing;
  const sessionId = crypto.randomBytes(32).toString('hex');
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const session = { username, csrfToken, expiresAt: Date.now() + SSO_SESSION_TTL_MS };
  ssoSessions.set(sessionId, session);
  setSsoCookie(req, res, sessionId, Math.floor(SSO_SESSION_TTL_MS / 1000));
  return { sessionId, ...session };
}

function adminAuth(req, res, next) {
  if (SSO_ALLOWED_USER) {
    const ssoUser = getSsoUser(req);
    if (!ssoUser) {
      return res.status(401).json({ error: 'No autorizado' });
    }
    const session = getSsoSession(req, ssoUser);
    if (!session) {
      return res.status(401).json({ error: 'Sesión SSO no iniciada' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const headerToken = req.headers['x-csrf-token'];
      if (typeof headerToken !== 'string' || !timingSafeEqualStr(headerToken, session.csrfToken)) {
        return res.status(403).json({ error: 'Token CSRF inválido' });
      }
    }
    req.ssoUser = ssoUser;
    req.ssoSessionId = session.sessionId;
    return next();
  }
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!validateAdminToken(token)) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  next();
}

// Cleanup periódico de tokens y sesiones expiradas
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [token, expiry] of adminTokens) {
    if (expiry < now) {
      adminTokens.delete(token);
      changed = true;
    }
  }
  if (changed) saveAdminTokens();
  for (const [sid, session] of ssoSessions) {
    if (now > session.expiresAt) ssoSessions.delete(sid);
  }
}, 60 * 60 * 1000);

function genCode() {
  for (let i = 0; i < 50; i++) {
    let code = '';
    for (let j = 0; j < 4; j++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
  let code;
  do {
    code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  } while (rooms.has(code));
  return code;
}

/* ------------------------------------------------------------------ */
/* estado de las salas                                                 */
/* ------------------------------------------------------------------ */

const rooms = new Map(); // code -> room

function createRoom(hostId, hostName) {
  const code = genCode();
  const room = {
    code,
    hostId,
    originalHostId: hostId,
    phase: 'lobby',           // lobby | round | gameover
    players: new Map(),       // id -> { id, name, connected, reconnectToken }
    config: { impostors: 1, category: '', customWords: '', impostorHint: false, hostPlays: true, hostWordFromCatalog: false, customPista: '', customInfo: '', selectedImpostorIds: [] },
    word: null,
    categoryLabel: null,
    starterName: null,
    impostorIds: null,        // Set<id>
    previousImpostorIds: null, // Set<id> de la ronda anterior, para no repetir impostor dos rondas seguidas
    eliminatedIds: new Set(),
    waitingIds: new Set(),    // Set<id> de jugadores que entraron con la ronda en curso
    roleByPlayer: new Map(),  // id -> payload privado de la ronda (para reconexiones)
    usedWords: [],
    revealData: null,
    startedAt: 0,
    lastActivity: Date.now(),
  };
  room.players.set(hostId, { id: hostId, name: hostName, connected: true, reconnectToken: crypto.randomBytes(32).toString('hex') });
  rooms.set(code, room);
  scheduleRoomCleanup(room);
  return room;
}

function scheduleRoomCleanup(room) {
  setTimeout(() => {
    if (!rooms.has(room.code)) return;
    const age = Date.now() - room.lastActivity;
    const anyConnected = [...room.players.values()].some((p) => p.connected);
    // Si todos se desconectan en mitad de una ronda (p. ej. apagan el móvil
    // tras ver la palabra), la sala no se borra: el reloj de la partida sigue
    // corriendo anclado a startedAt hasta que alguien se reconecte.
    const roundInProgressEmpty = room.phase === 'round' && !anyConnected;
    if (!roundInProgressEmpty && ((!anyConnected && age > EMPTY_ROOM_TTL_MS) || age > ROOM_MAX_AGE_MS)) {
      rooms.delete(room.code);
    } else {
      scheduleRoomCleanup(room);
    }
  }, Math.min(EMPTY_ROOM_TTL_MS, 60_000));
}

function serializeRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    config: {
      impostors: room.config.impostors,
      category: room.config.category,
      impostorHint: room.config.impostorHint,
      hostPlays: room.config.hostPlays !== false,
      // Privacidad: las palabras personalizadas NUNCA se serializan; solo su número
      customWordsCount: parseCustomWords(room.config.customWords).length,
    },
     players: [...room.players.values()].map((p) => ({ id: p.id, name: p.name, connected: p.connected, eliminated: room.eliminatedIds.has(p.id), waiting: room.waitingIds.has(p.id) })),
  };
}

function categoryKeys(value) {
  const isEnabledBuiltIn = (key) => Boolean(Object.hasOwn(CATEGORIES, key) && key !== 'mezcla' && !adminConfig.disabledCategories?.[key]);
  if (value === 'mezcla') return [...Object.keys(CATEGORIES).filter(isEnabledBuiltIn), ...Object.keys(adminConfig.customCategories || {}), 'personalizadas'];
  const keys = String(value || '').split(',').filter((key, index, list) => (isEnabledBuiltIn(key) || Object.hasOwn(adminConfig.customCategories || {}, key) || key === 'personalizadas') && key !== 'mezcla' && list.indexOf(key) === index);
  return keys.length ? keys : ['animales'];
}

function getWordPool(room) {
  const custom = parseCustomWords(room.config.customWords);
  if (custom.length) return custom;
  const customCats = adminConfig.customCategories || {};
  const pool = categoryKeys(room.config.category).flatMap((key) => {
    if (key === 'personalizadas') return custom;
    if (customCats[key]) return customCats[key].words;
    if (adminConfig.categoryOverrides?.[key]) return adminConfig.categoryOverrides[key].words;
    return CATEGORIES[key] ? CATEGORIES[key].words : [];
  });
  const allWords = [...new Set(pool)];
  return allWords.length ? allWords : CATEGORIES.animales.words;
}
function getCategoryWordOptions(room) {
  if (!room.config.category) return [];
  const customCats = adminConfig.customCategories || {};
  const pool = categoryKeys(room.config.category).flatMap((key) => {
    if (key === 'personalizadas') return [];
    if (customCats[key]) return customCats[key].words;
    if (adminConfig.categoryOverrides?.[key]) return adminConfig.categoryOverrides[key].words;
    return CATEGORIES[key] ? CATEGORIES[key].words : [];
  });
  return [...new Set(pool)];
}
function getCategoryWordOptionsMeta(room) {
  if (!room.config.category) return [];
  const customCats = adminConfig.customCategories || {};
  const byWord = new Map();
  for (const key of categoryKeys(room.config.category)) {
    if (key === 'personalizadas') continue;
    const custom = customCats[key];
    const override = adminConfig.categoryOverrides?.[key];
    const base = CATEGORIES[key];
    const label = custom?.label || override?.label || base?.label || key;
    const words = custom?.words || override?.words || base?.words || [];
    const infos = custom?.infos || override?.infos || base?.infos || [];
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (!word) continue;
      const rawInfo = Array.isArray(infos) && typeof infos[i] === 'string' ? infos[i].trim() : '';
      let entry = byWord.get(word);
      if (!entry) {
        entry = { word, categories: new Set(), info: '' };
        byWord.set(word, entry);
      }
      entry.categories.add(label);
      if (!entry.info && rawInfo) entry.info = rawInfo;
    }
  }
  return [...byWord.values()]
    .map((entry) => ({
      word: entry.word,
      category: [...entry.categories].join(' + '),
      info: entry.info,
    }))
    .sort((a, b) => a.word.localeCompare(b.word));
}
function sanitizeSelectedImpostorIds(room, candidateIds = room.config.selectedImpostorIds) {
  if (room.config.hostPlays !== false || !Array.isArray(candidateIds)) return [];
  const eligible = new Set(
    [...room.players.values()]
      .filter((p) => p.connected && isPlayingPlayer(room, p.id))
      .map((p) => p.id)
  );
  const limit = Math.max(1, Number(room.config.impostors) || 1);
  const seen = new Set();
  const result = [];
  for (const id of candidateIds) {
    if (typeof id !== 'string' || !eligible.has(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= limit) break;
  }
  return result;
}
function categoryLabelForWord(room, word) {
  return categoryKeys(room.config.category).map((key) => {
    if (key === 'personalizadas') return null;
    const custom = adminConfig.customCategories?.[key];
    const words = custom?.words || adminConfig.categoryOverrides?.[key]?.words || CATEGORIES[key]?.words || [];
    if (!words.includes(word)) return null;
    return custom?.label || adminConfig.categoryOverrides?.[key]?.label || CATEGORIES[key]?.label || key;
  }).filter(Boolean).join(' + ');
}
function resolveCategoryKey(categoryConfig, word) {
  return categoryKeys(categoryConfig).find((k) => {
    if (k === 'personalizadas' || k === 'mezcla') return false;
    const custom = adminConfig.customCategories?.[k];
    const words = custom?.words || adminConfig.categoryOverrides?.[k]?.words || CATEGORIES[k]?.words || [];
    return words.includes(word);
  });
}
function getPistaFor(categoryConfig, word) {
  const key = resolveCategoryKey(categoryConfig, word);
  if (!key) return '';
  const custom = adminConfig.customCategories?.[key];
  const override = adminConfig.categoryOverrides?.[key];
  const catWords = custom?.words || override?.words || CATEGORIES[key]?.words || [];
  const catPistas = custom?.pistas || override?.pistas;
  if (Array.isArray(catPistas)) {
    const idx = catWords.indexOf(word);
    if (idx >= 0 && catPistas[idx]) return catPistas[idx];
  }
  const pistaObj = PISTAS[key];
  return (pistaObj && pistaObj[word]) || '';
}
function getInfoFor(categoryConfig, word) {
  const key = resolveCategoryKey(categoryConfig, word);
  if (!key) return '';
  const custom = adminConfig.customCategories?.[key];
  const override = adminConfig.categoryOverrides?.[key];
  const catWords = custom?.words || override?.words || CATEGORIES[key]?.words || [];
  const catInfos = custom?.infos || override?.infos;
  if (Array.isArray(catInfos)) {
    const idx = catWords.indexOf(word);
    if (idx >= 0 && catInfos[idx]) return catInfos[idx];
  }
  return '';
}

// Pista/info escritas por el anfitrión: solo valen para una palabra escrita a mano.
function typedWordExtra(room, field) {
  const typed = parseCustomWords(room.config.customWords).length > 0
    && room.config.hostPlays === false && !room.config.hostWordFromCatalog;
  return typed ? String(room.config[field] || '') : null;
}

function pickWord(room) {
  const pool = getWordPool(room);
  const fresh = pool.filter((w) => !room.usedWords.includes(w));
  const candidates = fresh.length ? fresh : pool;
  const word = candidates[Math.floor(Math.random() * candidates.length)];
  room.usedWords.push(word);
  if (room.usedWords.length > 500) room.usedWords = room.usedWords.slice(-250);
  return word;
}

/* ------------------------------------------------------------------ */
/* flujo de la ronda                                                   */
/* ------------------------------------------------------------------ */

function broadcastLobby(room) {
  io.to(room.code).emit('lobby:update', serializeRoom(room));
}

function setPhase(room, phase, extra = {}) {
  room.phase = phase;
  room.lastActivity = Date.now();
  io.to(room.code).emit('phase:changed', { phase, ...extra });
}

function startRound(room) {
  const connected = [...room.players.values()].filter((p) => p.connected && isPlayingPlayer(room, p.id));
  const impostors = clamp(room.config.impostors, 1, Math.min(MAX_IMPOSTORS, connected.length - 1));
  const word = room.word || pickWord(room);
  const customWords = parseCustomWords(room.config.customWords);
  const categoryLabel = customWords.length
    ? (room.config.hostPlays === false && room.config.hostWordFromCatalog
      ? categoryLabelForWord(room, customWords[0]) || 'Palabra elegida por el admin'
      : room.config.hostPlays === false ? 'Palabra elegida por el admin' : 'Palabras personalizadas')
    : room.config.category === 'mezcla'
      ? 'Mezcla'
      : categoryKeys(room.config.category).map((key) => {
          if (key === 'personalizadas') return 'Palabras personalizadas';
          const customCats = adminConfig.customCategories || {};
          if (customCats[key]) return customCats[key].label;
          return adminConfig.categoryOverrides?.[key]?.label || (CATEGORIES[key] ? CATEGORIES[key].label : key);
        }).join(' + ');
  // La etiqueta del chip sólo debe mostrar la categoría real de la palabra,
  // no todas las seleccionadas en el lobby.
  const wordCategory = customWords.length
    ? (room.config.hostPlays === false ? (categoryLabelForWord(room, word) || 'Palabra elegida por el admin') : 'Palabras personalizadas')
    : categoryLabelForWord(room, word) || categoryLabel;

  // Evita repetir impostores de la ronda anterior siempre que haya suficientes jugadores
  // alternativos; si no quedan, vuelve al pool completo. Si el admin no juega y eligió
  // impostor(es) manualmente, respeta su elección y completa al azar lo que falte.
  const impostorIds = room.impostorIds
    || (() => {
      const connectedIds = new Set(connected.map((p) => p.id));
      const chosen = room.config.hostPlays === false
        ? sanitizeSelectedImpostorIds(room).filter((id) => connectedIds.has(id)).slice(0, impostors)
        : [];
      if (chosen.length === impostors) {
        return new Set(chosen);
      }
      const previous = room.previousImpostorIds;
      if (chosen.length > 0) {
        const remaining = impostors - chosen.length;
        const remainingPlayers = connected.filter((p) => !chosen.includes(p.id));
        const fresh = previous
          ? remainingPlayers.filter((p) => !previous.has(p.id))
          : remainingPlayers;
        const pool = fresh.length >= remaining ? fresh : remainingPlayers;
        const picked = shuffle(pool.map((p) => p.id)).slice(0, remaining);
        return new Set([...chosen, ...picked]);
      }
      const fresh = previous
        ? connected.filter((p) => !previous.has(p.id))
        : connected;
      const pool = fresh.length >= impostors ? fresh : connected;
      return new Set(shuffle(pool.map((p) => p.id)).slice(0, impostors));
    })();

  const starter = connected[Math.floor(Math.random() * connected.length)];
  room.starterName = starter.name;
  room.starterId = starter.id;

  room.word = word;
  room.categoryLabel = wordCategory;
  room.impostorIds = impostorIds;
  room.previousImpostorIds = new Set(impostorIds);
  room.revealData = null;
  room.roleByPlayer = new Map();
  room.startedAt = Date.now();

  const getPista = (word) => typedWordExtra(room, 'customPista') ?? getPistaFor(room.config.category, word);
  const getInfo = (word) => typedWordExtra(room, 'customInfo') ?? getInfoFor(room.config.category, word);

  for (const p of connected) {
    const payload = impostorIds.has(p.id)
      ? { role: 'impostor', category: room.config.impostorHint ? wordCategory : '', starter: starter.name, starterId: starter.id, pista: room.config.impostorHint ? getPista(word) : '', info: '', startedAt: room.startedAt }
      : { role: 'player', word, category: wordCategory, starter: starter.name, starterId: starter.id, pista: getPista(word), info: getInfo(word), startedAt: room.startedAt };
    room.roleByPlayer.set(p.id, payload);
    const sock = io.sockets.sockets.get(p.id);
    if (sock) sock.emit('round:started', payload);
  }
  const host = room.players.get(room.hostId);
  if (host && host.connected && !isPlayingPlayer(room, host.id)) {
    const payload = {
      role: 'player',
      word,
      category: wordCategory,
      starter: starter.name,
      starterId: starter.id,
      info: getInfo(word),
      impostors: [...impostorIds].map((id) => room.players.get(id)?.name || '?'),
      startedAt: room.startedAt,
      observe: true,
    };
    room.roleByPlayer.set(host.id, payload);
    io.sockets.sockets.get(host.id)?.emit('round:started', payload);
  }

  setPhase(room, 'round', { startedAt: room.startedAt, starter: room.starterName, starterId: room.starterId, impostorCount: impostorIds.size });
}

function finishGame(room) {
  if (room.phase !== 'round') return;

  const playersById = Object.fromEntries([...room.players.entries()]);
  const result = {
    gameOver: true,
    word: room.word,
    category: room.categoryLabel,
    info: typedWordExtra(room, 'customInfo') ?? getInfoFor(room.config.category, room.word),
    durationMs: Date.now() - room.startedAt,
    impostors: [...(room.impostorIds || [])].map((id) => ({ id, name: playersById[id]?.name ?? '?' })),
  };
  room.revealData = result;
  room.waitingIds = new Set(); // los que esperaban ya entran a la siguiente ronda
  setPhase(room, 'gameover');
  io.to(room.code).emit('game:over', result);
  broadcastLobby(room); // limpia el estado "esperando" del listado en todos los clientes
}

function resetToLobby(room) {
  room.phase = 'lobby';
  room.word = null;
  room.categoryLabel = null;
  room.starterName = null;
  room.impostorIds = null;
  room.eliminatedIds = new Set();
  room.waitingIds = new Set();
  room.roleByPlayer = new Map();
  room.revealData = null;
  room.config.selectedImpostorIds = [];
  broadcastLobby(room);
  io.to(room.code).emit('phase:changed', { phase: 'lobby' });
  // El cliente vacía la lista al volver al lobby: se reenvía al anfitrión
  // (si no juega) para que el selector conserve las palabras de las categorías.
  const hostSock = room.hostId && io.sockets.sockets.get(room.hostId);
  if (hostSock && room.config.hostPlays === false) {
    hostSock.emit('word:options', getCategoryWordOptions(room).sort((a, b) => a.localeCompare(b)));
    hostSock.emit('word:optionsMeta', getCategoryWordOptionsMeta(room));
    hostSock.emit('impostor:selected', []);
  }
}

function endRoom(room) {
  io.to(room.code).emit('game:ended');
  for (const playerSocket of io.sockets.sockets.values()) {
    if (playerSocket.data.roomCode !== room.code) continue;
    playerSocket.data.roomCode = null;
    playerSocket.data.playerId = null;
    playerSocket.leave(room.code);
  }
  rooms.delete(room.code);
}

/* ------------------------------------------------------------------ */
/* socket.io                                                           */
/* ------------------------------------------------------------------ */

const getRoomOf = (socket) => {
  const code = socket.data.roomCode;
  return code ? rooms.get(code) || null : null;
};
const isHost = (socket, room) => Boolean(room) && room.hostId === socket.data.playerId;
const ackOk = (ack) => { if (typeof ack === 'function') ack({ ok: true }); };
const ackErr = (ack, error) => { if (typeof ack === 'function') ack({ error }); };

io.on('connection', (socket) => {
  socket.data.roomCode = null;
  socket.data.playerId = null;

  function remapIds(room, oldId, newId) {
    if (room.hostId === oldId) room.hostId = newId;
    if (room.originalHostId === oldId) room.originalHostId = newId;
    if (room.impostorIds && room.impostorIds.has(oldId)) {
      room.impostorIds.delete(oldId);
      room.impostorIds.add(newId);
    }
    if (room.previousImpostorIds && room.previousImpostorIds.has(oldId)) {
      room.previousImpostorIds.delete(oldId);
      room.previousImpostorIds.add(newId);
    }
    if (room.eliminatedIds.has(oldId)) {
      room.eliminatedIds.delete(oldId);
      room.eliminatedIds.add(newId);
    }
    if (room.waitingIds.has(oldId)) {
      room.waitingIds.delete(oldId);
      room.waitingIds.add(newId);
    }
    if (Array.isArray(room.config.selectedImpostorIds) && room.config.selectedImpostorIds.includes(oldId)) {
      room.config.selectedImpostorIds = room.config.selectedImpostorIds.map((id) => (id === oldId ? newId : id));
    }
    const role = room.roleByPlayer.get(oldId);
    if (role) {
      room.roleByPlayer.delete(oldId);
      room.roleByPlayer.set(newId, role);
    }
  }

  function sendWordOptions(room, sock) {
    if (sock.id === room.hostId && room.config.hostPlays === false) {
      sock.emit('word:options', getCategoryWordOptions(room).sort((a, b) => a.localeCompare(b)));
      sock.emit('word:optionsMeta', getCategoryWordOptionsMeta(room));
    } else {
      sock.emit('word:options', []);
      sock.emit('word:optionsMeta', []);
    }
  }

  function sendSelectedImpostors(room, sock) {
    if (!sock) return;
    if (sock.id === room.hostId && room.config.hostPlays === false) {
      sock.emit('impostor:selected', sanitizeSelectedImpostorIds(room));
    } else {
      sock.emit('impostor:selected', []);
    }
  }

  function replayRoundState(room, sock) {
    const pid = sock.data.playerId;
    if (room.waitingIds.has(pid)) {
      // Los que esperan no tienen rol en la ronda actual, pero ven el reloj
      // de la partida en su vista de espera.
      if (room.phase === 'round') sock.emit('round:clock', { startedAt: room.startedAt });
      return;
    }
    if (room.phase === 'round') {
      if (room.starterName) sock.emit('phase:changed', { phase: 'round', starter: room.starterName, starterId: room.starterId, startedAt: room.startedAt, impostorCount: room.impostorIds ? room.impostorIds.size : room.config.impostors });
      const role = room.roleByPlayer.get(pid);
      if (role) sock.emit('round:started', role);
    } else if (room.phase === 'gameover' && room.revealData) {
      sock.emit('game:over', room.revealData);
    }
  }

  function leaveRoom(remove = false) {
    const room = getRoomOf(socket);
    const pid = socket.data.playerId;
    socket.data.roomCode = null;
    socket.data.playerId = null;
    if (!room || !pid) return;
    socket.leave(room.code); // al salirse no debe seguir recibiendo eventos de la sala
    const p = room.players.get(pid);
    if (!p) return;
    if (room.hostId === pid) {
      const next = [...room.players.entries()]
        .filter(([id]) => id !== pid)
        .find(([, x]) => x.connected && !room.waitingIds.has(x.id));
      room.hostId = next ? next[0] : null;
    }
    if (remove) {
      // Salida voluntaria: se elimina del todo de la sala en vez de dejarlo en standby.
      room.players.delete(pid);
      room.waitingIds.delete(pid);
    } else {
      // Desconexión real: se conserva para permitir reconexión.
      p.connected = false;
    }
    room.config.selectedImpostorIds = sanitizeSelectedImpostorIds(room);
    room.lastActivity = Date.now();
    if (remove && ![...room.players.values()].some((player) => player.connected)) {
      endRoom(room);
      return;
    }
    sendSelectedImpostors(room, room.hostId && io.sockets.sockets.get(room.hostId));
    broadcastLobby(room);
  }

  /* ---- creación y unión ---- */

  socket.on('room:create', ({ name, customWords } = {}, ack) => {
    const clean = sanitizeName(name);
    if (!clean) return ackErr(ack, 'Escribe un nombre (1-20 caracteres)');
    const room = createRoom(socket.id, clean);
    // Palabras preparadas en privado ANTES de crear la partida (pantalla de inicio)
    if (typeof customWords === 'string' && customWords.trim()) {
      room.config.customWords = customWords.slice(0, 2000);
      room.config.category = 'personalizadas';
    }
    socket.data.roomCode = room.code;
    socket.data.playerId = socket.id;
    socket.join(room.code);
    ackOk(ack);
    socket.emit('room:joined', { room: serializeRoom(room), me: socket.id, reconnectToken: room.players.get(socket.id).reconnectToken });
    broadcastLobby(room);
  });

  socket.on('room:join', ({ code, name, playerId, reconnectToken, customWords } = {}, ack) => {
    const now = Date.now();
    const address = socket.handshake.address || 'unknown';
    const attempts = (joinAttempts.get(address) || []).filter((at) => now - at < JOIN_WINDOW_MS);
    if (attempts.length >= JOIN_MAX_ATTEMPTS) {
      joinAttempts.set(address, attempts);
      return ackErr(ack, 'Demasiados intentos. Inténtalo más tarde');
    }
    attempts.push(now);
    joinAttempts.set(address, attempts);
    const room = rooms.get(normalizeCode(code));
    const clean = sanitizeName(name);
    if (!room) return ackErr(ack, 'Código no encontrado. ¿Seguro que es correcto?');
    if (!clean) return ackErr(ack, 'Escribe un nombre (1-20 caracteres)');

    // Mezcla en privado las palabras del jugador (preparadas antes de la partida).
    // La lista NUNCA se serializa a los clientes: solo cuenta para el sorteo.
    const mergeWords = () => {
      if (typeof customWords !== 'string' || !customWords.trim()) return;
      const merged = parseCustomWords(room.config.customWords + '\n' + customWords);
      room.config.customWords = merged.join('\n');
      if (room.config.category === 'animales') room.config.category = 'personalizadas';
    };

    // Reconexión del mismo jugador (recarga de página / caída de red)
    if (playerId && room.players.has(playerId)) {
      const p = room.players.get(playerId);
      if (typeof reconnectToken !== 'string' || reconnectToken.length !== 64 || reconnectToken !== p.reconnectToken) {
        return ackErr(ack, 'Sesión de reconexión no válida');
      }
      const taken = [...room.players.values()].some(
        (x) => x.id !== playerId && x.name.toLowerCase() === clean.toLowerCase()
      );
      if (taken) return ackErr(ack, 'Ese nombre ya está en la partida');

      // expulsar el socket antiguo para no dejar jugadores fantasma
      const oldSock = io.sockets.sockets.get(playerId);
      if (oldSock && oldSock.id !== socket.id) {
        oldSock.emit('session:replaced');
        oldSock.leave(room.code);
        oldSock.data.roomCode = null;
        oldSock.data.playerId = null;
      }

      p.name = clean;
      p.id = socket.id;
      p.connected = true;
      room.players.delete(playerId);
      room.players.set(socket.id, p);
      remapIds(room, playerId, socket.id);
      if (room.originalHostId === socket.id) room.hostId = socket.id;
      mergeWords();
      socket.data.roomCode = room.code;
      socket.data.playerId = socket.id;
      socket.join(room.code);
      ackOk(ack);
      socket.emit('room:joined', { room: serializeRoom(room), me: socket.id, reconnectToken: p.reconnectToken });
      sendWordOptions(room, socket);
      sendSelectedImpostors(room, socket);
      broadcastLobby(room);
      replayRoundState(room, socket);
      return;
    }

    // Nuevos jugadores: entran siempre entre rondas; con una ronda en curso se quedan
    // esperando (no juegan esa ronda) y con el reveal ya abierto ven directamente el resultado.
    // Sala huérfana con la ronda a medias: solo se reabre el lobby si el anfitrión
    // original ya no es miembro de la sala (abandono real). Si sigue siendo miembro
    // aunque esté desconectado (móviles apagados), la ronda se conserva para que
    // pueda reconectar y terminarla; un nuevo jugador se suma como "esperando".
    if (!room.hostId && room.phase !== 'lobby' && !room.players.has(room.originalHostId)) resetToLobby(room);
    const joiningMidRound = room.phase === 'round';
    if (!joiningMidRound && room.phase !== 'lobby' && room.phase !== 'gameover') {
      return ackErr(ack, 'La partida ya no admite jugadores');
    }

    const taken = [...room.players.values()].some((x) => x.name.toLowerCase() === clean.toLowerCase());
    if (taken) return ackErr(ack, 'Ese nombre ya está en la partida');
    if (room.players.size >= MAX_PLAYERS) return ackErr(ack, `Partida llena (máx ${MAX_PLAYERS} jugadores)`);

    if (!room.hostId) room.hostId = socket.id; // sala huérfana: el primero que entra manda
    const reconnectTokenForPlayer = crypto.randomBytes(32).toString('hex');
    room.players.set(socket.id, { id: socket.id, name: clean, connected: true, reconnectToken: reconnectTokenForPlayer });
    if (joiningMidRound) room.waitingIds.add(socket.id);
    mergeWords();
    socket.data.roomCode = room.code;
    socket.data.playerId = socket.id;
    socket.join(room.code);
    ackOk(ack);
      socket.emit('room:joined', { room: serializeRoom(room), me: socket.id, reconnectToken: reconnectTokenForPlayer });
      sendWordOptions(room, socket);
      sendSelectedImpostors(room, socket);
      broadcastLobby(room);
      replayRoundState(room, socket);
  });

  socket.on('lobby:leave', (ack) => {
    const room = getRoomOf(socket);
    if (room && isHost(socket, room)) {
      endRoom(room);
      return ackOk(ack);
    }
    leaveRoom(true);
    ackOk(ack);
  });
  socket.on('round:leave', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !socket.data.playerId) return ackErr(ack, 'No estás en una partida');
    if (isHost(socket, room)) {
      endRoom(room);
      return ackOk(ack);
    }
    leaveRoom(true);
    socket.emit('game:ended');
    ackOk(ack);
  });
  socket.on('game:end', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede finalizar la partida');
    endRoom(room);
    ackOk(ack);
  });
  socket.on('disconnect', () => leaveRoom(false));

  /* ---- lobby: configuración y expulsiones ---- */

  socket.on('config:set', (cfg = {}, ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede cambiar la configuración');
    if (room.phase !== 'lobby') return ackErr(ack, 'La configuración solo se cambia entre rondas');
    // Aplica SOLO los campos presentes: cada control del cliente envía solo su campo,
    // así un cambio (p. ej. categoría) nunca pisa el valor recién puesto en el stepper.
    if (typeof cfg.impostors !== 'undefined') {
      const connectedCount = [...room.players.values()].filter((p) => p.connected && isPlayingPlayer(room, p.id)).length;
      const maxImpostors = Math.max(1, Math.min(MAX_IMPOSTORS, connectedCount - 1));
      room.config.impostors = clamp(Number(cfg.impostors) || 1, 1, maxImpostors);
    }
    if (typeof cfg.category === 'string') room.config.category = cfg.category === 'mezcla'
      ? 'mezcla'
      : cfg.category.trim() ? categoryKeys(cfg.category).join(',') : '';
    if (typeof cfg.customWords === 'string') room.config.customWords = cfg.customWords.slice(0, 2000);
    if (typeof cfg.customPista === 'string') room.config.customPista = cfg.customPista.trim().slice(0, 120);
    if (typeof cfg.customInfo === 'string') room.config.customInfo = cfg.customInfo.trim().slice(0, 240);
    if (typeof cfg.impostorHint !== 'undefined') room.config.impostorHint = cfg.impostorHint === true;
    if (typeof cfg.hostPlays !== 'undefined') {
      room.config.hostPlays = cfg.hostPlays !== false;
      if (room.config.hostPlays !== false) room.config.selectedImpostorIds = [];
    }
    if (typeof cfg.hostWordFromCatalog !== 'undefined') room.config.hostWordFromCatalog = cfg.hostWordFromCatalog === true;
    if (Array.isArray(cfg.selectedImpostorIds)) {
      room.config.selectedImpostorIds = sanitizeSelectedImpostorIds(room, cfg.selectedImpostorIds);
    }
    room.config.selectedImpostorIds = sanitizeSelectedImpostorIds(room);
    room.lastActivity = Date.now();
    sendWordOptions(room, socket);
    sendSelectedImpostors(room, socket);
    broadcastLobby(room);
    ackOk(ack);
  });

  socket.on('lobby:kick', ({ playerId } = {}, ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede expulsar');
    const p = room.players.get(playerId);
    if (!p || playerId === room.hostId) return ackOk(ack);
    const target = io.sockets.sockets.get(playerId);
    if (target) {
      target.emit('kicked');
      target.leave(room.code);
      target.data.roomCode = null;
      target.data.playerId = null;
    }
    room.players.delete(playerId);
    room.config.selectedImpostorIds = sanitizeSelectedImpostorIds(room);
    room.lastActivity = Date.now();
    sendSelectedImpostors(room, room.hostId && io.sockets.sockets.get(room.hostId));
    broadcastLobby(room);
    ackOk(ack);
  });

  socket.on('lobby:setHost', ({ playerId } = {}, ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede cambiar de anfitrión');
    if (room.phase === 'round' && room.config.hostPlays === false) return ackErr(ack, 'No se puede cambiar de anfitrión durante la ronda si el anfitrión no juega');
    if (!playerId || !room.players.has(playerId)) return ackErr(ack, 'Jugador no encontrado');
    if (playerId === room.hostId) return ackOk(ack);
    const prevHostId = room.hostId;
    room.hostId = playerId;
    room.originalHostId = playerId;
    room.config.selectedImpostorIds = [];
    room.lastActivity = Date.now();
    sendSelectedImpostors(room, prevHostId && io.sockets.sockets.get(prevHostId));
    sendSelectedImpostors(room, io.sockets.sockets.get(playerId));
    broadcastLobby(room);
    io.to(room.code).emit('host:changed', { name: room.players.get(playerId)?.name ?? '' });
    ackOk(ack);
  });

  /* ---- ronda ---- */

  socket.on('round:start', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede empezar');
    if (room.phase !== 'lobby') return ackErr(ack, 'Ya hay una ronda en curso');
    const connected = [...room.players.values()].filter((p) => p.connected && isPlayingPlayer(room, p.id) && !room.eliminatedIds.has(p.id));
    if (connected.length < MIN_PLAYERS) return ackErr(ack, `Se necesitan al menos ${MIN_PLAYERS} jugadores`);
    if (!String(room.config.category || '').trim() && !parseCustomWords(room.config.customWords).length) {
      return ackErr(ack, 'Selecciona al menos una categoría o escribe una palabra');
    }
    startRound(room);
    ackOk(ack);
  });

  socket.on('round:reveal', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede revelar');
    if (room.phase !== 'round') return ackOk(ack);
    finishGame(room);
    ackOk(ack);
  });

  socket.on('round:next', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede avanzar');
    if (room.phase !== 'gameover') return ackErr(ack, 'No hay una ronda que continuar');
    resetToLobby(room);
    ackOk(ack);
  });

  socket.on('impostor:mark', (ack) => {
    const room = getRoomOf(socket);
    if (!room || !isHost(socket, room)) return ackErr(ack, 'Solo el anfitrión puede marcar al impostor');
    if (room.phase !== 'round') return ackErr(ack, 'Solo puedes marcar durante la ronda');
    finishGame(room);
    ackOk(ack);
  });
});

server.listen(PORT, () => {
  console.log(`[el-impostor] escuchando en :${PORT}`);
});

function shutdown() {
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 3000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'dist', 'el-impostor', 'browser', 'index.html'));
});
