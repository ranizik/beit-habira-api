// בדיקות אוטומטיות לשרת של תכל׳ס – רצות ב-GitHub Actions בכל push (ומקומית: node --test tests/)
// Firebase / FCM / Google מדומים בזיכרון – לא נוגעים בנתונים אמיתיים.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb, fakeAdmin, load, ilAgo, ilHourNow, freezeClock, atSendingHour } = require('./helpers');

// שעון קבוע לכל הקובץ. בלי זה בדיקות התזכורות משוות שעה שהן חישבו לשעה
// שהקוד מחשב רגע אחר כך, ונופלות על גבול הדקה כשהמכונה עמוסה.
// ברירת מחדל: שלישי 22.12.2026, 10:30 בישראל (08:30 UTC) - יום חול רגיל.
// להרצה בתאריך אחר:  TEST_NOW=2027-01-31T08:30:00Z node --test tests/
process.env.TZ = 'Asia/Jerusalem';
const FROZEN = freezeClock(process.env.TEST_NOW || '2026-12-22T08:30:00.000Z');

const OWNER = { uid: 'staff-tasks', gadmin: true }; // כניסת מנהל אחרי אימות Google
const quietNow = () => { const h = ilHourNow(); return h >= 22 || h < 7; };

// ---------- מנויים / אישור משתמשים ----------
// יום השליחה השבועי נבחר אקראית; בבדיקות קובעים אותו במפורש ליום הנוכחי
const thisWeekPlan = () => {
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .indexOf(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short' }).format(new Date()));
  const date = ilAgo(0).date;
  return { week: new Date(Date.parse(date + 'T00:00:00Z') - dow * 864e5).toISOString().slice(0, 10), day: dow };
};

test('מנויים: משתמש חדש ממתין לאישור, ישן מקבל גישה, מנהל תמיד מורשה', async () => {
  // הבדיקה הזו היא על התנהגות האישור הידני, אז מדליקים אותו במפורש
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d: { token: 'O' } }, newbie: { d: { token: 'N' } } },
    todoAccess: { config: { approval: true }, migrations: { noApproval: { at: 1 } } } });
  const admin = fakeAdmin({ newbie: { created: Date.now(), name: 'יוסי', email: 'y@x.com' }, old: { created: Date.parse('2026-10-01') } });
  admin.tokens.n = { uid: 'newbie', name: 'יוסי', email: 'y@x.com' };
  admin.tokens.o = { uid: 'old', name: 'נוגה' };
  admin.tokens.r = OWNER;
  admin.tokens.g = { uid: 'rg', email: 'ranizik@gmail.com', email_verified: true };
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);

  let r = await call('POST', '/tasks/access/me', { token: 'n' });
  assert.equal(r.body.allowed, false); assert.equal(r.body.pending, true);
  assert.ok(admin.sent.some((m) => m.title.includes('בקשת הצטרפות')), 'בעל העסק מקבל התראה על בקשה');
  assert.equal((await call('POST', '/tasks/access/me', { token: 'o' })).body.allowed, true);
  assert.equal((await call('POST', '/tasks/access/me', { token: 'r' })).body.allowed, true);
  assert.equal((await call('POST', '/tasks/access/me', { token: 'g' })).body.allowed, true, 'חשבון Google של בעל העסק');
  assert.equal((await call('POST', '/tasks/access/me')).status, 401);

  assert.equal((await call('POST', '/tasks/access/list', { token: 'n' })).status, 401, 'רק בעל העסק רואה רשימה');
  const list = await call('POST', '/tasks/access/list', { token: 'r' });
  assert.equal(list.body.users[0].uid, 'newbie', 'ממתינים ראשונים');

  r = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'newbie', action: 'approve' } });
  assert.equal(r.body.allowed, true);
  assert.ok(admin.sent.some((m) => m.title.includes('אושרת')));
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'newbie', action: 'lock' } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'n' })).body.allowed, false, 'נעילה ידנית');
  assert.equal((await call('POST', '/tasks/access/set', { token: 'n', body: { uid: 'old', action: 'lock' } })).status, 401, 'משתמש לא יכול לנעול');
});

test('מנויים: תקופת הרצה (חינם) מול מצב בתשלום', async () => {
  // migrations.trial30 מסומן כבוצע כדי שההעברה החד-פעמית לא תאפס את הפיקסצ'ר
  const db = fakeDb({ todoAccess: { users: { u1: { name: 'א', until: Date.now() - 1000, plan: 'trial' } }, migrations: { trial30: { at: 1 } } } });
  const admin = fakeAdmin({});
  admin.tokens.u = { uid: 'u1' }; admin.tokens.r = OWNER;
  const { call, mods } = load(['taskReminders', 'tasksAccess'], db, admin);
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.allowed, true, 'חינם כברירת מחדל');
  assert.equal((await mods.tasksAccess.blockedSet(db)).size, 0);
  await call('POST', '/tasks/access/config', { token: 'r', body: { freeMode: false } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.allowed, false, 'תקופה שנגמרה נועלת במצב תשלום');
  assert.ok((await mods.tasksAccess.blockedSet(db)).has('u1'));
  const m = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'month' } });
  assert.equal(m.body.allowed, true); assert.equal(m.body.plan, 'paid');
  const y = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'year' } });
  assert.equal(y.body.allowed, true); assert.equal(y.body.plan, 'year');
  assert.ok(y.body.daysLeft >= 365 + 29, 'שנה נוספת על החודש ששולם');
  const e = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'until', until: Date.now() + 10 * 864e5 } });
  assert.equal(e.body.daysLeft, 10, 'תאריך סיום מדויק');
  const x = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'extend', days: 90 } });
  assert.equal(x.body.daysLeft, 100, 'הארכה מוסיפה לתאריך הקיים');
  assert.equal((await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'until', until: Date.now() - 1 } })).status, 400);
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'kind', kind: 'business' } });
  assert.equal((await call('POST', '/tasks/access/list', { token: 'r' })).body.users.find((u) => u.uid === 'u1').kind, 'business', 'לקוח עסקי');
  assert.equal((await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'kind', kind: 'x' } })).status, 400);
  const t = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'approve', days: 30 } });
  assert.equal(t.body.daysLeft, 30, 'ניסיון חודש'); assert.equal(t.body.plan, 'trial');
  await call('POST', '/tasks/access/config', { token: 'r', body: { price: 15, priceBusiness: 45 } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.price, 45, 'מחיר עסקי');
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'kind', kind: 'private' } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.price, 15, 'מחיר פרטי');
  // תשלום בתוך האפליקציה: כבוי כברירת מחדל, לא נפתח בלי קישור, קישור רק https
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.payUrl, undefined, 'כבוי');
  assert.equal((await call('POST', '/tasks/access/config', { token: 'r', body: { payEnabled: true } })).body.ok, false, 'בלי קישור לא נפתח');
  await call('POST', '/tasks/access/config', { token: 'r', body: { payUrl: 'javascript:alert(1)' } });
  assert.equal(db.get('todoAccess/config/payUrl'), undefined, 'רק https');
  await call('POST', '/tasks/access/config', { token: 'r', body: { payUrl: 'https://pay.example.com/p', payUrlBusiness: 'https://pay.example.com/b' } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.payUrl, undefined, 'עדיין כבוי');
  await call('POST', '/tasks/access/config', { token: 'r', body: { payEnabled: true } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.payUrl, 'https://pay.example.com/p');
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'kind', kind: 'business' } });
  assert.equal((await call('POST', '/tasks/access/me', { token: 'u' })).body.payUrl, 'https://pay.example.com/b', 'קישור עסקי');
});

// ---------- תזכורות + נודניק ----------
test('תזכורות: בשעת המשימה, בלי כפילות, ונודניק אחרי 5 דקות', async () => {
  await atSendingHour(async () => {
  const t = ilAgo(10);
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d1: { token: 'T' } } }, todoNag: { 'staff-tasks': { mode: 'all', every: 5 } },
    todo: { tasks: { t1: { id: 't1', name: 'להזמין קולה', date: t.date, time: t.time, done: false, created: Date.now() - 864e5 } } } });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  const tick = timers.find((x) => x.kind === 'interval' && x.ms === 60000).f;

  await tick();
  assert.deepEqual(admin.sent.map((m) => m.title), ['⏰ הגיע הזמן: להזמין קולה']);
  assert.ok(admin.sent[0].data.act, 'בהתראה יש טוקן לכפתורים');
  admin.sent.length = 0;
  await tick();
  assert.equal(admin.sent.length, 0, 'לא שולח שוב');

  db.store.todo.tasks.t1.rem.u['staff-tasks'].atAt = Date.now() - 6 * 60000;
  await tick();
  if (quietNow()) assert.equal(admin.sent.length, 0, 'שעות שקט');
  else assert.match(admin.sent[0].title, /^🔁 עדיין לא בוצע/);
  });
});

test('נודניק: "עוד 30 דק׳", "בוצע" (כולל משימה חוזרת), טוקן מזויף נדחה, הגדרות', async () => {
  await atSendingHour(async () => {
  const t = ilAgo(10);
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d1: { token: 'T' } } },
    todo: { tasks: { t1: { id: 't1', name: 'להשקות', date: t.date, time: t.time, done: false, rep: 'daily', created: Date.now() - 864e5 } } } });
  const admin = fakeAdmin({}); admin.tokens.r = OWNER;
  const { timers, call } = load(['taskReminders', 'tasksAccess'], db, admin);
  const tick = timers.find((x) => x.kind === 'interval' && x.ms === 60000).f;
  await tick();
  const act = admin.sent[0].data.act;

  assert.equal((await call('POST', '/tasks/nag/act', { body: { t: act, a: 'snooze' } })).body.ok, true);
  assert.ok(db.store.todo.tasks.t1.rem.snooze > Date.now() + 25 * 60000);
  admin.sent.length = 0;
  db.store.todo.tasks.t1.rem.u['staff-tasks'].atAt = Date.now() - 6 * 60000;
  await tick();
  assert.equal(admin.sent.length, 0, 'נדחה – לא מציק');

  assert.equal((await call('POST', '/tasks/nag/act', { body: { t: act, a: 'done' } })).body.ok, true);
  assert.equal(db.store.todo.tasks.t1.done, true);
  const next = Object.values(db.store.todo.tasks).find((x) => x.id !== 't1');
  assert.ok(next && !next.done && next.rep === 'daily' && next.date > t.date, 'נוצרה הפעם הבאה');

  const forged = act.split('.')[0] + '.' + 'A'.repeat(32);
  assert.equal((await call('POST', '/tasks/nag/act', { body: { t: forged, a: 'done' } })).status, 400);

  const def = (await call('POST', '/tasks/nag/settings', { token: 'r' })).body;
  assert.equal(def.mode, 'off', 'ברירת מחדל: נודניק כבוי'); assert.equal(def.every, 30); assert.equal(def.eveTime, '20:00');
  const s = await call('POST', '/tasks/nag/settings', { token: 'r', body: { mode: 'urgent', every: 15 } });
  assert.equal(s.body.mode, 'urgent'); assert.equal(s.body.every, 15);
  assert.equal((await call('POST', '/tasks/nag/settings', { token: 'r', body: { every: 7 } })).body.every, 15, 'ערך לא חוקי נדחה');
  });
});

test('תזכורות: משתמש ממתין לאישור לא מקבל תזכורות', async () => {
  const t = ilAgo(5);
  const db = fakeDb({ todoPushTokens: { u1: { d: { token: 'T' } } }, todoAccess: { users: { u1: { pending: true } }, migrations: { noApproval: { at: 1 } } },
    todo: { users: { u1: { tasks: { a: { id: 'a', name: 'x', date: t.date, time: t.time, created: 1 } } } } } });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  assert.equal(admin.sent.length, 0);
});

// ---------- רשימות משותפות ----------
test('רשימות: יצירה, הצטרפות בקישור, צירוף ישיר, יציאה, היסטוריה, הרשאות, מחיקה דרך השרת', async () => {
  const db = fakeDb({ todoAccess: { users: { dani: { name: 'דני' } } } });
  const admin = fakeAdmin({ dani: { email: 'dani@x.com', name: 'דני לוי' } });
  admin.tokens.r = OWNER; admin.tokens.n = { uid: 'noga', name: 'נוגה' }; admin.tokens.x = { uid: 'stranger', name: 'זר' };
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);

  const c = await call('POST', '/tasks/lists/create', { token: 'r', body: { name: 'קניות' } });
  const L = c.body.listId;
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'n', body: { listId: L, invite: 'wrong' } })).status, 404);
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'n', body: { listId: L, invite: c.body.invite } })).body.ok, true);

  const L2 = (await call('POST', '/tasks/lists/create', { token: 'r', body: { name: 'בית' } })).body.listId;
  const contacts = (await call('POST', '/tasks/lists/contacts', { token: 'r' })).body.contacts.map((x) => x.uid);
  assert.deepEqual(contacts, ['noga']);
  assert.equal((await call('POST', '/tasks/lists/add', { token: 'r', body: { listId: L2, uid: 'noga' } })).body.ok, true, 'צירוף איש קשר');
  assert.equal((await call('POST', '/tasks/lists/add', { token: 'r', body: { listId: L2, email: 'dani@x.com' } })).body.ok, true, 'צירוף לפי מייל');
  assert.equal((await call('POST', '/tasks/lists/add', { token: 'r', body: { listId: L2, email: 'nobody@x.com' } })).body.ok, false);
  assert.equal((await call('POST', '/tasks/lists/add', { token: 'x', body: { listId: L2, uid: 'noga' } })).status, 403, 'לא חבר – לא מצרף');

  db.store.todo.shared[L2].tasks = { a: { id: 'a', name: 'חלב' }, b: { id: 'b', name: 'לחם' } };
  assert.equal((await call('POST', '/tasks/lists/remove-tasks', { token: 'x', body: { listId: L2, ids: ['a'] } })).status, 403);
  assert.equal((await call('POST', '/tasks/lists/remove-tasks', { token: 'n', body: { listId: L2, ids: ['a'] } })).body.removed, 1);
  assert.deepEqual(Object.keys(db.store.todo.shared[L2].tasks), ['b']);

  admin.tokens.d = { uid: 'dani', name: 'דני' };
  await call('POST', '/tasks/lists/leave', { token: 'd', body: { listId: L2 } });
  const info = await call('POST', '/tasks/lists/info', { token: 'r', body: { listId: L2 } });
  assert.equal(info.body.count, 2);
  assert.deepEqual(info.body.log.map((e) => e.type).sort(), ['add', 'add', 'create', 'leave']);
  assert.equal((await call('POST', '/tasks/lists/info', { token: 'x', body: { listId: L2 } })).status, 403);
});

test('רשימות: התראה למי שהמשימה באחריותו', async () => {
  const db = fakeDb({ todo: { shared: { L: { name: 'צוות', members: { 'staff-tasks': { name: 'רני' }, noga: { name: 'נוגה' }, efrat: { name: 'אפרת' } } } } },
    todoPushTokens: { noga: { d: { token: 'N' } }, efrat: { d: { token: 'E' } } } });
  const admin = fakeAdmin({}); admin.tokens.r = OWNER;
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);
  await call('POST', '/tasks/lists/notify', { token: 'r', body: { listId: 'L', name: 'לקנות בלונים', assignee: 'noga' } });
  const byTok = Object.fromEntries(admin.sent.map((m) => [m.tokens[0], m.title]));
  assert.match(byTok.N, /באחריותך/); assert.match(byTok.E, /^👥/);
});

// ---------- נתונים ובריאות ----------
test('נתונים: כניסה לקישור נספרת, מזהה לא חוקי נדחה, סיכום רק למנהל', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({}); admin.tokens.r = OWNER; admin.tokens.u = { uid: 'u' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);
  assert.equal((await call('POST', '/tasks/stats/visit', { body: { vid: 'abcdefgh12', src: 'wa' } })).body.ok, true);
  assert.equal((await call('POST', '/tasks/stats/visit', { body: { vid: 'x' } })).status, 400);
  assert.equal((await call('POST', '/tasks/stats/summary', { token: 'u' })).status, 401);
  const s = await call('POST', '/tasks/stats/summary', { token: 'r' });
  assert.equal(s.body.visits.today, 1); assert.equal(s.body.days.length, 30);
});

test('נתונים: מי נכנס ומתי, ומחיקת היסטוריה (למשתמש אחד ולכולם)', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({ a: { name: 'דני' }, b: { name: 'יוסי' } });
  admin.tokens.r = OWNER; admin.tokens.a = { uid: 'a' }; admin.tokens.b = { uid: 'b' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);
  await call('POST', '/tasks/stats/ping', { token: 'a', body: {} });
  await call('POST', '/tasks/stats/ping', { token: 'a', body: {} });
  await call('POST', '/tasks/stats/ping', { token: 'b', body: {} });
  let s = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  assert.equal(s.activity.length, 1);
  assert.deepEqual(s.activity[0].people.map((p) => p.name).sort(), ['דני', 'יוסי']);
  assert.ok(typeof s.activity[0].people[0].at === 'number');
  const l = (await call('POST', '/tasks/access/list', { token: 'r' })).body;
  assert.equal(l.users.find((u) => u.uid === 'a').opens, 2);
  assert.equal((await call('POST', '/tasks/stats/clear', { token: 'a', body: {} })).status, 401);
  assert.equal((await call('POST', '/tasks/stats/clear', { token: 'r', body: { uid: 'a' } })).body.ok, true);
  s = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  assert.deepEqual(s.activity[0].people.map((p) => p.name), ['יוסי']);
  await call('POST', '/tasks/stats/clear', { token: 'r', body: {} });
  s = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  assert.equal(s.activity.length, 0);
  assert.equal(s.visits.total, 0);
});

