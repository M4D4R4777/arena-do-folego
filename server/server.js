'use strict';
/*
 * Arena do Fôlego — servidor multiplayer base (futuro online)
 * Node.js puro, sem dependências. WebSocket (RFC 6455) implementado à mão
 * o suficiente para texto JSON, ping/pong e fechamento.
 *
 * NÃO é o jogo: é só a base de salas/lobby/relay para o online futuro.
 * Rodar:  node server.js        (PORTA via env PORT, padrão 8787)
 * Teste:  node client-test.js   (com o servidor rodando, ou use npm test)
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const store = require('./store');
const picpay = require('./picpay');
const duel = require('./duel');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1'; // local por padrão; não expõe nada
const TICK_MS = 50;                 // snapshot da partida: 20x por segundo
const HEARTBEAT_MS = 8000;          // ping do servidor (todas as conexões)
const TIMEOUT_MS = 20000;           // sem sinal de vida -> presença expira rápido
const RECONNECT_MS = 60000;         // janela para voltar para a mesma vaga
const TEAM_SIZE = 3;                // 3v3
const BOT_FILL_MS = Number(process.env.BOT_FILL_MS || 20000); // espera antes de completar com bots
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || ''; // definido pelo Daniel; sem isso, Google fica desligado
/* Login Google pelo APK: o Google bloqueia OAuth dentro de WebView
 * embutida (erro 400 invalid_request), então o app abre a página
 * auth.html no navegador do sistema (origem autorizada) e volta por
 * deep link com um CÓDIGO curto de uso único — nunca o token de sessão.
 * O jogo guarda um verificador (PKCE) que não sai do aparelho; o
 * servidor só conhece o sha256 dele. Mesmo se outro app interceptar o
 * deep link (código+state), sem o verificador não troca por sessão.
 * Tentativas/códigos vivem só em memória (instância única): se o
 * servidor reiniciar no meio do login, o jogador tenta de novo. */
const APP_AUTH_ATTEMPT_MS = 10 * 60 * 1000;  // janela pra concluir no navegador
const APP_AUTH_CODE_MS = 2 * 60 * 1000;      // código do deep link vale 2 min
const appAuthAttempts = new Map(); // attemptId -> {state, challenge, name, termsAccepted, guestId, exp}
const appAuthCodes = new Map();    // sha256(code) -> {attemptId, accountId, migrated, exp}
const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomB64Url = (bytes) => crypto.randomBytes(bytes).toString('base64url');
function pruneAppAuth() {
  const now = Date.now();
  for (const [k, v] of appAuthAttempts) if (v.exp < now) appAuthAttempts.delete(k);
  for (const [k, v] of appAuthCodes) if (v.exp < now) appAuthCodes.delete(k);
}
/* Resgate de código: limite de tentativas por conta+IP (força bruta
 * não passa: 5 erros em 10 min = trava 10 min). */
const redeemAttempts = new Map(); // chave -> {fails, windowStart, lockedUntil}
const adminAttempts = new Map(); // idem, só pra senha admin errada
/* Conta adm (dono): reconhecida SÓ no servidor, por ambiente —
 * ADMIN_ACCOUNT_NAMES (nomes exatos no jogo, separados por vírgula,
 * ex.: Madara00) e/ou ADMIN_GOOGLE_SUBS (subs do Google). Nada disso
 * vai pro cliente: ele só recebe isAdmin true/false da própria sessão.
 * Sem nenhum nome/sub configurado, ninguém é adm e o painel some pra
 * todos. Só conta Google pode ser adm (visitante com o mesmo nome não
 * vira dono); gerar código ainda exige também o ADMIN_SECRET. */
function adminEnvList(name) {
  return new Set(String(process.env[name] || '')
    .split(/[,;\n]+/).map(v => v.trim()).filter(Boolean));
}
function adminIdentitiesConfigured() {
  return adminEnvList('ADMIN_ACCOUNT_NAMES').size > 0 ||
    adminEnvList('ADMIN_GOOGLE_SUBS').size > 0;
}
function isAdminAccount(a) {
  if (!a || a.kind !== 'google') return false;
  if (adminEnvList('ADMIN_ACCOUNT_NAMES').has(a.name)) return true;
  return !!(a.googleSub && adminEnvList('ADMIN_GOOGLE_SUBS').has(a.googleSub));
}
function accountForClient(a) {
  return { ...store.publicAccount(a), isAdmin: isAdminAccount(a) };
}
function redeemRateCheck(key, map = redeemAttempts) {
  const now = Date.now();
  const e = map.get(key);
  if (e && e.lockedUntil > now)
    return { locked: true, retryInSec: Math.ceil((e.lockedUntil - now) / 1000) };
  return { locked: false };
}
function redeemRateFail(key, map = redeemAttempts) {
  const now = Date.now();
  let e = map.get(key);
  if (!e || now - e.windowStart > 10 * 60 * 1000)
    e = { fails: 0, windowStart: now, lockedUntil: 0 };
  e.fails++;
  if (e.fails >= 5) e.lockedUntil = now + 10 * 60 * 1000;
  map.set(key, e);
  return e;
}
const conns = new Set();            // presença: conexões WS vivas
const waitQueue = [];               // sala de espera: {conn, account, character, joinedAt, mode}
const duelQueue = [];               // fila 1v1 online: {conn, account, pick, joinedAt}
const duelChallenges = new Map();   // challengeId -> {from, to, pick, conn, timer}
const duels = new Map();            // matchId -> partida 1v1 online
const duelByAccount = new Map();    // accountId -> matchId (uma vaga por conta)
let queueTimer = null;

// ---------------------------------------------------------------- estado
const rooms = new Map();      // code -> room
const rankedQueue = [];       // fila ranqueada: {playerId, name, rating, conn, joinedAt}

function makeCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem letras confusas
  let code;
  do {
    code = Array.from({ length: 6 }, () => abc[crypto.randomInt(abc.length)]).join('');
  } while (rooms.has(code));
  return code;
}
const makeId = (p) => p + crypto.randomBytes(6).toString('hex');

function newRoom(mode = 'custom') {
  const room = {
    code: makeCode(),
    mode,                       // 'custom' | 'ranked'
    phase: 'lobby',             // 'lobby' | 'playing' | 'finished'
    createdAt: Date.now(),
    hostId: null,
    players: new Map(),         // playerId -> player
    tickTimer: null,
  };
  rooms.set(room.code, room);
  return room;
}

function publicPlayer(p) {
  return {
    playerId: p.playerId, name: p.name, team: p.team, slot: p.slot,
    character: p.character, ready: p.ready, connected: !!p.conn,
    rating: p.rating, isBot: !!p.isBot,
  };
}
function roomState(room) {
  return {
    code: room.code, mode: room.mode, phase: room.phase, hostId: room.hostId,
    players: [...room.players.values()].map(publicPlayer),
  };
}
function broadcast(room, msg, exceptId = null) {
  for (const p of room.players.values()) {
    if (p.conn && p.playerId !== exceptId) p.conn.send(msg);
  }
}
function freeSlot(room, team) {
  const used = new Set([...room.players.values()].filter(p => p.team === team).map(p => p.slot));
  for (let s = 0; s < TEAM_SIZE; s++) if (!used.has(s)) return s;
  return -1;
}
function pickTeam(room, wanted) {
  if (wanted === 'blue' || wanted === 'red') {
    if (freeSlot(room, wanted) >= 0) return wanted;
    return null; // time pedido cheio
  }
  const blue = [...room.players.values()].filter(p => p.team === 'blue').length;
  const red = [...room.players.values()].filter(p => p.team === 'red').length;
  const first = blue <= red ? 'blue' : 'red';
  if (freeSlot(room, first) >= 0) return first;
  const other = first === 'blue' ? 'red' : 'blue';
  return freeSlot(room, other) >= 0 ? other : null;
}

function joinRoom(conn, room, { name, team, character, rating }) {
  const chosenTeam = pickTeam(room, team);
  if (!chosenTeam) return conn.send({ type: 'error', error: 'room_full_or_team_full' });
  const player = {
    playerId: makeId('p_'),
    token: makeId('t_'),            // segredo de reconexão; só vai para o dono
    name: String(name || 'Jogador').slice(0, 24),
    team: chosenTeam,
    slot: freeSlot(room, chosenTeam),
    character: character || null,
    ready: false,
    rating: Number(rating) || 0,
    conn,
    lastState: null,
    lastInput: null,
    disconnectedAt: null,
  };
  room.players.set(player.playerId, player);
  if (!room.hostId) room.hostId = player.playerId;
  conn.playerId = player.playerId;
  conn.roomCode = room.code;
  conn.send({
    type: 'joined', roomCode: room.code, playerId: player.playerId,
    token: player.token, team: player.team, slot: player.slot, room: roomState(room),
  });
  broadcast(room, { type: 'room', room: roomState(room) }, player.playerId);
  return player;
}

