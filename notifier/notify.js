// Envía los avisos push de "Nuestra casa". De reserva: los envía Google Apps Script cada 5 minutos; esto solo se lanza a mano.
// Necesita la variable FIREBASE_SERVICE_ACCOUNT con el JSON de la cuenta de servicio.
const { createHash } = require('crypto');
const admin = require('firebase-admin');

// Los registros de este repositorio son públicos: nunca se escribe en ellos la clave ni datos de la familia.
const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!raw) { console.log('Aún no está puesto el secreto FIREBASE_SERVICE_ACCOUNT: no se envía nada.'); process.exit(0); }
let sa;
try { sa = JSON.parse(raw); } catch { sa = null; }
if (!sa || !sa.project_id || !sa.private_key) { console.error('El secreto FIREBASE_SERVICE_ACCOUNT está incompleto. Hay que volver a pegar todo el contenido del archivo .json.'); process.exit(1); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const APP_URL = `https://${sa.project_id}.firebaseapp.com`;

const TZ = 'Europe/Madrid';
const REMINDER_HOUR = 18; // hora del recordatorio de tareas
const cut = (s, n = 120) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function madrid() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const dt = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day));
  const wd = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - wd);
  const p = n => String(n).padStart(2, '0');
  return { today, hour: +parts.hour, weekday: wd, week: `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}` };
}

