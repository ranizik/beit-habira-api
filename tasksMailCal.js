/**
 * משימות מיומן Google "תכל׳ס – מהמייל"
 *
 * עוזר המייל (סיכום בוקר) כותב כל פעולה שדורשת טיפול כאירוע ביומן נפרד בשם "תכל׳ס – מהמייל",
 * והמודול הזה הופך כל אירוע חדש למשימה בתכל׳ס – בתאריך של האירוע – ושולח התראת Push.
 *
 * זרימה (כל 5 דקות):
 *   1. קוראים את האירועים של היומן (מהיום ועד 120 יום קדימה) עם ההרשאה הקבועה של Google שכבר שמורה בשרת
 *   2. אירוע שעוד לא נרשם -> משימה חדשה ב-todo/users/<uid>/tasks
 *   3. Push: עד 3 משימות - אחת לכל משימה; יותר מזה - התראה מסכמת אחת
 *
 * בלי כפילויות: todoMailCal/<uid>/ev/<eventId> = { id, at }. אירוע שנרשם פעם אחת לא נרשם שוב,
 * גם אם הוא נערך או אם היומן נקרא שוב. מחיקת האירוע ביומן לא מוחקת את המשימה.
 *
 * הגדרות (משתני סביבה ב-Render, כולם אופציונליים):
 *   MAIL_CAL_ID     - מזהה היומן (ברירת מחדל: הקבוע CAL_ID למטה)
 *   MAIL_CAL_EMAIL  - חשבון Google שהמשימות נכנסות אליו (ברירת מחדל: ranizik@gmail.com)
 *   MAIL_CAL_UID    - uid מפורש, במקום חיפוש לפי האימייל
 *   MAIL_CAL_OFF    - '1' מכבה את המודול
 *
 * דרישות: ליומן צריכה להיות הרשאת קריאה לחשבון שמחובר בתכל׳ס (todoGcal/<uid> עם הרשאת יומן).
 * בלי זה המודול לא יוצר כלום, רושם את הסיבה ב-todoMailCal/status ושולח התראה אחת ביום לבעלים.
 */

// היומן "תכל׳ס – מהמייל" (בבעלות itzikrani2025@gmail.com, משותף בקריאה ל-ranizik@gmail.com)
const CAL_ID = process.env.MAIL_CAL_ID || '';
const OWNER_EMAIL = process.env.MAIL_CAL_EMAIL || 'ranizik@gmail.com';
const STAFF_UID = 'staff-tasks';
const TZ = 'Asia/Jerusalem';
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;
const POLL_MS = 5 * 60 * 1000;      // תדירות ייחודית: דקה (תזכורות), 7 דק׳ (יומן), 30 דק׳ (גיבוי)
const DAYS_AHEAD = 120;
const MAX_NEW = 25;                 // תקרת ביטחון לריצה אחת
const PUSH_EACH_MAX = 3;            // מעל זה - התראה מסכמת אחת
const WARN_EVERY_MS = 24 * 3600 * 1000;

const ilDay = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: TZ });
// תאריך ושעה מקומיים (ישראל) מתוך חותמת זמן
function ilParts(ts) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts)).reduce((a, x) => ((a[x.type] = x.value), a), {});
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// שם המשימה: בלי הסימון שעוזר המייל מוסיף לאירוע, ובלי רווחים מיותרים
const cleanName = (s) => String(s || '').replace(/^[\s✅✔☑️📌🔔]+/u, '').replace(/\s+/g, ' ').trim().slice(0, 300);
// תיאור האירוע -> הערות המשימה (בלי תגיות HTML שגוגל מרשה בתיאור)
const cleanNotes = (s) => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2000);
// מזהה אירוע -> מפתח תקין ב-Firebase
const evKey = (id) => String(id || '').replace(/[^-_A-Za-z0-9]/g, '').slice(0, 128);