test('נתונים: משימות לכל משתמש ביום, אחוז שימוש ומדדי תלות', async () => {
  const now = Date.now();
  const db = fakeDb({ todo: { users: { a: { tasks: { t1: { name: 'x', created: now - 864e5 } } } } } });
  const admin = fakeAdmin({ a: { name: 'דני' }, b: { name: 'יוסי' } });
  admin.tokens.r = OWNER; admin.tokens.a = { uid: 'a' }; admin.tokens.b = { uid: 'b' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);
  await call('POST', '/tasks/stats/ping', { token: 'a', body: {} });
  for (let i = 0; i < 3; i++) await call('POST', '/tasks/stats/event', { token: 'a', body: { type: 'task_voice' } });
  await call('POST', '/tasks/stats/ping', { token: 'b', body: {} });
  await call('POST', '/tasks/stats/event', { token: 'b', body: { type: 'task_typed' } });
  const s = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  const a = s.perUser.find((u) => u.uid === 'a'), b = s.perUser.find((u) => u.uid === 'b');
  assert.equal(a.today, 3); assert.equal(a.tasks[12], 1, 'משימה קיימת מאתמול נספרת'); assert.equal(a.d7, 4); assert.equal(a.activeDays, 2);
  assert.equal(b.today, 1); assert.equal(s.perUser[0].uid, 'a', 'ממוין לפי כמות משימות');
  assert.equal(s.pct.length, 30); assert.ok(s.pct[29].pct >= 0 && s.pct[29].pct <= 100);
  assert.equal(s.dependence.users, 2); assert.ok(s.dependence.tasksPerActiveDay > 0);
});

test('בריאות: /tasks/health ובדיקה עצמית עם התראה לבעלים', async () => {
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d: { token: 'T' } } } });
  const admin = fakeAdmin({});
  const { call, mods, timers } = load(['taskReminders', 'tasksAccess', 'tasksHealth'], db, admin);
  const check = timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60000).f;
  mods.taskReminders.health.lastTickAt = Date.now();
  assert.equal((await call('GET', '/tasks/health')).status, 200);
  mods.taskReminders.health.lastTickAt = Date.now() - 10 * 60000;
  assert.equal((await call('GET', '/tasks/health')).status, 503);
  await check();
  assert.ok(admin.sent.some((m) => m.title.startsWith('⚠️ תכל׳ס')), 'התראת תקלה');
  mods.taskReminders.health.lastTickAt = Date.now();
  await check();
  assert.ok(admin.sent.some((m) => m.title.includes('חזר לעבוד')), 'התראת חזרה');
});

// ---------- יומן ----------
test('יומן: משימה → Google Tasks + אירוע ביומן (עדכון ומחיקה)', async () => {
  process.env.GCAL_CLIENT_SECRET = 'x';
  const db = fakeDb({ todoGcal: { u1: { refresh: 'R', email: 'e', cal: true, events: true } } });
  const admin = fakeAdmin({}); admin.tokens.u = { uid: 'u1' };
  const calls = []; let n = 0;
  const realFetch = global.fetch;
  global.fetch = async (url, o = {}) => {
    calls.push((o.method || 'GET') + ' ' + String(url).replace(/^https:\/\/[^/]+/, ''));
    if (String(url).includes('oauth2.googleapis.com/token')) return { status: 200, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
    if (String(url).includes('tasks.googleapis')) return { ok: true, status: 200, json: async () => ({ id: 'gt1' }) };
    return { ok: true, status: 200, json: async () => (o.method === 'POST' ? { id: 'ev' + (++n) } : {}) };
  };
  try {
    const { call } = load(['taskReminders', 'tasksGcal'], db, admin);
    const r = await call('POST', '/tasks/gcal/task', { token: 'u', body: { op: 'create', task: { name: 'פגישה', date: '2026-11-05', time: '23:45', pri: 'high' } } });
    assert.equal(r.body.id, 'gt1');
    assert.equal(db.store.todoGcalEv.u1.gt1, 'ev1');
    await call('POST', '/tasks/gcal/task', { token: 'u', body: { op: 'update', gtaskId: 'gt1', task: { name: 'פגישה', date: '2026-11-05', done: true } } });
    await call('POST', '/tasks/gcal/task', { token: 'u', body: { op: 'delete', gtaskId: 'gt1' } });
    assert.ok(calls.includes('POST /calendar/v3/calendars/primary/events'));
    assert.ok(calls.includes('PATCH /calendar/v3/calendars/primary/events/ev1'));
    assert.ok(calls.includes('DELETE /calendar/v3/calendars/primary/events/ev1'));
    assert.equal((db.store.todoGcalEv.u1 || {}).gt1, undefined);
  } finally { global.fetch = realFetch; }
});

// כשל רגעי ביצירת האירוע ביומן לא מאבד את המשימה: היא נכנסת לתור וניסיון חוזר מסדר אותה.
// בלי זה המשימה נשארת ב-Google Tasks בלי אירוע ביומן לתמיד - "פעם נכנס ופעם לא".
test('יומן: אירוע שנכשל נכנס לתור ומסונכרן בניסיון הבא', async () => {
  process.env.GCAL_CLIENT_SECRET = 'x';
  const db = fakeDb({ todoGcal: { u1: { refresh: 'R', email: 'e', cal: true, events: true } } });
  const admin = fakeAdmin({}); admin.tokens.u = { uid: 'u1' };
  let calFails = true, posts = 0;
  const realFetch = global.fetch;
  global.fetch = async (url, o = {}) => {
    if (String(url).includes('oauth2.googleapis.com/token')) return { status: 200, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
    if (String(url).includes('tasks.googleapis')) return { ok: true, status: 200, json: async () => ({ id: 'gt9' }) };
    if (calFails) return { ok: false, status: 500, json: async () => ({ error: { message: 'boom' } }) };
    posts++;
    return { ok: true, status: 200, json: async () => ({ id: 'evOK' }) };
  };
  try {
    const { call } = load(['taskReminders', 'tasksGcal'], db, admin);
    const task = { name: 'פגישה', date: '2026-12-01', time: '09:00' };

    // גוגל נופל: המשימה נשמרת, האירוע נכנס לתור
    const r = await call('POST', '/tasks/gcal/task', { token: 'u', body: { op: 'create', task } });
    assert.equal(r.body.ok, true, 'המשימה עצמה נשמרה');
    assert.equal(r.body.id, 'gt9');
    assert.equal(r.body.eventPending, true, 'דווח שהאירוע לא נכנס');
    assert.ok(db.store.todoGcalEvFail.u1.gt9, 'האירוע נשמר לניסיון חוזר');
    assert.equal(((db.store.todoGcalEv || {}).u1 || {}).gt9, undefined, 'עדיין אין אירוע ביומן');

    // גוגל חזר: הקריאה הבאה מנקה את מה שנתקע
    calFails = false;
    await call('POST', '/tasks/gcal/task', { token: 'u', body: { op: 'update', gtaskId: 'gt9', task } });
    await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(db.store.todoGcalEv.u1.gt9, 'evOK', 'האירוע נוצר בניסיון החוזר');
    assert.ok(!(db.store.todoGcalEvFail.u1 || {}).gt9, 'התור התנקה');
    assert.ok(posts >= 1);
  } finally { global.fetch = realFetch; }
});

// ---------- מסלולים: מחיר ומכסת משתתפים ----------
test('מסלולים: מחיר לפי פרטי/עסקי, משתתפים נוספים, מחיר קבוע, ורשימה מלאה', async () => {
  const db = fakeDb({ todoAccess: { config: { freeMode: true, price: 20, priceBusiness: 50, membersPrivate: 2, membersBusiness: 3, extraPricePrivate: 4, extraPriceBusiness: 6 },
    users: { u1: { name: 'א', plan: 'free', until: null }, u2: { name: 'ב', plan: 'free', until: null }, u3: { name: 'ג', plan: 'free', until: null }, u4: { name: 'ד', plan: 'free', until: null } } } });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER; ['u1', 'u2', 'u3', 'u4'].forEach((u) => { admin.tokens[u] = { uid: u, name: u }; });
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);
  let me = (await call('POST', '/tasks/access/me', { token: 'u1' })).body;
  assert.equal(me.price, 20); assert.equal(me.limit, 2, 'פרטי כברירת מחדל');
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'kind', kind: 'business' } });
  const x = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'extra', extra: 2 } });
  assert.equal(x.body.limit, 5); assert.equal(x.body.price, 50 + 2 * 6, 'עסקי + 2 משתתפים');
  const p = await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'price', price: 99 } });
  assert.equal(p.body.price, 99); assert.equal(p.body.autoPrice, 62, 'מחיר קבוע גובר על האוטומטי');
  assert.equal((await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'price', price: null } })).body.price, 62, 'חזרה לאוטומטי');
  // רשימה של לקוח פרטי עם מכסה 2: בעלים + משתתף אחד, השלישי נדחה
  const c = (await call('POST', '/tasks/lists/create', { token: 'u2', body: { name: 'בית' } })).body;
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'u3', body: { listId: c.listId, invite: c.invite } })).body.ok, true);
  const full = await call('POST', '/tasks/lists/join', { token: 'u4', body: { listId: c.listId, invite: c.invite } });
  assert.equal(full.status, 403); assert.equal(full.body.full, true);
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'u3', body: { listId: c.listId, invite: c.invite } })).body.ok, true, 'מי שכבר ברשימה נשאר');
  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u2', action: 'extra', extra: 1 } });
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'u4', body: { listId: c.listId, invite: c.invite } })).body.ok, true, 'אחרי תוספת מקום');
});

// ---------- גיבוי ----------
test('גיבוי: נשמר דחוס, אפשר להוריד, רק 30 אחרונים, רק למנהל, בלי הרשאות יומן', async () => {
  const old = {}; for (let i = 0; i < 31; i++) old[`2026-01-${String(i + 1).padStart(2, '0')}`] = { at: 1, gz: 'x' };
  const db = fakeDb({ todo: { users: { a: { tasks: { t1: { name: 'לקנות חלב' } } } }, shared: { L: { tasks: { s1: { name: 'x' } } } } },
    todoGcal: { a: { refresh: 'SECRET' } }, todoBackup: old });
  const admin = fakeAdmin({}); admin.tokens.r = OWNER; admin.tokens.u = { uid: 'a' };
  const { call } = load(['tasksBackup'], db, admin);
  assert.equal((await call('POST', '/tasks/backup/now', { token: 'u' })).status, 401);
  const r = (await call('POST', '/tasks/backup/now', { token: 'r' })).body;
  assert.equal(r.ok, true); assert.equal(r.counts.tasks, 2);
  const list = (await call('POST', '/tasks/backup/list', { token: 'r' })).body;
  assert.equal(list.backups.length, 30); assert.equal(list.backups[0].day, r.day);
  const g = (await call('POST', '/tasks/backup/get', { token: 'r', body: { day: r.day } })).body;
  assert.equal(g.data.todo.users.a.tasks.t1.name, 'לקנות חלב');
  assert.equal(g.data.todoGcal, undefined, 'הרשאות יומן לא נשמרות בגיבוי');
  assert.equal((await call('POST', '/tasks/backup/get', { token: 'r', body: { day: '../x' } })).status, 400);
});

// ---------- ניהול רק אחרי אימות Google ----------
test('ניהול: קוד מנהל בלבד לא פותח נתונים; אימות Google של בעל העסק כן', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({}); admin.tokens.pin = { uid: 'staff-tasks', staff: 'tasks' }; admin.tokens.r = OWNER;
  const { call } = load(['tasksAccess', 'tasksStats', 'tasksBackup', 'tasksAdmin'], db, admin);
  for (const p of ['/tasks/access/list', '/tasks/stats/summary', '/tasks/backup/list', '/tasks/stats/clear', '/tasks/access/config']) {
    assert.equal((await call('POST', p, { token: 'pin', body: {} })).status, 401, p + ' חסום עם קוד בלבד');
  }
  assert.equal((await call('POST', '/tasks/access/list', { token: 'r' })).status, 200);
  const realFetch = global.fetch;
  const tokeninfo = (email) => async () => ({ ok: true, json: async () => ({ aud: '895106923239-7ctgh1gc0je4pah4egj0t8h2ajapo95c.apps.googleusercontent.com', iss: 'accounts.google.com', email, email_verified: 'true', exp: String(Math.floor(Date.now() / 1000) + 600), nonce: 'N1' }) });
  try {
    global.fetch = tokeninfo('someone@gmail.com');
    assert.equal((await call('POST', '/tasks/admin/google', { body: { credential: 'x' } })).status, 403, 'חשבון אחר נדחה');
    global.fetch = tokeninfo('ranizik@gmail.com');
    const ok = await call('POST', '/tasks/admin/google', { body: { credential: 'x' } });
    assert.equal(ok.body.ok, true); assert.match(ok.body.token, /staff-tasks.*"gadmin":true/);
  } finally { global.fetch = realFetch; }
});

// ---------- התראת גדילה ----------
test('גדילה: התראה חד-פעמית לבעל העסק כשמתקרבים למכסת Firebase', async () => {
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d: { token: 'O' } } } });
  const admin = fakeAdmin({});
  const { mods, timers } = load(['taskReminders', 'tasksHealth'], db, admin);
  const check = timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60000).f;
  const h = mods.taskReminders.health; h.lastTickAt = Date.now();
  h.readBytes = 10000; h.userCount = 12; await check();
  assert.ok(!admin.sent.some((m) => m.title.includes('גדלה')), 'מתחת לסף - אין התראה');
  h.readBytes = 80000; h.userCount = 45; await check(); await check();
  const g = admin.sent.filter((m) => m.title.includes('גדלה'));
  assert.equal(g.length, 2, 'users40 + read3gb, כל אחת פעם אחת'); assert.match(g[0].body, /סעיף 2/);
  assert.ok(db.get('todoScaleAlerts/users40'));
});

// ---------- מעבר כתובת ----------
test('מעבר כתובת: כרטיס כניסה לאותו משתמש עם אותן הרשאות; בלי התחברות - נדחה', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({}); admin.tokens.r = OWNER; admin.tokens.u = { uid: 'abc' }; admin.tokens.w = { uid: 'staff-shfayim-7', staff: 'orders' };
  const { call } = load(['tasksAdmin'], db, admin);
  assert.equal((await call('POST', '/tasks/transfer', {})).status, 401);
  assert.equal((await call('POST', '/tasks/transfer', { token: 'w' })).status, 403);
  assert.equal((await call('POST', '/tasks/transfer', { token: 'u' })).body.token, 'CT:abc:{}');
  assert.match((await call('POST', '/tasks/transfer', { token: 'r' })).body.token, /CT:staff-tasks:.*"gadmin":true/);
});

