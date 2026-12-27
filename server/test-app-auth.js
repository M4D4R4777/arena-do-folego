'use strict';
/* Teste do login Google pelo APK: navegador do sistema + deep link.
   Mock local do tokeninfo do Google; nenhum token real.
   Rodar: node test-app-auth.js */
process.env.PORT = '18788'; process.env.HOST = '127.0.0.1';
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_TOKENINFO_URL = 'http://127.0.0.1:18789/tokeninfo';
process.env.DATA_FILE = require('path').join(__dirname, 'data', 'test-app-auth.json');
try { require('fs').unlinkSync(process.env.DATA_FILE); } catch {}
const http = require('http'); const crypto = require('crypto');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* mock do Google: idToken "fake:<sub>" vira conta daquele sub */
const mock = http.createServer((req, res) => {
  const idToken = new URL(req.url, 'http://x').searchParams.get('id_token') || '';
  const m = idToken.match(/^fake:([\w-]+)$/);
  res.writeHead(m ? 200 : 400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(m
    ? { aud: 'test-client-id', sub: m[1], email: m[1] + '@exemplo.test' }
    : { error: 'invalid_token' }));
});

const { server } = require('./server');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const req = (method, path, body, token) => new Promise((resolve) => {
  const data = body ? JSON.stringify(body) : null;
  const r = http.request({ host: '127.0.0.1', port: 18788, path, method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) } },
    (res) => { let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ code: res.statusCode, json: JSON.parse(d || '{}') })); });
  r.end(data);
});
const pkce = () => { const v = crypto.randomBytes(32).toString('base64url');
  return { verifier: v, challenge: sha(v) }; };

(async () => {
  await new Promise(r => mock.listen(18789, '127.0.0.1', r));
  await new Promise(r => server.listen(18788, '127.0.0.1', r));

  /* 1) conta Google nova pelo fluxo do app */
  let p = pkce();
  let r = await req('POST', '/auth/app/start',
    { name: 'Madara00', termsAccepted: true, codeChallenge: p.challenge });
  ok('start cria tentativa', r.code === 201 && !!r.json.attemptId && !!r.json.state);
  const { attemptId, state } = r.json;
  r = await req('POST', '/auth/app/complete',
    { attemptId, state: 'state-errado', idToken: 'fake:sub-daniel' });
  ok('complete com state errado recusa', r.code === 400 && r.json.error === 'app_auth_expired');
  r = await req('POST', '/auth/app/complete',
    { attemptId, state, idToken: 'fake:sub-daniel', name: 'Madara00', termsAccepted: true });
  ok('complete devolve só código curto (sem token de sessão)',
    r.code === 200 && !!r.json.code && !r.json.token && r.json.expiresInSec === 120);
  const code = r.json.code;
  r = await req('POST', '/auth/app/complete',
    { attemptId, state, idToken: 'fake:sub-daniel', name: 'Madara00', termsAccepted: true });
  ok('tentativa não reutiliza depois do sucesso', r.code === 400);
  r = await req('POST', '/auth/app/exchange',
    { code, state, codeVerifier: 'verificador-de-outro-app' });
  ok('deep link interceptado sem verificador não troca', r.code === 403);
  r = await req('POST', '/auth/app/exchange', { code, state, codeVerifier: p.verifier });
  ok('troca com verificador entrega sessão Google',
    r.code === 200 && !!r.json.token && r.json.account.name === 'Madara00' &&
    r.json.account.kind === 'google');
  const googleToken = r.json.token;
  r = await req('POST', '/auth/app/exchange', { code, state, codeVerifier: p.verifier });
  ok('código é uso único', r.code === 400 && r.json.error === 'app_auth_code_invalid');
  r = await req('GET', '/me', null, googleToken);
  ok('sessão trocada funciona em /me', r.code === 200 && r.json.account.name === 'Madara00');

  /* 2) visitante migra pro Google pelo app (mesmo nome/progresso) */
  r = await req('POST', '/auth/guest', { name: 'VisitanteApp', termsAccepted: true });
  const guestToken = r.json.token;
  p = pkce();
  r = await req('POST', '/auth/app/start',
    { name: 'VisitanteApp', termsAccepted: true, codeChallenge: p.challenge, guestToken });
  const a2 = r.json;
  r = await req('POST', '/auth/app/complete',
    { attemptId: a2.attemptId, state: a2.state, idToken: 'fake:sub-novo', termsAccepted: true });
  const code2 = r.json.code;
  r = await req('POST', '/auth/app/exchange',
    { code: code2, state: a2.state, codeVerifier: p.verifier });
  ok('visitante migra mantendo nome', r.code === 200 && r.json.migrated === true &&
    r.json.account.name === 'VisitanteApp' && r.json.account.kind === 'google');

  /* 3) conflito: Google já tinha conta, visitante escolhe na página */
  r = await req('POST', '/auth/guest', { name: 'OutroVisitante', termsAccepted: true });
  const guest2 = r.json.token;
  p = pkce();
  r = await req('POST', '/auth/app/start',
    { name: 'OutroVisitante', termsAccepted: true, codeChallenge: p.challenge, guestToken: guest2 });
  const a3 = r.json;
  r = await req('POST', '/auth/app/complete',
    { attemptId: a3.attemptId, state: a3.state, idToken: 'fake:sub-daniel', termsAccepted: true });
  ok('conflito devolve 409 sem apagar nada',
    r.code === 409 && r.json.error === 'google_account_exists' &&
    r.json.existing && r.json.existing.name === 'Madara00');
  r = await req('POST', '/auth/app/complete',
    { attemptId: a3.attemptId, state: a3.state, idToken: 'fake:sub-daniel',
      termsAccepted: true, useExisting: true });
  ok('escolha "usar conta Google" conclui', r.code === 200 && !!r.json.code);
  r = await req('POST', '/auth/app/exchange',
    { code: r.json.code, state: a3.state, codeVerifier: p.verifier });
  ok('sessão é da conta Google existente',
    r.code === 200 && r.json.account.name === 'Madara00');

  /* 4) validações do start */
  r = await req('POST', '/auth/app/start', { name: 'X', termsAccepted: false, codeChallenge: sha('v') });
  ok('sem termos recusa', r.code === 400 && r.json.error === 'terms_required');
  r = await req('POST', '/auth/app/start', { name: 'X', termsAccepted: true, codeChallenge: 'curto' });
  ok('challenge inválido recusa', r.code === 400 && r.json.error === 'invalid_code_challenge');

  console.log(`\n${pass} passaram, ${fail} falharam`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERRO', e); process.exit(1); });