// אירוע -> משימה. מחזיר null לאירוע שלא הופך למשימה
function taskFromEvent(ev) {
  if (!ev || ev.status === 'cancelled') return null;
  const name = cleanName(ev.summary);
  if (!name) return null;
  const notes = cleanNotes(ev.description);
  // אירוע שתכל׳ס עצמו יצר ביומן (שיקוף משימה) - לא הופך למשימה חדשה
  if (/נוסף מתכל׳ס|נוסף מאפליקציית המשימות/.test(notes)) return null;
  const start = ev.start || {};
  let date = '';
  let time = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(start.date || ''))) {
    date = start.date;                       // אירוע של יום שלם - רק תאריך
  } else if (start.dateTime) {
    const ts = Date.parse(start.dateTime);
    if (!ts) return null;
    const p = ilParts(ts);
    date = p.date; time = p.time;
  } else return null;
  return { name, date, time, notes };
}

function register(app, admin, db, express) {
  const calId = () => CAL_ID;
  const enabled = () => process.env.MAIL_CAL_OFF !== '1' && !!calId();

  let uidCache = null;
  // ה-uid שהמשימות נכנסות אליו: חשבון ה-Google של הבעלים (כך הוא נכנס לתכל׳ס)
  async function ownerUid() {
    if (uidCache) return uidCache;
    if (process.env.MAIL_CAL_UID && SAFE.test(process.env.MAIL_CAL_UID)) { uidCache = process.env.MAIL_CAL_UID; return uidCache; }
    try {
      const u = await admin.auth().getUserByEmail(OWNER_EMAIL);
      if (u && SAFE.test(u.uid)) { uidCache = u.uid; return uidCache; }
    } catch (e) { /* החשבון עוד לא נכנס לאפליקציה */ }
    return null;
  }

  // מי קורא את היומן: החשבון של הבעלים אם יש לו הרשאת יומן קבועה, אחרת כניסת המנהל
  async function readerUid(uid) {
    for (const u of [uid, STAFF_UID]) {
      if (!u) continue;
      const g = (await db.ref(`todoGcal/${u}`).once('value')).val();
      if (g && g.refresh) return { uid: u, cal: !!g.cal };
    }
    return null;
  }

  async function status(upd) {
    try { await db.ref('todoMailCal/status').update({ at: Date.now(), cal: calId(), ...upd }); } catch (e) {}
  }

  // התראה אחת ביום לכל היותר, כדי שתקלת הרשאות לא תישאר בשקט
  async function warnOwner(uid, why) {
    try {
      const last = (await db.ref('todoMailCal/status/warnAt').once('value')).val() || 0;
      if (Date.now() - last < WARN_EVERY_MS) return;
      await db.ref('todoMailCal/status/warnAt').set(Date.now());
      const send = require('./taskReminders').sendToUser;
      if (uid && send) await send(uid, '⚠️ תכל׳ס', 'אין גישה ליומן "תכל׳ס – מהמייל" – ' + why, 'mailcal');
    } catch (e) {}
  }

  // תקלה רגעית אצל גוגל (429/5xx) - מנסים שוב לפני שמוותרים (כמו בשיקוף אירועים ב-tasksGcal)
  async function tryFetch(url, init) {
    for (let i = 0; ; i++) {
      const r = await fetch(url, init);
      if (r.ok || i === 2 || !(r.status === 429 || r.status >= 500)) return r;
      await new Promise((ok) => setTimeout(ok, 400 * (i + 1)));
    }
  }

  async function listEvents(token) {
    const from = Date.parse(ilDay(Date.now()) + 'T00:00:00Z') - 3 * 3600 * 1000; // תחילת היום בישראל
    const q = new URLSearchParams({
      timeMin: new Date(from).toISOString(),
      timeMax: new Date(Date.now() + DAYS_AHEAD * 864e5).toISOString(),
      singleEvents: 'true', orderBy: 'startTime', maxResults: '100', showDeleted: 'false',
    });
    const r = await tryFetch('https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(calId()) + '/events?' + q,
      { headers: { Authorization: 'Bearer ' + token } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || ('שגיאה ' + r.status);
      const err = new Error(msg); err.code = r.status;
      throw err;
    }
    return Array.isArray(data.items) ? data.items : [];
  }

  let running = false;
  async function tick() {
    if (running || !enabled()) return 0;
    running = true;
    try {
      const uid = await ownerUid();
      if (!uid) { await status({ ok: false, err: 'לא נמצא חשבון ' + OWNER_EMAIL }); return 0; }
      const reader = await readerUid(uid);
      if (!reader) { await status({ ok: false, err: 'אין חיבור Google בשרת' }); await warnOwner(uid, 'צריך לחבר מחדש את יומן Google באפליקציה'); return 0; }
      if (!reader.cal) { await status({ ok: false, err: 'החיבור ל-Google בלי הרשאת יומן' }); await warnOwner(uid, 'צריך לאשר את ההרשאה ליומן באפליקציה (הגדרות -> יומן Google)'); return 0; }
      const accessToken = require('./tasksGcal').accessToken;
      const token = accessToken ? await accessToken(reader.uid) : null;
      if (!token) { await status({ ok: false, err: 'ההרשאה של Google פגה' }); await warnOwner(uid, 'צריך לחבר מחדש את יומן Google באפליקציה'); return 0; }

      let items;
      try { items = await listEvents(token); }
      catch (e) {
        await status({ ok: false, err: String(e.message).slice(0, 200) });
        if (e.code === 404) await warnOwner(uid, 'היומן לא נמצא או לא משותף לחשבון');
        else if (e.code === 401 || e.code === 403) await warnOwner(uid, 'אין הרשאת קריאה ליומן');
        return 0;
      }

      const mapRef = db.ref(`todoMailCal/${uid}/ev`);
      const seen = (await mapRef.once('value')).val() || {};
      const tasksPath = `todo/users/${uid}/tasks`;
      const created = [];
      for (const ev of items) {
        if (created.length >= MAX_NEW) break;
        const key = evKey(ev && ev.id);
        if (!key || seen[key]) continue;
        const t = taskFromEvent(ev);
        if (!t) continue;
        const id = 'task_' + (Date.now() + created.length);
        const task = {
          id, name: t.name, pri: 'low', date: t.date, time: t.time || '', done: false,
          created: Date.now(), cat: 'מהמייל', src: 'mailcal',
        };
        if (t.notes) task.notes = t.notes;
        await db.ref(`${tasksPath}/${id}`).set(task);
        await mapRef.child(key).set({ id, at: Date.now() });
        created.push(task);
      }

      if (created.length) {
        const send = require('./taskReminders').sendToUser;
        if (send) {
          if (created.length <= PUSH_EACH_MAX) {
            for (const t of created) await send(uid, '📥 משימה חדשה מהמייל', t.name, t.id).catch(() => 0);
          } else {
            await send(uid, '📥 משימות חדשות מהמייל', created.length + ' משימות נוספו לתכל׳ס', created[0].id).catch(() => 0);
          }
        }
        console.log(`📥 מהמייל ליומן: ${created.length} משימות חדשות (${uid})`);
      }
      await status({ ok: true, err: '', last: created.length, events: items.length });
      return created.length;
    } catch (err) {
      console.error('mail calendar tick error:', err.message);
      await status({ ok: false, err: String(err.message).slice(0, 200) });
      return 0;
    } finally { running = false; }
  }

  const iv = setInterval(tick, POLL_MS);
  if (iv && iv.unref) iv.unref();
  setTimeout(tick, 45 * 1000);

  // לבעל העסק: הרצה מיידית ומצב אחרון (לבדיקה מתוך האפליקציה / מהאדמין)
  app.post('/tasks/mailcal/run', express.json(), async (req, res) => {
    try {
      const h = req.headers.authorization || '';
      const d = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
      if (!require('./tasksAdmin').isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק' });
      if (!enabled()) return res.json({ ok: false, error: 'המודול כבוי או שאין מזהה יומן' });
      const n = await tick();
      const st = (await db.ref('todoMailCal/status').once('value')).val() || {};
      res.json({ ok: true, created: n, status: st });
    } catch (err) {
      console.error('POST /tasks/mailcal/run error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  console.log('📥 משימות מיומן המייל:', enabled() ? 'פעיל (' + calId() + ')' : 'כבוי – אין מזהה יומן');
  return { tick, taskFromEvent };
}

module.exports = { register, taskFromEvent, cleanName, cleanNotes };
