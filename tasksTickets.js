/**
 * פניות תמיכה בתכל׳ס
 *   לקוח פותח פנייה מתוך האפליקציה, בעל העסק רואה אותה בפאנל הניהול ומשיב, והתשובה
 *   מגיעה ללקוח כהתראה לטלפון. בנוסף האפליקציה מדווחת תקלות אוטומטית (מיקרופון שלא
 *   נפתח, התראות חסומות וכו') כדי שאפשר יהיה לראות מי נתקע בלי שהוא פנה.
 *
 *   הכול עובר דרך השרת ולא ישירות מול Firebase, כך שאין צורך בהרשאות מסד נתונים
 *   בדפדפן, ותוכן המשימות של המשתמש לא נוגע בזה בשום שלב.
 *
 *     todoTickets/<uid>/<id> = { at, status, platform, version, standalone, diag[],
 *                                unreadUser, unreadAdmin, msgs: { <k>: {from, at, text} } }
 *     todoDiag/<uid>         = { at, platform, version, items[] }      (דיווח אוטומטי)
 *
 *   POST /tasks/tickets/open   Bearer { text, diag[] }        -> { ok, id }
 *   POST /tasks/tickets/mine   Bearer                         -> { ok, tickets[] }
 *   POST /tasks/tickets/reply  Bearer { id, text, uid? }      -> { ok }      (uid רק למנהל)
 *   POST /tasks/tickets/seen   Bearer { id }                  -> { ok }
 *   POST /tasks/tickets/close  Bearer { id, uid? }            -> { ok }
 *   POST /tasks/tickets/list   Bearer (מנהל) { all? }         -> { ok, tickets[], diag[] }
 *   POST /tasks/diag           Bearer { items[] }             -> { ok }
 */
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;
const MAX_TEXT = 1000;
const MAX_OPEN = 5; // פניות פתוחות בו-זמנית לכל משתמש
const DIAG_EVERY = 60 * 60e3; // דיווח אוטומטי נשמר לכל היותר פעם בשעה למשתמש

