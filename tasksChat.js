'use strict';
/**
 * צ'אט פרטי בין שני אנשים בלבד.
 *
 * הזוג מוגדר ב-todoChat/pair = { a:<uid>, b:<uid> } ונקבע מפאנל הניהול.
 * כל קריאה מאמתת בשרת שהפונה הוא אחד משני ה-uid האלה - לא מסתמכים על
 * הסתרה בממשק, בדיוק כמו בשאר הניהול. מי שלא בזוג מקבל 403, גם אם
 * ינחש את הכתובת.
 *
 * הנתונים יושבים ב-todoChat/msgs, ש(כמו כל todo*) חסום לקריאה וכתיבה
 * מהדפדפן בחוקי Firebase. הגישה היחידה היא דרך הנקודות כאן.
 */
const KEEP = 300;        // כמה הודעות אחרונות נשמרות
const MAX_LEN = 1000;    // אורך הודעה בודדת
const SAFE = /^[-_A-Za-z0-9]{1,128}$/;

function register(app, admin, db, express) {
  const { isAdmin } = require('./tasksAdmin');
  const { adminLog } = require('./tasksAdminApi');

  async function authUser(req) {
    const h = req.headers.authorization || '';
    const d = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    return d && SAFE.test(d.uid) ? d : null;
  }
  // kind:'chat' מגיע ל-Service Worker ומשנה שם את הרטט, כדי שהודעה אישית
  // תורגש אחרת מתזכורת משימה
  const sendToUser = (uid, title, body, tag) => {
    const fn = require('./taskReminders').sendToUser;
    return fn ? fn(uid, title, body, tag || 'chat', { kind: 'chat' }).catch(() => 0) : Promise.resolve(0);
  };
  // טקסט של משתמש לא מתורגם אוטומטית
  const U = (t) => require('./tasksI18n').U(t);

  // הזוג נקרא בכל טעינה של האפליקציה, אז שומרים אותו בזיכרון לדקה
  let pc = null, pcAt = 0;
  // ההיסטוריה חסומה ב-300 הודעות, אז קוראים ומיינים בקוד. orderByChild היה
  // דורש הגדרת אינדקס בחוקי Firebase, ובלעדיו הוא ממילא ממיין בצד הלקוח.
  const allMsgs = (obj) => Object.entries(obj || {})
    .map(([id, v]) => ({ id, from: (v || {}).from, text: (v || {}).text, at: (v || {}).at || 0 }))
    .sort((x, y) => x.at - y.at);
  const readMsgs = async () => allMsgs((await db.ref('todoChat/msgs').once('value')).val());
  // ההודעות שהגיעו אחרי האחרונה שהמשתמש ראה, ושאינן שלו
  const unreadFor = async (uid, msgs) => {
    const all = msgs || (await readMsgs());
    const last = (await db.ref(`todoChat/read/${uid}`).once('value')).val();
    const i = last ? all.findIndex((m) => m.id === last) : -1;
    return all.slice(i + 1).filter((m) => m.from !== uid);
  };
  const getPair = async (fresh) => {
    if (!fresh && Date.now() - pcAt < 60000) return pc;
    pc = (await db.ref('todoChat/pair').once('value')).val() || null; pcAt = Date.now();
    return pc;
  };
  // מחזיר את הצד השני, או null אם הפונה אינו חלק מהזוג
  const other = (pair, uid) => {
    if (!pair || !pair.a || !pair.b) return null;
    if (uid === pair.a) return pair.b;
    if (uid === pair.b) return pair.a;
    return null;
  };

  // מי מוגדר בזוג - לשימוש האפליקציה, שתדע אם להציג את הכפתור בכלל
  async function inPair(uid) {
    const pair = await getPair();
    return !!other(pair, uid);
  }

  // היסטוריית השיחה + כמה לא נקראו. מסמן כנקרא בכניסה.
  app.post('/tasks/chat/list', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const pair = await getPair();
      const mate = other(pair, d.uid);
      if (!mate) return res.status(403).json({ error: 'הצ׳אט לא פתוח לחשבון הזה' });

      const msgs = await readMsgs();

      // מה שהצד השני שלח ועדיין לא נקרא. הסימון הוא לפי מזהה ההודעה האחרונה
      // שנראתה, ולא לפי זמן: שתי הודעות באותה מילישנייה היו מבלבלות ספירה לפי זמן.
      const unread = (await unreadFor(d.uid, msgs)).length;
      if (msgs.length) await db.ref(`todoChat/read/${d.uid}`).set(msgs[msgs.length - 1].id);

      const names = (await db.ref('todoAccess/users').once('value')).val() || {};
      const nameOf = (u) => (u === 'staff-tasks' ? 'רני' : ((names[u] || {}).name || (names[u] || {}).email || 'שותף'));
      // עד איפה הצד השני קרא - כדי שאפשר יהיה לסמן "נקראה" על ההודעות שלי
      const mateRead = (await db.ref(`todoChat/read/${mate}`).once('value')).val() || null;
      // האם לצד השני יש בכלל מכשיר רשום לפוש. בלי זה ההודעה נשמרת ומחכה בשקט,
      // בלי שהוא יידע עליה - והאפליקציה מציינת את זה ליד ההודעה.
      const mateTok = (await db.ref(`todoPushTokens/${mate}`).once('value')).val();
      const matePush = !!(mateTok && Object.keys(mateTok).length);
      res.json({ ok: true, me: d.uid, mate, mateName: nameOf(mate), msgs, unread, mateRead, matePush });
    } catch (err) {
      console.error('POST /tasks/chat/list error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // כמה לא נקראו - קריאה זולה לציון על הכפתור, בלי להוריד את כל ההיסטוריה
  app.post('/tasks/chat/unread', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const pair = await getPair();
      if (!other(pair, d.uid)) return res.json({ ok: true, on: false, unread: 0 });
      res.json({ ok: true, on: true, unread: (await unreadFor(d.uid)).length });
    } catch (err) {
      console.error('POST /tasks/chat/unread error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  app.post('/tasks/chat/send', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!d) return res.status(401).json({ error: 'אין הרשאה' });
      const pair = await getPair();
      const mate = other(pair, d.uid);
      if (!mate) return res.status(403).json({ error: 'הצ׳אט לא פתוח לחשבון הזה' });

      const text = String((req.body || {}).text || '').trim().slice(0, MAX_LEN);
      if (!text) return res.status(400).json({ error: 'אין מה לשלוח' });

      const at = Date.now();
      const ref = await db.ref('todoChat/msgs').push({ from: d.uid, text, at });
      await db.ref(`todoChat/read/${d.uid}`).set(ref.key);   // מה שאני שלחתי נקרא על ידי

      // מגזמים את ההיסטוריה שלא תגדל בלי סוף
      const keys = (await readMsgs()).map((m) => m.id);
      if (keys.length > KEEP) {
        const drop = {};
        keys.slice(0, keys.length - KEEP).forEach((k) => { drop[k] = null; });
        await db.ref('todoChat/msgs').update(drop);
      }

      const names = (await db.ref('todoAccess/users').once('value')).val() || {};
      const myName = d.uid === 'staff-tasks' ? 'רני' : ((names[d.uid] || {}).name || 'הודעה חדשה');
      // מזהה ייחודי לכל הודעה, ולא 'chat' קבוע: עם תג זהה המערכת *מחליפה* את
      // ההתראה הקודמת, ובאייפון החלפה כזו עוברת בשקט - ההודעה השנייה ברצף
      // לא הייתה משמיעה כלום.
      await sendToUser(mate, '💬 ' + U(myName), U(text.slice(0, 120)), 'chat-' + ref.key).catch(() => 0);

      res.json({ ok: true, id: ref.key, at });
    } catch (err) {
      console.error('POST /tasks/chat/send error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // מי מוגדר כרגע - לפאנל, כדי להציג את הבחירה הנוכחית
  app.post('/tasks/chat/pair', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק' });
      res.json({ ok: true, pair: await getPair(true) });
    } catch (err) {
      console.error('POST /tasks/chat/pair error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  // בעל העסק קובע מי הצד השני. הוא עצמו תמיד צד אחד.
  app.post('/tasks/chat/cfg', express.json(), async (req, res) => {
    try {
      const d = await authUser(req);
      if (!isAdmin(d)) return res.status(401).json({ error: 'רק לבעל העסק' });
      const b = String((req.body || {}).uid || '');
      if (!b) {                                   // כיבוי הצ'אט
        await db.ref('todoChat/pair').remove(); pc = null; pcAt = 0;
        adminLog('chat.pair', null, null, 'הצ׳אט כובה');
        return res.json({ ok: true, pair: null });
      }
      if (!SAFE.test(b) || b === 'staff-tasks') return res.status(400).json({ error: 'משתמש לא תקין' });
      const exists = (await db.ref(`todoAccess/users/${b}`).once('value')).val();
      if (!exists) return res.status(404).json({ error: 'המשתמש לא נמצא' });
      await db.ref('todoChat/pair').set({ a: 'staff-tasks', b, at: Date.now() }); pc = null; pcAt = 0;
      adminLog('chat.pair', b, null, 'צ׳אט פרטי נפתח');
      res.json({ ok: true, pair: { a: 'staff-tasks', b } });
    } catch (err) {
      console.error('POST /tasks/chat/cfg error:', err.message);
      res.status(500).json({ error: 'שגיאת שרת' });
    }
  });

  module.exports.inPair = inPair;
  return { inPair, getPair };
}

module.exports = { register, KEEP, MAX_LEN };
// נקבע ב-register כדי ש-tasksAccess יוכל לומר לאפליקציה אם להציג את הכפתור
module.exports.inPair = async () => false;
