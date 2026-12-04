/**
 * נתיבי פאנל הניהול (tachlesapps.com/admin)
 *   כל נתיב כאן מוגן ב-isAdmin: אימות טוקן גוגל של בעל העסק + הרשאת gadmin.
 *   אין שום הסתמכות על ערך שמגיע מהדפדפן.
 *
 *   POST /tasks/admin/user          { uid }            -> כרטיס משתמש מלא
 *   POST /tasks/admin/user/delete   { uid, confirm }   -> מחיקה מלאה (confirm חייב להיות ה-uid)
 *   POST /tasks/admin/log           { limit?, q?, action?, uid?, from?, to? } -> יומן פעולות
 *
 *   יומן פעולות: todoAdminLog/<id> = { at, action, uid, name, detail }
 *   נכתב רק מהשרת. נשמרות LOG_KEEP הרשומות האחרונות.
 */
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;
const LOG_KEEP = 500;
const OWNER = 'staff-tasks';

// כל העצים שמוחזקים לפי משתמש. מחיקה חייבת לעבור על כולם, אחרת נשארות שאריות.
const USER_TREES = [
  'todo/users', 'todoAccess/users', 'todoStats/users', 'todoPushTokens', 'todoNag', 'todoPrefs',
  'todoGcal', 'todoGcalEv', 'todoGcalEvFail', 'todoTickets', 'todoDiag', 'todoWinback',
  'todoConsent', 'todoConsentLog', 'todoGuests', 'todoUserOrg',
];

let dbRef = null;
// רישום פעולת ניהול. נכשל בשקט כדי שתקלה ביומן לא תפיל פעולה אמיתית.
async function adminLog(action, uid, name, detail) {
  if (!dbRef) return;
  try {
    await dbRef.ref('todoAdminLog').push({
      at: Date.now(), action: String(action || '').slice(0, 40),
      uid: uid ? String(uid).slice(0, 128) : null,
      name: name ? String(name).slice(0, 120) : null,
      detail: detail == null ? null : String(detail).slice(0, 300),
    });
  } catch (err) { console.error('adminLog:', err.message); }
}

