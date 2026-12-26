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

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1'; // local por padrão; não expõe nada
const TICK_MS = 50;                 // snapshot da partida: 20x por segundo
const HEARTBEAT_MS = 15000;         // ping do servidor
const TIMEOUT_MS = 40000;           // sem sinal de vida -> desconecta
const RECONNECT_MS = 60000;         // janela para voltar para a mesma vaga
const TEAM_SIZE = 3;                // 3v3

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
    rating: p.rating,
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
    default:
      return conn.send({ type: 'error', error: 'unknown_type', got: msg.type ?? null });
  }
}

// ------------------------------------------------------------------ HTTP
const server = http.createServer((req, res) => {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  if (req.url === '/health') {
    return sendJson(200, {
      ok: true, service: 'arena-do-folego-online', rooms: rooms.size,
      rankedQueue: rankedQueue.length, serverTime: Date.now(),
    });
  }
  if (req.url === '/version.json') {
    // Manifest que o APK futuro (casca fina) consulta para se atualizar.
    const file = path.join(__dirname, 'version.json');
    fs.readFile(file, 'utf8', (err, data) => {
      if (err) return sendJson(404, { error: 'no_manifest' });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  return sendJson(404, { error: 'not_found', hint: 'WebSocket em /ws, saúde em /health' });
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

// heartbeat: pinga todo mundo e derruba quem sumiu
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    for (const p of room.players.values()) {
      if (!p.conn) continue;
      if (now - p.conn.lastSeen > TIMEOUT_MS) p.conn.close();
      else p.conn.sendFrame(0x9, Buffer.from('hb'));
    }
  }
}, HEARTBEAT_MS).unref();

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Arena do Fôlego online (base) em http://${HOST}:${PORT}  ws://${HOST}:${PORT}/ws`);
  });
}
module.exports = { server, rooms, rankedQueue };