function startMatch(room) {
  room.phase = 'playing';
  for (const p of room.players.values()) { p.lastState = null; p.lastInput = null; }
  broadcast(room, { type: 'match_started', room: roomState(room), serverTime: Date.now() });
  if (room.tickTimer) clearInterval(room.tickTimer);
  room.tickTimer = setInterval(() => {
    if (room.phase !== 'playing') return;
    broadcast(room, {
      type: 'snapshot',
      serverTime: Date.now(),
      players: [...room.players.values()].map(p => ({
        playerId: p.playerId, team: p.team, character: p.character,
        connected: !!p.conn, state: p.lastState, input: p.lastInput,
      })),
    });
  }, TICK_MS);
}

function endMatch(room, result) {
  room.phase = 'finished';
  if (room.tickTimer) { clearInterval(room.tickTimer); room.tickTimer = null; }
  // Estrutura de patente: pontos simples por resultado (ajustar depois).
  // result: { winnerTeam: 'blue'|'red'|null }
  const deltas = {};
  if (room.mode === 'ranked' && result && result.winnerTeam) {
    for (const p of room.players.values()) {
      const delta = p.team === result.winnerTeam ? 25 : -15;
      p.rating = Math.max(0, (p.rating || 0) + delta);
      deltas[p.playerId] = delta;
    }
  }
  broadcast(room, { type: 'match_finished', result: result || null, ratingDeltas: deltas, room: roomState(room) });
}

// ------------------------------------------------------------- ranqueada
function tryRankedMatchmaking() {
  // Base simples: junta os 6 primeiros da fila (ordenados por rating
  // parecido) numa sala ranqueada, alternando os times.
  // Futuro: janela de rating que alarga com o tempo de espera.
  while (rankedQueue.length >= TEAM_SIZE * 2) {
    const group = rankedQueue.splice(0, TEAM_SIZE * 2)
      .sort((a, b) => a.rating - b.rating);
    const room = newRoom('ranked');
    group.forEach((entry, i) => {
      if (!entry.conn.alive) return;
      const team = i % 2 === 0 ? 'blue' : 'red';
      const player = joinRoom(entry.conn, room, {
        name: entry.name, team, character: entry.character, rating: entry.rating,
      });
      if (player && entry.conn.send) {
        entry.conn.send({ type: 'match_found', roomCode: room.code, mode: 'ranked' });
      }
    });
  }
}


// ------------------------------------------------- sala de espera / fila
const BOT_NAMES = ['Sentinela','Guardião','Vigia','Escudo','Lança','Arco','Muralha','Flecha'];
const BOT_CHARS = ['voltaje','vibora','berserk','astra','falcao','medusa'];
/* Presença conta PESSOAS únicas autenticadas, nunca conexões: o mesmo
 * jogador no APK + navegador (ou reconectando) é 1 online só, e conexão
 * sem login não conta. Antes era conns.size e o heartbeat só vigiava
 * quem estava em sala — conexão velha do lobby nunca expirava e o
 * Daniel via "2 online" sendo só ele. */
function connStatus(c) {
  if (duelQueue.some(e => e.conn === c)) return 'queue';
  if (c.account && duelByAccount.has(c.account.id)) return 'playing';
  if (waitQueue.some(e => e.conn === c)) return 'queue';
  const room = c.roomCode ? rooms.get(c.roomCode) : null;
  if (room && c.playerId && room.players.has(c.playerId))
    return room.phase === 'playing' ? 'playing' : 'group';
  return c.presenceState === 'playing' ? 'playing' : 'lobby';
}
const STATUS_RANK = { lobby: 1, group: 2, queue: 3, playing: 4 };
function onlinePeople() {
  const now = Date.now();
  const byId = new Map(); // accountId -> {account, status}
  for (const c of conns) {
    if (!c.alive || !c.account || now - c.lastSeen > TIMEOUT_MS) continue;
    const st = connStatus(c);
    const cur = byId.get(c.account.id);
    if (!cur || STATUS_RANK[st] > STATUS_RANK[cur.status])
      byId.set(c.account.id, { account: c.account, status: st });
  }
  return byId;
}
function onlineCount() { return onlinePeople().size; }
function onlineListFor(me) {
  const people = onlinePeople();
  const players = [];
  for (const { account, status } of people.values()) {
    if (me && account.id === me.id) continue; // nunca lista a si mesmo
    players.push({ ...store.publicPlayer(account, new Set([account.id])),
      status, state: me ? store.friendState(me, account) : 'none' });
  }
  players.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return { online: people.size, players };
}
function broadcastPresence() {
  for (const c of conns) {
    if (!c.alive || !c.account) continue;
    const { online, players } = onlineListFor(c.account);
    c.send({ type: 'presence', online, players });
  }
}
function queueStatus(entry) {
  const waited = Math.floor((Date.now() - entry.joinedAt) / 1000);
  return { type: 'queue_status', mode: entry.mode, online: onlineCount(),
    inQueue: waitQueue.length, needed: TEAM_SIZE * 2,
    position: waitQueue.indexOf(entry) + 1, waitedSec: waited,
    botsInSec: Math.max(0, Math.ceil(BOT_FILL_MS / 1000) - waited),
    serverTime: Date.now() };
}
function broadcastQueue() { for (const e of waitQueue) if (e.conn.alive) e.conn.send(queueStatus(e)); }
function removeFromWaitQueue(conn) {
  const i = waitQueue.findIndex(e => e.conn === conn);
  if (i >= 0) { waitQueue.splice(i, 1); broadcastQueue(); }
}
function startQueuedMatch() {
  const humans = waitQueue.splice(0, TEAM_SIZE * 2);
  if (!humans.length) return;
  const room = newRoom(humans[0].mode === 'ranked' ? 'ranked' : 'custom');
  humans.forEach((e, i) => joinRoom(e.conn, room, {
    name: e.account ? e.account.name : e.name,
    team: i % 2 === 0 ? 'blue' : 'red', character: e.character, rating: e.rating || 0 }));
  // completa com bots calmos: perfil 'steady' = acompanha onda, defende,
  // recua com vida baixa, sem mergulhar em torre (lógica no cliente/servidor de jogo)
  let bi = 0;
  for (const team of ['blue', 'red']) {
    while (freeSlot(room, team) >= 0) {
      const bot = { playerId: makeId('bot_'), token: null, name: BOT_NAMES[bi % BOT_NAMES.length] + ' (bot)',
        team, slot: freeSlot(room, team), character: BOT_CHARS[bi % BOT_CHARS.length],
        ready: true, rating: 0, conn: null, isBot: true, botProfile: 'steady',
        lastState: null, lastInput: null, disconnectedAt: null };
      room.players.set(bot.playerId, bot); bi++;
    }
  }
  broadcast(room, { type: 'match_found', roomCode: room.code, mode: room.mode,
    humans: humans.length, bots: bi, room: roomState(room) });
  startMatch(room);
  broadcastQueue();
}
function armQueueTimer() {
  if (queueTimer || !waitQueue.length) return;
  queueTimer = setInterval(() => {
    broadcastQueue();
    if (!waitQueue.length) { clearInterval(queueTimer); queueTimer = null; return; }
    if (waitQueue.length >= TEAM_SIZE * 2 ||
        Date.now() - waitQueue[0].joinedAt >= BOT_FILL_MS) startQueuedMatch();
  }, 1000);
  queueTimer.unref();
}


// ------------------------------------------------- 1v1 online (duelo)
/* Servidor autoritativo: simulação em duel.js a 20 ticks/s.
 * Só conta Google (mesmo padrão de compra/resgate: ouro na conta).
 * Sem bot: fila espera oponente humano ou cancela. Queda pausa a
 * luta por 30s; voltou, retoma com contagem; não voltou, abandono. */
const DUEL_PAUSE_MS = () => Number(process.env.DUEL_PAUSE_MS || 30000);
const DUEL_COUNTDOWN_MS = () => Number(process.env.DUEL_COUNTDOWN_MS || 1500);
const DUEL_RESUME_MS = () => Number(process.env.DUEL_RESUME_MS || 3000);
let duelQueueTimer = null;