async function send(fid, members, tokensByUid, uids, kind, title, body, hash, tag) {
  const list = [];
  for (const u of new Set(uids)) {
    const m = members[u];
    if (!m || (m.notif || {})[kind] === false) continue;
    for (const t of tokensByUid[u] || []) list.push(t);
  }
  if (!list.length) return 0;
  const res = await admin.messaging().sendEachForMulticast({
    tokens: list.map(d => d.id),
    notification: { title: cut(title, 60), body: cut(body) },
    webpush: {
      notification: { icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', tag, renotify: true },
      fcmOptions: { link: `${APP_URL}/#${hash}` }
    }
  });
  await Promise.all(res.responses.map((r, i) => {
    const code = (r.error && r.error.code) || '';
    return (!r.success && /not-registered|invalid-registration-token|invalid-argument/.test(code)) ? list[i].ref.delete() : null;
  }));
  return res.successCount;
}

(async () => {
  const stateRef = db.doc('system/notifier');
  const state = (await stateRef.get()).data() || {};
  const now = Date.now();
  const since = state.lastRun || now - 15 * 60 * 1000;
  console.log(state.lastRun ? `Última revisión: hace ${((now - state.lastRun) / 60000).toFixed(1)} min` : 'Primera revisión');
  const M = madrid();
  const remindNow = M.hour >= REMINDER_HOUR && state.remindDay !== M.today;
  // Ganadores: domingo y último día del mes a las 21:00 (igual que CLOSE_HOUR en public/app.js)
  const nextDay = new Date(M.today + 'T12:00:00Z'); nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const monthEnd = nextDay.getUTCDate() === 1;
  const winNow = M.hour >= 21 && (M.weekday === 6 || monthEnd) && state.winDay !== M.today;
  // Citas de mañana: un aviso la tarde de antes
  const calNow = M.hour >= 20 && state.calDay !== M.today;
  const tomorrow = nextDay.toISOString().slice(0, 10), tmd = tomorrow.slice(5), leapless = nextDay.getUTCFullYear() % 4 !== 0;
  const sameDay = md => !!md && (md === '02-29' && leapless ? '02-28' : md) === tmd;
  const isTomorrow = e => { // la misma regla que occursOn en public/app.js
    if (!e.date || tomorrow < e.date || (e.skip || []).includes(tomorrow)) return false;
    if (e.rep === 'week') return (!e.until || tomorrow <= e.until) && (e.days || []).includes((nextDay.getUTCDay() + 6) % 7);
    if (e.rep === 'year') return sameDay(e.date.slice(5));
    return e.date === tomorrow; // un viaje de varios días solo avisa la víspera
  };
  const welcomed = new Set(state.welcomed || []); // móviles que ya han recibido el aviso de bienvenida
  let sent = 0;

  const fams = await db.collection('families').get();
  for (const f of fams.docs) {
    const fid = f.id;
    const members = {};
    (await db.collection(`families/${fid}/members`).get()).forEach(d => members[d.id] = d.data());
    const tokensByUid = {};
    (await db.collection('tokens').where('fid', '==', fid).get()).forEach(d => (tokensByUid[d.data().uid] = tokensByUid[d.data().uid] || []).push(d));
    if (!Object.keys(tokensByUid).length) continue;
    const name = id => id === 'app' ? 'Nuestra casa' : (members[id] && members[id].name) || 'Alguien';
    const people = Object.keys(members).filter(id => !id.startsWith('p_'));

    // Bienvenida: confirma en cada móvil nuevo que los avisos funcionan
    for (const [u, list] of Object.entries(tokensByUid)) for (const d of list) {
      const h = createHash('sha256').update(d.id).digest('hex').slice(0, 16);
      if (welcomed.has(h) || !members[u]) continue;
      const ok = await send(fid, { [u]: { name: members[u].name } }, { [u]: [d] }, [u], 'hola', 'Avisos activados', `¡Hola, ${name(u)}! Este móvil ya recibe los avisos de casa.`, 'familia', 'hola');
      if (ok) { welcomed.add(h); sent += ok; }
    }

    // Ubicación: la pregunta le llega al hijo, y lo que él manda, a los adultos. Aquí nunca se escribe el sitio
    const recent = async c => (await db.collection(`families/${fid}/${c}`).where('ts', '>', since).where('ts', '<=', now).get()).docs.map(d => ({ ...d.data(), id: d.id }));
    const asked = await recent('asks'), placed = await recent('places');
    for (const a of asked) if (!placed.some(p => p.id === a.id && p.ts > a.ts)) sent += await send(fid, members, tokensByUid, [a.id], 'ask', '¿Dónde estás?', `${name(a.by)} quiere saberlo. Toca aquí y pulsa «Mandar mi ubicación».`, 'mapa', 'ask');
    const adults = people.filter(u => u === f.data().owner || members[u].adult === true);
    for (const p of placed) if (!p.auto && members[p.id]) sent += await send(fid, members, tokensByUid, adults.filter(u => u !== p.id), 'loc', `${name(p.id)} ha mandado su ubicación`, 'Toca para verla en el mapa.', 'mapa', `loc-${p.id}`);

    // Chat: un aviso por persona con lo que no ha escrito ella
    const msgs = (await db.collection(`families/${fid}/chat`).where('ts', '>', since).where('ts', '<=', now).get()).docs.map(d => d.data()).filter(m => m.sys !== 'win').sort((a, b) => a.ts - b.ts); // el ganador tiene su propio aviso, sin desvelar el nombre
    for (const u of people) {
      const mine = msgs.filter(m => m.by !== u);
      if (!mine.length) continue;
      const last = mine[mine.length - 1];
      const title = mine.length === 1 ? name(last.by) : `${mine.length} mensajes nuevos`;
      const text = last.photo ? `📷 ${last.text || 'Foto'}` : (last.poll ? 'Votación: ' : '') + last.text;
      const body = mine.length === 1 ? text : `${name(last.by)}: ${text}`;
      sent += await send(fid, members, tokensByUid, [u], 'chat', title, body, 'chat', 'chat');
    }

    // Mensaje importante recién fijado
    const pin = (await db.doc(`families/${fid}/media/pinned`).get()).data();
    if (pin && pin.ts > since && pin.ts <= now) sent += await send(fid, members, tokensByUid, people.filter(u => !(pin.seen || {})[u]), 'chat', `Importante, de ${name(pin.by)}`, pin.text, 'chat', 'pin');

    // Compra: un aviso agrupado por persona
    const items = (await db.collection(`families/${fid}/shop`).where('ts', '>', since).where('ts', '<=', now).get()).docs.map(d => d.data());
    for (const u of people) {
      const it = items.filter(s => s.by !== u && !s.done);
      if (!it.length) continue;
      const body = it.length === 1 ? `${name(it[0].by)} ha añadido: ${it[0].text}` : `Nuevo: ${it.slice(0, 5).map(s => s.text).join(', ')}${it.length > 5 ? '…' : ''}`;
      sent += await send(fid, members, tokensByUid, [u], 'shop', 'Lista de la compra', body, 'compra', 'shop');
    }

    // Tareas asignadas o reasignadas
    const allTasks = (await db.collection(`families/${fid}/tasks`).get()).docs.map(d => d.data());
    const newT = allTasks.filter(t => (t.assignedAt || 0) > since && (t.assignedAt || 0) <= now);
    for (const u of people) {
      const by = t => t.editedBy || t.by;
      const mineT = newT.filter(t => (t.who === u || t.who === 'todos') && by(t) !== u);
      if (!mineT.length) continue;
      const body = mineT.length === 1 ? `${name(by(mineT[0]))} te ha asignado: ${mineT[0].title}` : `Tienes ${mineT.length} tareas nuevas: ${mineT.slice(0, 3).map(t => t.title).join(', ')}`;
      sent += await send(fid, members, tokensByUid, [u], 'task', 'Nueva tarea', body, 'tareas', 'task');
    }

    // Aviso de que ya hay ganador (el nombre se descubre en la app)
    if (winNow) {
      const days = monthEnd ? 31 : 7;
      const some = await db.collection(`families/${fid}/starlog`).where('ts', '>', now - days * 864e5).limit(1).get();
      if (!some.empty) sent += await send(fid, members, tokensByUid, people, 'win', monthEnd ? '¡Ya hay ganador del mes!' : '¡Ya hay ganador de la semana!', 'Abre la app para ver quién ha ganado.', 'tareas', 'win');
    }

    if (calNow) {
      const evs = (await db.collection(`families/${fid}/events`).get()).docs.map(d => d.data()).filter(isTomorrow).sort((a, b) => (a.time || '').localeCompare(b.time || ''));
      const bds = [...new Set(Object.values(members).filter(m => sameDay(m.bday)).map(m => m.name))];
      for (const u of people) {
        // Si la cita es de alguien sin móvil (un perfil), se avisa a todos
        const mine = evs.filter(e => { const w = (e.who || []).filter(id => members[id]); return !w.length || w.includes(u) || w.some(id => id.startsWith('p_')); })
          .map(e => { const w = (e.who || []).filter(id => members[id] && id !== u).map(name); return `${e.time ? e.time + ' ' : ''}${e.title}${w.length ? ` (${w.join(', ')})` : ''}`; });
        const l = [...bds.filter(n => n !== members[u].name).map(n => `Cumpleaños de ${n}`), ...mine];
        if (l.length) sent += await send(fid, members, tokensByUid, [u], 'cal', l.length === 1 ? 'Mañana' : `Mañana, ${l.length} cosas`, l.join(' · '), 'agenda', 'cal');
      }
    }

    // Recordatorio diario
    if (remindNow) {
      for (const u of people) {
        const pend = allTasks.filter(t => t.who === u && (
          (t.freq === 'diaria' && t.lastDone !== M.today) ||
          (t.freq === 'semanal' && t.lastDone !== M.week && M.weekday >= 4) ||
          (t.freq === 'una' && t.lastDone !== 'una'))).map(t => t.title);
        if (!pend.length) continue;
        const body = pend.length === 1 ? `Te queda: ${pend[0]}` : `Te quedan ${pend.length}: ${pend.slice(0, 3).join(', ')}${pend.length > 3 ? '…' : ''}`;
        sent += await send(fid, members, tokensByUid, [u], 'remind', 'Tareas de hoy', body, 'tareas', 'remind');
      }
    }
  }

  await stateRef.set({ lastRun: now, ...(remindNow ? { remindDay: M.today } : { remindDay: state.remindDay || '' }), calDay: calNow ? M.today : state.calDay || '', winDay: winNow ? M.today : state.winDay || '', welcomed: [...welcomed].slice(-100) });
  console.log(`Avisos enviados: ${sent}`);
})().catch(e => { console.error('Error al enviar los avisos:', e.code || e.name || 'desconocido'); process.exit(1); });
