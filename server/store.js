'use strict';
/* Contas/progresso do Arena do Fôlego.
   JSON em disco com escrita atômica (tmp+rename). Tokens nunca em claro:
   guardamos só sha256(token). Limite conhecido: Render free sem disco
   persistente apaga este arquivo a cada redeploy/restart — caminho de
   produção é banco (Postgres) com a mesma interface. */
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

let db = { accounts: {}, names: {}, google: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) }; } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE); // atômico no mesmo filesystem
  }, 50);
}
function flush() { // testes/shutdown
  clearTimeout(saveTimer);
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE);
}

function validateName(name) {
  const n = String(name || '').trim();
  if (!NAME_RE.test(n)) return { error: 'invalid_name', hint: '3-20 letras/números, _ . -' };
  if (RESERVED.has(normName(n))) return { error: 'name_reserved' };
  return { name: n };
}
function publicAccount(a) {
  return { accountId: a.id, name: a.name, kind: a.kind, termsVersion: a.termsVersion,
    termsAcceptedAt: a.termsAcceptedAt, createdAt: a.createdAt, hasProgress: !!a.progress };
}
function createAccount({ name, kind = 'guest', googleSub = null, termsAccepted }) {
  if (!termsAccepted) return { error: 'terms_required', termsVersion: TERMS_VERSION };
  const v = validateName(name);
  if (v.error) return v;
  if (db.names[normName(v.name)]) return { error: 'name_taken' };
  const token = newToken();
  const a = { id: newId('acc_'), name: v.name, kind, googleSub,
    tokenHash: sha(token), termsVersion: TERMS_VERSION, termsAcceptedAt: Date.now(),
    createdAt: Date.now(), progress: null, gems: 0 };
  db.accounts[a.id] = a;
  db.names[normName(v.name)] = a.id;
  if (googleSub) db.google[googleSub] = a.id;
  save();
  return { account: publicAccount(a), token };
}
function byToken(token) {
  if (!token) return null;
  const h = sha(token);
  return Object.values(db.accounts).find(a => a.tokenHash === h) || null;
}
function rotateToken(a) { const t = newToken(); a.tokenHash = sha(t); save(); return t; }
function setProgress(a, progress) {
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return { error: 'invalid_progress' };
  if (JSON.stringify(progress).length > 200000) return { error: 'progress_too_large' };
  a.progress = progress; a.progressUpdatedAt = Date.now(); save();
  return { ok: true, updatedAt: a.progressUpdatedAt };
}
/* Vincula visitante -> Google. Se o Google já tem conta com progresso,
   NÃO apaga nada: devolve conflito pra tela perguntar qual manter. */
function linkGoogle(guest, googleSub, { keepGuest = false } = {}) {
  const existingId = db.google[googleSub];
  if (!existingId) { // conta Google nunca jogada: migra o visitante
    guest.kind = 'google'; guest.googleSub = googleSub; db.google[googleSub] = guest.id; save();
    return { account: publicAccount(guest), migrated: true };
  }
  const existing = db.accounts[existingId];
  if (existing.id === guest.id) return { account: publicAccount(existing), migrated: false };
  if (!keepGuest) return { error: 'google_account_exists', existing: publicAccount(existing),
    hint: 'pergunte ao jogador qual progresso manter; nada foi apagado' };
  // jogador escolheu o progresso do visitante: transfere vínculo, aposenta a antiga
  delete db.names[normName(existing.name)];
  existing.name = existing.name + '_old_' + existing.id.slice(4, 8);
  guest.kind = 'google'; guest.googleSub = googleSub; db.google[googleSub] = guest.id; save();
  return { account: publicAccount(guest), migrated: true, replaced: true };
}
module.exports = { createAccount, byToken, rotateToken, setProgress, linkGoogle,
  publicAccount, validateName, flush, TERMS_VERSION, _db: () => db };