// ---------- כניסה כאורח ----------
test('אורח: נרשם עם שם בלבד, ואחר כך מתחבר ל-Google (חשבון חדש / מיזוג לחשבון קיים)', async () => {
  const db = fakeDb({ todo: { users: { exist: { tasks: { e1: { name: 'ישנה' } } } } } });
  const users = { exist: { email: 'old@gmail.com', name: 'קיים' } };
  const admin = fakeAdmin(users);
  const { call } = load(['tasksGuest'], db, admin);
  assert.equal((await call('POST', '/tasks/guest/start', { body: { name: 'א' } })).status, 400);
  const s = await call('POST', '/tasks/guest/start', { body: { name: '  דנה <b>  ' } });
  assert.equal(s.body.ok, true);
  const guid = Object.keys(users).find((u) => u.startsWith('g'));
  assert.equal(users[guid].name, 'דנה b');
  admin.tokens.g = { uid: guid };
  db.ref(`todo/users/${guid}/tasks/t1`).set({ name: 'של האורח' });
  const realFetch = global.fetch;
  const tokeninfo = (email, nonce) => async () => ({ ok: true, json: async () => ({ aud: '895106923239-7ctgh1gc0je4pah4egj0t8h2ajapo95c.apps.googleusercontent.com', iss: 'accounts.google.com', email, email_verified: 'true', exp: String(Math.floor(Date.now() / 1000) + 600), nonce }) });
  try {
    // מיזוג לחשבון Google קיים
    global.fetch = tokeninfo('old@gmail.com');
    const m = await call('POST', '/tasks/guest/link', { token: 'g', body: { credential: 'x' } });
    assert.equal(m.body.merged, true); assert.match(m.body.token, /CT:exist/);
    assert.equal(db.get('todo/users/exist/tasks/t1').name, 'של האורח'); assert.equal(db.get('todo/users/exist/tasks/e1').name, 'ישנה');
    // אורח שני - חשבון Google חדש, דרך מעבר לגוגל וחזרה (כרטיס בתוך ה-nonce)
    await call('POST', '/tasks/guest/start', { body: { name: 'יוסי' } });
    const g2 = Object.keys(users).filter((u) => u.startsWith('g'))[1]; admin.tokens.g2 = { uid: g2 };
    const t = (await call('POST', '/tasks/guest/link-ticket', { token: 'g2' })).body.ticket;
    global.fetch = tokeninfo('new@gmail.com', t);
    const r = await call('POST', '/tasks/guest/link-redirect', { body: { credential: 'x' } });
    assert.match(r.location || '', /#ct=.*&lnk=1/);
    assert.equal(users[g2].email, 'new@gmail.com');
    global.fetch = tokeninfo('other@gmail.com');
    assert.equal((await call('POST', '/tasks/guest/link', { token: 'g2', body: { credential: 'x' } })).status, 400, 'כבר מחובר');
  } finally { global.fetch = realFetch; }
});

// ---------- אישור תנאים ----------
test('הסכמה: כבוי - אף אחד לא נחסם; פעיל - משתמש קיים מתבקש לאשר, בעל העסק אף פעם; נשמר גרסה ותאריך, בלי למחוק נתונים', async () => {
  const db = fakeDb({ todo: { users: { u1: { tasks: { t1: { name: 'משימה' } } } } } });
  const admin = fakeAdmin({}); admin.tokens.u = { uid: 'u1' }; admin.tokens.r = OWNER; admin.tokens.g = { uid: 'rg', email: 'ranizik@gmail.com', email_verified: true };
  const { call } = load(['tasksAccess', 'tasksConsent', 'tasksAdmin'], db, admin);
  assert.equal((await call('POST', '/tasks/consent/public', {})).body.active, false);
  assert.equal((await call('POST', '/tasks/consent/status', { token: 'u' })).body.need, false, 'כבוי - לא חוסם');
  await call('POST', '/tasks/access/config', { token: 'r', body: { consentActive: true } });
  assert.equal((await call('POST', '/tasks/consent/public', {})).body.active, true);
  assert.equal((await call('POST', '/tasks/consent/status', { token: 'u' })).body.need, true, 'משתמש קיים מתבקש לאשר');
  assert.equal((await call('POST', '/tasks/consent/status', { token: 'r' })).body.need, false, 'מנהל לא נחסם');
  assert.equal((await call('POST', '/tasks/consent/status', { token: 'g' })).body.need, false, 'חשבון Google של בעל העסק לא נחסם');
  assert.equal((await call('POST', '/tasks/consent/accept', { token: 'u', body: { terms: '0.9', privacy: '1.0' } })).status, 409, 'גרסה ישנה נדחית');
  assert.equal((await call('POST', '/tasks/consent/accept', { token: 'u', body: { terms: '1.0', privacy: '1.0', marketing: false } })).body.ok, true);
  const rec = db.get('todoConsent/u1');
  assert.equal(rec.termsV, '1.0'); assert.ok(rec.at > 0); assert.equal(rec.marketing, false);
  assert.equal((await call('POST', '/tasks/consent/status', { token: 'u' })).body.need, false);
  assert.equal(db.get('todo/users/u1/tasks/t1').name, 'משימה', 'הנתונים לא נפגעו');
  await call('POST', '/tasks/consent/marketing', { token: 'u', body: { on: true } });
  assert.equal(db.get('todoConsent/u1').marketing, true);
  assert.equal(Object.keys(db.get('todoConsentLog/u1')).length, 2, 'היסטוריית הסכמות');
  const list = (await call('POST', '/tasks/access/list', { token: 'r' })).body.users;
  assert.equal(list.find((x) => x.uid === 'u1').consent.termsV, '1.0');
});

test('תזכורות אישיות: "לפני המשימה" כמו ביומן, הגדרות "יום לפני", נודניק מוגבל, ערכים לא חוקיים נדחים', async () => {
  await atSendingHour(async () => {
  const soon = ilAgo(-25); // משימה בעוד 25 דקות
  const db = fakeDb({ todoPushTokens: { a: { d: { token: 'A' } }, b: { d: { token: 'B' } } },
    todoNag: { a: { before: [30], at: true }, b: { before: [], eve: false } },
    todo: { users: { a: { tasks: { t1: { name: 'פגישה', date: soon.date, time: soon.time, created: Date.now() - 864e5 } } }, b: { tasks: { t2: { name: 'שקט', date: soon.date, time: soon.time, created: Date.now() - 864e5 } } } } } });
  const admin = fakeAdmin({});
  const { timers, call } = load(['taskReminders', 'tasksAccess'], db, admin);
  const tick = timers.find((x) => x.kind === 'interval' && x.ms === 60000).f;
  await tick();
  const toA = admin.sent.filter((m) => m.tokens.includes('A')), toB = admin.sent.filter((m) => m.tokens.includes('B'));
  assert.equal(toA.length, 1); assert.match(toA[0].title, /^⏳ בעוד 30 דק׳: פגישה/);
  assert.equal(toB.length, 0, 'בלי "לפני" - לא נשלח כלום מראש');
  admin.sent.length = 0; await tick(); assert.equal(admin.sent.length, 0, 'לא חוזר');
  admin.tokens.a = { uid: 'a' };
  const s = (await call('POST', '/tasks/nag/settings', { token: 'a', body: { before: [1440, 30, 999, 60, 10], eveTime: '09:30', every: 60, max: 2, calAlert: true } })).body;
  assert.deepEqual(s.before, [1440, 30, 60], 'עד 3, רק ערכים חוקיים'); assert.equal(s.eveTime, '09:30'); assert.equal(s.every, 60); assert.equal(s.max, 2); assert.equal(s.calAlert, true);
  assert.equal((await call('POST', '/tasks/nag/settings', { token: 'a', body: { eveTime: '25:00' } })).body.eveTime, '09:30', 'שעה לא חוקית נדחית');
  });
});

// ---------- ארגונים (תכל׳ס לעסקים) ----------
test('ארגון: בקשה, אישור, עובדים, רשימות, דוח, הסרה עם העברת משימות', async () => {
  const db = fakeDb({ todoPushTokens: { 'staff-tasks': { d: { token: 'O' } }, boss: { d: { token: 'B' } }, w1: { d: { token: 'W' } } } });
  const admin = fakeAdmin({ boss: { name: 'דנה', email: 'boss@x.com' }, w1: { name: 'יוסי', email: 'w1@x.com' }, w2: { name: 'רון', email: 'w2@x.com' }, x: { name: 'זר', email: 'x@x.com' } });
  admin.tokens.b = { uid: 'boss', name: 'דנה', email: 'boss@x.com' };
  admin.tokens.w1 = { uid: 'w1', name: 'יוסי' };
  admin.tokens.w2 = { uid: 'w2', name: 'רון' };
  admin.tokens.x = { uid: 'x', name: 'זר' };
  admin.tokens.r = OWNER;
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksOrg'], db, admin);

  let r = await call('POST', '/tasks/org/request', { token: 'b', body: { name: 'פיצה דנה' } });
  assert.equal(r.body.status, 'pending');
  assert.ok(admin.sent.some((m) => m.title.includes('בקשה לפתיחת ארגון')), 'רני מקבל התראה');
  r = await call('POST', '/tasks/org/mine', { token: 'b' });
  assert.equal(r.body.org.status, 'pending'); assert.equal(r.body.members, undefined, 'לפני אישור – בלי פרטים');
  assert.equal((await call('POST', '/tasks/org/add', { token: 'b', body: { email: 'w1@x.com' } })).body.ok, false, 'לפני אישור אי אפשר לצרף');
  assert.equal((await call('POST', '/tasks/org/admin-list', { token: 'b' })).status, 401);
  const orgId = (await call('POST', '/tasks/org/admin-list', { token: 'r' })).body.orgs[0].id;
  await call('POST', '/tasks/org/admin-set', { token: 'r', body: { orgId, action: 'approve' } });

  r = await call('POST', '/tasks/org/add', { token: 'b', body: { email: 'w1@x.com' } });
  assert.equal(r.body.ok, true);
  const link = (await call('POST', '/tasks/org/invite', { token: 'b' })).body.link;
  const [oid, tok] = link.split('?org=')[1].split('.');
  assert.equal((await call('POST', '/tasks/org/join', { token: 'w2', body: { orgId: oid, token: 'bad' } })).body.ok, false);
  db.ref('todoAccess/users/w2').set({ pending: true, name: 'רון' }); // משתמש חדש שממתין לאישור
  r = await call('POST', '/tasks/org/join', { token: 'w2', body: { orgId: oid, token: tok } });
  assert.equal(r.body.pending, true, 'קישור = בקשה, לא הצטרפות מיידית');
  assert.equal(db.get(`todoOrgs/${orgId}/members/w2`), undefined);
  assert.equal(db.get('todoAccess/users/w2/orgReq/name'), 'פיצה דנה');
  assert.ok(admin.sent.some((m) => m.title.includes('🙋')), 'המנהל מקבל התראה');
  r = await call('POST', '/tasks/org/mine', { token: 'b' });
  assert.deepEqual(r.body.requests.map((x) => x.uid), ['w2']);
  assert.equal((await call('POST', '/tasks/org/approve', { token: 'w1', body: { uid: 'w2', approve: true } })).status, 403, 'עובד לא מאשר');
  assert.equal((await call('POST', '/tasks/org/approve', { token: 'b', body: { uid: 'w2', approve: true } })).body.ok, true);
  assert.ok(db.get(`todoOrgs/${orgId}/members/w2`) && !db.get(`todoOrgs/${orgId}/requests/w2`));
  assert.ok(!db.get('todoAccess/users/w2/pending') && db.get('todoAccess/users/w2/until') > Date.now(), 'אישור המנהל פותח את האפליקציה');
  // דחייה
  await call('POST', '/tasks/org/join', { token: 'x', body: { orgId: oid, token: tok } });
  assert.equal((await call('POST', '/tasks/org/approve', { token: 'b', body: { uid: 'x', approve: false } })).body.rejected, true);
  assert.equal(db.get(`todoOrgs/${orgId}/members/x`), undefined);
  assert.equal(db.get(`todoOrgs/${orgId}/requests/x`), undefined);
  assert.equal((await call('POST', '/tasks/org/invite', { token: 'w1' })).status, 403, 'עובד לא מזמין');

  r = await call('POST', '/tasks/org/list-create', { token: 'b', body: { name: 'משמרת ערב', members: ['w1', 'x'] } });
  const listId = r.body.listId;
  const list = db.get(`todo/shared/${listId}`);
  assert.ok(list.members.w1 && list.members.boss && !list.members.x, 'רק חברי ארגון');
  assert.equal(list.org, orgId);
  assert.equal(db.get(`todo/userLists/w1/${listId}`), true);

  // עובד לא מצרף ולא יוצא בעצמו, ואין הצטרפות בקישור
  assert.equal((await call('POST', '/tasks/lists/add', { token: 'w1', body: { listId, email: 'w2@x.com' } })).body.ok, false);
  assert.equal((await call('POST', '/tasks/lists/join', { token: 'w2', body: { listId, invite: list.invite } })).body.ok, false);
  assert.equal((await call('POST', '/tasks/lists/leave', { token: 'w1', body: { listId } })).body.ok, false);
  assert.ok(db.get(`todo/shared/${listId}/members/w1`), 'עדיין ברשימה');

  // משימות + דוח
  const day = new Date(Date.now() - 2 * 864e5).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  db.ref(`todo/shared/${listId}/tasks`).set({
    t1: { name: 'לנקות', who: { uid: 'w1', name: 'יוסי' }, date: day },
    t2: { name: 'להזמין', who: { uid: 'w1', name: 'יוסי' } },
    t3: { name: 'קופה', who: { uid: 'w1', name: 'יוסי' }, done: true, doneAt: Date.now() },
    t4: { name: 'כללי' },
  });
  r = await call('POST', '/tasks/org/report', { token: 'b' });
  const row = r.body.rows.find((x) => x.uid === 'w1');
  assert.deepEqual([row.open, row.overdue, row.done7], [2, 1, 1]);
  assert.equal(r.body.unassigned.open, 1);
  assert.equal(row.last, undefined, 'בלי זמני כניסה');
  assert.equal((await call('POST', '/tasks/org/report', { token: 'w1' })).status, 403);

  // תפקידים: בעלים ממנה מנהל; מנהל לא מסיר מנהל
  await call('POST', '/tasks/org/role', { token: 'b', body: { uid: 'w2', role: 'manager' } });
  assert.equal((await call('POST', '/tasks/org/role', { token: 'w2', body: { uid: 'w1', role: 'manager' } })).status, 403);
  assert.equal((await call('POST', '/tasks/org/report', { token: 'w2' })).body.ok, true, 'מנהל רואה דוח');

  // הסרת עובד: יוצא מהרשימות, המשימות הפתוחות עוברות למנהל שהסיר
  r = await call('POST', '/tasks/org/remove', { token: 'w2', body: { uid: 'w1' } });
  assert.equal(r.body.moved, 2);
  assert.equal(db.get(`todo/shared/${listId}/members/w1`), undefined);
  assert.equal(db.get(`todo/userLists/w1/${listId}`), undefined);
  assert.equal(db.get(`todo/shared/${listId}/tasks/t1/who/uid`), 'w2');
  assert.equal(db.get(`todo/shared/${listId}/tasks/t3/who/uid`), 'w1', 'משימה שבוצעה נשארת כמו שהיא');
  assert.ok(db.get(`todo/shared/${listId}/members/w2`), 'המנהל קיבל גישה לרשימה');
  assert.equal(db.get('todoUserOrg/w1'), undefined);
  assert.equal((await call('POST', '/tasks/org/remove', { token: 'w2', body: { uid: 'boss' } })).status, 403, 'בעלים לא מוסר');
  assert.equal((await call('POST', '/tasks/org/leave', { token: 'b' })).body.ok, false, 'בעלים לא עוזב');

  // אחרי הסרה – העובד יכול לצאת מרשימות שנשארו לו (לא רלוונטי) ואין לו ארגון
  assert.equal((await call('POST', '/tasks/org/mine', { token: 'w1' })).body.org, null);
  // שינוי שם: ארגון – בעלים בלבד; רשימה – מנהל
  assert.equal((await call('POST', '/tasks/org/rename', { token: 'w2', body: { name: 'אחר' } })).status, 403);
  assert.equal((await call('POST', '/tasks/org/rename', { token: 'b', body: { name: 'בית הבירה' } })).body.ok, true);
  assert.equal(db.get(`todoOrgs/${orgId}/name`), 'בית הבירה');
  assert.equal((await call('POST', '/tasks/org/list-rename', { token: 'w2', body: { listId, name: 'בוקר' } })).body.ok, true);
  assert.equal(db.get(`todo/shared/${listId}/name`), 'בוקר');
  // מחיקת רשימה – בעלים בלבד
  assert.equal((await call('POST', '/tasks/org/list-delete', { token: 'w2', body: { listId } })).status, 403);
  assert.equal((await call('POST', '/tasks/org/list-delete', { token: 'b', body: { listId } })).body.ok, true);
  assert.equal(db.get(`todo/shared/${listId}`), undefined);
});

// ---------- שפות: תזכורות והתראות בשפת המשתמש ----------
test('שפה: /tasks/prefs נשמר, וההתראות מתורגמות בלי לגעת בתוכן המשתמש', async () => {
  const { tr, U } = require('../tasksI18n');
  assert.equal(tr('en', '⏰ הגיע הזמן: ' + U('לקנות חלב')), '⏰ Time\'s up: לקנות חלב');
  assert.equal(tr('ru', 'מחר בשעה 10:00'), 'Завтра в 10:00');
  assert.equal(tr('fr', 'היום בשעה 09:30'), 'Aujourd\'hui à 09:30');
  assert.equal(tr('es', '⏳ בעוד 30 דק׳: ' + U('x')), '⏳ En 30 min: x');
  assert.equal(tr('ar', 'נקבע ל-15:00 (באיחור: 20 דק׳). סמן ✅ בוצע כדי להפסיק'), 'مقررة في 15:00 (متأخرة: 20 د). اضغط ✅ تم للإيقاف');
  assert.equal(tr('he', '👥 ' + U('בית')), '👥 בית');
  assert.ok(!/[֐-׿]/.test(tr('en', '👥 צורפת לרשימה "' + U('L') + '"')), 'אין עברית שנשארה');

  const db = fakeDb({ todoPushTokens: { u1: { d: { token: 'T1' } } } });
  const admin = fakeAdmin({ u1: { name: 'Dana' } });
  admin.tokens.a = { uid: 'u1', name: 'Dana' };
  const { call } = load(['taskReminders'], db, admin);
  assert.equal((await call('POST', '/tasks/prefs', { token: 'a', body: { lang: 'xx' } })).status, 400);
  assert.equal((await call('POST', '/tasks/prefs', { token: 'a', body: { lang: 'en' } })).body.lang, 'en');
  assert.equal((await call('POST', '/tasks/prefs', { token: 'a' })).body.lang, 'en');
  const send = require('../taskReminders').sendToUser;
  await send('u1', '⏰ הגיע הזמן: ' + U('לקנות חלב'), 'עכשיו - 10:00', 't1', { act: 'x' });
  const m = admin.sent[admin.sent.length - 1];
  assert.equal(m.title, '⏰ Time\'s up: לקנות חלב');
  assert.equal(m.body, 'Now - 10:00');
  assert.equal(m.data.l1, '✅ Done');
});

test('אזור זמן: משימה של לקוח בניו יורק מתוזמנת לפי השעה שלו', () => {
  const { ilTime, validTz } = require('../taskReminders');
  assert.equal(validTz('America/New_York'), 'America/New_York');
  assert.equal(validTz('Mars/Base'), null);
  // 3 בנובמבר 2026: ניו יורק UTC-5, ישראל UTC+2
  assert.equal(new Date(ilTime('2026-11-03', '10:00', 'America/New_York')).toISOString(), '2026-11-03T15:00:00.000Z');
  assert.equal(new Date(ilTime('2026-11-03', '10:00')).toISOString(), '2026-11-03T08:00:00.000Z', 'ברירת מחדל: ישראל');
  assert.equal(new Date(ilTime('2026-07-01', '10:00', 'America/Los_Angeles')).toISOString(), '2026-07-01T17:00:00.000Z', 'שעון קיץ');
});

// ── פניות תמיכה ──
// הלקוח פותח פנייה, בעל העסק רואה אותה ומשיב, והתשובה חוזרת ללקוח עם התראה.
test('פניות: לקוח פותח, מנהל רואה ומשיב, הלקוח מקבל', async () => {
  const db = fakeDb({});
  const admin = fakeAdmin({ u1: { email: 'dana@example.com', name: 'דנה' } });
  admin.tokens.u = { uid: 'u1', name: 'דנה', email: 'dana@example.com' };
  admin.tokens.boss = { uid: 'staff-tasks', gadmin: true };
  const { call } = load(['taskReminders', 'tasksTickets'], db, admin);

  const open = await call('POST', '/tasks/tickets/open', { token: 'u', body: {
    text: 'לא מצליחה לחבר את היומן', platform: 'android', version: '2026-12-03a',
    diag: ['תקלה סנכרון ליומן — לא מחובר'] } });
  assert.equal(open.body.ok, true);
  const id = open.body.id;
  assert.ok(id, 'לא חזר מזהה פנייה');

  // המנהל רואה אותה, עם מי פנה ועם מה שהבדיקה מצאה
  const list = await call('POST', '/tasks/tickets/list', { token: 'boss', body: {} });
  assert.equal(list.body.tickets.length, 1);
  const t = list.body.tickets[0];
  assert.equal(t.uid, 'u1');
  assert.equal(t.email, 'dana@example.com');
  assert.equal(t.unreadAdmin, true, 'הפנייה לא סומנה כממתינה לתשובה');
  assert.equal(t.msgs[0].text, 'לא מצליחה לחבר את היומן');
  assert.match(t.diag[0], /יומן/);

  // משתמש אחר לא יכול לראות פניות
  const notBoss = await call('POST', '/tasks/tickets/list', { token: 'u', body: {} });
  assert.equal(notBoss.status, 401, 'משתמש רגיל קיבל גישה לרשימת הפניות');

  // תשובת המנהל
  const rep = await call('POST', '/tasks/tickets/reply', { token: 'boss', body: { uid: 'u1', id, text: 'תיכנסי ל-📅 ותאשרי' } });
  assert.equal(rep.body.ok, true);
  const mine = await call('POST', '/tasks/tickets/mine', { token: 'u', body: {} });
  const mt = mine.body.tickets[0];
  assert.equal(mt.msgs.length, 2);
  assert.equal(mt.msgs[1].from, 'admin');
  assert.equal(mt.unreadUser, true, 'הלקוח לא סומן שיש לו תשובה');

  // קריאת התשובה מורידה את הסימון, וסגירה סוגרת
  await call('POST', '/tasks/tickets/seen', { token: 'u', body: { id } });
  assert.equal(db.store.todoTickets.u1[id].unreadUser, false);
  await call('POST', '/tasks/tickets/close', { token: 'boss', body: { uid: 'u1', id } });
  assert.equal(db.store.todoTickets.u1[id].status, 'closed');
});

test('פניות: לקוח לא יכול לכתוב בפנייה של מישהו אחר', async () => {
  const db = fakeDb({});
  const admin = fakeAdmin({ u1: {}, u2: {} });
  admin.tokens.a = { uid: 'u1' };
  admin.tokens.b = { uid: 'u2' };
  const { call } = load(['taskReminders', 'tasksTickets'], db, admin);
  const o = await call('POST', '/tasks/tickets/open', { token: 'a', body: { text: 'פנייה פרטית' } });
  const id = o.body.id;
  // u2 מנסה להשיב ולציין uid אחר - בלי הרשאת מנהל זה נכתב אצלו, לא אצל u1
  const r = await call('POST', '/tasks/tickets/reply', { token: 'b', body: { uid: 'u1', id, text: 'חדירה' } });
  assert.equal(r.status, 404, 'פנייה של משתמש אחר נפתחה בטעות');
  assert.equal(Object.values(db.store.todoTickets.u1[id].msgs).length, 1, 'נוספה הודעה לפנייה של מישהו אחר');
});

test('דיווח תקלה אוטומטי: נשמר, ולא מוצף', async () => {
  const db = fakeDb({});
  const admin = fakeAdmin({ u1: { email: 'x@y.z' } });
  admin.tokens.u = { uid: 'u1' };
  admin.tokens.boss = { uid: 'staff-tasks', gadmin: true };
  const { call } = load(['taskReminders', 'tasksTickets'], db, admin);

  await call('POST', '/tasks/diag', { token: 'u', body: { items: ['המיקרופון לא נפתח'], platform: 'iphone' } });
  assert.equal(db.store.todoDiag.u1.items[0], 'המיקרופון לא נפתח');
  const at1 = db.store.todoDiag.u1.at;

  // אותו דיווח שוב מיד - לא נכתב מחדש
  const again = await call('POST', '/tasks/diag', { token: 'u', body: { items: ['המיקרופון לא נפתח'] } });
  assert.equal(again.body.skipped, 'recent');
  assert.equal(db.store.todoDiag.u1.at, at1);

  // תקלה אחרת כן נכתבת
  await call('POST', '/tasks/diag', { token: 'u', body: { items: ['ההתראות חסומות'] } });
  assert.equal(db.store.todoDiag.u1.items[0], 'ההתראות חסומות');

  // והמנהל רואה את זה
  const list = await call('POST', '/tasks/tickets/list', { token: 'boss', body: {} });
  assert.equal(list.body.diag.length, 1);
  assert.equal(list.body.diag[0].uid, 'u1');
});

// ---------- סיכום בוקר ----------
test('תכל׳סת היום: התראה אחת ביום עם משימות היום, לא פעמיים, ולא למי שכיבה', async () => {
  const today = ilAgo(0).date, now = ilAgo(0).time;
  const yest = new Date(Date.parse(today + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
  const db = fakeDb({
    todoPushTokens: { u1: { d: { token: 'A' } }, u2: { d: { token: 'B' } }, u3: { d: { token: 'C' } } },
    todoNag: { u1: { amTime: now, amShabbat: true }, u2: { amTime: now, am: false, amShabbat: true }, u3: { amTime: now, amShabbat: true } },
    todo: {
      users: {
        u1: { tasks: { t1: { name: 'להזמין קולה', date: today }, t2: { name: 'לשלם לספק', date: yest }, t3: { name: 'בוצע', date: today, done: true } } },
        u2: { tasks: { t1: { name: 'משהו', date: today } } },
        u3: { tasks: { t1: { name: 'מחרתיים', date: ilAgo(-2 * 1440).date } } },
      },
    },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  const tick = timers.find((x) => x.kind === 'interval' && x.ms === 60000).f;

  await tick();
  const am = () => admin.sent.filter((m) => m.title.startsWith('תכל׳סת היום'));
  assert.equal(am().length, 1, 'רק משתמש אחד מקבל סיכום בוקר');
  assert.equal(am()[0].tokens[0], 'A');
  assert.equal(am()[0].title, 'תכל׳סת היום · אחת ודי', am()[0].title);
  assert.ok(am()[0].body.startsWith('לשלם לספק'), 'מה שבאיחור מופיע ראשון: ' + am()[0].body);
  assert.ok(am()[0].body.includes('להזמין קולה'), am()[0].body);
  assert.ok(am()[0].body.includes('1 מהימים הקודמים'), 'סופר גם משימות באיחור');
  assert.ok(!am()[0].body.includes('בוצע'), 'משימה שבוצעה לא נספרת');
  assert.equal(db.store.todoNag.u1.amAt, today);
  // u3 יש לו רק משימה עתידית - מסומן ליום הזה בלי התראה
  assert.equal(db.store.todoNag.u3.amAt, today);

  admin.sent.length = 0;
  await tick();
  assert.equal(am().length, 0, 'לא נשלח פעמיים באותו יום');
});

test('תכל׳סת היום: מחוץ לחלון השעתיים לא נשלח', async () => {
  const today = ilAgo(0).date;
  const db = fakeDb({
    todoPushTokens: { u1: { d: { token: 'A' } } },
    todoNag: { u1: { amTime: ilAgo(5 * 60).time, amShabbat: true } }, // השעה שנבחרה עברה לפני 5 שעות
    todo: { users: { u1: { tasks: { t1: { name: 'משימה', date: today } } } } },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  assert.equal(admin.sent.filter((m) => m.title.startsWith('תכל׳סת היום')).length, 0);
  assert.equal((db.store.todoNag.u1 || {}).amAt, undefined, 'גם לא מסומן כנשלח');
});

test('תכל׳סת היום: משימה ברשימה משותפת מגיעה רק למי שהיא באחריותו', async () => {
  const today = ilAgo(0).date, now = ilAgo(0).time;
  const db = fakeDb({
    todoPushTokens: { a1: { d: { token: 'A' } }, b2: { d: { token: 'B' } } },
    todoNag: { a1: { amTime: now, amShabbat: true }, b2: { amTime: now, amShabbat: true } },
    todo: {
      shared: { L1: { name: 'הבית', members: { a1: { name: 'רני' }, b2: { name: 'נוגה' } },
        tasks: { t1: { name: 'לקנות חלב', date: today, who: { uid: 'b2', name: 'נוגה' } } } } },
    },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  const am = admin.sent.filter((m) => m.title.startsWith('תכל׳סת היום'));
  assert.equal(am.length, 1);
  assert.equal(am[0].tokens[0], 'B');
  assert.ok(am[0].body.includes('[הבית] לקנות חלב'), am[0].body);
});

// ---------- החזרה ונטישה ----------
test('נתונים: דוח החזרה מזהה מי נרשם ולא חזר, מי נעלם ומי נאמן', async () => {
  const DAY = 864e5, now = Date.now();
  const day = (i) => new Date(now - i * DAY).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const daily = {};
  const mark = (i, uid) => { (daily[day(i)] = daily[day(i)] || { active: {} }).active[uid] = now - i * DAY; };
  // loyal: נכנס כל יום בשבוע האחרון. ghost: רק ביום ההרשמה. gone: היה פעיל ונעלם לפני 20 יום
  for (let i = 0; i <= 6; i++) mark(i, 'loyal');
  mark(10, 'ghost');
  for (let i = 20; i <= 24; i++) mark(i, 'gone');
  const db = fakeDb({
    todoStats: { daily, users: { loyal: { last: now }, ghost: { last: now - 10 * DAY }, gone: { last: now - 20 * DAY } } },
    todo: { users: { loyal: { tasks: { t: { name: 'x', created: now } } }, ghost: { tasks: {} }, gone: { tasks: { t: { name: 'y', created: now - 22 * DAY } } } } },
  });
  const admin = fakeAdmin({
    loyal: { created: now - 30 * DAY, name: 'נאמן', email: 'l@x.com' },
    ghost: { created: now - 10 * DAY, name: 'רפאים', email: 'g@x.com' },
    gone: { created: now - 25 * DAY, name: 'נעלם', email: 'z@x.com' },
  });
  admin.tokens.r = OWNER;
  const { call } = load(['tasksStats', 'tasksAccess'], db, admin);
  const r = await call('POST', '/tasks/stats/summary', { token: 'r', body: {} });
  const ret = r.body.retention;
  assert.ok(ret, 'יש בלוק retention');
  assert.equal(ret.oneAndDone, 1, 'אחד נרשם ולא חזר');
  assert.equal(ret.noTask, 1, 'אחד לא הוסיף משימה');
  assert.equal(ret.core, 1, 'אחד נאמן');
  assert.equal(ret.lost, 0);
  assert.equal(ret.atRisk, 1, 'מי שהיה פעיל ונעלם לפני 20 יום');
  assert.ok(ret.watch.some((w) => w.uid === 'gone'), 'מי שנעלם מופיע ברשימה לטיפול');
  assert.ok(Array.isArray(ret.cohorts));
});

test('תכל׳סת היום: סדר לפי דחיפות, וברכה כשאתמול נסגר הכול', async () => {
  const today = ilAgo(0).date, now = ilAgo(0).time;
  const yest = new Date(Date.parse(today + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
  const db = fakeDb({
    todoPushTokens: { u1: { d: { token: 'A' } }, u2: { d: { token: 'B' } } },
    todoNag: { u1: { amTime: now, amShabbat: true }, u2: { amTime: now, amShabbat: true } },
    todo: {
      users: {
        // u1: אתמול הכול נסגר, והיום יש דחופה אחת ורגילה אחת
        u1: { tasks: {
          y1: { name: 'אתמול', date: yest, done: true },
          t1: { name: 'רגילה', date: today, pri: 'low', time: '09:00' },
          t2: { name: 'דחופה', date: today, pri: 'high', time: '17:00' },
        } },
        // u2: אתמול נשארה משימה פתוחה - בלי ברכה, והכותרת מדברת על איחור
        u2: { tasks: { y1: { name: 'נשארה פתוחה', date: yest }, y2: { name: 'גם זו', date: yest } } },
      },
    },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  const am = admin.sent.filter((m) => m.title.startsWith('תכל׳סת היום'));
  assert.equal(am.length, 2);
  const a = am.find((m) => m.tokens[0] === 'A'), b = am.find((m) => m.tokens[0] === 'B');
  assert.equal(a.title, 'תכל׳סת היום · אתמול סגרת הכול 👏');
  assert.ok(a.body.startsWith('דחופה'), 'הדחופה לפני הרגילה למרות שהשעה מאוחרת יותר: ' + a.body);
  assert.equal(b.title, 'תכל׳סת היום · 2 משימות באיחור');
  assert.ok(!b.body.includes('👏'));
});

// ---------- החזרת מי שנעלם ----------
test('החזרה: הודעה אוטומטית רק למי שנעלם, פעם אחת, ועם המשימות שלו', async () => {
  const DAY = 864e5, now = Date.now();
  const db = fakeDb({
    todoPushTokens: { away: { d: { token: 'A' } }, here: { d: { token: 'H' } }, mute: {} },
    todoStats: { users: { away: { last: now - 20 * DAY }, here: { last: now - 1 * DAY }, mute: { last: now - 40 * DAY } } },
    todoCfg: { winback: { on: true, hour: ilAgo(0).time.slice(0, 2) + ':00', shabbat: true, plan: thisWeekPlan() } },
    todo: { users: {
      away: { tasks: { t1: { name: 'לשלם לספק' }, t2: { name: 'להזמין קולה' }, t3: { name: 'ישן', done: true } } },
      here: { tasks: { t1: { name: 'משהו' } } },
      mute: { tasks: { t1: { name: 'בלי התראות' } } },
    } },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  const tick = timers.find((x) => x.kind === 'interval' && x.ms === 60000).f;

  await tick();
  const wb = () => admin.sent.filter((m) => m.data && m.data.taskId === 'winback');
  assert.equal(wb().length, 1, 'רק מי שנעלם ויש לו התראות');
  assert.equal(wb()[0].tokens[0], 'A');
  assert.equal(wb()[0].title, 'תכל׳ס · 2 משימות מחכות לך', wb()[0].title);
  assert.ok(wb()[0].body.includes('לשלם לספק'), wb()[0].body);
  assert.ok(!wb()[0].body.includes('ישן'), 'משימה שבוצעה לא נספרת');
  assert.equal(db.store.todoWinback.away.n, 1);

  // אותו יום – לא רץ שוב
  admin.sent.length = 0;
  await tick();
  assert.equal(wb().length, 0);
});

test('החזרה: כיבוי בהגדרות, ושליחה ידנית מהפאנל', async () => {
  const DAY = 864e5, now = Date.now();
  const db = fakeDb({
    todoPushTokens: { away: { d: { token: 'A' } } },
    todoStats: { users: { away: { last: now - 20 * DAY } } },
    todoCfg: { winback: { on: false, hour: ilAgo(0).time.slice(0, 2) + ':00', shabbat: true, plan: thisWeekPlan() } },
    todo: { users: { away: { tasks: {} } } },
  });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  admin.tokens.u = { uid: 'away' };
  const { timers, call } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  assert.equal(admin.sent.filter((m) => m.data && m.data.taskId === 'winback').length, 0, 'כבוי = לא נשלח');

  // משתמש רגיל לא יכול לשלוח
  const no = await call('POST', '/tasks/winback/send', { token: 'u', body: { uid: 'away' } });
  assert.equal(no.status, 401);

  // בעל העסק כן, וגם למי שאין לו משימות
  const r = await call('POST', '/tasks/winback/send', { token: 'r', body: { uid: 'away' } });
  assert.equal(r.body.ok, true);
  const m = admin.sent.filter((x) => x.data && x.data.taskId === 'winback');
  assert.equal(m.length, 1);
  assert.equal(m[0].title, 'תכל׳ס מחכה לך');
  assert.equal(db.store.todoWinback.away.by, 'manual');

  const cfg = await call('POST', '/tasks/winback/cfg', { token: 'r', body: { on: true, days: 14 } });
  assert.equal(cfg.body.on, true);
  assert.equal(cfg.body.days, 14);
});

test('החזרה: נשלח לפי השעה אצל המשתמש, ולא בשישי-שבת', async () => {
  const DAY = 864e5, now = Date.now();
  // שעה 10:00 בטוקיו (UTC+9) היא בדיוק עכשיו, מתי שלא תרוץ הבדיקה
  const hNow = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', hour: '2-digit' }).format(new Date()));
  const zone = (want) => 'Etc/GMT' + (((want - hNow) % 24 + 24) % 24 > 12 ? '+' + (24 - (((want - hNow) % 24 + 24) % 24)) : '-' + (((want - hNow) % 24 + 24) % 24));
  const tz10 = zone(10); // אזור זמן שבו השעה עכשיו 10
  const tz3 = zone(3);   // אזור זמן שבו השעה עכשיו 3 בלילה
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: tz10, weekday: 'short' }).format(new Date());
  const db = fakeDb({
    todoPushTokens: { far: { d: { token: 'F' } }, night: { d: { token: 'N' } } },
    todoPrefs: { far: { tz: tz10 }, night: { tz: tz3 } },
    todoStats: { users: { far: { last: now - 20 * DAY }, night: { last: now - 20 * DAY } } },
    todoCfg: { winback: { on: true, hour: '10:00', shabbat: true, plan: thisWeekPlan() } },
    todo: { users: { far: { tasks: { t: { name: 'משימה' } } }, night: { tasks: { t: { name: 'משימה' } } } } },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  const wb = admin.sent.filter((m) => m.data && m.data.taskId === 'winback');
  assert.equal(wb.length, 1, 'רק מי שאצלו 10 בבוקר');
  assert.equal(wb[0].tokens[0], 'F');

  // אותו מצב בדיוק, אבל בלי אישור לשישי-שבת
  const db2 = fakeDb({
    todoPushTokens: { far: { d: { token: 'F' } } },
    todoPrefs: { far: { tz: tz10 } },
    todoStats: { users: { far: { last: now - 20 * DAY } } },
    todoCfg: { winback: { on: true, hour: '10:00', plan: thisWeekPlan() } },
    todo: { users: { far: { tasks: { t: { name: 'משימה' } } } } },
  });
  const admin2 = fakeAdmin({});
  const { timers: t2 } = load(['taskReminders', 'tasksAccess'], db2, admin2);
  await t2.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  const n2 = admin2.sent.filter((m) => m.data && m.data.taskId === 'winback').length;
  assert.equal(n2, ['Fri', 'Sat'].includes(wd) ? 0 : 1, 'בשישי-שבת לא שולחים (' + wd + ')');
});

test('החזרה: שישי ושבת מדולגים, לפי היום אצל המשתמש', async () => {
  const { restDay } = require('../taskReminders');
  const at9 = (d) => Date.parse('2026-12-0' + d + 'T09:00:00+02:00'); // 4=שישי 5=שבת 6=ראשון
  assert.equal(restDay(at9(4), null, false), true, 'שישי');
  assert.equal(restDay(at9(5), null, false), true, 'שבת');
  assert.equal(restDay(at9(6), null, false), false, 'ראשון');
  assert.equal(restDay(at9(3), null, false), false, 'חמישי');
  assert.equal(restDay(at9(4), null, true), false, 'כשמאשרים – גם בשישי');
  // לפי היום אצל המשתמש: בישראל עוד חמישי בערב, בטוקיו כבר שישי
  const thuEve = Date.parse('2026-12-03T22:00:00+02:00');
  assert.equal(restDay(thuEve, 'Asia/Jerusalem', false), false);
  assert.equal(restDay(thuEve, 'Asia/Tokyo', false), true);
});

test('החזרה: תצוגה מקדימה מראה מה יישלח ומה השעה אצלו – בלי לשלוח', async () => {
  const DAY = 864e5, now = Date.now();
  const hNow = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', hour: '2-digit' }).format(new Date()));
  const zone = (want) => 'Etc/GMT' + (((want - hNow) % 24 + 24) % 24 > 12 ? '+' + (24 - (((want - hNow) % 24 + 24) % 24)) : '-' + (((want - hNow) % 24 + 24) % 24));
  const db = fakeDb({
    todoPushTokens: { night: { d: { token: 'N' } } },
    todoPrefs: { night: { tz: zone(2) } },           // אצלו עכשיו 02:00
    todoStats: { users: { night: { last: now - 20 * DAY } } },
    todo: { users: { night: { tasks: { t1: { name: 'לשלם לספק' }, t2: { name: 'להזמין קולה' }, t3: { name: 'ישן', done: true } } } } },
  });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);

  const p = await call('POST', '/tasks/winback/send', { token: 'r', body: { uid: 'night', preview: true } });
  assert.equal(p.body.ok, true);
  assert.equal(p.body.preview.title, 'תכל׳ס · 2 משימות מחכות לך');
  assert.ok(p.body.preview.body.includes('לשלם לספק'));
  assert.equal(p.body.preview.hm.slice(0, 2), '02', 'השעה אצלו, לא אצלנו');
  assert.equal(p.body.preview.night, true, 'מסמן שזו שעת לילה אצלו');
  assert.equal(admin.sent.length, 0, 'תצוגה מקדימה לא שולחת כלום');
  assert.equal(db.store.todoWinback, undefined, 'ולא נרשמת כשליחה');

  // ורק אחרי אישור – נשלח באמת
  const r = await call('POST', '/tasks/winback/send', { token: 'r', body: { uid: 'night' } });
  assert.equal(r.body.ok, true);
  assert.equal(admin.sent.length, 1);
  assert.equal(db.store.todoWinback.night.n, 1);
});

test('החזרה: בלי הגדרה מפורשת – כבוי, לא נשלח כלום', async () => {
  const DAY = 864e5, now = Date.now();
  const db = fakeDb({
    todoPushTokens: { away: { d: { token: 'A' } } },
    todoStats: { users: { away: { last: now - 30 * DAY } } },
    todo: { users: { away: { tasks: { t: { name: 'משימה' } } } } },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  assert.equal(admin.sent.filter((m) => m.data && m.data.taskId === 'winback').length, 0);
  assert.equal(db.store.todoWinback, undefined);
});

test('תכל׳סת היום: לא נשלחת בשישי-שבת, אלא אם המשתמש ביקש', async () => {
  const today = ilAgo(0).date, now = ilAgo(0).time;
  const hNow = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hourCycle: 'h23', hour: '2-digit' }).format(new Date()));
  const zone = (want) => 'Etc/GMT' + (((want - hNow) % 24 + 24) % 24 > 12 ? '+' + (24 - (((want - hNow) % 24 + 24) % 24)) : '-' + (((want - hNow) % 24 + 24) % 24));
  // u1 בישראל: תלוי ביום בפועל. u2 ביקש גם בשישי-שבת – תמיד מקבל
  const db = fakeDb({
    todoPushTokens: { u1: { d: { token: 'A' } }, u2: { d: { token: 'B' } } },
    todoNag: { u1: { amTime: now }, u2: { amTime: now, amShabbat: true } },
    todo: { users: { u1: { tasks: { t: { name: 'משימה', date: today } } }, u2: { tasks: { t: { name: 'משימה', date: today } } } } },
  });
  const admin = fakeAdmin({});
  const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
  await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
  const am = admin.sent.filter((m) => m.title.startsWith('תכל׳סת היום'));
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short' }).format(new Date());
  const rest = ['Fri', 'Sat'].includes(wd);
  assert.ok(am.some((m) => m.tokens[0] === 'B'), 'מי שאישר שישי-שבת תמיד מקבל');
  assert.equal(am.some((m) => m.tokens[0] === 'A'), !rest, 'בשישי-שבת לא נשלח (' + wd + ')');
  assert.equal(zone(10).length > 0, true);
});

// ---------- יום שליחה שבועי מתחלף ----------
test('החזרה: יום השליחה נבחר פעם בשבוע, בין ראשון לחמישי, ומתחלף', () => {
  const { pickDay, weekKey } = require('../taskReminders');
  assert.equal(pickDay(5, null, 0), null, 'שישי - אין שליחה, מחכים לשבוע הבא');
  assert.equal(pickDay(6, null, 0), null, 'שבת - אותו דבר');
  assert.equal(pickDay(0, null, 0), 0, 'ראשון זמין כשאין היסטוריה');
  assert.equal(pickDay(0, 0, 0), 1, 'לא חוזרים על היום של שבוע שעבר');
  assert.equal(pickDay(2, 0, 0), 2, 'בוחרים רק מימים שעוד לא עברו');
  assert.equal(pickDay(4, 4, 0), 4, 'כשנשאר רק יום אחד - גם אם הוא כמו שבוע שעבר');
  for (let i = 0; i < 60; i++) {
    const d = pickDay(0, 3);
    assert.ok(d >= 0 && d <= 4, 'תמיד בין ראשון לחמישי: ' + d);
    assert.notEqual(d, 3, 'אף פעם לא היום של שבוע שעבר');
  }
  assert.equal(weekKey('2026-12-04', 5), '2026-11-29', 'מפתח השבוע = יום ראשון שלו');
  assert.equal(weekKey('2026-11-29', 0), '2026-11-29');
});

test('החזרה: ביום שאינו יום השליחה - לא נשלח כלום', async () => {
  const DAY = 864e5, now = Date.now();
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .indexOf(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short' }).format(new Date()));
  const date = ilAgo(0).date;
  const wk = new Date(Date.parse(date + 'T00:00:00Z') - dow * DAY).toISOString().slice(0, 10);
  const mk = (plan) => fakeDb({
    todoPushTokens: { away: { d: { token: 'A' } } },
    todoStats: { users: { away: { last: now - 20 * DAY } } },
    todoCfg: { winback: { on: true, hour: ilAgo(0).time.slice(0, 2) + ':00', shabbat: true, plan } },
    todo: { users: { away: { tasks: { t: { name: 'משימה' } } } } },
  });
  const run = async (db) => {
    const admin = fakeAdmin({});
    const { timers } = load(['taskReminders', 'tasksAccess'], db, admin);
    await timers.find((x) => x.kind === 'interval' && x.ms === 60000).f();
    return admin.sent.filter((m) => m.data && m.data.taskId === 'winback').length;
  };
  // יום אחר בשבוע הנוכחי - שקט
  assert.equal(await run(mk({ week: wk, day: (dow + 1) % 5 === dow ? (dow + 2) % 5 : (dow + 1) % 5 })), 0);
  // היום הוא יום השליחה (רק אם היום ראשון-חמישי; בשישי-שבת ממילא לא שולחים)
  assert.equal(await run(mk({ week: wk, day: dow })), 1, 'ביום השליחה - נשלח');
});

// ---------- נתיבי פאנל הניהול ----------
test('ניהול: כרטיס משתמש – רק לבעל העסק, ומראה את הבעיות בחשבון', async () => {
  const now = Date.now();
  const db = fakeDb({
    todoAccess: { users: { u1: { name: 'דנה', email: 'd@x.com', plan: 'year', locked: false, start: now - 30 * 864e5 } } },
    todoStats: { users: { u1: { last: now - 864e5, opens: 12 } } },
    todoPushTokens: { u1: { d1: { token: 'A', platform: 'iphone', at: now, standalone: true } } },
    todoDiag: { u1: { at: now, items: ['מיקרופון: לא נפתח'] } },
    todoTickets: { u1: { t1: { at: now, status: 'open' } } },
    todo: { users: { u1: { tasks: { a: { name: 'x' }, b: { name: 'y', done: true } } } },
      shared: { L1: { name: 'הבית', owner: 'u1', members: { u1: {}, u2: {} } } } },
  });
  const admin = fakeAdmin({ u1: { email: 'd@x.com', name: 'דנה' } });
  admin.tokens.r = OWNER; admin.tokens.u = { uid: 'u1' };
  const { call } = load(['tasksAdminApi'], db, admin);

  const no = await call('POST', '/tasks/admin/user', { token: 'u', body: { uid: 'u1' } });
  assert.equal(no.status, 401, 'משתמש רגיל נחסם');

  const r = await call('POST', '/tasks/admin/user', { token: 'r', body: { uid: 'u1' } });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.tasks.total, 2);
  assert.equal(r.body.tasks.open, 1);
  assert.equal(r.body.devices.length, 1);
  assert.equal(r.body.devices[0].platform, 'iphone');
  assert.equal(r.body.lists.length, 1);
  assert.equal(r.body.lists[0].owner, true);
  assert.ok(r.body.issues.some((x) => /תקלה/.test(x)), 'מציג תקלה שדווחה');
  assert.ok(r.body.issues.some((x) => /פנייה פתוחה/.test(x)));
});

test('ניהול: מחיקת משתמש – דורשת אישור, מוחקת הכול, ונרשמת ביומן', async () => {
  const now = Date.now();
  const db = fakeDb({
    todoAccess: { users: { u1: { name: 'דנה' }, u2: { name: 'אחר' } } },
    todoStats: { users: { u1: { last: now }, u2: { last: now } },
      daily: { '2026-12-01': { active: { u1: now, u2: now }, tasksBy: { u1: 2 } } } },
    todoPushTokens: { u1: { d: { token: 'A' } }, u2: { d: { token: 'B' } } },
    todoNag: { u1: { am: true } }, todoDiag: { u1: { items: ['x'] } }, todoWinback: { u1: { n: 1 } },
    todo: { users: { u1: { tasks: { a: {} } }, u2: { tasks: { b: {} } } },
      shared: { L1: { members: { u1: {}, u2: {} }, tasks: { t: { name: 'של כולם' } } } } },
  });
  const admin = fakeAdmin({ u1: {}, u2: {} });
  admin.tokens.r = OWNER;
  const { call } = load(['tasksAdminApi'], db, admin);

  const bad = await call('POST', '/tasks/admin/user/delete', { token: 'r', body: { uid: 'u1' } });
  assert.equal(bad.status, 400, 'בלי אישור - לא מוחקים');
  assert.ok(db.store.todo.users.u1, 'המשתמש עדיין קיים');

  const own = await call('POST', '/tasks/admin/user/delete', { token: 'r', body: { uid: 'staff-tasks', confirm: 'staff-tasks' } });
  assert.equal(own.status, 400, 'אי אפשר למחוק את חשבון הניהול');

  const r = await call('POST', '/tasks/admin/user/delete', { token: 'r', body: { uid: 'u1', confirm: 'u1' } });
  assert.equal(r.body.ok, true);
  assert.equal(db.store.todo.users.u1, undefined, 'המשימות נמחקו');
  assert.equal(db.store.todoAccess.users.u1, undefined);
  assert.equal(db.store.todoPushTokens.u1, undefined);
  assert.equal(db.store.todoNag.u1, undefined);
  assert.equal(db.store.todoDiag.u1, undefined);
  assert.equal(db.store.todoWinback.u1, undefined);
  assert.equal(db.store.todoStats.users.u1, undefined);
  assert.equal(db.store.todoStats.daily['2026-12-01'].active.u1, undefined, 'נמחק גם מימי הפעילות');
  assert.equal(db.store.todo.shared.L1.members.u1, undefined, 'הוסר מהרשימה המשותפת');
  // מה שלא שלו נשאר במקום
  assert.ok(db.store.todo.users.u2, 'משתמש אחר לא נפגע');
  assert.ok(db.store.todo.shared.L1.tasks.t, 'המשימות המשותפות נשארו');
  assert.ok(db.store.todo.shared.L1.members.u2, 'שאר החברים נשארו');
  const log = Object.values(db.store.todoAdminLog || {});
  assert.equal(log.length, 1, 'הפעולה נרשמה ביומן');
  assert.equal(log[0].action, 'user.delete');
  assert.equal(log[0].uid, 'u1');
  assert.equal(r.body.authDeleted, true, 'גם חשבון ההתחברות נמחק');
});

test('ניהול: יומן פעולות – מוגן, ומסנן לפי טקסט, פעולה ותאריך', async () => {
  const now = Date.now();
  const db = fakeDb({ todoAdminLog: {
    a: { at: now - 10 * 864e5, action: 'user.delete', uid: 'u1', name: 'דנה', detail: 'נמחק' },
    b: { at: now - 864e5, action: 'access.set', uid: 'u2', name: 'יוסי', detail: 'מסלול שנתי' },
    c: { at: now, action: 'access.set', uid: 'u3', name: 'מיכל', detail: 'נחסם' },
  } });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER; admin.tokens.u = { uid: 'u9' };
  const { call } = load(['tasksAdminApi'], db, admin);

  assert.equal((await call('POST', '/tasks/admin/log', { token: 'u', body: {} })).status, 401);

  const all = await call('POST', '/tasks/admin/log', { token: 'r', body: {} });
  assert.equal(all.body.rows.length, 3);
  assert.equal(all.body.rows[0].name, 'מיכל', 'החדש ביותר ראשון');
  assert.deepEqual(all.body.actions, ['access.set', 'user.delete']);

  const byAct = await call('POST', '/tasks/admin/log', { token: 'r', body: { action: 'access.set' } });
  assert.equal(byAct.body.rows.length, 2);
  const byQ = await call('POST', '/tasks/admin/log', { token: 'r', body: { q: 'נחסם' } });
  assert.equal(byQ.body.rows.length, 1);
  const byDate = await call('POST', '/tasks/admin/log', { token: 'r', body: { from: now - 2 * 864e5 } });
  assert.equal(byDate.body.rows.length, 2);
  const byUid = await call('POST', '/tasks/admin/log', { token: 'r', body: { uid: 'u1' } });
  assert.equal(byUid.body.rows.length, 1);
});

test('יומן: כל פעולת ניהול נרשמת – מסלול, הגדרות, תשובה לפנייה', async () => {
  const now = Date.now();
  const db = fakeDb({
    todoAccess: { users: { u1: { name: 'דנה', plan: 'trial', start: now } }, config: { price: 20, freeMode: true } },
    todoTickets: { u1: { t1: { at: now, status: 'open', msgs: { m1: { from: 'user', at: now, text: 'בעיה' } } } } },
    todoPushTokens: { u1: { d: { token: 'A' } } },
  });
  const admin = fakeAdmin({ u1: {} });
  admin.tokens.r = OWNER;
  const { call } = load(['tasksAccess', 'tasksTickets', 'tasksAdminApi'], db, admin);

  await call('POST', '/tasks/access/set', { token: 'r', body: { uid: 'u1', action: 'year' } });
  await call('POST', '/tasks/access/config', { token: 'r', body: { price: 25 } });
  await call('POST', '/tasks/tickets/reply', { token: 'r', body: { uid: 'u1', id: 't1', text: 'בודק' } });

  const log = await call('POST', '/tasks/admin/log', { token: 'r', body: {} });
  const acts = log.body.rows.map((r) => r.action);
  assert.ok(acts.includes('access.set'), 'שינוי מסלול נרשם');
  assert.ok(acts.includes('access.config'), 'שינוי הגדרות נרשם');
  assert.ok(acts.includes('ticket.reply'), 'תשובה לפנייה נרשמה');
  const set = log.body.rows.find((r) => r.action === 'access.set');
  assert.equal(set.uid, 'u1');
  assert.equal(set.detail, 'מסלול שנתי');
});

// ---------- לופ ההזמנות ----------
// קישור הזמנה תקף הוא ערבות של משתמש קיים, ולכן הוא מחליף את האישור הידני.
// בלי זה מי שהוזמן נתקע במסך "ממתין לאישור" בדיוק ברגע שהזמינו אותו - וההזמנה מתבזבזת.
test('הזמנה: מי שהגיע בקישור נכנס מיד, רני מקבל הודעה, והלופ נמדד', async () => {
  const now = Date.now();
  const db = fakeDb({ todoAccess: { config: { approval: true, trialDays: 30, freeMode: true }, migrations: { noApproval: { at: 1 } } },
    todoPushTokens: { 'staff-tasks': { d1: { token: 't1', at: now } } } });
  const admin = fakeAdmin({ noga: { email: 'noga@x.com', name: 'נוגה', created: now },
    dani: { email: 'dani@x.com', name: 'דני', created: now },
    rina: { email: 'rina@x.com', name: 'רינה', created: now } });
  admin.tokens.r = OWNER;
  admin.tokens.owner2 = { uid: 'owner2', name: 'בעל רשימה', email: 'o2@x.com' };
  admin.tokens.n = { uid: 'noga', name: 'נוגה', email: 'noga@x.com' };
  admin.tokens.d = { uid: 'dani', name: 'דני', email: 'dani@x.com' };
  admin.tokens.i = { uid: 'rina', name: 'רינה', email: 'rina@x.com' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);

  // owner2 הוא משתמש רגיל שפתח רשימה; נוגה מוזמנת אליה
  db.ref('todoAccess/users/owner2').set({ start: now, until: null, locked: false, plan: 'free', email: 'o2@x.com' });
  const c = (await call('POST', '/tasks/lists/create', { token: 'owner2', body: { name: 'קניות' } })).body;

  // נוגה נרשמת: עם approval=true היא ממתינה לאישור ולא מורשית
  const before = await call('POST', '/tasks/access/me', { token: 'n' });
  assert.equal(before.body.pending, true, 'נרשם ישירות - ממתין לאישור');
  assert.equal(before.body.allowed, false);

  // ...ואז נכנסת דרך קישור ההזמנה
  const j = await call('POST', '/tasks/lists/join', { token: 'n', body: { listId: c.listId, invite: c.invite } });
  assert.equal(j.body.ok, true);
  assert.equal(j.body.access, 'opened', 'השרת מדווח שהחשבון נפתח');
  const acc = db.get('todoAccess/users/noga');
  assert.ok(!acc.pending, 'ההמתנה לאישור הוסרה');
  assert.equal(acc.plan, 'trial');
  assert.ok(acc.until > now, 'קיבלה תקופת ניסיון');
  assert.ok(acc.viaInvite, 'מסומן שנכנסה דרך הזמנה');
  assert.equal((await call('POST', '/tasks/access/me', { token: 'n' })).body.allowed, true, 'מורשית להשתמש');

  // רני מקבל הודעה על ההצטרפות גם כשהרשימה לא שלו
  const mine = admin.sent.filter((s) => s.tokens.includes('t1'));
  const joinMsg = mine.find((s) => s.title.includes('הצטרפות חדשה'));
  assert.ok(joinMsg, 'נשלחה לרני הודעה על ההצטרפות');
  assert.ok(joinMsg.body.includes('נוגה'), 'ההודעה אומרת מי הצטרף');
  assert.ok(joinMsg.body.includes('קניות'), 'ההודעה אומרת לאיזו רשימה');

  // מי שרני נעל ידנית - הזמנה לא פותחת לו בחזרה
  db.ref('todoAccess/users/dani').set({ start: now, until: now + 1e9, locked: true, pending: true, plan: 'trial', email: 'dani@x.com' });
  const jd = await call('POST', '/tasks/lists/join', { token: 'd', body: { listId: c.listId, invite: c.invite } });
  assert.equal(jd.body.ok, true, 'ההצטרפות לרשימה עצמה מצליחה');
  assert.equal(jd.body.access, undefined, 'אבל החשבון לא נפתח');
  assert.equal(db.get('todoAccess/users/dani').locked, true, 'הנעילה הידנית נשמרת');
  assert.equal(db.get('todoAccess/users/dani').pending, true);

  // קישור שגוי לא פותח חשבון
  const bad = await call('POST', '/tasks/lists/join', { token: 'i', body: { listId: c.listId, invite: 'zzz' } });
  assert.equal(bad.status, 404);
  assert.ok(!db.get('todoAccess/users/rina'), 'קישור שגוי לא יצר ולא פתח כלום');

  // מדידה: נשלחו / נפתחו / הצטרפו / משתמשים חדשים
  assert.equal((await call('POST', '/tasks/lists/invited', { token: 'owner2', body: { listId: c.listId } })).body.counted, true);
  assert.equal((await call('POST', '/tasks/lists/invited', { token: 'i', body: { listId: c.listId } })).status, 403, 'לא חבר ברשימה - לא סופר');
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const inv = db.get('todoInvites');
  assert.equal(inv.sent[day], 1, 'הזמנה אחת נשלחה');
  assert.equal(inv.opened[day], 3, 'שלוש פתיחות קישור (נוגה, דני, והשגוי)');
  assert.equal(inv.joined[day], 2, 'שתי הצטרפויות הצליחו');
  assert.equal(inv.users[day], 1, 'משתמש חדש אחד נפתח בזכות ההזמנה');

  // הסיכום בפאנל מציג את הלופ
  const sum = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  assert.equal(sum.invites.d30.joined, 2);
  assert.equal(sum.invites.d30.users, 1);
  assert.equal(sum.invites.all.sent, 1);
  assert.equal(sum.invites.byDay.length, 14);
});

// התקלות האוטומטיות הן צילום מצב מהפעם האחרונה שהמשתמש פתח את האפליקציה.
// בלי בדיקה מול המצב הנוכחי, בעל העסק רודף אחרי תקלות שכבר טופלו.
test('תקלות אוטומטיות: מה שכבר טופל לא מוצג, ושאריות null נעלמות', async () => {
  const now = Date.now();
  const db = fakeDb({
    todoDiag: {
      yaron: { at: now, items: ['שים לב מחובר, אבל בלי אירועים ביומן — המשימות נכנסות ל-Google Tasks בלבד.'] },
      noga:  { at: now, items: ['שים לב הגישה עומדת להסתיים — נשארו null ימים.'] },
      dani:  { at: now, items: ['שים לב מחובר, אבל בלי אירועים ביומן — המשימות נכנסות ל-Google Tasks בלבד.',
                                'תקלה המיקרופון לא נפתח (not-allowed)'] },
      eli:   { at: now, items: ['שים לב מחובר, אבל בלי אירועים ביומן — המשימות נכנסות ל-Google Tasks בלבד.'] },
      rina:  { at: now, items: ['שים לב הגישה עומדת להסתיים — נשארו 2 ימים.'] },
    },
    // ירון: האירועים כבר דולקים. דני: מחובר והאירועים כבויים - התקלה עדיין אמיתית.
    // אלי: התנתק מהיומן מאז, ולכן התקלה כבר לא רלוונטית.
    todoGcal: { yaron: { refresh: 'r', events: true }, dani: { refresh: 'r', events: false } },
    todoAccess: { config: { freeMode: false }, users: { rina: { until: now + 2 * 864e5 } } },
  });
  const admin = fakeAdmin({}); admin.tokens.r = OWNER;
  const { call } = load(['tasksTickets'], db, admin);
  const by = {};
  ((await call('POST', '/tasks/tickets/list', { token: 'r' })).body.diag || []).forEach((d) => { by[d.uid] = d.items; });

  assert.equal(by.yaron, undefined, 'היומן חובר מאז - התקלה כבר לא מוצגת');
  assert.equal(by.noga, undefined, 'הודעת null נעלמת לגמרי');
  assert.equal((by.dani || []).length, 2, 'מחובר והאירועים כבויים - התקלה עדיין אמיתית ונשארת');
  assert.equal(by.eli, undefined, 'התנתק מהיומן - התקלה כבר לא רלוונטית');
  assert.equal((by.rina || []).length, 1, 'גישה שבאמת עומדת להסתיים נשארת');

  // ובתקופת ההרצה החופשית אף אחד לא ננעל, אז ההתראה הזו לא רלוונטית בכלל
  db.ref('todoAccess/config').set({ freeMode: true });
  const after = (await call('POST', '/tasks/tickets/list', { token: 'r' })).body.diag || [];
  assert.ok(!after.some((d) => d.uid === 'rina'), 'במצב חינם אין התראת סיום תקופה');
});

// מוזמן שנרשם קיבל קודם בקשת אישור לבעל העסק, ורק אחר כך נכנס ממילא דרך הקישור.
// כלומר התראה מיותרת על החלטה שכבר נקבעה. הבדיקה שומרת שזה לא יחזור.
test('הזמנה: מוזמן לא מייצר בקשת אישור לבעל העסק', async () => {
  const now = Date.now();
  const db = fakeDb({ todoAccess: { config: { approval: true, trialDays: 30 }, migrations: { noApproval: { at: 1 } } },
    todoPushTokens: { 'staff-tasks': { d1: { token: 't1', at: now } } } });
  const admin = fakeAdmin({ noga: { email: 'noga@x.com', name: 'נוגה', created: now },
    zoe: { email: 'zoe@x.com', name: 'זואי', created: now } });
  admin.tokens.owner2 = { uid: 'owner2', name: 'בעל רשימה', email: 'o2@x.com' };
  admin.tokens.n = { uid: 'noga', name: 'נוגה', email: 'noga@x.com' };
  admin.tokens.z = { uid: 'zoe', name: 'זואי', email: 'zoe@x.com' };
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);
  db.ref('todoAccess/users/owner2').set({ start: now, until: null, locked: false, plan: 'free', email: 'o2@x.com' });
  const c = (await call('POST', '/tasks/lists/create', { token: 'owner2', body: { name: 'קניות' } })).body;

  // נוגה מגיעה עם קישור הזמנה תקף
  const me = await call('POST', '/tasks/access/me', { token: 'n', body: { join: c.listId + '.' + c.invite } });
  assert.equal(me.body.allowed, true, 'נכנסת מיד');
  assert.ok(!me.body.pending, 'ולא נכנסה להמתנה');
  assert.ok(db.get('todoAccess/users/noga').viaInvite, 'מסומן שהגיעה דרך הזמנה');
  assert.ok(!admin.sent.some((s) => s.title.includes('בקשת הצטרפות')), 'לא נשלחה בקשת אישור מיותרת');

  // קוד שגוי לא פותח דלת: חוזרים למסלול האישור הידני
  const bad = await call('POST', '/tasks/access/me', { token: 'z', body: { join: c.listId + '.zzzz' } });
  assert.equal(bad.body.pending, true, 'קוד שגוי - ממתין לאישור כרגיל');
  assert.ok(admin.sent.some((s) => s.title.includes('בקשת הצטרפות')), 'ועל זה כן נשלחת בקשה');
});

// רני ביקש שאנשים יצטרפו ישירות בלי אישור. שינוי ברירת המחדל לבדה לא מספיק -
// ערך שכבר נשמר כ-true גובר עליה - ולכן יש כיבוי חד-פעמי שגם משחרר את התקועים.
test('אישור ידני: נכבה אוטומטית, והממתינים משוחררים', async () => {
  const now = Date.now();
  const db = fakeDb({ todoAccess: { config: { approval: true, trialDays: 30 },
    users: {
      noga: { start: now, pending: true, askedAt: now, plan: 'trial', email: 'noga@x.com' },
      dani: { start: now, pending: true, locked: true, plan: 'trial', email: 'dani@x.com' },
      rina: { start: now, until: now + 5 * 864e5, plan: 'paid', email: 'rina@x.com' },
    } } });
  const admin = fakeAdmin({ zoe: { email: 'zoe@x.com', name: 'זואי', created: now } });
  admin.tokens.z = { uid: 'zoe', name: 'זואי', email: 'zoe@x.com' };
  const { call } = load(['tasksAccess'], db, admin);
  await new Promise((r) => setTimeout(r, 40));   // ההעברה רצה ברקע עם העלייה

  assert.equal(db.get('todoAccess/config').approval, false, 'ההגדרה נכבתה בפועל, לא רק בברירת המחדל');
  assert.ok(!db.get('todoAccess/users/noga').pending, 'מי שהמתין שוחרר');
  assert.ok(db.get('todoAccess/users/noga').until > now, 'וקיבל תקופת ניסיון');
  assert.equal(db.get('todoAccess/users/dani').pending, true, 'מי שננעל ידנית נשאר נעול');
  assert.equal(db.get('todoAccess/users/rina').plan, 'paid', 'משלם קיים לא נגעו בו');
  assert.equal(db.get('todoAccess/migrations/noApproval').freed, 1);

  // ומכאן נרשם חדש נכנס ישר, בלי בקשה לבעל העסק
  const me = await call('POST', '/tasks/access/me', { token: 'z' });
  assert.equal(me.body.allowed, true, 'נרשם חדש נכנס מיד');
  assert.ok(!me.body.pending);
  assert.ok(!admin.sent.some((s) => s.title.includes('בקשת הצטרפות')), 'ולא נשלחה בקשת אישור');
});

// ---------- משימות מיומן "תכל׳ס – מהמייל" ----------
// עוזר המייל כותב אירוע ביומן נפרד, והשרת הופך אותו למשימה בתכל׳ס בתאריך של האירוע.
// מה שחשוב כאן: תאריך נכון, בלי כפילויות גם בקריאה חוזרת, Push, ואי-יצירת לופ מאירועים שתכל׳ס עצמו שיקף.
const mailCalEnv = () => { process.env.GCAL_CLIENT_SECRET = 'x'; process.env.MAIL_CAL_ID = 'mailcal@group.calendar.google.com'; };
const mailCalFetch = (items) => async (url, o = {}) => {
  if (String(url).includes('oauth2.googleapis.com/token')) return { status: 200, json: async () => ({ access_token: 'A', expires_in: 3600 }) };
  if (String(url).includes('/calendar/v3/calendars/')) {
    if (!String(url).includes(encodeURIComponent('mailcal@group.calendar.google.com'))) throw new Error('יומן לא נכון: ' + url);
    return { ok: true, status: 200, json: async () => ({ items }) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};

test('יומן מהמייל: אירוע -> משימה בתאריך שלו, עם Push ובלי כפילויות', async () => {
  mailCalEnv();
  const db = fakeDb({
    todoGcal: { rg: { refresh: 'R', email: 'ranizik@gmail.com', cal: true } },
    todoPushTokens: { rg: { d1: { token: 'T1' } } },
  });
  const admin = fakeAdmin({ rg: { email: 'ranizik@gmail.com', name: 'רני', created: 1 } });
  const realFetch = global.fetch;
  global.fetch = mailCalFetch([
    { id: 'ev1', status: 'confirmed', summary: '✅ להתקשר לחברת החשמל', description: 'מאת: iec.co.il\nhttps://mail.google.com/x', start: { dateTime: '2026-12-10T09:00:00+02:00' } },
    { id: 'ev2', status: 'confirmed', summary: 'לחדש רישיון', start: { date: '2026-12-15' } },
    { id: 'ev3', status: 'cancelled', summary: 'בוטל', start: { date: '2026-12-16' } },
    { id: 'ev4', status: 'confirmed', summary: 'משימה מתכל׳ס', description: 'נוסף מתכל׳ס – tachlesapps.com', start: { date: '2026-12-17' } },
  ]);
  try {
    const { timers } = load(['taskReminders', 'tasksGcal', 'tasksMailCal'], db, admin);
    const tick = timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60 * 1000).f;
    await tick();

    const tasks = Object.values(db.get('todo/users/rg/tasks') || {});
    assert.equal(tasks.length, 2, 'רק אירוע אמיתי אחד לכל משימה (בוטל ושיקוף של תכל׳ס לא נספרים)');
    const byName = Object.fromEntries(tasks.map((t) => [t.name, t]));
    assert.ok(byName['להתקשר לחברת החשמל'], 'הסימון ✅ הוסר משם המשימה');
    assert.equal(byName['להתקשר לחברת החשמל'].date, '2026-12-10', 'התאריך של האירוע');
    assert.equal(byName['להתקשר לחברת החשמל'].time, '09:00', 'והשעה שלו');
    assert.match(byName['להתקשר לחברת החשמל'].notes, /iec\.co\.il/, 'פרטי האירוע נשמרים בהערות');
    assert.equal(byName['לחדש רישיון'].date, '2026-12-15');
    assert.equal(byName['לחדש רישיון'].time, '', 'אירוע של יום שלם - בלי שעה');
    assert.ok(tasks.every((t) => t.done === false && t.cat === 'מהמייל' && t.src === 'mailcal'));

    assert.equal(admin.sent.length, 2, 'Push לכל משימה חדשה');
    assert.ok(admin.sent.every((m) => m.title.includes('מהמייל')));
    assert.ok(db.get('todoMailCal/rg/ev/ev1').id, 'האירוע נרשם כדי לא לחזור');
    assert.equal(db.get('todoMailCal/status').ok, true);

    // קריאה חוזרת של אותו יומן לא יוצרת שוב כלום
    admin.sent.length = 0;
    await tick();
    assert.equal(Object.keys(db.get('todo/users/rg/tasks')).length, 2, 'בלי כפילויות');
    assert.equal(admin.sent.length, 0, 'ובלי Push נוסף');
  } finally { global.fetch = realFetch; delete process.env.MAIL_CAL_ID; }
});

test('יומן מהמייל: הרבה אירועים -> התראה מסכמת אחת', async () => {
  mailCalEnv();
  const db = fakeDb({
    todoGcal: { rg: { refresh: 'R', email: 'ranizik@gmail.com', cal: true } },
    todoPushTokens: { rg: { d1: { token: 'T1' } } },
  });
  const admin = fakeAdmin({ rg: { email: 'ranizik@gmail.com', created: 1 } });
  const realFetch = global.fetch;
  global.fetch = mailCalFetch([1, 2, 3, 4, 5].map((i) => ({ id: 'e' + i, status: 'confirmed', summary: 'משימה ' + i, start: { date: '2026-12-2' + i } })));
  try {
    const { timers } = load(['taskReminders', 'tasksGcal', 'tasksMailCal'], db, admin);
    await timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60 * 1000).f();
    assert.equal(Object.keys(db.get('todo/users/rg/tasks')).length, 5);
    assert.equal(admin.sent.length, 1, 'התראה אחת מסכמת');
    assert.match(admin.sent[0].body, /5/);
  } finally { global.fetch = realFetch; delete process.env.MAIL_CAL_ID; }
});

test('יומן מהמייל: בלי הרשאת יומן לא נוצרות משימות, ונשלחת התראה אחת לבעלים', async () => {
  mailCalEnv();
  const db = fakeDb({
    todoGcal: { rg: { refresh: 'R', email: 'ranizik@gmail.com', cal: false } },
    todoPushTokens: { rg: { d1: { token: 'T1' } } },
  });
  const admin = fakeAdmin({ rg: { email: 'ranizik@gmail.com', created: 1 } });
  const realFetch = global.fetch;
  global.fetch = mailCalFetch([{ id: 'ev1', status: 'confirmed', summary: 'משימה', start: { date: '2026-12-10' } }]);
  try {
    const { timers } = load(['taskReminders', 'tasksGcal', 'tasksMailCal'], db, admin);
    const tick = timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60 * 1000).f;
    await tick();
    assert.ok(!db.get('todo/users/rg/tasks'), 'לא נוצרו משימות');
    assert.equal(db.get('todoMailCal/status').ok, false);
    assert.equal(admin.sent.length, 1, 'התראה על הבעיה');
    await tick();
    assert.equal(admin.sent.length, 1, 'ולא מציקים שוב באותו יום');
  } finally { global.fetch = realFetch; delete process.env.MAIL_CAL_ID; }
});

test('יומן מהמייל: כבוי כשאין מזהה יומן', async () => {
  process.env.GCAL_CLIENT_SECRET = 'x';
  delete process.env.MAIL_CAL_ID;
  const db = fakeDb({ todoGcal: { rg: { refresh: 'R', email: 'ranizik@gmail.com', cal: true } } });
  const admin = fakeAdmin({ rg: { email: 'ranizik@gmail.com', created: 1 } });
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('לא אמור לקרוא לגוגל'); };
  try {
    const { timers } = load(['taskReminders', 'tasksGcal', 'tasksMailCal'], db, admin);
    await timers.find((x) => x.kind === 'interval' && x.ms === 5 * 60 * 1000).f();
    assert.ok(!db.get('todo/users/rg/tasks'));
  } finally { global.fetch = realFetch; }
});

// צ'אט פרטי בין שני אנשים. ההרשאה נבדקת בשרת בכל קריאה - מי שלא בזוג
// לא רואה כלום גם אם ינחש את הכתובת.
test('צ׳אט פרטי: רק שני המשתתפים, והשני מקבל התראה', async () => {
  const now = Date.now();
  const db = fakeDb({
    todoAccess: { users: { efrat: { name: 'אפרת', email: 'e@x.com' }, dani: { name: 'דני' } },
      migrations: { noApproval: { at: 1 } } },
    todoPushTokens: { efrat: { d1: { token: 'E', at: now } }, 'staff-tasks': { d1: { token: 'R', at: now } } },
  });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  admin.tokens.e = { uid: 'efrat', name: 'אפרת', email: 'e@x.com' };
  admin.tokens.d = { uid: 'dani', name: 'דני', email: 'd@x.com' };
  const { call } = load(['taskReminders', 'tasksChat'], db, admin);   // sendToUser חי ב-taskReminders

  // לפני שהוגדר זוג - סגור לכולם
  assert.equal((await call('POST', '/tasks/chat/list', { token: 'r' })).status, 403, 'בלי זוג מוגדר אין צ׳אט');

  // בעל העסק בוחר את אפרת
  assert.equal((await call('POST', '/tasks/chat/cfg', { token: 'e', body: { uid: 'efrat' } })).status, 401, 'רק בעל העסק קובע');
  const cfg = await call('POST', '/tasks/chat/cfg', { token: 'r', body: { uid: 'efrat' } });
  assert.equal(cfg.body.ok, true);
  assert.equal(db.get('todoChat/pair').b, 'efrat');
  assert.equal((await call('POST', '/tasks/chat/cfg', { token: 'r', body: { uid: 'nobody' } })).status, 404, 'משתמש שלא קיים נדחה');

  // שליחה משני הצדדים
  assert.equal((await call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'קונה חלב?' } })).body.ok, true);
  assert.equal((await call('POST', '/tasks/chat/send', { token: 'e', body: { text: 'כן, וגם לחם' } })).body.ok, true);

  // מי שאינו בזוג חסום לגמרי
  assert.equal((await call('POST', '/tasks/chat/send', { token: 'd', body: { text: 'שלום?' } })).status, 403, 'זר לא יכול לשלוח');
  assert.equal((await call('POST', '/tasks/chat/list', { token: 'd' })).status, 403, 'וגם לא לקרוא');
  assert.equal((await call('POST', '/tasks/chat/unread', { token: 'd' })).body.on, false, 'ואצלו הכפתור כבוי');

  // כל צד רואה את שתי ההודעות, ואת שלו מסומנת כשלו
  const mine = await call('POST', '/tasks/chat/list', { token: 'r' });
  assert.equal(mine.body.msgs.length, 2);
  assert.equal(mine.body.me, 'staff-tasks');
  assert.equal(mine.body.mate, 'efrat');
  assert.equal(mine.body.mateName, 'אפרת');
  assert.deepEqual(mine.body.msgs.map((m) => m.text), ['קונה חלב?', 'כן, וגם לחם']);

  // התראה לצד השני, לא לעצמי
  const toEfrat = admin.sent.filter((s) => s.tokens.includes('E'));
  const toRani = admin.sent.filter((s) => s.tokens.includes('R'));
  assert.equal(toEfrat.length, 1, 'אפרת קיבלה את ההודעה של רני');
  assert.ok(toEfrat[0].body.includes('קונה חלב'), 'והטקסט בפנים');
  assert.equal(toRani.length, 1, 'ורני קיבל את שלה');

  // ספירת שלא-נקראו, ואיפוס אחרי קריאה
  await call('POST', '/tasks/chat/send', { token: 'e', body: { text: 'עוד משהו' } });
  assert.equal((await call('POST', '/tasks/chat/unread', { token: 'r' })).body.unread, 1, 'לרני יש אחת שלא נקראה');
  await call('POST', '/tasks/chat/list', { token: 'r' });
  assert.equal((await call('POST', '/tasks/chat/unread', { token: 'r' })).body.unread, 0, 'אחרי שפתח - אפס');

  // כיבוי
  await call('POST', '/tasks/chat/cfg', { token: 'r', body: { uid: '' } });
  assert.equal((await call('POST', '/tasks/chat/list', { token: 'r' })).status, 403, 'אחרי כיבוי הצ׳אט סגור');
});

// בלי לדעת אם ההודעה נקראה, הצ'אט חסר. השרת מחזיר עד איפה הצד השני קרא.
test('צ׳אט: השרת אומר עד איפה הצד השני קרא', async () => {
  const db = fakeDb({ todoChat: { pair: { a: 'staff-tasks', b: 'efrat' } },
    todoAccess: { users: { efrat: { name: 'אפרת' } }, migrations: { noApproval: { at: 1 } } } });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  admin.tokens.e = { uid: 'efrat', name: 'אפרת', email: 'e@x.com' };
  const { call } = load(['taskReminders', 'tasksChat'], db, admin);

  await call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'הודעה ראשונה' } });
  const before = await call('POST', '/tasks/chat/list', { token: 'r' });
  assert.ok(!before.body.mateRead, 'לפני שהיא פתחה - אין סימון קריאה');

  await call('POST', '/tasks/chat/list', { token: 'e' });          // אפרת פותחת וקוראת
  const after = await call('POST', '/tasks/chat/list', { token: 'r' });
  assert.equal(after.body.mateRead, after.body.msgs[0].id, 'אחרי שפתחה - הסימון מצביע על ההודעה שקראה');

  // הודעה חדשה שלי עדיין לא נקראה
  await call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'הודעה שנייה' } });
  const last = await call('POST', '/tasks/chat/list', { token: 'r' });
  assert.equal(last.body.msgs.length, 2);
  assert.equal(last.body.mateRead, last.body.msgs[0].id, 'הסימון נשאר על הראשונה - השנייה עוד לא נקראה');
});

// הודעה שנשלחת למי שאין לו מכשיר רשום מחכה בשקט. בלי הסימון הזה אי אפשר
// להבדיל בינה לבין הודעה שפשוט עוד לא נפתחה.
test('צ׳אט: השרת אומר אם לצד השני יש בכלל מכשיר לפוש', async () => {
  const base = { todoChat: { pair: { a: 'staff-tasks', b: 'efrat' } },
    todoAccess: { users: { efrat: { name: 'אפרת' } }, migrations: { noApproval: { at: 1 } } } };
  const mk = (extra) => {
    const db = fakeDb(Object.assign({}, base, extra));
    const admin = fakeAdmin({});
    admin.tokens.r = OWNER;
    return load(['taskReminders', 'tasksChat'], db, admin);
  };

  const off = mk({});
  await off.call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'שלום' } });
  assert.equal((await off.call('POST', '/tasks/chat/list', { token: 'r' })).body.matePush, false,
    'בלי מכשיר רשום - האפליקציה תציין "בלי התראה"');

  const on = mk({ todoPushTokens: { efrat: { dev1: { token: 'abc', at: 1 } } } });
  await on.call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'שלום' } });
  assert.equal((await on.call('POST', '/tasks/chat/list', { token: 'r' })).body.matePush, true,
    'יש מכשיר רשום - ההודעה תצלצל');
});

