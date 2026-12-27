'use strict';
/* Sem gemas, sem Pix (decisao do Daniel: "volta pro ouro", skin
 * mais cara 5.000): catalogo Pix suspenso e compra de skin no
 * servidor recusada — skin compra com ouro no cliente
 * (150/450/2.000/5.000) ou resgata por codigo. Unitarios de
 * BR Code ficam como regressao do codigo dormente.
 * Rodar: node test-picpay-shop.js */
const http = require('http');
const path = require('path');
const fs = require('fs');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ---- unit: BR Code do copia-e-cola (valor embutido / inválido) ---- */
const picpayUnit = require('./picpay');
const crc16Test = (str) => { let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) { crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++)
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    crc &= 0xFFFF; }
  return crc.toString(16).toUpperCase().padStart(4, '0'); };
const withCrc = (body) => body + '6304' + crc16Test(body + '6304');
const crcOk = (payload) =>
  crc16Test(payload.slice(0, -4)) === payload.slice(-4);
/* exemplo estático do manual do BCB: chave, sem campo 54 */
const STATIC_NO_AMOUNT =
  '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000' +
  '5204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D';
const STATIC_WITH_AMOUNT = withCrc(
  '00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-426655440000' +
  '520400005303986540510.005802BR5913Fulano de Tal6008BRASILIA62070503***');
/* dinâmico: location 26-25, sem 54 (valor vem do payload da URL) */
const DYNAMIC_NO_AMOUNT = withCrc(
  '00020101021226810014br.gov.bcb.pix' +
  '2559qr-code.picpay.com/pix/d4700523-263b-4103-8a4c-ccfe2a80d03d' +
  '5204000053039865802BR5907EMPRESA6003Itu62070503***');
{
  const fixed = picpayUnit.ensurePixAmount(STATIC_NO_AMOUNT, 299);
  ok('estatico sem valor: insere 54042.99 com CRC valido',
    fixed.includes('530398654042.995802BR') && crcOk(fixed) &&
    picpayUnit.pixPayloadKind(fixed) === 'static');
  ok('estatico ja com valor: inalterado',
    picpayUnit.ensurePixAmount(STATIC_WITH_AMOUNT, 299) ===
      STATIC_WITH_AMOUNT);
  ok('dinamico com location: nunca altera (54 seria ignorado)',
    picpayUnit.ensurePixAmount(DYNAMIC_NO_AMOUNT, 299) ===
      DYNAMIC_NO_AMOUNT &&
    picpayUnit.pixPayloadKind(DYNAMIC_NO_AMOUNT) === 'dynamic');
  ok('nao-EMV (token/URL): ensure nao mexe, kind null',
    picpayUnit.ensurePixAmount('token-carteira-123', 299) ===
      'token-carteira-123' &&
    picpayUnit.pixPayloadKind('token-carteira-123') === null);
  const truncated = STATIC_NO_AMOUNT.slice(0, -12);
  ok('truncado/CRC quebrado: kind null',
    picpayUnit.pixPayloadKind(truncated) === null);
  const n1 = picpayUnit.normalizePixQr('token-carteira-123', 'aGVsbG8=', 299);
  ok('copia-e-cola invalido com imagem: texto suprimido, imagem fica',
    n1.qrCode === null && n1.qrCodeBase64 === 'aGVsbG8=');
  const n2 = picpayUnit.normalizePixQr(truncated, null, 299);
  ok('copia-e-cola invalido sem imagem: nada utilizavel',
    n2.qrCode === null && n2.qrCodeBase64 === null);
  const n3 = picpayUnit.normalizePixQr(STATIC_NO_AMOUNT, 'aGVsbG8=', 899);
  ok('estatico corrigido: imagem antiga sem valor sai de cena',
    n3.qrCode.includes('54048.99') && n3.qrCodeBase64 === null);
  const n4 = picpayUnit.normalizePixQr(DYNAMIC_NO_AMOUNT, 'aGVsbG8=', 299);
  ok('dinamico valido: texto e imagem intactos',
    n4.qrCode === DYNAMIC_NO_AMOUNT && n4.qrCodeBase64 === 'aGVsbG8=');
  const TOKEN32 = 'AbC123xYz9QwErTyUiOpAsDfGhJkLzXc'; // 32 chars, nao-EMV
  const e1 = picpayUnit.extractPixQr({ transactions: [
    { paymentType: 'WALLET', wallet: { qrCode: TOKEN32 } },
    { paymentType: 'PIX', pix: { qrCode: TOKEN32,
      payload: DYNAMIC_NO_AMOUNT, qrCodeBase64: 'aGVsbG8=' } }] });
  ok('extract: prefere transacao PIX e campo EMV valido',
    e1.qrCode === DYNAMIC_NO_AMOUNT && e1.qrCodeBase64 === 'aGVsbG8=');
  const e2 = picpayUnit.extractPixQr({ transactions: [
    { paymentType: 'PIX', pix: { qrCode: TOKEN32,
      qrCodeBase64: 'aGVsbG8=' } }] });
  const n5 = picpayUnit.normalizePixQr(e2.qrCode, e2.qrCodeBase64, 299);
  ok('extract+normalize: token 32 chars nao vira copia-e-cola',
    e2.qrCode === TOKEN32 && n5.qrCode === null &&
    n5.qrCodeBase64 === 'aGVsbG8=' && e2.diag.candidateLengths[0] === 32);
}

