'use strict';
/* Teste dos códigos de resgate: gerados no servidor, só hash guardado,
 * uso único, expiração, vínculo skin/gemas, rate-limit, resgate só
 * Google, admin por sessao da conta adm + segredo e extrato/ledger.
 * Rodar: node test-redeem-codes.js */
const http = require('http');
const path = require('path');
const fs = require('fs');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

const mock = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ aud: 'test-client', sub: 'google-sub-redeem',
    email: 'amigo@teste.com', name: 'Amigo Teste' }));
});

(async () => {
  await new Promise(r => mock.listen(18793, '127.0.0.1', r));
  process.env.PORT = '18792'; process.env.HOST = '127.0.0.1';
  process.env.DATA_FILE = path.join(__dirname, 'data', 'test-redeem.json');
  try { fs.unlinkSync(process.env.DATA_FILE); } catch {}
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  process.env.GOOGLE_TOKENINFO_URL = 'http://127.0.0.1:18793/tokeninfo';
  delete process.env.ADMIN_SECRET;
  process.env.ADMIN_ACCOUNT_NAMES = 'DonoResgate';
  delete process.env.ADMIN_GOOGLE_SUBS;
  const { server, store } = require('./server');
  await new Promise(r => server.listen(18792, '127.0.0.1', r));
  const req = (method, p, body, token, headers = {}) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: 18792, path: p, method,
      headers: { 'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } },
      (res) => { let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ code: res.statusCode,
          json: JSON.parse(d || '{}') })); });
    r.end(data);
  });

  let r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 100 }, null, { 'X-Admin-Secret': 'qualquer' });
  ok('sem ADMIN_SECRET: admin desligado', r.code === 501 &&
    r.json.error === 'admin_not_configured');
  process.env.ADMIN_SECRET = 'segredo-de-teste';
  const dono = store.createAccount({ name: 'DonoResgate', kind: 'google',
    googleSub: 'sub-dono-resgate', termsAccepted: true });
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 100 }, dono.token,
    { 'X-Admin-Secret': 'errado' });
  ok('segredo admin errado recusado', r.code === 401);
  const admin = { 'X-Admin-Secret': 'segredo-de-teste' };
  const adminToken = dono.token;

  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 2,
      expiresInDays: 30, note: 'presente' }, adminToken, admin);
  ok('admin gera 2 codigos de skin lendaria', r.code === 201 &&
    r.json.codes.length === 2 &&
    /^ARENA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(r.json.codes[0].code));
  const skinCode = r.json.codes[0].code;
  const skinCode2 = r.json.codes[1].code;
  const rawDb = JSON.stringify(store._db());
  ok('banco guarda so hash, nunca o codigo', !rawDb.includes(skinCode) &&
    !rawDb.includes(skinCode.replace(/-/g, '')));
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 250 }, adminToken, admin);
  const gemsCode = r.json.codes[0].code;
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 10, expiresInDays: 0.0000001 }, adminToken, admin);
  const expiredCode = r.json.codes[0].code;
  await new Promise(res => setTimeout(res, 30));
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'inexistente', skinIdx: 4 }, adminToken, admin);
  ok('recompensa invalida recusada', r.code === 400);
  r = await req('GET', '/admin/redeem-codes', null, adminToken, admin);
  ok('admin lista codigos sem expor codigo/hash inteiro', r.code === 200 &&
    r.json.codes.length === 4 && r.json.codes.every(c => !c.code && c.id.length === 8));

  r = await req('POST', '/auth/guest', { name: 'VisitanteResgate', termsAccepted: true });
  const guest = r.json.token;
  r = await req('POST', '/redeem', { code: skinCode }, guest);
  ok('visitante nao resgata', r.code === 403);
  r = await req('POST', '/redeem', { code: skinCode });
  ok('sem login nao resgata', r.code === 401);

  r = await req('POST', '/auth/google',
    { idToken: 'mock', name: 'AmigoResgate', termsAccepted: true });
  const token = r.json.token;
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 350, owned: {}, equipped: {}, unlocked: [] } } }, token);

  r = await req('POST', '/redeem', { code: expiredCode }, token);
  ok('codigo vencido recusado', r.code === 409 && r.json.error === 'code_expired');
  r = await req('POST', '/redeem', { code: skinCode.toLowerCase() }, token);
  ok('resgata skin lendaria de presente', r.code === 200 &&
    r.json.rewardType === 'skin' && r.json.charId === 'rafa' &&
    r.json.skinIdx === 4 &&
    r.json.progress.profile.owned.rafa.includes(4));
  r = await req('POST', '/redeem', { code: skinCode }, token);
  ok('uso unico: segundo resgate recusado', r.code === 409 &&
    r.json.error === 'code_already_redeemed');
  r = await req('POST', '/redeem', { code: gemsCode }, token);
  ok('resgata gemas', r.code === 200 && r.json.gems === 250 && r.json.balance === 250);
  r = await req('GET', '/me/ledger', null, token);
  ok('extrato registra resgates', r.code === 200 && r.json.balance === 250 &&
    r.json.entries.some(e => e.reason === 'redeem_code' && e.delta === 250) &&
    r.json.entries.some(e => e.reason === 'redeem_skin:rafa:4'));
  /* segundo código da mesma skin: resgata mas nao duplica a skin */
  r = await req('POST', '/redeem', { code: skinCode2 }, token);
  ok('skin repetida nao duplica', r.code === 200 && r.json.alreadyOwned === true &&
    r.json.progress.profile.owned.rafa.filter(x => x === 4).length === 1);

  /* rate-limit: 5 errados travam a 6a tentativa (mesmo valida) */
  for (let i = 0; i < 5; i++)
    r = await req('POST', '/redeem', { code: 'ARENA-XXXX-XXXX-XXX' + i }, token);
  ok('codigo invalido recusado', r.code === 400 && r.json.error === 'invalid_code');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 5 }, adminToken, admin);
  const validAfterLock = r.json.codes[0].code;
  r = await req('POST', '/redeem', { code: validAfterLock }, token);
  ok('rate-limit trava apos 5 erros', r.code === 429 &&
    r.json.error === 'too_many_attempts' && r.json.retryInSec > 0);

  console.log(`\n${pass} passaram, ${fail} falharam`);
  server.close(); mock.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