// שתי הודעות ברצף עם אותו תג: המערכת מחליפה את ההתראה הקודמת, ובאייפון
// החלפה עוברת בשקט - ההודעה השנייה לא השמיעה כלום.
test('צ׳אט: לכל הודעה תג משלה, כדי שכל אחת תצלצל', async () => {
  const db = fakeDb({ todoChat: { pair: { a: 'staff-tasks', b: 'efrat' } },
    todoPushTokens: { efrat: { dev1: { token: 'abc', at: 1 } } },
    todoAccess: { users: { efrat: { name: 'אפרת' } }, migrations: { noApproval: { at: 1 } } } });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  const { call } = load(['taskReminders', 'tasksChat'], db, admin);

  await call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'ראשונה' } });
  await call('POST', '/tasks/chat/send', { token: 'r', body: { text: 'שנייה' } });

  const tags = admin.sent.map((s) => s.data.taskId);
  assert.equal(tags.length, 2, 'שתי התראות יצאו');
  assert.notEqual(tags[0], tags[1], 'ולכל אחת תג משלה - אין החלפה שקטה');
  assert.ok(tags.every((t) => /^chat-/.test(t)), 'התג מזהה שזו הודעה אישית');
  assert.ok(admin.sent.every((s) => s.data.kind === 'chat'), 'ומסומנת ככזו לרטט הנפרד');
});

