'use strict';
/* Contas/progresso/amigos/gemas do Arena do Fôlego.
 *
 * Dois backends, MESMA interface síncrona pro server.js:
 *  - DATABASE_URL presente  -> Postgres persistente (Neon/Supabase/Render PG).
 *    Cache em memória carregado na subida + write-through assíncrono
 *    serializado (fila). Redeploy/restart do Render NÃO apaga nada.
 *  - sem DATABASE_URL       -> JSON em disco, escrita atômica (tmp+rename).
 *    Bom pra dev/teste; no Render free o arquivo some a cada redeploy.
 *
 * Tokens nunca em claro: guardamos só sha256(token).
 * Gemas: saldo na conta + gem_ledger (extrato) + pix_transactions com
 * idempotência (idempotency_key e provider_tx_id únicos) — webhook do
 * Pix repetido credita UMA vez só. */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'accounts.json');
const TERMS_VERSION = process.env.TERMS_VERSION || '1.0';
const NAME_RE = /^[A-Za-zÀ-ÖØ-öø-ÿ0-9_.-]{3,20}$/;
const RESERVED = new Set(['admin','moderador','suporte','arena','sistema','daniel','bambu']);

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('hex');
const newId = (p) => p + crypto.randomBytes(8).toString('hex');
const normName = (n) => String(n || '').trim().toLowerCase();

let db = { accounts: {}, names: {}, google: {}, pix: {}, pixByKey: {}, pixByProviderTx: {}, pixByMerchant: {}, redeemCodes: {}, ledger: [] };
let backend = 'json';
let pool = null;
let writeChain = Promise.resolve();
const dirtyAccounts = new Set();

/* ---------------- JSON fallback ---------------- */
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  db = { ...db, ...raw };
  for (const t of Object.values(db.pix || {})) indexPix(t);
} catch {}
let saveTimer = null;
function saveJson() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushJson, 50);
}
function flushJson() {
  clearTimeout(saveTimer);
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  const { pixByKey, pixByProviderTx, pixByMerchant, ...persist } = db; // redeemCodes: só HASH, nunca o código
  fs.writeFileSync(tmp, JSON.stringify(persist));
  fs.renameSync(tmp, DATA_FILE); // atômico no mesmo filesystem
}

/* ---------------- Postgres ---------------- */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_norm TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'guest',
  google_sub TEXT UNIQUE,
  token_hash TEXT NOT NULL,
  terms_version TEXT,
  terms_accepted_at BIGINT,
  created_at BIGINT NOT NULL,
  gems INTEGER NOT NULL DEFAULT 0,
  progress JSONB,
  progress_updated_at BIGINT,
  friends JSONB NOT NULL DEFAULT '[]'::jsonb,
  friend_requests_in JSONB NOT NULL DEFAULT '[]'::jsonb,
  friend_requests_out JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS accounts_token_hash_idx ON accounts(token_hash);
