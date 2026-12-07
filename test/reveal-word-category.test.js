'use strict';
/* Test: al acabar la partida (game:over), reveal.category debe mostrar solo la
   categoría a la que pertenece la palabra elegida, no todas las categorías
   seleccionadas en el lobby ni "Mezcla". */
const URL = process.env.URL || 'http://127.0.0.1:3111';
const { io } = require('socket.io-client');
const { CATEGORIES } = require('../words.js');

const onEvent = (s, ev, timeout = 5000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`timeout ${ev}`)), timeout);
  s.once(ev, (d) => { clearTimeout(t); res(d); });
});
const emitAckP = (s, ev, payload) => new Promise((res) => {
  if (payload === undefined) s.emit(ev, (r) => res(r || {}));
  else s.emit(ev, payload, (r) => res(r || {}));
});

let fails = 0;
const check = (label, ok, extra = '') => {
  console.log(`${ok ? '✅' : '❌'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!ok) fails++;
};

function expectedCategoryLabel(word) {
  return Object.entries(CATEGORIES)
    .filter(([key, cat]) => key !== 'mezcla' && cat.words.includes(word))
    .map(([, cat]) => cat.label)
    .join(' + ');
}

(async () => {
  const host = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  const p2 = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  const p3 = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
  await Promise.all([onEvent(host, 'connect'), onEvent(p2, 'connect'), onEvent(p3, 'connect')]);

  const joinedHostP = onEvent(host, 'room:joined');
  check('room:create ok', (await emitAckP(host, 'room:create', { name: 'Host' })).ok === true);
  const { room } = await joinedHostP;

  await Promise.all([
    emitAckP(p2, 'room:join', { code: room.code, name: 'Ana' }),
    emitAckP(p3, 'room:join', { code: room.code, name: 'Luis' }),
  ]);

  // 1) Múltiples categorías seleccionadas
  check('config:set animales,futbol', (await emitAckP(host, 'config:set', { category: 'animales,futbol' })).ok === true);
  let rolesP = Promise.all([onEvent(host, 'round:started'), onEvent(p2, 'round:started'), onEvent(p3, 'round:started')]);
  check('round:start (multi)', (await emitAckP(host, 'round:start')).ok === true);
  let roles = await rolesP;
  let playerRole = roles.find((r) => r.role === 'player');

  let overP = onEvent(host, 'game:over');
  check('impostor:mark (multi)', (await emitAckP(host, 'impostor:mark')).ok === true);
  let reveal = await overP;
  let expected = expectedCategoryLabel(reveal.word);
  check('multi: reveal.category coincide con la categoría real de la palabra', reveal.category === expected, `word="${reveal.word}" got="${reveal.category}" expected="${expected}"`);
  check('multi: reveal.category no muestra todas las categorías juntas', reveal.category !== 'Animales + Fútbol', `got="${reveal.category}"`);
  check('multi: reveal.category coincide con round:started', reveal.category === playerRole.category, `reveal="${reveal.category}" round="${playerRole.category}"`);

  // Volver al lobby
  const lobbyP = onEvent(host, 'phase:changed');
  check('round:next ok', (await emitAckP(host, 'round:next')).ok === true);
  await lobbyP;

  // 2) Categoría "mezcla"
  check('config:set mezcla', (await emitAckP(host, 'config:set', { category: 'mezcla' })).ok === true);
  rolesP = Promise.all([onEvent(host, 'round:started'), onEvent(p2, 'round:started'), onEvent(p3, 'round:started')]);
  check('round:start (mezcla)', (await emitAckP(host, 'round:start')).ok === true);
  roles = await rolesP;
  playerRole = roles.find((r) => r.role === 'player');

  overP = onEvent(host, 'game:over');
  check('impostor:mark (mezcla)', (await emitAckP(host, 'impostor:mark')).ok === true);
  reveal = await overP;
  expected = expectedCategoryLabel(reveal.word);
  check('mezcla: reveal.category coincide con la categoría real de la palabra', reveal.category === expected, `word="${reveal.word}" got="${reveal.category}" expected="${expected}"`);
  check('mezcla: reveal.category no es "Mezcla"', reveal.category !== 'Mezcla', `got="${reveal.category}"`);
  check('mezcla: reveal.category coincide con round:started', reveal.category === playerRole.category, `reveal="${reveal.category}" round="${playerRole.category}"`);

  host.close(); p2.close(); p3.close();
  console.log(fails === 0 ? '\n✅ TODO OK' : `\n❌ ${fails} fallos`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
