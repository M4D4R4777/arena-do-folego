'use strict';
/* Teste do 1v1 ONLINE sincronizado: dois clientes WebSocket simulados
 * contra o servidor local — fila, input -> snapshot -> dano -> placar
 * -> duel_end -> ouro uma vez só, revanche, reconexão dentro da
 * pausa, abandono após a pausa, desafio de amigo e trapaça recusada
 * (cliente não decide posição/vida/dano).
 * Rodar: node test-duel-online.js */
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

process.env.PORT = '18794'; process.env.HOST = '127.0.0.1';
process.env.DATA_FILE = path.join(__dirname, 'data', 'test-duel.json');
try { fs.unlinkSync(process.env.DATA_FILE); } catch {}
process.env.DUEL_KILLS_TO_WIN = '1';      // teste rápido: 1 eliminação
process.env.DUEL_COUNTDOWN_MS = '150';
process.env.DUEL_PAUSE_MS = '2500';
process.env.DUEL_RESUME_MS = '300';
const { server, store } = require('./server');

const req = (method, p, body, token) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 18794, path: p, method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) } },
    (res) => { let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ code: res.statusCode,
        json: JSON.parse(d || '{}') })); });
  r.end(data);
});

function wsClient() {
  return new Promise((resolve) => {
    const key = crypto.randomBytes(16).toString('base64');
    const r = http.request({ host: '127.0.0.1', port: 18794, path: '/ws',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
    r.on('upgrade', (res, socket, head) => {
      const msgs = []; const waiters = [];
      let buf = Buffer.alloc(0);
      const onData = (chunk) => { buf = Buffer.concat([buf, chunk]);
        for (;;) { if (buf.length < 2) break;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
          if (buf.length < off + len) break;
          const opcode = buf[0] & 0x0f;
          const payload = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (opcode !== 0x1) continue;
          try { const m = JSON.parse(payload.toString()); msgs.push(m);
            waiters.splice(0).forEach(w => w(m)); } catch {} } };
      socket.on('data', onData); if (head && head.length) onData(head);
      const send = (obj) => { const p = Buffer.from(JSON.stringify(obj));
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(p.map((b, i) => b ^ mask[i % 4]));
        const head2 = p.length < 126
          ? Buffer.from([0x81, 0x80 | p.length])
          : Buffer.from([0x81, 0xfe, p.length >> 8, p.length & 255]);
        socket.write(Buffer.concat([head2, mask, masked])); };
      const waitFor = (type, pred, timeout = 15000) =>
        new Promise((res2, rej) => {
          const found = msgs.find(m => m.type === type && (!pred || pred(m)));
          if (found) return res2(found);
          const t = setTimeout(() =>
            rej(new Error('timeout ' + type + ' got ' +
              msgs.slice(-8).map(m => m.type))), timeout);
          const check = (m) => {
            if (m.type === type && (!pred || pred(m))) {
              clearTimeout(t); res2(m);
            } else waiters.push(check);
          };
          waiters.push(check);
        });
      const lastOf = (type) => [...msgs].reverse().find(m => m.type === type);
      resolve({ send, waitFor, msgs, socket, lastOf,
        close: () => socket.destroy() });
    });
    r.end();
  });
}

function googleAccount(name, gold) {
  const r = store.createAccount({ name, kind: 'google',
    googleSub: 'sub-' + name, termsAccepted: true });
  const acc = store.byToken(r.token);
  store.setProgress(acc, { profile: { gold, owned: {}, equipped: {},
    selected: 0, unlocked: [], builds: [], buildsCustom: false,
    teamForm: [] }, ranked: null });
  return { token: r.token, id: acc.id, acc };
}
/* manda input 20x/s até parar; fn devolve {mx,mz,atk,blk,...} */
function inputLoop(client, matchId, fn) {
  let seq = 10, alive = true;
  const iv = setInterval(() => {
    if (!alive) return;
    client.send({ type: 'duel_input', matchId, seq: ++seq, ...fn() });
  }, 50);
  return () => { alive = false; clearInterval(iv); };
}

(async () => {
  await new Promise(r => server.listen(18794, '127.0.0.1', r));

  /* visitante não entra no 1v1 online (ouro na conta = só Google) */
  let r = await req('POST', '/auth/guest',
    { name: 'VisitanteDuelo', termsAccepted: true });
  const guest = await wsClient();
  guest.send({ type: 'auth', token: r.json.token });
  await guest.waitFor('authed');
  guest.send({ type: 'join_duel_queue', character: 'rafa', skin: 0, builds: [] });
  let m = await guest.waitFor('duel_error');
  ok('visitante recusado no 1v1 online', m.error === 'duel_google_required');
  guest.close();

  const A = googleAccount('DuelistaA', 1000);
  const B = googleAccount('DuelistaB', 1000);
  const ca = await wsClient(), cb = await wsClient();
  ca.send({ type: 'auth', token: A.token }); await ca.waitFor('authed');
  cb.send({ type: 'auth', token: B.token }); await cb.waitFor('authed');

  /* escolha inválida: lutador bloqueado / skin que não tem */
  ca.send({ type: 'join_duel_queue', character: 'nox', skin: 0, builds: [] });
  m = await ca.waitFor('duel_error', x => x.error === 'duel_fighter_locked');
  ok('lutador bloqueado recusado', !!m);
  ca.send({ type: 'join_duel_queue', character: 'caio', skin: 4, builds: [] });
  m = await ca.waitFor('duel_error', x => x.error === 'duel_skin_not_owned');
  ok('skin que não tem recusada', !!m);

  /* fila: A espera (sem bot), B entra e o duelo nasce */
  ca.send({ type: 'join_duel_queue', character: 'caio', skin: 0,
    builds: ['lamina', 'segunda', 'pulmao'] });
  m = await ca.waitFor('duel_queue_status');
  ok('fila mostra espera sem bot', m.inQueue === 1);
  await sleep(400);
  ok('sem oponente não nasce partida', !ca.lastOf('duel_found'));
  cb.send({ type: 'join_duel_queue', character: 'luna', skin: 0, builds: [] });
  const foundA = await ca.waitFor('duel_found');
  const foundB = await cb.waitFor('duel_found');
  ok('duelo encontrado pros dois, lados opostos',
    foundA.matchId === foundB.matchId && foundA.side === 0 && foundB.side === 1);
  ok('oponente identificado', foundA.opponent.name === 'DuelistaB' &&
    foundB.opponent.character === 'caio');
  const matchId = foundA.matchId;

  /* trapaça: cliente tenta teleportar e zerar a vida do outro */
  ca.send({ type: 'duel_input', matchId, seq: 1,
    mx: 0, mz: 0, atk: false, blk: false,
    x: 0, z: 0, hp: 9999, dmg: 9999, kills: 99 });
  await sleep(300);
  let snap = ca.lastOf('duel_snapshot');
  ok('snapshot chega a 20Hz com os dois lutadores',
    !!snap && snap.fighters.length === 2 && snap.phase === 'fighting');
  ok('teleporte/vida inventados ignorados',
    Math.abs(snap.fighters[0].x) > 20 && snap.fighters[0].hp <= snap.fighters[0].maxHp &&
    snap.score[0] === 0);

  /* luta: os dois andam pro centro, A ataca segurando, B parado */
  /* contorna o pilar central (z=12) e depois persegue o oponente */
  const steer = (client, me, foe, atk) => () => {
    const sn = client.lastOf('duel_snapshot');
    if (!sn) return { mx: 0, mz: 0, atk: false, blk: false };
    const mine = sn.fighters[me], other = sn.fighters[foe];
    const dFoe = Math.hypot(other.x - mine.x, other.z - mine.z);
    let tx = other.x, tz = other.z;
    if (Math.abs(mine.x) > 6 && Math.abs(mine.z) < 9 && dFoe > 8) {
      tx = 0; tz = 13;
    }
    const dx = tx - mine.x, dz = tz - mine.z;
    const d = Math.hypot(dx, dz) || 1;
    if (!atk && dFoe <= 2.4)
      return { mx: 0, mz: 0, atk: false, blk: false };
    return { mx: dx / d, mz: dz / d, atk: atk && dFoe < 3.2, blk: false };
  };
  const stopA = inputLoop(ca, matchId, steer(ca, 0, 1, true));
  const stopB = inputLoop(cb, matchId, steer(cb, 1, 0, false));
  const dmgSnap = await ca.waitFor('duel_snapshot',
    s => s.fighters[1].hp < s.fighters[1].maxHp, 25000);
  ok('dano do servidor aparece no snapshot', dmgSnap.fighters[1].hp < dmgSnap.fighters[1].maxHp,
    'hpB=' + dmgSnap.fighters[1].hp);
  const endA = await ca.waitFor('duel_end', null, 40000);
  const endB = await cb.waitFor('duel_end', null, 10000);
  stopA(); stopB();
  ok('duel_end igual pros dois (A venceu 1x0)',
    endA.winnerSide === 0 && endB.winnerSide === 0 &&
    endA.score[0] === 1 && endA.score[1] === 0 && endA.youWon && !endB.youWon);
  ok('ouro do vencedor: 40+12+60=112, saldo 1112',
    endA.gold.total === 112 && endA.balance === 1112,
    JSON.stringify(endA.gold) + ' bal=' + endA.balance);
  ok('ouro do perdedor: 40, saldo 1040',
    endB.gold.total === 40 && endB.balance === 1040);
  r = await req('GET', '/me', null, A.token);
  ok('ouro creditado na nuvem', r.json.progress.profile.gold === 1112);
  const again = store.creditDuelGold(A.acc, matchId, 112);
  ok('crédito repetido não paga 2x (idempotente)',
    again.duplicated === true && again.balance === 1112);

  /* revanche: os dois aceitam, nasce duelo novo */
  ca.send({ type: 'duel_rematch', matchId });
  m = await cb.waitFor('duel_rematch_offer');
  ok('oferta de revanche chega no oponente', m.fromName === 'DuelistaA');
  cb.send({ type: 'duel_rematch', matchId });
  const reA = await ca.waitFor('duel_found', x => x.matchId !== matchId);
  const reB = await cb.waitFor('duel_found', x => x.matchId !== matchId);
  ok('revanche nasce com matchId novo', reA.matchId === reB.matchId);
  const match2 = reA.matchId;
  await ca.waitFor('duel_snapshot', s => s.matchId === match2 && s.phase === 'fighting');

  /* queda dentro da pausa: B some, A vê pausa, B volta e retoma */
  cb.close();
  m = await ca.waitFor('duel_opponent_gone', x => x.matchId === match2);
  ok('oponente caiu: aviso com contagem', m.secondsLeft >= 1);
  snap = await ca.waitFor('duel_snapshot',
    s => s.matchId === match2 && s.phase === 'paused');
  ok('luta pausa esperando voltar', snap.pauseEndsInMs > 0);
  const cb2 = await wsClient();
  cb2.send({ type: 'auth', token: B.token });
  await cb2.waitFor('authed');
  cb2.send({ type: 'rejoin_duel', matchId: match2 });
  m = await cb2.waitFor('duel_found', x => x.rejoined);
  ok('reconexão volta pra mesma vaga', m.side === 1);
  m = await ca.waitFor('duel_opponent_back', x => x.matchId === match2);
  ok('oponente voltou: contagem de retomada', m.resumeInMs > 0);
  snap = await ca.waitFor('duel_snapshot',
    s => s.matchId === match2 && s.phase === 'fighting', 8000);
  ok('luta retoma depois da pausa', !!snap);

  /* desistir = derrota imediata, ouro pro outro */
  cb2.send({ type: 'duel_quit', matchId: match2 });
  const endQuit = await ca.waitFor('duel_end', x => x.matchId === match2);
  ok('desistência dá vitória e ouro pro outro',
    endQuit.winnerSide === 0 && endQuit.reason === 'quit' &&
    endQuit.balance === 1112 + 100, 'bal=' + endQuit.balance);
  ca.close(); cb2.close();
  await sleep(200);

  /* desafio direto de amigo: recusa, depois aceita, abandono */
  const C = googleAccount('DuelistaC', 500);
  const D = googleAccount('DuelistaD', 500);
  const cc = await wsClient(), cd = await wsClient();
  cc.send({ type: 'auth', token: C.token }); await cc.waitFor('authed');
  cd.send({ type: 'auth', token: D.token }); await cd.waitFor('authed');
  cc.send({ type: 'duel_challenge', accountId: D.id,
    character: 'theo', skin: 0, builds: [] });
  m = await cd.waitFor('duel_challenge_received');
  ok('desafio chega no amigo', m.from.name === 'DuelistaC');
  cd.send({ type: 'duel_decline', challengeId: m.challengeId });
  m = await cc.waitFor('duel_challenge_declined');
  ok('recusa avisa quem desafiou', !!m);
  const chalBefore = cd.msgs
    .filter(x => x.type === 'duel_challenge_received').length;
  cc.send({ type: 'duel_challenge', accountId: D.id,
    character: 'theo', skin: 0, builds: [] });
  let chal = null;
  for (let i = 0; i < 80 && !chal; i++) {
    const all = cd.msgs.filter(x => x.type === 'duel_challenge_received');
    if (all.length > chalBefore) chal = all[all.length - 1];
    else await sleep(100);
  }
  ok('segundo desafio chega', !!chal);
  cd.send({ type: 'duel_accept', challengeId: chal.challengeId,
    character: 'maya', skin: 0, builds: [] });
  const foundC = await cc.waitFor('duel_found');
  ok('desafio aceito nasce o duelo', !!foundC.matchId);
  await cc.waitFor('duel_snapshot', s => s.phase === 'fighting');
  cd.close(); /* abandona: pausa vence (2,5s no teste) */
  const endAbandon = await cc.waitFor('duel_end',
    x => x.matchId === foundC.matchId, 12000);
  ok('abandono após a pausa = derrota, ouro pro que ficou',
    endAbandon.winnerSide === 0 && endAbandon.reason === 'abandoned' &&
    endAbandon.balance === 500 + 100, 'bal=' + endAbandon.balance);
  cc.close();

  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERRO', e); process.exit(1); });