function duelError(conn, error, hint) {
  conn.send({ type: 'duel_error', error, hint: hint || null });
}
function duelAccount(conn) {
  if (!conn.account) {
    duelError(conn, 'duel_login_required',
      'Entra na sua conta pra jogar o 1v1 online.');
    return null;
  }
  if (conn.account.kind === 'guest') {
    duelError(conn, 'duel_google_required',
      'O 1v1 online vale ouro na conta, então é só com Google — vincula sua conta pra não perder nada. Contra bot continua liberado.');
    return null;
  }
  return conn.account;
}
function connsOfAccount(accountId) {
  return [...conns].filter(c => c.alive && c.account &&
    c.account.id === accountId);
}
function removeFromDuelQueue(conn) {
  const i = duelQueue.findIndex(e => e.conn === conn);
  if (i >= 0) duelQueue.splice(i, 1);
  return i >= 0;
}
function duelQueueStatus(entry) {
  return { type: 'duel_queue_status',
    waitedSec: Math.floor((Date.now() - entry.joinedAt) / 1000),
    inQueue: duelQueue.length, online: onlineCount(),
    serverTime: Date.now() };
}
function broadcastDuelQueue() {
  for (const e of duelQueue) if (e.conn.alive) e.conn.send(duelQueueStatus(e));
}
function armDuelQueueTimer() {
  if (duelQueueTimer || !duelQueue.length) return;
  duelQueueTimer = setInterval(() => {
    broadcastDuelQueue();
    if (!duelQueue.length) {
      clearInterval(duelQueueTimer); duelQueueTimer = null;
    }
  }, 1000);
  duelQueueTimer.unref();
}
function cancelChallengesOf(accountId, exceptId) {
  for (const [id, ch] of [...duelChallenges]) {
    if (id === exceptId) continue;
    if (ch.from.id === accountId || ch.to.id === accountId) {
      clearTimeout(ch.timer);
      duelChallenges.delete(id);
      for (const c of connsOfAccount(ch.from.id))
        c.send({ type: 'duel_challenge_expired', challengeId: id });
      for (const c of connsOfAccount(ch.to.id))
        c.send({ type: 'duel_challenge_expired', challengeId: id });
    }
  }
}
function publicDuelPlayer(p) {
  return { accountId: p.account.id, name: p.account.name,
    character: p.pick.character, skin: p.pick.skin, builds: p.pick.builds };
}
function startDuel(entryA, entryB) {
  const matchId = duel.newMatchId();
  const sim = new duel.DuelSim(entryA.pick, entryB.pick, {
    killsToWin: Number(process.env.DUEL_KILLS_TO_WIN || 5),
    timeSec: Number(process.env.DUEL_TIME_SEC || 180),
  });
  const match = {
    id: matchId, sim, phase: 'countdown', tick: 0,
    countdownEndsAt: Date.now() + DUEL_COUNTDOWN_MS(),
    pauseEndsAt: 0, resumeEndsAt: 0, disconnected: new Set(),
    players: [entryA, entryB].map((e, side) => ({
      account: e.account, conn: e.conn, pick: e.pick, side,
      ack: 0, lastSeq: 0, inputTimes: [], rematch: false,
    })),
    timer: null, cleanupTimer: null, goldCredited: false,
  };
  duels.set(matchId, match);
  for (const p of match.players) {
    duelByAccount.set(p.account.id, matchId);
    cancelChallengesOf(p.account.id);
    p.conn.send({ type: 'duel_found', matchId, map: 0, side: p.side,
      startsInMs: DUEL_COUNTDOWN_MS(), serverTime: Date.now(),
      you: publicDuelPlayer(p),
      opponent: publicDuelPlayer(match.players[1 - p.side]) });
  }
  match.timer = setInterval(() => duelTick(match), duel.TICK_MS);
  match.timer.unref();
  broadcastPresence();
  return match;
}
function duelSnapshotMsg(match, player) {
  const now = Date.now();
  return { type: 'duel_snapshot', matchId: match.id, tick: match.tick,
    serverTime: now, ack: player.ack, phase: match.phase,
    startsInMs: match.phase === 'countdown'
      ? Math.max(0, match.countdownEndsAt - now) : 0,
    pauseEndsInMs: match.phase === 'paused'
      ? Math.max(0, match.pauseEndsAt - now) : 0,
    resumeInMs: match.phase === 'resume'
      ? Math.max(0, match.resumeEndsAt - now) : 0,
    ...match.sim.snapshot(),
    events: match.pendingEvents || [] };
}
function sendDuelSnapshots(match) {
  for (const p of match.players)
    if (p.conn && p.conn.alive) p.conn.send(duelSnapshotMsg(match, p));
  match.pendingEvents = [];
}
function duelTick(match) {
  if (match.phase === 'finished') return;
  const now = Date.now();
  match.tick++;
  if (match.phase === 'countdown') {
    if (now >= match.countdownEndsAt) match.phase = 'fighting';
    match.pendingEvents = match.sim.drainEvents();
    return sendDuelSnapshots(match);
  }
  if (match.phase === 'paused') {
    if (now >= match.pauseEndsAt) {
      const gone = [...match.disconnected];
      if (gone.length >= 2) return finishDuel(match, -1, 'both_abandoned');
      if (gone.length === 1)
        return finishDuel(match, 1 - gone[0], 'abandoned');
      match.phase = 'resume';
      match.resumeEndsAt = now + DUEL_RESUME_MS();
    }
    match.pendingEvents = match.sim.drainEvents();
    return sendDuelSnapshots(match);
  }
  if (match.phase === 'resume') {
    if (now >= match.resumeEndsAt) match.phase = 'fighting';
    match.pendingEvents = match.sim.drainEvents();
    return sendDuelSnapshots(match);
  }
  match.sim.step(duel.TICK_MS / 1000);
  match.pendingEvents = match.sim.drainEvents();
  sendDuelSnapshots(match);
  if (match.sim.finished)
    finishDuel(match, match.sim.winner, match.sim.reason);
}
function finishDuel(match, winner, reason) {
  if (match.phase === 'finished') return;
  match.phase = 'finished';
  if (match.timer) { clearInterval(match.timer); match.timer = null; }
  const draw = winner < 0;
  for (const p of match.players) {
    const f = match.sim.fighters[p.side];
    const won = !draw && winner === p.side;
    const gold = duel.goldForResult(f.kills, won, draw);
    /* crédito uma vez só por matchId+conta (store.creditDuelGold) */
    const credit = store.creditDuelGold(p.account, match.id, gold.total);
    p.gold = gold;
    p.balance = credit.balance;
    if (p.conn && p.conn.alive) p.conn.send({
      type: 'duel_end', matchId: match.id, winnerSide: winner,
      youWon: won, draw, reason: reason || 'kills',
      score: [match.sim.fighters[0].kills, match.sim.fighters[1].kills],
      stats: match.players.map(q => ({
        name: q.account.name, character: q.pick.character,
        kills: match.sim.fighters[q.side].kills,
        deaths: match.sim.fighters[q.side].deaths })),
      opponentName: match.players[1 - p.side].account.name,
      gold, balance: credit.balance, serverTime: Date.now(),
    });
  }
  match.goldCredited = true;
  /* vaga fica guardada pra revanche/reconexão curta; depois limpa */
  match.cleanupTimer = setTimeout(() => cleanupDuel(match),
    Number(process.env.DUEL_CLEANUP_MS || 120000));
  match.cleanupTimer.unref();
  broadcastPresence();
}
function cleanupDuel(match) {
  if (match.timer) clearInterval(match.timer);
  if (match.cleanupTimer) clearTimeout(match.cleanupTimer);
  duels.delete(match.id);
  for (const p of match.players)
    if (duelByAccount.get(p.account.id) === match.id)
      duelByAccount.delete(p.account.id);
}
function duelOnConnClose(conn) {
  removeFromDuelQueue(conn);
  if (!conn.account) return;
  /* desafio pendente morre se um lado some de vez (sem outra conexão) */
  if (!connsOfAccount(conn.account.id).length)
    cancelChallengesOf(conn.account.id);
  const matchId = duelByAccount.get(conn.account.id);
  const match = matchId ? duels.get(matchId) : null;
  if (!match || match.phase === 'finished') return;
  const p = match.players.find(q => q.account.id === conn.account.id);
  if (!p || p.conn !== conn) return;
  p.conn = null;
  match.disconnected.add(p.side);
  if (match.phase !== 'paused') {
    match.phase = 'paused';
    match.pauseEndsAt = Date.now() + DUEL_PAUSE_MS();
  }
  const other = match.players[1 - p.side];
  if (other.conn && other.conn.alive) other.conn.send({
    type: 'duel_opponent_gone', matchId: match.id,
    secondsLeft: Math.ceil((match.pauseEndsAt - Date.now()) / 1000) });
  sendDuelSnapshots(match);
  broadcastPresence();
}
function tryDuelMatchmaking() {
  while (duelQueue.length >= 2) {
    const a = duelQueue[0], b = duelQueue[1];
    if (a.account.id === b.account.id) { duelQueue.splice(1, 1); continue; }
    duelQueue.splice(0, 2);
    startDuel(a, b);
  }
  broadcastDuelQueue();
}