CREATE TABLE IF NOT EXISTS pix_transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  provider TEXT,
  provider_tx_id TEXT UNIQUE,
  amount_cents INTEGER NOT NULL,
  gems INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at BIGINT NOT NULL,
  paid_at BIGINT,
  raw JSONB
);
CREATE INDEX IF NOT EXISTS pix_account_idx ON pix_transactions(account_id);
CREATE TABLE IF NOT EXISTS gem_ledger (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref TEXT UNIQUE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS gem_ledger_account_idx ON gem_ledger(account_id);
CREATE TABLE IF NOT EXISTS redeem_codes (
  code_hash TEXT PRIMARY KEY,
  reward_type TEXT NOT NULL,
  char_id TEXT,
  skin_idx INTEGER,
  gems INTEGER,
  note TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  redeemed_by TEXT REFERENCES accounts(id),
  redeemed_at BIGINT
);
`;

function rowToAccount(r) {
  return { id: r.id, name: r.name, kind: r.kind, googleSub: r.google_sub || null,
    tokenHash: r.token_hash, termsVersion: r.terms_version,
    termsAcceptedAt: r.terms_accepted_at ? Number(r.terms_accepted_at) : null,
    createdAt: Number(r.created_at), gems: r.gems | 0,
    progress: r.progress || null,
    progressUpdatedAt: r.progress_updated_at ? Number(r.progress_updated_at) : null,
    friends: r.friends || [], friendRequestsIn: r.friend_requests_in || [],
    friendRequestsOut: r.friend_requests_out || [] };
}
function indexAccount(a) {
  db.accounts[a.id] = a;
  db.names[normName(a.name)] = a.id;
  if (a.googleSub) db.google[a.googleSub] = a.id;
}
function indexPix(t) {
  db.pix[t.id] = t;
  if (t.idempotencyKey) db.pixByKey[t.idempotencyKey] = t.id;
  if (t.providerTxId) db.pixByProviderTx[t.providerTxId] = t.id;
  if (t.merchantChargeId) db.pixByMerchant[t.merchantChargeId] = t.id;
}

async function initPostgres(p) {
  pool = p;
  await pool.query(SCHEMA_SQL); // migração automática na subida (idempotente)
  const accs = await pool.query('SELECT * FROM accounts');
  db = { accounts: {}, names: {}, google: {}, pix: {}, pixByKey: {}, pixByProviderTx: {}, pixByMerchant: {}, redeemCodes: {}, ledger: [] };
  for (const r of accs.rows) indexAccount(rowToAccount(r));
  const pix = await pool.query('SELECT * FROM pix_transactions');
  for (const r of pix.rows) indexPix({ id: r.id, accountId: r.account_id,
    idempotencyKey: r.idempotency_key, provider: r.provider,
    providerTxId: r.provider_tx_id, amountCents: r.amount_cents, gems: r.gems,
    status: r.status, createdAt: Number(r.created_at),
    paidAt: r.paid_at ? Number(r.paid_at) : null,
    ...((r.raw && typeof r.raw === 'object') ? r.raw : {}) });
  const codes = await pool.query('SELECT * FROM redeem_codes');
  for (const r of codes.rows) db.redeemCodes[r.code_hash] = {
    hash: r.code_hash, rewardType: r.reward_type, charId: r.char_id,
    skinIdx: r.skin_idx, gems: r.gems, note: r.note,
    createdAt: Number(r.created_at),
    expiresAt: r.expires_at ? Number(r.expires_at) : null,
    redeemedBy: r.redeemed_by, redeemedAt: r.redeemed_at ? Number(r.redeemed_at) : null };
  const led = await pool.query(
    'SELECT * FROM gem_ledger ORDER BY created_at DESC LIMIT 5000');
  db.ledger = led.rows.map(r => ({ id: r.id, accountId: r.account_id,
    delta: r.delta, reason: r.reason, ref: r.ref,
    createdAt: Number(r.created_at) })).reverse();
  backend = 'postgres';
  console.log(`[store] Postgres conectado: ${accs.rows.length} contas, ${pix.rows.length} transações Pix, ${codes.rows.length} códigos de resgate`);
}

function pgUpsertAccount(a) {
  return pool.query(
    `INSERT INTO accounts (id,name,name_norm,kind,google_sub,token_hash,terms_version,
       terms_accepted_at,created_at,gems,progress,progress_updated_at,friends,
       friend_requests_in,friend_requests_out)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, name_norm=EXCLUDED.name_norm,
       kind=EXCLUDED.kind, google_sub=EXCLUDED.google_sub, token_hash=EXCLUDED.token_hash,
       terms_version=EXCLUDED.terms_version, terms_accepted_at=EXCLUDED.terms_accepted_at,
       gems=EXCLUDED.gems, progress=EXCLUDED.progress,
       progress_updated_at=EXCLUDED.progress_updated_at, friends=EXCLUDED.friends,
       friend_requests_in=EXCLUDED.friend_requests_in,
       friend_requests_out=EXCLUDED.friend_requests_out`,
    [a.id, a.name, normName(a.name), a.kind, a.googleSub || null, a.tokenHash,
     a.termsVersion, a.termsAcceptedAt, a.createdAt, a.gems | 0,
     a.progress ? JSON.stringify(a.progress) : null, a.progressUpdatedAt || null,
     JSON.stringify(a.friends || []), JSON.stringify(a.friendRequestsIn || []),
     JSON.stringify(a.friendRequestsOut || [])]);
}
function pgUpsertPix(t) {
  return pool.query(
    `INSERT INTO pix_transactions (id,account_id,idempotency_key,provider,provider_tx_id,
       amount_cents,gems,status,created_at,paid_at,raw)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (id) DO UPDATE SET provider_tx_id=EXCLUDED.provider_tx_id,
       status=EXCLUDED.status, paid_at=EXCLUDED.paid_at, raw=EXCLUDED.raw`,
    [t.id, t.accountId, t.idempotencyKey, t.provider || null, t.providerTxId || null,
     t.amountCents, t.gems, t.status, t.createdAt, t.paidAt || null,
     JSON.stringify({ packageId: t.packageId || null,
       merchantChargeId: t.merchantChargeId || null,
       qrCode: t.qrCode || null, qrCodeBase64: t.qrCodeBase64 || null,
       expiresAt: t.expiresAt || null })]);
}
function pgLedger(accountId, delta, reason, ref) {
  return pool.query(
    `INSERT INTO gem_ledger (id,account_id,delta,reason,ref,created_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING`,
    [newId('led_'), accountId, delta, reason, ref || null, Date.now()]);
}
function pgUpsertRedeem(c) {
  return pool.query(
    `INSERT INTO redeem_codes (code_hash,reward_type,char_id,skin_idx,gems,note,
       created_at,expires_at,redeemed_by,redeemed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (code_hash) DO UPDATE SET redeemed_by=EXCLUDED.redeemed_by,
       redeemed_at=EXCLUDED.redeemed_at`,
    [c.hash, c.rewardType, c.charId || null, c.skinIdx ?? null, c.gems ?? null,
     c.note || null, c.createdAt, c.expiresAt || null,
     c.redeemedBy || null, c.redeemedAt || null]);
}
/* Extrato (ledger): registra em memória/JSON e no Postgres. ref único
 * evita lançamento duplicado do mesmo evento. */
function recordLedger(accountId, delta, reason, ref) {
  if (ref && db.ledger.some(e => e.ref === ref)) return;
  db.ledger.push({ id: newId('led_'), accountId, delta, reason,
    ref: ref || null, createdAt: Date.now() });
  if (db.ledger.length > 10000) db.ledger = db.ledger.slice(-10000);
  if (backend === 'postgres') enqueue(() => pgLedger(accountId, delta, reason, ref));
  else saveJson();
}
function ledgerOf(accountId, limit = 50) {
  return db.ledger.filter(e => e.accountId === accountId)
    .slice(-Math.min(200, Math.max(1, limit))).reverse();
}
/* Fila serializada: escrita nunca se atropela; erro loga e marca dirty
   pra tentar de novo no próximo save/flush. */
function enqueue(fn, dirtyId) {
  writeChain = writeChain.then(fn).catch((e) => {
    console.error('[store] erro de escrita Postgres:', e.message);
    if (dirtyId) dirtyAccounts.add(dirtyId);
  });
  return writeChain;
}
function persistAccount(a) {
  if (backend !== 'postgres') return saveJson();
  dirtyAccounts.delete(a.id);
  enqueue(() => pgUpsertAccount(a), a.id);
}
function persistPix(t) {
  if (backend !== 'postgres') return saveJson();
  enqueue(() => pgUpsertPix(t));
}
function save() { // compat: persiste tudo que estiver em memória (barato: só dirty no PG)
  if (backend !== 'postgres') return saveJson();
  for (const id of [...dirtyAccounts]) if (db.accounts[id]) persistAccount(db.accounts[id]);
}
async function flush() { // testes/shutdown: espera a fila drenar
  if (backend !== 'postgres') { flushJson(); return; }
  save();
  await writeChain;
}

const ready = (async () => {
  const url = process.env.DATABASE_URL;
  if (!url) { console.log('[store] sem DATABASE_URL: usando JSON local (dev/teste)'); return backend; }
  const { Pool } = require('pg'); // só carrega se for usar
  const needSsl = /sslmode=require/.test(url) || /neon\.tech|supabase\.co|render\.com/.test(url);
  const p = new Pool({ connectionString: url, max: 5,
    ssl: process.env.PGSSL === 'disable' ? false
       : needSsl ? { rejectUnauthorized: false } : undefined });
  await initPostgres(p);
  return backend;
})().catch((e) => { console.error('[store] FALHA ao conectar Postgres:', e.message); throw e; });

/* ---------------- contas ---------------- */
function validateName(name) {
  const n = String(name || '').trim();
  if (!NAME_RE.test(n)) return { error: 'invalid_name', hint: '3-20 letras/números, _ . -' };
  if (RESERVED.has(normName(n))) return { error: 'name_reserved' };
  return { name: n };
}
function publicAccount(a) {
  return { accountId: a.id, name: a.name, kind: a.kind, termsVersion: a.termsVersion,
    termsAcceptedAt: a.termsAcceptedAt, createdAt: a.createdAt, hasProgress: !!a.progress,
    gems: a.gems | 0 };
}
function createAccount({ name, kind = 'guest', googleSub = null, termsAccepted }) {
  if (!termsAccepted) return { error: 'terms_required', termsVersion: TERMS_VERSION };
  const v = validateName(name);
  if (v.error) return v;
  if (db.names[normName(v.name)]) return { error: 'name_taken' };
  const token = newToken();
  const a = { id: newId('acc_'), name: v.name, kind, googleSub,
    tokenHash: sha(token), termsVersion: TERMS_VERSION, termsAcceptedAt: Date.now(),
    createdAt: Date.now(), progress: null, progressUpdatedAt: null, gems: 0,
    friends: [], friendRequestsIn: [], friendRequestsOut: [] };
  indexAccount(a);
  persistAccount(a);
  return { account: publicAccount(a), token };
}
function byToken(token) {
  if (!token) return null;
  const h = sha(token);
  return Object.values(db.accounts).find(a => a.tokenHash === h) || null;
}
function rotateToken(a) { const t = newToken(); a.tokenHash = sha(t); persistAccount(a); return t; }
function setProgress(a, progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return { error: 'invalid_progress' };
  if (JSON.stringify(progress).length > 200000) return { error: 'progress_too_large' };
  const old = a.progress && a.progress.profile, neu = progress.profile;
  if (old && neu && typeof neu === 'object') {
    neu.owned = neu.owned && typeof neu.owned === 'object' ? neu.owned : {};
    for (const [cid, skins] of Object.entries(old.owned || {})) {
      const cur = Array.isArray(neu.owned[cid]) ? neu.owned[cid] : [];
      neu.owned[cid] = [...new Set([...cur, ...(Array.isArray(skins) ? skins : [])])];
    }
    neu.unlocked = [...new Set([...(Array.isArray(neu.unlocked) ? neu.unlocked : []),
      ...(Array.isArray(old.unlocked) ? old.unlocked : [])])];
    /* registro de ouro de duelo já pago nunca some num sync antigo:
       é a trava de idempotência do crédito do 1v1 online */
    neu.duelPaid = [...new Set([...(Array.isArray(neu.duelPaid) ? neu.duelPaid : []),
      ...(Array.isArray(old.duelPaid) ? old.duelPaid : [])])].slice(-100);
  }
  a.progress = progress; a.progressUpdatedAt = Date.now(); persistAccount(a);
  return { ok: true, updatedAt: a.progressUpdatedAt };
}
/* Ouro do 1v1 online: calculado e creditado pelo SERVIDOR, uma vez
 * só por partida (matchId). A trava é dupla: lista duelPaid dentro
 * do progresso da conta (sobrevive a sync, ver setProgress) + ledger
 * com ref única. Reconexão/revanche/repetição nunca pagam 2x. */
function creditDuelGold(a, matchId, amount) {
  if (!a || !matchId || !Number.isInteger(amount) || amount < 0)
    return { error: 'invalid_duel_gold' };
  if (!a.progress || typeof a.progress !== 'object') a.progress = { profile: {} };
  if (!a.progress.profile || typeof a.progress.profile !== 'object')
    a.progress.profile = {};
  const prof = a.progress.profile;
  if (typeof prof.gold !== 'number' || !isFinite(prof.gold)) prof.gold = 350;
  prof.duelPaid = Array.isArray(prof.duelPaid) ? prof.duelPaid : [];
  if (prof.duelPaid.includes(matchId))
    return { ok: true, duplicated: true, balance: Math.round(prof.gold) };
  prof.duelPaid.push(matchId);
  prof.duelPaid = prof.duelPaid.slice(-100);
  prof.gold = Math.round(prof.gold) + amount;
  a.progressUpdatedAt = Date.now();
  persistAccount(a);
  recordLedger(a.id, amount, 'duel_online_gold',
    'duel_gold_' + matchId + '_' + a.id);
  return { ok: true, duplicated: false, balance: prof.gold };
}
/* Vincula visitante -> Google. Se o Google já tem conta com progresso,
   NÃO apaga nada: devolve conflito pra tela perguntar qual manter. */
function linkGoogle(guest, googleSub, { keepGuest = false } = {}) {
  const existingId = db.google[googleSub];
  if (!existingId) { // conta Google nunca jogada: migra o visitante
    guest.kind = 'google'; guest.googleSub = googleSub; db.google[googleSub] = guest.id;
    persistAccount(guest);
    return { account: publicAccount(guest), migrated: true };
  }
  const existing = db.accounts[existingId];
  if (existing.id === guest.id) return { account: publicAccount(existing), migrated: false };
  if (!keepGuest) return { error: 'google_account_exists', existing: publicAccount(existing),
    hint: 'pergunte ao jogador qual progresso manter; nada foi apagado' };
  // jogador escolheu o progresso do visitante: transfere vínculo, aposenta a antiga.
  // Gemas da conta antiga NUNCA somem: transferem pro visitante via ledger.
  delete db.names[normName(existing.name)];
  existing.name = existing.name + '_old_' + existing.id.slice(4, 8);
  db.names[normName(existing.name)] = existing.id;
  if ((existing.gems | 0) > 0) {
    const moved = existing.gems | 0;
    existing.gems = 0; guest.gems = (guest.gems | 0) + moved;
    recordLedger(existing.id, -moved, 'transfer_link_google', 'xfer_out_' + existing.id + '_' + guest.id);
    recordLedger(guest.id, moved, 'transfer_link_google', 'xfer_in_' + existing.id + '_' + guest.id);
  }
  guest.kind = 'google'; guest.googleSub = googleSub; db.google[googleSub] = guest.id;
  persistAccount(existing); persistAccount(guest);
  return { account: publicAccount(guest), migrated: true, replaced: true };
}

/* ---------------- gemas / Pix (estrutura pronta) ----------------
   Fluxo futuro: createPixOrder (pending) -> provedor confirma ->
   markPixPaid credita gemas 1x só, mesmo se o webhook repetir. */
function createPixOrder(a, { amountCents, gems, provider = null, idempotencyKey, packageId = null, merchantChargeId = null }) {
  if (!a || a.kind === 'guest') return { error: 'google_login_required_to_buy' };
  if (!Number.isInteger(amountCents) || amountCents <= 0) return { error: 'invalid_amount' };
  if (!Number.isInteger(gems) || gems <= 0) return { error: 'invalid_gems' };
  const key = idempotencyKey || newId('pix_');
  const existingId = db.pixByKey[key];
  if (existingId) return { order: db.pix[existingId], duplicated: true };
  const t = { id: newId('tx_'), accountId: a.id, idempotencyKey: key, provider,
    providerTxId: null, amountCents, gems, status: 'pending',
    packageId, merchantChargeId, qrCode: null, qrCodeBase64: null,
    expiresAt: null, createdAt: Date.now(), paidAt: null };
  indexPix(t);
  persistPix(t);
  return { order: t };
}
function getPixOrder(id) { return db.pix[String(id || '')] || null; }
function updatePixOrder(t, patch) {
  Object.assign(t, patch || {});
  indexPix(t); persistPix(t);
  return t;
}
function markPixPaid({ idempotencyKey, providerTxId, merchantChargeId, raw } = {}) {
  const id = (merchantChargeId && db.pixByMerchant[merchantChargeId]) ||
             (idempotencyKey && db.pixByKey[idempotencyKey]) ||
             (providerTxId && db.pixByProviderTx[providerTxId]);
  if (!id) return { error: 'pix_order_not_found' };
  const t = db.pix[id];
  if (t.status === 'paid') return { ok: true, duplicated: true, order: t,
    gems: db.accounts[t.accountId] ? db.accounts[t.accountId].gems | 0 : 0 };
  const a = db.accounts[t.accountId];
  if (!a) return { error: 'account_not_found' };
  t.status = 'paid'; t.paidAt = Date.now();
  if (providerTxId) { t.providerTxId = providerTxId; db.pixByProviderTx[providerTxId] = t.id; }
  a.gems = (a.gems | 0) + t.gems;
  persistPix(t); persistAccount(a);
  recordLedger(a.id, t.gems, 'pix_purchase', 'pix_' + t.id);
  return { ok: true, duplicated: false, order: t, gems: a.gems };
}
function spendGems(a, amount, reason = 'spend') {
  if (!Number.isInteger(amount) || amount <= 0) return { error: 'invalid_amount' };
  if ((a.gems | 0) < amount) return { error: 'insufficient_gems', gems: a.gems | 0 };
  a.gems -= amount; persistAccount(a);
  recordLedger(a.id, -amount, reason, null);
  return { ok: true, gems: a.gems };
}

/* Skin premium com gemas: débito + entrega na MESMA operação no
 * servidor (cliente não inventa saldo nem skin). Só conta Google —
 * visitante não compra, pra não perder gemas/skin. Já tinha a skin?
 * Não cobra de novo. */
/* Comprar skin NÃO libera o lutador (burla fechada): skin de
 * lutador bloqueado é recusada sem debitar nada. Só o resgate por
 * código de presente libera lutador + skin juntos (presente é
 * presente) — ver redeemCode. */
const FREE_FIGHTERS = new Set(['rafa', 'bia', 'caio', 'luna', 'theo', 'maya']);
const FIGHTER_PRICE = { igor: 350, nina: 350, otto: 400, zara: 450,
  enzo: 500, pri: 500, leo: 550, pyra: 600, nevia: 550, mare: 600,
  nox: 700, trovao: 450, machado: 500, corrente: 650 };
function buyPremiumSkin(a, { charId, skinIdx, priceGems, validCharIds } = {}) {
  if (!a || a.kind === 'guest') return { error: 'google_login_required_to_buy' };
  if (!Array.isArray(validCharIds) || !validCharIds.includes(charId) ||
      ![3, 4].includes(skinIdx) || !Number.isInteger(priceGems) || priceGems <= 0)
    return { error: 'invalid_skin' };
  if (!a.progress || typeof a.progress !== 'object') a.progress = { profile: {} };
  if (!a.progress.profile || typeof a.progress.profile !== 'object') a.progress.profile = {};
  const prof = a.progress.profile;
  prof.owned = prof.owned && typeof prof.owned === 'object' ? prof.owned : {};
  prof.equipped = prof.equipped && typeof prof.equipped === 'object' ? prof.equipped : {};
  prof.unlocked = Array.isArray(prof.unlocked) ? prof.unlocked : [];
  const owned = Array.isArray(prof.owned[charId]) ? prof.owned[charId] : [];
  if (owned.includes(skinIdx))
    return { ok: true, alreadyOwned: true, gems: a.gems | 0, progress: a.progress };
  if (!FREE_FIGHTERS.has(charId) && !prof.unlocked.includes(charId))
    return { error: 'fighter_locked', fighterPrice: FIGHTER_PRICE[charId] || 500,
      hint: 'Desbloqueie o lutador primeiro — ' +
        (FIGHTER_PRICE[charId] || 500) + ' de ouro. Comprar a skin ' +
        'não libera o lutador.' };
  if ((a.gems | 0) < priceGems)
    return { error: 'insufficient_gems', gems: a.gems | 0, priceGems };
  a.gems -= priceGems;
  prof.owned[charId] = [...owned, skinIdx];
  prof.equipped[charId] = skinIdx;
  /* NÃO desbloqueia o lutador: a trava acima já garantiu que ele
     é do jogador (grátis ou desbloqueado com ouro antes) */
  a.progressUpdatedAt = Date.now();
  persistAccount(a);
  recordLedger(a.id, -priceGems, 'premium_skin',
    'skin_' + a.id + '_' + charId + '_' + skinIdx);
  return { ok: true, alreadyOwned: false, gems: a.gems, progress: a.progress };
}

/* ---------------- códigos de resgate (presente) ----------------
 * Código NÃO mora no HTML/cliente: é gerado no servidor, guardado só
 * como HASH (sha256 + pepper opcional de ambiente), uso único,
 * expiração opcional, vinculado a uma skin ou a gemas. Quem resgata
 * precisa estar logado com Google. Rate-limit fica no server.js. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem confusões
function normalizeCode(code) {
  /* aceita o código colado do jeito que a pessoa recebeu: minúsculas,
     espaços, sem hífens, só os 12 caracteres, ou a linha inteira do
     "Copiar todos" com o rótulo da skin depois do código */
  const up = String(code || '').toUpperCase();
  const m = up.match(/ARENA[^A-Z0-9]*([A-Z0-9]{4})[^A-Z0-9]*([A-Z0-9]{4})[^A-Z0-9]*([A-Z0-9]{4})/);
  if (m) return 'ARENA' + m[1] + m[2] + m[3];
  const bare = up.replace(/[^A-Z0-9]/g, '');
  if (/^[A-Z0-9]{12}$/.test(bare)) return 'ARENA' + bare;
  return bare;
}
function hashCode(code) {
  const pepper = process.env.REDEEM_CODE_PEPPER || '';
  return sha(pepper + ':' + normalizeCode(code));
}
function generateCode() {
  const group = () => Array.from({ length: 4 },
    () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  return 'ARENA-' + group() + '-' + group() + '-' + group();
}
function publicRedeem(c) {
  return { id: c.hash.slice(0, 8), rewardType: c.rewardType,
    charId: c.charId || null, skinIdx: c.skinIdx ?? null,
    gems: c.gems ?? null, note: c.note || null, createdAt: c.createdAt,
    expiresAt: c.expiresAt || null,
    status: c.redeemedBy ? 'redeemed'
      : (c.expiresAt && Date.now() > c.expiresAt ? 'expired' : 'active'),
    redeemedBy: c.redeemedBy || null, redeemedAt: c.redeemedAt || null };
}
function createRedeemCode({ rewardType, charId = null, skinIdx = null,
    gems = null, expiresInDays = null, note = null, validCharIds } = {}) {
  if (rewardType === 'skin') {
    if (!Array.isArray(validCharIds) || !validCharIds.includes(charId) ||
        ![1, 2, 3, 4].includes(skinIdx)) return { error: 'invalid_skin_reward' };
    gems = null;
  } else if (rewardType === 'gems') {
    if (!Number.isInteger(gems) || gems <= 0 || gems > 100000)
      return { error: 'invalid_gems_reward' };
    charId = null; skinIdx = null;
  } else return { error: 'invalid_reward_type' };
  let expiresAt = null;
  if (expiresInDays != null) {
    const d = Number(expiresInDays);
    if (!isFinite(d) || d <= 0 || d > 3650) return { error: 'invalid_expiration' };
    expiresAt = Date.now() + Math.round(d * 86400000);
  }
  let code, hash;
  do { code = generateCode(); hash = hashCode(code); } while (db.redeemCodes[hash]);
  const entry = { hash, rewardType, charId, skinIdx, gems,
    note: note ? String(note).slice(0, 80) : null,
    createdAt: Date.now(), expiresAt, redeemedBy: null, redeemedAt: null };
  db.redeemCodes[hash] = entry;
  if (backend === 'postgres') enqueue(() => pgUpsertRedeem(entry));
  else saveJson();
  /* o código em claro só existe nesta resposta, uma vez */
  return { code, redeem: publicRedeem(entry) };
}
function listRedeemCodes(limit = 100) {
  return Object.values(db.redeemCodes)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, Math.min(500, Math.max(1, limit))).map(publicRedeem);
}
function redeemCode(a, code) {
  if (!a || a.kind === 'guest') return { error: 'google_login_required_to_redeem' };
  const norm = normalizeCode(code);
  if (norm.length < 12 || norm.length > 24) return { error: 'invalid_code' };
  const entry = db.redeemCodes[hashCode(code)];
  if (!entry) return { error: 'invalid_code' };
  if (entry.redeemedBy) return { error: 'code_already_redeemed' };
  if (entry.expiresAt && Date.now() > entry.expiresAt)
    return { error: 'code_expired' };
  /* já tem a skin? NÃO queima o código: ele continua valendo pra
     presentear outra pessoa */
  if (entry.rewardType === 'skin') {
    const prof0 = a.progress && a.progress.profile;
    const owned0 = prof0 && prof0.owned &&
      Array.isArray(prof0.owned[entry.charId])
      ? prof0.owned[entry.charId] : [];
    if (owned0.includes(entry.skinIdx))
      return { error: 'skin_already_owned', alreadyOwned: true,
        charId: entry.charId, skinIdx: entry.skinIdx };
  }
  /* marca usado ANTES de entregar: uso único mesmo em corrida */
  entry.redeemedBy = a.id; entry.redeemedAt = Date.now();
  if (backend === 'postgres') enqueue(() => pgUpsertRedeem(entry));
  else saveJson();
  if (entry.rewardType === 'gems') {
    a.gems = (a.gems | 0) + entry.gems;
    persistAccount(a);
    recordLedger(a.id, entry.gems, 'redeem_code', 'redeem_' + entry.hash.slice(0, 16));
    return { ok: true, rewardType: 'gems', gems: entry.gems, balance: a.gems };
  }
  if (!a.progress || typeof a.progress !== 'object') a.progress = { profile: {} };
  if (!a.progress.profile || typeof a.progress.profile !== 'object') a.progress.profile = {};
  const prof = a.progress.profile;
  prof.owned = prof.owned && typeof prof.owned === 'object' ? prof.owned : {};
  prof.equipped = prof.equipped && typeof prof.equipped === 'object' ? prof.equipped : {};
  prof.unlocked = Array.isArray(prof.unlocked) ? prof.unlocked : [];
  const owned = Array.isArray(prof.owned[entry.charId]) ? prof.owned[entry.charId] : [];
  const alreadyOwned = owned.includes(entry.skinIdx);
  if (!alreadyOwned) prof.owned[entry.charId] = [...owned, entry.skinIdx];
  prof.equipped[entry.charId] = entry.skinIdx;
  if (!prof.unlocked.includes(entry.charId)) prof.unlocked.push(entry.charId);
  a.progressUpdatedAt = Date.now();
  persistAccount(a);
  recordLedger(a.id, 0, 'redeem_skin:' + entry.charId + ':' + entry.skinIdx,
    'redeem_' + entry.hash.slice(0, 16));
  return { ok: true, rewardType: 'skin', charId: entry.charId,
    skinIdx: entry.skinIdx, rarity: entry.skinIdx, alreadyOwned,
    balance: a.gems | 0, progress: a.progress };
}

/* ---------------- amigos ----------------
   Busca é EXATA: nome completo (maiúscula/minúscula tanto faz) ou o
   ID público do perfil (acc_...). Nada de listar jogadores. */
function ensureFriendFields(a) {
  if (!Array.isArray(a.friends)) a.friends = [];
  if (!Array.isArray(a.friendRequestsIn)) a.friendRequestsIn = [];
  if (!Array.isArray(a.friendRequestsOut)) a.friendRequestsOut = [];
  return a;
}
function byId(id) { return db.accounts[String(id || '')] || null; }
function searchPlayer(q) {
  const query = String(q || '').trim();
  if (!query) return null;
  if (db.accounts[query]) return db.accounts[query];
  const id = db.names[normName(query)];
  return id ? db.accounts[id] : null;
}
function publicPlayer(a, onlineIds) {
  return { accountId: a.id, name: a.name, kind: a.kind,
    online: !!(onlineIds && onlineIds.has(a.id)) };
}
function friendState(me, other) {
  ensureFriendFields(me);
  if (me.id === other.id) return 'self';
  if (me.friends.includes(other.id)) return 'friends';
  if (me.friendRequestsOut.includes(other.id)) return 'requested';
  if (me.friendRequestsIn.includes(other.id)) return 'incoming';
  return 'none';
}
function requestFriend(me, target) {
  ensureFriendFields(me); ensureFriendFields(target);
  if (me.id === target.id) return { error: 'cannot_add_self' };
  const st = friendState(me, target);
  if (st === 'friends') return { error: 'already_friends' };
  if (st === 'requested') return { error: 'already_requested' };
  if (st === 'incoming') return acceptFriend(me, target); // os dois pediram: vira amizade
  me.friendRequestsOut.push(target.id);
  target.friendRequestsIn.push(me.id);
  persistAccount(me); persistAccount(target);
  return { ok: true, state: 'requested' };
}
function acceptFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  if (!me.friendRequestsIn.includes(other.id)) return { error: 'no_pending_request' };
  me.friendRequestsIn = me.friendRequestsIn.filter(id => id !== other.id);
  other.friendRequestsOut = other.friendRequestsOut.filter(id => id !== me.id);
  if (!me.friends.includes(other.id)) me.friends.push(other.id);
  if (!other.friends.includes(me.id)) other.friends.push(me.id);
  persistAccount(me); persistAccount(other);
  return { ok: true, state: 'friends' };
}
function declineFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  me.friendRequestsIn = me.friendRequestsIn.filter(id => id !== other.id);
  other.friendRequestsOut = other.friendRequestsOut.filter(id => id !== me.id);
  persistAccount(me); persistAccount(other);
  return { ok: true, state: 'none' };
}
function removeFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  me.friends = me.friends.filter(id => id !== other.id);
  other.friends = other.friends.filter(id => id !== me.id);
  persistAccount(me); persistAccount(other);
  return { ok: true, state: 'none' };
}
function friendsOf(me, onlineIds) {
  ensureFriendFields(me);
  const list = (ids) => ids.map(byId).filter(Boolean)
    .map(a => publicPlayer(a, onlineIds))
    .sort((x, y) => (y.online - x.online) || x.name.localeCompare(y.name));
  return { friends: list(me.friends), requests: list(me.friendRequestsIn) };
}
module.exports = { createAccount, byToken, rotateToken, setProgress, creditDuelGold, linkGoogle,
  publicAccount, validateName, flush, ready, TERMS_VERSION, _db: () => db,
  backend: () => backend, SCHEMA_SQL,
  createPixOrder, markPixPaid, spendGems, getPixOrder, updatePixOrder, buyPremiumSkin,
  createRedeemCode, listRedeemCodes, redeemCode, ledgerOf,
  byId, searchPlayer, publicPlayer, friendState, requestFriend,
  acceptFriend, declineFriend, removeFriend, friendsOf,
  _initWithPool: initPostgres }; // testes com pool mockado
