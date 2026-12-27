'use strict';
/*
 * Arena do Fôlego — 1v1 ONLINE sincronizado (Fase 1 do plano).
 * Simulação AUTORITATIVA pura (sem gráfico/som/DOM): o servidor roda
 * a luta a 20 ticks/s; o cliente só manda comandos (joystick/botões)
 * e desenha os snapshots. Dano, vida, velocidade, cooldown e ouro
 * são decididos AQUI — número inventado pelo cliente é ignorado.
 *
 * Regras espelham o combate local do game.html: stats dos 20
 * lutadores, funções (stamina/mana por papel), builds equipadas,
 * combo de 3 golpes, defesa −50% drenando stamina, esquiva com
 * i-frames e esquiva perfeita, habilidade de cada personagem,
 * projéteis, granadas, drops de cura fixos, respawn 3s, primeiro
 * a 5 eliminações ou 180s. Mapa fixo: Arena do Fôlego (mapa 0),
 * com pilares/paredes do mapa valendo na colisão.
 *
 * Simplificações conscientes (documentadas no relatório):
 *  - matos não escondem no 1v1 online (sem névoa; invisibilidade
 *    de habilidade continua valendo visualmente no cliente);
 *  - compensação de atraso no acerto é limitada: golpe corpo a
 *    corpo confere também a posição do oponente de até ~150ms
 *    atrás; projétil é físico no servidor (sem voltar no tempo);
 *  - slow-motion da esquiva perfeita é só efeito visual local.
 */
const crypto = require('crypto');

/* ---------------- dados dos lutadores (espelho do cliente) -------- */
const CHARS = {
  rafa:    { name: 'Voltaje',       role: 'lutador',   hp: 105, speed: 11.6, dmg: 13, range: 3.1,  atkRate: 0.34, atkKind: 'melee',   abiCd: 7 },
  bia:     { name: 'Víbora',        role: 'assassino', hp: 92,  speed: 11.0, dmg: 15, range: 13.5, atkRate: 0.52, atkKind: 'ranged',  abiCd: 13 },
  caio:    { name: 'Berserk',       role: 'tanque',    hp: 165, speed: 8.6,  dmg: 26, range: 3.6,  atkRate: 0.85, atkKind: 'melee',   abiCd: 12 },
  luna:    { name: 'Astra',         role: 'mago',      hp: 98,  speed: 9.0,  dmg: 16, range: 12.5, atkRate: 0.62, atkKind: 'ranged',  abiCd: 14 },
  theo:    { name: 'Falcão',        role: 'lutador',   hp: 112, speed: 11.2, dmg: 16, range: 3.9,  atkRate: 0.46, atkKind: 'melee',   abiCd: 9 },
  maya:    { name: 'Medusa',        role: 'atirador',  hp: 108, speed: 10.0, dmg: 14, range: 13,   atkRate: 0.5,  atkKind: 'ranged',  abiCd: 11, weapon: 'bow' },
  igor:    { name: 'Ceifador',      role: 'atirador',  hp: 118, speed: 9.6,  dmg: 7,  range: 13,   atkRate: 0.8,  atkKind: 'spread',  abiCd: 12 },
  nina:    { name: 'Rajada Louca',  role: 'atirador',  hp: 96,  speed: 11.4, dmg: 8,  range: 13,   atkRate: 0.26, atkKind: 'ranged',  abiCd: 11 },
  otto:    { name: 'Colosso',       role: 'tanque',    hp: 150, speed: 9.0,  dmg: 20, range: 10,   atkRate: 0.78, atkKind: 'grenade', abiCd: 12 },
  zara:    { name: 'Miragem',       role: 'assassino', hp: 100, speed: 11.0, dmg: 17, range: 3.0,  atkRate: 0.44, atkKind: 'melee',   abiCd: 11 },
  enzo:    { name: 'Eco Mortal',    role: 'mago',      hp: 106, speed: 9.2,  dmg: 17, range: 10,   atkRate: 0.66, atkKind: 'cone',    abiCd: 12, coneArc: 0.38, dmgKind: 'fisico' },
  pri:     { name: 'Gaia',          role: 'mago',      hp: 116, speed: 8.9,  dmg: 14, range: 12.5, atkRate: 0.56, atkKind: 'ranged',  abiCd: 13 },
  leo:     { name: 'Solaris',       role: 'mago',      hp: 104, speed: 9.3,  dmg: 15, range: 12.5, atkRate: 0.54, atkKind: 'ranged',  abiCd: 13 },
  pyra:    { name: 'Fênix',         role: 'mago',      hp: 100, speed: 9.0,  dmg: 17, range: 12.5, atkRate: 0.64, atkKind: 'ranged',  abiCd: 13 },
  nevia:   { name: 'Nevasca',       role: 'mago',      hp: 98,  speed: 8.9,  dmg: 15, range: 13,   atkRate: 0.58, atkKind: 'ranged',  abiCd: 14 },
  mare:    { name: 'Hydra Louco',   role: 'mago',      hp: 108, speed: 9.1,  dmg: 15, range: 7,    atkRate: 0.56, atkKind: 'cone',    abiCd: 13, coneArc: 0.6, coneKnock: 14, coneSlow: 0.8 },
  nox:     { name: 'Abismo',        role: 'mago',      hp: 104, speed: 9.2,  dmg: 18, range: 6.5,  atkRate: 0.62, atkKind: 'cone',    abiCd: 13, coneArc: 0.62 },
  trovao:  { name: 'Trovão de Aço', role: 'lutador',   hp: 110, speed: 10.6, dmg: 18, range: 5.6,  atkRate: 0.58, atkKind: 'lance',   abiCd: 10 },
  machado: { name: 'Machado Cego',  role: 'lutador',   hp: 140, speed: 9.6,  dmg: 23, range: 3.9,  atkRate: 0.74, atkKind: 'melee',   abiCd: 11 },
  corrente:{ name: 'Corrente Viva', role: 'assassino', hp: 96,  speed: 11.3, dmg: 14, range: 9.5,  atkRate: 0.5,  atkKind: 'ranged',  abiCd: 12 },
};
const CHAR_IDS = Object.keys(CHARS);
const FREE_FIGHTERS = new Set(['rafa', 'bia', 'caio', 'luna', 'theo', 'maya']);

