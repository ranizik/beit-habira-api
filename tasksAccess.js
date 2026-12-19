/**
 * מנויים / נעילת משתמשים באפליקציית המשימות (תכל׳ס)
 *   POST /tasks/access/me                      - כל משתמש: האם מותר לו להשתמש (משתמש חדש מקבל תקופת ניסיון)
 *   POST /tasks/access/list                    - בעל העסק: כל המשתמשים + מצב המנוי
 *   POST /tasks/access/set   { uid, action }   - בעל העסק: lock | approve{days?} | kind{kind} | price{price|null} | extra{extra} | year | extend{days} | until{until} | month | forever | trial7
 *   POST /tasks/access/config { trialDays, price, priceBusiness, contact } - בעל העסק: הגדרות
 * נשמר ב-Firebase (נגיש רק לשרת):
 *   todoAccess/users/<uid> = { name, email, kind: business|private, customPrice, extraMembers, start, until, locked, plan: trial|paid|year|free, warned, ended }
 *   todoAccess/config      = { trialDays, price, priceBusiness, membersPrivate, membersBusiness, extraPricePrivate, extraPriceBusiness, contact }
 * תזכורות (בדיקה כל 10 דקות):
 *   יום לפני סוף התקופה  -> הודעה לבעל העסק + למשתמש
 *   כשהתקופה נגמרת       -> הודעה לבעל העסק ("ננעל/ה - לחדש?")
 */
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;
const OWNER = 'staff-tasks';
const { isAdmin, ADMIN_EMAILS: OWNER_EMAILS } = require('./tasksAdmin'); // החשבון של בעל העסק ב-Google - אף פעם לא ננעל
const DAY = 864e5;
// freeMode = תקופת הרצה: כל מי שאושר משתמש בחינם בלי הגבלת זמן (אין נעילה אוטומטית ואין תזכורות סוף תקופה)
// מסלולים: פרטי / עסקי - מחיר חודשי, כמה משתתפים ברשימה משותפת כלולים, ומחיר לכל משתתף נוסף
// approval=false: כל נרשם נכנס ישר לתקופת ניסיון, בלי להמתין לאישור ידני.
// אפשר להדליק בחזרה ב-/admin ← הגדרות ← "אישור ידני למשתמש חדש".
const DEF_CONFIG = { trialDays: 30, price: 20, priceBusiness: 40, membersPrivate: 5, membersBusiness: 12, extraPricePrivate: 5, extraPriceBusiness: 5, contact: '', approval: false, freeMode: true, payEnabled: false, payUrl: '', payUrlBusiness: '' };
// משתמשים שנרשמו לפני שהופעל 'אישור ידני' - מקבלים ניסיון רגיל ולא נחסמים
const APPROVAL_SINCE = Date.parse('2026-10-27T16:30:00Z');

// מחיר ומכסת משתתפים של לקוח לפי המסלול שלו (פרטי כברירת מחדל), תוספת משתתפים ומחיר קבוע אם נקבע
function planOf(a, cfg) {
  const biz = a && a.kind === 'business';
  const extra = Math.max(0, Math.round(Number(a && a.extraMembers) || 0));
  const base = Number(biz ? (cfg.priceBusiness ?? cfg.price) : cfg.price) || 0;
  const extraPrice = Number(biz ? cfg.extraPriceBusiness : cfg.extraPricePrivate) || 0;
  const auto = base + extra * extraPrice;
  const custom = a && a.customPrice != null && a.customPrice !== '' ? Number(a.customPrice) : null;
  return { limit: (Number(biz ? cfg.membersBusiness : cfg.membersPrivate) || 0) + extra, extraMembers: extra, autoPrice: auto, customPrice: custom, price: custom != null ? custom : auto };
}

