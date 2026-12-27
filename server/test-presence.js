'use strict';
/* Teste de presença: conta PESSOAS únicas autenticadas, não conexões.
 * Reproduz o "2 online sendo só eu": mesma conta em 2 conexões (APK +
 * navegador/reconexão) + conexão sem login = 1 online. Lista de online
 * não inclui a si mesmo, mostra status e permite chamar pra grupo.
 * Rodar: node test-presence.js */
process.env.PORT = '18789'; process.env.HOST = '127.0.0.1';
process.env.DATA_FILE = require('path').join(__dirname, 'data', 'test-presence.json');
try { require('fs').unlinkSync(process.env.DATA_FILE); } catch {}
const http = require('http'); const crypto = require('crypto');
const { server, conns } = require('./server');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const req = (method, path, body, token) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 18789, path, method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) } },
    (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ code: res.statusCode, json: JSON.parse(d || '{}') })); });
  r.end(data);
});
function wsClient() {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const r = http.request({ host: '127.0.0.1', port: 18789, path: '/ws',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
    r.on('upgrade', (res, socket, head) => {
      const msgs = []; const waiters = []; let buf = Buffer.alloc(0);
      const onData = (chunk) => { buf = Buffer.concat([buf, chunk]);
        for (;;) { if (buf.length < 2) break; let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
          if (buf.length < off + len) break;
          const opcode = buf[0] & 0x0f; const payload = buf.subarray(off, off + len); buf = buf.subarray(off + len);
          if (opcode !== 0x1) continue;
          try { const m = JSON.parse(payload.toString()); msgs.push(m);
            waiters.splice(0).forEach(w => w(m)); } catch {} } };
      socket.on('data', onData); if (head && head.length) onData(head);
      const send = (obj) => { const p = Buffer.from(JSON.stringify(obj)); const mask = crypto.randomBytes(4);
        const masked = Buffer.from(p.map((b, i) => b ^ mask[i % 4]));
        const head2 = p.length < 126 ? Buffer.from([0x81, 0x80 | p.length]) : Buffer.from([0x81, 0xfe, p.length >> 8, p.length & 255]);
        socket.write(Buffer.concat([head2, mask, masked])); };
      const waitFor = (type, pred, timeout = 6000) => new Promise((res2, rej) => {
        const found = msgs.find(m => m.type === type && (!pred || pred(m)));
        if (found) return res2(found);
        const t = setTimeout(() => rej(new Error('timeout ' + type)), timeout);
        const check = (m) => { if (m.type === type && (!pred || pred(m))) { clearTimeout(t); res2(m); } else waiters.push(check); };
        waiters.push(check); });
      const closeWs = () => { const mask = crypto.randomBytes(4);
        socket.write(Buffer.concat([Buffer.from([0x88, 0x80]), mask])); };
      resolve({ send, waitFor, msgs, socket, closeWs });
    });
    r.end();
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  await new Promise(r => server.listen(18789, '127.0.0.1', r));
  let r = await req('POST', '/auth/guest', { name: 'MadaraTeste', termsAccepted: true });
  const t1 = r.json.token, id1 = r.json.account.accountId;
  r = await req('POST', '/auth/guest', { name: 'AmigaTeste', termsAccepted: true });
  const t2 = r.json.token, id2 = r.json.account.accountId;

  // conexão sem login não conta como pessoa online
  const anon = await wsClient(); await anon.waitFor('welcome');
  r = await req('GET', '/health');
  ok('conexao sem login nao conta', r.json.online === 0, 'online=' + r.json.online);

  // mesma pessoa, duas conexões (APK + navegador): 1 online só
  const a1 = await wsClient(); await a1.waitFor('welcome');
  a1.send({ type: 'auth', token: t1 });
  let m = await a1.waitFor('authed');
  ok('primeira conexao: 1 online', m.online === 1 && m.players.length === 0);
  const a2 = await wsClient(); await a2.waitFor('welcome');
  a2.send({ type: 'auth', token: t1 });
  m = await a2.waitFor('authed');
  ok('mesma conta 2a conexao continua 1 online', m.online === 1, 'online=' + m.online);
  r = await req('GET', '/health');
  ok('health conta pessoas, nao conexoes', r.json.online === 1 && conns.size === 3,
    'online=' + r.json.online + ' conns=' + conns.size);
  r = await req('GET', '/players/online', null, t1);
  ok('lista nao inclui a si mesmo', r.code === 200 && r.json.online === 1 && r.json.players.length === 0);
  r = await req('GET', '/players/online');
  ok('lista online sem login = 401', r.code === 401);

  // segunda pessoa entra: lista mostra nome/status, sem o próprio nome
  const b1 = await wsClient(); await b1.waitFor('welcome');
  b1.send({ type: 'auth', token: t2 });
  m = await b1.waitFor('authed');
  ok('segunda pessoa: 2 online, lista com a outra', m.online === 2 &&
    m.players.length === 1 && m.players[0].name === 'MadaraTeste' &&
    m.players[0].status === 'lobby');
  m = await a1.waitFor('presence', (x) => x.online === 2);
  ok('presenca empurrada pra quem ja estava', m.players.length === 1 &&
    m.players[0].accountId === id2);

  // status em partida aparece na lista
  b1.send({ type: 'presence', state: 'playing' });
  m = await a1.waitFor('presence', (x) => x.players[0] && x.players[0].status === 'playing');
  ok('status em partida na lista', !!m);

  // ping/pong com echo (cliente mede RTT)
  const echo = 12345.5;
  a1.send({ type: 'ping', echo });
  m = await a1.waitFor('pong');
  ok('pong devolve echo pro ping', m.echo === echo);

  // chamar pra grupo direto da lista (ainda não são amigos)
  a1.send({ type: 'create_room', name: 'MadaraTeste', character: 'vibora' });
  const joined = await a1.waitFor('joined');
  r = await req('POST', '/party/invite', { accountId: id2, roomCode: joined.roomCode }, t1);
  ok('chamar online pra grupo entregue', r.code === 200 && r.json.delivered === true);
  const inv = await b1.waitFor('party_invite');
  ok('convidado recebe convite', inv.roomCode === joined.roomCode && inv.from.accountId === id1);
  r = await req('POST', '/party/invite', { accountId: id1, roomCode: joined.roomCode }, t1);
  ok('nao convida a si mesmo', r.code === 400);

  // uma das conexões da mesma pessoa cai: continua online pela outra
  a2.closeWs(); await sleep(300);
  r = await req('GET', '/health');
  ok('caiu uma conexao, pessoa segue online', r.json.online === 2, 'online=' + r.json.online);
  // pessoa sai de verdade: some da contagem e da lista
  b1.closeWs();
  for (let i = 0; i < 20; i++) { await sleep(250);
    r = await req('GET', '/players/online', null, t1);
    if (r.json.online === 1) break; }
  ok('saiu: volta a 1 online e lista vazia', r.json.online === 1 && r.json.players.length === 0,
    JSON.stringify(r.json));

  // conexao fantasma (sem fechar, sem sinal): presenca expira pelo lastSeen
  const ghost = await wsClient(); await ghost.waitFor('welcome');
  ghost.send({ type: 'auth', token: t2 }); await ghost.waitFor('authed');
  r = await req('GET', '/health');
  ok('fantasma entrou: 2 online', r.json.online === 2);
  for (const c of conns) if (c.account && c.account.id === id2) c.lastSeen = Date.now() - 21000;
  r = await req('GET', '/players/online', null, t1);
  ok('sem sinal de vida: presenca expira', r.json.online === 1 && r.json.players.length === 0);

  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