// ------------------------------------------------------- WebSocket mínimo
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.alive = true;
    this.lastSeen = Date.now();
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.playerId = null;
    this.roomCode = null;
    this.account = null;
    this.presenceState = 'lobby';
    conns.add(this);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.onClose());
    socket.on('error', () => this.onClose());
  }
  send(obj) {
    if (!this.alive) return;
    this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }
  sendFrame(opcode, payload) {
    if (!this.alive) return;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    try { this.socket.write(Buffer.concat([header, payload])); } catch { this.onClose(); }
  }
  onData(chunk) {
    this.lastSeen = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) break;
      this.handleFrame(frame);
      if (!this.alive) break;
    }
  }
  tryParseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset); offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      len = Number(buf.readBigUInt64BE(offset)); offset += 8;
    }
    if (len > 1024 * 1024) { this.close(); return null; } // teto de 1 MB por frame
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.subarray(offset, offset + 4); offset += 4;
    }
    if (buf.length < offset + len) return null;
    let payload = Buffer.from(buf.subarray(offset, offset + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }
  handleFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) return this.close();                    // close
    if (opcode === 0x9) return this.sendFrame(0xA, payload);    // ping -> pong
    if (opcode === 0xA) return;                                 // pong
    if (opcode === 0x1 || opcode === 0x0) {                     // texto / continuação
      this.fragments.push(payload);
      if (!fin) return;
      const text = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      let msg;
      try { msg = JSON.parse(text); } catch {
        return this.send({ type: 'error', error: 'invalid_json' });
      }
      handleMessage(this, msg);
    }
  }
  close() {
    if (!this.alive) return;
    try { this.sendFrame(0x8, Buffer.alloc(0)); } catch {}
    this.socket.end();
    this.onClose();
  }
  onClose() {
    if (!this.alive) return;
    this.alive = false;
    const wasAuthed = !!this.account;
    conns.delete(this);
    removeFromWaitQueue(this);
    duelOnConnClose(this);
    // sai da fila ranqueada
    const qi = rankedQueue.findIndex(e => e.conn === this);
    if (qi >= 0) rankedQueue.splice(qi, 1);
    // marca desconectado, mas guarda a vaga para reconexão
    const room = this.roomCode ? rooms.get(this.roomCode) : null;
    if (room && this.playerId) {
      const p = room.players.get(this.playerId);
      if (p && p.conn === this) {
        p.conn = null;
        p.disconnectedAt = Date.now();
        broadcast(room, { type: 'room', room: roomState(room) });
        setTimeout(() => {
          if (p.conn) return; // reconectou
          room.players.delete(p.playerId);
          if (room.hostId === p.playerId) {
            const next = [...room.players.values()][0];
            room.hostId = next ? next.playerId : null;
          }
          if (room.players.size === 0) {
            if (room.tickTimer) clearInterval(room.tickTimer);
            rooms.delete(room.code);
          } else {
            broadcast(room, { type: 'room', room: roomState(room) });
          }
        }, RECONNECT_MS).unref();
      }
    }
    if (wasAuthed) broadcastPresence();
  }
}