const ROLES = {
  tanque:    { stamina: 140, mana: 85,  atkMult: 1.0,  blockDrain: 4.5, blockHitMult: 0.55, blockMove: 0.45, dashCost: 38, dashSpeed: 29, dashTime: 0.25, dashCd: 0.55, iframe: 0.22, stamRegen: 26, manaRegen: 8 },
  lutador:   { stamina: 125, mana: 95,  atkMult: 0.7,  blockDrain: 5.5, blockHitMult: 0.7,  blockMove: 0.4,  dashCost: 30, dashSpeed: 37, dashTime: 0.21, dashCd: 0.4,  iframe: 0.27, stamRegen: 30, manaRegen: 9.5 },
  assassino: { stamina: 115, mana: 100, atkMult: 0.85, blockDrain: 11,  blockHitMult: 1.35, blockMove: 0.3,  dashCost: 22, dashSpeed: 44, dashTime: 0.19, dashCd: 0.3,  iframe: 0.32, stamRegen: 32, manaRegen: 10 },
  atirador:  { stamina: 90,  mana: 115, atkMult: 0.65, blockDrain: 12,  blockHitMult: 1.4,  blockMove: 0.32, dashCost: 32, dashSpeed: 36, dashTime: 0.21, dashCd: 0.45, iframe: 0.27, stamRegen: 23, manaRegen: 11 },
  mago:      { stamina: 70,  mana: 140, atkMult: 1.05, blockDrain: 18,  blockHitMult: 1.85, blockMove: 0.24, dashCost: 42, dashSpeed: 27, dashTime: 0.18, dashCd: 0.7,  iframe: 0.2,  stamRegen: 17, manaRegen: 13.5 },
};
const BUILDS = {
  lamina:  { cat: 'ofensa',     fx: { dmg: 1.15, hp: 0.90 } },
  sede:    { cat: 'ofensa',     fx: { lifesteal: 0.08, dmg: 0.90 } },
  arcano:  { cat: 'ofensa',     fx: { abiCd: 0.75, manaCost: 0.80, stam: 0.85 } },
  pedra:   { cat: 'defesa',     fx: { taken: 0.86, speed: 0.93 } },
  muralha: { cat: 'defesa',     fx: { blockDrain: 0.60, mana: 0.90 } },
  segunda: { cat: 'defesa',     fx: { hp: 1.18, dmg: 0.92 } },
  manto:   { cat: 'defesa',     fx: { takenMagic: 0.75, takenPhys: 1.10 } },
  pulmao:  { cat: 'folego',     fx: { stam: 1.25, stamRegen: 1.20, mana: 0.90 } },
  mente:   { cat: 'folego',     fx: { mana: 1.30, manaRegen: 1.25, stam: 0.88 } },
  ritmo:   { cat: 'folego',     fx: { atkCost: 0.65, hp: 0.92 } },
  botas:   { cat: 'mobilidade', fx: { speed: 1.09, hp: 0.92 } },
  passo:   { cat: 'mobilidade', fx: { dashCost: 0.70, dashCd: 0.75, dmg: 0.92 } },
  reflexo: { cat: 'mobilidade', fx: { perfect: 2.0, blockDrain: 1.25 } },
};
function sanitizeBuilds(list) {
  const out = [], cats = {};
  if (!Array.isArray(list)) return out;
  for (const id of list) {
    const b = BUILDS[id];
    if (!b || cats[b.cat] || out.length >= 3) continue;
    cats[b.cat] = true; out.push(id);
  }
  return out;
}
function buildStats(ids) {
  const s = { dmg: 1, taken: 1, takenMagic: 1, takenPhys: 1, hp: 1, speed: 1,
    stam: 1, mana: 1, stamRegen: 1, manaRegen: 1, atkCost: 1, dashCost: 1,
    dashCd: 1, blockDrain: 1, abiCd: 1, manaCost: 1, lifesteal: 0, perfect: 1 };
  for (const id of sanitizeBuilds(ids)) {
    const fx = BUILDS[id].fx;
    for (const k of Object.keys(fx)) {
      if (k === 'lifesteal') s.lifesteal += fx[k]; else s[k] *= fx[k];
    }
  }
  return s;
}
const COMBO_DMG = [0.9, 1, 1.25], COMBO_RANGE = [0.95, 1, 1.15],
      COMBO_CD = [0.95, 1, 1.15], COMBO_ARC = [0.92, 1, 1.3],
      COMBO_KNOCK = [0.85, 1, 1.5];
function comboFx(charId, step) {
  const fx = { dmg: COMBO_DMG[step], range: COMBO_RANGE[step],
    cd: COMBO_CD[step], arc: COMBO_ARC[step], knock: COMBO_KNOCK[step] };
  if (step === 2) {
    if (charId === 'zara') { fx.range = 2; fx.dmg = 1.7; fx.cd = 2; }
    if (charId === 'maya') { fx.dmg = 1.35; fx.cd = 1.3; }
    if (charId === 'trovao') fx.range = 1.4;
    if (['theo', 'caio', 'machado', 'nox', 'enzo'].includes(charId)) fx.arc = 1.5;
    if (charId === 'mare') fx.knock = 2.1;
  }
  if (charId === 'otto') fx.cd = [1.0, 0.78, 1.25][step];
  if (charId === 'zara' && step < 2) {
    fx.arc = step ? 0.78 : 0.58;
    fx.range = step ? 1.12 : 1.06;
  }
  return fx;
}

/* ---------------- arena (mapa 0: Arena do Fôlego) ----------------- */
const ARENA_RX = 38, ARENA_RZ = 27;
const SPAWNS = [{ x: -33, z: 0 }, { x: 33, z: 0 }];
const PILLARS = [[-18, -13], [18, -13], [-18, 13], [18, 13]]
  .map(([x, z]) => ({ x, z, r: 1.6 }));
const WALLS = [
  [-13, -4.5, -13, 4.5], [13, -4.5, 13, 4.5],
  [-4.5, -14.5, 4.5, -14.5], [-4.5, 14.5, 4.5, 14.5],
  [-26, -8, -21, -13], [26, 8, 21, 13],
  [-26, 8, -21, 13], [26, -8, 21, -13],
].map(([x1, z1, x2, z2]) => ({ x1, z1, x2, z2, r: 1.1 }));
/* arcos ao redor do cristal central, aproximados em segmentos */
for (const [a0, a1] of [[0.12, 0.38], [0.62, 0.88], [1.12, 1.38], [1.62, 1.88]]) {
  const steps = 4;
  for (let i = 0; i < steps; i++) {
    const t0 = Math.PI * (a0 + (a1 - a0) * i / steps);
    const t1 = Math.PI * (a0 + (a1 - a0) * (i + 1) / steps);
    WALLS.push({ x1: Math.cos(t0) * 10.5, z1: Math.sin(t0) * 10.5,
                 x2: Math.cos(t1) * 10.5, z2: Math.sin(t1) * 10.5, r: 1.1 });
  }
}
const HEAL_DROPS = [[16, 0], [-16, 0], [0, 10], [0, -10]]
  .map(([x, z]) => ({ x, z }));

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dist = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz);
function angDiff(a, b) {
  let d = Math.abs(a - b) % (Math.PI * 2);
  return d > Math.PI ? Math.PI * 2 - d : d;
}
function pointSeg(px, pz, x1, z1, x2, z2) {
  const dx = x2 - x1, dz = z2 - z1;
  const len2 = dx * dx + dz * dz;
  const t = len2 ? clamp(((px - x1) * dx + (pz - z1) * dz) / len2, 0, 1) : 0;
  const cx = x1 + dx * t, cz = z1 + dz * t;
  return { x: cx, z: cz, d: dist(px, pz, cx, cz) };
}
function clampToArena(f) {
  const q = Math.pow(f.x / (ARENA_RX - 0.9), 2) + Math.pow(f.z / (ARENA_RZ - 0.9), 2);
  if (q > 1) { const sc = 1 / Math.sqrt(q); f.x *= sc; f.z *= sc; }
  for (const o of PILLARS) {
    const dd = dist(f.x, f.z, o.x, o.z), min = o.r + 0.75;
    if (dd < min && dd > 0.001) {
      f.x = o.x + (f.x - o.x) / dd * min;
      f.z = o.z + (f.z - o.z) / dd * min;
    }
  }
  for (const w of WALLS) {
    const near = pointSeg(f.x, f.z, w.x1, w.z1, w.x2, w.z2);
    const min = w.r + 0.72;
    if (near.d < min) {
      let dx = f.x - near.x, dz = f.z - near.z;
      let dd = Math.hypot(dx, dz);
      if (dd < 0.001) { dx = -(w.z2 - w.z1); dz = w.x2 - w.x1; dd = Math.hypot(dx, dz) || 1; }
      f.x = near.x + dx / dd * min;
      f.z = near.z + dz / dd * min;
    }
  }
}
function losBlocked(ax, az, bx, bz) {
  for (const o of PILLARS)
    if (pointSeg(o.x, o.z, ax, az, bx, bz).d < o.r * 0.9) return true;
  for (const w of WALLS) {
    /* segmento de visão cruza a parede? distância entre segmentos */
    const d = Math.min(
      pointSeg(ax, az, w.x1, w.z1, w.x2, w.z2).d,
      pointSeg(bx, bz, w.x1, w.z1, w.x2, w.z2).d,
      pointSeg(w.x1, w.z1, ax, az, bx, bz).d,
      pointSeg(w.x2, w.z2, ax, az, bx, bz).d);
    if (d < w.r * 0.8) return true;
  }
  return false;
}

