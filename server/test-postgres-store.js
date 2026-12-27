'use strict';
/* Teste do store Postgres SEM banco real: pool mockado em memória que
   entende as queries do store.js. Valida migração, write-through,
   recarga (restart simulado), gemas e idempotência do Pix.
   Rodar: node test-postgres-store.js */
process.env.DATA_FILE = require('path').join(__dirname, 'data', 'test-postgres.json');
delete process.env.DATABASE_URL;
const assert = require('assert');
const store = require('./store');

/* Pool falso: guarda linhas como o Postgres guardaria. */
function fakePool() {
  const tables = { accounts: new Map(), pix: new Map(), ledger: [] };
  const queries = [];
  return { tables, queries, async query(sql, params = []) {
    queries.push(sql.trim().split('\n')[0]);
    if (sql.includes('CREATE TABLE')) return { rows: [] };
    if (sql.startsWith('SELECT * FROM accounts')) return { rows: [...tables.accounts.values()] };
    if (sql.startsWith('SELECT * FROM pix_transactions')) return { rows: [...tables.pix.values()] };
    if (sql.includes('INSERT INTO accounts')) {
      const [id,name,name_norm,kind,google_sub,token_hash,terms_version,
        terms_accepted_at,created_at,gems,progress,progress_updated_at,
        friends,friend_requests_in,friend_requests_out] = params;
      tables.accounts.set(id, { id, name, name_norm, kind, google_sub, token_hash,
        terms_version, terms_accepted_at, created_at, gems,
        progress: progress ? JSON.parse(progress) : null, progress_updated_at,
        friends: JSON.parse(friends), friend_requests_in: JSON.parse(friend_requests_in),
        friend_requests_out: JSON.parse(friend_requests_out) });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO pix_transactions')) {
      const [id,account_id,idempotency_key,provider,provider_tx_id,
        amount_cents,gems,status,created_at,paid_at,raw] = params;
      const prev = tables.pix.get(id) || {};
      tables.pix.set(id, { ...prev, id, account_id, idempotency_key, provider,
        provider_tx_id, amount_cents, gems, status, created_at, paid_at,
        raw: raw ? JSON.parse(raw) : null });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO gem_ledger')) {
      const [id,account_id,delta,reason,ref,created_at] = params;
      if (!ref || !tables.ledger.some(l => l.ref === ref))
        tables.ledger.push({ id, account_id, delta, reason, ref, created_at });
      return { rows: [] };
    }
    throw new Error('query não mockada: ' + sql.slice(0, 60));
  } };
}

(async () => {
  let n = 0; const ok = (cond, msg) => { assert(cond, msg); console.log('ok -', msg); n++; };

  // schema tem as tabelas e unicidades que protegem gema
  ok(store.SCHEMA_SQL.includes('CREATE TABLE IF NOT EXISTS accounts'), 'schema: accounts');
  ok(store.SCHEMA_SQL.includes('pix_transactions'), 'schema: pix_transactions');
  ok(store.SCHEMA_SQL.includes('gem_ledger'), 'schema: gem_ledger');
  ok(/idempotency_key TEXT NOT NULL UNIQUE/.test(store.SCHEMA_SQL), 'schema: idempotência única');
  ok(/provider_tx_id TEXT UNIQUE/.test(store.SCHEMA_SQL), 'schema: provider_tx_id único');
  ok(/name_norm TEXT NOT NULL UNIQUE/.test(store.SCHEMA_SQL), 'schema: nome único no banco');

  const pool = fakePool();
  await store._initWithPool(pool);
  ok(store.backend() === 'postgres', 'backend postgres ativo');
  ok(pool.queries.some(q => q.includes('CREATE TABLE')), 'migração rodou na subida');

  const g = store.createAccount({ name: 'DanielTeste', kind: 'google',
    googleSub: 'sub-123', termsAccepted: true });
  ok(g.account && g.token, 'conta Google criada');
  const acc = store.byToken(g.token);
  store.setProgress(acc, { gold: 999, skins: ['a'] });
  await store.flush();
  ok(pool.tables.accounts.size === 1, 'write-through: conta no banco');
  ok(pool.tables.accounts.get(acc.id).progress.gold === 999, 'progresso no banco');

  // Pix: pedido idempotente + webhook repetido credita 1x
  const o1 = store.createPixOrder(acc, { amountCents: 990, gems: 500,
    provider: 'teste', idempotencyKey: 'pedido-1' });
  const o2 = store.createPixOrder(acc, { amountCents: 990, gems: 500,
    provider: 'teste', idempotencyKey: 'pedido-1' });
  ok(o1.order.id === o2.order.id && o2.duplicated, 'pedido Pix duplicado não cria outro');
  const p1 = store.markPixPaid({ idempotencyKey: 'pedido-1', providerTxId: 'tx-abc' });
  const p2 = store.markPixPaid({ providerTxId: 'tx-abc' }); // webhook repetido
  ok(p1.gems === 500 && p2.duplicated && p2.gems === 500, 'webhook repetido credita 1x só (500 gemas)');
  ok(store.spendGems(acc, 200, 'skin').gems === 300, 'gastar gemas debita');
  ok(store.spendGems(acc, 9999).error === 'insufficient_gems', 'sem saldo não gasta');
  await store.flush();
  ok(pool.tables.accounts.get(acc.id).gems === 300, 'saldo de gemas no banco');
  ok(pool.tables.ledger.filter(l => l.reason === 'pix_purchase').length === 1, 'ledger: 1 crédito Pix');

  // visitante não compra
  const guest = store.createAccount({ name: 'Visitante1', termsAccepted: true });
  ok(store.createPixOrder(store.byToken(guest.token),
    { amountCents: 100, gems: 10 }).error === 'google_login_required_to_buy',
    'visitante não compra gema');

  // RESTART simulado: recarrega do "banco" — nada se perde
  await store.flush();
  await store._initWithPool(pool);
  const back = store.byToken(g.token);
  ok(back && back.name === 'DanielTeste', 'restart: conta recarregada do banco');
  ok(back.progress.gold === 999 && back.gems === 300, 'restart: progresso e gemas intactos');
  ok(store.markPixPaid({ providerTxId: 'tx-abc' }).duplicated,
    'restart: webhook antigo continua idempotente');

  console.log(`\n${n}/${n} testes do store Postgres passaram`);
})().catch((e) => { console.error('FALHOU:', e.message); process.exit(1); });