// ------------------------------------------------------------- protocolo
function handleMessage(conn, msg) {
  const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
  const me = room && conn.playerId ? room.players.get(conn.playerId) : null;

  switch (msg.type) {
    case 'ping':
      return conn.send({ type: 'pong', serverTime: Date.now(), echo: msg.echo ?? null });

    case 'create_room': {
      const r = newRoom('custom');
      return joinRoom(conn, r, msg);
    }
    case 'join_room': {
      const r = rooms.get(String(msg.roomCode || '').toUpperCase());
      if (!r) return conn.send({ type: 'error', error: 'room_not_found' });
      if (r.phase !== 'lobby') return conn.send({ type: 'error', error: 'match_already_started' });
      return joinRoom(conn, r, msg);
    }
    case 'reconnect': {
      const r = rooms.get(String(msg.roomCode || '').toUpperCase());
      const p = r && r.players.get(msg.playerId);
      if (!p || p.token !== msg.token) {
        return conn.send({ type: 'error', error: 'reconnect_failed' });
      }
      if (p.conn && p.conn !== conn) p.conn.close();
      p.conn = conn;
      p.disconnectedAt = null;
      conn.playerId = p.playerId;
      conn.roomCode = r.code;
      conn.send({
        type: 'rejoined', roomCode: r.code, playerId: p.playerId,
        team: p.team, slot: p.slot, room: roomState(r),
      });
      broadcast(r, { type: 'room', room: roomState(r) }, p.playerId);
      return;
    }
    case 'choose_character': {
      if (!me) return conn.send({ type: 'error', error: 'not_in_room' });
      me.character = String(msg.character || '').slice(0, 40) || null;
      return broadcast(room, { type: 'room', room: roomState(room) });
    }
    case 'ready': {
      if (!me) return conn.send({ type: 'error', error: 'not_in_room' });
      me.ready = !!msg.ready;
      return broadcast(room, { type: 'room', room: roomState(room) });
    }
    case 'start_match': {
      if (!me) return conn.send({ type: 'error', error: 'not_in_room' });
      if (room.hostId !== me.playerId) return conn.send({ type: 'error', error: 'only_host_starts' });
      const blue = [...room.players.values()].filter(p => p.team === 'blue').length;
      const red = [...room.players.values()].filter(p => p.team === 'red').length;
      // Futuro: vagas vazias viram bots no cliente/servidor. Por enquanto
      // exige pelo menos 1 de cada lado, salvo force:true (teste/treino).
      if (!msg.force && (blue === 0 || red === 0)) {
        return conn.send({ type: 'error', error: 'need_both_teams' });
      }
      return startMatch(room);
    }
    case 'input': {
      if (!me || room.phase !== 'playing') return;
      me.lastInput = msg.input ?? null;
      // relay imediato para os outros (além do snapshot periódico)
      return broadcast(room, {
        type: 'player_input', playerId: me.playerId,
        input: me.lastInput, serverTime: Date.now(),
      }, me.playerId);
    }
    case 'state': {
      if (!me || room.phase !== 'playing') return;
      me.lastState = msg.state ?? null; // entra no próximo snapshot
      return;
    }
    case 'finish_match': {
      if (!me) return conn.send({ type: 'error', error: 'not_in_room' });
      if (room.hostId !== me.playerId) return conn.send({ type: 'error', error: 'only_host_finishes' });
      return endMatch(room, msg.result);
    }
    case 'join_ranked_queue': {
      if (rankedQueue.some(e => e.conn === conn)) {
        return conn.send({ type: 'error', error: 'already_in_queue' });
      }
      rankedQueue.push({
        name: String(msg.name || 'Jogador').slice(0, 24),
        character: msg.character || null,
        rating: Number(msg.rating) || 0,
        conn, joinedAt: Date.now(),
      });
      conn.send({ type: 'queued', position: rankedQueue.length });
      return tryRankedMatchmaking();
    }
    case 'leave_ranked_queue': {
      const i = rankedQueue.findIndex(e => e.conn === conn);
      if (i >= 0) rankedQueue.splice(i, 1);
      return conn.send({ type: 'left_queue' });
    }


    case 'join_duel_queue': {
      const acc = duelAccount(conn); if (!acc) return;
      if (duelByAccount.has(acc.id))
        return duelError(conn, 'duel_already_in_match',
          'Você já está num duelo. Termina ele primeiro.');
      const pick = duel.validatePick(acc, msg);
      if (pick.error) return duelError(conn, pick.error, pick.hint);
      removeFromDuelQueue(conn);
      const dup = duelQueue.findIndex(e => e.account.id === acc.id);
      if (dup >= 0) duelQueue.splice(dup, 1);
      cancelChallengesOf(acc.id);
      duelQueue.push({ conn, account: acc, pick, joinedAt: Date.now() });
      armDuelQueueTimer();
      conn.send(duelQueueStatus(duelQueue[duelQueue.length - 1]));
      return tryDuelMatchmaking();
    }
    case 'leave_duel_queue':
      removeFromDuelQueue(conn);
      broadcastDuelQueue();
      return conn.send({ type: 'duel_left_queue' });
    case 'duel_challenge': {
      const acc = duelAccount(conn); if (!acc) return;
      if (duelByAccount.has(acc.id))
        return duelError(conn, 'duel_already_in_match',
          'Você já está num duelo. Termina ele primeiro.');
      const target = store.byId(msg.accountId);
      if (!target || target.id === acc.id)
        return duelError(conn, 'duel_target_not_found',
          'Jogador não encontrado pra desafiar.');
      if (target.kind === 'guest')
        return duelError(conn, 'duel_google_required',
          target.name + ' está como visitante; o 1v1 online é só com conta Google.');
      if (duelByAccount.has(target.id))
        return duelError(conn, 'duel_target_busy',
          target.name + ' já está num duelo agora.');
      const pick = duel.validatePick(acc, msg);
      if (pick.error) return duelError(conn, pick.error, pick.hint);
      const targetConns = connsOfAccount(target.id);
      if (!targetConns.length)
        return duelError(conn, 'duel_target_offline',
          target.name + ' ficou offline.');
      removeFromDuelQueue(conn);
      cancelChallengesOf(acc.id);
      const challengeId = 'chal_' + crypto.randomBytes(8).toString('hex');
      const timer = setTimeout(() => {
        if (duelChallenges.delete(challengeId)) {
          conn.send({ type: 'duel_challenge_expired', challengeId });
          for (const c of connsOfAccount(target.id))
            c.send({ type: 'duel_challenge_expired', challengeId });
        }
      }, 30000);
      timer.unref();
      duelChallenges.set(challengeId,
        { from: acc, to: target, pick, conn, timer });
      conn.send({ type: 'duel_challenge_sent', challengeId,
        to: { accountId: target.id, name: target.name } });
      for (const c of targetConns) c.send({
        type: 'duel_challenge_received', challengeId, expiresSec: 30,
        from: { accountId: acc.id, name: acc.name,
          character: pick.character } });
      return;
    }
    case 'duel_accept': {
      const acc = duelAccount(conn); if (!acc) return;
      const ch = duelChallenges.get(String(msg.challengeId || ''));
      if (!ch || ch.to.id !== acc.id)
        return duelError(conn, 'duel_challenge_gone',
          'Esse desafio já venceu ou foi cancelado.');
      if (duelByAccount.has(acc.id) || duelByAccount.has(ch.from.id))
        return duelError(conn, 'duel_already_in_match',
          'Um de vocês já entrou num duelo.');
      const pick = duel.validatePick(acc, msg);
      if (pick.error) return duelError(conn, pick.error, pick.hint);
      clearTimeout(ch.timer);
      duelChallenges.delete(String(msg.challengeId));
      removeFromDuelQueue(conn);
      removeFromDuelQueue(ch.conn);
      return startDuel(
        { conn: ch.conn, account: ch.from, pick: ch.pick },
        { conn, account: acc, pick });
    }
    case 'duel_decline': {
      const ch = duelChallenges.get(String(msg.challengeId || ''));
      if (ch && conn.account && ch.to.id === conn.account.id) {
        clearTimeout(ch.timer);
        duelChallenges.delete(String(msg.challengeId));
        if (ch.conn.alive) ch.conn.send({
          type: 'duel_challenge_declined',
          challengeId: String(msg.challengeId),
          by: { accountId: conn.account.id, name: conn.account.name } });
      }
      return;
    }
    case 'duel_input': {
      if (!conn.account) return;
      const match = duels.get(String(msg.matchId || ''));
      if (!match || match.phase === 'finished') return;
      const p = match.players.find(q => q.account.id === conn.account.id);
      if (!p) return;
      const seq = Math.round(Number(msg.seq) || 0);
      if (seq <= p.lastSeq) return; // repetido/atrasado: ignora
      const now = Date.now();
      p.inputTimes = p.inputTimes.filter(t => now - t < 1000);
      if (p.inputTimes.length >= 30) return; // teto anti-spam 30/s
      p.inputTimes.push(now);
      p.lastSeq = seq;
      p.ack = seq;
      p.conn = conn;
      /* só comandos: posição/vida/dano do cliente são ignorados */
      match.sim.setInput(p.side, {
        mx: msg.mx, mz: msg.mz, atk: msg.atk, blk: msg.blk,
        dodge: msg.dodge, ability: msg.ability });
      return;
    }
    case 'duel_quit': {
      if (!conn.account) return;
      const match = duels.get(String(msg.matchId || ''));
      if (!match) return;
      const p = match.players.find(q => q.account.id === conn.account.id);
      if (!p) return;
      if (match.phase === 'finished') {
        const other = match.players[1 - p.side];
        if (other.conn && other.conn.alive) other.conn.send({
          type: 'duel_rematch_declined', matchId: match.id });
        cleanupDuel(match);
        return;
      }
      match.sim.forfeit(p.side, 'quit');
      return finishDuel(match, 1 - p.side, 'quit');
    }
    case 'duel_rematch': {
      if (!conn.account) return;
      const match = duels.get(String(msg.matchId || ''));
      if (!match || match.phase !== 'finished') return;
      const p = match.players.find(q => q.account.id === conn.account.id);
      if (!p) return;
      p.rematch = true;
      const other = match.players[1 - p.side];
      if (other.rematch && other.conn && other.conn.alive) {
        const entries = match.players.map(q => ({
          conn: q.conn, account: q.account, pick: q.pick }));
        cleanupDuel(match);
        return startDuel(entries[0], entries[1]);
      }
      if (other.conn && other.conn.alive) other.conn.send({
        type: 'duel_rematch_offer', matchId: match.id,
        fromName: p.account.name });
      return conn.send({ type: 'duel_rematch_waiting', matchId: match.id });
    }
    case 'rejoin_duel': {
      const acc = duelAccount(conn); if (!acc) return;
      const match = duels.get(String(msg.matchId || '')) ||
        duels.get(duelByAccount.get(acc.id) || '');
      if (!match) return duelError(conn, 'duel_not_found',
        'Esse duelo já acabou ou não existe mais.');
      const p = match.players.find(q => q.account.id === acc.id);
      if (!p) return duelError(conn, 'duel_not_yours',
        'Você não é jogador desse duelo.');
      p.conn = conn;
      p.lastSeq = 0; p.ack = 0; // cliente novo recomeça a sequência
      match.disconnected.delete(p.side);
      conn.send({ type: 'duel_found', matchId: match.id, map: 0,
        side: p.side, rejoined: true, startsInMs: 0,
        serverTime: Date.now(), you: publicDuelPlayer(p),
        opponent: publicDuelPlayer(match.players[1 - p.side]) });
      if (match.phase === 'paused' && match.disconnected.size === 0) {
        match.phase = 'resume';
        match.resumeEndsAt = Date.now() + DUEL_RESUME_MS();
        const other = match.players[1 - p.side];
        if (other.conn && other.conn.alive) other.conn.send({
          type: 'duel_opponent_back', matchId: match.id,
          resumeInMs: DUEL_RESUME_MS() });
      }
      match.pendingEvents = match.sim.drainEvents();
      sendDuelSnapshots(match);
      if (match.phase === 'finished' && p.gold) {
        conn.send({ type: 'duel_end', matchId: match.id,
          winnerSide: match.sim.winner,
          youWon: match.sim.winner === p.side,
          draw: match.sim.winner < 0, reason: match.sim.reason,
          score: [match.sim.fighters[0].kills, match.sim.fighters[1].kills],
          stats: match.players.map(q => ({
            name: q.account.name, character: q.pick.character,
            kills: match.sim.fighters[q.side].kills,
            deaths: match.sim.fighters[q.side].deaths })),
          opponentName: match.players[1 - p.side].account.name,
          gold: p.gold, balance: p.balance, serverTime: Date.now() });
      }
      return broadcastPresence();
    }
    case 'auth': { // {token} -> identifica a conexão (presença com nome)
      const acc = store.byToken(msg.token);
      if (!acc) return conn.send({ type: 'error', error: 'invalid_token' });
      conn.account = acc;
      const list = onlineListFor(acc);
      conn.send({ type: 'authed', account: accountForClient(acc),
        online: list.online, players: list.players });
      return broadcastPresence();
    }
    case 'presence': { // cliente avisa lobby/partida (status na lista)
      conn.presenceState = msg.state === 'playing' ? 'playing' : 'lobby';
      if (conn.account) broadcastPresence();
      return;
    }
    case 'status': {
      const list = onlineListFor(conn.account);
      return conn.send({ type: 'status', online: list.online, players: list.players,
        inQueue: waitQueue.length, rooms: rooms.size, serverTime: Date.now() });
    }
    case 'join_queue': { // sala de espera com segundos + bots ao completar o tempo
      if (waitQueue.some(e => e.conn === conn)) return conn.send({ type: 'error', error: 'already_in_queue' });
      // mesma pessoa em outra conexão (APK+navegador): uma vaga só
      if (conn.account) {
        const dup = waitQueue.findIndex(e => e.account && e.account.id === conn.account.id);
        if (dup >= 0) waitQueue.splice(dup, 1);
      }
      const entry = { conn, account: conn.account || null,
        name: String(msg.name || 'Jogador').slice(0, 24),
        character: msg.character || null, rating: Number(msg.rating) || 0,
        mode: msg.mode === 'ranked' ? 'ranked' : 'custom', joinedAt: Date.now() };
      waitQueue.push(entry); armQueueTimer(); broadcastQueue();
      if (waitQueue.length >= TEAM_SIZE * 2) startQueuedMatch();
      return;
    }
    case 'leave_queue':
      removeFromWaitQueue(conn);
      return conn.send({ type: 'left_queue' });
    default:
      return conn.send({ type: 'error', error: 'unknown_type', got: msg.type ?? null });
  }
}

