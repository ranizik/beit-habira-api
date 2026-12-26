// כלי עזר לבדיקות: Firebase מדומה (בזיכרון), Express מדומה, ו-FCM מדומה
const path = require('path');
const MODS = ['taskReminders', 'tasksGcal', 'tasksStats', 'tasksAccess', 'tasksHealth', 'tasksBackup', 'tasksAdmin', 'tasksGuest', 'tasksConsent', 'tasksOrg', 'tasksMailCal', 'whatsapp', 'tasksParse'];

function fakeDb(initial) {
  const store = JSON.parse(JSON.stringify(initial || {}));
  const parts = (p) => String(p).split('/').filter(Boolean);
  const get = (p) => parts(p).reduce((o, k) => (o == null ? undefined : o[k]), store);
  const set = (p, v) => {
    const ks = parts(p); let o = store;
    ks.slice(0, -1).forEach((k) => { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; });
    if (v === null || v === undefined) delete o[ks[ks.length - 1]]; else o[ks[ks.length - 1]] = JSON.parse(JSON.stringify(v));
  };
  let pushN = 0;
  const ref = (p = '') => ({
    key: parts(p).slice(-1)[0],
    once: async () => ({ val: () => { const v = get(p); return v === undefined ? null : JSON.parse(JSON.stringify(v)); } }),
    set: async (v) => set(p, v),
    update: async (u) => { for (const [k, v] of Object.entries(u)) set(p + '/' + k, v); },
    remove: async () => set(p, null),
    child: (c) => ref(p + '/' + c),
    // כמו ב-SDK האמיתי: החזרת undefined מהפונקציה מבטלת את הכתיבה,
    // והתוצאה היא {committed, snapshot}. בלי זה אי אפשר לבדוק "פעם אחת בלבד".
    transaction: async (fn) => {
      const cur = get(p);
      const next = fn(cur);
      if (next === undefined) return { committed: false, snapshot: { val: () => cur } };
      set(p, next);
      return { committed: true, snapshot: { val: () => next } };
    },
    push: (v) => { const k = 'k' + String(++pushN).padStart(4, '0'); const r = ref(p + '/' + k); if (v !== undefined) { set(p + '/' + k, v); return Promise.resolve(r); } return r; },
  });
  return { store, ref, get };
}

function fakeAdmin(users) {
  const sent = [];
  const tokens = {};
  return {
    sent, tokens,
    auth: () => ({
      createCustomToken: async (uid, claims) => 'CT:' + uid + ':' + JSON.stringify(claims || {}),
      deleteUser: async (uid) => { if (!users || !users[uid]) { const e = new Error('user not found'); e.code = 'auth/user-not-found'; throw e; } delete users[uid]; },
      verifyIdToken: async (t) => { if (tokens[t]) return tokens[t]; throw new Error('bad token'); },
      getUser: async (uid) => { if (!users || !users[uid]) throw new Error('user not found'); const u = users[uid]; return { uid, email: u.email, displayName: u.name, disabled: !!u.disabled, providerData: u.providers || [], metadata: { creationTime: new Date(u.created || 0).toUTCString(), lastSignInTime: new Date(u.last || 0).toUTCString() } }; },
      createUser: async (p) => { const uid = 'g' + String(Object.keys(users || {}).length + 1).padStart(27, '0'); users[uid] = { name: p.displayName, created: Date.now() }; return { uid }; },
      updateUser: async (uid, p) => { users[uid] = { ...(users[uid] || {}), ...(p.email ? { email: p.email } : {}), ...(p.displayName ? { name: p.displayName } : {}) }; return { uid }; },
      getUsers: async (list) => ({ users: list.map(({ uid }) => ({ uid, email: (users && users[uid] && users[uid].email) || uid + '@x.com', displayName: (users && users[uid] && users[uid].name) || uid, metadata: { creationTime: new Date((users && users[uid] && users[uid].created) || 0).toUTCString() } })) }),
      getUserByEmail: async (e) => { const f = Object.entries(users || {}).find(([, u]) => u.email === e); if (!f) throw new Error('no user'); return { uid: f[0], email: e, displayName: f[1].name }; },
    }),
    messaging: () => ({
      sendEachForMulticast: async (m) => { sent.push({ title: m.notification.title, body: m.notification.body, data: m.data, tokens: m.tokens }); return { successCount: m.tokens.length, responses: m.tokens.map(() => ({})) }; },
    }),
  };
}