const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max || MAX_TEXT);
const nowId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function register(app, admin, db, express) {
  const { isAdmin } = require('./tasksAdmin');
  const { adminLog } = require('./tasksAdminApi');
  const OWNER_UID = 'staff-tasks';

  async function authUser(req) {
    const h = req.headers.authorization || '';
    const d = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    return d && SAFE.test(d.uid) ? d : null;
  }
  const push = (uid, title, body, tag) => {
    const fn = require('./taskReminders').sendToUser;
    return fn ? fn(uid, title, body, tag || 'support').catch(() => 0) : Promise.resolve(0);
  };
  const who = (d) => clean(d.name || d.email || '', 120);

  // ── לקוח: פתיחת פנייה ──
  app.post('/tasks/tickets/open', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const text = clean((req.body || {}).text);
      if (text.length < 2) return res.status(400).json({ error: 'צריך לכתוב מה הבעיה' });

      const mineRef = db.ref('todoTickets/' + d.uid);
      const mine = (await mineRef.once('value')).val() || {};
      const open = Object.values(mine).filter((t) => t && t.status === 'open').length;
      if (open >= MAX_OPEN) return res.status(429).json({ error: 'יש לך כבר פניות פתוחות. נגיב עליהן קודם.' });

      const b = req.body || {};
      const id = nowId();
      const at = Date.now();
      await mineRef.child(id).set({
        at, status: 'open',
        platform: clean(b.platform, 40), version: clean(b.version, 20), standalone: !!b.standalone,
        diag: Array.isArray(b.diag) ? b.diag.slice(0, 20).map((x) => clean(x, 200)) : [],
        unreadAdmin: true, unreadUser: false,
        msgs: { ['m' + nowId()]: { from: 'user', at, text } },
      });
      push(OWNER_UID, '🛟 פנייה חדשה בתכל׳ס', who(d) + ': ' + text.slice(0, 90), 'ticket-' + id);
      res.json({ ok: true, id });
    } catch (err) {
      console.error('tickets/open:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── לקוח: הפניות שלי ──
  app.post('/tasks/tickets/mine', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const mine = (await db.ref('todoTickets/' + d.uid).once('value')).val() || {};
      const tickets = Object.entries(mine)
        .map(([id, t]) => ({ id, ...t, msgs: Object.values(t.msgs || {}).sort((a, b) => a.at - b.at) }))
        .sort((a, b) => b.at - a.at)
        .slice(0, 10);
      res.json({ ok: true, tickets });
    } catch (err) {
      console.error('tickets/mine:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── תשובה: הלקוח על הפנייה שלו, או המנהל על כל פנייה ──
  app.post('/tasks/tickets/reply', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const b = req.body || {};
      const id = clean(b.id, 40);
      const text = clean(b.text);
      if (!SAFE.test(id) || text.length < 1) return res.status(400).json({ error: 'חסר תוכן' });

      const adminMode = !!(isAdmin(d) && b.uid);
      const uid = adminMode ? clean(b.uid, 128) : d.uid;
      if (!SAFE.test(uid)) return res.status(400).json({ error: 'משתמש לא תקין' });

      const ref = db.ref('todoTickets/' + uid + '/' + id);
      const t = (await ref.once('value')).val();
      if (!t) return res.status(404).json({ error: 'הפנייה לא נמצאה' });

      const at = Date.now();
      await ref.child('msgs').child('m' + nowId()).set({ from: adminMode ? 'admin' : 'user', at, text });
      await ref.update({ status: 'open', unreadUser: adminMode, unreadAdmin: !adminMode });
      if (adminMode) { push(uid, '🛟 תשובה מהתמיכה', text.slice(0, 120), 'ticket-' + id); adminLog('ticket.reply', uid, null, text.slice(0, 120)); }
      else push(OWNER_UID, '🛟 תגובה בפנייה', who(d) + ': ' + text.slice(0, 90), 'ticket-' + id);
      res.json({ ok: true });
    } catch (err) {
      console.error('tickets/reply:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── הלקוח ראה את התשובה ──
  app.post('/tasks/tickets/seen', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const id = clean((req.body || {}).id, 40);
      if (!SAFE.test(id)) return res.status(400).json({ error: 'מזהה לא תקין' });
      await db.ref('todoTickets/' + d.uid + '/' + id + '/unreadUser').set(false);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── סגירת פנייה ──
  app.post('/tasks/tickets/close', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const b = req.body || {};
      const id = clean(b.id, 40);
      const adminMode = !!(isAdmin(d) && b.uid);
      const uid = adminMode ? clean(b.uid, 128) : d.uid;
      if (!SAFE.test(id) || !SAFE.test(uid)) return res.status(400).json({ error: 'מזהה לא תקין' });
      await db.ref('todoTickets/' + uid + '/' + id).update({ status: 'closed', unreadAdmin: false, unreadUser: adminMode });
      if (adminMode) { push(uid, '🛟 הפנייה נסגרה', 'אפשר לפתוח פנייה חדשה בכל רגע', 'ticket-' + id); adminLog('ticket.close', uid, null, null); }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── דיווח תקלה אוטומטי מהאפליקציה ──
  app.post('/tasks/diag', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'לא מחובר' });
      const b = req.body || {};
      const items = Array.isArray(b.items) ? b.items.slice(0, 20).map((x) => clean(x, 200)).filter(Boolean) : [];
      if (!items.length) return res.json({ ok: true, skipped: 'empty' });

      const ref = db.ref('todoDiag/' + d.uid);
      const prev = (await ref.once('value')).val();
      // לא מציפים: שמירה אחת לשעה, אלא אם התקלות עצמן השתנו
      if (prev && Date.now() - (prev.at || 0) < DIAG_EVERY && String(prev.items) === String(items)) {
        return res.json({ ok: true, skipped: 'recent' });
      }
      await ref.set({ at: Date.now(), platform: clean(b.platform, 40), version: clean(b.version, 20), standalone: !!b.standalone, items });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ── מנהל: כל הפניות + תקלות שדווחו אוטומטית ──
  app.post('/tasks/tickets/list', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק (אימות Google)' });

      const [allT, allD, allG, allA, accCfg] = await Promise.all([
        db.ref('todoTickets').once('value').then((s) => s.val() || {}),
        db.ref('todoDiag').once('value').then((s) => s.val() || {}),
        db.ref('todoGcal').once('value').then((s) => s.val() || {}),
        db.ref('todoAccess/users').once('value').then((s) => s.val() || {}),
        db.ref('todoAccess/config').once('value').then((s) => s.val() || {}),
      ]);

      const uids = [...new Set([...Object.keys(allT), ...Object.keys(allD)])].filter((u) => SAFE.test(u));
      const names = {};
      for (let i = 0; i < uids.length; i += 100) {
        const r = await admin.auth().getUsers(uids.slice(i, i + 100).map((uid) => ({ uid }))).catch(() => null);
        ((r && r.users) || []).forEach((u) => { names[u.uid] = { email: u.email || '', name: u.displayName || '' }; });
      }

      const tickets = [];
      for (const [uid, byId] of Object.entries(allT)) {
        for (const [id, t] of Object.entries(byId || {})) {
          const msgs = Object.values(t.msgs || {}).sort((a, b) => a.at - b.at);
          tickets.push({ uid, id, at: t.at || 0, status: t.status || 'open', unreadAdmin: !!t.unreadAdmin,
            platform: t.platform || '', version: t.version || '', standalone: !!t.standalone,
            diag: t.diag || [], msgs, ...(names[uid] || {}) });
        }
      }
      // פניות שממתינות לתשובה קודם, ואז לפי זמן
      tickets.sort((a, b) => (b.unreadAdmin ? 1 : 0) - (a.unreadAdmin ? 1 : 0) || b.at - a.at);

      // התקלות האוטומטיות הן צילום מצב מהפעם האחרונה שהמשתמש פתח את האפליקציה,
      // והן לא התעדכנו מעולם. לכן בעל העסק ראה תקלות שכבר טופלו - למשל יומן שחובר
      // מאז. כאן בודקים כל פריט מול המצב הנוכחי בשרת ומשמיטים את מה שכבר לא נכון.
      const freeMode = accCfg.freeMode !== false;
      const solved = (uid, item) => {
        const s = String(item || '');
        if (/\b(null|undefined|NaN)\b/.test(s)) return true;             // שארית באג - חסר משמעות למשתמש
        if (s.includes('בלי אירועים ביומן')) {
          const g = allG[uid];
          return !g || !g.refresh || !!g.events;                          // התנתק, או שהאירועים כבר דולקים
        }
        if (s.includes('הגישה עומדת להסתיים')) {
          if (freeMode) return true;                                      // בתקופת ההרצה אף אחד לא ננעל
          const a = allA[uid];
          if (!a || a.until == null) return true;
          return Math.ceil((a.until - Date.now()) / 864e5) > 3;
        }
        return false;
      };
      const diag = Object.entries(allD)
        .map(([uid, v]) => ({ uid, ...v, items: (v.items || []).filter((i) => !solved(uid, i)), ...(names[uid] || {}) }))
        .filter((x) => x.items.length)
        .sort((a, b) => (b.at || 0) - (a.at || 0))
        .slice(0, 40);

      res.json({ ok: true, tickets: tickets.slice(0, 100), diag });
    } catch (err) {
      console.error('tickets/list:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });
}

module.exports = { register };
