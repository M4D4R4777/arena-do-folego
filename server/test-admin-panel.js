'use strict';
/* Teste da Área do dono (gerar códigos de presente no jogo):
 * painel só pra conta adm — servidor reconhece por
 * ADMIN_ACCOUNT_NAMES (nome exato) e/ou ADMIN_GOOGLE_SUBS, informa
 * isAdmin em /me e /admin/status, e /admin/* exige sessão adm E
 * senha no header X-Admin-Secret (defesa dupla), com trava 429 após
 * 5 senhas erradas. Sem nome/sub configurado, ninguém é adm.
 * Também confere no cliente: grupo escondido por padrão, só mostra
 * com isAdmin, quantidade padrão 6 e senha nunca salva.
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
  process.env.ADMIN_ACCOUNT_NAMES = 'Madara00, VisitanteAdmin';
  process.env.ADMIN_GOOGLE_SUBS = 'sub-do-dono';
  delete process.env.DATABASE_URL;
  const { server, store } = require('./server');
  await new Promise(r => server.listen(18794, '127.0.0.1', r));
  const req = (method, p, body, headers = {}) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: 18794, path: p, method,
      headers: { 'Content-Type': 'application/json', ...headers } },
      (res) => { let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ code: res.statusCode,
          headers: res.headers, json: JSON.parse(d || '{}') })); });
    r.end(data);
  });
  const secret = { 'X-Admin-Secret': 'senha-admin-de-teste' };
  const wrongSecret = { 'X-Admin-Secret': 'senha-errada' };
  const bearer = (t) => ({ Authorization: 'Bearer ' + t });

  /* contas mock: adm por nome, adm por sub, jogador comum e
   * visitante com nome listado (visitante nunca vira adm) */
  const admNome = store.createAccount({ name: 'Madara00', kind: 'google',
    googleSub: 'sub-outro', termsAccepted: true });
  const admSub = store.createAccount({ name: 'DonoSub', kind: 'google',
    googleSub: 'sub-do-dono', termsAccepted: true });
  const comum = store.createAccount({ name: 'JogadorComum', kind: 'google',
    googleSub: 'sub-comum', termsAccepted: true });
  const visitante = store.createAccount({ name: 'VisitanteAdmin',
    kind: 'guest', termsAccepted: true });
  ok('contas mock criadas', !!(admNome.token && admSub.token &&
    comum.token && visitante.token));

  /* isAdmin na sessão: /me e /admin/status */
  let r = await req('GET', '/me', null, bearer(admNome.token));
  ok('/me diz isAdmin pra conta adm por nome',
    r.code === 200 && r.json.isAdmin === true &&
    r.json.account.isAdmin === true);
  r = await req('GET', '/admin/status', null, bearer(admSub.token));
  ok('/admin/status diz isAdmin pra conta adm por sub Google',
    r.code === 200 && r.json.isAdmin === true &&
    r.json.adminConfigured === true);
  r = await req('GET', '/me', null, bearer(comum.token));
  ok('jogador comum nao e adm', r.code === 200 &&
    r.json.isAdmin === false && r.json.account.isAdmin === false);
  r = await req('GET', '/admin/status', null, bearer(visitante.token));
  ok('visitante com nome listado nao e adm',
    r.code === 200 && r.json.isAdmin === false);
  r = await req('GET', '/admin/status');
  ok('status sem sessao recusado', r.code === 401);

  /* defesa dupla em /admin/* */
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 }, secret);
  ok('senha certa sem sessao adm recusada', r.code === 401 &&
    r.json.error === 'admin_session_required');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 },
    { ...bearer(comum.token), ...secret });
  ok('conta comum com senha certa recusada', r.code === 403 &&
    r.json.error === 'not_admin');
  r = await req('GET', '/admin/redeem-codes', null,
    { ...bearer(visitante.token), ...secret });
  ok('visitante listado com senha certa recusado', r.code === 403 &&
    r.json.error === 'not_admin');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 },
    bearer(admNome.token));
  ok('sessao adm sem senha recusada', r.code === 401 &&
    r.json.error === 'invalid_admin_secret');
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6 },
    { ...bearer(admNome.token), ...wrongSecret });
  ok('sessao adm com senha errada recusada com erro claro',
    r.code === 401 && r.json.error === 'invalid_admin_secret');

  const adm = { ...bearer(admNome.token), ...secret };
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 4, quantity: 6,
      expiresInDays: 30, note: 'presente' }, adm);
  ok('adm gera 6 codigos de skin lendaria', r.code === 201 &&
    r.json.codes.length === 6 &&
    r.json.codes.every(c => /^ARENA-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c.code)) &&
    new Set(r.json.codes.map(c => c.code)).size === 6);
  ok('resposta traz recompensa pra tela mostrar', r.json.codes[0].redeem &&
    r.json.codes[0].redeem.rewardType === 'skin' &&
    r.json.codes[0].redeem.charId === 'rafa' &&
    r.json.codes[0].redeem.skinIdx === 4 &&
    r.json.codes[0].redeem.status === 'active');
  ok('CORS libera header X-Admin-Secret pro navegador',
    /X-Admin-Secret/i.test(
      r.headers['access-control-allow-headers'] || ''));

  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'gems', gems: 300, quantity: 2 },
    { ...bearer(admSub.token), ...secret });
  ok('adm nao gera codigos de gemas', r.code === 400 &&
    r.json.error === 'gems_reward_suspended');

  r = await req('GET', '/admin/redeem-codes', null, adm);
  ok('lista status sem expor codigo', r.code === 200 &&
    r.json.codes.length === 6 &&
    r.json.codes.every(c => !c.code && c.status === 'active'));

  /* sem nome/sub configurado: painel some pra todos, admin desligado */
  const savedNames = process.env.ADMIN_ACCOUNT_NAMES;
  const savedSubs = process.env.ADMIN_GOOGLE_SUBS;
  delete process.env.ADMIN_ACCOUNT_NAMES;
  delete process.env.ADMIN_GOOGLE_SUBS;
  r = await req('GET', '/admin/status', null, bearer(admNome.token));
  ok('sem conta adm configurada ninguem e adm',
    r.code === 200 && r.json.isAdmin === false &&
    r.json.adminConfigured === false);
  r = await req('GET', '/admin/redeem-codes', null, adm);
  ok('sem conta adm configurada endpoint desliga', r.code === 501 &&
    r.json.error === 'admin_not_configured');
  process.env.ADMIN_ACCOUNT_NAMES = savedNames;
  process.env.ADMIN_GOOGLE_SUBS = savedSubs;

  /* trava: 5 senhas erradas seguidas -> 429 mesmo com a certa */
  const admWrong = { ...bearer(admNome.token), ...wrongSecret };
  for (let i = 0; i < 5; i++)
    r = await req('GET', '/admin/redeem-codes', null, admWrong);
  ok('5a senha errada ainda e 401', r.code === 401);
  r = await req('GET', '/admin/redeem-codes', null, adm);
  ok('depois trava com 429 e tempo de espera', r.code === 429 &&
    r.json.error === 'too_many_attempts' && r.json.retryInSec > 0,
    'retryInSec=' + r.json.retryInSec);
  r = await req('POST', '/admin/redeem-codes',
    { rewardType: 'skin', charId: 'rafa', skinIdx: 1 }, adm);
  ok('gerar tambem trava durante o bloqueio', r.code === 429);

  /* cliente: area escondida por padrao, so isAdmin mostra */
  const game = fs.readFileSync(path.join(__dirname, '..', 'game.html'), 'utf8');
  ok('cliente tem painel admin nas configuracoes',
    game.includes('id="btnAdminOpen"') && game.includes('id="adminPanel"') &&
    game.includes('id="adminSecret" type="password"'));
  ok('area do dono escondida por padrao pra todos',
    game.includes('id="adminGroup" hidden'));
  ok('cliente so mostra area se sessao isAdmin',
    game.includes('session.account.isAdmin === true') &&
    game.includes('refreshAdminVisibility') &&
    game.includes('"/admin/status"'));
  ok('cliente nao tem nome adm cravado no HTML',
    !game.includes('Madara00'));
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
    game.includes('Muitas senhas erradas') &&
    game.includes('não é a conta adm'));

  ok('cliente sem compra de gemas nem chip de gemas',
    !game.includes('id="gemShop"') && !game.includes('id="gemChipMenu"') &&
    !game.includes('GERAR PIX'));
  ok('cliente sem opcao de codigo de gemas no admin',
    !game.includes('id="adminRewardGems"') && !game.includes('id="adminGemsField"'));
  ok('cliente: loja de ouro 150/450/2000/5000 com comprar',
    game.includes('price:150') && game.includes('price:450') &&
    game.includes('price:2000') && game.includes('price:5000') &&
    game.includes('Comprar e equipar') && game.includes('Dá pra comprar') &&
    game.includes('Faltam ') && !game.includes('🎁 Só por código'));
  ok('cliente: atalho 6 codigos 3 lendarias + 3 epicas',
    game.includes('id="btnAdminGenerateSix"') &&
    game.includes('Gerar 6 códigos (3 Lendárias + 3 Épicas)') &&
    game.includes('generateAdminSixCodes') &&
    game.includes('skinIdx: k < 3 ? 4 : 3') &&
    game.includes('btnAdminCopyAll'));
  ok('cliente: seletor escolher codigos com linhas lutador+raridade',
    game.includes('id="btnAdminChooseCodes"') &&
    game.includes('Escolher códigos pra gerar') &&
    game.includes('id="adminCodeChooser" hidden') &&
    game.includes('id="adminCodeRows"') &&
    game.includes('Código ') && game.includes('data-pick-char') &&
    game.includes('data-pick-skin') && game.includes('data-pick-remove') &&
    game.includes('id="btnAdminAddCodeRow"') &&
    game.includes('Adicionar código') &&
    game.includes('ADMIN_CODE_PICK_MAX = 12') &&
    game.includes('id="btnAdminGenerateChosen"') &&
    game.includes('GERAR ESSES CÓDIGOS') &&
    game.includes('generateAdminChosenCodes') &&
    game.includes('defaultAdminCodePicks') &&
    game.includes('generateAdminPlanCodes'));
  ok('cliente: resgate extrai codigo de linha com rotulo/minusculas',
    game.includes('function extractGiftCode') &&
    game.includes('ARENA[^A-Z0-9]*') &&
    game.includes('extractGiftCode(input.value)'));
  ok('cliente: ja possui nao queima, erro claro',
    game.includes('skin_already_owned') &&
    game.includes('o código NÃO foi gasto, pode presentear outra pessoa'));
  ok('cliente: copiar individual copia so o codigo',
    game.includes('copyText(adminLastCodes[Number(btn.getAttribute("data-copy-idx"))]'));
  ok('cliente: colecao une nuvem+aparelho (sync antigo nao apaga)',
    game.includes('coleção só cresce'));

  console.log('\n' + pass + '/' + (pass + fail) + ' passaram');
  server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