function register(app, admin, db, express) {
  const { adminLog } = require('./tasksAdminApi');
  async function authUser(req) {
    const h = req.headers.authorization || '';
    const d = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    return d && SAFE.test(d.uid) ? d : null;
  }
  const getConfig = async () => ({ ...DEF_CONFIG, ...((await db.ref('todoAccess/config').once('value')).val() || {}) });
  const push = (uid, title, body) => {
    const fn = require('./taskReminders').sendToUser;
    return fn ? fn(uid, title, body, 'access').catch(() => 0) : Promise.resolve(0);
  };
  const allowedNow = (a, now, cfg) => !!a && !a.pending && !a.locked && ((cfg && cfg.freeMode) || a.until == null || a.until > now);

  // ── כיבוי האישור הידני, פעם אחת ──
  // שינוי ברירת המחדל לבדה לא מספיק: אם הערך כבר נשמר כ-true הוא גובר עליה.
  // רץ פעם אחת, מסמן את עצמו, ומשחרר גם את מי שתקוע כרגע בהמתנה - אחרת
  // אנשים שנרשמו אתמול היו נשארים נעולים לנצח בלי שאף אחד יאשר אותם.
  (async function dropApprovalOnce() {
    try {
      const mark = db.ref('todoAccess/migrations/noApproval');
      if ((await mark.once('value')).val()) return;
      await db.ref('todoAccess/config/approval').set(false);
      const users = (await db.ref('todoAccess/users').once('value')).val() || {};
      const cfg = await getConfig(), now = Date.now();
      const freed = [];
      for (const [uid, a] of Object.entries(users)) {
        if (!a || !a.pending || a.locked) continue;
        await db.ref(`todoAccess/users/${uid}`).update({ pending: null, askedAt: null, plan: a.plan || 'trial',
          start: a.start || now, until: a.until || now + (Number(cfg.trialDays) || 30) * DAY });
        freed.push(uid);
        await push(uid, '✅ אפשר להתחיל', 'הגישה שלך לתכל׳ס נפתחה. בוא נתחיל 🙂').catch(() => 0);
      }
      await mark.set({ at: now, freed: freed.length });
      accInvalidate();
      adminLog('access.config', null, null, 'approval=false (אוטומטי) · שוחררו ' + freed.length + ' שהמתינו');
      console.log('[access] approval disabled, released', freed.length, 'pending users');
    } catch (e) { console.error('[access] dropApprovalOnce failed:', e.message); }
  })();
  // הסרטון מבטיח "חודש ראשון חינם", אבל trialDays עמד על 14. מיישרים ל-30,
  // ומאפסים את השעון של מי שכבר רשום מיום ההרצה - לא רטרואקטיבית, כדי
  // שאיש לא יגלה שהניסיון שלו כבר "נגמר". אף אחד לא ננעל: freeMode עדיין פעיל.
  (async function trial30Once() {
    try {
      const mark = db.ref('todoAccess/migrations/trial30');
      if ((await mark.once('value')).val()) return;
      await db.ref('todoAccess/config/trialDays').set(30);
      const users = (await db.ref('todoAccess/users').once('value')).val() || {};
      const now = Date.now();
      let reset = 0;
      for (const [uid, a] of Object.entries(users)) {
        // רק ניסיון פעיל. מי ששילם, קיבל חינם לתמיד, נעול או ממתין - לא נוגעים
        if (!a || a.locked || a.pending) continue;
        if ((a.plan || 'trial') !== 'trial' || a.until == null) continue;
        await db.ref(`todoAccess/users/${uid}`).update({ start: now, until: now + 30 * DAY, warned: null, ended: null });
        reset++;
      }
      await mark.set({ at: now, reset });
      accInvalidate();
      adminLog('access.config', null, null, 'trialDays=30 (אוטומטי) · אופס השעון ל-' + reset + ' משתמשים');
      console.log('[access] trialDays=30, reset', reset, 'trial clocks');
    } catch (e) { console.error('[access] trial30Once failed:', e.message); }
  })();
  const pub = (a, cfg, now) => ({
    allowed: allowedNow(a, now, cfg), freeMode: !!cfg.freeMode,
    locked: !!a.locked, pending: !!a.pending, plan: a.plan || 'trial', until: a.until == null ? null : a.until,
    daysLeft: (a.until == null || cfg.freeMode) ? null : Math.max(0, Math.ceil((a.until - now) / DAY)),
    kind: a.kind || '', ...planOf(a, cfg), contact: cfg.contact,
    // תשלום בתוך האפליקציה – כבוי עד שמפעילים בניהול (דף תשלום של חברת הסליקה)
    payUrl: cfg.payEnabled ? (String((a.kind === 'business' && cfg.payUrlBusiness) || cfg.payUrl || '') || undefined) : undefined,
    orgReq: a.pending && a.orgReq && a.orgReq.name ? String(a.orgReq.name) : undefined,
  });
  // "<listId>.<invite>" - תקף רק אם הרשימה קיימת וקוד ההזמנה מדויק. אותה בדיקה
  // בדיוק שעושה נקודת ההצטרפות עצמה, כדי ששני המסלולים לא יוכלו להיפרד.
  async function validInvite(p) {
    const [listId, invite] = String(p || '').split('.');
    if (!listId || !invite || !SAFE.test(listId)) return false;
    const l = (await db.ref(`todo/shared/${listId}`).once('value')).val();
    return !!(l && l.invite && String(l.invite) === String(invite));
  }
  async function openTrial(ref, cfg, now, info, extra) {
    const a = { start: now, until: now + (Number(cfg.trialDays) || 30) * DAY, locked: false, plan: 'trial',
      name: (info && info.name) || '', email: (info && info.email) || '', ...(extra || {}) };
    await ref.set(a);
    return a;
  }

  async function ensure(uid, info, created) {
    const ref = db.ref(`todoAccess/users/${uid}`);
    let a = (await ref.once('value')).val();
    if (!a) {
      const cfg = await getConfig();
      const now = Date.now();
      if (created === undefined) created = await admin.auth().getUser(uid).then((u) => Date.parse(u.metadata.creationTime) || 0).catch(() => 0);
      const isNew = created >= APPROVAL_SINCE;
      // מי שהגיע עם קישור הזמנה תקף לרשימה קיימת לא נכנס כלל למצב המתנה:
      // משתמש קיים כבר ערב עליו, וזה האישור. בלי הבדיקה כאן נוצרה בקשת אישור
      // מיותרת לבעל העסק רגע לפני שהמוזמן נכנס ממילא.
      if (cfg.approval && isNew && (await validInvite(info && info.join))) return (await openTrial(ref, cfg, now, info, { viaInvite: now }));
      if (cfg.approval && isNew) {
        // משתמש חדש - ממתין לאישור של בעל העסק
        a = { start: now, until: null, locked: false, pending: true, plan: 'trial', name: info.name || '', email: info.email || '', askedAt: now };
        await ref.set(a);
        await push(OWNER, '🙋 בקשת הצטרפות לתכל׳ס', (info.name || info.email || 'משתמש חדש') + (info.email && info.name ? ' (' + info.email + ')' : '') + ' – לאשר? 📊 ← משתמשים');
        return a;
      }
      a = { start: now, until: now + cfg.trialDays * DAY, locked: false, plan: 'trial', name: info.name || '', email: info.email || '' };
      await ref.set(a);
    } else if (info && ((info.name && info.name !== a.name) || (info.email && info.email !== a.email))) {
      await ref.update({ name: info.name || a.name || '', email: info.email || a.email || '' });
    }
    return a;
  }

  app.post('/tasks/access/me', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      if (d.uid === OWNER || (d.email_verified && OWNER_EMAILS.includes(String(d.email || '').toLowerCase()))) return res.json({ ok: true, allowed: true, owner: true });
      const a = await ensure(d.uid, { name: d.name || '', email: d.email || '', join: (req.body || {}).join || '' });
      // chat: האם לחשבון הזה פתוח הצ'אט הפרטי. הכפתור באפליקציה נשען על זה,
      // אבל ההרשאה האמיתית נבדקת שוב בכל קריאה ל-/tasks/chat/*.
      const chat = await require('./tasksChat').inPair(d.uid).catch(() => false);
      res.json({ ok: true, ...pub(a, await getConfig(), Date.now()), chat });
    } catch (err) {
      console.error('POST /tasks/access/me error:', err.message);
      res.status(200).json({ ok: false, allowed: true }); // תקלה בשרת לא נועלת משתמשים
    }
  });

  // רשימת המשתמשים קוראת את כל עץ המשימות ואת כל חשבונות Google - שניות.
  // לכן: מגישים תמיד מהמטמון ומרעננים ברקע, בדיוק כמו סיכום הניהול.
  let accCache = null, accCachedAt = 0, accBusy = null;
  const ACC_FRESH = 60e3;
  function accRefresh() {
    if (!accBusy) {
      accBusy = computeAccessList()
        .then((d) => { accCache = d; accCachedAt = Date.now(); return d; })
        .finally(() => { accBusy = null; });
    }
    return accBusy;
  }
  function accInvalidate() { accCache = null; accCachedAt = 0; }
  try { const w = setTimeout(() => accRefresh().catch(() => {}), 7000); if (w.unref) w.unref(); } catch (e) {}
  try {
    // 6 דקות (ולא 5) - כדי לא להתנגש בטיימר של בדיקת הבריאות
    const iv = setInterval(() => { if (Date.now() - accCachedAt > 5 * 60e3) accRefresh().catch(() => {}); }, 6 * 60e3);
    if (iv.unref) iv.unref();
  } catch (e) {}

  async function computeAccessList() {
      const [acc, todo, stats, consent] = await Promise.all(['todoAccess/users', 'todo', 'todoStats/users', 'todoConsent'].map((p) => db.ref(p).once('value').then((s) => s.val() || {})));
      const uids = new Set([...Object.keys(acc), ...Object.keys(todo.users || {}), ...Object.keys(stats)].filter((u) => u !== OWNER && SAFE.test(u)));
      const authInfo = {};
      const list = [...uids];
      for (let i = 0; i < list.length; i += 100) {
        const r = await admin.auth().getUsers(list.slice(i, i + 100).map((uid) => ({ uid })));
        r.users.forEach((u) => { authInfo[u.uid] = { name: u.displayName || '', email: u.email || '', created: Date.parse(u.metadata.creationTime) || null }; });
      }
      const cfg = await getConfig();
      const now = Date.now();
      const users = [];
      for (const uid of list) {
        const info = authInfo[uid] || {};
        if (OWNER_EMAILS.includes(String(info.email || '').toLowerCase())) continue;
        const a = acc[uid] || await ensure(uid, info, info.created || 0);
        const tasks = Object.values(((todo.users || {})[uid] || {}).tasks || {}).filter(Boolean);
        const ownLists = Object.values(todo.shared || {}).filter((l) => l && l.owner === uid);
        const maxMembers = ownLists.reduce((m, l) => Math.max(m, Object.keys(l.members || {}).length), 0);
        users.push({
          uid, name: a.name || info.name || '', email: a.email || info.email || '', kind: a.kind || '', guest: !(a.email || info.email), // אורח = נרשם בלי Google
          joined: info.created || a.start || null, last: (stats[uid] || {}).last || null, opens: (stats[uid] || {}).opens || 0,
          tasks: tasks.length, open: tasks.filter((t) => !t.done).length, lists: ownLists.length, maxMembers,
          consent: consent[uid] ? { at: consent[uid].at || null, termsV: consent[uid].termsV || '', privacyV: consent[uid].privacyV || '', marketing: !!consent[uid].marketing } : null,
          ...pub(a, cfg, now),
        });
      }
      const rank = (u) => (u.pending ? 0 : u.allowed ? 2 : 1);
      users.sort((x, y) => rank(x) - rank(y) || (x.until || Infinity) - (y.until || Infinity));
      return { ok: true, config: cfg, users };
  }

  app.post('/tasks/access/list', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק (אימות Google)' });
      if (accCache) {
        if (Date.now() - accCachedAt > ACC_FRESH) accRefresh().catch((e) => console.error('access refresh:', e.message));
        return res.json({ ...accCache, cachedAt: accCachedAt });
      }
      const data = await accRefresh();
      res.json({ ...data, cachedAt: accCachedAt });
    } catch (err) {
      console.error('POST /tasks/access/list error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  app.post('/tasks/access/set', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק (אימות Google)' });
      const { uid, action, days, until, kind, price, extra } = req.body || {};
      if (!SAFE.test(String(uid || '')) || uid === OWNER) return res.status(400).json({ error: 'משתמש לא תקף' });
      const a = await ensure(uid, {}, 0);
      const now = Date.now();
      const base = Math.max(now, a.until || 0);
      let upd;
      const cfg = await getConfig();
      if (action === 'lock') upd = { locked: true, pending: null };
      else if (action === 'kind') {
        if (!['business', 'private', ''].includes(String(kind || ''))) return res.status(400).json({ error: 'סוג לקוח לא תקף' });
        await db.ref(`todoAccess/users/${uid}/kind`).set(kind || null);
        accInvalidate();
        adminLog('access.kind', uid, a.name || a.email, kind === 'business' ? 'עסקי' : 'פרטי');
        return res.json({ ok: true, kind: kind || '' });
      }
      else if (action === 'price') {
        const v = price == null || price === '' ? null : Number(price);
        if (v != null && !(v >= 0 && v <= 100000)) return res.status(400).json({ error: 'מחיר לא תקף' });
        await db.ref(`todoAccess/users/${uid}/customPrice`).set(v);
        accInvalidate();
        return res.json({ ok: true, ...pub({ ...a, customPrice: v }, cfg, now) });
      }
      else if (action === 'extra') {
        const v = Math.round(Number(extra));
        if (!(v >= 0 && v <= 500)) return res.status(400).json({ error: 'מספר לא תקף' });
        await db.ref(`todoAccess/users/${uid}/extraMembers`).set(v || null);
        accInvalidate();
        return res.json({ ok: true, ...pub({ ...a, extraMembers: v }, cfg, now) });
      }
      else if (action === 'approve') {
        const n = days == null ? cfg.trialDays : Math.round(Number(days));
        if (!(n >= 1 && n <= 365)) return res.status(400).json({ error: 'מספר ימים לא תקף' });
        upd = { locked: false, pending: null, plan: 'trial', start: now, until: now + n * DAY, warned: null, ended: null };
      }
      else if (action === 'year') upd = { locked: false, pending: null, plan: 'year', start: a.start || now, until: (a.pending ? now : base) + 365 * DAY, warned: null, ended: null };
      else if (action === 'extend') {
        const n = Math.round(Number(days));
        if (!(n >= 1 && n <= 3650)) return res.status(400).json({ error: 'מספר ימים לא תקף' });
        upd = { locked: false, pending: null, plan: 'year', start: a.start || now, until: (a.pending ? now : base) + n * DAY, warned: null, ended: null };
      } else if (action === 'until') {
        const t = Number(until);
        if (!(t > now && t < now + 3650 * DAY)) return res.status(400).json({ error: 'תאריך לא תקף' });
        upd = { locked: false, pending: null, plan: 'year', start: a.start || now, until: t, warned: null, ended: null };
      }
      else if (action === 'month') upd = { locked: false, pending: null, plan: 'paid', until: base + 30 * DAY, warned: null, ended: null, paidAt: now };
      else if (action === 'forever') upd = { locked: false, pending: null, plan: 'free', until: null, warned: null, ended: null };
      else if (action === 'trial7') upd = { locked: false, pending: null, until: base + 7 * DAY, warned: null, ended: null };
      else return res.status(400).json({ error: 'פעולה לא תקפה' });
      await db.ref(`todoAccess/users/${uid}`).update(upd);
      const n = { ...a, ...upd };
      if (action !== 'lock' && !allowedNow(a, now, cfg)) await push(uid, a.pending ? '✅ אושרת! ברוך הבא לתכל׳ס' : '✅ תכל׳ס נפתחה', a.pending ? 'אפשר להתחיל – לחץ על המיקרופון ותגיד משימה' : 'אפשר להמשיך להשתמש באפליקציה');
      accInvalidate();
      const ACT = { lock: 'חסימה', approve: 'אישור גישה', month: 'מסלול חודשי', year: 'מסלול שנתי',
        forever: 'חינם לתמיד', trial7: 'ניסיון 7 ימים', extend: 'הארכה', until: 'תאריך סיום' };
      adminLog('access.set', uid, a.name || a.email, ACT[action] || action);
      res.json({ ok: true, ...pub(n, await getConfig(), now) });
    } catch (err) {
      console.error('POST /tasks/access/set error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  app.post('/tasks/access/config', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק (אימות Google)' });
      const b = req.body || {};
      const upd = {};
      if (b.trialDays != null) { const v = Math.round(Number(b.trialDays)); if (v >= 1 && v <= 365) upd.trialDays = v; }
      if (b.price != null) { const v = Number(b.price); if (v >= 0 && v <= 10000) upd.price = v; }

      if (b.priceBusiness != null) { const v = Number(b.priceBusiness); if (v >= 0 && v <= 10000) upd.priceBusiness = v; }
      for (const k of ['membersPrivate', 'membersBusiness', 'extraPricePrivate', 'extraPriceBusiness']) if (b[k] != null && b[k] !== '') { const v = Math.round(Number(b[k])); if (v >= 0 && v <= 10000) upd[k] = v; }
      if (b.approval != null) upd.approval = !!b.approval;
      if (b.freeMode != null) upd.freeMode = !!b.freeMode;
      if (b.consentActive != null) upd.consentActive = !!b.consentActive; // חובת אישור תנאים - רק אחרי פרסום המסמכים
      if (b.payEnabled != null) upd.payEnabled = !!b.payEnabled;
      for (const k of ['payUrl', 'payUrlBusiness']) if (b[k] != null) { const v = String(b[k]).trim().slice(0, 500); if (!v || /^https:\/\/[^\s"'<>]+$/.test(v)) upd[k] = v; }
      if (upd.payEnabled && !(upd.payUrl || (await getConfig()).payUrl)) return res.json({ ok: false, error: 'כדי להפעיל תשלום צריך קישור לדף התשלום' });
      if (b.contact != null) { const v = String(b.contact).replace(/[^0-9+]/g, '').slice(0, 15); if (v.length >= 9) upd.contact = v; }
      await db.ref('todoAccess/config').update(upd);
      accInvalidate();
      adminLog('access.config', null, null, Object.entries(upd).map(([k, v]) => k + '=' + v).join(', ').slice(0, 280));
      res.json({ ok: true, config: await getConfig() });
    } catch (err) {
      console.error('POST /tasks/access/config error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // ---------- תזכורות סוף תקופה ----------
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      if ((await getConfig()).freeMode) return; // תקופת הרצה - אין סוף תקופה
      const acc = (await db.ref('todoAccess/users').once('value')).val() || {};
      for (const [uid, a] of Object.entries(acc)) {
        if (!a || !SAFE.test(uid) || uid === OWNER || a.locked || a.until == null) continue;
        const who = a.name || a.email || 'משתמש';
        const paid = a.plan === 'paid' || a.plan === 'year';
        if (a.until > now && a.until - now <= DAY && a.warned !== a.until) {
          await db.ref(`todoAccess/users/${uid}/warned`).set(a.until);
          await push(OWNER, '⏳ ' + who + ': ' + (paid ? 'המנוי נגמר מחר' : 'הניסיון נגמר מחר'), 'כדאי לדבר איתה/ו על המשך – 📊 ← משתמשים');
          await push(uid, '⏳ ' + (paid ? 'המנוי שלך בתכל׳ס נגמר מחר' : 'תקופת הניסיון בתכל׳ס נגמרת מחר'), 'כדי להמשיך להשתמש – פנה/י לתכל׳ס');
        }
        if (a.until <= now && a.ended !== a.until && now - a.until < 7 * DAY) {
          await db.ref(`todoAccess/users/${uid}/ended`).set(a.until);
          await push(OWNER, '🔒 ' + who + ' – ' + (paid ? 'המנוי נגמר' : 'הניסיון נגמר'), 'הגישה ננעלה. לפתוח לחודש? 📊 ← משתמשים');
        }
      }
    } catch (err) {
      console.error('access tick error:', err.message);
    } finally {
      running = false;
    }
  }
  module.exports._tick = tick;
  setInterval(tick, 10 * 60 * 1000);
  setTimeout(tick, 20000);
  console.log('🔐 מנויי משימות פעילים');
}

// לשימוש של מודול התזכורות: מי חסום (נעול / תקופה נגמרה)
async function blockedSet(db) {
  const acc = (await db.ref('todoAccess/users').once('value')).val() || {};
  const free = { ...DEF_CONFIG, ...((await db.ref('todoAccess/config').once('value')).val() || {}) }.freeMode;
  const now = Date.now();
  return new Set(Object.entries(acc).filter(([, a]) => a && (a.pending || a.locked || (!free && a.until != null && a.until <= now))).map(([u]) => u));
}

// לשימוש של מודול הרשימות: כמה משתתפים מותר ברשימה שבעליה uid (בעל העסק - ללא הגבלה)
async function memberLimit(db, uid) {
  if (!uid || uid === OWNER) return Infinity;
  const a = (await db.ref(`todoAccess/users/${uid}`).once('value')).val();
  if (a && OWNER_EMAILS.includes(String(a.email || '').toLowerCase())) return Infinity;
  const cfg = { ...DEF_CONFIG, ...((await db.ref('todoAccess/config').once('value')).val() || {}) };
  return planOf(a || {}, cfg).limit;
}

// לשימוש של מודול הרשימות: מי שהגיע דרך קישור הזמנה לרשימה קיימת נכנס מיד.
// ההיגיון: קישור הזמנה תקף הוא ערבות של משתמש קיים, וזה האישור. האישור הידני
// של בעל העסק נשאר למי שנרשם ישירות מהאוויר.
// לא פותח למי שבעל העסק נעל ידנית, ולא למי שכבר מאושר (שלא לאפס לו את התקופה).
async function openByInvite(db, uid, info) {
  if (!uid || uid === OWNER || !SAFE.test(String(uid))) return false;
  const ref = db.ref(`todoAccess/users/${uid}`);
  const a = (await ref.once('value')).val();
  if (!a || !a.pending || a.locked) return false;
  const cfg = { ...DEF_CONFIG, ...((await db.ref('todoAccess/config').once('value')).val() || {}) };
  const now = Date.now();
  await ref.update({
    pending: null, askedAt: null, orgReq: null,
    plan: 'trial', start: a.start || now, until: now + (Number(cfg.trialDays) || 30) * DAY,
    viaInvite: now,
    name: a.name || (info && info.name) || '', email: a.email || (info && info.email) || '',
  });
  return true;
}

module.exports = { register, blockedSet, memberLimit, openByInvite, OWNER_EMAILS };
