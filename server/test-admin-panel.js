'use strict';
/* Teste da telinha de admin (gerar códigos de presente no jogo):
 * senha só no header X-Admin-Secret, gerar skin/gemas, listar status,
 * senha errada = 401 claro e trava 429 após 5 erros seguidos.
 * Também confere no cliente: painel nas Configurações, quantidade
 * padrão 6 e senha nunca salva (sem localStorage/perfil).
 * Rodar: node test-admin-panel.js */
const http = require('http');
const path = require('path');
const fs = require('fs');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

(async () => {
  process.env.PORT = '18794'; process.env.HOST = '127.0.0.1';
  process.env.DATA_FILE = path.join(__dirname, 'data', 'test-admin-panel.json');
  try { fs.unlinkSync(process.env.DATA_FILE); } catch {}
  process.env.ADMIN_SECRET = 'senha-admin-de-teste';
  delete process.env.DATABASE_URL;
  const { server } = require('./server');
  await new Promise(r => server.listen(18794, '127.0.0.1', r));
  const req = (method, p, body, headers = {}) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: 18794, path: p, method,
      headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => { let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ code: res.statusCode,
          json: JSON.parse(d || '{}') })); });
    r.end(data);
  });
  const admin = { 'X-Admin-Secret': 'senha-admin-de-teste' };
  const wrong = { 'X-Admin-Secret': 'senha-errada' };

  let r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 });
  ok('sem senha admin recusado', r.code === 401 &&
    r.json.error === 'invalid_admin_secret');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 }, wrong);
  ok('senha admin errada recusada com erro claro', r.code === 401 &&
    r.json.error === 'invalid_admin_secret');

  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6,
      expiresInDays: 30, note: 'presente' }, admin);
  ok('gera 6 codigos de skin lendaria', r.code === 201 &&
    r.json.codes.length === 6 &&
    r.json.codes.every(c => /^ARENA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c.code)) &&
    new Set(r.json.codes.map(c => c.code)).size === 6);
  ok('resposta traz recompensa pra tela mostrar', r.json.codes[0].redeem &&
    r.json.codes[0].redeem.rewardType === 'skin' &&
    r.json.codes[0].redeem.charId === 'rafa' &&
    r.json.codes[0].redeem.skinIdx === 4 &&
    r.json.codes[0].redeem.status === 'active');

  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 300, quantity: 2 }, admin);
  ok('gera codigos de gemas', r.code === 201 && r.json.codes.length === 2 &&
    r.json.codes[0].redeem.gems === 300);

  r = await req('GET', '/admin/redeem-codes', null, admin);
  ok('lista status sem expor codigo', r.code === 200 &&
    r.json.codes.length === 8 &&
    r.json.codes.every(c => !c.code && c.status === 'active'));

  /* trava: 5 senhas erradas seguidas -> 429 mesmo com a certa */
  for (let i = 0; i < 5; i++)
    r = await req('GET', '/admin/redeem-codes', null, wrong);
  ok('5a senha errada ainda e 401', r.code === 401);
  r = await req('GET', '/admin/redeem-codes', null, admin);
  ok('depois trava com 429 e tempo de espera', r.code === 429 &&
    r.json.error === 'too_many_attempts' && r.json.retryInSec > 0,
    'retryInSec=' + r.json.retryInSec);
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 10 }, admin);
  ok('gerar tambem trava durante o bloqueio', r.code === 429);

  /* cliente: painel discreto nas Configuracoes, senha nao salva */
  const game = fs.readFileSync(path.join(__dirname, '..', 'game.html'), 'utf8');
  ok('cliente tem painel admin nas configuracoes',
    game.includes('id="btnAdminOpen"') && game.includes('id="adminPanel"') &&
    game.includes('id="adminSecret" type="password"'));
  ok('cliente manda senha so no header X-Admin-Secret',
    game.includes('"X-Admin-Secret"'));
  ok('quantidade padrao 6 na tela',
    /id="adminQty"[^>]*value="6"/.test(game));
  ok('senha admin nunca salva no aparelho',
    !/localStorage[^\n]*admin/i.test(game) &&
    !/adminSecret[^\n]*localStorage/i.test(game) &&
    game.includes('clearAdminPanel'));
  ok('cliente mostra erro claro de senha errada e trava',
    game.includes('Senha admin errada') &&
    game.includes('Muitas senhas erradas'));

  console.log('\n' + pass + '/' + (pass + fail) + ' passaram');
  server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