/* ---- mock PicPay + mock Google tokeninfo ---- */
const picpayCalls = [];
const mock = http.createServer((req, res) => {
  let d = ''; req.on('data', c => d += c);
  req.on('end', () => {
    const body = d ? JSON.parse(d) : {};
    const json = (code, obj) => { res.writeHead(code,
      { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/tokeninfo'))
      return json(200, { aud: 'test-client', sub: 'google-sub-1',
        email: 'jogador@teste.com', name: 'Jogador Teste' });
    picpayCalls.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url === '/oauth2/token') {
      if (body.grant_type !== 'client_credentials' ||
          body.client_id !== 'test-id' || body.client_secret !== 'test-secret')
        return json(401, { error: 'invalid_client' });
      return json(200, { access_token: 'mock-access', expires_in: 300 });
    }
    if (req.url === '/charge/pix') {
      if (req.headers.authorization !== 'Bearer mock-access')
        return json(401, { error: 'unauthorized' });
      return json(201, { id: 'charge-1', chargeStatus: 'PRE_AUTHORIZED',
        merchantChargeId: body.merchantChargeId,
        transactions: [{ paymentType: 'PIX', amount: body.transactions[0].amount,
          transactionStatus: 'PENDING',
          pix: { qrCode: STATIC_NO_AMOUNT, qrCodeBase64: 'aGVsbG8=' } }] });
    }
    return json(404, {});
  });
});

(async () => {
  await new Promise(r => mock.listen(18791, '127.0.0.1', r));
  process.env.PORT = '18790'; process.env.HOST = '127.0.0.1';
  process.env.DATA_FILE = path.join(__dirname, 'data', 'test-picpay-shop.json');
  try { fs.unlinkSync(process.env.DATA_FILE); } catch {}
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  process.env.GOOGLE_TOKENINFO_URL = 'http://127.0.0.1:18791/tokeninfo';
  process.env.PICPAY_API_BASE = 'http://127.0.0.1:18791';
  /* começa SEM credenciais PicPay: loja desligada */
  delete process.env.PICPAY_CLIENT_ID;
  delete process.env.PICPAY_CLIENT_SECRET;
  delete process.env.PICPAY_WEBHOOK_TOKEN;
  const { server } = require('./server');
  await new Promise(r => server.listen(18790, '127.0.0.1', r));
  const req = (method, p, body, token, headers = {}) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: 18790, path: p, method,
      headers: { 'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers } },
      (res) => { let d = ''; res.on('data', c => d += c);
        res.on('end', () => resolve({ code: res.statusCode,
          json: JSON.parse(d || '{}') })); });
    r.end(data);
  });
  const buyer = { name: 'Jogador Teste', email: 'jogador@teste.com',
    document: '529.982.247-25', phone: '(11) 98765-4321' };

  let r = await req('GET', '/shop/gems');
  ok('loja de gemas suspensa no catalogo', r.code === 200 &&
    r.json.enabled === false && r.json.suspended === true &&
    /suspensa/.test(r.json.notice || ''));
  r = await req('GET', '/health');
  ok('health mostra pixShop desligado', r.json.pixShop === false);

  r = await req('POST', '/auth/guest', { name: 'VisitanteGema', termsAccepted: true });
  const guestToken = r.json.token;
  r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx: 4 }, guestToken);
  ok('visitante nao compra skin: 503', r.code === 503 &&
    r.json.error === 'skin_purchase_suspended');

  r = await req('POST', '/auth/google',
    { idToken: 'mock', name: 'JogadorGema', termsAccepted: true });
  const token = r.json.token;
  ok('conta google criada pro teste', !!token && r.json.account.kind === 'google');
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 5000, owned: {}, equipped: {}, unlocked: [] } } }, token);

  /* mesmo com credenciais, compra continua suspensa no codigo */
  process.env.PICPAY_CLIENT_ID = 'test-id';
  process.env.PICPAY_CLIENT_SECRET = 'test-secret';
  process.env.PICPAY_WEBHOOK_TOKEN = 'webhook-test-token';
  r = await req('GET', '/shop/gems', null, token);
  ok('com credenciais: loja continua suspensa', r.json.enabled === false &&
    r.json.suspended === true);
  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems100', buyer, idempotencyKey: 'suspensa-1' }, token);
  ok('pedido de gemas recusado sem cobrar', r.code === 503 &&
    r.json.error === 'pix_shop_suspended' && picpayCalls.length === 0);
  for (const skinIdx of [1, 2, 3, 4]) {
    r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx }, token);
    ok('compra de skin ' + skinIdx + ' recusada', r.code === 503 &&
      r.json.error === 'skin_purchase_suspended');
  }
  r = await req('GET', '/me', null, token);
  ok('nada debitado nem entregue', r.json.progress.profile.gold === 5000 &&
    !((r.json.progress.profile.owned.rafa || []).length) &&
    picpayCalls.length === 0);

  const game = fs.readFileSync(path.join(__dirname, '..', 'game.html'), 'utf8');
  ok('cliente: precos em ouro 150/450/2000/5000',
    game.includes('price:150') && game.includes('price:450') &&
    game.includes('price:2000') && game.includes('price:5000') &&
    game.includes('Lendária · 5.000 de ouro'));
  ok('cliente: loja de ouro sem gemas/Pix',
    game.includes('Comprar e equipar') && game.includes('Dá pra comprar') &&
    !game.includes('id="gemShop"') && !game.includes('id="gemChipMenu"') &&
    !game.includes('GERAR PIX') && !game.includes('gemBalance'));

  console.log(`\n${pass} passaram, ${fail} falharam`);
  server.close(); mock.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
