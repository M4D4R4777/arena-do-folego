'use strict';
/* Loja de gemas via PicPay (API Pix / Checkout transparente).
 *
 * Credenciais SOMENTE por variáveis de ambiente do servidor:
 *   PICPAY_CLIENT_ID, PICPAY_CLIENT_SECRET, PICPAY_WEBHOOK_TOKEN
 * Sem as três, a loja fica DESLIGADA (catálogo visível, compra recusada
 * com aviso) — nenhum segredo mora no cliente nem no código.
 * Opcionais: PICPAY_API_BASE (homologação/teste),
 *            GEM_PACKAGES_JSON (pacotes configuráveis sem mexer no código).
 *
 * Fluxo: OAuth2 client_credentials (token de ~5 min, cacheado) ->
 * POST /charge/pix (paymentSource GATEWAY) -> QR + copia-e-cola ->
 * webhook com token no header Authorization confirma o pagamento.
 * Dados do comprador (nome/e-mail/CPF/telefone) são exigência da API
 * do PicPay: passam pelo servidor direto pra cobrança e NÃO são
 * gravados nem logados aqui. */
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_PACKAGES = [
  { id: 'gems100', gems: 100, amountCents: 499, label: '100 gemas' },
  { id: 'gems550', gems: 550, amountCents: 1999, label: '550 gemas', badge: 'Popular' },
  { id: 'gems1200', gems: 1200, amountCents: 3999, label: '1.200 gemas', badge: 'Melhor valor' },
];

function loadPackages() {
  const raw = process.env.GEM_PACKAGES_JSON;
  if (!raw) return DEFAULT_PACKAGES;
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list) || !list.length) return DEFAULT_PACKAGES;
    const clean = list.filter(p => p && typeof p.id === 'string' &&
      Number.isInteger(p.gems) && p.gems > 0 &&
      Number.isInteger(p.amountCents) && p.amountCents > 0)
      .map(p => ({ id: p.id.slice(0, 40), gems: p.gems,
        amountCents: p.amountCents,
        label: String(p.label || (p.gems + ' gemas')).slice(0, 40),
        badge: p.badge ? String(p.badge).slice(0, 24) : undefined }));
    return clean.length ? clean : DEFAULT_PACKAGES;
  } catch { return DEFAULT_PACKAGES; }
}
const PACKAGES = loadPackages();
const packageById = (id) => PACKAGES.find(p => p.id === id) || null;

const cfg = () => ({
  clientId: process.env.PICPAY_CLIENT_ID || '',
  clientSecret: process.env.PICPAY_CLIENT_SECRET || '',
  webhookToken: process.env.PICPAY_WEBHOOK_TOKEN || '',
  base: (process.env.PICPAY_API_BASE || 'https://ecommerce-api.svcp.picpay.com')
    .replace(/\/+$/, ''),
});
const enabled = () => { const c = cfg(); return !!(c.clientId && c.clientSecret && c.webhookToken); };

/* ---- validação dos dados que o PicPay exige do comprador ---- */
function validCpf(digits) {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  for (const len of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(digits[i]) * (len + 1 - i);
    const check = (sum * 10) % 11 % 10;
    if (check !== Number(digits[len])) return false;
  }
  return true;
}
function validateBuyer(b) {
  if (!b || typeof b !== 'object') return { error: 'buyer_required' };
  const name = String(b.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 80 || !/^[\p{L} &.'-]+$/u.test(name) ||
      name.split(' ').length < 2)
    return { error: 'invalid_buyer_name', hint: 'nome completo do pagador' };
  const email = String(b.email || '').trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 120)
    return { error: 'invalid_buyer_email' };
  const document = String(b.document || '').replace(/\D/g, '');
  if (!validCpf(document))
    return { error: 'invalid_buyer_document', hint: 'CPF válido do pagador (só números)' };
  let phone = String(b.phone || '').replace(/\D/g, '');
  if (phone.startsWith('55') && phone.length >= 12) phone = phone.slice(2);
  if (!/^\d{10,11}$/.test(phone))
    return { error: 'invalid_buyer_phone', hint: 'celular com DDD' };
  return { buyer: { name, email, document,
    areaCode: phone.slice(0, 2), number: phone.slice(2) } };
}