// הסרטון מבטיח "חודש ראשון חינם" ו-trialDays עמד על 14. ההעברה מיישרת ל-30
// ומאפסת את השעון מיום ההרצה - בלי לנעול אף אחד ובלי לגעת במי ששילם.
test('מנויים: ההעברה ל-30 יום מיישרת את השעון ולא נוגעת במי ששילם', async () => {
  const now = Date.now();
  const db = fakeDb({ todoAccess: {
    config: { trialDays: 14, freeMode: true },
    users: {
      old1: { name: 'ותיק', plan: 'trial', start: now - 20 * 864e5, until: now - 6 * 864e5 },
      paid1: { name: 'משלם', plan: 'paid', until: now + 5 * 864e5 },
      free1: { name: 'חינם לתמיד', plan: 'free', until: null },
      lock1: { name: 'נעול', plan: 'trial', until: now - 1000, locked: true },
    },
  } });
  const admin = fakeAdmin({});
  admin.tokens.r = OWNER;
  const { call } = load(['taskReminders', 'tasksAccess'], db, admin);
  await new Promise((r) => setTimeout(r, 30));          // ההעברה רצה ברקע ב-register

  const u = async (uid) => (await db.ref('todoAccess/users/' + uid).once('value')).val();
  const cfg = (await db.ref('todoAccess/config').once('value')).val();
  assert.equal(cfg.trialDays, 30, 'הקונפיג עודכן ל-30');

  const o = await u('old1');
  assert.ok(o.until > now + 29 * 864e5, 'ותיק קיבל 30 יום מהיום, לא רטרואקטיבית');
  assert.ok(o.start >= now - 1000, 'והשעון מתחיל עכשיו');

  assert.equal((await u('paid1')).until, now + 5 * 864e5, 'מי ששילם לא נגע');
  assert.equal((await u('free1')).until, null, 'חינם לתמיד נשאר');
  assert.equal((await u('lock1')).until, now - 1000, 'נעול לא שוחרר בטעות');

  // לא רצה פעמיים
  const mark = (await db.ref('todoAccess/migrations/trial30').once('value')).val();
  assert.ok(mark && mark.at, 'ההעברה מסומנת');
  assert.equal(mark.reset, 1, 'רק הניסיון הפעיל אופס');

  // במצב חינם אין ספירה בכלל - וזה מה שגרם ל"הניסיון נגמר מחר"
  admin.tokens.o = { uid: 'old1' };
  assert.equal((await call('POST', '/tasks/access/me', { token: 'o' })).body.daysLeft, null,
    'freeMode: daysLeft הוא null, ולא מספר');
});

