/**
 * תזכורות Push לאפליקציית המשימות תכל׳ס (tachlesapps.com)
 * - רישום מכשיר: POST /tasks/push-register  (Authorization: Bearer <idToken>)  body: { token, deviceId }
 * - בדיקה כל דקה: לכל משימה פתוחה עם תאריך נשלחות 2 תזכורות:
 *     1. ב-20:00 בערב שלפני   2. בשעת המשימה (אם הוגדרה שעה)
 *   ההתראה מגיעה גם כשהאפליקציה סגורה. כל משתמש מקבל רק על המשימות שלו.
 * - מה שכבר נשלח נשמר במשימה בשדה rem: { k: "<date>|<time>", eve, at } - שינוי תאריך/שעה מאפס.
 */
const TZ = 'Asia/Jerusalem';
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;
const OWNER_UID = 'staff-tasks'; // החשבון של בעל העסק
const MAX_LATE_MS = 6 * 60 * 60 * 1000; // לא שולחים תזכורת שאיחרה ביותר מ-6 שעות (למשל אחרי השבתה ארוכה)

// אזור זמן תקין (למשל America/New_York) או null
// יום השליחה השבועי: פעם בשבוע, ביום מתחלף בין ראשון לחמישי (0=ראשון .. 4=חמישי).
// בוחרים רק מימים שעוד לא עברו השבוע, ומעדיפים יום שונה מזה של שבוע שעבר - כדי שזה לא ייפול
// תמיד על אותו יום. מוחזר null כשכבר שישי/שבת: אז פשוט מחכים לשבוע הבא.
const pickDay = (dow, lastDay, rnd) => {
  const left = [0, 1, 2, 3, 4].filter((d) => d >= dow);
  if (!left.length) return null;
  const avoid = left.filter((d) => d !== lastDay);
  const pool = avoid.length ? avoid : left;
  return pool[Math.min(pool.length - 1, Math.floor((rnd == null ? Math.random() : rnd) * pool.length))];
};
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// יום ראשון של אותו שבוע - משמש כמפתח שבועי
const weekKey = (date, dow) => new Date(Date.parse(date + 'T00:00:00Z') - dow * 864e5).toISOString().slice(0, 10);
// שישי-שבת אצל המשתמש (לא אצלנו) - אין שליחה אוטומטית ביום מנוחה, אלא אם אישרו
const restDay = (ts, z, allow) => !allow && ['Fri', 'Sat'].includes(new Intl.DateTimeFormat('en-US', { timeZone: validTz(z) || TZ, weekday: 'short' }).format(new Date(ts)));
const ilDow = (ts, z) => DOW.indexOf(new Intl.DateTimeFormat('en-US', { timeZone: validTz(z) || TZ, weekday: 'short' }).format(new Date(ts)));
const validTz = (z) => { if (!z || typeof z !== 'string' || z.length > 64) return null; try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch (e) { return null; } };
// שעה מקומית באזור הזמן (ברירת מחדל: ישראל) -> זמן אמיתי (UTC ms), כולל שעון קיץ/חורף
function ilTime(dateStr, timeStr, zone) {
  const tz = validTz(zone) || TZ;
  const [y, mo, d] = String(dateStr).split('-').map(Number);
  const [h, mi] = String(timeStr || '00:00').split(':').map(Number);
  if (!y || !mo || !d || isNaN(h) || isNaN(mi)) return NaN;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asIL = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return guess - (asIL - guess);
}

// מצב בריאות לבדיקה עצמית (tasksHealth.js קורא אותו)
const health = { startedAt: Date.now(), lastTickAt: 0, lastOkAt: 0, consecutiveErr: 0, lastError: '', sendOk: 0, sendFail: 0 };

