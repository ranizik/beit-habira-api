'use strict';
// חיבור WhatsApp Business Platform לתכל׳ס.
// המשתמש שולח הודעה (טקסט או קולית) למספר של תכל׳ס, המשימה נוצרת בחשבון שלו
// באותם נתיבי todo כמו משימה מהאפליקציה, והוא מקבל אישור מיידי.
//
// כבוי כברירת מחדל: todoAccess/config/whatsappEnabled חייב להיות true,
// ובשלב הפיילוט רק משתמשים שרשומים ב-todoWhatsapp/pilot עוברים.
const crypto = require('crypto');

const GRAPH = 'https://graph.facebook.com/v21.0';
const DAY = 86400000;
const WINDOW = 24 * 3600 * 1000;      // חלון ההודעות החופשיות של מטא
const CODE_TTL = 10 * 60000;          // קוד קישור חי 10 דקות
const RATE_MAX = 20;                  // הודעות לשעה למספר
const SEEN_TTL = 6 * 3600 * 1000;     // כמה זמן זוכרים מזהה הודעה נגד כפילות

const env = (k) => (process.env[k] || '').trim();
const onlyDigits = (s) => String(s || '').replace(/\D/g, '');
// לעולם לא מדפיסים מספר מלא ללוג
const mask = (p) => { const d = onlyDigits(p); return d ? '***' + d.slice(-4) : '?'; };