// בלי מזהה קומיט ב-/health אי אפשר להוכיח איזה build באמת רץ ב-Render:
// פריסה עוברת בירוק, השרת מגיב 200, ועדיין ייתכן שהקוד הישן מגיש.
test('בריאות: /health מחזיר מזהה קומיט וזמן עלייה', () => {
  const { buildHealth } = require('../health');

  const live = buildHealth({ RENDER_GIT_COMMIT: 'abcdef1234567890' }, '2026-12-22T08:00:00.000Z', 42.7);
  assert.equal(live.status, 'ok', 'נשאר תואם למה שהיה');
  assert.equal(live.commit, 'abcdef1', 'שבעת התווים הראשונים של הקומיט');
  assert.equal(live.startedAt, '2026-12-22T08:00:00.000Z');
  assert.equal(live.uptimeSec, 43, 'שניות שלמות');

  // סביבה מקומית בלי המשתנה - לא נשבר
  const dev = buildHealth({}, '2026-12-22T08:00:00.000Z', 1);
  assert.equal(dev.status, 'ok');
  assert.equal(dev.commit, 'dev', 'בלי משתנה סביבה מחזיר dev ולא קורס');

  // שם חלופי, למקרה שהסביבה משתנה
  assert.equal(buildHealth({ GIT_COMMIT: '1234567abcdef' }, 'x', 0).commit, '1234567');

  // שום דבר רגיש לא דולף
  const keys = Object.keys(buildHealth({ RENDER_GIT_COMMIT: 'a'.repeat(40), FIREBASE_KEY: 'סוד', PAYPLUS_SECRET_KEY: 'סוד' }, 'x', 0));
  assert.deepEqual(keys.sort(), ['commit', 'startedAt', 'status', 'uptimeSec'], 'רק ארבעה שדות');
});