/* ---------------- custos (iguais ao cliente) ---------------------- */
const BLOCK_HIT_BASE = 8, BLOCK_HIT_PER_DMG = 0.4;
const EXHAUST_TIME = 1.7, PERFECT_WINDOW = 0.17;
const PERFECT_STAMINA = 22, PERFECT_MANA = 14;
function atkStaminaCost(ch, f) {
  let c = 3 + ch.dmg * 0.24 + (ch.atkKind === 'spread' ? 4 : 0);
  c = Math.max(3, Math.round(clamp(c, 4, 12) * ROLES[ch.role].atkMult));
  if (f && f.bs) c = Math.max(2, Math.round(c * f.bs.atkCost));
  return c;
}
function manaCostOf(ch, f) {
  let c = Math.round(clamp(ch.abiCd * 4.2, 30, 60) / 5) * 5;
  if (f && f.bs) c = Math.max(15, Math.round(c * f.bs.manaCost / 5) * 5);
  return c;
}
function dashCostOf(ch, f) {
  let c = ROLES[ch.role].dashCost;
  if (f && f.bs) c = Math.max(8, Math.round(c * f.bs.dashCost));
  return c;
}

/* ---------------- validação da escolha contra a conta ------------- */
/* account.progress.profile: owned/equipped/unlocked/builds (nuvem).
 * Sem progresso na nuvem ainda: só lutador grátis, skin padrão. */
function validatePick(account, pick) {
  pick = pick || {};
  const charId = String(pick.character || '');
  const ch = CHARS[charId];
  if (!ch) return { error: 'duel_invalid_character',
    hint: 'Personagem inválido. Escolhe outro lutador.' };
  const prof = (account.progress && account.progress.profile) || {};
  const unlocked = Array.isArray(prof.unlocked) ? prof.unlocked : [];
  if (!FREE_FIGHTERS.has(charId) && !unlocked.includes(charId))
    return { error: 'duel_fighter_locked',
      hint: ch.name + ' ainda está bloqueado na sua conta. Desbloqueia com ouro ou escolhe outro.' };
  let skin = Math.round(Number(pick.skin) || 0);
  if (!(skin >= 0 && skin <= 4)) skin = 0;
  const owned = (prof.owned && Array.isArray(prof.owned[charId]))
    ? prof.owned[charId] : [];
  if (skin > 0 && !owned.includes(skin))
    return { error: 'duel_skin_not_owned',
      hint: 'Essa skin não é sua na conta. Equipa uma skin do Cofre.' };
  return { character: charId, skin, builds: sanitizeBuilds(pick.builds) };
}

/* ---------------- ouro do resultado (tabela do cliente) ----------- */
function goldForResult(kills, won, draw) {
  const lines = [['Partida jogada', 40]];
  if (kills) lines.push(['Eliminações × ' + kills, kills * 12]);
  if (won) lines.push(['Vitória', 60]);
  else if (draw) lines.push(['Empate', 25]);
  const total = Math.max(10, lines.reduce((a, l) => a + l[1], 0));
  return { lines, total };
}

/* ---------------- simulação de um duelo --------------------------- */
const TICK_MS = 50;
let projSeq = 0, eventSeq = 0;

function createFighter(side, pick) {
  const ch = CHARS[pick.character];
  const role = ROLES[ch.role];
  const bs = buildStats(pick.builds);
  const maxHp = Math.round(ch.hp * bs.hp);
  const maxStamina = Math.round(role.stamina * bs.stam);
  const maxMana = Math.round(role.mana * bs.mana);
  const spawn = SPAWNS[side];
  return {
    side, charId: pick.character, ch, role, bs,
    skin: pick.skin, builds: pick.builds,
    x: spawn.x, z: spawn.z, y: 0, vx: 0, vz: 0,
    angle: Math.atan2(-spawn.x, -spawn.z),
    hp: maxHp, maxHp, stamina: maxStamina, maxStamina,
    mana: maxMana, maxMana, stamDelayT: 0, lifeAcc: 0,
    atkCd: 0, abiCd: 0, atkT: -1, abiT: -1, atkDur: 0.3, atkStep: 0,
    comboStep: 0, lastAtkAt: -9, critNext: false, bladeOut: false,
    stunT: 0, slowT: 0, rootT: 0, invisT: 0, shieldT: 0, turboT: 0,
    blindT: 0, invulnT: 1.2, exhaustedT: 0,
    dashT: 0, dashDx: 0, dashDz: 0,
    uDashT: 0, uDashDx: 0, uDashDz: 0, dashCdT: 0,
    dashIFrameT: 0, dashAge: 9, perfectUsed: true,
    leapT: 0, leapFrom: null, leapTo: null,
    burnT: 0, burnDps: 0, burnBy: null, burnTick: 0,
    blocking: false, wantBlock: false, blockLock: false,
    dead: false, respawnT: 0, kills: 0, deaths: 0,
    lastMoveX: side === 0 ? 1 : -1, lastMoveZ: 0,
    input: { mx: 0, mz: 0, atk: false, blk: false },
    queuedDodge: false, queuedAbility: false,
    history: [], // {t,x,z} p/ compensação de acerto limitada
  };
}

class DuelSim {
  constructor(pickA, pickB, opts = {}) {
    this.killsToWin = opts.killsToWin || 5;
    this.timeLeft = opts.timeSec || 180;
    this.elapsed = 0;
    this.fighters = [createFighter(0, pickA), createFighter(1, pickB)];
    this.projectiles = [];
    this.bombs = [];
    this.pending = [];
    this.drops = HEAL_DROPS.map(d => ({ x: d.x, z: d.z, active: true, timer: 0 }));
    this.events = [];
    this.finished = false;
    this.winner = -1; // -1 empate/indeciso, 0/1 lado
    this.reason = null;
  }
  foe(f) { return this.fighters[1 - f.side]; }
  emit(kind, data) {
    this.events.push({ id: ++eventSeq, kind, ...data });
  }
  drainEvents() { const e = this.events; this.events = []; return e; }

  setInput(side, input) {
    const f = this.fighters[side];
    if (!f) return;
    f.input.mx = clamp(Number(input.mx) || 0, -1, 1);
    f.input.mz = clamp(Number(input.mz) || 0, -1, 1);
    const m = Math.hypot(f.input.mx, f.input.mz);
    if (m > 1) { f.input.mx /= m; f.input.mz /= m; }
    f.input.atk = !!input.atk;
    f.input.blk = !!input.blk;
    if (input.dodge) f.queuedDodge = true;
    if (input.ability) f.queuedAbility = true;
  }

  speedOf(f) {
    let s = f.ch.speed * f.bs.speed;
    if (f.slowT > 0) s *= 0.45;
    if (f.turboT > 0) s *= 1.5;
    if (f.invisT > 0) s *= 1.12;
    return s;
  }

  guardBreak(f) {
    if (f.dead || f.exhaustedT > 0) return;
    f.blocking = false; f.blockLock = true;
    f.stamina = 0; f.stamDelayT = 0.9;
    f.exhaustedT = EXHAUST_TIME;
    this.emit('guard_break', { side: f.side, x: f.x, z: f.z });
  }

  heal(f, amount) {
    if (f.dead) return;
    const real = Math.min(amount, f.maxHp - f.hp);
    if (real <= 0) return;
    f.hp += real;
    this.emit('heal', { side: f.side, amount: Math.round(real), x: f.x, z: f.z });
  }

