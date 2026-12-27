'use strict';
/* Teste de amigos: busca exata por nome/ID, pedido, aceite, presença
   online/offline e convite pro grupo (sala). Rodar: node test-friends.js */
process.env.PORT = '18788'; process.env.HOST = '127.0.0.1';
process.env.DATA_FILE = require('path').join(__dirname, 'data', 'test-friends.json');
try { require('fs').unlinkSync(process.env.DATA_FILE); } catch {}
const http = require('http'); const crypto = require('crypto');
const { server } = require('./server');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const req = (method, path, body, token) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 18788, path, method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) } },
    (res) => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ code: res.statusCode, json: JSON.parse(d || '{}') })); });
  r.end(data);
});
function wsClient() {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const r = http.request({ host: '127.0.0.1', port: 18788, path: '/ws',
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
      const waitFor = (type, timeout = 6000) => new Promise((res2, rej) => {
        const found = msgs.find(m => m.type === type); if (found) return res2(found);
        const t = setTimeout(() => rej(new Error('timeout ' + type)), timeout);
        const check = (m) => { if (m.type === type) { clearTimeout(t); res2(m); } else waiters.push(check); };
        waiters.push(check); });
      resolve({ send, waitFor, msgs, socket });
    });
    r.end();
  });
}
(async () => {
  await new Promise(r => server.listen(18788, '127.0.0.1', r));
  let r = await req('POST', '/auth/guest', { name: 'JogadorUm', termsAccepted: true });
  const t1 = r.json.token, id1 = r.json.account.accountId;
  r = await req('POST', '/auth/guest', { name: 'JogadoraDois', termsAccepted: true });
  const t2 = r.json.token, id2 = r.json.account.accountId;
  ok('contas com ID publico', id1.startsWith('acc_') && id2.startsWith('acc_'));

  r = await req('GET', '/players/search?q=jogadoradois', null, t1);
  ok('busca por nome exato (sem ligar maiuscula)', r.code === 200 && r.json.player.accountId === id2 && r.json.player.state === 'none');
  r = await req('GET', '/players/search?q=' + id2, null, t1);
  ok('busca por ID do perfil', r.code === 200 && r.json.player.name === 'JogadoraDois');
  r = await req('GET', '/players/search?q=Jogadora', null, t1);
  ok('nome parcial nao encontra (busca exata)', r.code === 404);
  r = await req('GET', '/players/search?q=JogadoraDois', null, null);
  ok('busca sem login = 401', r.code === 401);

  const c2 = await wsClient(); await c2.waitFor('welcome');
  c2.send({ type: 'auth', token: t2 }); await c2.waitFor('authed');
  r = await req('POST', '/friends/request', { accountId: id2 }, t1);
  ok('pedido de amizade enviado', r.code === 200 && r.json.state === 'requested');
  const upd = await c2.waitFor('friend_update');
  ok('outro lado avisado na hora', upd.action === 'request' && upd.from.accountId === id1);
  r = await req('GET', '/friends', null, t2);
  ok('pedido aparece pra aceitar', r.json.requests.length === 1 && r.json.requests[0].online === false);
  r = await req('POST', '/friends/accept', { accountId: id1 }, t2);
  ok('aceite vira amizade', r.code === 200 && r.json.state === 'friends');
  r = await req('GET', '/friends', null, t1);
  ok('lista mostra amigo online', r.json.friends.length === 1 && r.json.friends[0].online === true);

  const c1 = await wsClient(); await c1.waitFor('welcome');
  c1.send({ type: 'auth', token: t1 }); await c1.waitFor('authed');
  c1.send({ type: 'create_room', name: 'JogadorUm', character: 'berserk' });
  const joined = await c1.waitFor('joined');
  r = await req('POST', '/party/invite', { accountId: id2, roomCode: joined.roomCode }, t1);
  ok('convite pro grupo entregue', r.code === 200 && r.json.delivered === true);
  const inv = await c2.waitFor('party_invite');
  ok('amigo recebe convite com codigo da sala', inv.roomCode === joined.roomCode && inv.from.accountId === id1);
  c2.send({ type: 'join_room', roomCode: inv.roomCode, name: 'JogadoraDois', character: 'astra' });
  const joined2 = await c2.waitFor('joined');
  ok('amigo entra no mesmo grupo', joined2.room.players.length === 2);

  r = await req('POST', '/friends/remove', { accountId: id2 }, t1);
  ok('remover amigo', r.code === 200);
  r = await req('GET', '/friends', null, t2);
  ok('remocao vale pros dois lados', r.json.friends.length === 0);

  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