function register(app, admin, db, express) {
  const { U, tr, ACT, LANGS } = require('./tasksI18n');
  async function authUser(req) {
    const h = req.headers.authorization || '';
    const decoded = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    return decoded && SAFE.test(decoded.uid) ? decoded : null;
  }
  const displayName = (d) => String(d.uid === 'staff-tasks' ? 'רני' : (d.name || (d.email || '').split('@')[0] || 'משתמש')).slice(0, 40);
  const randomCode = () => require('crypto').randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 10);
  // יומן פעילות של רשימה משותפת: מי הצטרף / יצא / צורף ע"י מי
  const logList = (listId, ev) => db.ref(`todo/shared/${listId}/log`).push({ ...ev, at: Date.now() }).catch(() => {});

  // ---------- מדידת לופ ההזמנות ----------
  // todoInvites/<sent|opened|joined|users>/<YYYY-MM-DD> = מספר
  //   sent   - כמה פעמים נלחץ "הזמן" (קישור נוצר ונשלח)
  //   opened - כמה קישורים נפתחו בפועל (בקשת הצטרפות הגיעה לשרת)
  //   joined - כמה הצטרפויות הצליחו
  //   users  - כמה מההצטרפויות היו של משתמש חדש שנפתח לו החשבון בזכות ההזמנה
  // ספירה בלבד, בלי שמות ובלי uid - זה מדד, לא יומן.
  const invDay = (ts) => new Date(ts || Date.now()).toLocaleDateString('en-CA', { timeZone: TZ });
  const invInc = (kind) => db.ref(`todoInvites/${kind}/${invDay()}`).transaction((v) => (Number(v) || 0) + 1).catch(() => {});

  // ---------- רשימות משותפות: יצירה / הצטרפות בקישור / יציאה ----------
  // todo/shared/<listId> = { name, owner, invite, created, members: { uid: { name, at } }, tasks: {...} }
  // todo/userLists/<uid>/<listId> = true  (אינדקס - אילו רשימות משותפות יש למשתמש)
  // הכתיבה ל-members/invite נעשית רק כאן (בשרת), כך שאי אפשר להצטרף לרשימה בלי קישור הזמנה תקף
  app.post('/tasks/lists/create', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const name = String((req.body || {}).name || '').trim().slice(0, 40);
      if (!name) return res.status(400).json({ error: 'חסר שם לרשימה' });
      const count = Object.keys((await db.ref(`todo/userLists/${d.uid}`).once('value')).val() || {}).length;
      if (count >= 30) return res.status(400).json({ error: 'יותר מדי רשימות' });
      const ref = db.ref('todo/shared').push();
      const invite = randomCode();
      await ref.set({ name, owner: d.uid, invite, created: Date.now(), members: { [d.uid]: { name: displayName(d), at: Date.now() } } });
      await db.ref(`todo/userLists/${d.uid}/${ref.key}`).set(true);
      await logList(ref.key, { type: 'create', uid: d.uid, name: displayName(d) });
      res.json({ ok: true, listId: ref.key, invite });
    } catch (err) {
      console.error('POST /tasks/lists/create error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  app.post('/tasks/lists/join', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { listId, invite } = req.body || {};
      if (!SAFE.test(String(listId || '')) || !invite) return res.status(400).json({ error: 'קישור לא תקין' });
      await invInc('opened');
      const list = (await db.ref(`todo/shared/${listId}`).once('value')).val();
      if (!list || !list.invite || String(invite) !== String(list.invite)) return res.status(404).json({ error: 'הקישור לא תקף או שהרשימה נמחקה' });
      const already = !!(list.members && list.members[d.uid]);
      if (!already && list.org) return res.json({ ok: false, error: 'זו רשימה של ארגון – הצירוף נעשה על ידי מנהל הארגון' });
      if (!already) {
        // מכסת משתתפים לפי המסלול של בעל הרשימה (מי שכבר ברשימה נשאר)
        const limit = await require('./tasksAccess').memberLimit(db, list.owner).catch(() => Infinity);
        const count = Object.keys(list.members || {}).length;
        if (count >= limit) {
          if (list.owner && list.owner !== d.uid) await sendToUser(list.owner, '👥 ' + (list.name ? U(list.name) : 'רשימה משותפת') + ' – הרשימה מלאה', U(displayName(d)) + ' ניסה/תה להצטרף, אבל הגעת ל-' + limit + ' משתתפים. אפשר להוסיף מקומות – פנה/י לתכל׳ס', 'list-' + listId).catch(() => 0);
          return res.status(403).json({ error: 'הרשימה מלאה (' + limit + ' משתתפים). בעל/ת הרשימה יכול/ה להוסיף מקומות.', full: true });
        }
        await db.ref(`todo/shared/${listId}/members/${d.uid}`).set({ name: displayName(d), at: Date.now(), via: 'link' });
        await logList(listId, { type: 'join', uid: d.uid, name: displayName(d) });
        await invInc('joined');
        if (list.owner && list.owner !== d.uid) await sendToUser(list.owner, '👥 ' + (list.name ? U(list.name) : 'רשימה משותפת'), U(displayName(d)) + ' הצטרף/ה לרשימה', 'list-' + listId).catch(() => 0);
      }
      // קישור הזמנה תקף = ערבות של משתמש קיים. מי שהמתין לאישור ידני נכנס כאן מיד,
      // כדי שהוא לא ייתקע במסך "ממתין לאישור" בדיוק ברגע שמישהו הזמין אותו.
      const opened = await require('./tasksAccess').openByInvite(db, d.uid, { name: d.name || '', email: d.email || '' }).catch(() => false);
      if (opened) await invInc('users');
      // הודעה לבעל העסק על כל הצטרפות - גם כשהרשימה לא שלו (אם שלו, הוא כבר קיבל הודעת בעלים)
      if (!already && list.owner !== OWNER_UID) {
        const ownerName = (list.members && list.members[list.owner] && list.members[list.owner].name) || '';
        await sendToUser(OWNER_UID, '🔗 הצטרפות חדשה בתכל׳ס',
          U(displayName(d)) + (opened ? ' (משתמש חדש – נכנס מיד)' : '') + ' הצטרף/ה ל"' + U(String(list.name || 'רשימה משותפת')) + '"' + (ownerName ? ' של ' + U(ownerName) : ''),
          'join-' + listId).catch(() => 0);
      }
      await db.ref(`todo/userLists/${d.uid}/${listId}`).set(true);
      res.json({ ok: true, listId, name: list.name, access: opened ? 'opened' : undefined });
    } catch (err) {
      console.error('POST /tasks/lists/join error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // "שלחתי הזמנה" - רק ספירה, כדי שנדע כמה הזמנות נשלחו מול כמה הצטרפו.
  // חייב להיות חבר ברשימה, ולא יותר מ-20 ספירות לשעה למשתמש (שלא ינפח את המדד).
  const invHits = {};
  app.post('/tasks/lists/invited', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const listId = String((req.body || {}).listId || '');
      if (!SAFE.test(listId)) return res.status(400).json({ error: 'חסר מזהה רשימה' });
      const now = Date.now();
      const hits = (invHits[d.uid] || []).filter((t) => now - t < 3600000);
      if (hits.length >= 20) return res.json({ ok: true, counted: false });
      const m = (await db.ref(`todo/shared/${listId}/members/${d.uid}`).once('value')).val();
      if (!m) return res.status(403).json({ error: 'לא חבר ברשימה' });
      hits.push(now); invHits[d.uid] = hits;
      await invInc('sent');
      res.json({ ok: true, counted: true });
    } catch (err) {
      console.error('POST /tasks/lists/invited error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // התראה לשאר חברי רשימה משותפת כשמישהו מוסיף משימה ("נוגה הוסיפה: ...")
  const notifyHits = {};
  app.post('/tasks/lists/notify', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { listId } = req.body || {};
      const name = String((req.body || {}).name || '').trim().slice(0, 120);
      if (!SAFE.test(String(listId || '')) || !name) return res.status(400).json({ error: 'חסרים פרטים' });
      const now = Date.now();
      const hits = (notifyHits[d.uid] || []).filter((t) => now - t < 3600000);
      if (hits.length >= 60) return res.json({ ok: false, error: 'יותר מדי התראות' });
      hits.push(now); notifyHits[d.uid] = hits;
      const list = (await db.ref(`todo/shared/${listId}`).once('value')).val();
      if (!list || !list.members || !list.members[d.uid]) return res.status(403).json({ error: 'לא חבר ברשימה' });
      const who = (list.members[d.uid] && list.members[d.uid].name) || displayName(d);
      // assignee = מי שהמשימה באחריותו (מקבל/ת התראה מיוחדת). reassign = רק שינוי אחריות - בלי "הוסיף/ה" לשאר
      const assignee = SAFE.test(String((req.body || {}).assignee || '')) && list.members[req.body.assignee] ? req.body.assignee : '';
      const reassign = !!(req.body || {}).reassign;
      const others = Object.keys(list.members).filter((u) => u !== d.uid && SAFE.test(u));
      let sent = 0;
      for (const u of others) {
        if (u === assignee) sent += await sendToUser(u, '📌 ' + (list.name ? U(list.name) : 'רשימה משותפת') + ' – באחריותך', U(who) + ': ' + U(name), 'list-' + listId);
        else if (!reassign) sent += await sendToUser(u, '👥 ' + (list.name ? U(list.name) : 'רשימה משותפת'), U(who) + ' הוסיף/ה: ' + U(name) + (assignee && list.members[assignee] ? ' (באחריות ' + U(list.members[assignee].name || '') + ')' : ''), 'list-' + listId);
      }
      res.json({ ok: true, sent });
    } catch (err) {
      console.error('POST /tasks/lists/notify error:', err.message);
      res.status(200).json({ ok: false });
    }
  });

  app.post('/tasks/lists/leave', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { listId } = req.body || {};
      if (!SAFE.test(String(listId || ''))) return res.status(400).json({ error: 'רשימה לא תקינה' });
      const lv = (await db.ref(`todo/shared/${listId}`).once('value')).val();
      const wasMember = !!(lv && lv.members && lv.members[d.uid]);
      if (wasMember && lv.org && await require('./tasksOrg').orgRole(db, lv.org, d.uid)) return res.json({ ok: false, error: 'זו רשימה של ארגון – מנהל הארגון מחליט מי ברשימה' });
      await db.ref(`todo/shared/${listId}/members/${d.uid}`).remove();
      await db.ref(`todo/userLists/${d.uid}/${listId}`).remove();
      if (wasMember) {
        await logList(listId, { type: 'leave', uid: d.uid, name: (lv.members[d.uid] && lv.members[d.uid].name) || displayName(d) });
        if (lv.owner && lv.owner !== d.uid && lv.members[lv.owner]) await sendToUser(lv.owner, '👥 ' + (lv.name ? U(lv.name) : 'רשימה משותפת'), U((lv.members[d.uid] && lv.members[d.uid].name) || displayName(d)) + ' יצא/ה מהרשימה', 'list-' + listId).catch(() => 0);
      }
      // הרשימה עצמה לא נמחקת לעולם (גם כשכולם יצאו) - כדי שלא יאבדו משימות בטעות
      res.json({ ok: true });
    } catch (err) {
      console.error('POST /tasks/lists/leave error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // מחיקת משימות מרשימה משותפת דרך השרת (כל חבר ברשימה יכול למחוק)
  app.post('/tasks/lists/remove-tasks', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { listId, ids } = req.body || {};
      if (!SAFE.test(String(listId || '')) || !Array.isArray(ids) || !ids.length || ids.length > 500) return res.status(400).json({ error: 'חסרים פרטים' });
      const member = (await db.ref(`todo/shared/${listId}/members/${d.uid}`).once('value')).val();
      if (!member) return res.status(403).json({ error: 'לא חבר ברשימה' });
      const upd = {};
      ids.filter((id) => SAFE.test(String(id))).forEach((id) => { upd[id] = null; });
      if (!Object.keys(upd).length) return res.status(400).json({ error: 'אין משימות' });
      await db.ref(`todo/shared/${listId}/tasks`).update(upd);
      res.json({ ok: true, removed: Object.keys(upd).length });
    } catch (err) {
      console.error('POST /tasks/lists/remove-tasks error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ---------- פרטי רשימה: משתתפים, פעילות, יומן הצטרפות/יציאה ----------
  app.post('/tasks/lists/info', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { listId } = req.body || {};
      if (!SAFE.test(String(listId || ''))) return res.status(400).json({ error: 'רשימה לא תקינה' });
      const list = (await db.ref(`todo/shared/${listId}`).once('value')).val();
      if (!list || !list.members || !list.members[d.uid]) return res.status(403).json({ error: 'לא חבר ברשימה' });
      const stats = (await db.ref('todoStats/users').once('value')).val() || {};
      const tasks = Object.values(list.tasks || {}).filter(Boolean);
      const members = Object.entries(list.members).filter(([u, m]) => SAFE.test(u) && m).map(([uid, m]) => {
        const mine = tasks.filter((t) => t.byUid === uid || (!t.byUid && t.by && t.by === m.name));
        const lastTask = mine.reduce((a, t) => Math.max(a, Number(t.created) || 0, Number(t.doneAt) || 0), 0);
        return {
          uid, name: m.name || 'חבר/ה', at: m.at || null, by: m.byName || '', via: m.via || (uid === list.owner ? 'owner' : ''),
          owner: uid === list.owner, me: uid === d.uid,
          lastSeen: Math.max((stats[uid] || {}).last || 0, lastTask) || null,
          added: mine.length,
          assignedOpen: tasks.filter((t) => !t.done && t.who && t.who.uid === uid).length,
        };
      }).sort((a, b) => (b.owner - a.owner) || ((b.lastSeen || 0) - (a.lastSeen || 0)));
      const log = Object.values(list.log || {}).filter(Boolean).sort((a, b) => b.at - a.at).slice(0, 40);
      res.json({ ok: true, name: list.name, count: members.length, members, log, tasks: tasks.length, open: tasks.filter((t) => !t.done).length });
    } catch (err) {
      console.error('POST /tasks/lists/info error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // אנשי קשר = מי שכבר נמצא איתי ברשימה משותפת כלשהי (אפשר לצרף אותם ישר, בלי קישור)
  async function myContacts(uid) {
    const ids = Object.keys((await db.ref(`todo/userLists/${uid}`).once('value')).val() || {}).filter((x) => SAFE.test(x));
    const out = {};
    for (const id of ids) {
      const m = (await db.ref(`todo/shared/${id}/members`).once('value')).val() || {};
      for (const [u, v] of Object.entries(m)) if (u !== uid && SAFE.test(u) && v) out[u] = out[u] || { uid: u, name: v.name || 'חבר/ה' };
    }
    return out;
  }
  app.post('/tasks/lists/contacts', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const c = await myContacts(d.uid);
      res.json({ ok: true, contacts: Object.values(c).sort((a, b) => String(a.name).localeCompare(String(b.name), 'he')) });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // צירוף ישיר לרשימה (בלי קישור): איש קשר קיים, או משתמש מאושר של האפליקציה לפי מייל
  const addHits = {};
  app.post('/tasks/lists/add', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const now = Date.now();
      const hits = (addHits[d.uid] || []).filter((t) => now - t < 3600000);
      if (hits.length >= 40) return res.json({ ok: false, error: 'יותר מדי צירופים - נסה שוב מאוחר יותר' });
      hits.push(now); addHits[d.uid] = hits;
      const { listId } = req.body || {};
      if (!SAFE.test(String(listId || ''))) return res.status(400).json({ error: 'רשימה לא תקינה' });
      const list = (await db.ref(`todo/shared/${listId}`).once('value')).val();
      if (!list || !list.members || !list.members[d.uid]) return res.status(403).json({ error: 'לא חבר ברשימה' });
      if (list.org) return res.json({ ok: false, error: 'ברשימת ארגון – הצירוף נעשה ממסך הארגון (🏢), על ידי מנהל' });
      let target = null, tName = '';
      const contacts = await myContacts(d.uid);
      if (req.body.uid && contacts[req.body.uid]) { target = req.body.uid; tName = contacts[target].name; }
      else if (req.body.email) {
        const email = String(req.body.email).trim().toLowerCase().slice(0, 200);
        const u = await admin.auth().getUserByEmail(email).catch(() => null);
        if (u) {
          const acc = (await db.ref(`todoAccess/users/${u.uid}`).once('value')).val();
          const isOwnerAcc = ['ranizik@gmail.com'].includes(email);
          if (isOwnerAcc || (acc && !acc.pending && !acc.locked)) { target = u.uid; tName = u.displayName || (acc && acc.name) || email.split('@')[0]; }
        }
        if (!target) return res.json({ ok: false, error: 'לא מצאתי משתמש פעיל בתכל׳ס עם המייל הזה. שלח לו קישור הזמנה במקום.' });
      } else return res.status(400).json({ error: 'חסר משתמש' });
      if (list.members[target]) return res.json({ ok: true, already: true, name: tName });
      const limit = await require('./tasksAccess').memberLimit(db, list.owner).catch(() => Infinity);
      if (Object.keys(list.members).length >= limit) return res.json({ ok: false, full: true, error: 'הרשימה מלאה (' + limit + ' משתתפים). כדי להוסיף מקומות – פנה/י לתכל׳ס.' });
      const byName = (list.members[d.uid] && list.members[d.uid].name) || displayName(d);
      await db.ref(`todo/shared/${listId}/members/${target}`).set({ name: String(tName).slice(0, 40), at: now, by: d.uid, byName, via: 'added' });
      await db.ref(`todo/userLists/${target}/${listId}`).set(true);
      await logList(listId, { type: 'add', uid: target, name: tName, by: d.uid, byName });
      await sendToUser(target, '👥 צורפת לרשימה "' + (list.name ? U(list.name) : 'רשימה משותפת') + '"', U(byName) + ' צירף/ה אותך. אפשר לצאת מהרשימה בכל רגע.', 'list-' + listId).catch(() => 0);
      res.json({ ok: true, name: tName });
    } catch (err) {
      console.error('POST /tasks/lists/add error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  app.post('/tasks/push-register', express.json(), async (req, res) => {
    try {
      const decoded = await authUser(req);
      if (!decoded) return res.status(401).json({ error: 'אין הרשאה' });
      const { token, deviceId } = req.body || {};
      if (!token || typeof token !== 'string' || token.length > 4096 || !SAFE.test(String(deviceId || ''))) {
        return res.status(400).json({ error: 'token ו-deviceId חובה' });
      }
      await db.ref(`todoPushTokens/${decoded.uid}/${deviceId}`).set({ token, at: Date.now() });
      res.json({ ok: true });
    } catch (err) {
      console.error('POST /tasks/push-register error:', err.message);
      res.status(200).json({ ok: false, error: err.message });
    }
  });

  const langCache = {};
  // העדפת שפה (לתזכורות בשפת המשתמש): POST /tasks/prefs { lang? } -> { ok, lang }
  app.post('/tasks/prefs', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const { lang, tz } = req.body || {};
      if (lang !== undefined && !LANGS.includes(lang)) return res.status(400).json({ error: 'שפה לא נתמכת' });
      if (tz !== undefined && !validTz(tz)) return res.status(400).json({ error: 'אזור זמן לא תקין' });
      if (lang !== undefined) await db.ref(`todoPrefs/${d.uid}/lang`).set(lang);
      if (tz !== undefined) await db.ref(`todoPrefs/${d.uid}/tz`).set(tz);
      delete langCache[d.uid];
      const v = (await db.ref(`todoPrefs/${d.uid}`).once('value')).val() || {};
      res.json({ ok: true, lang: LANGS.includes(v.lang) ? v.lang : null, tz: validTz(v.tz) });
    } catch (err) {
      console.error('POST /tasks/prefs error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });
  async function userPrefs(uid) {
    const c = langCache[uid];
    if (c && c.tzv !== undefined && Date.now() - c.at < 10 * 60000) return c;
    const v = (SAFE.test(String(uid || '')) ? await db.ref(`todoPrefs/${uid}`).once('value').then((x) => x.val()).catch(() => null) : null) || {};
    const r = { lang: LANGS.includes(v.lang) ? v.lang : 'he', tz: validTz(v.tz), tzv: 1, at: Date.now() };
    langCache[uid] = r;
    return r;
  }
  const userLang = async (uid) => (await userPrefs(uid)).lang;
  const userTz = async (uid) => (await userPrefs(uid)).tz;
  async function sendToUser(uid, title, body, taskId, extra) {
    const snap = await db.ref(`todoPushTokens/${uid}`).once('value');
    const entries = Object.entries(snap.val() || {}).filter(([, v]) => v && v.token);
    if (!entries.length) return 0;
    // שפת המשתמש: מתרגמים את הטקסט הקבוע; תוכן משתמשים (עטוף ב-U) נשאר כמו שהוא
    const lang = await userLang(uid);
    title = tr(lang, title); body = tr(lang, body);
    const A = ACT[lang] || ACT.he;
    extra = { ...(extra || {}), lang, l1: A[0], l2: A[1], l3: A[2], l4: A[3] };
    const result = await admin.messaging().sendEachForMulticast({
      tokens: entries.map(([, v]) => v.token),
      notification: { title, body },
      data: { type: 'task-reminder', taskId: String(taskId), ...(extra || {}) }, // בלי link - ה-Service Worker פותח את הכתובת שבה הוא מותקן (חדשה או ישנה)
      webpush: { fcmOptions: { link: require('./tasksAdmin').APP_URL }, headers: { Urgency: 'high', TTL: '21600' } },
    });
    const cleanup = {};
    result.responses.forEach((r, i) => {
      const code = r.error && r.error.code;
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') cleanup[entries[i][0]] = null;
    });
    if (Object.keys(cleanup).length) await db.ref(`todoPushTokens/${uid}`).update(cleanup);
    health.sendOk += result.successCount;
    health.sendFail += result.responses.filter((r) => r.error && !/not-registered|invalid-registration/.test(r.error.code || '')).length;
    return result.successCount;
  }
  module.exports.sendToUser = sendToUser; // גם למודול המנויים (tasksAccess)

  // ---------- הגדרות תזכורות אישיות (todoNag/<uid>) ----------
  //   eve / eveTime  - "יום לפני" בשעה שבוחרים (ברירת מחדל 20:00)
  //   at             - בשעת המשימה
  //   before         - עד 3 תזכורות לפני המשימה, בדקות (10/15/30/60/120/1440 - כמו ביומן)
  //   mode/every/max - נודניק: משימה עם שעה שלא בוצעה מזכירה שוב כל X דקות, עד Y פעמים (ברירת מחדל: כבוי)
  //   calAlert       - צלצול גם מאירוע היומן (Google/סמסונג). כבוי = תזכורת רק מתכל׳ס, בלי כפילויות
  // בהתראה: כפתורי "✅ בוצע" ו"⏰ עוד 30 דק׳" - עובדים בלי לפתוח את האפליקציה (טוקן חתום למשימה)
  const NAG_DEFAULT = { mode: 'off', every: 30, max: 3, eve: true, eveTime: '20:00', at: true, before: [], calAlert: false, am: true, amTime: '08:00', amShabbat: false };
  const BEFORE_OPTS = [10, 15, 30, 60, 120, 1440], EVERY_OPTS = [5, 10, 15, 30, 60, 120], MAX_OPTS = [1, 2, 3, 5, 10, 0];
  const NAG_WINDOW_MS = 24 * 3600 * 1000, NAG_MAX = 120;
  const crypto = require('crypto');
  const nagSecret = crypto.createHash('sha256').update(String(process.env.FIREBASE_KEY || '') + '|tasks-nag').digest();
  const signTask = (path, id) => { const p = Buffer.from(path + '|' + id).toString('base64url'); return p + '.' + crypto.createHmac('sha256', nagSecret).update(p).digest('base64url').slice(0, 32); };
  const verifyTask = (tok) => { const [p, sig] = String(tok || '').split('.'); if (!p || !sig) return null; const exp = crypto.createHmac('sha256', nagSecret).update(p).digest('base64url').slice(0, 32); if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null; const [path, id] = Buffer.from(p, 'base64url').toString().split('|'); return /^todo\/(tasks|users\/[-_A-Za-z0-9]+\/tasks|shared\/[-_A-Za-z0-9]+\/tasks)$/.test(path) && SAFE.test(id) ? { path, id } : null; };
  const ilHour = (ts, z) => Number(new Intl.DateTimeFormat('en-US', { timeZone: validTz(z) || TZ, hourCycle: 'h23', hour: '2-digit' }).format(new Date(ts)));
  const quiet = (ts, z) => { const h = ilHour(ts, z); return h >= 22 || h < 7; }; // לא מציקים בלילה (לפי השעה אצל המשתמש)
  function nextRepeatDate(t) {
    const today = new Date(new Date().toLocaleDateString('en-CA', { timeZone: TZ }) + 'T00:00:00Z');
    const d = new Date((t.date || today.toISOString().slice(0, 10)) + 'T00:00:00Z');
    const step = () => { if (t.rep === 'daily') d.setUTCDate(d.getUTCDate() + 1); else if (t.rep === 'weekly') d.setUTCDate(d.getUTCDate() + 7); else d.setUTCMonth(d.getUTCMonth() + 1); };
    step(); let g = 0; while (d < today && g++ < 400) step();
    return d.toISOString().slice(0, 10);
  }

  app.post('/tasks/nag/settings', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const ref = db.ref(`todoNag/${d.uid}`);
      const b = req.body || {};
      const upd = {};
      if (['all', 'urgent', 'off'].includes(b.mode)) upd.mode = b.mode;
      if (EVERY_OPTS.includes(Number(b.every))) upd.every = Number(b.every);
      if (b.max !== undefined && MAX_OPTS.includes(Number(b.max))) upd.max = Number(b.max);
      if (b.eve !== undefined) upd.eve = !!b.eve;
      if (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.eveTime || ''))) upd.eveTime = b.eveTime;
      if (b.at !== undefined) upd.at = !!b.at;
      if (b.am !== undefined) upd.am = !!b.am;
      if (b.amShabbat !== undefined) upd.amShabbat = !!b.amShabbat;
      if (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.amTime || ''))) upd.amTime = b.amTime;
      if (Array.isArray(b.before)) upd.before = [...new Set(b.before.map(Number).filter((m) => BEFORE_OPTS.includes(m)))].slice(0, 3);
      if (b.calAlert !== undefined) upd.calAlert = !!b.calAlert;
      const prev = (await ref.once('value')).val() || {};
      if (Object.keys(upd).length) await ref.update(upd);
      // שינוי "צלצול גם מהיומן" - מעדכנים גם את האירועים הקיימים ביומן (ברקע)
      if (upd.calAlert !== undefined && (prev.calAlert === undefined || upd.calAlert !== !!prev.calAlert) && module.exports.patchCalAlerts) module.exports.patchCalAlerts(d.uid, upd.calAlert).catch(() => {});
      const cur = { ...NAG_DEFAULT, ...prev, ...upd };
      if (!Array.isArray(cur.before)) cur.before = [];
      res.json({ ok: true, ...cur });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // לחיצה על כפתור בהתראה (מה-Service Worker, בלי התחברות - הטוקן חתום למשימה אחת)
  app.post('/tasks/nag/act', express.json(), async (req, res) => {
    try {
      const { t, a } = req.body || {};
      const v = verifyTask(t);
      if (!v || !['done', 'snooze'].includes(a)) return res.status(400).json({ error: 'לא תקין' });
      const ref = db.ref(`${v.path}/${v.id}`);
      const task = (await ref.once('value')).val();
      if (!task) return res.json({ ok: true, gone: true });
      if (a === 'snooze') { await ref.child('rem/snooze').set(Date.now() + 30 * 60000); return res.json({ ok: true }); }
      if (!task.done) {
        await ref.update({ done: true, doneAt: Date.now() });
        if (task.rep) { // משימה חוזרת - יוצרים את הפעם הבאה (כמו באפליקציה)
          const nid = 'task_' + Date.now();
          const n = { id: nid, name: task.name, pri: task.pri || 'low', date: nextRepeatDate(task), time: task.time || '', done: false, created: Date.now(), rep: task.rep };
          ['cat', 'notes', 'by', 'byUid', 'who'].forEach((k) => { if (task[k]) n[k] = task[k]; });
          await db.ref(`${v.path}/${nid}`).set(n);
        }
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('POST /tasks/nag/act error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // uids = מי מקבל את התזכורת (משתמש אחד ברשימה פרטית, כל החברים ברשימה משותפת)
  async function checkUser(uids, tasksPath, tasks, now, prefix, nagCfg) {
    if (!Array.isArray(uids)) uids = [uids];
    const label = (m) => (m >= 1440 ? (m / 1440 === 1 ? 'מחר' : 'בעוד ' + m / 1440 + ' ימים') : m >= 60 ? 'בעוד ' + (m === 60 ? 'שעה' : m === 120 ? 'שעתיים' : m / 60 + ' שעות') : 'בעוד ' + m + ' דק׳');
    for (const [id, t] of Object.entries(tasks || {})) {
      if (!t || t.done || !t.date || !SAFE.test(id)) continue;
      const k = t.date + '|' + (t.time || '');
      const rem = t.rem && t.rem.k === k ? t.rem : { k };
      const per = { ...(rem.u || {}) };
      let changed = false;
      const [y, mo, d] = t.date.split('-').map(Number);
      const prevDay = new Date(Date.UTC(y, mo - 1, d - 1)).toISOString().slice(0, 10);
      // אזור הזמן של המשימה: נשמר ביצירה (t.tz); אחרת של היוצר/הבעלים; אחרת ישראל
      const ttz = validTz(t.tz) || await userTz(t.byUid || uids[0]) || TZ;
      const taskAt = t.time ? ilTime(t.date, t.time, ttz) : NaN;
      const act = { act: signTask(tasksPath, id) };
      // נודניק: ברשימה משותפת - רק למי שהמשימה באחריותו; ברשימה פרטית - לבעלים
      const nagTo = t.who && t.who.uid && uids.includes(t.who.uid) ? [t.who.uid] : (uids.length === 1 ? uids : []);
      for (const u of uids) {
        const cfg = { ...NAG_DEFAULT, ...((nagCfg || {})[u] || {}) };
        const st = { ...(per[u] || {}) };
        const fresh = (at) => now >= at && now - at < MAX_LATE_MS && (!t.created || t.created < at); // לא שולחים על משימה שנוספה אחרי מועד התזכורת
        // יום לפני, בשעה שבחר המשתמש (רמה ישנה: rem.eve = נשלח כבר לכולם)
        const utz = (await userTz(u)) || ttz;
        const eveAt = ilTime(prevDay, cfg.eveTime || '20:00', utz);
        if (cfg.eve && !st.eve && !rem.eve && fresh(eveAt)) {
          st.eve = 1;
          await sendToUser(u, '📋 תזכורת למחר: ' + U((prefix || '') + t.name), 'מחר' + (t.time ? ' בשעה ' + t.time : ''), id);
        }
        // לפני המשימה - כמו ביומן (רק למשימות עם שעה)
        if (t.time) for (const m of (Array.isArray(cfg.before) ? cfg.before : [])) {
          const at = taskAt - m * 60000;
          if (!st['b' + m] && fresh(at) && now < taskAt) {
            st['b' + m] = 1;
            await sendToUser(u, '⏳ ' + label(m) + ': ' + U((prefix || '') + t.name), (m >= 1440 ? 'מחר ' : 'היום ') + 'בשעה ' + t.time, id);
          }
        }
        // בשעת המשימה
        if (t.time && cfg.at && !st.at && !rem.at && now >= taskAt && now - taskAt < MAX_LATE_MS) {
          st.at = 1; st.atAt = now;
          await sendToUser(u, '⏰ הגיע הזמן: ' + U((prefix || '') + t.name), 'עכשיו - ' + t.time, id, act);
          // גם בוואטסאפ, למי שחיבר. כבוי כברירת מחדל ולא מפיל את התזכורת הרגילה.
          try { const wa = require('./whatsapp'); if (wa.onReminder) wa.onReminder(u, t); } catch (e) { /* לא קריטי */ }
        }
        // נודניק
        const maxN = cfg.max ? cfg.max : NAG_MAX;
        const lastNag = st.nagAt || st.atAt || rem.atAt || taskAt;
        if (t.time && nagTo.includes(u) && cfg.mode !== 'off' && (cfg.mode !== 'urgent' || t.pri === 'high')
            && now >= taskAt && now - taskAt < NAG_WINDOW_MS && (st.nagN || 0) < maxN && now >= (rem.snooze || 0)
            && now - lastNag >= (cfg.every || 30) * 60000 && !quiet(now, utz)) {
          st.nagAt = now; st.nagN = (st.nagN || 0) + 1;
          const mins = Math.round((now - taskAt) / 60000);
          await sendToUser(u, '🔁 עדיין לא בוצע: ' + U((prefix || '') + t.name), 'נקבע ל-' + t.time + ' (באיחור: ' + (mins < 60 ? mins + ' דק׳' : Math.round(mins / 60) + ' שע׳') + '). סמן ✅ בוצע כדי להפסיק', id, act);
        }
        if (JSON.stringify(st) !== JSON.stringify(per[u] || {})) { per[u] = st; changed = true; }
      }
      if (changed) await db.ref(`${tasksPath}/${id}/rem`).set({ ...rem, u: per });
    }
  }

  // ---------- תכל׳סת היום (סיכום בוקר) ----------
  // התראה אחת בבוקר עם המשימות של היום. נשלחת רק למי שיש לו משימות היום (או באיחור),
  // רק פעם ביום (todoNag/<uid>/amAt = התאריך שכבר נשלח), ורק בחלון של שעתיים מהשעה שנבחרה –
  // כדי שאחרי השבתה ארוכה לא תגיע "תכל׳סת היום" בצהריים. אין כאן שום קריאה נוספת למסד:
  // המשימות כבר נקראו ב-tick.
  // הכותרת קצרה בכוונה (בטלפון נחתכת אחרי ~40 תווים) והתוכן מוביל: קודם מה שבאיחור,
  // אחר כך הדחופות של היום. הטון משתנה לפי המצב ולא באקראי, כדי שלא יישחק.
  const AM_WINDOW_MS = 2 * 3600 * 1000;
  const ilDateHm = (ts, z) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: validTz(z) || TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
  };
  const PRI = { high: 0, med: 1, low: 2 };
  const byUrgency = (a, b) => (PRI[a.pri] == null ? 2 : PRI[a.pri]) - (PRI[b.pri] == null ? 2 : PRI[b.pri])
    || String(a.time || '99:99').localeCompare(String(b.time || '99:99'));
  async function morningDigest(now, owner, users, shared, blocked, nagCfg) {
    const mine = {}; // uid -> [task]  (כולל משימות שבוצעו - צריך אותן כדי לדעת אם אתמול נסגר הכול)
    const put = (uid, t) => { if (SAFE.test(String(uid || '')) && !blocked.has(uid)) (mine[uid] = mine[uid] || []).push(t); };
    const dated = (t) => t && t.date;
    Object.values(owner || {}).forEach((t) => { if (dated(t)) put('staff-tasks', t); });
    Object.entries(users || {}).forEach(([uid, u]) => Object.values((u && u.tasks) || {}).forEach((t) => { if (dated(t)) put(uid, t); }));
    Object.values(shared || {}).forEach((l) => {
      if (!l || !l.tasks) return;
      const members = Object.keys(l.members || {});
      const pre = '[' + (l.name || 'משותף') + '] ';
      Object.values(l.tasks).forEach((t) => {
        if (!dated(t)) return;
        const to = t.who && t.who.uid && members.includes(t.who.uid) ? [t.who.uid] : members;
        to.forEach((u) => put(u, { ...t, name: pre + t.name }));
      });
    });

    for (const [uid, all] of Object.entries(mine)) {
      const cfg = { ...NAG_DEFAULT, ...((nagCfg || {})[uid] || {}) };
      if (!cfg.am) continue;
      const tz = (await userTz(uid)) || TZ;
      const { date } = ilDateHm(now, tz);
      if (cfg.amAt === date) continue;
      if (restDay(now, tz, cfg.amShabbat)) continue;   // שישי-שבת: יום מנוחה, אלא אם ביקש אחרת
      const at = ilTime(date, cfg.amTime || '08:00', tz);
      if (!(now >= at && now - at < AM_WINDOW_MS)) continue;
      await db.ref(`todoNag/${uid}/amAt`).set(date); // קודם מסמנים – כדי שתקלה בשליחה לא תייצר כפילות

      const open = all.filter((t) => !t.done);
      const today = open.filter((t) => t.date === date).sort(byUrgency);
      const late = open.filter((t) => t.date < date).sort((a, b) => String(a.date).localeCompare(String(b.date)) || byUrgency(a, b));
      if (!today.length && !late.length) continue;
      // אתמול נסגר הכול: היו משימות ליום אתמול וכולן בוצעו (רגע אמיתי, ולכן לא נשחק)
      const yest = new Date(Date.parse(date + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10);
      const yTasks = all.filter((t) => t.date === yest);
      const cleared = yTasks.length > 0 && yTasks.every((t) => t.done);

      const items = late.concat(today);                       // מה שבאיחור קודם - זה מה שהעין קולטת ראשון
      const names = items.slice(0, 3).map((t) => U(String(t.name || '').slice(0, 60))).join(' · ');
      const extra = items.length - Math.min(3, items.length);
      const core = cleared ? 'אתמול סגרת הכול 👏'
        : today.length > 1 ? today.length + ' משימות'
        : today.length === 1 ? 'אחת ודי'
        : late.length + (late.length === 1 ? ' משימה באיחור' : ' משימות באיחור');
      const body = names + (extra > 0 ? ' ועוד ' + extra : '')
        + (today.length && late.length ? ' · ' + late.length + ' מהימים הקודמים' : '');
      await sendToUser(uid, 'תכל׳סת היום · ' + core, body, 'morning-' + date);
    }
  }

  // ---------- החזרת מי שנעלם ----------
  // במקום להתקשר לאנשים: הודעה אחת, אוטומטית, למי שלא נכנס הרבה זמן - עם המשימות שלו עצמו.
  // שמרני בכוונה: רק למי שאישר התראות, לכל היותר פעמיים בחיים, עם 30 יום בין הודעה להודעה,
  // ומכסה יומית כדי שלא ייצא דיוור. בעל העסק יכול לכבות את זה או לשלוח ידנית מהפאנל.
  //   todoCfg/winback = { on, days, max, gap, ranAt }   todoWinback/<uid> = { at, n, by }
  const WB_DEFAULT = { on: false, days: 10, max: 2, gap: 30, perRun: 25, hour: '10:00', shabbat: false };  // כבוי כברירת מחדל - נדלק רק מהפאנל
  // יום בשבוע אצל המשתמש (לא אצלנו) - כדי לא לשלוח בשישי-שבת למי שחי לפי זה
  const hourPlus1 = (h) => String(Number(String(h).slice(0, 2)) + 1).padStart(2, '0') + String(h).slice(2);
  const wbCfg = async () => ({ ...WB_DEFAULT, ...((await db.ref('todoCfg/winback').once('value')).val() || {}) });

  // כמה משימות פתוחות יש למשתמש, ושמות הראשונות (לשורה בהודעה)
  function wbOpenTasks(uid, owner, users, shared) {
    const out = [];
    const take = (t, pre) => { if (t && !t.done) out.push((pre || '') + String(t.name || '')); };
    if (uid === 'staff-tasks') Object.values(owner || {}).forEach((t) => take(t));
    Object.values(((users || {})[uid] || {}).tasks || {}).forEach((t) => take(t));
    Object.values(shared || {}).forEach((l) => {
      if (!l || !l.tasks || !(l.members || {})[uid]) return;
      Object.values(l.tasks).forEach((t) => { if (!t.who || !t.who.uid || t.who.uid === uid) take(t, '[' + (l.name || 'משותף') + '] '); });
    });
    return out;
  }
  function wbCompose(uid, owner, users, shared) {
    const open = wbOpenTasks(uid, owner, users, shared);
    return {
      open: open.length,
      title: open.length ? 'תכל׳ס · ' + open.length + (open.length === 1 ? ' משימה מחכה לך' : ' משימות מחכות לך') : 'תכל׳ס מחכה לך',
      body: open.length
        ? open.slice(0, 2).map((n) => U(n.slice(0, 60))).join(' · ') + (open.length > 2 ? ' ועוד ' + (open.length - 2) : '')
        : 'לוחצים על המיקרופון, אומרים משפט אחד – והמשימה נרשמת',
    };
  }
  async function wbSend(uid, owner, users, shared, by) {
    const { title, body } = wbCompose(uid, owner, users, shared);
    const sent = await sendToUser(uid, title, body, 'winback');
    if (sent) {
      const prev = (await db.ref('todoWinback/' + uid).once('value')).val() || {};
      await db.ref('todoWinback/' + uid).set({ at: Date.now(), n: (Number(prev.n) || 0) + 1, by: by || 'auto' });
    }
    return sent;
  }
  // הסריקה רצה פעם בשעה, והשליחה לכל אדם נעשית לפי השעה *אצלו*: מי שנמצא בחו"ל
  // יקבל ב-10:00 המקומיות שלו ולא באמצע הלילה. שישי-שבת מדלגים (אפשר לשנות בהגדרות).
  async function winback(now, owner, users, shared, blocked) {
    const cfg = await wbCfg();
    if (!cfg.on) return;
    const { date, hm } = ilDateHm(now, TZ);
    const slot = date + 'T' + hm.slice(0, 2);
    if (cfg.ranAt === slot) return;
    await db.ref('todoCfg/winback/ranAt').set(slot); // פעם בשעה, גם אם משהו ייפול באמצע

    // פעם בשבוע בלבד, ביום שנבחר מראש לאותו שבוע ומתחלף משבוע לשבוע
    const dow = ilDow(now, TZ);
    const wk = weekKey(date, dow);
    let plan = cfg.plan && cfg.plan.week === wk ? cfg.plan : null;
    if (!plan) {
      const day = pickDay(dow, (cfg.plan || {}).day);
      if (day === null) return;                       // כבר שישי/שבת - השבוע הבא
      plan = { week: wk, day };
      await db.ref('todoCfg/winback/plan').set(plan);
    }
    if (dow !== plan.day) return;                     // היום לא יום השליחה
    const [stats, wb] = await Promise.all([
      db.ref('todoStats/users').once('value').then((s) => s.val() || {}),
      db.ref('todoWinback').once('value').then((s) => s.val() || {}),
    ]);
    const from = cfg.hour || '10:00', to = hourPlus1(from);
    const cand = new Set(Object.keys(users || {}));
    Object.values(shared || {}).forEach((l) => Object.keys((l && l.members) || {}).forEach((u) => cand.add(u)));
    let n = 0;
    for (const uid of cand) {
      if (n >= cfg.perRun) break;
      if (!SAFE.test(uid) || uid === 'staff-tasks' || blocked.has(uid)) continue;
      const last = Number((stats[uid] || {}).last) || 0;
      if (!last || now - last < cfg.days * 864e5) continue;                 // עדיין נכנס
      const w = wb[uid] || {};
      if ((Number(w.n) || 0) >= cfg.max) continue;                          // כבר קיבל מספיק
      if (w.at && now - w.at < cfg.gap * 864e5) continue;                   // לא יותר מדי קרוב
      const utz = (await userTz(uid)) || TZ;
      const uhm = ilDateHm(now, utz).hm;
      if (uhm < from || uhm >= to) continue;                                // אצלו עדיין לא השעה
      if (restDay(now, utz, cfg.shabbat)) continue;
      if (await wbSend(uid, owner, users, shared, 'auto')) n++;
    }
    if (n) console.log('winback: נשלחו ' + n + ' תזכורות');
  }
  // שליחה ידנית מהפאנל (בעל העסק, מהטבלה "שווה הודעה")
  app.post('/tasks/winback/send', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!require('./tasksAdmin').isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק' });
      const uid = String((req.body || {}).uid || '');
      if (!SAFE.test(uid)) return res.status(400).json({ error: 'משתמש לא תקין' });
      const [owner, users, shared] = await Promise.all([
        db.ref('todo/tasks').once('value').then((s) => s.val() || {}),
        db.ref('todo/users').once('value').then((s) => s.val() || {}),
        db.ref('todo/shared').once('value').then((s) => s.val() || {}),
      ]);
      // תצוגה מקדימה: מראים בדיוק מה יישלח, ובאיזו שעה זה אצלו - בלי לשלוח כלום
      if ((req.body || {}).preview) {
        const tz = (await userTz(uid)) || TZ;
        const { hm } = ilDateHm(Date.now(), tz);
        const h = Number(hm.slice(0, 2));
        const msg = wbCompose(uid, owner, users, shared);
        const lang = await userLang(uid);
        return res.json({ ok: true, preview: { title: tr(lang, msg.title), body: tr(lang, msg.body), open: msg.open, hm, night: h >= 22 || h < 7, rest: restDay(Date.now(), tz, false) } });
      }
      const sent = await wbSend(uid, owner, users, shared, 'manual');
      if (sent) require('./tasksAdminApi').adminLog('winback.send', uid, null, 'תזכורת ידנית');
      res.json({ ok: !!sent, sent, error: sent ? undefined : 'אין לו התראות מופעלות' });
    } catch (err) {
      console.error('POST /tasks/winback/send error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });
  // הגדרות: הפעלה/כיבוי ואחרי כמה ימים
  app.post('/tasks/winback/cfg', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!require('./tasksAdmin').isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק' });
      const b = req.body || {};
      const upd = {};
      if (b.on !== undefined) upd.on = !!b.on;
      if ([7, 10, 14, 21, 30].includes(Number(b.days))) upd.days = Number(b.days);
      if (b.shabbat !== undefined) upd.shabbat = !!b.shabbat;
      if (Object.keys(upd).length) {
        await db.ref('todoCfg/winback').update(upd);
        require('./tasksAdminApi').adminLog('winback.cfg', null, null, Object.entries(upd).map(([k, v]) => k + '=' + v).join(', '));
      }
      res.json({ ok: true, ...(await wbCfg()) });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      const nagCfg = (await db.ref('todoNag').once('value')).val() || {};
      const owner = (await db.ref('todo/tasks').once('value')).val();
      await checkUser('staff-tasks', 'todo/tasks', owner, now, '', nagCfg);
      // משתמש נעול / שהתקופה שלו נגמרה - לא מקבל תזכורות
      const blocked = await require('./tasksAccess').blockedSet(db).catch(() => new Set());
      const users = (await db.ref('todo/users').once('value')).val() || {};
      for (const [uid, u] of Object.entries(users)) {
        if (SAFE.test(uid) && u && u.tasks && !blocked.has(uid)) await checkUser(uid, `todo/users/${uid}/tasks`, u.tasks, now, '', nagCfg);
      }
      const shared = (await db.ref('todo/shared').once('value')).val() || {};
      for (const [listId, l] of Object.entries(shared)) {
        if (!SAFE.test(listId) || !l || !l.tasks) continue;
        const members = Object.keys(l.members || {}).filter((m) => SAFE.test(m) && !blocked.has(m));
        if (members.length) await checkUser(members, `todo/shared/${listId}/tasks`, l.tasks, now, '[' + (l.name || 'משותף') + '] ', nagCfg);
      }
      await morningDigest(now, owner, users, shared, blocked, nagCfg).catch((e) => console.error('morning digest:', e.message));
      await winback(now, owner, users, shared, blocked).catch((e) => console.error('winback:', e.message));
      // מדידת גודל - כמה נתונים נקראים בכל בדיקה (כל דקה) וכמה משתמשים יש. tasksHealth מתריע כשמתקרבים למכסת Firebase
      health.readBytes = JSON.stringify(nagCfg).length + JSON.stringify(owner || {}).length + JSON.stringify(users).length + JSON.stringify(shared).length;
      health.userCount = Object.keys(users).length;
      health.lastOkAt = Date.now(); health.consecutiveErr = 0;
    } catch (err) {
      console.error('task reminders tick error:', err.message);
      health.consecutiveErr++; health.lastError = String(err.message || err).slice(0, 200);
    } finally {
      running = false;
      health.lastTickAt = Date.now();
    }
  }
  setInterval(tick, 60 * 1000);
  setTimeout(tick, 5000);
  console.log('⏰ תזכורות משימות פעילות');
}

module.exports = { register, ilTime, validTz, restDay, pickDay, weekKey, health };