// ═══════════ WhatsApp ═══════════
// כל הבדיקות האלה מריצות את whatsapp.js האמיתי. fetch מוחלף כדי שאף הודעה
// לא תצא למטא, ומה שנשלח נאסף כדי לבדוק *מה* נאמר למשתמש.
const crypto = require('crypto');
const SECRET = 'test-app-secret';

function waEnv(extra) {
  const old = { ...process.env };
  Object.assign(process.env, {
    WHATSAPP_APP_SECRET: SECRET,
    WHATSAPP_VERIFY_TOKEN: 'verify-me',
    WHATSAPP_TOKEN: 'tok',
    WHATSAPP_PHONE_ID: '1595417733644582',
    ...(extra || {}),
  });
  return () => { for (const k of Object.keys(process.env)) delete process.env[k]; Object.assign(process.env, old); };
}

function waSetup(dbState, extraEnv) {
  const restoreEnv = waEnv(extraEnv);
  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opt) => {
    sent.push({ url: String(url), body: JSON.parse((opt && opt.body) || '{}') });
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out' }] }) };
  };
  const db = fakeDb(dbState);
  const admin = fakeAdmin({});
  const { mods, call } = load(['taskReminders', 'whatsapp'], db, admin);
  const api = mods.whatsapp;
  return { db, admin, call, sent, api,
    texts: () => sent.filter((s) => s.body.type === 'text').map((s) => s.body.text.body),
    restore() { global.fetch = realFetch; restoreEnv(); } };
}

const sign = (body) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(Buffer.from(JSON.stringify(body))).digest('hex');
const inbound = (from, text, id) => ({
  entry: [{ changes: [{ value: { messages: [{ from, id: id || 'wamid.' + Math.random(), type: 'text', text: { body: text } }] } }] }],
});

const PILOT = { todoAccess: { config: { whatsappEnabled: true } }, todoWhatsapp: { pilot: { u1: true } } };

test('וואטסאפ: אימות webhook של מטא', async () => {
  const s = waSetup({});
  try {
    const ok = await s.call('GET', '/whatsapp/webhook', { query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '12345' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body, '12345', 'מחזיר את ה-challenge');
    const bad = await s.call('GET', '/whatsapp/webhook', { query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'לא-נכון', 'hub.challenge': '1' } });
    assert.equal(bad.status, 403, 'טוקן שגוי נדחה');
  } finally { s.restore(); }
});

test('וואטסאפ: הודעה בלי חתימה תקפה נדחית', async () => {
  const s = waSetup(PILOT);
  try {
    const body = inbound('972500000001', 'שלום');
    assert.equal((await s.call('POST', '/whatsapp/webhook', { body })).status, 403, 'בלי חתימה');
    assert.equal((await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).status, 403, 'חתימה שגויה');
    assert.equal((await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } })).status, 200, 'חתימה תקפה');
    assert.equal(s.sent.length > 0, true, 'ורק אז מעבדים את ההודעה');
  } finally { s.restore(); }
});

test('וואטסאפ: קישור מספר בקוד חד-פעמי, וניתוק', async () => {
  const s = waSetup(PILOT);
  try {
    s.admin.tokens.t1 = { uid: 'u1' };
    const c = await s.call('POST', '/tasks/whatsapp/code', { token: 't1' });
    assert.equal(c.body.on, true);
    assert.match(String(c.body.code), /^\d{6}$/, 'קוד בן שש ספרות');

    const body = inbound('972500000001', 'חבר אותי לתכל׳ס: ' + c.body.code);
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    assert.match(s.texts().join('|'), /מחובר!/, 'אישור קישור');
    assert.equal((await s.db.ref('todoWhatsapp/byUid/u1').once('value')).val().phone, '972500000001');

    const st = await s.call('POST', '/tasks/whatsapp/status', { token: 't1' });
    assert.equal(st.body.linked, true);
    assert.ok(!/0000001$/.test(String(st.body.phone)) || /^\*\*\*/.test(String(st.body.phone)), 'המספר מוסתר');

    await s.call('POST', '/tasks/whatsapp/unlink', { token: 't1' });
    assert.equal((await s.db.ref('todoWhatsapp/byUid/u1').once('value')).val(), null, 'הניתוק מוחק את המיפוי');
  } finally { s.restore(); }
});

test('וואטסאפ: קוד שפג תוקף נדחה', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, links: { 111111: { uid: 'u1', at: Date.now() - 20 * 60000 } } } });
  try {
    const body = inbound('972500000002', '111111');
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    assert.match(s.texts().join('|'), /לא תקף|פג תוקף/, 'נדחה');
    assert.equal((await s.db.ref('todoWhatsapp/byUid/u1').once('value')).val(), null, 'ולא נוצר קישור');
  } finally { s.restore(); }
});

