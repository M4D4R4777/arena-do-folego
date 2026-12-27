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
  { id: 'gems100', gems: 100, amountCents: 299, label: '100 gemas' },
  { id: 'gems350', gems: 350, amountCents: 899, label: '350 gemas', badge: 'Popular' },
  { id: 'gems800', gems: 800, amountCents: 1799, label: '800 gemas', badge: 'Melhor valor' },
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
/* Daniel removeu gemas/compra: loja Pix suspensa no codigo,
 * independente de variavel de ambiente. */
const suspended = () => true;
const enabled = () => { const c = cfg(); return !suspended() && !!(c.clientId && c.clientSecret && c.webhookToken); };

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

/* ---- BR Code (EMV) do copia-e-cola: valor embutido com segurança ----
 * O PicPay devolve pix.qrCode como payload BR Code. Dois casos:
 *  - DINÂMICO: campo 26-25 traz a URL "location" do PSP; o valor mora
 *    no payload JSON (JWS) que o banco busca nessa URL. O Manual de
 *    Padrões para Iniciação do Pix (§2.7) manda NÃO preencher o campo
 *    54 no QR dinâmico e ignorá-lo se preenchido — então payload
 *    dinâmico NUNCA é alterado aqui.
 *  - ESTÁTICO: campo 26-01 traz a chave Pix e o valor vai no campo 54
 *    (ex.: "54042.99"). Se o PicPay devolver estático sem 54, o banco
 *    pede pro pagador digitar o valor; nesse caso (e só nesse)
 *    inserimos o 54 na posição TLV correta e recalculamos o CRC16
 *    (campo 63). Payload já com valor volta intacto.
 *  - INVÁLIDO: se qrCode não for BR Code íntegro (token/URL de
 *    carteira, truncado, CRC quebrado), ele NÃO é copia-e-cola: o
 *    banco recusa como "chave inválida". Nesse caso o texto é
 *    suprimido e sobra só a imagem qrCodeBase64 pra escanear; sem
 *    imagem utilizável, a cobrança é recusada aqui (nada de exibir
 *    código que o banco não aceita). Decodificar a imagem no
 *    servidor exigiria lib de QR — fica como alternativa futura. */
function crc16Ccitt(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++)
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
    crc &= 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
/* Parse TLV estrito: devolve [{id, value, start, end}] ou null. */
function parseTlv(str) {
  const fields = [];
  let i = 0;
  while (i < str.length) {
    if (i + 4 > str.length) return null;
    const id = str.slice(i, i + 2), lenStr = str.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(lenStr)) return null;
    const len = Number(lenStr);
    if (i + 4 + len > str.length) return null;
    fields.push({ id, value: str.slice(i + 4, i + 4 + len),
      start: i, end: i + 4 + len });
    i += 4 + len;
  }
  return fields.length ? fields : null;
}
function ensurePixAmount(qrCode, amountCents) {
  if (typeof qrCode !== 'string' || !qrCode.startsWith('000201') ||
      !Number.isInteger(amountCents) || amountCents <= 0)
    return qrCode;
  const fields = parseTlv(qrCode);
  if (!fields) return qrCode;
  const crcField = fields[fields.length - 1];
  if (crcField.id !== '63' || crcField.value.length !== 4) return qrCode;
  /* CRC válido é pré-condição: payload adulterado/quebrado não se mexe */
  if (crc16Ccitt(qrCode.slice(0, crcField.start) + '6304') !==
      crcField.value.toUpperCase())
    return qrCode;
  if (fields.some(f => f.id === '54')) return qrCode; // já tem valor
  /* acha o template Pix (26–51, GUI br.gov.bcb.pix) */
  let isDynamic = false, isStatic = false;
  for (const f of fields) {
    const n = Number(f.id);
    if (n < 26 || n > 51) continue;
    const subs = parseTlv(f.value);
    if (!subs) continue;
    const gui = subs.find(s => s.id === '00');
    if (!gui || gui.value.toLowerCase() !== 'br.gov.bcb.pix') continue;
    if (subs.some(s => s.id === '25')) isDynamic = true;  // location
    if (subs.some(s => s.id === '01')) isStatic = true;   // chave
  }
  if (isDynamic || !isStatic) return qrCode;
  const amount = (amountCents / 100).toFixed(2);
  const tlv54 = '54' + String(amount.length).padStart(2, '0') + amount;
  /* insere mantendo a ordem crescente de IDs, antes do CRC */
  const before = fields.find(f => f.id !== '63' && Number(f.id) > 54);
  const cut = before ? before.start : crcField.start;
  const body = qrCode.slice(0, cut) + tlv54 +
    qrCode.slice(cut, crcField.start) + '6304';
  return body + crc16Ccitt(body);
}
/* Classifica o payload: 'dynamic' (location 26-25), 'static' (chave
 * 26-01) ou null (não é BR Code Pix íntegro). */
