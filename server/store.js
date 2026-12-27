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
    createdAt: Date.now(), progress: null, gems: 0,
    friends: [], friendRequestsIn: [], friendRequestsOut: [] };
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
  save();
  return { ok: true, state: 'requested' };
}
function acceptFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  if (!me.friendRequestsIn.includes(other.id)) return { error: 'no_pending_request' };
  me.friendRequestsIn = me.friendRequestsIn.filter(id => id !== other.id);
  other.friendRequestsOut = other.friendRequestsOut.filter(id => id !== me.id);
  if (!me.friends.includes(other.id)) me.friends.push(other.id);
  if (!other.friends.includes(me.id)) other.friends.push(me.id);
  save();
  return { ok: true, state: 'friends' };
}
function declineFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  me.friendRequestsIn = me.friendRequestsIn.filter(id => id !== other.id);
  other.friendRequestsOut = other.friendRequestsOut.filter(id => id !== me.id);
  save();
  return { ok: true, state: 'none' };
}
function removeFriend(me, other) {
  ensureFriendFields(me); ensureFriendFields(other);
  me.friends = me.friends.filter(id => id !== other.id);
  other.friends = other.friends.filter(id => id !== me.id);
  save();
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
  publicAccount, validateName, flush, TERMS_VERSION, _db: () => db,
  byId, searchPlayer, publicPlayer, friendState, requestFriend,
  acceptFriend, declineFriend, removeFriend, friendsOf };