  /* Retorna 'hit' | 'blocked' | 'dodged' | false (igual ao cliente). */
  dealDamage(target, amount, attacker, opts = {}) {
    if (target.dead || this.finished) return false;
    if (attacker && attacker === target) return false;
    if (target.invulnT > 0 && target.dashIFrameT <= 0) return false;
    if (target.dashIFrameT > 0 && attacker && attacker !== target) {
      if (!target.perfectUsed && target.dashAge <= PERFECT_WINDOW) {
        target.perfectUsed = true;
        const perfStam = Math.round(PERFECT_STAMINA * target.bs.perfect);
        const perfMana = Math.round(PERFECT_MANA * target.bs.perfect);
        target.stamina = Math.min(target.maxStamina, target.stamina + perfStam);
        target.mana = Math.min(target.maxMana, target.mana + perfMana);
        target.stamDelayT = 0;
        this.emit('perfect_dodge', { side: target.side, x: target.x, z: target.z });
      } else {
        this.emit('dodged', { side: target.side, x: target.x, z: target.z });
      }
      return 'dodged';
    }
    let dmg = amount;
    if (attacker) dmg *= attacker.bs.dmg;
    const magicDmg = opts.magic != null ? opts.magic
      : !!(attacker && attacker.ch.role === 'mago' &&
           attacker.ch.dmgKind !== 'fisico');
    if (opts.crit) dmg *= 2;
    const blocked = target.blocking && target.exhaustedT <= 0;
    const dmgPreBlock = dmg;
    if (blocked) dmg *= 0.5;
    if (target.shieldT > 0) dmg *= 0.3;
    dmg *= target.bs.taken;
    dmg *= magicDmg ? target.bs.takenMagic : target.bs.takenPhys;
    dmg = Math.max(1, Math.round(dmg));
    target.hp -= dmg;
    if (attacker && attacker !== target && !attacker.dead &&
        attacker.bs.lifesteal > 0) {
      attacker.lifeAcc += dmg * attacker.bs.lifesteal;
      if (attacker.lifeAcc >= 4) {
        const stolen = Math.floor(attacker.lifeAcc);
        attacker.lifeAcc -= stolen;
        this.heal(attacker, stolen);
      }
    }
    let broke = false;
    if (blocked) {
      target.stamina -= (BLOCK_HIT_BASE + dmgPreBlock * BLOCK_HIT_PER_DMG) *
        target.role.blockHitMult * target.bs.blockDrain;
      target.stamDelayT = Math.max(target.stamDelayT, 0.5);
      if (target.stamina <= 0 && target.hp > 0) { this.guardBreak(target); broke = true; }
    }
    this.emit('damage', { side: target.side, from: attacker ? attacker.side : -1,
      amount: dmg, blocked, crit: !!opts.crit, x: target.x, z: target.z });
    const ctrlMult = blocked && !broke ? 0.5 : 1;
    if (opts.knock) {
      const a = Math.atan2(target.x - opts.fromX, target.z - opts.fromZ);
      const knock = opts.knock * (blocked && !broke ? 0.3 : broke ? 1.25 : 1);
      target.vx += Math.sin(a) * knock;
      target.vz += Math.cos(a) * knock;
    }
    if (opts.stun) target.stunT = Math.max(target.stunT, opts.stun * ctrlMult);
    if (opts.slow) target.slowT = Math.max(target.slowT, opts.slow * ctrlMult);
    if (opts.root) target.rootT = Math.max(target.rootT, opts.root * ctrlMult);
    if (opts.blind) target.blindT = Math.max(target.blindT, opts.blind * ctrlMult);
    if (opts.burn) {
      target.burnT = Math.max(target.burnT, opts.burn * ctrlMult);
      target.burnDps = Math.max(target.burnDps,
        (opts.burnDps || 5) * (attacker ? attacker.bs.dmg : 1));
      target.burnBy = attacker;
    }
    if (target.hp <= 0) this.kill(target, attacker);
    return blocked ? 'blocked' : 'hit';
  }

  kill(victim, attacker) {
    victim.dead = true;
    victim.hp = 0;
    victim.deaths++;
    victim.respawnT = 3;
    victim.blocking = false; victim.wantBlock = false;
    victim.exhaustedT = 0; victim.dashIFrameT = 0;
    victim.burnT = 0; victim.burnDps = 0; victim.burnBy = null;
    if (attacker && attacker !== victim) {
      attacker.kills++;
      this.heal(attacker, 22);
      attacker.mana = Math.min(attacker.maxMana, attacker.mana + 28);
      attacker.stamina = Math.min(attacker.maxStamina, attacker.stamina + 40);
    }
    this.emit('kill', { side: victim.side,
      from: attacker ? attacker.side : -1, x: victim.x, z: victim.z,
      score: [this.fighters[0].kills, this.fighters[1].kills] });
    if (attacker && attacker.kills >= this.killsToWin)
      this.finish(attacker.side, 'kills');
  }

  respawn(f) {
    const spawn = SPAWNS[f.side];
    f.x = spawn.x; f.z = spawn.z; f.y = 0; f.vx = 0; f.vz = 0;
    f.hp = f.maxHp; f.dead = false; f.invulnT = 1.6;
    f.stamina = f.maxStamina; f.mana = f.maxMana;
    f.uDashT = 0; f.dashCdT = 0;
    f.stunT = f.slowT = f.rootT = f.invisT = f.blindT = 0;
    f.burnT = 0; f.burnDps = 0; f.burnBy = null;
    f.bladeOut = false; f.comboStep = 0; f.lastAtkAt = -9;
    f.blocking = false; f.wantBlock = false; f.blockLock = false;
    f.exhaustedT = 0; f.dashIFrameT = 0;
    f.abiCd = Math.min(f.abiCd, 3);
    f.angle = Math.atan2(-f.x, -f.z);
    this.emit('respawn', { side: f.side, x: f.x, z: f.z });
  }

  finish(winner, reason) {
    if (this.finished) return;
    this.finished = true;
    this.winner = winner;
    this.reason = reason;
  }
  /* desistência/abandono decididos pelo gerente de salas */
  forfeit(loserSide, reason) {
    this.finish(1 - loserSide, reason || 'forfeit');
  }

  /* ---------------- ataque básico ---------------- */
  doAttack(f) {
    if (f.dead || f.atkCd > 0 || f.stunT > 0 || f.blocking ||
        f.exhaustedT > 0 || this.finished) return;
    const ch = f.ch;
    const cost = atkStaminaCost(ch, f);
    if (f.stamina < cost) { f.atkCd = Math.max(f.atkCd, 0.16); return; }
    f.stamina -= cost;
    f.stamDelayT = Math.max(f.stamDelayT, 0.35);
    const step = (this.elapsed - f.lastAtkAt > 1.6) ? 0 : f.comboStep;
    const fx = comboFx(f.charId, step);
    f.comboStep = (step + 1) % 3;
    f.lastAtkAt = this.elapsed;
    f.atkStep = step;
    const rate = ch.atkRate * fx.cd * (f.turboT > 0 ? 0.65 : 1);
    f.atkCd = rate;
    f.atkDur = Math.min(0.5, rate * 0.95 * [0.92, 1, 1.18][step]);
    f.atkT = 0;
    const crit = f.critNext;
    f.critNext = false;
    if (f.invisT > 0) f.invisT = 0;
    const foe = this.foe(f);
    const effRange = ch.range * fx.range;
    const aimRange = ch.atkKind === 'melee' ? effRange + 3.2 : effRange + 5;
    /* mira automática no oponente (trava é o próprio duelo) */
    if (!foe.dead && dist(f.x, f.z, foe.x, foe.z) <= aimRange &&
        foe.invisT <= 0)
      f.angle = Math.atan2(foe.x - f.x, foe.z - f.z);
    this.emit('attack', { side: f.side, step, x: f.x, z: f.z, angle: f.angle });
    if (f.charId === 'zara' && step === 2) {
      this.pending.push({ owner: f, kind: 'bladeThrow', crit, fx,
        angle: f.angle, t: f.atkDur * 0.42 });
    } else if (ch.atkKind === 'grenade') {
      const capG = [6.2, 10.5, 9.5][step] * fx.range;
      let tx, tz;
      if (!foe.dead) {
        const flightG = [0.65, 0.45, 0.7][step];
        tx = foe.x + foe.vx * flightG * 0.55;
        tz = foe.z + foe.vz * flightG * 0.55;
        const dG = dist(f.x, f.z, tx, tz);
        if (dG > capG) {
          tx = f.x + (tx - f.x) / dG * capG;
          tz = f.z + (tz - f.z) / dG * capG;
        }
      } else {
        tx = f.x + Math.sin(f.angle) * capG * 0.92;
        tz = f.z + Math.cos(f.angle) * capG * 0.92;
      }
      const release = [0.46, 0.52, 0.48][step];
      this.pending.push({ owner: f, kind: 'grenade', crit, step, fx,
        tx, tz, t: f.atkDur * release });
    } else if (ch.atkKind === 'melee' || ch.atkKind === 'cone' ||
               ch.atkKind === 'lance') {
      this.pending.push({ owner: f, kind: ch.atkKind, crit, step, fx,
        angle: f.angle, t: f.atkDur * 0.45 });
      if (step === 2 && ['trovao', 'rafa', 'theo'].includes(f.charId)) {
        f.vx += Math.sin(f.angle) * 7; f.vz += Math.cos(f.angle) * 7;
      }
    } else if (ch.atkKind === 'spread') {
      this.pending.push({ owner: f, kind: 'spread', crit, step, fx,
        angle: f.angle, t: f.atkDur * 0.3 });
    } else {
      const projFx = {
        pyra: { burn: 2.4, burnDps: 5, knock: 4 },
        nevia: { slow: 1.8, knock: 2.5 },
        mare: { slow: 1.2, knock: 9 },
        luna: { stun: 0.28, knock: 3 },
        pri: { slow: 0.9, knock: 3 },
        leo: { blind: 0.7, knock: 3 },
        corrente: { slow: 0.8, knock: 4 },
      }[f.charId] || { knock: 3.5 };
      const fx2 = { ...projFx, step };
      if (step === 2) for (const k of ['burn', 'slow', 'stun', 'blind'])
        if (fx2[k]) fx2[k] *= 1.35;
      const delayK = ch.weapon === 'bow' ? 0.72
        : ch.role === 'mago' ? 0.6 : 0.42;
      this.pending.push({ owner: f, kind: 'shot', crit, step, fx,
        angle: f.angle, projFx: fx2, t: f.atkDur * delayK });
    }
  }

