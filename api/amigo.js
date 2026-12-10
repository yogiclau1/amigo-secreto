// Amigo Secreto by Florece — servidor para Vercel. Guarda los datos en Supabase (tabla amigo_docs).
// Variables que pones en Vercel: SUPABASE_URL y SUPABASE_SECRET_KEY (la que empieza con sb_secret_).
import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

const HARD_MAX = 200;
const MASTER = 'principal';
const gkey = g => 'g-' + g;

class UserError extends Error {}
const fail = msg => { throw new UserError(msg); };
const cut = (s, max) => [...String(s ?? '').trim()].slice(0, max).join('');
const validG = g => /^[a-z0-9-]{3,40}$/.test(g);

function hash(pin) {
  const salt = randomBytes(16).toString('hex');
  return salt + ':' + scryptSync(String(pin), salt, 32).toString('hex');
}
function verify(pin, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, h] = stored.split(':');
  const a = scryptSync(String(pin ?? ''), salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ---------- Base de datos (Supabase) ---------- */
export const db = {
  async req(path, opts = {}) {
    const url = (process.env.SUPABASE_URL || '').trim(), key = (process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!url || !key) throw new UserError('Falta conectar Supabase: revisa las variables en Vercel.');
    // Las claves nuevas (sb_secret_...) van solo en "apikey"; las antiguas (eyJ...) también en Authorization.
    const auth = key.startsWith('eyJ') ? { Authorization: 'Bearer ' + key } : {};
    const r = await fetch(url.replace(/\/$/, '') + '/rest/v1/' + path, {
      ...opts, headers: { apikey: key, ...auth, 'Content-Type': 'application/json', ...(opts.headers || {}) }
    });
    const t = await r.text();
    if (!r.ok) { const e = new Error('db ' + r.status + ' ' + t); e.status = r.status; throw e; }
    return t ? JSON.parse(t) : null;
  },
  async get(id) {
    const rows = await db.req('amigo_docs?select=data,version&id=eq.' + encodeURIComponent(id));
    return rows[0] || null;
  },
  async many(prefix) {
    return db.req('amigo_docs?select=id,data&id=like.' + encodeURIComponent(prefix + '*'));
  },
  async insert(id, data) {
    await db.req('amigo_docs', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ id, data, version: 1 }) });
  },
  async update(id, version, data) {
    const rows = await db.req('amigo_docs?id=eq.' + encodeURIComponent(id) + '&version=eq.' + version,
      { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ data, version: version + 1, updated_at: new Date().toISOString() }) });
    return rows.length > 0;
  },
  async remove(id) {
    await db.req('amigo_docs?id=eq.' + encodeURIComponent(id), { method: 'DELETE' });
  }
};

// Lee un documento, deja que fn lo cambie y lo guarda; si otra persona lo cambió al mismo tiempo, reintenta.
async function withDoc(id, def, fn) {
  for (let i = 0; i < 8; i++) {
    const row = await db.get(id);
    const D = row ? structuredClone(row.data) : def();
    const ctx = { changed: false };
    const out = await fn(D, ctx);
    if (!ctx.changed) return out;
    if (row) { if (await db.update(id, row.version, D)) return out; }
    else {
      try { await db.insert(id, D); return out; }
      catch (e) { if (e.status !== 409) throw e; }
    }
    await new Promise(r => setTimeout(r, 40 + Math.random() * 120));
  }
  fail('Hay mucha gente usando la app ahora. Intenta otra vez.');
}

/* ---------- Datos iniciales ---------- */
const defcfg = () => ({ yape: '963760207', yname: '', wa: '963760207', qr: '', free: 5,
  plans: [{ id: 'familiar', name: 'Familiar', max: 25, price: 15 },
          { id: 'grande', name: 'Grande', max: 60, price: 30 },
          { id: 'mega', name: 'Empresa', max: 200, price: 60 }] });
const mdefault = () => ({ pin: '', groups: [], pays: [], cfg: defcfg() });
const blank = (pin = '', name = '', max = 5, plan = 'Gratis') => ({ pin, max, plan,
  ev: { name, budget: '', date: '', place: '' }, phase: 'inscripcion', people: [], pairs: {}, hints: [] });

