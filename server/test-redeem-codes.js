'use strict';
/* Teste dos códigos de resgate: gerados no servidor, só hash guardado,
 * uso único, expiração, vínculo só skin (gemas recusado), rate-limit, resgate só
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
  ok('admin nao gera codigo de gemas', r.code === 400 &&
    r.json.error === 'gems_reward_suspended');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 3, expiresInDays: 0.0000001 }, adminToken, admin);
  const expiredCode = r.json.codes[0].code;
  await new Promise(res => setTimeout(res, 30));
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'inexistente', skinIdx: 4 }, adminToken, admin);
  ok('recompensa invalida recusada', r.code === 400);
  r = await req('GET', '/admin/redeem-codes', null, adminToken, admin);
  ok('admin lista codigos sem expor codigo/hash inteiro', r.code === 200 &&
    r.json.codes.length === 3 && r.json.codes.every(c => !c.code && c.id.length === 8));

  /* atalho do dono: 6 chamadas quantity:1, 3 lendarias + 3 epicas,
   * lutadores diferentes */
  const sixPlan = [['rafa', 4], ['bia', 4], ['caio', 4],
    ['luna', 3], ['theo', 3], ['maya', 3]];
  const sixCodes = [];
  for (const [charId, skinIdx] of sixPlan) {
    r = await req('POST', '/admin/redeem-codes',
      { rewardType: 'skin', charId, skinIdx, quantity: 1,
        note: 'presente' }, adminToken, admin);
    if (r.code === 201 && r.json.codes.length === 1)
      sixCodes.push(r.json.codes[0]);
  }
  ok('atalho gera 6 codigos distintos 3 lendarias + 3 epicas',
    sixCodes.length === 6 &&
    new Set(sixCodes.map(c => c.code)).size === 6 &&
    new Set(sixCodes.map(c => c.redeem.charId)).size === 6 &&
    sixCodes.filter(c => c.redeem.skinIdx === 4).length === 3 &&
    sixCodes.filter(c => c.redeem.skinIdx === 3).length === 3);

  /* ponta a ponta do seletor: conta nova resgata 1 dos 6 colando a
   * linha inteira do "Copiar todos" (codigo minusculo + rotulo) e a
   * skin cai entregue, equipada e com o lutador liberado */
  const novato = store.createAccount({ name: 'NovatoResgate', kind: 'google',
    googleSub: 'sub-novato', termsAccepted: true });
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 350, owned: {}, equipped: {}, unlocked: [] } } },
    novato.token);
  const chosen = sixCodes[3]; // luna, epica (skinIdx 3)
  r = await req('POST', '/redeem',
    { code: '  ' + chosen.code.toLowerCase() + ' — skin Luna (Épica)  ' },
    novato.token);
  ok('colar linha com rotulo resgata e entrega equipada + lutador liberado',
    r.code === 200 && r.json.charId === 'luna' && r.json.skinIdx === 3 &&
    r.json.rarity === 3 &&
    r.json.progress.profile.owned.luna.includes(3) &&
    r.json.progress.profile.equipped.luna === 3 &&
    r.json.progress.profile.unlocked.includes('luna'));
  r = await req('POST', '/redeem', { code: chosen.code }, novato.token);
  ok('resgatar o mesmo codigo de novo falha', r.code === 409 &&
    r.json.error === 'code_already_redeemed');
  /* sync antigo (owned vazio) nao apaga a skin resgatada no servidor */
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 10, owned: {}, equipped: {}, unlocked: [] } } },
    novato.token);
  r = await req('GET', '/me', null, novato.token);
  ok('sync antigo nao apaga skin resgatada nem lutador liberado',
    r.code === 200 &&
    r.json.progress.profile.owned.luna.includes(3) &&
    r.json.progress.profile.unlocked.includes('luna'));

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
  r = await req('GET', '/me/ledger', null, token);
  ok('extrato registra resgate de skin', r.code === 200 && r.json.balance === 0 &&
    r.json.entries.some(e => e.reason === 'redeem_skin:rafa:4'));
  /* ja tem a skin: NAO queima o codigo (vale pra outra pessoa) */
  r = await req('POST', '/redeem', { code: skinCode2 }, token);
  ok('ja possui a skin: recusa sem queimar o codigo',
    r.code === 409 && r.json.error === 'skin_already_owned' &&
    r.json.charId === 'rafa' && r.json.skinIdx === 4);
  const outro = store.createAccount({ name: 'OutroResgate', kind: 'google',
    googleSub: 'sub-outro-resgate', termsAccepted: true });
  r = await req('POST', '/redeem',
    { code: skinCode2.replace(/-/g, ' ').toLowerCase() }, outro.token);
  ok('codigo nao queimado resgata pra outra conta (espacos/minusculas)',
    r.code === 200 && r.json.charId === 'rafa' && r.json.skinIdx === 4 &&
    r.json.progress.profile.owned.rafa.includes(4) &&
    r.json.progress.profile.equipped.rafa === 4);

  /* rate-limit: 5 errados travam a 6a tentativa (mesmo valida) */
  for (let i = 0; i < 5; i++)
    r = await req('POST', '/redeem', { code: 'ARENA-XXXX-XXXX-XXX' + i }, token);
  ok('codigo invalido recusado', r.code === 400 && r.json.error === 'invalid_code');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 1 }, adminToken, admin);
  const validAfterLock = r.json.codes[0].code;
  r = await req('POST', '/redeem', { code: validAfterLock }, token);
  ok('rate-limit trava apos 5 erros', r.code === 429 &&
    r.json.error === 'too_many_attempts' && r.json.retryInSec > 0);

  console.log(`\n${pass} passaram, ${fail} falharam`);
  server.close(); mock.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
