'use strict';
/* Teste da burla fechada: comprar skin NÃO libera o lutador.
 * - skin de lutador bloqueado: compra recusada, sem debitar nada;
 * - depois de desbloquear o lutador, a compra funciona;
 * - resgate por código de presente continua liberando lutador +
 *   skin juntos ("o código já tem que ser com o personagem");
 * - cliente (game.html) tem a trava na Loja/Cofre e o texto certo.
 * Rodar: node test-skin-unlock.js */
const path = require('path');
const fs = require('fs');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };

process.env.DATA_FILE = path.join(__dirname, 'data', 'test-skin-unlock.json');
try { fs.unlinkSync(process.env.DATA_FILE); } catch {}
const store = require('./store');
const CHARS = ['rafa', 'bia', 'caio', 'luna', 'theo', 'maya', 'igor',
  'nina', 'otto', 'zara', 'enzo', 'pri', 'leo', 'pyra', 'nevia',
  'mare', 'nox', 'trovao', 'machado', 'corrente'];

function googleAccount(name, gold) {
  const r = store.createAccount({ name, kind: 'google',
    googleSub: 'sub-' + name, termsAccepted: true });
  const acc = store.byToken(r.token);
  store.setProgress(acc, { profile: { gold, owned: {}, equipped: {},
    selected: 0, unlocked: [], builds: [], buildsCustom: false,
    teamForm: [] }, ranked: null });
  return acc;
}

/* 1) comprar skin de lutador bloqueado: recusado, sem débito */
const a = googleAccount('CompradorBurla', 5000);
a.gems = 500;
let r = store.buyPremiumSkin(a, { charId: 'nox', skinIdx: 4,
  priceGems: 100, validCharIds: CHARS });
ok('skin de lutador bloqueado recusada', r.error === 'fighter_locked',
  JSON.stringify(r));
ok('mensagem manda desbloquear primeiro com o preço',
  /Desbloqueie o lutador primeiro — 700 de ouro/.test(r.hint || ''));
ok('nada debitado e nada liberado',
  a.gems === 500 &&
  !(a.progress.profile.owned.nox || []).includes(4) &&
  !a.progress.profile.unlocked.includes('nox'));

/* 2) desbloqueou o lutador (ouro): compra funciona, sem atalho */
a.progress.profile.unlocked.push('nox'); // desbloqueio com ouro
r = store.buyPremiumSkin(a, { charId: 'nox', skinIdx: 4,
  priceGems: 100, validCharIds: CHARS });
ok('após desbloquear, compra funciona',
  r.ok === true && a.gems === 400 &&
  a.progress.profile.owned.nox.includes(4) &&
  a.progress.profile.equipped.nox === 4);

/* 3) lutador grátis: compra normal */
const b = googleAccount('CompradorLivre', 1000);
b.gems = 200;
r = store.buyPremiumSkin(b, { charId: 'caio', skinIdx: 3,
  priceGems: 50, validCharIds: CHARS });
ok('lutador grátis compra skin normal', r.ok === true && b.gems === 150);

/* 4) código de presente libera lutador + skin juntos */
const c = googleAccount('Presenteado', 350);
const created = store.createRedeemCode({ rewardType: 'skin',
  charId: 'corrente', skinIdx: 4, validCharIds: CHARS });
ok('código de presente gerado', !!created.code);
r = store.redeemCode(c, created.code);
ok('resgate libera skin E lutador juntos',
  r.ok === true &&
  c.progress.profile.owned.corrente.includes(4) &&
  c.progress.profile.unlocked.includes('corrente') &&
  c.progress.profile.equipped.corrente === 4);

/* 5) cliente: trava na Loja/Cofre + texto, sem unlock na compra */
const html = fs.readFileSync(path.join(__dirname, '..', 'game.html'), 'utf8');
ok('cliente: botão "Desbloqueie o lutador primeiro" na Loja',
  html.includes('Desbloqueie o lutador primeiro — '));
ok('cliente: Cofre não equipa skin de lutador bloqueado',
  html.includes('Desbloqueie o lutador pra equipar'));
ok('cliente: compra não chama unlockFighter',
  !html.includes('comprou skin dele: lutador vem junto'));
ok('cliente: texto diz que só código libera junto',
  html.includes('comprar skin não libera o lutador — só código de presente libera lutador + skin'));

console.log(`\n${pass} passaram, ${fail} falharam`);
process.exit(fail ? 1 : 0);
