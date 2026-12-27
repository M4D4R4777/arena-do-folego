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

let db = { accounts: {}, names: {}, google: {}, pix: {}, pixByKey: {}, pixByProviderTx: {} };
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
  const { pixByKey, pixByProviderTx, ...persist } = db;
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
}

async function initPostgres(p) {
  pool = p;
  await pool.query(SCHEMA_SQL); // migração automática na subida (idempotente)
  const accs = await pool.query('SELECT * FROM accounts');
  db = { accounts: {}, names: {}, google: {}, pix: {}, pixByKey: {}, pixByProviderTx: {} };
  for (const r of accs.rows) indexAccount(rowToAccount(r));
  const pix = await pool.query('SELECT * FROM pix_transactions');
  for (const r of pix.rows) indexPix({ id: r.id, accountId: r.account_id,
    idempotencyKey: r.idempotency_key, provider: r.provider,
    providerTxId: r.provider_tx_id, amountCents: r.amount_cents, gems: r.gems,
    status: r.status, createdAt: Number(r.created_at),
    paidAt: r.paid_at ? Number(r.paid_at) : null });
  backend = 'postgres';
  console.log(`[store] Postgres conectado: ${accs.rows.length} contas, ${pix.rows.length} transações Pix`);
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
     t.raw ? JSON.stringify(t.raw) : null]);
}
function pgLedger(accountId, delta, reason, ref) {
  return pool.query(
    `INSERT INTO gem_ledger (id,account_id,delta,reason,ref,created_at)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (ref) DO NOTHING`,
    [newId('led_'), accountId, delta, reason, ref || null, Date.now()]);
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
  a.progress = progress; a.progressUpdatedAt = Date.now(); persistAccount(a);
  return { ok: true, updatedAt: a.progressUpdatedAt };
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
    if (backend === 'postgres') {
      enqueue(() => pgLedger(existing.id, -moved, 'transfer_link_google', 'xfer_out_' + existing.id + '_' + guest.id));
      enqueue(() => pgLedger(guest.id, moved, 'transfer_link_google', 'xfer_in_' + existing.id + '_' + guest.id));
    }
  }
  guest.kind = 'google'; guest.googleSub = googleSub; db.google[googleSub] = guest.id;
  persistAccount(existing); persistAccount(guest);
  return { account: publicAccount(guest), migrated: true, replaced: true };
}

/* ---------------- gemas / Pix (estrutura pronta) ----------------
   Fluxo futuro: createPixOrder (pending) -> provedor confirma ->
   markPixPaid credita gemas 1x só, mesmo se o webhook repetir. */
function createPixOrder(a, { amountCents, gems, provider = null, idempotencyKey }) {
  if (!a || a.kind === 'guest') return { error: 'google_login_required_to_buy' };
  if (!Number.isInteger(amountCents) || amountCents <= 0) return { error: 'invalid_amount' };
  if (!Number.isInteger(gems) || gems <= 0) return { error: 'invalid_gems' };
  const key = idempotencyKey || newId('pix_');
  const existingId = db.pixByKey[key];
  if (existingId) return { order: db.pix[existingId], duplicated: true };
  const t = { id: newId('tx_'), accountId: a.id, idempotencyKey: key, provider,
    providerTxId: null, amountCents, gems, status: 'pending',
    createdAt: Date.now(), paidAt: null };
  indexPix(t);
  persistPix(t);
  return { order: t };
}
function markPixPaid({ idempotencyKey, providerTxId, raw } = {}) {
  const id = (idempotencyKey && db.pixByKey[idempotencyKey]) ||
             (providerTxId && db.pixByProviderTx[providerTxId]);
  if (!id) return { error: 'pix_order_not_found' };
  const t = db.pix[id];
  if (t.status === 'paid') return { ok: true, duplicated: true, order: t,
    gems: db.accounts[t.accountId] ? db.accounts[t.accountId].gems | 0 : 0 };
  const a = db.accounts[t.accountId];
  if (!a) return { error: 'account_not_found' };
  t.status = 'paid'; t.paidAt = Date.now();
  if (providerTxId) { t.providerTxId = providerTxId; db.pixByProviderTx[providerTxId] = t.id; }
  if (raw) t.raw = raw;
  a.gems = (a.gems | 0) + t.gems;
  persistPix(t); persistAccount(a);
  if (backend === 'postgres') enqueue(() => pgLedger(a.id, t.gems, 'pix_purchase', 'pix_' + t.id));
  return { ok: true, duplicated: false, order: t, gems: a.gems };
}
function spendGems(a, amount, reason = 'spend') {
  if (!Number.isInteger(amount) || amount <= 0) return { error: 'invalid_amount' };
  if ((a.gems | 0) < amount) return { error: 'insufficient_gems', gems: a.gems | 0 };
  a.gems -= amount; persistAccount(a);
  if (backend === 'postgres') enqueue(() => pgLedger(a.id, -amount, reason, null));
  return { ok: true, gems: a.gems };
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
module.exports = { createAccount, byToken, rotateToken, setProgress, linkGoogle,
  publicAccount, validateName, flush, ready, TERMS_VERSION, _db: () => db,
  backend: () => backend, SCHEMA_SQL,
  createPixOrder, markPixPaid, spendGems,
  byId, searchPlayer, publicPlayer, friendState, requestFriend,
  acceptFriend, declineFriend, removeFriend, friendsOf,
  _initWithPool: initPostgres }; // testes com pool mockado