  spawnProjectile(owner, angle, speed, dmg, maxDist, pierce, fx, crit, kind) {
    const p = {
      id: ++projSeq, owner, kind: kind || 'shot',
      x: owner.x + Math.sin(angle) * 1.1,
      z: owner.z + Math.cos(angle) * 1.1, y: 1.7,
      vx: Math.sin(angle) * speed, vz: Math.cos(angle) * speed,
      dmg, life: maxDist / speed + 0.15, r: 0.85, pierce: !!pierce,
      fx: fx || {}, crit: !!crit, hit: false,
      bladePhase: kind === 'blade' ? 'fly' : null,
      maxDist, traveled: 1.1, groundT: 0,
    };
    this.projectiles.push(p);
    this.emit('projectile', { side: owner.side, projId: p.id,
      x: p.x, z: p.z, angle });
    return p;
  }

  /* compensação limitada: posição do alvo até ~150ms atrás */
  lagPos(f, backSec) {
    const target = this.elapsed - backSec;
    let best = null;
    for (const h of f.history) {
      if (h.t <= target) best = h; else break;
    }
    return best || { x: f.x, z: f.z };
  }

  executeStrike(st) {
    const f = st.owner, ch = f.ch, foe = this.foe(f);
    if (f.dead || f.stunT > 0 || this.finished) return;
    const fx = st.fx;
    const effRange = ch.range * fx.range;
    if (st.kind === 'grenade') {
      const spec = [
        { durK: 9, durMin: 0.45, durMax: 0.8, radius: 2.7, knock: 9 },
        { durK: 17, durMin: 0.3, durMax: 0.62, radius: 2.4, knock: 8 },
        { durK: 11, durMin: 0.45, durMax: 0.85, radius: 2.5, knock: 11 },
      ][st.step];
      const perpX = Math.cos(f.angle), perpZ = -Math.sin(f.angle);
      const throws = st.step === 2
        ? [{ x: st.tx + perpX * 1.9, z: st.tz + perpZ * 1.9, mult: 0.62 },
           { x: st.tx - perpX * 1.9, z: st.tz - perpZ * 1.9, mult: 0.62 }]
        : [{ x: st.tx, z: st.tz, mult: 1 }];
      for (const th of throws) {
        let gx = th.x, gz = th.z;
        const gq = Math.pow(gx / (ARENA_RX - 1), 2) + Math.pow(gz / (ARENA_RZ - 1), 2);
        if (gq > 1) { const s = 1 / Math.sqrt(gq); gx *= s; gz *= s; }
        this.bombs.push({ id: ++projSeq, owner: f, kind: 'grenade',
          fromX: f.x, fromZ: f.z, x: gx, z: gz, t: 0,
          dur: clamp(dist(f.x, f.z, gx, gz) / spec.durK, spec.durMin, spec.durMax),
          radius: spec.radius, dmg: ch.dmg * fx.dmg * th.mult,
          knock: spec.knock * fx.knock, crit: st.crit });
      }
    } else if (st.kind === 'bladeThrow') {
      f.bladeOut = true;
      this.spawnProjectile(f, st.angle, 34, ch.dmg * fx.dmg,
        effRange, false, { knock: 7 * fx.knock, step: 2 }, st.crit, 'blade');
    } else if (st.kind === 'spread') {
      const pellets = st.step === 2 ? 7 : 5;
      const spreadStep = [0.1, 0.14, 0.16][st.step];
      const pelletDmg = ch.dmg * fx.dmg * (st.step === 2 ? 0.72 : 1);
      for (let i = 0; i < pellets; i++) {
        const off = (i - (pellets - 1) / 2) * spreadStep;
        this.spawnProjectile(f, st.angle + off, 30, pelletDmg,
          effRange + 0.3, false, { knock: 2.2, step: st.step }, st.crit, 'pellet');
      }
    } else if (st.kind === 'shot') {
      let shots = [{ ang: st.angle, mult: 1, pierce: false }];
      if (f.charId === 'bia' && st.step === 1 && !st.second) {
        shots = [{ ang: st.angle - 0.07, mult: 0.5, pierce: false }];
        this.pending.push({ owner: f, kind: 'shot', crit: st.crit, step: 1,
          fx, angle: st.angle, projFx: st.projFx, second: true, t: 0.075 });
      } else if (f.charId === 'bia' && st.step === 1 && st.second)
        shots = [{ ang: st.angle + 0.07, mult: 0.5, pierce: false }];
      else if (f.charId === 'bia' && st.step === 2)
        shots = [{ ang: st.angle, mult: 1, pierce: true }];
      else if (f.charId === 'nina' && st.step === 2)
        shots = [{ ang: st.angle - 0.05, mult: 0.55, pierce: false },
                 { ang: st.angle + 0.05, mult: 0.55, pierce: false }];
      else if (f.charId === 'corrente' && st.step === 2)
        shots = [{ ang: st.angle, mult: 1, pierce: true }];
      const speed = ch.weapon === 'bow' ? 36 : 34;
      for (const sh of shots)
        this.spawnProjectile(f, sh.ang, speed, ch.dmg * fx.dmg * sh.mult,
          effRange + 0.3, sh.pierce, st.projFx, st.crit,
          ch.role === 'mago' ? 'magic' : 'shot');
    } else { /* melee | lance | cone */
      if (foe.dead) return;
      const arc = st.kind === 'melee' ? 1.25 * fx.arc
        : st.kind === 'lance' ? 0.34 * fx.arc
        : (ch.coneArc || 0.62) * fx.arc;
      /* acerto confere posição atual E a de ~120ms atrás (ping) */
      const positions = [{ x: foe.x, z: foe.z }, this.lagPos(foe, 0.12)];
      const hit = positions.some(pos => {
        const d = dist(f.x, f.z, pos.x, pos.z);
        const a = Math.atan2(pos.x - f.x, pos.z - f.z);
        return d <= effRange + 0.55 && angDiff(a, st.angle) < arc &&
          !losBlocked(f.x, f.z, pos.x, pos.z);
      });
      if (hit) {
        const knock = st.kind === 'melee'
          ? (f.charId === 'caio' ? 13 : 6.5) * fx.knock
          : st.kind === 'lance' ? 7 * fx.knock
          : (ch.coneKnock || 8) * fx.knock;
        this.dealDamage(foe, ch.dmg * fx.dmg, f, { crit: st.crit, knock,
          fromX: f.x, fromZ: f.z,
          slow: st.kind === 'cone'
            ? (f.charId === 'nox' ? 1.1 : (ch.coneSlow || 0)) : 0,
          blind: st.kind === 'cone' && f.charId === 'nox' ? 0.8 : 0 });
      }
    }
  }