/* ---- HTTP mínimo (sem dependências), base configurável p/ mock ---- */
function requestJson(method, urlStr, headers, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const data = payload ? JSON.stringify(payload) : null;
    const req = lib.request({
      method, hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, timeout: 15000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let d = ''; res.on('data', c => { d += c; if (d.length > 500000) req.destroy(); });
      res.on('end', () => {
        let json = null; try { json = JSON.parse(d || 'null'); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('picpay_timeout')));
    req.on('error', reject);
    req.end(data || undefined);
  });
}

let tokenCache = { value: null, exp: 0 };
async function accessToken() {
  const c = cfg();
  if (tokenCache.value && Date.now() < tokenCache.exp) return tokenCache.value;
  const r = await requestJson('POST', c.base + '/oauth2/token', {}, {
    grant_type: 'client_credentials',
    client_id: c.clientId, client_secret: c.clientSecret,
  });
  const tok = r.json && (r.json.access_token || r.json.accessToken);
  if (r.status < 200 || r.status >= 300 || !tok)
    throw new Error('picpay_auth_failed_' + r.status);
  const ttl = Number(r.json.expires_in) || 300; // PicPay: ~5 min
  tokenCache = { value: tok, exp: Date.now() + Math.max(30, ttl - 30) * 1000 };
  return tok;
}

/* Cria a cobrança Pix. Devolve QR (imagem base64 quando o PicPay manda)
 * + copia-e-cola. merchantChargeId é o nosso identificador único da
 * cobrança (volta no webhook). */
async function createPixCharge({ merchantChargeId, amountCents, buyer, description }) {
  const c = cfg();
  const tok = await accessToken();
  const body = {
    paymentSource: 'GATEWAY',
    merchantChargeId,
    customer: {
      name: buyer.name, email: buyer.email,
      documentType: 'CPF', document: buyer.document,
      phone: { countryCode: '55', areaCode: buyer.areaCode,
        number: buyer.number, type: 'MOBILE' },
    },
    transactions: [{
      paymentType: 'PIX', amount: amountCents,
      softDescriptor: String(description || 'Arena do Folego gemas').slice(0, 22),
      pix: { expiration: 900 },
    }],
  };
  const r = await requestJson('POST', c.base + '/charge/pix',
    { Authorization: 'Bearer ' + tok }, body);
  if (r.status < 200 || r.status >= 300 || !r.json)
    throw new Error('picpay_charge_failed_' + r.status);
  const j = r.json;
  const tx = (Array.isArray(j.transactions) && j.transactions[0]) || {};
  const pix = tx.pix || j.pix || {};
  const qrCode = pix.qrCode || pix.qr_code || j.qrCode || null;         // copia-e-cola
  const qrCodeBase64 = pix.qrCodeBase64 || pix.qr_code_base64 ||
    j.qrCodeBase64 || null;                                             // imagem do QR
  if (!qrCode && !qrCodeBase64) throw new Error('picpay_charge_no_qr');
  return {
    providerTxId: j.id || tx.transactionId || tx.id || null,
    status: j.chargeStatus || tx.transactionStatus || 'PENDING',
    qrCode, qrCodeBase64, expiresInSec: 900,
  };
}

/* Webhook: o PicPay manda o token configurado no painel no header
 * Authorization. Comparação em tempo constante; sem token configurado
 * no servidor, webhook nenhum é aceito. */
function validWebhookToken(headerValue) {
  const expected = cfg().webhookToken;
  if (!expected || !headerValue) return false;
  const got = String(headerValue).replace(/^Bearer\s+/i, '').trim();
  const a = Buffer.from(got), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/* Normaliza o corpo do webhook (formatos data.* do PicPay). */
function parseWebhook(body) {
  const d = (body && (body.data || body)) || {};
  const tx = (Array.isArray(d.transactions) && d.transactions[0]) || {};
  const pix = tx.pix || {};
  return {
    status: String(d.status || d.chargeStatus || tx.transactionStatus || '')
      .toUpperCase(),
    merchantChargeId: d.merchantChargeId || body.merchantChargeId || null,
    providerTxId: d.id || tx.transactionId || tx.id || null,
    endToEndId: pix.endToEndId || null,
    amountCents: Number.isInteger(d.amount) ? d.amount
      : (Number.isInteger(tx.amount) ? tx.amount : null),
  };
}

module.exports = { PACKAGES, packageById, enabled, validateBuyer, validCpf,
  createPixCharge, validWebhookToken, parseWebhook,
  _resetTokenCache: () => { tokenCache = { value: null, exp: 0 }; } };