function register(app, admin, db, express) {
  const log = (...a) => console.log('[whatsapp]', ...a);

  // ---------- קונפיג ----------
  let cfgCache = null, cfgAt = 0;
  async function cfg() {
    if (cfgCache && Date.now() - cfgAt < 60000) return cfgCache;
    const v = (await db.ref('todoAccess/config').once('value')).val() || {};
    cfgCache = v; cfgAt = Date.now();
    return v;
  }
  const invalidate = () => { cfgCache = null; };

  async function enabledFor(uid) {
    const c = await cfg();
    if (!c.whatsappEnabled) return false;
    if (c.whatsappPilotOnly === false) return true;
    const p = (await db.ref(`todoWhatsapp/pilot/${uid}`).once('value')).val();
    return !!p;
  }

  // ---------- שליחה למטא ----------
  async function send(to, payload) {
    const token = env('WHATSAPP_TOKEN'), phoneId = env('WHATSAPP_PHONE_ID');
    if (!token || !phoneId) { log('חסר WHATSAPP_TOKEN או WHATSAPP_PHONE_ID - לא נשלח'); return { ok: false, err: 'not-configured' }; }
    try {
      const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: onlyDigits(to), ...payload }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { log('שליחה נכשלה', mask(to), r.status, (j.error || {}).message || ''); return { ok: false, status: r.status, err: (j.error || {}).message }; }
      return { ok: true, id: ((j.messages || [])[0] || {}).id };
    } catch (e) { log('שליחה נכשלה', mask(to), e.message); return { ok: false, err: e.message }; }
  }
  const sendText = (to, body) => send(to, { type: 'text', text: { preview_url: false, body: String(body).slice(0, 4000) } });
  const sendButtons = (to, body, buttons) => send(to, {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: String(body).slice(0, 1000) },
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) },
    },
  });

  // ---------- קישור מספר למשתמש ----------
  const newCode = () => String(crypto.randomInt(100000, 999999));
  async function mintCode(uid) {
    const code = newCode();
    await db.ref(`todoWhatsapp/links/${code}`).set({ uid, at: Date.now() });
    return code;
  }
  async function linkByCode(code, phone) {
    const ref = db.ref(`todoWhatsapp/links/${code}`);
    const v = (await ref.once('value')).val();
    if (!v || Date.now() - (v.at || 0) > CODE_TTL) return null;
    const ph = onlyDigits(phone);
    await db.ref(`todoWhatsapp/byPhone/${ph}`).set({ uid: v.uid, at: Date.now(), lastIn: Date.now(), consent: true });
    await db.ref(`todoWhatsapp/byUid/${v.uid}`).set({ phone: ph, at: Date.now() });
    await ref.remove();
    return v.uid;
  }
  const uidOfPhone = async (phone) => ((await db.ref(`todoWhatsapp/byPhone/${onlyDigits(phone)}`).once('value')).val() || {}).uid || null;

  // ---------- תמלול ----------
  // פיילוט: Gemini בשכבה החינמית. בלי מפתח - עונים יפה ולא מפילים כלום.
  // שתי תקרות: STT_MAX הודעות לחודש למשתמש, ו-STT_MAX_SEC שניות להודעה.
  // וואטסאפ לא שולחת את אורך ההודעה ב-webhook, אז האורך נאמד לפי גודל
  // הקובץ: הקלטה קולית היא OPUS בערך 2 ק"ב לשנייה.
  const STT_MAX = 60;                   // הודעות קוליות לחודש למשתמש
  const STT_MAX_SEC = 60;               // שניות להודעה
  const OPUS_BYTES_PER_SEC = 2048;
  const STT_MAX_BYTES = STT_MAX_SEC * OPUS_BYTES_PER_SEC;
  const monthKey = () => new Date().toISOString().slice(0, 7);

  // מחזיר false כשהמכסה נגמרה. סופר רק ניסיונות שהגיעו עד כאן.
  async function sttQuota(uid) {
    const ref = db.ref(`todoWhatsapp/stt/${uid}/${monthKey()}`);
    const r = await ref.transaction((n) => ((n || 0) >= STT_MAX ? undefined : (n || 0) + 1));
    return r.committed;
  }

  async function transcribe(mediaId, uid) {
    const key = env('WHATSAPP_STT_KEY');
    const model = env('WHATSAPP_STT_MODEL') || 'gemini-3.8-flash';
    if (!key) return { ok: false, reason: 'no-stt' };
    try {
      const token = env('WHATSAPP_TOKEN');
      const meta = await (await fetch(`${GRAPH}/${mediaId}`, { headers: { Authorization: 'Bearer ' + token } })).json();
      if (!meta || !meta.url) return { ok: false, reason: 'no-media' };
      if (Number(meta.file_size) > STT_MAX_BYTES) return { ok: false, reason: 'too-long' };
      if (!(await sttQuota(uid))) return { ok: false, reason: 'quota' };

      const audio = await (await fetch(meta.url, { headers: { Authorization: 'Bearer ' + token } })).arrayBuffer();
      if (audio.byteLength > STT_MAX_BYTES) return { ok: false, reason: 'too-long' };
      const b64 = Buffer.from(audio).toString('base64');

      // השכבה החינמית של Gemini מחזירה 503 בעומס ו-429 בחריגת קצב. שתיהן
      // חולפות מעצמן, אז מנסים שוב לפני שמוותרים. ההמתנה גדלה בין ניסיונות.
      const body = JSON.stringify({
        contents: [{
          parts: [
            { text: 'תמלל את ההקלטה הזאת לעברית, מילה במילה. החזר אך ורק את הטקסט שנאמר, בלי הקדמה, בלי הסבר ובלי מרכאות. אם לא נשמע דיבור, החזר שורה ריקה.' },
            { inline_data: { mime_type: (meta.mime_type || 'audio/ogg').split(';')[0], data: b64 } },
          ],
        }],
        generationConfig: { temperature: 0 },
      });
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
      const WAITS = [1500, 4000];
      let r, j;
      for (let i = 0; ; i++) {
        r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        j = await r.json().catch(() => ({}));
        if (r.ok) break;
        const retryable = r.status === 503 || r.status === 429 || r.status >= 500;
        if (!retryable || i >= WAITS.length) break;
        log('תמלול: ניסיון חוזר אחרי', r.status);
        await new Promise((s) => setTimeout(s, WAITS[i]));
      }
      if (!r.ok) { log('תמלול נכשל', r.status, ((j.error || {}).message || '').slice(0, 120)); return { ok: false, reason: r.status === 503 || r.status === 429 ? 'stt-busy' : 'stt-failed' }; }
      const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
      const text = parts.map((p) => p.text || '').join(' ').trim();
      if (!text) return { ok: false, reason: 'stt-empty' };
      return { ok: true, text };
    } catch (e) { log('תמלול נכשל', e.message); return { ok: false, reason: 'stt-error' }; }
  }

  // ---------- יצירת משימה ----------
  const parser = require('./tasksParse');
  const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

  async function createTask(uid, text, source) {
    const p = parser.parseHebrewDateTime(text) || {};
    const name = (p.cleanText || text).trim().slice(0, 200) || text.slice(0, 200);
    const id = 'task_' + Date.now();
    const task = {
      id, name,
      pri: p.pri || 'low',
      date: p.date ? ymd(p.date) : '',
      time: p.time || '',
      done: false,
      created: Date.now(),
      tz: 'Asia/Jerusalem',
      src: source,                       // app / whatsapp_text / whatsapp_voice
    };
    if (p.cat) task.cat = p.cat;
    if (source === 'whatsapp_voice') task.heard = String(text).slice(0, 300);   // לדיבוג
    await db.ref(`todo/users/${uid}/tasks/${id}`).set(task);
    await db.ref('todoWhatsapp/stats/created').transaction((n) => (n || 0) + 1);
    return task;
  }

  const fmtWhen = (t) => {
    if (!t.date) return 'בלי תאריך — לא תישלח תזכורת';
    const [y, m, d] = t.date.split('-').map(Number);
    const today = new Date(); const tomorrow = new Date(Date.now() + DAY);
    let day = `${d}.${m}`;
    if (ymd(today) === t.date) day = 'היום';
    else if (ymd(tomorrow) === t.date) day = 'מחר';
    return day + (t.time ? ' ב-' + t.time : ' (בלי שעה — לא תישלח תזכורת)');
  };
  const confirm = (t) => 'נרשם: ' + t.name + '\n' + fmtWhen(t) + (t.cat ? '\n📂 ' + t.cat : '');

  // ---------- פקודות ----------
  async function listFor(uid, which) {
    const all = (await db.ref(`todo/users/${uid}/tasks`).once('value')).val() || {};
    const day = which === 'מחר' ? ymd(new Date(Date.now() + DAY)) : ymd(new Date());
    const rows = Object.values(all).filter((t) => t && !t.done && t.date === day)
      .sort((a, b) => String(a.time || '99').localeCompare(String(b.time || '99')));
    if (!rows.length) return which === 'מחר' ? 'אין משימות למחר.' : 'אין משימות להיום.';
    return (which === 'מחר' ? '📅 מחר:\n' : '📅 היום:\n')
      + rows.map((t) => '• ' + (t.time ? t.time + ' ' : '') + t.name).join('\n');
  }
  async function lastOpen(uid) {
    const all = (await db.ref(`todo/users/${uid}/tasks`).once('value')).val() || {};
    const rows = Object.values(all).filter((t) => t && !t.done).sort((a, b) => (b.created || 0) - (a.created || 0));
    return rows[0] || null;
  }
  const HELP = 'תכל׳ס בוואטסאפ 🎤\n\n'
    + 'שלח הודעה קולית או טקסט והמשימה תירשם:\n'
    + '"לקנות ביצים מחר ב-10 לבית"\n\n'
    + 'פקודות:\n'
    + '• *היום* / *מחר* — המשימות שלך\n'
    + '• *בוצע* — מסמן את האחרונה\n'
    + '• *דחה* — דוחה ב-30 דקות\n'
    + '• *עזרה* — ההודעה הזו';

  async function handleCommand(uid, phone, body) {
    const t = body.trim();
    if (/^(עזרה|help|\?)$/i.test(t)) { await sendText(phone, HELP); return true; }
    if (/^(היום|today)$/i.test(t)) { await sendText(phone, await listFor(uid, 'היום')); return true; }
    if (/^(מחר|tomorrow)$/i.test(t)) { await sendText(phone, await listFor(uid, 'מחר')); return true; }
    if (/^(בוצע|done|✔|✅)$/i.test(t)) {
      const task = await lastOpen(uid);
      if (!task) { await sendText(phone, 'אין משימה פתוחה לסמן.'); return true; }
      await db.ref(`todo/users/${uid}/tasks/${task.id}/done`).set(true);
      await db.ref(`todo/users/${uid}/tasks/${task.id}/doneAt`).set(Date.now());
      await sendText(phone, '✅ סומן כבוצע: ' + task.name);
      return true;
    }
    if (/^(דחה|snooze)$/i.test(t)) {
      const task = await lastOpen(uid);
      if (!task || !task.time) { await sendText(phone, 'אין משימה עם שעה לדחות.'); return true; }
      const [h, m] = task.time.split(':').map(Number);
      const base = new Date(); base.setHours(h, m + 30, 0, 0);
      const nt = String(base.getHours()).padStart(2, '0') + ':' + String(base.getMinutes()).padStart(2, '0');
      await db.ref(`todo/users/${uid}/tasks/${task.id}/time`).set(nt);
      await sendText(phone, '⏰ נדחה ל-' + nt + ': ' + task.name);
      return true;
    }
    return false;
  }

  // ---------- כפילויות וקצב ----------
  async function seenBefore(msgId) {
    const ref = db.ref(`todoWhatsapp/seen/${msgId.replace(/[.#$/[\]]/g, '_')}`);
    const r = await ref.transaction((cur) => (cur ? undefined : Date.now()));
    return !r.committed;
  }
  async function overRate(phone) {
    const k = `todoWhatsapp/rate/${onlyDigits(phone)}`;
    const now = Date.now();
    const r = await db.ref(k).transaction((c) => {
      if (!c || now - (c.since || 0) > 3600000) return { since: now, n: 1 };
      return { since: c.since, n: (c.n || 0) + 1 };
    });
    return ((r.snapshot.val() || {}).n || 0) > RATE_MAX;
  }

  // ---------- טיפול בהודעה ----------
  async function handleMessage(msg, contacts) {
    const phone = msg.from;
    if (!phone || !msg.id) return;
    if (await seenBefore(msg.id)) { log('כפילות', msg.id); return; }
    if (await overRate(phone)) { log('חריגת קצב', mask(phone)); return; }

    const body = msg.type === 'text' ? (msg.text || {}).body || ''
      : msg.type === 'interactive' ? ((msg.interactive || {}).button_reply || {}).id || '' : '';

    // קוד קישור
    const codeM = String(body).match(/\b(\d{6})\b/);
    let uid = await uidOfPhone(phone);
    if (!uid && codeM) {
      uid = await linkByCode(codeM[1], phone);
      if (uid) {
        await sendText(phone, 'מחובר! ✅\nשלח לי הודעה קולית, למשל: "לקנות ביצים מחר ב-10 לבית"\n\nלעזרה שלח: עזרה');
        await db.ref('todoWhatsapp/stats/linked').transaction((n) => (n || 0) + 1);
        return;
      }
      await sendText(phone, 'הקוד לא תקף או פג תוקף. פתח את תכל׳ס ולחץ שוב על "חבר וואטסאפ".');
      return;
    }
    if (!uid) {
      await sendText(phone, 'שלום! 👋\nכדי להשתמש בתכל׳ס בוואטסאפ צריך קודם להירשם באפליקציה:\nhttps://tachlesapps.com/?s=wa\n\nואז: תפריט ← חבר וואטסאפ.');
      return;
    }

    await db.ref(`todoWhatsapp/byPhone/${onlyDigits(phone)}/lastIn`).set(Date.now());

    if (!(await enabledFor(uid))) {
      await sendText(phone, 'החיבור לוואטסאפ עדיין בבדיקות ולא פתוח לחשבון שלך. בינתיים אפשר להמשיך באפליקציה: https://tachlesapps.com');
      return;
    }

    // כפתורי בוצע/דחה מהתזכורות
    if (msg.type === 'interactive') {
      const id = body;
      if (/^done:/.test(id)) {
        const tid = id.slice(5);
        await db.ref(`todo/users/${uid}/tasks/${tid}`).update({ done: true, doneAt: Date.now() });
        await sendText(phone, '✅ סומן כבוצע');
        return;
      }
      if (/^snooze:/.test(id)) { await handleCommand(uid, phone, 'דחה'); return; }
      // "מתי להזכיר?" על משימה שנוצרה בלי זמן
      const w = id.match(/^when:([a-z0-9-]+):(.+)$/);
      if (w) {
        const [, which, tid] = w;
        const base = new Date();
        const tmr = new Date(Date.now() + DAY);
        const pick = which === 'today-eve' ? { d: base, t: parser.DAY_PART['ערב'] }
          : which === 'tmr-morn' ? { d: tmr, t: parser.DAY_PART['בוקר'] }
            : { d: tmr, t: '10:00' };
        const ref = db.ref(`todo/users/${uid}/tasks/${tid}`);
        const cur = (await ref.once('value')).val();
        if (!cur) { await sendText(phone, 'המשימה כבר לא קיימת.'); return; }
        await ref.update({ date: ymd(pick.d), time: pick.t });
        await sendText(phone, '⏰ אזכיר לך ' + fmtWhen({ date: ymd(pick.d), time: pick.t }) + ': ' + cur.name);
        return;
      }
    }

    let text = body, source = 'whatsapp_text';
    if (msg.type === 'audio' || msg.type === 'voice') {
      const t = await transcribe(((msg.audio || msg.voice) || {}).id, uid);
      if (!t.ok) {
        const says = {
          'no-stt': 'הודעות קוליות עדיין לא נתמכות כאן. כתוב לי את המשימה בטקסט ואני ארשום אותה. 🙏',
          'too-long': `ההודעה ארוכה מדי - אני מתמלל עד ${STT_MAX_SEC} שניות. אפשר לשלוח הודעה קצרה יותר, או לכתוב בטקסט.`,
          'quota': `נגמרה מכסת ההודעות הקוליות לחודש הזה (${STT_MAX}). אפשר להמשיך לכתוב לי בטקסט, וזה מתאפס בתחילת החודש.`,
          'stt-empty': 'לא שמעתי שם דיבור. אפשר לנסות שוב?',
          'stt-busy': 'שירות התמלול עמוס כרגע. נסה לשלוח שוב בעוד דקה, או כתוב לי בטקסט.',
        };
        await sendText(phone, says[t.reason] || 'לא הצלחתי לשמוע את ההודעה. אפשר לנסות שוב או לכתוב בטקסט?');
        return;
      }
      text = t.text; source = 'whatsapp_voice';
    }
    if (!String(text).trim()) return;

    if (await handleCommand(uid, phone, text)) return;

    const task = await createTask(uid, text, source);
    // בהודעה קולית מראים קודם מה נשמע, כדי שיהיה אפשר לתפוס תמלול שגוי
    const heard = source === 'whatsapp_voice' ? '🎙️ שמעתי: "' + text + '"\n\n' : '';
    if (!task.date || !task.time) {
      // מזהה המשימה נוסע בתוך הכפתור: תשובת כפתור לא אומרת על מה היא
      await sendButtons(phone, heard + confirm(task) + '\n\nמתי להזכיר?', [
        { id: 'when:today-eve:' + task.id, title: 'היום בערב' },
        { id: 'when:tmr-morn:' + task.id, title: 'מחר בבוקר' },
        { id: 'when:tmr-10:' + task.id, title: 'מחר ב-10' },
      ]);
    } else {
      await sendText(phone, heard + confirm(task));
    }
  }

  // ---------- Webhook ----------
  app.get('/whatsapp/webhook', (req, res) => {
    const vt = env('WHATSAPP_VERIFY_TOKEN');
    const q = req.query || {};
    if (q['hub.mode'] === 'subscribe' && vt && q['hub.verify_token'] === vt) {
      return res.status(200).send(String(q['hub.challenge'] || ''));
    }
    return res.sendStatus(403);
  });

  function validSignature(req) {
    const secret = env('WHATSAPP_APP_SECRET');
    const sig = req.get('X-Hub-Signature-256') || '';
    if (!secret || !sig.startsWith('sha256=')) return false;
    const raw = req.rawBody;                       // נלכד ב-express.json verify ב-server.js
    if (!raw || !raw.length) return false;
    const mine = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    const a = Buffer.from(sig), b = Buffer.from(mine);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  app.post('/whatsapp/webhook', async (req, res) => {
    if (!validSignature(req)) { log('חתימה לא תקפה - נדחה'); return res.sendStatus(403); }
    res.sendStatus(200);                            // עונים מיד, מטא לא מחכה לעיבוד
    try {
      const entries = ((req.body || {}).entry) || [];
      for (const e of entries) {
        for (const ch of (e.changes || [])) {
          const v = ch.value || {};
          for (const m of (v.messages || [])) {
            await handleMessage(m, v.contacts || []).catch((err) => log('טיפול נכשל', err.message));
          }
          for (const s of (v.statuses || [])) {
            if (s.status === 'failed') log('מסירה נכשלה', mask(s.recipient_id), JSON.stringify(s.errors || []).slice(0, 200));
          }
        }
      }
    } catch (err) { log('webhook נכשל', err.message); }
  });

  // ---------- API לאפליקציה ----------
  const auth = async (req) => {
    const t = (req.body || {}).token || (req.get('Authorization') || '').replace(/^Bearer /, '');
    if (!t) return null;
    try { return await admin.auth().verifyIdToken(t); } catch (e) { return null; }
  };

  app.post('/tasks/whatsapp/code', express.json(), async (req, res) => {
    const d = await auth(req); if (!d) return res.status(401).json({ ok: false });
    if (!(await enabledFor(d.uid))) return res.json({ ok: true, on: false });
    const code = await mintCode(d.uid);
    res.json({ ok: true, on: true, code, minutes: 10 });
  });

  app.post('/tasks/whatsapp/status', express.json(), async (req, res) => {
    const d = await auth(req); if (!d) return res.status(401).json({ ok: false });
    const v = (await db.ref(`todoWhatsapp/byUid/${d.uid}`).once('value')).val();
    res.json({ ok: true, on: await enabledFor(d.uid), linked: !!v, phone: v ? mask(v.phone) : null });
  });

  app.post('/tasks/whatsapp/unlink', express.json(), async (req, res) => {
    const d = await auth(req); if (!d) return res.status(401).json({ ok: false });
    const v = (await db.ref(`todoWhatsapp/byUid/${d.uid}`).once('value')).val();
    if (v && v.phone) await db.ref(`todoWhatsapp/byPhone/${onlyDigits(v.phone)}`).remove();
    await db.ref(`todoWhatsapp/byUid/${d.uid}`).remove();
    res.json({ ok: true, linked: false });
  });

  // ---------- תזכורות ----------
  // נקרא מתוך ה-tick של taskReminders. בתוך 24 שעות מההודעה האחרונה של
  // המשתמש מותר טקסט חופשי; אחרי זה חייבים תבנית מאושרת.
  async function onReminder(uid, task) {
    try {
      if (!(await enabledFor(uid))) return;
      const link = (await db.ref(`todoWhatsapp/byUid/${uid}`).once('value')).val();
      if (!link || !link.phone) return;
      const ph = onlyDigits(link.phone);
      const once = db.ref(`todoWhatsapp/sentReminder/${uid}_${task.id}`);
      const r = await once.transaction((c) => (c ? undefined : Date.now()));
      if (!r.committed) return;                     // לא יותר מתזכורת אחת למשימה בסבב
      const by = (await db.ref(`todoWhatsapp/byPhone/${ph}`).once('value')).val() || {};
      const fresh = Date.now() - (by.lastIn || 0) < WINDOW;
      if (fresh) {
        await sendButtons(ph, '⏰ ' + task.name + (task.time ? '\nעכשיו - ' + task.time : ''), [
          { id: 'done:' + task.id, title: 'בוצע' },
          { id: 'snooze:' + task.id, title: 'דחה 30 דק׳' },
        ]);
      } else {
        const tpl = env('WHATSAPP_REMINDER_TEMPLATE') || 'tachles_reminder';
        await send(ph, {
          type: 'template',
          template: { name: tpl, language: { code: 'he' }, components: [{ type: 'body', parameters: [{ type: 'text', text: String(task.name).slice(0, 60) }] }] },
        });
      }
      await db.ref('todoWhatsapp/stats/reminders').transaction((n) => (n || 0) + 1);
    } catch (e) { log('תזכורת נכשלה', e.message); }
  }

  // ---------- ניקוי ----------
  setInterval(async () => {
    try {
      const cut = Date.now() - SEEN_TTL;
      const seen = (await db.ref('todoWhatsapp/seen').once('value')).val() || {};
      for (const [k, ts] of Object.entries(seen)) if (ts < cut) await db.ref(`todoWhatsapp/seen/${k}`).remove();
    } catch (e) { /* ניקוי בלבד */ }
  }, 3600000).unref?.();

  module.exports.onReminder = onReminder;
  module.exports.invalidate = invalidate;
  log('מודול וואטסאפ נרשם' + (env('WHATSAPP_TOKEN') ? '' : ' (בלי טוקן - שליחה מושבתת)'));
  return { onReminder, handleMessage, validSignature, createTask, mintCode, linkByCode, confirm, HELP };
}

module.exports = { register, _mask: mask };