  /* ---------------- esquiva universal ---------------- */
  doDash(f) {
    if (f.dead || f.stunT > 0 || f.rootT > 0 || f.leapT > 0 ||
        f.uDashT > 0 || f.dashCdT > 0 || f.exhaustedT > 0 ||
        this.finished) return false;
    const cost = dashCostOf(f.ch, f);
    if (f.stamina < cost) return false;
    let dx = f.input.mx, dz = f.input.mz;
    let len = Math.hypot(dx, dz);
    if (len < 0.15) { dx = f.lastMoveX; dz = f.lastMoveZ; len = Math.hypot(dx, dz) || 1; }
    f.uDashDx = dx / len; f.uDashDz = dz / len;
    f.uDashT = f.role.dashTime;
    f.dashCdT = f.role.dashCd * f.bs.dashCd;
    f.stamina -= cost;
    f.stamDelayT = 0.55;
    f.angle = Math.atan2(f.uDashDx, f.uDashDz);
    f.blocking = false;
    f.dashIFrameT = f.role.iframe;
    f.dashAge = 0;
    f.perfectUsed = false;
    f.invulnT = Math.max(f.invulnT, 0.2);
    this.emit('dodge', { side: f.side, x: f.x, z: f.z, angle: f.angle });
    return true;
  }

  /* ---------------- habilidade única ---------------- */
  doAbility(f) {
    if (f.dead || f.abiCd > 0 || f.stunT > 0 || f.blocking ||
        this.finished) return false;
    const ch = f.ch, foe = this.foe(f);
    const cost = manaCostOf(ch, f);
    if (f.mana < cost) return false;
    f.mana -= cost;
    f.abiCd = ch.abiCd * f.bs.abiCd;
    f.abiT = 0;
    if (f.invisT > 0 && !['bia', 'nox', 'igor'].includes(f.charId)) f.invisT = 0;
    if (!foe.dead) f.angle = Math.atan2(foe.x - f.x, foe.z - f.z);
    this.emit('ability', { side: f.side, charId: f.charId, x: f.x, z: f.z });
    const aoe = (r, dmg, opts) => {
      if (!foe.dead && dist(f.x, f.z, foe.x, foe.z) < r)
        this.dealDamage(foe, dmg, f, { fromX: f.x, fromZ: f.z, ...opts });
    };
    switch (f.charId) {
      case 'rafa': {
        f.dashT = 0.3;
        f.dashDx = Math.sin(f.angle); f.dashDz = Math.cos(f.angle);
        f.invulnT = Math.max(f.invulnT, 0.38);
        const px = f.x + f.dashDx * 7.5, pz = f.z + f.dashDz * 7.5;
        if (!foe.dead && dist(foe.x, foe.z, (f.x + px) / 2, (f.z + pz) / 2) < 4.6)
          this.dealDamage(foe, 24, f, { knock: 9, fromX: f.x, fromZ: f.z });
        break;
      }
      case 'bia': f.invisT = 4; f.critNext = true; break;
      case 'caio': f.shieldT = 4.5; aoe(8.5, 16, { knock: 20, stun: 0.7 }); break;
      case 'luna': aoe(9.5, 18, { stun: 0.55, slow: 1.2, knock: 6 }); break;
      case 'theo': {
        f.leapT = 0.62;
        f.leapFrom = { x: f.x, z: f.z };
        let lx = clamp(f.x + Math.sin(f.angle) * 10, -ARENA_RX + 1.5, ARENA_RX - 1.5);
        let lz = clamp(f.z + Math.cos(f.angle) * 10, -ARENA_RZ + 1.5, ARENA_RZ - 1.5);
        const lq = Math.pow(lx / (ARENA_RX - 1.5), 2) + Math.pow(lz / (ARENA_RZ - 1.5), 2);
        if (lq > 1) { const s = 1 / Math.sqrt(lq); lx *= s; lz *= s; }
        f.leapTo = { x: lx, z: lz };
        f.invulnT = Math.max(f.invulnT, 0.62);
        break;
      }
      case 'maya': {
        if (!foe.dead) {
          const d = dist(f.x, f.z, foe.x, foe.z);
          if (d < 13.5 && d > 0.5) {
            const pull = (d - 2.6) * 2.6;
            foe.vx += (f.x - foe.x) / d * pull;
            foe.vz += (f.z - foe.z) / d * pull;
            this.dealDamage(foe, 14, f, {});
          }
        }
        break;
      }
      case 'igor': {
        const sx = foe.dead ? f.x + Math.sin(f.angle) * 9 : foe.x;
        const sz = foe.dead ? f.z + Math.cos(f.angle) * 9 : foe.z;
        this.bombs.push({ id: ++projSeq, owner: f, kind: 'smoke',
          fromX: f.x, fromZ: f.z, x: sx, z: sz, t: 0, dur: 0.66,
          radius: 7, dmg: 8 });
        break;
      }
      case 'nina': f.turboT = 5; break;
      case 'otto': {
        const bx = foe.dead ? f.x + Math.sin(f.angle) * 11 : foe.x;
        const bz = foe.dead ? f.z + Math.cos(f.angle) * 11 : foe.z;
        this.bombs.push({ id: ++projSeq, owner: f, kind: 'backpack',
          fromX: f.x, fromZ: f.z, x: bx, z: bz, t: 0, dur: 0.78,
          radius: 6, dmg: 38 });
        break;
      }
      case 'zara': {
        if (!foe.dead && dist(f.x, f.z, foe.x, foe.z) < 19) {
          f.x = foe.x - Math.sin(foe.angle) * 2.4;
          f.z = foe.z - Math.cos(foe.angle) * 2.4;
          f.angle = Math.atan2(foe.x - f.x, foe.z - f.z);
        } else {
          f.x += Math.sin(f.angle) * 8;
          f.z += Math.cos(f.angle) * 8;
        }
        clampToArena(f);
        f.critNext = true;
        f.invulnT = Math.max(f.invulnT, 0.5);
        break;
      }
      case 'enzo': aoe(9, 18, { knock: 24, stun: 0.9 }); break;
      case 'pri': aoe(9.5, 12, { root: 2.4, slow: 1.4 }); this.heal(f, 26); break;
      case 'leo': {
        let cx = foe.dead ? f.x : foe.x, cz = foe.dead ? f.z : foe.z;
        const castD = dist(f.x, f.z, cx, cz);
        if (castD > 13) { cx = f.x + (cx - f.x) / castD * 13; cz = f.z + (cz - f.z) / castD * 13; }
        if (!foe.dead && dist(cx, cz, foe.x, foe.z) < 6.5)
          this.dealDamage(foe, 28, f, { knock: 7, blind: 1.1, fromX: cx, fromZ: cz });
        this.heal(f, 16);
        break;
      }
      case 'pyra': aoe(8.5, 24, { burn: 3, burnDps: 6, knock: 14 }); break;
      case 'nevia': {
        if (!foe.dead) {
          const nd = dist(f.x, f.z, foe.x, foe.z);
          if (nd < 9) this.dealDamage(foe, 14, f,
            { slow: 3, root: nd < 5 ? 1.15 : 0, knock: 5, fromX: f.x, fromZ: f.z });
        }
        break;
      }
      case 'mare': {
        if (!foe.dead) {
          const md = dist(f.x, f.z, foe.x, foe.z);
          const ma = Math.atan2(foe.x - f.x, foe.z - f.z);
          if (md < 11 && (angDiff(ma, f.angle) < 0.95 || md < 5.5))
            this.dealDamage(foe, 20, f, { knock: 30, slow: 2, fromX: f.x, fromZ: f.z });
        }
        break;
      }
      case 'nox':
        f.invisT = 3.5; f.critNext = true;
        aoe(8.5, 10, { blind: 2.5, slow: 2, knock: 6 });
        break;
      case 'trovao': {
        f.dashT = 0.34;
        f.dashDx = Math.sin(f.angle); f.dashDz = Math.cos(f.angle);
        f.invulnT = Math.max(f.invulnT, 0.42);
        const px = f.x + f.dashDx * 9, pz = f.z + f.dashDz * 9;
        if (!foe.dead && dist(foe.x, foe.z, (f.x + px) / 2, (f.z + pz) / 2) < 5)
          this.dealDamage(foe, 22, f, { knock: 12, fromX: f.x, fromZ: f.z });
        break;
      }
      case 'machado': aoe(6.2, 20, { knock: 16 }); break;
      case 'corrente': {
        if (!foe.dead && dist(f.x, f.z, foe.x, foe.z) < 14.5) {
          const cd = Math.max(0.5, dist(f.x, f.z, foe.x, foe.z));
          const pull = (cd - 2.4) * 3.2;
          foe.vx += (f.x - foe.x) / cd * pull;
          foe.vz += (f.z - foe.z) / cd * pull;
          this.dealDamage(foe, 10, f, { slow: 1.2 });
        }
        break;
      }
    }
    return true;
  }