/* ---------- Ayudas ---------- */
const idx = (D, id) => D.people.findIndex(p => p.id === id);
const pub = p => ({ id: p.id, name: p.name, emoji: p.profile?.emoji || '🎁', done: !!p.profile?.done });
const empty = o => !o || (Array.isArray(o) ? !o.length : !Object.keys(o).length);
function auth(D, b) {
  const i = idx(D, String(b.id ?? ''));
  if (i < 0 || D.people[i].code !== String(b.code ?? '')) fail('Código incorrecto. Revisa el que te mandó quien organiza.');
  return i;
}
function me(D, i) {
  const p = D.people[i];
  const out = { me: { id: p.id, name: p.name, profile: empty(p.profile) ? {} : p.profile, guess: p.guess ?? null } };
  const tid = D.pairs?.[p.id];
  if (tid) { const t = D.people[idx(D, tid)]; out.target = { id: t.id, name: t.name, profile: empty(t.profile) ? {} : t.profile }; }
  const rev = D.phase === 'revelado';
  out.inbox = []; out.sent = [];
  for (const h of D.hints) {
    if (h.to === p.id) out.inbox.push({ text: h.text, t: h.t, ...(rev ? { from: h.from } : {}) });
    if (h.from === p.id) out.sent.push({ text: h.text, t: h.t });
  }
  return out;
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function draw(D) {
  const ids = D.people.map(p => p.id);
  if (ids.length < 3) fail('Se necesitan al menos 3 participantes.');
  const no = Object.fromEntries(D.people.map(p => [p.id, p.no || '']));
  for (let t = 0; t < 5000; t++) {
    const r = shuffle([...ids]);
    if (ids.every((g, k) => r[k] !== g && r[k] !== no[g] && no[r[k]] !== g)) {
      D.pairs = Object.fromEntries(ids.map((g, k) => [g, r[k]])); return;
    }
  }
  fail('No se pudo sortear con esas parejas. Quita algún "No le toca a".');
}
function slug(name) {
  const s = String(name).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (s || 'grupo').slice(0, 24) + '-' + randomBytes(2).toString('hex');
}
const masterOk = (M, pin) => !!M && M.pin !== '' && verify(pin, M.pin);
const pubcfg = c => ({ yape: c.yape, yname: c.yname, wa: c.wa, qr: c.qr, free: +c.free, plans: c.plans });
const now = () => Math.floor(Date.now() / 1000);
const mkPerson = name => ({ id: randomBytes(4).toString('hex'), name, code: String(randomInt(1000, 10000)), no: '', profile: {}, guess: null });

/* ---------- Panel principal, clientes nuevos y tu panel ---------- */
async function masterAction(a, b) {
  return withDoc(MASTER, mdefault, async (M, ctx) => {
    if (!M.cfg) { M.cfg = defcfg(); M.pays = []; ctx.changed = true; }
    if (a === 'mstate') return { setup: M.pin !== '', cfg: pubcfg(M.cfg) };

    if (a === 'msetpin') {
      if (M.pin !== '') fail('La clave principal ya fue creada.');
      const pin = String(b.pin ?? '');
      if (pin.length < 4) fail('La clave debe tener al menos 4 caracteres.');
      M.pin = hash(pin); ctx.changed = true;
      return { ok: true };
    }

    if (a === 'create') {
      if (b.web) fail('No se pudo crear.');
      const name = cut(b.name, 60), pin = String(b.pin ?? '');
      if (!name) fail('Ponle un nombre a tu grupo.');
      if (pin.length < 4) fail('Tu clave debe tener al menos 4 letras o números.');
      if (M.groups.filter(x => x.by === 'cliente' && x.t > now() - 3600).length > 40) fail('Hay muchos grupos nuevos ahora. Intenta en un rato.');
      if (M.groups.length >= 1000) fail('Por ahora no se pueden crear más grupos.');
      const id = slug(name);
      if (!b._made) { await db.insert(gkey(id), blank(hash(pin), name, +M.cfg.free, 'Gratis')); b._made = id; }
      M.groups.push({ id: b._made, name, t: now(), by: 'cliente' }); ctx.changed = true;
      return { id: b._made };
    }

    if (a === 'payreq') {
      const gid = String(b.gid ?? '');
      const row = validG(gid) ? await db.get(gkey(gid)) : null;
      if (!row) fail('No encontré tu grupo.');
      const G = row.data;
      if (!G.pin || !verify(b.gpin, G.pin)) fail('Clave incorrecta.');
      const plan = M.cfg.plans.find(p => p.id === b.plan);
      if (!plan) fail('Elige un plan.');
      const op = cut(b.op, 30);
      if (!op) fail('Escribe el número de operación de tu Yape.');
      M.pays = M.pays.filter(x => !(x.gid === gid && x.status === 'pendiente'));
      M.pays.push({ gid, gname: G.ev.name, plan: plan.id, pname: plan.name, price: plan.price, op, who: cut(b.who, 60), t: now(), status: 'pendiente' });
      M.pays = M.pays.slice(-300); ctx.changed = true;
      return { ok: true };
    }

    if (a === 'paystatus') {
      const x = [...M.pays].reverse().find(x => x.gid === String(b.gid ?? ''));
      return x ? { status: x.status, pname: x.pname } : { status: '' };
    }

    if (a !== 'madm') fail('Acción desconocida.');
    if (!masterOk(M, b.pin)) fail('Clave principal incorrecta.');
    const op = b.op || 'view';

    if (op === 'create') {
      const name = cut(b.name, 60);
      if (!name) fail('Ponle un nombre al grupo.');
      const gp = String(b.gpin ?? '');
      if (gp !== '' && gp.length < 4) fail('La clave del grupo debe tener al menos 4 caracteres.');
      if (!b._made) { b._made = slug(name); await db.insert(gkey(b._made), blank(gp ? hash(gp) : '', name, HARD_MAX, 'Sin límite')); }
      M.groups.push({ id: b._made, name, t: now(), by: 'tú' }); ctx.changed = true;
    } else if (op === 'del') {
      const id = String(b.id ?? '');
      M.groups = M.groups.filter(x => x.id !== id);
      if (validG(id)) await db.remove(gkey(id));
      ctx.changed = true;
    } else if (op === 'activate' || op === 'reject') {
      const P = M.pays[+b.k];
      if (!P) fail('No encontré ese pago.');
      if (op === 'activate') {
        const plan = M.cfg.plans.find(p => p.id === P.plan);
        if (!plan) fail('Ese plan ya no existe.');
        if (!validG(P.gid) || !(await db.get(gkey(P.gid)))) fail('Ese grupo ya no existe.');
        await withDoc(gkey(P.gid), blank, (D, c) => { D.max = Math.max(+plan.max, D.people.length); D.plan = plan.name; c.changed = true; });
        P.status = 'activado';
      } else P.status = 'rechazado';
      ctx.changed = true;
    } else if (op === 'cfg') {
      const c = b.cfg || {};
      M.cfg.yape = cut(String(c.yape ?? '').replace(/\D/g, ''), 12);
      M.cfg.wa = cut(String(c.wa ?? '').replace(/\D/g, ''), 12);
      M.cfg.yname = cut(c.yname, 60);
      M.cfg.free = Math.max(3, Math.min(50, parseInt(c.free) || 5));
      if ('qr' in c) {
        const qr = String(c.qr ?? '');
        if (qr && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(qr) || qr.length > 400000)) fail('La imagen del QR no es válida o pesa mucho.');
        M.cfg.qr = qr;
      }
      for (const p of M.cfg.plans) {
        const q = c.plans?.[p.id];
        if (q) { p.price = Math.max(0, parseFloat(q.price) || 0); p.max = Math.max(3, Math.min(HARD_MAX, parseInt(q.max) || 3)); }
      }
      ctx.changed = true;
    }

    const docs = Object.fromEntries((await db.many('g-')).map(r => [r.id, r.data]));
    const list = [...M.groups].reverse().map(x => {
      const G = docs[gkey(x.id)];
      return { id: x.id, name: G?.ev?.name || x.name, n: G ? G.people.length : 0, max: G?.max ?? 0, plan: G?.plan || '',
               phase: G?.phase || 'inscripcion', by: x.by || 'tú', t: x.t };
    });
    return { groups: list, pays: M.pays.map((x, k) => ({ ...x, k })).reverse(), cfg: pubcfg(M.cfg) };
  });
}

