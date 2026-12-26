'use strict';
/* Test: word:optionsMeta entrega { word, category, info } ordenado alfabéticamente
   solo al host cuando hostPlays === false, mantiene word:options como string[] y
   expone info extra cuando una categoría tiene infos. */
const URL = process.env.URL || 'http://127.0.0.1:3111';
const { io } = require('socket.io-client');
const { CATEGORIES } = require('../words.js');

const onEvent = (s, ev, timeout = 5000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout ${ev}`)), timeout);
    s.once(ev, (d) => { clearTimeout(t); res(d); });
  });
const emitAckP = (s, ev, payload) => new Promise((res) => s.emit(ev, payload, (r) => res(r || {})));
const waitFor = (s, ev, pred) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout esperando ${ev}`)), 6000);
    const h = (d) => { if (pred(d)) { clearTimeout(t); s.off(ev, h); res(d); } };
    s.on(ev, h);
  });

let fails = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '✅' : '❌'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) fails++;
};

(async () => {
  const host = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  await onEvent(host, 'connect');
  const joinedP = onEvent(host, 'room:joined');
  check('room:create ok', (await emitAckP(host, 'room:create', { name: 'Host' })).ok === true);
  const joined = await joinedP;
  const code = joined.room.code;

  const p1 = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  await onEvent(p1, 'connect');
  let p1NonEmptyMeta = false;
  p1.on('word:optionsMeta', (items) => {
    if (Array.isArray(items) && items.length > 0) p1NonEmptyMeta = true;
  });
  check('join P1 ok', (await emitAckP(p1, 'room:join', { code, name: 'P1', playerId: null })).ok === true);

  // hostPlays: true → word:optionsMeta vacío aunque haya categoría
  let metaP = waitFor(host, 'word:optionsMeta', (m) => Array.isArray(m));
  await emitAckP(host, 'config:set', { category: 'cine' });
  let meta = await metaP;
  check('hostPlays=true → word:optionsMeta vacío', meta.length === 0, `len=${meta.length}`);

  // hostPlays: false → word:optionsMeta con categoría cine
  metaP = waitFor(host, 'word:optionsMeta', (m) => Array.isArray(m) && m.length > 0);
  const woP = waitFor(host, 'word:options', (w) => Array.isArray(w) && w.length > 0);
  await emitAckP(host, 'config:set', { hostPlays: false });
  let wo;
  [meta, wo] = await Promise.all([metaP, woP]);
  check('word:options sigue siendo string[]', wo.every((w) => typeof w === 'string'), `len=${wo.length}`);
  check('word:optionsMeta poblado para cine', meta.length === CATEGORIES.cine.words.length, `len=${meta.length}`);
  check(
    'cada item tiene word, category e info string',
    meta.every((i) => typeof i.word === 'string' && i.category === 'Cine y TV' && typeof i.info === 'string'),
  );
  const sorted = [...meta].sort((a, b) => a.word.localeCompare(b.word));
  check(
    'ordenado alfabéticamente',
    meta.every((i, idx) => i.word === sorted[idx].word),
  );
  // Verificación extra de que word:options sigue siendo string[]
  const woCheckP = waitFor(host, 'word:options', (w) => Array.isArray(w) && w.length > CATEGORIES.cine.words.length);
  const metaMultiP = waitFor(host, 'word:optionsMeta', (m) => Array.isArray(m) && m.length > CATEGORIES.cine.words.length);
  await emitAckP(host, 'config:set', { category: 'cine,animales' });
  const [woMulti, metaMulti] = await Promise.all([woCheckP, metaMultiP]);
  check(
    'word:options sigue siendo string[] con varias categorías',
    woMulti.every((w) => typeof w === 'string'),
    `len=${woMulti.length}`,
  );
  const catsSeen = new Set(metaMulti.map((i) => i.category));
  check(
    'word:optionsMeta distingue categorías',
    catsSeen.has('Cine y TV') && catsSeen.has('Animales'),
    JSON.stringify([...catsSeen]),
  );

  // Si existe categoría custom con infos (opcional en entorno aislado)
  if (process.env.ADMIN_USER && process.env.ADMIN_PASS) {
    const loginRes = await fetch(`${URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: process.env.ADMIN_USER, password: process.env.ADMIN_PASS }),
    });
    const { token } = await loginRes.json();
    const catKey = `meta_info_${Date.now().toString(36)}`;
    const createRes = await fetch(`${URL}/api/admin/categories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        key: catKey,
        label: 'Test Info',
        words: ['Alfa', 'Beta'],
        pistas: ['pista a', 'pista b'],
        infos: ['Info de Alfa', ''],
      }),
    });
    check('crear categoría con infos ok', createRes.ok, `status=${createRes.status}`);
    const customMetaP = waitFor(
      host,
      'word:optionsMeta',
      (m) => Array.isArray(m) && m.some((i) => i.word === 'Alfa'),
    );
    await emitAckP(host, 'config:set', { category: catKey });
    const customMeta = await customMetaP;
    const alfa = customMeta.find((i) => i.word === 'Alfa');
    const beta = customMeta.find((i) => i.word === 'Beta');
    check('Alfa conserva info extra', alfa?.category === 'Test Info' && alfa?.info === 'Info de Alfa', JSON.stringify(alfa));
    check('Beta sin info extra queda vacío', beta?.category === 'Test Info' && beta?.info === '', JSON.stringify(beta));

    await fetch(`${URL}/api/admin/categories/${catKey}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  // Sin categoría → word:optionsMeta vacío
  metaP = waitFor(host, 'word:optionsMeta', (m) => Array.isArray(m) && m.length === 0);
  await emitAckP(host, 'config:set', { category: '' });
  meta = await metaP;
  check('deseleccionar categoría → word:optionsMeta vacío', meta.length === 0);

  // Privacidad: jugador no-host nunca recibió word:optionsMeta con datos
  check('no-host nunca recibe word:optionsMeta con datos', !p1NonEmptyMeta);

  console.log(fails === 0 ? '\n✅ TODO OK' : `\n❌ ${fails} fallos`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