  /* ---------------- tick ---------------- */
  step(dt) {
    if (this.finished) return;
    this.elapsed += dt;
    this.timeLeft -= dt;
    if (this.timeLeft <= 0) {
      this.timeLeft = 0;
      const [a, b] = this.fighters;
      this.finish(a.kills === b.kills ? -1 : (a.kills > b.kills ? 0 : 1), 'time');
      return;
    }
    for (const f of this.fighters) this.stepFighter(f, dt);
    /* golpes pendentes (sai no meio da animação, igual ao local) */
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const st = this.pending[i];
      st.t -= dt;
      if (st.t <= 0) { this.pending.splice(i, 1); this.executeStrike(st); }
    }
    this.stepProjectiles(dt);
    this.stepBombs(dt);
    for (const d of this.drops) {
      if (!d.active) {
        d.timer -= dt;
        if (d.timer <= 0) { d.active = true; this.emit('drop_back', { x: d.x, z: d.z }); }
      }
    }
    for (const f of this.fighters) {
      f.history.push({ t: this.elapsed, x: f.x, z: f.z });
      while (f.history.length && f.history[0].t < this.elapsed - 0.3)
        f.history.shift();
    }
  }

  stepFighter(f, dt) {
    for (const k of ['atkCd', 'abiCd', 'stunT', 'slowT', 'rootT', 'shieldT',
      'turboT', 'blindT', 'invulnT', 'dashCdT', 'stamDelayT', 'exhaustedT',
      'dashIFrameT', 'invisT']) {
      if (f[k] > 0) f[k] = Math.max(0, f[k] - dt);
    }
    if (!f.dead && f.burnT > 0) {
      f.burnT = Math.max(0, f.burnT - dt);
      f.burnTick -= dt;
      if (f.burnTick <= 0) {
        f.burnTick = 0.5;
        const burnDmg = Math.max(1, Math.round(f.burnDps * 0.5 *
          f.bs.taken * f.bs.takenMagic * (f.shieldT > 0 ? 0.3 : 1)));
        f.hp -= burnDmg;
        this.emit('damage', { side: f.side,
          from: f.burnBy ? f.burnBy.side : -1, amount: burnDmg,
          blocked: false, burn: true, x: f.x, z: f.z });
        if (f.hp <= 0) this.kill(f, f.burnBy && !f.burnBy.dead ? f.burnBy : null);
      }
      if (f.burnT === 0) { f.burnDps = 0; f.burnBy = null; }
    }
    if (!f.dead) {
      if (f.stamDelayT <= 0)
        f.stamina = Math.min(f.maxStamina,
          f.stamina + f.role.stamRegen * f.bs.stamRegen * dt);
      f.mana = Math.min(f.maxMana,
        f.mana + f.role.manaRegen * f.bs.manaRegen * dt);
    }
    if (f.uDashT > 0) f.dashAge += dt;
    if (f.atkT >= 0) { f.atkT += dt / f.atkDur; if (f.atkT >= 1) f.atkT = -1; }
    if (f.abiT >= 0) { f.abiT += dt / 0.62; if (f.abiT >= 1) f.abiT = -1; }
    if (f.dead) {
      f.blocking = false; f.wantBlock = false;
      f.queuedDodge = f.queuedAbility = false;
      f.respawnT -= dt;
      if (f.respawnT <= 0 && !this.finished) this.respawn(f);
      return;
    }
    const canMove = f.stunT <= 0 && f.rootT <= 0 && f.leapT <= 0;
    let mx = canMove ? f.input.mx : 0;
    let mz = canMove ? f.input.mz : 0;
    f.wantBlock = f.input.blk;
    if (f.queuedDodge) { f.queuedDodge = false; this.doDash(f); }
    if (f.queuedAbility) { f.queuedAbility = false; this.doAbility(f); }
    if (f.input.atk && canMove) this.doAttack(f);
    if (!f.wantBlock) f.blockLock = false;
    if (f.stunT > 0) f.wantBlock = false;
    f.blocking = f.wantBlock && !f.blockLock && f.stunT <= 0 &&
      f.exhaustedT <= 0 && f.stamina > 0 && f.uDashT <= 0 &&
      f.leapT <= 0 && f.atkT < 0 && f.abiT < 0;
    if (f.blocking) {
      f.stamina -= f.role.blockDrain * f.bs.blockDrain * dt;
      f.stamDelayT = Math.max(f.stamDelayT, 0.45);
      if (f.stamina <= 0) { f.stamina = 0; this.guardBreak(f); }
    }
    if (Math.abs(mx) > 0.12 || Math.abs(mz) > 0.12) {
      f.lastMoveX = mx; f.lastMoveZ = mz;
    }
    let speed = this.speedOf(f);
    if (f.blocking) speed *= f.role.blockMove;
    if (f.exhaustedT > 0) speed *= 0.55;
    const accel = 10;
    f.vx += (mx * speed - f.vx) * Math.min(1, accel * dt);
    f.vz += (mz * speed - f.vz) * Math.min(1, accel * dt);
    if (f.uDashT > 0) {
      f.uDashT -= dt;
      f.vx = f.uDashDx * f.role.dashSpeed;
      f.vz = f.uDashDz * f.role.dashSpeed;
    }
    if (f.dashT > 0) {
      f.dashT -= dt;
      f.vx = f.dashDx * 30; f.vz = f.dashDz * 30;
    }
    if (f.leapT > 0) {
      f.leapT -= dt;
      const k = 1 - Math.max(0, f.leapT) / 0.62;
      f.x = f.leapFrom.x + (f.leapTo.x - f.leapFrom.x) * k;
      f.z = f.leapFrom.z + (f.leapTo.z - f.leapFrom.z) * k;
      f.y = Math.sin(k * Math.PI) * 4.6;
      f.vx = 0; f.vz = 0;
      if (f.leapT <= 0) {
        f.y = 0;
        const foe = this.foe(f);
        if (!foe.dead && dist(f.x, f.z, foe.x, foe.z) < 6.4)
          this.dealDamage(foe, 26, f, { knock: 13, fromX: f.x, fromZ: f.z });
        this.emit('leap_land', { side: f.side, x: f.x, z: f.z });
      }
    } else {
      f.x += f.vx * dt;
      f.z += f.vz * dt;
      f.y = Math.max(0, f.y - dt * 9);
    }
    clampToArena(f);
    const foe = this.foe(f);
    if (!foe.dead) {
      const d = dist(f.x, f.z, foe.x, foe.z);
      if (d < 1.55 && d > 0.001) {
        f.x += (f.x - foe.x) / d * (1.55 - d) * 0.5;
        f.z += (f.z - foe.z) / d * (1.55 - d) * 0.5;
        clampToArena(f);
      }
    }
    const spd = Math.hypot(f.vx, f.vz);
    if (spd > 1.6 && f.atkT < 0) {
      /* vira pra direção do movimento, suave */
      const target = Math.atan2(f.vx, f.vz);
      let diff = target - f.angle;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      f.angle += diff * Math.min(1, dt * 12);
    }
    for (const d of this.drops) {
      if (!d.active || f.hp >= f.maxHp) continue;
      if (dist(f.x, f.z, d.x, d.z) < 2.1) {
        this.heal(f, Math.round(f.maxHp * 0.25));
        d.active = false; d.timer = 18;
        this.emit('drop_taken', { side: f.side, x: d.x, z: d.z });
        break;
      }
    }
  }

  stepProjectiles(dt) {
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      const foe = this.foe(p.owner);
      let dead = false;
      if (p.kind === 'blade') {
        if (p.bladePhase === 'fly') {
          const spd = Math.hypot(p.vx, p.vz);
          p.traveled += spd * dt;
          p.x += p.vx * dt; p.z += p.vz * dt;
          if (p.traveled >= p.maxDist) { p.bladePhase = 'fall'; }
        } else if (p.bladePhase === 'fall') {
          p.y -= 55 * dt * dt * 10;
          p.x += p.vx * dt * 0.25; p.z += p.vz * dt * 0.25;
          if (p.y <= 0.55) { p.y = 0.55; p.bladePhase = 'ground'; p.groundT = 0.3; }
        } else {
          p.groundT -= dt;
          if (p.groundT <= 0) { p.owner.bladeOut = false; dead = true; }
        }
      } else {
        p.life -= dt;
        p.x += p.vx * dt; p.z += p.vz * dt;
        const q = Math.pow(p.x / ARENA_RX, 2) + Math.pow(p.z / ARENA_RZ, 2);
        if (p.life <= 0 || q > 1.12) dead = true;
      }
      if (!dead && p.bladePhase !== 'fall' && p.bladePhase !== 'ground') {
        for (const o of PILLARS) {
          if (dist(p.x, p.z, o.x, o.z) < o.r * 0.9) {
            if (p.kind === 'blade') p.bladePhase = 'fall'; else dead = true;
            break;
          }
        }
        if (!dead) for (const w of WALLS) {
          if (pointSeg(p.x, p.z, w.x1, w.z1, w.x2, w.z2).d < w.r) {
            if (p.kind === 'blade') p.bladePhase = 'fall'; else dead = true;
            break;
          }
        }
      }
      if (!dead && !p.hit && !foe.dead && p.bladePhase !== 'fall' &&
          p.bladePhase !== 'ground') {
        if (dist(p.x, p.z, foe.x, foe.z) < p.r + 0.55 &&
            Math.abs(foe.y + 1.7 - p.y) < 2.4) {
          const fx = p.fx || {};
          const res = this.dealDamage(foe, p.dmg, p.owner,
            { crit: p.crit, knock: fx.knock || 3.5, burn: fx.burn,
              burnDps: fx.burnDps, slow: fx.slow, stun: fx.stun,
              blind: fx.blind, fromX: p.x - p.vx * 0.1,
              fromZ: p.z - p.vz * 0.1 });
          p.hit = true;
          if (res !== 'dodged' && res !== false &&
              p.owner.charId === 'pyra' && fx.burn) {
            /* respingo da Fênix é contra grupo; no 1v1 não há terceiro */
          }
          if (!p.pierce && res !== 'dodged') {
            if (p.kind === 'blade') p.bladePhase = 'fall';
            else dead = true;
          }
        }
      }
      if (dead) this.projectiles.splice(i, 1);
    }
  }

  stepBombs(dt) {
    for (let i = this.bombs.length - 1; i >= 0; i--) {
      const b = this.bombs[i];
      b.t += dt;
      if (b.t < b.dur) continue;
      this.bombs.splice(i, 1);
      const foe = this.foe(b.owner);
      this.emit('bomb', { side: b.owner.side, kind: b.kind,
        x: b.x, z: b.z, radius: b.radius });
      if (foe.dead) continue;
      const d = dist(b.x, b.z, foe.x, foe.z);
      if (b.kind === 'smoke') {
        if (d < b.radius) {
          foe.blindT = Math.max(foe.blindT, 3.5);
          this.dealDamage(foe, b.dmg, b.owner,
            { slow: 3.5, fromX: b.x, fromZ: b.z });
        }
        if (!b.owner.dead)
          b.owner.invisT = Math.max(b.owner.invisT, 1.4);
      } else if (b.kind === 'grenade') {
        if (d < b.radius + 0.4)
          this.dealDamage(foe, b.dmg * (d < b.radius * 0.55 ? 1 : 0.65),
            b.owner, { crit: b.crit, knock: b.knock || 9,
              fromX: b.x, fromZ: b.z });
      } else { /* backpack */
        if (d < b.radius)
          this.dealDamage(foe, b.dmg, b.owner,
            { knock: 16, fromX: b.x, fromZ: b.z });
      }
    }
  }

  snapshotFighter(f) {
    const r2 = v => Math.round(v * 100) / 100;
    return {
      side: f.side, x: r2(f.x), z: r2(f.z), y: r2(f.y),
      vx: r2(f.vx), vz: r2(f.vz), angle: r2(f.angle),
      hp: Math.max(0, Math.round(f.hp)), maxHp: f.maxHp,
      stamina: Math.round(f.stamina), maxStamina: f.maxStamina,
      mana: Math.round(f.mana), maxMana: f.maxMana,
      blocking: f.blocking, dead: f.dead,
      respawnT: Math.round(f.respawnT * 10) / 10,
      atkT: f.atkT < 0 ? -1 : r2(f.atkT), atkStep: f.atkStep,
      abiT: f.abiT < 0 ? -1 : r2(f.abiT),
      abiCd: Math.round(f.abiCd * 10) / 10,
      comboStep: f.comboStep,
      stun: f.stunT > 0, slow: f.slowT > 0, root: f.rootT > 0,
      invis: f.invisT > 0, shield: f.shieldT > 0, turbo: f.turboT > 0,
      exhausted: f.exhaustedT > 0, invuln: f.invulnT > 0,
      dashing: f.uDashT > 0 || f.dashT > 0, bladeOut: f.bladeOut,
      kills: f.kills, deaths: f.deaths,
    };
  }
  snapshot() {
    const r2 = v => Math.round(v * 100) / 100;
    return {
      timeLeft: Math.max(0, Math.round(this.timeLeft * 10) / 10),
      score: [this.fighters[0].kills, this.fighters[1].kills],
      fighters: this.fighters.map(f => this.snapshotFighter(f)),
      projectiles: this.projectiles.map(p => ({
        id: p.id, owner: p.owner.side, kind: p.kind,
        x: r2(p.x), z: r2(p.z), y: r2(p.y),
        vx: r2(p.vx), vz: r2(p.vz),
      })),
      bombs: this.bombs.map(b => ({
        id: b.id, owner: b.owner.side, kind: b.kind,
        fromX: r2(b.fromX), fromZ: r2(b.fromZ),
        x: r2(b.x), z: r2(b.z), radius: b.radius,
        progress: Math.min(1, Math.round(b.t / b.dur * 100) / 100),
      })),
      drops: this.drops.map(d => ({ x: d.x, z: d.z, active: d.active })),
    };
  }
}

module.exports = {
  CHARS, CHAR_IDS, FREE_FIGHTERS, ROLES, BUILDS,
  sanitizeBuilds, buildStats, validatePick, goldForResult,
  DuelSim, TICK_MS, SPAWNS,
  newMatchId: () => 'duel_' + crypto.randomBytes(8).toString('hex'),
};