function register(app, admin, db, express) {
  const { isAdmin } = require('./tasksAdmin');
  dbRef = db;

  async function authAdmin(req) {
    const h = req.headers.authorization || '';
    const d = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    return isAdmin(d) ? d : null;
  }

  // ── כרטיס משתמש מלא ──
  app.post('/tasks/admin/user', express.json(), async (req, res) => {
    try {
      if (!(await authAdmin(req))) return res.status(401).json({ error: 'רק לבעל העסק' });
      const uid = String((req.body || {}).uid || '');
      if (!SAFE.test(uid)) return res.status(400).json({ error: 'משתמש לא תקין' });

      const get = (p) => db.ref(p).once('value').then((s) => s.val());
      const [acc, stat, tasks, push, prefs, gcal, tickets, diag, wb, consent, shared, au] = await Promise.all([
        get('todoAccess/users/' + uid), get('todoStats/users/' + uid), get('todo/users/' + uid + '/tasks'),
        get('todoPushTokens/' + uid), get('todoPrefs/' + uid), get('todoGcal/' + uid),
        get('todoTickets/' + uid), get('todoDiag/' + uid), get('todoWinback/' + uid),
        get('todoConsent/' + uid), get('todo/shared'),
        admin.auth().getUser(uid).catch(() => null),
      ]);

      const t = Object.values(tasks || {});
      const done = t.filter((x) => x && x.done).length;
      const devices = Object.entries(push || {}).map(([id, v]) => ({
        id: id.slice(0, 12), platform: (v && v.platform) || '', at: (v && v.at) || null, standalone: !!(v && v.standalone),
      }));
      const lists = Object.entries(shared || {})
        .filter(([, l]) => l && l.members && l.members[uid])
        .map(([id, l]) => ({ id, name: l.name || '', members: Object.keys(l.members || {}).length, owner: l.owner === uid }));
      const tk = Object.values(tickets || {});

      // בעיות בחשבון - מה שבאמת מונע ממנו להשתמש
      const issues = [];
      if (acc && acc.locked) issues.push('החשבון חסום');
      if (acc && acc.pending) issues.push('ממתין לאישור גישה');
      if (!devices.length) issues.push('לא אישר התראות באף מכשיר');
      if (!t.length) issues.push('לא יצר אף משימה');
      if (diag && (diag.items || []).length) issues.push('דיווח תקלה: ' + (diag.items || []).join(' · '));
      if (tk.some((x) => x && x.status !== 'closed')) issues.push('יש לו פנייה פתוחה');

      res.json({
        ok: true,
        uid,
        auth: au ? { email: au.email || '', name: au.displayName || '', created: Date.parse(au.metadata.creationTime) || null,
          lastSignIn: Date.parse(au.metadata.lastSignInTime) || null, providers: (au.providerData || []).map((p) => p.providerId), disabled: !!au.disabled } : null,
        access: acc || null,
        stats: stat || null,
        tasks: { total: t.length, open: t.length - done, done, voice: t.filter((x) => x && x.src === 'voice').length },
        devices, lists, consent: consent || null,
        gcal: !!(gcal && gcal.refresh), gcalEmail: (gcal && gcal.email) || '',
        lang: (prefs && prefs.lang) || '', tz: (prefs && prefs.tz) || '',
        tickets: tk.length, ticketsOpen: tk.filter((x) => x && x.status !== 'closed').length,
        diag: diag || null, winback: wb || null, issues,
      });
    } catch (err) {
      console.error('admin/user:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── מחיקת משתמש ──
  // פעולה בלתי הפיכה. דורשת שדה confirm שזהה ל-uid, כדי שלא תקרה בטעות.
  app.post('/tasks/admin/user/delete', express.json(), async (req, res) => {
    try {
      if (!(await authAdmin(req))) return res.status(401).json({ error: 'רק לבעל העסק' });
      const b = req.body || {};
      const uid = String(b.uid || '');
      if (!SAFE.test(uid)) return res.status(400).json({ error: 'משתמש לא תקין' });
      if (uid === OWNER) return res.status(400).json({ error: 'אי אפשר למחוק את חשבון הניהול' });
      if (String(b.confirm || '') !== uid) return res.status(400).json({ error: 'אישור חסר' });

      const acc = (await db.ref('todoAccess/users/' + uid).once('value')).val() || {};
      const name = acc.name || acc.email || uid;

      // 1. כל העצים לפי משתמש
      for (const tree of USER_TREES) await db.ref(tree + '/' + uid).remove().catch(() => 0);
      // 2. הסרה מרשימות משותפות (חברות בלבד - המשימות של האחרים נשארות)
      const shared = (await db.ref('todo/shared').once('value')).val() || {};
      for (const [id, l] of Object.entries(shared)) {
        if (l && l.members && l.members[uid]) await db.ref('todo/shared/' + id + '/members/' + uid).remove().catch(() => 0);
      }
      // 3. ימי הפעילות שלו בסטטיסטיקה
      const daily = (await db.ref('todoStats/daily').once('value')).val() || {};
      for (const [day, d] of Object.entries(daily)) {
        if (d && d.active && d.active[uid]) await db.ref('todoStats/daily/' + day + '/active/' + uid).remove().catch(() => 0);
        if (d && d.tasksBy && d.tasksBy[uid]) await db.ref('todoStats/daily/' + day + '/tasksBy/' + uid).remove().catch(() => 0);
      }
      // 4. חשבון ההתחברות עצמו
      // הנתונים כבר נמחקו; גם אם חשבון ההתחברות לא נמצא, לא מחזירים שגיאה
      let authDeleted = true;
      try { await admin.auth().deleteUser(uid); } catch (e) { authDeleted = false; }

      await adminLog('user.delete', uid, name, authDeleted ? 'נמחק במלואו' : 'נתונים נמחקו, חשבון ההתחברות לא נמצא');
      try { require('./tasksAccess').accInvalidate && require('./tasksAccess').accInvalidate(); } catch (e) { /* אין - לא נורא */ }
      res.json({ ok: true, authDeleted });
    } catch (err) {
      console.error('admin/user/delete:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── יומן פעולות: חיפוש וסינון ──
  app.post('/tasks/admin/log', express.json(), async (req, res) => {
    try {
      if (!(await authAdmin(req))) return res.status(401).json({ error: 'רק לבעל העסק' });
      const b = req.body || {};
      const all = (await db.ref('todoAdminLog').once('value')).val() || {};
      const q = String(b.q || '').trim().toLowerCase();
      const from = Number(b.from) || 0, to = Number(b.to) || 0;
      let rows = Object.entries(all).map(([id, v]) => ({ id, ...v }))
        .filter((r) => (!from || r.at >= from) && (!to || r.at <= to))
        .filter((r) => !b.action || r.action === b.action)
        .filter((r) => !b.uid || r.uid === b.uid)
        .filter((r) => !q || ((r.name || '') + ' ' + (r.detail || '') + ' ' + (r.action || '')).toLowerCase().includes(q))
        .sort((a, c) => c.at - a.at);
      const actions = [...new Set(Object.values(all).map((r) => r && r.action).filter(Boolean))].sort();
      res.json({ ok: true, rows: rows.slice(0, Math.min(500, Number(b.limit) || 200)), total: rows.length, actions });
    } catch (err) {
      console.error('admin/log:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // גיזום היומן פעם ביום, שלא יגדל בלי סוף
  const trim = async () => {
    try {
      const s = await db.ref('todoAdminLog').orderByChild('at').once('value');
      const rows = []; s.forEach((c) => { rows.push(c.key); });
      if (rows.length <= LOG_KEEP) return;
      for (const k of rows.slice(0, rows.length - LOG_KEEP)) await db.ref('todoAdminLog/' + k).remove().catch(() => 0);
    } catch (err) { console.error('log trim:', err.message); }
  };
  const t = setInterval(trim, 24 * 3600e3 + 137000); if (t.unref) t.unref();
}

module.exports = { register, adminLog };