function fakeApp() {
  const routes = {};
  const app = { post: (p, ...h) => { routes['POST ' + p] = h[h.length - 1]; }, get: (p, ...h) => { routes['GET ' + p] = h[h.length - 1]; }, use: () => {} };
  const call = async (method, p, { token, body, headers, query, rawBody } = {}) => {
    const h = routes[method + ' ' + p]; if (!h) throw new Error('no route ' + p);
    let out = { status: 200 };
    const res = {
      status(c) { out.status = c; return this; },
      sendStatus(c) { out.status = c; return this; },
      json(j) { out.body = j; return this; },
      type() { return this; },
      send(b) { out.body = b; return this; },
      redirect(c, u) { out.status = c; out.location = u; },
    };
    const hh = { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(headers || {}) };
    const req = {
      headers: hh,
      get(name) { return hh[String(name).toLowerCase()]; },   // כמו ב-express
      body: body || {}, query: query || {}, ip: '1.1.1.1',
      rawBody: rawBody != null ? rawBody : (body ? Buffer.from(JSON.stringify(body)) : undefined),
    };
    await h(req, res);
    return out;
  };
  return { app, routes, call };
}

// טוען את המודולים מחדש (בלי מטמון) ותופס את הטיימרים במקום להפעיל אותם
function load(names, db, admin) {
  MODS.forEach((m) => { delete require.cache[require.resolve(path.join('..', m))]; });
  const timers = [];
  const si = global.setInterval, st = global.setTimeout;
  global.setInterval = (f, ms) => { timers.push({ f, ms, kind: 'interval' }); return 0; };
  global.setTimeout = (f, ms) => { timers.push({ f, ms, kind: 'timeout' }); return 0; };
  const { app, routes, call } = fakeApp();
  const express = { json: () => null, urlencoded: () => null };
  const mods = {};
  try { for (const n of names) { mods[n] = require(path.join('..', n)); mods[n].register(app, admin, db, express); } }
  finally { global.setInterval = si; global.setTimeout = st; }
  return { mods, routes, call, timers };
}

// שעה מקומית בישראל לפני X דקות, בפורמט של משימה
function ilAgo(min) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(Date.now() - min * 60000)).reduce((a, x) => ((a[x.type] = x.value), a), {});
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
const ilHourNow = () => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', hourCycle: 'h23', hour: '2-digit' }).format(new Date()));

// ── שעון קבוע ──────────────────────────────────────────────────────────
// בדיקות התזכורות מחשבות שעה (ilAgo) ואז הקוד מחשב שעה בעצמו רגע אחר כך.
// על גבול הדקה - וזה קורה כשהמכונה עמוסה, למשל שתי חבילות במקביל - שתי
// השעות שונות והבדיקה נופלת בלי שום קשר להתנהגות הקוד.
// TEST_NOW מאפשר להריץ את אותן בדיקות בתאריך אחר ולהוכיח שאין תלות בתאריך.
const REAL_DATE = Date;
function freezeClock(when) {
  const fixed = typeof when === 'number' ? when : REAL_DATE.parse(when);
  if (!Number.isFinite(fixed)) throw new Error('freezeClock: זמן לא תקין — ' + when);
  class FrozenDate extends REAL_DATE {
    constructor(...a) { super(...(a.length ? a : [fixed])); }
    static now() { return fixed; }
  }
  const prev = global.Date;          // מחזירים לשעון שהיה, לא ל"אמיתי"
  global.Date = FrozenDate;
  return { fixed, restore() { global.Date = prev; } };
}

// בדיקה שבודקת תזכורת צריכה שעה שבה המוצר באמת שולח: בלילה (22:00-07:00)
// הוא שותק בכוונה, וסביב 09:00 נכנסת גם "תכל׳סת היום". לכן בדיקות כאלה
// קובעות לעצמן שעה, ולא תלויות בשעה שבה ה-CI במקרה רץ.
const SEND_HOUR = '2026-12-22T08:30:00.000Z';   // שלישי, 10:30 בישראל
async function atSendingHour(fn) {
  const clk = freezeClock(SEND_HOUR);
  try { return await fn(); } finally { clk.restore(); }
}

module.exports = { fakeDb, fakeAdmin, load, ilAgo, ilHourNow, freezeClock, atSendingHour };