/* ---------- Un grupo ---------- */
async function groupAction(g, a, b) {
  if (!validG(g) || !(await db.get(gkey(g)))) fail('Este grupo no existe. Pide el link otra vez a quien organiza.');
  const M = (await db.get(MASTER))?.data;

  return withDoc(gkey(g), blank, (D, ctx) => {
    D.pairs = D.pairs && !Array.isArray(D.pairs) ? D.pairs : {};
    switch (a) {
      case 'state': {
        const out = { ev: D.ev, phase: D.phase, people: D.people.map(pub), hints: D.hints.length };
        if (D.phase === 'revelado') {
          out.pairs = D.pairs;
          out.guesses = Object.fromEntries(D.people.map(p => [p.id, p.guess ?? null]));
        }
        return out;
      }
      case 'login': return me(D, auth(D, b));
      case 'profile': {
        const i = auth(D, b), f = b.profile || {}, p = {};
        for (const [k, m] of Object.entries({ emoji: 8, polo: 20, zapato: 10, color: 40, encanta: 200, odia: 200, w1: 120, w2: 120, w3: 120,
          dulce: 20, bebida: 20, lugar: 20, estilo: 20, frase: 120 })) p[k] = cut(f[k], m);
        p.done = true;
        D.people[i].profile = p; ctx.changed = true;
        return me(D, i);
      }
      case 'hint': {
        const i = auth(D, b);
        if (!['sorteado', 'adivinanza'].includes(D.phase)) fail('Las pistas se mandan después del sorteo.');
        const txt = cut(b.text, 200);
        if (!txt) fail('Escribe tu pista.');
        const from = D.people[i].id;
        if (D.hints.filter(h => h.from === from).length >= 15) fail('Ya mandaste 15 pistas. ¡Guarda algo de misterio!');
        D.hints.push({ from, to: D.pairs[from], text: txt, t: now() }); ctx.changed = true;
        return me(D, i);
      }
      case 'guess': {
        const i = auth(D, b);
        if (D.phase !== 'adivinanza') fail('Las adivinanzas no están abiertas.');
        const gs = String(b.guess ?? '');
        if (idx(D, gs) < 0 || gs === D.people[i].id) fail('Elige a otra persona.');
        D.people[i].guess = gs; ctx.changed = true;
        return me(D, i);
      }
      case 'adm': {
        const isMaster = masterOk(M, b.pin);
        if (!isMaster && !(D.pin && verify(b.pin, D.pin))) fail('Clave incorrecta.');
        const op = b.op || 'view', ins = D.phase === 'inscripcion', max = +(D.max ?? HARD_MAX);
        let msg = '';
        if (op === 'ev') {
          for (const [k, m] of Object.entries({ name: 80, budget: 30, date: 10, place: 80 })) D.ev[k] = cut(b.ev?.[k], m);
          ctx.changed = true;
        } else if (op === 'add') {
          if (!ins) fail('Para agregar gente, primero deshaz el sorteo.');
          let added = 0, full = 0; const skip = [];
          for (let nm of String(b.names ?? '').split(/[\r\n,;]+/)) {
            nm = cut(nm.replace(/^\s*[\d\-.)•*]+\s*/u, ''), 40);
            if (!nm) continue;
            if (D.people.some(p => p.name.toLowerCase() === nm.toLowerCase())) { skip.push(nm); continue; }
            if (D.people.length >= max) { full++; continue; }
            D.people.push(mkPerson(nm)); added++;
          }
          if (added) ctx.changed = true;
          if (!added && full) fail(`Tu plan permite hasta ${max} personas. Amplía tu grupo para agregar más.`);
          msg = `Agregué ${added}` + (full ? `. Faltaron ${full}: tu plan llega a ${max}` : '') + (skip.length ? '. Ya estaban: ' + skip.slice(0, 5).join(', ') : '');
        } else if (op === 'del') {
          if (!ins) fail('Para quitar gente, primero deshaz el sorteo.');
          const id = String(b.id ?? '');
          D.people = D.people.filter(p => p.id !== id);
          for (const p of D.people) if (p.no === id) p.no = '';
          ctx.changed = true;
        } else if (op === 'no') {
          if (!ins) fail('Primero deshaz el sorteo.');
          const i = idx(D, String(b.id ?? ''));
          if (i < 0) fail('No encontré a esa persona.');
          D.people[i].no = String(b.no ?? ''); ctx.changed = true;
        } else if (op === 'draw') {
          draw(D); D.hints = [];
          for (const p of D.people) p.guess = null;
          D.phase = 'sorteado'; ctx.changed = true;
        } else if (op === 'unsort') {
          D.pairs = {}; D.hints = []; D.phase = 'inscripcion';
          for (const p of D.people) p.guess = null;
          ctx.changed = true;
        } else if (op === 'phase') {
          const ph = String(b.phase ?? '');
          if (!['sorteado', 'adivinanza', 'revelado'].includes(ph) || empty(D.pairs)) fail('Primero haz el sorteo.');
          D.phase = ph; ctx.changed = true;
        } else if (op === 'reset') {
          Object.assign(D, blank(D.pin, D.ev.name, D.max ?? HARD_MAX, D.plan || '')); ctx.changed = true;
        }
        return { ev: D.ev, phase: D.phase, msg, max: +(D.max ?? HARD_MAX), plan: D.plan || '', client: !!D.pin && !isMaster,
          people: D.people.map(p => ({ id: p.id, name: p.name, code: p.code, no: p.no || '', done: !!p.profile?.done, guessed: !!p.guess })),
          hints: D.hints.length };
      }
      default: fail('Acción desconocida.');
    }
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Usa POST.' });
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b && typeof b === 'object' ? b : {};
  try {
    const a = b.a || 'mstate', g = String(b.g ?? '');
    const out = g === '' ? await masterAction(a, b) : await groupAction(g, a, b);
    res.status(200).json(out);
  } catch (e) {
    if (e instanceof UserError) return res.status(200).json({ error: e.message });
    console.error(e);
    res.status(200).json({ error: 'Algo falló en el servidor. Intenta otra vez en un momento.' });
  }
}
