'use strict';
/*
 * Teste local: sobe o servidor numa porta livre, conecta DOIS clientes
 * WebSocket puros (sem dependências), cria sala, entra com o segundo,
 * escolhe personagem, marca pronto, inicia a partida e confere que o
 * input de um chega no outro (relay + snapshot). Sai com código 0/1.
 *
 * Uso: node client-test.js
 */
const net = require('net');
const crypto = require('crypto');
const { server } = require('./server');

class WsClient {
  constructor(port) {
    this.port = port;
    this.messages = [];
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
    this.handshaken = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      this.socket = net.connect(this.port, '127.0.0.1', () => {
        this.socket.write(
          'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\n' +
          'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n\r\n`
        );
      });
      this.socket.on('error', reject);
      this.socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!this.handshaken) {
          const idx = this.buffer.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = this.buffer.subarray(0, idx).toString();
          if (!head.includes('101')) return reject(new Error('handshake falhou: ' + head));
          this.handshaken = true;
          this.buffer = this.buffer.subarray(idx + 4);
          resolve();
        }
        this.drainFrames();
      });
    });
  }
  drainFrames() {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      this.buffer = buf.subarray(offset + len);
      if (opcode === 0x9) { this.sendFrame(0xA, payload); continue; } // ping -> pong
      if (opcode !== 0x1) continue;
      const msg = JSON.parse(payload.toString('utf8'));
      this.messages.push(msg);
      this.waiters = this.waiters.filter(w => !w(msg));
    }
  }
  sendFrame(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2);
    } else throw new Error('payload grande demais para o cliente de teste');
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }
  send(obj) { this.sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }
  waitFor(type, timeoutMs = 3000) {
    const found = this.messages.find(m => m.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout esperando "${type}"`)), timeoutMs);
      this.waiters.push((msg) => {
        if (msg.type !== type) return false;
        clearTimeout(timer); resolve(msg); return true;
      });
    });
  }
  close() { try { this.socket.end(); } catch {} }
}

function assert(cond, label) {
  if (!cond) throw new Error('FALHOU: ' + label);
  console.log('  ok -', label);
}

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  console.log(`servidor de teste em 127.0.0.1:${port}`);

  const a = new WsClient(port);
  const b = new WsClient(port);
  await a.connect(); await b.connect();
  await a.waitFor('welcome'); await b.waitFor('welcome');
  assert(true, 'dois clientes conectaram (WebSocket)');

  a.send({ type: 'ping', echo: 42 });
  const pong = await a.waitFor('pong');
  assert(pong.echo === 42, 'heartbeat ping/pong responde');

  a.send({ type: 'create_room', name: 'Daniel', team: 'blue', character: 'Caio' });
  const joinedA = await a.waitFor('joined');
  assert(/^[A-Z2-9]{6}$/.test(joinedA.roomCode), `sala criada com código ${joinedA.roomCode}`);
  assert(joinedA.team === 'blue' && !!joinedA.token, 'host no time azul, com token de reconexão');

  b.send({ type: 'join_room', roomCode: joinedA.roomCode, name: 'Amigo', team: 'red' });
  const joinedB = await b.waitFor('joined');
  assert(joinedB.team === 'red', 'segundo cliente entrou na mesma sala, time vermelho');

  b.send({ type: 'choose_character', character: 'Luna' });
  b.send({ type: 'ready', ready: true });
  a.send({ type: 'ready', ready: true });
  // espera o lobby refletir personagem+pronto dos dois
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lobby não atualizou')), 3000);
    const check = () => {
      const last = [...a.messages].reverse().find(m => m.type === 'room');
      if (last && last.room.players.length === 2 &&
          last.room.players.every(p => p.ready) &&
          last.room.players.some(p => p.character === 'Luna')) {
        clearTimeout(timer); resolve();
      } else setTimeout(check, 25);
    };
    check();
  });
  assert(true, 'lobby 3v3: personagem escolhido e prontos visíveis para o outro');

  a.send({ type: 'start_match' });
  const started = await b.waitFor('match_started');
  assert(started.room.phase === 'playing', 'host iniciou a partida, outro cliente foi avisado');

  a.send({ type: 'input', input: { move: [1, 0], attack: true, dash: false } });
  const relayed = await b.waitFor('player_input');
  assert(relayed.playerId === joinedA.playerId && relayed.input.attack === true,
    'input do jogador A chegou no jogador B (relay)');

  a.send({ type: 'state', state: { x: 10, y: 20, hp: 90, stamina: 70, mana: 40 } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('snapshot sem o estado')), 3000);
    const check = () => {
      const snap = [...b.messages].reverse().find(m => m.type === 'snapshot');
      const pa = snap && snap.players.find(p => p.playerId === joinedA.playerId);
      if (pa && pa.state && pa.state.hp === 90) { clearTimeout(timer); resolve(); }
      else setTimeout(check, 25);
    };
    check();
  });
  assert(true, 'snapshot periódico traz o estado do jogador A para o B');

  // reconexão: B cai e volta com playerId+token para a mesma vaga
  const bId = joinedB.playerId, bToken = joinedB.token;
  b.close();
  await new Promise(r => setTimeout(r, 150));
  const b2 = new WsClient(port);
  await b2.connect();
  b2.send({ type: 'reconnect', roomCode: joinedA.roomCode, playerId: bId, token: bToken });
  const rejoined = await b2.waitFor('rejoined');
  assert(rejoined.team === 'red' && rejoined.playerId === bId,
    'reconexão com token devolve a mesma vaga/time');

  a.close(); b2.close();
  server.close();
  console.log('\nTODOS OS TESTES PASSARAM');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error('\nTESTE FALHOU:', err.message);
  process.exit(1);
});
