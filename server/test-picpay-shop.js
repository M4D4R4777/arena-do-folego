'use strict';
/* Teste da loja de gemas PicPay com PicPay MOCKADO (sem conta, sem
 * segredo real, sem rede externa): OAuth client_credentials, cobrança
 * Pix com QR/copia-e-cola, webhook com token creditando 1x só, modo
 * desligado sem credenciais e skin premium por gemas só no Google.
 * Rodar: node test-picpay-shop.js */
const http = require('http');
const path = require('path');
const fs = require('fs');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++;
  console.log((cond ? 'PASS' : 'FAIL'), name, extra); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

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
          pix: { qrCode: '000201copia-e-cola-mock', qrCodeBase64: 'aGVsbG8=' } }] });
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
  ok('catalogo com 3 pacotes placeholder', r.code === 200 &&
    r.json.packages.length === 3 && r.json.packages[0].gems === 100 &&
    r.json.packages[0].amountCents === 499 &&
    r.json.packages[2].amountCents === 3999);
  ok('sem credenciais: loja desligada com aviso', r.json.enabled === false &&
    /não ligada/.test(r.json.notice || ''));
  r = await req('GET', '/health');
  ok('health mostra pixShop desligado', r.json.pixShop === false);

  r = await req('POST', '/auth/guest', { name: 'VisitanteGema', termsAccepted: true });
  const guestToken = r.json.token;
  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems100', buyer, idempotencyKey: 'tentativa-1' }, guestToken);
  ok('visitante nao compra gemas', r.code === 403 &&
    r.json.error === 'google_login_required_to_buy');
  r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx: 4 }, guestToken);
  ok('visitante nao compra skin premium', r.code === 403);

  r = await req('POST', '/auth/google',
    { idToken: 'mock', name: 'JogadorGema', termsAccepted: true });
  const token = r.json.token;
  ok('conta google criada pro teste', !!token && r.json.account.kind === 'google');
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 350, owned: {}, equipped: {}, unlocked: [] } } }, token);

  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems100', buyer, idempotencyKey: 'tentativa-1' }, token);
  ok('google sem credenciais PicPay: 501 sem cobrar', r.code === 501 &&
    r.json.error === 'pix_not_configured' && picpayCalls.length === 0);

  /* liga o PicPay (credenciais de teste, só no ambiente do processo) */
  process.env.PICPAY_CLIENT_ID = 'test-id';
  process.env.PICPAY_CLIENT_SECRET = 'test-secret';
  process.env.PICPAY_WEBHOOK_TOKEN = 'webhook-test-token';
  r = await req('GET', '/shop/gems', null, token);
  ok('com credenciais: loja ligada, saldo 0', r.json.enabled === true &&
    r.json.balance === 0 && r.json.canBuy === true);

  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems550', buyer: { ...buyer, document: '111.111.111-11' },
      idempotencyKey: 'compra-1' }, token);
  ok('CPF invalido recusado antes do PicPay', r.code === 400 &&
    r.json.error === 'invalid_buyer_document' && picpayCalls.length === 0);

  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems550', buyer, idempotencyKey: 'compra-1' }, token);
  const order = r.json.order;
  ok('cobrança criada com QR e copia-e-cola', r.code === 201 &&
    order.status === 'pending' && order.gems === 550 &&
    order.amountCents === 1999 && !!order.qrCode && !!order.qrCodeBase64);
  const oauth = picpayCalls.find(c => c.url === '/oauth2/token');
  const charge = picpayCalls.find(c => c.url === '/charge/pix');
  ok('OAuth client_credentials no servidor', !!oauth &&
    oauth.body.grant_type === 'client_credentials');
  ok('cobrança GATEWAY Pix com dados do comprador', !!charge &&
    charge.body.paymentSource === 'GATEWAY' &&
    charge.body.transactions[0].paymentType === 'PIX' &&
    charge.body.transactions[0].amount === 1999 &&
    charge.body.customer.document === '52998224725' &&
    charge.body.customer.phone.areaCode === '11');
  const merchantChargeId = charge.body.merchantChargeId;

  r = await req('POST', '/shop/gems/order',
    { packageId: 'gems550', buyer, idempotencyKey: 'compra-1' }, token);
  ok('retry com mesma chave nao gera outra cobrança', r.code === 200 &&
    r.json.duplicated === true && r.json.order.orderId === order.orderId &&
    picpayCalls.filter(c => c.url === '/charge/pix').length === 1);

  r = await req('GET', '/shop/gems/order/' + order.orderId, null, token);
  ok('status pendente consultavel', r.json.order.status === 'pending');
  r = await req('GET', '/shop/gems/order/' + order.orderId, null, guestToken);
  ok('pedido de outro nao vaza', r.code === 404);

  const hook = (headers, body) => req('POST', '/webhooks/picpay', body, null, headers);
  const paidBody = { data: { status: 'PAID', merchantChargeId, id: 'charge-1',
    amount: 1999, transactions: [{ paymentType: 'PIX', amount: 1999,
      pix: { endToEndId: 'E123' } }] } };
  r = await hook({ Authorization: 'token-errado' }, paidBody);
  ok('webhook com token errado recusado', r.code === 401);
  r = await req('GET', '/shop/gems', null, token);
  ok('token errado nao creditou', r.json.balance === 0);
  r = await hook({ Authorization: 'webhook-test-token' },
    { data: { ...paidBody.data, amount: 1 } });
  ok('webhook com valor divergente nao credita', r.code === 400);
  r = await hook({ Authorization: 'webhook-test-token' },
    { data: { status: 'PRE_AUTHORIZED', merchantChargeId } });
  ok('webhook nao-pago ignorado', r.code === 200 && r.json.ignored === 'PRE_AUTHORIZED');
  r = await hook({ Authorization: 'webhook-test-token' }, paidBody);
  ok('webhook PAID credita 550', r.code === 200 && r.json.gems === 550 &&
    r.json.duplicated === false);
  r = await hook({ Authorization: 'webhook-test-token' }, paidBody);
  ok('webhook repetido credita 1x so', r.code === 200 &&
    r.json.duplicated === true && r.json.gems === 550);
  r = await req('GET', '/shop/gems/order/' + order.orderId, null, token);
  ok('pedido pago, saldo 550, QR some', r.json.order.status === 'paid' &&
    r.json.order.balance === 550 && r.json.order.qrCode === null);

  /* skin premium: Lendária 600 > 550 recusa; Épica 300 compra e entrega */
  r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx: 4 }, token);
  ok('sem gemas pra lendaria: 402', r.code === 402 &&
    r.json.error === 'insufficient_gems' && r.json.priceGems === 600);
  r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx: 3 }, token);
  ok('epica comprada com gemas e entregue', r.code === 200 &&
    r.json.gems === 250 &&
    r.json.progress.profile.owned.rafa.includes(3) &&
    r.json.progress.profile.equipped.rafa === 3);
  r = await req('POST', '/shop/skin', { charId: 'rafa', skinIdx: 3 }, token);
  ok('comprar de novo nao cobra', r.code === 200 && r.json.alreadyOwned === true &&
    r.json.gems === 250);
  /* sync velho do aparelho nao apaga a skin comprada */
  await req('PUT', '/me/progress',
    { progress: { profile: { gold: 999, owned: {}, equipped: {}, unlocked: [] } } }, token);
  r = await req('GET', '/me', null, token);
  ok('sync antigo nao apaga skin premium', r.json.gems === 250 &&
    r.json.progress.profile.owned.rafa.includes(3));

  console.log(`\n${pass} passaram, ${fail} falharam`);
  server.close(); mock.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