test('וואטסאפ: הודעה יוצרת משימה עם פירוש זמן, ומחזירה אישור', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const body = inbound('972500000001', 'לקנות ביצים מחר ב-10 לבית');
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    const tasks = Object.values((await s.db.ref('todo/users/u1/tasks').once('value')).val() || {});
    assert.equal(tasks.length, 1, 'נוצרה משימה אחת');
    assert.equal(tasks[0].name, 'לקנות ביצים לבית', 'הזמן הוסר מהשם');
    assert.equal(tasks[0].time, '10:00');
    assert.equal(tasks[0].src, 'whatsapp_text', 'מקור היצירה נשמר');
    assert.match(s.texts().join('|'), /נרשם: לקנות ביצים לבית/, 'אישור עם מה שהובן');
    assert.match(s.texts().join('|'), /מחר ב-10:00/, 'כולל מתי');
  } finally { s.restore(); }
});

test('וואטסאפ: "מחר בערב" מתפרש ל-19:00 גם בשרת', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const body = inbound('972500000001', 'להתקשר לספק מחר בערב');
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    const t = Object.values((await s.db.ref('todo/users/u1/tasks').once('value')).val() || {})[0];
    assert.equal(t.time, '19:00', 'אותן ברירות מחדל כמו באפליקציה');
    assert.equal(t.name, 'להתקשר לספק');
  } finally { s.restore(); }
});

test('וואטסאפ: פקודות היום/מחר/בוצע/עזרה', async () => {
  const today = new Date(); const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const s = waSetup({ ...PILOT,
    todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } },
    todo: { users: { u1: { tasks: {
      a: { id: 'a', name: 'לשלם ארנונה', date: ymd(today), time: '09:00', done: false, created: 1 },
      b: { id: 'b', name: 'להזמין סחורה', date: ymd(new Date(Date.now() + 86400000)), time: '11:00', done: false, created: 2 },
    } } } } });
  try {
    const hit = async (txt) => { const body = inbound('972500000001', txt); await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } }); return s.texts().pop(); };
    assert.match(await hit('עזרה'), /תכל׳ס בוואטסאפ/);
    assert.match(await hit('היום'), /לשלם ארנונה/);
    assert.ok(!/להזמין סחורה/.test(await hit('היום')), 'מחר לא נכנס להיום');
    assert.match(await hit('מחר'), /להזמין סחורה/);
    assert.match(await hit('בוצע'), /סומן כבוצע/);
    assert.equal((await s.db.ref('todo/users/u1/tasks/b/done').once('value')).val(), true, 'האחרונה שנוצרה סומנה');
    // פקודה לא יוצרת משימה
    const n = Object.keys((await s.db.ref('todo/users/u1/tasks').once('value')).val()).length;
    assert.equal(n, 2, 'אף פקודה לא נרשמה כמשימה');
  } finally { s.restore(); }
});

test('וואטסאפ: אותה הודעה פעמיים נרשמת פעם אחת', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const body = inbound('972500000001', 'לאסוף חבילה', 'wamid.SAME');
    const h = { 'x-hub-signature-256': sign(body) };
    await s.call('POST', '/whatsapp/webhook', { body, headers: h });
    await s.call('POST', '/whatsapp/webhook', { body, headers: h });
    const tasks = Object.values((await s.db.ref('todo/users/u1/tasks').once('value')).val() || {});
    assert.equal(tasks.length, 1, 'מטא שולחת שוב כשאין 200 - חייב להירשם פעם אחת');
  } finally { s.restore(); }
});

test('וואטסאפ: כבוי כברירת מחדל ולא יוצר משימות', async () => {
  const s = waSetup({ todoWhatsapp: { byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const body = inbound('972500000001', 'לקנות חלב מחר ב-9');
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    assert.equal((await s.db.ref('todo/users/u1/tasks').once('value')).val(), null, 'בלי whatsappEnabled לא נוצרת משימה');
    assert.match(s.texts().join('|'), /בבדיקות/, 'והמשתמש מקבל הסבר');
  } finally { s.restore(); }
});

test('וואטסאפ: מספר לא מוכר מקבל הפניה להרשמה', async () => {
  const s = waSetup(PILOT);
  try {
    const body = inbound('972509999999', 'מה קורה');
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    assert.match(s.texts().join('|'), /tachlesapps\.com\/\?s=wa/, 'קישור עם מקור הגעה');
  } finally { s.restore(); }
});

test('וואטסאפ: הודעה קולית בלי שירות תמלול לא נופלת', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const body = { entry: [{ changes: [{ value: { messages: [{ from: '972500000001', id: 'wamid.v1', type: 'audio', audio: { id: 'media1' } }] } }] }] };
    const r = await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    assert.equal(r.status, 200);
    assert.match(s.texts().join('|'), /קוליות עדיין לא נתמכות|בטקסט/, 'מסבירים במקום להתעלם');
    assert.equal((await s.db.ref('todo/users/u1/tasks').once('value')).val(), null, 'ולא נוצרת משימה ריקה');
  } finally { s.restore(); }
});

test('וואטסאפ: תזכורת נשלחת פעם אחת, ובתבנית מחוץ לחלון 24 שעות', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byUid: { u1: { phone: '972500000001' } },
    byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() - 2 * 3600000 } } } });
  try {
    const task = { id: 't1', name: 'להוציא כביסה', time: '10:00' };
    await s.api.onReminder('u1', task);
    await s.api.onReminder('u1', task);
    const out = s.sent.map((x) => x.body.type);
    assert.equal(out.length, 1, 'לא שולחים פעמיים לאותה משימה');
    assert.equal(out[0], 'interactive', 'בתוך 24 שעות - טקסט חופשי עם כפתורים');

    // אותו משתמש, הודעה אחרונה לפני יומיים
    await s.db.ref('todoWhatsapp/byPhone/972500000001/lastIn').set(Date.now() - 48 * 3600000);
    await s.api.onReminder('u1', { id: 't2', name: 'לשלם ספק', time: '11:00' });
    const last = s.sent[s.sent.length - 1].body;
    assert.equal(last.type, 'template', 'מחוץ לחלון - תבנית מאושרת');
    assert.equal(last.template.name, 'tachles_reminder');
    assert.equal(last.template.language.code, 'he');
    assert.equal(last.template.components[0].parameters[0].text, 'לשלם ספק', 'שם המשימה כפרמטר');
  } finally { s.restore(); }
});

test('וואטסאפ: כפתורי "מתי להזכיר?" קובעים זמן למשימה שנוצרה בלעדיו', async () => {
  const s = waSetup({ ...PILOT, todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', lastIn: Date.now() } }, byUid: { u1: { phone: '972500000001' } } } });
  try {
    const sig = (b) => ({ 'x-hub-signature-256': sign(b) });
    // משימה בלי זמן -> נשלחים כפתורים, ובתוכם מזהה המשימה
    const b1 = inbound('972500000001', 'להחליף נורה במקלחת');
    await s.call('POST', '/whatsapp/webhook', { body: b1, headers: sig(b1) });
    const btns = s.sent.find((x) => x.body.type === 'interactive');
    assert.ok(btns, 'נשלחו כפתורים');
    const ids = btns.body.interactive.action.buttons.map((b) => b.reply.id);
    const tid = Object.keys((await s.db.ref('todo/users/u1/tasks').once('value')).val())[0];
    assert.ok(ids.every((i) => i.endsWith(':' + tid)), 'מזהה המשימה נוסע בכפתור: ' + ids.join(','));

    // לחיצה על "מחר ב-10"
    const b2 = { entry: [{ changes: [{ value: { messages: [{ from: '972500000001', id: 'wamid.btn1', type: 'interactive', interactive: { button_reply: { id: 'when:tmr-10:' + tid, title: 'מחר ב-10' } } }] } }] }] };
    await s.call('POST', '/whatsapp/webhook', { body: b2, headers: sig(b2) });
    const t = (await s.db.ref('todo/users/u1/tasks/' + tid).once('value')).val();
    const tmr = new Date(Date.now() + 86400000);
    const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    assert.equal(t.time, '10:00', 'השעה נקבעה');
    assert.equal(t.date, ymd(tmr), 'והתאריך מחר');
    assert.match(s.texts().pop(), /אזכיר לך/, 'ואישור למשתמש');

    // "היום בערב" = 19:00, אותן ברירות מחדל כמו באפליקציה
    const b3 = { entry: [{ changes: [{ value: { messages: [{ from: '972500000001', id: 'wamid.btn2', type: 'interactive', interactive: { button_reply: { id: 'when:today-eve:' + tid } } }] } }] }] };
    await s.call('POST', '/whatsapp/webhook', { body: b3, headers: sig(b3) });
    assert.equal((await s.db.ref('todo/users/u1/tasks/' + tid + '/time').once('value')).val(), '19:00');

    // כפתור על משימה שנמחקה
    const b4 = { entry: [{ changes: [{ value: { messages: [{ from: '972500000001', id: 'wamid.btn3', type: 'interactive', interactive: { button_reply: { id: 'when:tmr-10:task_missing' } } }] } }] }] };
    await s.call('POST', '/whatsapp/webhook', { body: b4, headers: sig(b4) });
    assert.match(s.texts().pop(), /כבר לא קיימת/, 'לא קורס');
  } finally { s.restore(); }
});

// ---------- תמלול הודעות קוליות (Gemini, פיילוט) ----------

const VOICE_PILOT = {
  todoAccess: { config: { whatsappEnabled: true } },
  todoWhatsapp: { pilot: { u1: true }, byPhone: { 972500000001: { uid: 'u1', consent: true } } },
};
const inboundVoice = (id) => ({
  entry: [{ changes: [{ value: { messages: [{ from: '972500000001', id: id || 'wamid.' + Math.random(), type: 'audio', audio: { id: 'media1' } }] } }] }],
});

// מחליף את ה-fetch של waSetup בכזה שמבין מדיה של מטא ו-Gemini.
function sttStub(s, { fileSize = 10000, transcript = 'לקנות חלב מחר בעשר' } = {}) {
  const calls = { gemini: 0 };
  global.fetch = async (url, opt) => {
    const u = String(url);
    if (/generativelanguage/.test(u)) {
      calls.gemini++;
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: transcript }] } }] }) };
    }
    if (/\/media1$/.test(u)) return { ok: true, status: 200, json: async () => ({ url: 'https://lookaside.test/a', mime_type: 'audio/ogg; codecs=opus', file_size: fileSize }) };
    if (/lookaside/.test(u)) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(fileSize) };
    s.sent.push({ url: u, body: JSON.parse((opt && opt.body) || '{}') });
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out' }] }) };
  };
  return calls;
}

test('וואטסאפ קולי: מתמלל, עונה עם מה ששמע, ורושם משימה', async () => {
  const s = waSetup(VOICE_PILOT, { WHATSAPP_STT_KEY: 'k' });
  try {
    sttStub(s);
    const body = inboundVoice();
    assert.equal((await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    const all = s.sent.map((x) => JSON.stringify(x.body)).join(' ');
    assert.match(all, /שמעתי/, 'התשובה אומרת מה נשמע');
    assert.match(all, /לקנות חלב/, 'ומצטטת את התמלול');
    const tasks = (await s.db.ref('todo/users/u1/tasks').once('value')).val() || {};
    const one = Object.values(tasks)[0];
    assert.ok(one, 'נוצרה משימה');
    assert.equal(one.src, 'whatsapp_voice');
  } finally { s.restore(); }
});

test('וואטסאפ קולי: הודעה מעל דקה נדחית בלי לקרוא ל-Gemini', async () => {
  const s = waSetup(VOICE_PILOT, { WHATSAPP_STT_KEY: 'k' });
  try {
    const calls = sttStub(s, { fileSize: 60 * 2048 + 1 });
    const body = inboundVoice();
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.gemini, 0, 'לא מבזבזים קריאה על הקלטה ארוכה');
    assert.match(s.sent.map((x) => JSON.stringify(x.body)).join(' '), /ארוכה מדי/);
    assert.equal((await s.db.ref('todo/users/u1/tasks').once('value')).val(), null, 'ולא נוצרת משימה');
  } finally { s.restore(); }
});

test('וואטסאפ קולי: נעצר בתקרה החודשית ולא נספר מעבר לה', async () => {
  const month = new Date().toISOString().slice(0, 7);
  const state = JSON.parse(JSON.stringify(VOICE_PILOT));
  state.todoWhatsapp.stt = { u1: { [month]: 60 } };
  const s = waSetup(state, { WHATSAPP_STT_KEY: 'k' });
  try {
    const calls = sttStub(s);
    const body = inboundVoice();
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.gemini, 0, 'לא קוראים ל-Gemini אחרי התקרה');
    assert.match(s.sent.map((x) => JSON.stringify(x.body)).join(' '), /נגמרה מכסת/);
    assert.equal((await s.db.ref(`todoWhatsapp/stt/u1/${month}`).once('value')).val(), 60, 'המונה לא עולה מעבר לתקרה');
  } finally { s.restore(); }
});

test('וואטסאפ קולי: בלי מפתח עונים יפה ולא נופלים', async () => {
  const s = waSetup(VOICE_PILOT);
  try {
    sttStub(s);
    const body = inboundVoice();
    assert.equal((await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.match(s.sent.map((x) => JSON.stringify(x.body)).join(' '), /לא נתמכות/);
  } finally { s.restore(); }
});

test('וואטסאפ קולי: 503 מ-Gemini - מנסה שוב ומצליח', async () => {
  const s = waSetup(VOICE_PILOT, { WHATSAPP_STT_KEY: 'k' });
  try {
    let n = 0;
    global.fetch = async (url, opt) => {
      const u = String(url);
      if (/generativelanguage/.test(u)) {
        n++;
        if (n === 1) return { ok: false, status: 503, json: async () => ({ error: { message: 'high demand' } }) };
        return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'לבדוק מלאי מחר' }] } }] }) };
      }
      if (/\/media1$/.test(u)) return { ok: true, status: 200, json: async () => ({ url: 'https://lookaside.test/a', mime_type: 'audio/ogg', file_size: 9000 }) };
      if (/lookaside/.test(u)) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(9000) };
      s.sent.push({ url: u, body: JSON.parse((opt && opt.body) || '{}') });
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out' }] }) };
    };
    const body = inboundVoice();
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(n, 2, 'ניסה שוב אחרי 503');
    assert.match(s.sent.map((x) => JSON.stringify(x.body)).join(' '), /לבדוק מלאי/, 'והצליח בניסיון השני');
  } finally { s.restore(); }
});

test('וואטסאפ קולי: 503 חוזר - מודיעים שהשירות עמוס', async () => {
  const s = waSetup(VOICE_PILOT, { WHATSAPP_STT_KEY: 'k' });
  try {
    global.fetch = async (url, opt) => {
      const u = String(url);
      if (/generativelanguage/.test(u)) return { ok: false, status: 503, json: async () => ({ error: { message: 'high demand' } }) };
      if (/\/media1$/.test(u)) return { ok: true, status: 200, json: async () => ({ url: 'https://lookaside.test/a', mime_type: 'audio/ogg', file_size: 9000 }) };
      if (/lookaside/.test(u)) return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(9000) };
      s.sent.push({ url: u, body: JSON.parse((opt && opt.body) || '{}') });
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out' }] }) };
    };
    const body = inboundVoice();
    await s.call('POST', '/whatsapp/webhook', { body, headers: { 'x-hub-signature-256': sign(body) } });
    await new Promise((r) => setTimeout(r, 7000));
    assert.match(s.sent.map((x) => JSON.stringify(x.body)).join(' '), /עמוס/, 'הודעה שמסבירה שזה זמני');
  } finally { s.restore(); }
});

// ---------- משפך הסשן הראשון ----------

test('משפך: כל אדם נספר פעם אחת לשלב, גם אם נשלח שוב', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({ a: { name: 'דני' }, b: { name: 'יוסי' } });
  admin.tokens.a = { uid: 'a' }; admin.tokens.b = { uid: 'b' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);

  const first = await call('POST', '/tasks/stats/funnel', { token: 'a', body: { step: 'opened' } });
  assert.equal(first.body.counted, true);
  const again = await call('POST', '/tasks/stats/funnel', { token: 'a', body: { step: 'opened' } });
  assert.equal(again.body.counted, false, 'שליחה חוזרת לא מגדילה את המונה');
  await call('POST', '/tasks/stats/funnel', { token: 'b', body: { step: 'opened' } });
  await call('POST', '/tasks/stats/funnel', { token: 'a', body: { step: 'mic' } });

  const daily = (await db.ref('todoStats/funnel/daily').once('value')).val() || {};
  const day = Object.values(daily)[0] || {};
  assert.equal(day.opened, 2, 'שני אנשים נכנסו - לא שלוש שליחות');
  assert.equal(day.mic, 1);
});

test('משפך: שלב לא מוכר נדחה, ובלי התחברות אין ספירה', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({ a: {} });
  admin.tokens.a = { uid: 'a' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);
  assert.equal((await call('POST', '/tasks/stats/funnel', { token: 'a', body: { step: 'הכול' } })).status, 400);
  assert.equal((await call('POST', '/tasks/stats/funnel', { body: { step: 'opened' } })).status, 401);
  assert.equal((await db.ref('todoStats/funnel/daily').once('value')).val(), null);
});

test('משפך: הסיכום מחזיר את ארבעת השלבים', async () => {
  const db = fakeDb();
  const admin = fakeAdmin({ a: { name: 'דני' } });
  admin.tokens.r = OWNER; admin.tokens.a = { uid: 'a' };
  const { call } = load(['taskReminders', 'tasksAccess', 'tasksStats'], db, admin);
  for (const step of ['opened', 'mic', 'heard', 'saved']) await call('POST', '/tasks/stats/funnel', { token: 'a', body: { step } });
  const s = (await call('POST', '/tasks/stats/summary', { token: 'r' })).body;
  assert.deepEqual(s.funnel.d30, { opened: 1, mic: 1, heard: 1, saved: 1 });
  assert.ok(s.funnel.since, 'יש תאריך התחלה למדידה');
});