// ------------------------------------------------------------------ HTTP
function verifyGoogleIdToken(idToken) {
  // Sem dependências: confere o token no endpoint oficial do Google e o
  // público (aud) precisa ser o client ID do Daniel. Chave secreta nenhuma aqui:
  // client ID é público; segredo de pagamento fica fora deste arquivo/servidor de jogo.
  return new Promise((resolve) => {
    if (!GOOGLE_CLIENT_ID) return resolve({ error: 'google_not_configured' });
    /* base configurável só pro teste local (mock); produção usa o Google */
    const base = process.env.GOOGLE_TOKENINFO_URL || 'https://oauth2.googleapis.com/tokeninfo';
    const getter = base.startsWith('http://127.0.0.1') ? http.get : https.get;
    getter(base + '?id_token=' + encodeURIComponent(idToken || ''), (r) => {
      let data = ''; r.on('data', c => data += c);
      r.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (r.statusCode !== 200 || j.aud !== GOOGLE_CLIENT_ID || !j.sub) return resolve({ error: 'invalid_google_token' });
          resolve({ sub: j.sub, email: j.email || null, name: j.name || null });
        } catch { resolve({ error: 'invalid_google_token' }); }
      });
    }).on('error', () => resolve({ error: 'google_unreachable' }));
  });
}
const server = http.createServer((req, res) => {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Secret',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS' });
    res.end(JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') return sendJson(204, {});
  const url = new URL(req.url, 'http://x');
  const body = () => new Promise((resolve) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 300000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve(null); } });
  });
  const authAcc = () => store.byToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));

  (async () => {
    if (url.pathname === '/health' || url.pathname === '/status') {
      return sendJson(200, { ok: true, service: 'arena-do-folego-online', rooms: rooms.size,
        online: onlineCount(), inQueue: waitQueue.length, rankedQueue: rankedQueue.length,
        duels: duels.size, inDuelQueue: duelQueue.length,
        googleLogin: !!GOOGLE_CLIENT_ID, pixShop: picpay.enabled(),
        storage: store.backend(),
        termsVersion: store.TERMS_VERSION, serverTime: Date.now() });
    }
    if (url.pathname === '/terms') {
      return sendJson(200, { version: store.TERMS_VERSION,
        summary: 'Respeito entre jogadores, nada de trapaça, nome apropriado, compra de gemas só logado. Texto completo no plano-login-online.md.' });
    }
    if (url.pathname === '/version.json') {
      const file = path.join(__dirname, 'version.json');
      return fs.readFile(file, 'utf8', (err, data) => {
        if (err) return sendJson(404, { error: 'no_manifest' });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(data);
      });
    }
    if (req.method === 'POST' && url.pathname === '/auth/guest') {
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const r = store.createAccount({ name: b.name, kind: 'guest', termsAccepted: !!b.termsAccepted });
      if (!r.error) r.account = accountForClient(store.byToken(r.token));
      return sendJson(r.error ? 400 : 201, r);
    }
    /* Núcleo do login Google, compartilhado entre navegador (GIS direto)
     * e APK (auth.html no navegador do sistema). Devolve a CONTA; quem
     * chama decide se entrega token agora ou só um código de troca. */
    const googleAuthCore = (g, { name, termsAccepted, guest, keepGuest, useExisting }) => {
      if (guest && !useExisting) { // migrar visitante -> Google
        const r = store.linkGoogle(guest, g.sub, { keepGuest: !!keepGuest });
        if (r.error) return { code: 409, json: r };
        return { code: 200, accountObj: guest, migrated: !!r.migrated,
          json: { account: r.account, migrated: !!r.migrated } };
      }
      const existing = Object.values(store._db().accounts).find(a => a.googleSub === g.sub);
      if (existing) return { code: 200, accountObj: existing, migrated: false,
        json: { account: accountForClient(existing) } };
      const r = store.createAccount({ name, kind: 'google', googleSub: g.sub,
        termsAccepted: !!termsAccepted });
      if (r.error) return { code: 400, json: r };
      const created = store.byToken(r.token);
      return { code: 201, accountObj: created, migrated: false,
        json: { account: r.account }, createdToken: r.token };
    };
    if (req.method === 'POST' && url.pathname === '/auth/google') {
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const g = await verifyGoogleIdToken(b.idToken);
      if (g.error) return sendJson(g.error === 'google_not_configured' ? 501 : 401, g);
      const guest = b.guestToken ? store.byToken(b.guestToken) : null;
      const r = googleAuthCore(g, { name: b.name, termsAccepted: b.termsAccepted,
        guest, keepGuest: b.keepGuest, useExisting: b.useExisting });
      if (!r.accountObj) return sendJson(r.code, r.json);
      /* conta nova já nasce com token; nas outras, rotaciona (sessão
       * antiga de outro aparelho cai, como já era) */
      const token = r.createdToken || store.rotateToken(r.accountObj);
      return sendJson(r.code, { ...r.json,
        account: accountForClient(r.accountObj), token });
    }
    /* ---- login Google pelo APK (navegador do sistema + deep link) ---- */
    if (req.method === 'POST' && url.pathname === '/auth/app/start') {
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      if (!GOOGLE_CLIENT_ID) return sendJson(501, { error: 'google_not_configured' });
      if (!b.termsAccepted) return sendJson(400, { error: 'terms_required' });
      if (!/^[0-9a-f]{64}$/i.test(String(b.codeChallenge || '')))
        return sendJson(400, { error: 'invalid_code_challenge' });
      pruneAppAuth();
      const guest = b.guestToken ? store.byToken(b.guestToken) : null;
      const attemptId = randomB64Url(24);
      const state = randomB64Url(24);
      appAuthAttempts.set(attemptId, {
        state, challenge: String(b.codeChallenge).toLowerCase(),
        name: String(b.name || '').slice(0, 40), termsAccepted: true,
        guestId: guest ? guest.id : null, exp: Date.now() + APP_AUTH_ATTEMPT_MS,
      });
      return sendJson(201, { attemptId, state,
        expiresInSec: Math.floor(APP_AUTH_ATTEMPT_MS / 1000) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/app/complete') {
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      pruneAppAuth();
      const attempt = appAuthAttempts.get(String(b.attemptId || ''));
      if (!attempt || attempt.state !== String(b.state || ''))
        return sendJson(400, { error: 'app_auth_expired',
          hint: 'volta pro jogo e toca em Entrar com Google de novo' });
      const g = await verifyGoogleIdToken(b.idToken);
      if (g.error) return sendJson(g.error === 'google_not_configured' ? 501 : 401, g);
      const guest = attempt.guestId ? store.byId(attempt.guestId) : null;
      const r = googleAuthCore(g, {
        name: b.name != null ? b.name : attempt.name,
        termsAccepted: attempt.termsAccepted && b.termsAccepted !== false,
        guest, keepGuest: b.keepGuest, useExisting: b.useExisting });
      if (!r.accountObj) return sendJson(r.code, r.json); // ex.: conflito/nome: página resolve e tenta de novo
      /* sucesso: tentativa morre e nasce o código curto de uso único.
       * O token de sessão só é gerado na troca, dentro do app. */
      appAuthAttempts.delete(String(b.attemptId));
      const code = randomB64Url(32);
      appAuthCodes.set(sha256Hex(code), { attemptId: String(b.attemptId),
        state: attempt.state, challenge: attempt.challenge,
        accountId: r.accountObj.id, migrated: !!r.migrated,
        exp: Date.now() + APP_AUTH_CODE_MS });
      return sendJson(200, { code, state: attempt.state,
        expiresInSec: Math.floor(APP_AUTH_CODE_MS / 1000) });
    }
    if (req.method === 'POST' && url.pathname === '/auth/app/exchange') {
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      pruneAppAuth();
      const key = sha256Hex(String(b.code || ''));
      const entry = appAuthCodes.get(key);
      if (!entry) return sendJson(400, { error: 'app_auth_code_invalid',
        hint: 'código vencido ou já usado; entra com Google de novo' });
      if (entry.state !== String(b.state || '') ||
          sha256Hex(String(b.codeVerifier || '')) !== entry.challenge) {
        return sendJson(403, { error: 'app_auth_verifier_mismatch' });
      }
      appAuthCodes.delete(key); // uso único, mesmo se algo falhar depois
      const account = store.byId(entry.accountId);
      if (!account) return sendJson(400, { error: 'app_auth_code_invalid' });
      return sendJson(200, { account: accountForClient(account),
        migrated: entry.migrated, token: store.rotateToken(account) });
    }
    if (url.pathname === '/me' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      return sendJson(200, { account: accountForClient(a),
        isAdmin: isAdminAccount(a), progress: a.progress, gems: a.gems });
    }
    /* status da própria sessão pro cliente decidir se mostra a Área
     * do dono — só true/false, nunca a lista de adms do servidor */
    if (url.pathname === '/admin/status' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      return sendJson(200, { isAdmin: isAdminAccount(a),
        adminConfigured: !!(process.env.ADMIN_SECRET &&
          adminIdentitiesConfigured()) });
    }
    if (url.pathname === '/me/progress' && req.method === 'PUT') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const r = store.setProgress(a, b.progress);
      return sendJson(r.error ? 400 : 200, r);
    }
    // ---------------- amigos / grupo ----------------
    const onlineIds = () => new Set(onlinePeople().keys());
    if (url.pathname === '/players/online' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      return sendJson(200, onlineListFor(a));
    }
    if (url.pathname === '/players/search' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      const found = store.searchPlayer(url.searchParams.get('q'));
      if (!found) return sendJson(404, { error: 'player_not_found',
        hint: 'busca é pelo nome exato ou pelo ID do perfil (acc_...)' });
      return sendJson(200, { player: { ...store.publicPlayer(found, onlineIds()),
        state: store.friendState(a, found) } });
    }
    if (url.pathname === '/friends' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      return sendJson(200, store.friendsOf(a, onlineIds()));
    }
    if (req.method === 'POST' && url.pathname.startsWith('/friends/')) {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const target = b.accountId ? store.byId(b.accountId) : store.searchPlayer(b.name);
      if (!target) return sendJson(404, { error: 'player_not_found' });
      const action = url.pathname.slice('/friends/'.length);
      const r = action === 'request' ? store.requestFriend(a, target)
        : action === 'accept' ? store.acceptFriend(a, target)
        : action === 'decline' ? store.declineFriend(a, target)
        : action === 'remove' ? store.removeFriend(a, target)
        : { error: 'unknown_action' };
      if (r.error) return sendJson(400, r);
      // avisa o outro lado na hora, se estiver conectado
      for (const c of conns) if (c.account && c.account.id === target.id) {
        c.send({ type: 'friend_update', action, from: store.publicPlayer(a, onlineIds()) });
      }
      return sendJson(200, { ...r, player: { ...store.publicPlayer(target, onlineIds()),
        state: store.friendState(a, target) } });
    }
    if (req.method === 'POST' && url.pathname === '/party/invite') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const target = store.byId(b.accountId);
      if (!target) return sendJson(404, { error: 'player_not_found' });
      if (target.id === a.id) return sendJson(400, { error: 'cannot_invite_self' });
      // convidar vale pra amigo OU pra quem está online na lista (chamar
      // pra jogar); quem recebe aceita/recusa no banner. Só logado convida.
      const roomCode = String(b.roomCode || '').toUpperCase();
      if (!rooms.has(roomCode)) return sendJson(404, { error: 'room_not_found' });
      let delivered = false;
      for (const c of conns) if (c.account && c.account.id === target.id) {
        c.send({ type: 'party_invite', from: store.publicPlayer(a, onlineIds()), roomCode });
        delivered = true;
      }
      if (!delivered) return sendJson(404, { error: 'friend_offline' });
      return sendJson(200, { ok: true, delivered: true });
    }
    /* ---------------- loja de gemas (PicPay Pix) ----------------
     * Pacotes e preços moram no servidor (picpay.js / GEM_PACKAGES_JSON);
     * o cliente só escolhe o pacote. Compra só logado com Google.
     * Sem credenciais PicPay no ambiente: catálogo visível, compra
     * desligada com aviso — nada finge cobrar. */
    const PREMIUM_SKIN_GEMS = { 3: 300, 4: 600 }; // Épica / Lendária
    const CHAR_IDS = ['rafa','bia','caio','luna','theo','maya','igor','nina',
      'otto','zara','enzo','pri','leo','pyra','nevia','mare','nox',
      'trovao','machado','corrente'];
    const publicOrder = (t, a) => ({ orderId: t.id, status: t.status,
      packageId: t.packageId, gems: t.gems, amountCents: t.amountCents,
      qrCode: t.status === 'pending' ? t.qrCode : null,
      qrCodeBase64: t.status === 'pending' ? t.qrCodeBase64 : null,
      expiresAt: t.expiresAt, createdAt: t.createdAt, paidAt: t.paidAt,
      balance: a ? a.gems | 0 : null });
    if (url.pathname === '/shop/gems' && req.method === 'GET') {
      const a = authAcc();
      return sendJson(200, { enabled: picpay.enabled(), suspended: picpay.suspended(), provider: 'picpay',
        packages: picpay.PACKAGES,
        balance: a ? a.gems | 0 : null,
        canBuy: !!(a && a.kind !== 'guest'),
        notice: picpay.suspended() ? 'Loja de gemas suspensa por enquanto.'
          : picpay.enabled() ? null
          : 'Loja de gemas ainda não ligada: falta configurar o PicPay no servidor.' });
    }
    if (url.pathname === '/shop/gems/order' && req.method === 'POST') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'login_required_to_buy' });
      if (a.kind === 'guest') return sendJson(403, { error: 'google_login_required_to_buy',
        hint: 'vincule a conta Google pra não perder as gemas' });
      if (picpay.suspended()) return sendJson(503, { error: 'pix_shop_suspended',
        hint: 'Loja de gemas suspensa por enquanto. Nenhuma cobrança foi gerada.' });
      if (!picpay.enabled()) return sendJson(501, { error: 'pix_not_configured',
        hint: 'Loja de gemas ainda não ligada no servidor. Nenhuma cobrança foi gerada.' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const pack = picpay.packageById(String(b.packageId || ''));
      if (!pack) return sendJson(400, { error: 'invalid_package' });
      const v = picpay.validateBuyer(b.buyer);
      if (v.error) return sendJson(400, v);
      const clientKey = String(b.idempotencyKey || '').slice(0, 80);
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(clientKey))
        return sendJson(400, { error: 'invalid_idempotency_key' });
      const merchantChargeId = 'arena-' + crypto.randomBytes(12).toString('hex');
      const created = store.createPixOrder(a, { amountCents: pack.amountCents,
        gems: pack.gems, provider: 'picpay', packageId: pack.id,
        merchantChargeId, idempotencyKey: a.id + ':' + clientKey });
      if (created.error) return sendJson(400, created);
      const order = created.order;
      if (created.duplicated) {
        if (order.accountId !== a.id) return sendJson(409, { error: 'order_conflict' });
        if (order.qrCode || order.qrCodeBase64 || order.status !== 'pending')
          return sendJson(200, { order: publicOrder(order, a), duplicated: true });
        return sendJson(409, { error: 'order_in_progress',
          hint: 'cobrança já sendo gerada; consulta o status em instantes' });
      }
      try {
        const charge = await picpay.createPixCharge({
          merchantChargeId: order.merchantChargeId,
          amountCents: pack.amountCents, buyer: v.buyer,
          description: 'Arena do Folego ' + pack.gems + ' gemas' });
        store.updatePixOrder(order, { providerTxId: charge.providerTxId,
          qrCode: charge.qrCode, qrCodeBase64: charge.qrCodeBase64,
          expiresAt: Date.now() + charge.expiresInSec * 1000 });
      } catch (e) {
        store.updatePixOrder(order, { status: 'error' });
        console.error('[shop] PicPay recusou a cobrança:', e.message);
        return sendJson(502, { error: 'picpay_charge_failed',
          hint: 'o PicPay não gerou a cobrança agora; nenhuma gemas nem cobrança foram feitas. Tenta de novo.' });
      }
      return sendJson(201, { order: publicOrder(order, a) });
    }
    if (url.pathname.startsWith('/shop/gems/order/') && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'login_required_to_buy' });
      const order = store.getPixOrder(decodeURIComponent(
        url.pathname.slice('/shop/gems/order/'.length)));
      if (!order || order.accountId !== a.id)
        return sendJson(404, { error: 'order_not_found' });
      if (order.status === 'pending' && order.expiresAt &&
          Date.now() > order.expiresAt)
        store.updatePixOrder(order, { status: 'expired' });
      return sendJson(200, { order: publicOrder(order, a) });
    }
    if (url.pathname === '/shop/skin' && req.method === 'POST') {
      /* Nenhuma skin e comprada (ouro ou gemas): so resgate por codigo. */
      return sendJson(503, { error: 'skin_purchase_suspended',
        hint: 'Skin só por código de presente — resgate na tela Resgatar skin.' });
    }
    /* Webhook do PicPay: token do painel no header Authorization.
     * Crédito idempotente no store — aviso repetido credita 1x só.
     * Valor divergente do pedido não credita. */
    if (url.pathname === '/webhooks/picpay' && req.method === 'POST') {
      if (!picpay.validWebhookToken(req.headers.authorization))
        return sendJson(401, { error: 'invalid_webhook_token' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const ev = picpay.parseWebhook(b);
      if (!ev.merchantChargeId) return sendJson(400, { error: 'missing_merchant_charge_id' });
      const known = Object.values(store._db().pix)
        .find(t => t.merchantChargeId === ev.merchantChargeId);
      if (!known) return sendJson(404, { error: 'pix_order_not_found' });
      if (ev.status !== 'PAID')
        return sendJson(200, { ok: true, ignored: ev.status || 'unknown' });
      if (ev.amountCents != null && ev.amountCents !== known.amountCents)
        return sendJson(400, { error: 'amount_mismatch' });
      const r = store.markPixPaid({ merchantChargeId: ev.merchantChargeId,
        providerTxId: ev.providerTxId || ev.endToEndId });
      if (r.error) return sendJson(404, r);
      return sendJson(200, { ok: true, duplicated: !!r.duplicated,
        orderId: r.order.id, gems: r.gems });
    }
    /* -------- códigos de resgate (presente) + admin --------
     * Gerar código é só do dono, defesa dupla: sessão da conta adm
     * (ADMIN_ACCOUNT_NAMES/ADMIN_GOOGLE_SUBS) E segredo de ambiente
     * ADMIN_SECRET no header X-Admin-Secret (nunca no cliente).
     * Sem segredo ou sem conta adm configurada, admin desligado.
     * Resgate só logado com Google, com limite de tentativas. */
    const adminOk = () => {
      const expected = process.env.ADMIN_SECRET || '';
      const got = String(req.headers['x-admin-secret'] || '');
      if (!expected || !got) return false;
      const a = Buffer.from(got), b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    };
    /* trava contra chute de senha admin: 5 erros/10 min por IP
     * bloqueiam 10 min (429), mesmo com a senha certa depois. */
    const adminGate = () => {
      if (!process.env.ADMIN_SECRET || !adminIdentitiesConfigured()) {
        sendJson(501, { error: 'admin_not_configured',
          hint: 'defina ADMIN_SECRET e ADMIN_ACCOUNT_NAMES no servidor' });
        return false;
      }
      const a = authAcc();
      if (!a) {
        sendJson(401, { error: 'admin_session_required',
          hint: 'entra com a conta adm pra gerar códigos' });
        return false;
      }
      if (!isAdminAccount(a)) {
        sendJson(403, { error: 'not_admin',
          hint: 'esta conta não é a conta adm' });
        return false;
      }
      const ip = String(req.headers['x-forwarded-for'] ||
        req.socket.remoteAddress || '').split(',')[0].trim();
      const key = a.id + '|' + ip;
      const gate = redeemRateCheck(key, adminAttempts);
      if (gate.locked) {
        sendJson(429, { error: 'too_many_attempts',
          retryInSec: gate.retryInSec,
          hint: 'muitas senhas admin erradas; espera um pouco' });
        return false;
      }
      if (!adminOk()) {
        redeemRateFail(key, adminAttempts);
        sendJson(401, { error: 'invalid_admin_secret' });
        return false;
      }
      adminAttempts.delete(key);
      return true;
    };
    if (url.pathname === '/admin/redeem-codes' && req.method === 'POST') {
      if (!adminGate()) return;
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      if (b.rewardType !== 'skin')
        return sendJson(400, { error: 'gems_reward_suspended',
          hint: 'Código de presente agora é só de skin.' });
      const qty = Math.min(50, Math.max(1, Math.round(Number(b.quantity) || 1)));
      const codes = [];
      for (let i = 0; i < qty; i++) {
        const r = store.createRedeemCode({ rewardType: b.rewardType,
          charId: b.charId, skinIdx: Number(b.skinIdx),
          gems: Number(b.gems), expiresInDays: b.expiresInDays,
          note: b.note, validCharIds: CHAR_IDS });
        if (r.error) return sendJson(400, r);
        codes.push(r);
      }
      /* códigos em claro aparecem SÓ aqui, uma vez: guardar/presentear já */
      return sendJson(201, { codes });
    }
    if (url.pathname === '/admin/redeem-codes' && req.method === 'GET') {
      if (!adminGate()) return;
      return sendJson(200, { codes: store.listRedeemCodes(200) });
    }
    if (url.pathname === '/redeem' && req.method === 'POST') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'login_required_to_redeem' });
      if (a.kind === 'guest') return sendJson(403, { error: 'google_login_required_to_redeem',
        hint: 'entra com Google pra resgatar e não perder o presente' });
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
        .split(',')[0].trim();
      const key = a.id + '|' + ip;
      const gate = redeemRateCheck(key);
      if (gate.locked) return sendJson(429, { error: 'too_many_attempts',
        retryInSec: gate.retryInSec,
        hint: 'muitas tentativas erradas; espera um pouco e tenta de novo' });
      const b = await body(); if (!b) return sendJson(400, { error: 'invalid_json' });
      const r = store.redeemCode(a, b.code);
      if (r.error) {
        if (r.error === 'invalid_code') redeemRateFail(key);
        return sendJson(r.error === 'code_already_redeemed' ||
          r.error === 'code_expired' ||
          r.error === 'skin_already_owned' ? 409 : 400, r);
      }
      redeemAttempts.delete(key);
      return sendJson(200, r);
    }
    if (url.pathname === '/me/ledger' && req.method === 'GET') {
      const a = authAcc(); if (!a) return sendJson(401, { error: 'invalid_token' });
      return sendJson(200, { balance: a.gems | 0,
        entries: store.ledgerOf(a.id, 50) });
    }
    if (url.pathname.startsWith('/shop/')) {
      return sendJson(404, { error: 'not_found' });
    }
    return sendJson(404, { error: 'not_found', hint: 'WS em /ws, saúde em /health, login em /auth/guest' });
  })().catch(() => sendJson(500, { error: 'internal' }));
});