function pixPayloadKind(qrCode) {
  if (typeof qrCode !== 'string' || !qrCode.startsWith('000201'))
    return null;
  const fields = parseTlv(qrCode);
  if (!fields) return null;
  const crcField = fields[fields.length - 1];
  if (crcField.id !== '63' || crcField.value.length !== 4 ||
      crc16Ccitt(qrCode.slice(0, crcField.start) + '6304') !==
        crcField.value.toUpperCase())
    return null;
  let kind = null;
  for (const f of fields) {
    const n = Number(f.id);
    if (n < 26 || n > 51) continue;
    const subs = parseTlv(f.value);
    if (!subs) continue;
    const gui = subs.find(x => x.id === '00');
    if (!gui || gui.value.toLowerCase() !== 'br.gov.bcb.pix') continue;
    if (subs.some(x => x.id === '25')) return 'dynamic';
    if (subs.some(x => x.id === '01')) kind = 'static';
  }
  return kind;
}
/* Decide o que pode ser exibido ao jogador. */
function normalizePixQr(qrCode, qrCodeBase64, amountCents) {
  const kind = pixPayloadKind(qrCode);
  if (!kind)
    return { qrCode: null, qrCodeBase64: qrCodeBase64 || null, kind: null };
  const fixed = ensurePixAmount(qrCode, amountCents);
  if (fixed !== qrCode)
    /* copia-e-cola ganhou o valor; a imagem antiga (sem valor)
     * divergiria dele, então ela sai de cena */
    return { qrCode: fixed, qrCodeBase64: null, kind };
  return { qrCode, qrCodeBase64: qrCodeBase64 || null, kind };
}

/* Extrai QR da resposta sem confiar cegamente num campo: a doc só
 * documenta transactions[].pix.qrCode/qrCodeBase64/endToEndId, e o
 * exemplo oficial traz pix.qrCode como BR Code dinâmico. Na prática
 * já vimos qrCode vir como token curto de carteira (32 chars, não
 * EMV). Então: prefere a transação paymentType PIX e, entre os
 * campos plausíveis, o primeiro que for BR Code Pix íntegro. */
function extractPixQr(j) {
  const root = (j && j.data && typeof j.data === 'object') ? j.data : (j || {});
  const txs = Array.isArray(root.transactions) ? root.transactions : [];
  const tx = txs.find(t => t && String(t.paymentType).toUpperCase() === 'PIX') ||
    txs[0] || {};
  const pix = tx.pix || root.pix || {};
  const candidates = [pix.qrCode, pix.payload, pix.emvCode, pix.copyPaste,
    pix.copiaECola, pix.qr_code, root.qrCode, root.payload, root.emvCode]
    .filter(v => typeof v === 'string' && v);
  const qrCode = candidates.find(v => pixPayloadKind(v)) ||
    candidates[0] || null;
  const qrCodeBase64 = pix.qrCodeBase64 || pix.qr_code_base64 ||
    root.qrCodeBase64 || null;
  return { qrCode, qrCodeBase64, tx,
    diag: { paymentType: tx.paymentType || null,
      pixKeys: Object.keys(pix),
      candidateLengths: candidates.map(v => v.length),
      hasBase64: !!qrCodeBase64 } };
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
  const extracted = extractPixQr(j);
  const tx = extracted.tx;
  const { qrCode, qrCodeBase64, kind } = normalizePixQr(
    extracted.qrCode, extracted.qrCodeBase64, amountCents);
  if (!kind)
    /* diagnóstico sem valores: só nomes de campo e tamanhos */
    console.error('[shop] PicPay devolveu qrCode nao-EMV', extracted.diag);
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

module.exports = { PACKAGES, packageById, enabled, suspended, validateBuyer, validCpf,
  createPixCharge, validWebhookToken, parseWebhook,
  ensurePixAmount, pixPayloadKind, normalizePixQr, extractPixQr,
  _crc16Ccitt: crc16Ccitt,
  _resetTokenCache: () => { tokenCache = { value: null, exp: 0 }; } };
