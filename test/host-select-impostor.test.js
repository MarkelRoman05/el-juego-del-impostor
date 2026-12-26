'use strict';
/* Test: selección manual de impostor(es) cuando hostPlays === false,
   privacidad de selectedImpostorIds y emisión de impostorCount en phase:changed. */
const URL = process.env.URL || 'http://127.0.0.1:3111';
const { io } = require('socket.io-client');

const onEvent = (s, ev, timeout = 5000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout ${ev}`)), timeout);
    s.once(ev, (d) => { clearTimeout(t); res(d); });
  });
const emitAckP = (s, ev, payload) => new Promise((res) => s.emit(ev, payload, (r) => res(r || {})));
const emitAck = (s, ev) => new Promise((res) => s.emit(ev, (r) => res(r || {})));
const waitFor = (s, ev, pred) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout esperando ${ev}`)), 6000);
    const h = (d) => { if (pred(d)) { clearTimeout(t); s.off(ev, h); res(d); } };
    s.on(ev, h);
  });
const waitPhase = (s, phase, timeout = 5000) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`timeout esperando phase:${phase}`)), timeout);
    const h = (d) => { if (d.phase === phase) { clearTimeout(t); s.off('phase:changed', h); res(d); } };
    s.on('phase:changed', h);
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
  const hostJoined = await joinedP;
  const hostId = hostJoined.me;
  const code = hostJoined.room.code;

  let leakedInLobby = false;
  let nonHostGotSelected = false;

  const players = [];
  for (const name of ['P1', 'P2', 'P3']) {
    const s = io(URL, { transports: ['websocket'], reconnection: false, forceNew: true });
    await onEvent(s, 'connect');
    s.on('lobby:update', (room) => {
      if ('selectedImpostorIds' in (room.config || {})) leakedInLobby = true;
    });
    s.on('impostor:selected', (ids) => {
      if (Array.isArray(ids) && ids.length > 0) nonHostGotSelected = true;
    });
    const jP = onEvent(s, 'room:joined');
    check(`join ${name} ok`, (await emitAckP(s, 'room:join', { code, name, playerId: null })).ok === true);
    const j = await jP;
    players.push({ name, id: j.me, socket: s });
  }
  host.on('lobby:update', (room) => {
    if ('selectedImpostorIds' in (room.config || {})) leakedInLobby = true;
  });

  const [p1, p2, p3] = players;
  await new Promise((r) => setTimeout(r, 150));

  // Host no juega + categoría
  await emitAckP(host, 'config:set', { hostPlays: false, category: 'animales', impostors: 1 });

  // 1) Elegir ID inválido y hostId → deben ignorarse
  let selP = waitFor(host, 'impostor:selected', (ids) => Array.isArray(ids));
  await emitAckP(host, 'config:set', { selectedImpostorIds: [hostId, 'id-inexistente'] });
  let sel = await selP;
  check('hostId e ID inexistente son ignorados', sel.length === 0, JSON.stringify(sel));

  // 2) Elegir 1 impostor concreto (P2)
  selP = waitFor(host, 'impostor:selected', (ids) => ids.length === 1 && ids[0] === p2.id);
  await emitAckP(host, 'config:set', { selectedImpostorIds: [p2.id] });
  sel = await selP;
  check('P2 guardado como impostor seleccionado', sel.length === 1 && sel[0] === p2.id);

  let hostRoleP = onEvent(host, 'round:started');
  let playerRolesP = Promise.all(players.map((p) => onEvent(p.socket, 'round:started')));
  let phaseP = waitPhase(p1.socket, 'round');
  check('round:start (1 elegido) ok', (await emitAck(host, 'round:start')).ok === true);
  let [hostRole, playerRoles, phaseRound] = await Promise.all([hostRoleP, playerRolesP, phaseP]);
  check('phase:changed incluye impostorCount=1', phaseRound.impostorCount === 1, `impostorCount=${phaseRound.impostorCount}`);
  check('P2 es exactamente el impostor', playerRoles[1].role === 'impostor' && playerRoles[0].role === 'player' && playerRoles[2].role === 'player');
  check('host observador ve a P2 como impostor', hostRole.observe === true && hostRole.impostors?.length === 1 && hostRole.impostors[0] === 'P2', JSON.stringify(hostRole.impostors));

  // Volver al lobby → selectedImpostorIds debe limpiarse
  const backSelP = waitFor(host, 'impostor:selected', (ids) => Array.isArray(ids) && ids.length === 0);
  let goOverP = waitPhase(host, 'gameover');
  await emitAck(host, 'impostor:mark');
  await goOverP;
  let backLobbyP = waitPhase(host, 'lobby');
  await emitAck(host, 'round:next');
  await backLobbyP;
  const clearedSel = await backSelP;
  check('tras round:next selectedImpostorIds se limpia', clearedSel.length === 0);

  // 3) Con impostors=2, elegir 2 concretos (P1 y P3)
  await emitAckP(host, 'config:set', { impostors: 2 });
  selP = waitFor(host, 'impostor:selected', (ids) => ids.length === 2);
  await emitAckP(host, 'config:set', { selectedImpostorIds: [p1.id, p3.id] });
  sel = await selP;
  check('P1 y P3 guardados como impostores', sel.includes(p1.id) && sel.includes(p3.id));

  hostRoleP = onEvent(host, 'round:started');
  playerRolesP = Promise.all(players.map((p) => onEvent(p.socket, 'round:started')));
  phaseP = waitPhase(p2.socket, 'round');
  check('round:start (2 elegidos) ok', (await emitAck(host, 'round:start')).ok === true);
  [hostRole, playerRoles, phaseRound] = await Promise.all([hostRoleP, playerRolesP, phaseP]);
  check('phase:changed incluye impostorCount=2', phaseRound.impostorCount === 2, `impostorCount=${phaseRound.impostorCount}`);
  check(
    'exactamente P1 y P3 son impostores',
    playerRoles[0].role === 'impostor' && playerRoles[1].role === 'player' && playerRoles[2].role === 'impostor',
  );
  check(
    'host observador ve 2 impostores (P1 y P3)',
    hostRole.impostors?.length === 2 && hostRole.impostors.includes('P1') && hostRole.impostors.includes('P3'),
    JSON.stringify(hostRole.impostors),
  );

  goOverP = waitPhase(host, 'gameover');
  await emitAck(host, 'impostor:mark');
  await goOverP;
  backLobbyP = waitPhase(host, 'lobby');
  await emitAck(host, 'round:next');
  await backLobbyP;

  // 4) Recorte al bajar impostors de 2 a 1
  await emitAckP(host, 'config:set', { impostors: 2, selectedImpostorIds: [p1.id, p3.id] });
  selP = waitFor(host, 'impostor:selected', (ids) => ids.length === 1);
  await emitAckP(host, 'config:set', { impostors: 1 });
  sel = await selP;
  check('al bajar impostors a 1 se recorta la selección a 1', sel.length === 1 && sel[0] === p1.id, JSON.stringify(sel));

  // 5) Selección parcial: impostors=2, solo P1 elegido → el 2º se completa al azar
  await emitAckP(host, 'config:set', { impostors: 2 });
  selP = waitFor(host, 'impostor:selected', (ids) => ids.length === 1 && ids[0] === p1.id);
  await emitAckP(host, 'config:set', { selectedImpostorIds: [p1.id] });
  await selP;
  playerRolesP = Promise.all(players.map((p) => onEvent(p.socket, 'round:started')));
  check('round:start (parcial 1/2) ok', (await emitAck(host, 'round:start')).ok === true);
  playerRoles = await playerRolesP;
  check(
    'selección parcial mantiene a P1 y completa a 2 impostores',
    playerRoles[0].role === 'impostor' && playerRoles.filter((r) => r.role === 'impostor').length === 2,
  );

  goOverP = waitPhase(host, 'gameover');
  await emitAck(host, 'impostor:mark');
  await goOverP;
  backLobbyP = waitPhase(host, 'lobby');
  await emitAck(host, 'round:next');
  await backLobbyP;

  // 6) Volver a hostPlays=true limpia la selección
  await emitAckP(host, 'config:set', { selectedImpostorIds: [p2.id] });
  selP = waitFor(host, 'impostor:selected', (ids) => Array.isArray(ids) && ids.length === 0);
  await emitAckP(host, 'config:set', { hostPlays: true });
  sel = await selP;
  check('activar hostPlays=true limpia selectedImpostorIds', sel.length === 0);

  // 7) Privacidad
  check('lobby:update nunca incluye selectedImpostorIds', !leakedInLobby);
  check('jugadores no-host nunca reciben impostor:selected con datos', !nonHostGotSelected);

  console.log(fails === 0 ? '\n✅ TODO OK' : `\n❌ ${fails} fallos`);
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('FALLO:', e.message); process.exit(1); });