server.on('upgrade', (req, socket) => {
  if (req.url !== '/ws' || !req.headers['sec-websocket-key']) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1')
    .update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  const conn = new Conn(socket);
  conn.send({ type: 'welcome', serverTime: Date.now(), protocol: 1 });
});

// heartbeat: pinga TODAS as conexões (lobby incluído) e derruba quem
// sumiu — presença velha expira em ~20s, não fica fantasma contando.
setInterval(() => {
  const now = Date.now();
  for (const c of [...conns]) {
    if (now - c.lastSeen > TIMEOUT_MS) c.close();
    else c.sendFrame(0x9, Buffer.from('hb'));
  }
}, HEARTBEAT_MS).unref();

if (require.main === module) {
  // Só abre a porta depois do banco carregar (Postgres) — ninguém loga
  // numa memória vazia e "perde" a conta por corrida de subida.
  store.ready.then(() => {
    server.listen(PORT, HOST, () => {
      console.log(`Arena do Fôlego online em http://${HOST}:${PORT}  ws://${HOST}:${PORT}/ws  storage=${store.backend()}`);
    });
  }).catch((e) => { console.error('Banco não subiu, servidor não abre:', e.message); process.exit(1); });
}
module.exports = { server, rooms, rankedQueue, waitQueue, conns, store, duels, duelQueue };
