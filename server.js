/**
 * Beit HaBira - Integration API
 * שכבת חיבור בין אפליקציית ההזמנות (Firebase) לבין מנוע הקופות
 *
 * Environment Variables נדרשים:
 *   FIREBASE_KEY     - תוכן קובץ ה-Service Account JSON (כמחרוזת אחת)
 *   FIREBASE_DB_URL  - כתובת ה-Realtime Database
 *   API_KEY          - מפתח סודי לאימות בקשות ל-API הזה
 *
 * סניפים תקפים: shfayim | tel_mond
 */

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const ExcelJS = require('exceljs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

// ---------- בדיקת משתני סביבה ----------
const REQUIRED_ENV = ['FIREBASE_KEY', 'FIREBASE_DB_URL', 'API_KEY'];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length) {
  console.error('❌ חסרים משתני סביבה:', missing.join(', '));
  process.exit(1);
}

const VALID_BRANCHES = ['shfayim', 'tel_mond'];

// ---------- אתחול Firebase ----------
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_KEY.trim());
  // הדבקה בממשק של Render לפעמים משאירה את שורות המפתח כ-"\\n" מילולי במקום ירידת שורה אמיתית -> חתימה לא תקפה
  if (serviceAccount.private_key && serviceAccount.private_key.includes('\\n')) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\+n/g, '\n');
  }
  // לוג אבחון בלבד - מזהה המפתח (לא המפתח עצמו) כדי לוודא שנטען המפתח הנכון
  console.log('🔑 Firebase key:', serviceAccount.project_id, '| key id', String(serviceAccount.private_key_id || '').slice(0, 8), '| pem ok:', /-----BEGIN PRIVATE KEY-----\n/.test(serviceAccount.private_key || ''));
} catch (err) {
  console.error('❌ FIREBASE_KEY אינו JSON תקין:', err.message);
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: process.env.FIREBASE_DB_URL,
});

const db = admin.database();

// ---------- Express App ----------
const app = express();
// Render מריץ מאחורי proxy - בלי זה כל הלקוחות נראים כ-IP אחד וה-Rate Limit חוסם את כולם יחד
app.set('trust proxy', 1);
app.use(cors());
// rawBody נשמר לצורך אימות חתימת הוובהוק של חברת הסליקה (HMAC מחושב על הגוף המקורי, לא על ה-JSON המפוענח)
app.use(express.json({ limit: '5mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// לוגים בסיסיים לכל בקשה
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(
      `${new Date().toISOString()} ${req.method} ${req.originalUrl.replace(/([?&]api_key=)[^&]*/i, '$1***')} -> ${res.statusCode} (${Date.now() - start}ms)`
    );
  });
  next();
});

// הגנת Rate Limiting
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Rate limit exceeded. נסה שוב בעוד רגע.' },
});
app.use(limiter);

// מונה שגיאות שרת יומי לאנליטיקה (רק ספירה, בלי פרטים)
const analytics = require('./analytics');
app.use(analytics.serverErrorCounter(db));

// אימות API Key - מתקבל גם כ-header וגם כפרמטר בכתובת (?api_key=...) לצורך תאימות
// עם מערכות שלא תומכות בשליחת headers מותאמים (כמו קישור ישיר להורדת קובץ).
//
// בנוסף: פאנל הניהול באפליקציה שולח טוקן התחברות של Firebase (Authorization: Bearer <idToken>)
// במקום מפתח קבוע - כך שהמפתח לא צריך להופיע בקוד הגלוי של האתר.
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@beit-habira-retail.local').toLowerCase();

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.api_key;
  if (key && safeEqual(key, process.env.API_KEY)) return next();

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    try {
      const decoded = await admin.auth().verifyIdToken(authHeader.slice(7));
      if (decoded && String(decoded.email || '').toLowerCase() === ADMIN_EMAIL) {
        req.adminUid = decoded.uid;
        return next();
      }
    } catch (err) {
      // טוקן לא תקף/פג תוקף - נופלים ל-401 למטה
    }
  }
  return res.status(401).json({ error: 'Unauthorized - API key חסר או שגוי' });
}

// ---------- Health Check (ללא אימות) ----------
app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'beit-habira-api', time: new Date().toISOString() });
});
const { buildHealth } = require('./health');
app.get('/health', (req, res) => {
  res.json(buildHealth());
});

// ================= תשלומים (PayPlus) - ציבורי, נגיש ללקוחות מהאפליקציה =================
//
// TODO לפני הפעלה בפועל:
//   1. להירשם ל-PayPlus, ליצור "עמוד תשלום" (Payment Page) בדשבורד שלהם
//   2. להגדיר ב-Render 3 משתני סביבה: PAYPLUS_API_KEY, PAYPLUS_SECRET_KEY, PAYPLUS_PAGE_UID
//   3. לבדוק מול הדוגמה שהם נותנים בדשבורד שלהם ששמות השדות בגוף הבקשה תואמים בדיוק -
//      תיעוד ה-API עשוי להשתנות, ואין לי דרך לבדוק את זה מולם בפועל בלי מפתחות אמיתיים.

const PAYPLUS_BASE = 'https://restapi.payplus.co.il/api/v1.0';

function paymentsConfigured() {
  return !!(process.env.PAYPLUS_API_KEY && process.env.PAYPLUS_SECRET_KEY && process.env.PAYPLUS_PAGE_UID);
}

// POST /payments/create-link  body: { branch, orderId }
// שים לב: הסכום נלקח מתוך ההזמנה השמורה ב-Firebase (לא מהלקוח!) - כדי שאי אפשר יהיה
// לשנות מחיר בצד הלקוח ולשלם פחות.
app.post('/payments/create-link', express.json(), async (req, res) => {
  try {
    if (!paymentsConfigured()) {
      return res.status(503).json({ error: 'סליקה עדיין לא מוגדרת בשרת (חסרים מפתחות PayPlus)' });
    }
    const { branch, orderId } = req.body || {};
    if (!branch || !orderId) return res.status(400).json({ error: 'branch ו-orderId חובה' });
    if (!VALID_BRANCHES.includes(branch)) return res.status(400).json({ error: 'branch לא תקין' });

    const orderSnap = await db.ref(`pickupOrders/${branch}/${orderId}`).once('value');
    const order = orderSnap.val();
    if (!order) return res.status(404).json({ error: 'הזמנה לא נמצאה' });
    if (order.paymentStatus === 'paid') return res.status(409).json({ error: 'ההזמנה כבר שולמה' });

    const origin = req.headers.origin || `https://${req.headers.host}`;

    const payload = {
      payment_page_uid: process.env.PAYPLUS_PAGE_UID,
      amount: order.totalAmount,
      currency_code: 'ILS',
      more_info: `${branch}:${orderId}`, // נשתמש בזה בוובהוק כדי לדעת לאיזו הזמנה זה שייך
      refURL_success: `${origin}/index.html?branch=${branch}&paymentOrderId=${orderId}&paymentStatus=success`,
      refURL_failure: `${origin}/index.html?branch=${branch}&paymentOrderId=${orderId}&paymentStatus=failure`,
      refURL_callback: `${req.protocol}://${req.headers.host}/payments/webhook`,
    };
    // חיוב מושהה (J5): הלקוח מאשר מסגרת, והחיוב בפועל נעשה מהניהול אחרי שההזמנה מוכנה (בסכום הסופי).
    // מופעל ע"י PAYPLUS_DEFERRED=1 ב-Render. TODO בהפעלה: לאמת מול PayPlus את הערך של charge_method ל-J5.
    if (process.env.PAYPLUS_DEFERRED === '1') payload.charge_method = 2;

    const ppRes = await fetch(`${PAYPLUS_BASE}/PaymentPages/generateLink`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-key': process.env.PAYPLUS_API_KEY,
        'secret-key': process.env.PAYPLUS_SECRET_KEY,
      },
      body: JSON.stringify(payload),
    });
    const ppData = await ppRes.json();
    if (!ppRes.ok || !ppData || !ppData.data || !ppData.data.payment_page_link) {
      console.error('PayPlus generateLink failed:', JSON.stringify(ppData));
      return res.status(502).json({ error: 'יצירת קישור תשלום נכשלה', details: ppData });
    }

    res.json({ paymentUrl: ppData.data.payment_page_link });
  } catch (err) {
    console.error('POST /payments/create-link error:', err.message);
    res.status(502).json({ error: 'שגיאה ביצירת קישור תשלום', details: err.message });
  }
});

// POST /payments/webhook - PayPlus קוראים לזה שרת-לשרת אחרי תשלום (מקור האמת - לא לסמוך על הפניית success בלבד)
app.post('/payments/webhook', express.json(), async (req, res) => {
  try {
    const body = req.body || {};

    // אימות חתימה: PayPlus שולחים header בשם hash = Base64(HMAC-SHA256(גוף הבקשה, SECRET_KEY)).
    // TODO בהפעלה: לוודא מול עמוד התיעוד בדשבורד PayPlus ששם ה-header והקידוד זהים.
    if (!process.env.PAYPLUS_SECRET_KEY) {
      console.warn('PayPlus webhook נדחה - סליקה לא מוגדרת');
      return res.status(503).json({ received: false });
    }
    const expected = crypto.createHmac('sha256', process.env.PAYPLUS_SECRET_KEY)
      .update(req.rawBody || Buffer.from(JSON.stringify(body))).digest('base64');
    const received = req.headers.hash || '';
    if (!received || !safeEqual(received, expected)) {
      console.warn('PayPlus webhook נדחה - חתימה לא תקפה');
      return res.status(401).json({ received: false });
    }
    // לא מדפיסים את כל הגוף ללוג (עלול לכלול פרטי משלם)
    console.log('PayPlus webhook received for:', body.more_info || (body.data && body.data.more_info) || '?');

    // TODO: לבדוק מול פלט אמיתי מהם את שמות השדות המדויקים (status_code/transaction_type וכו')
    const moreInfo = body.more_info || (body.data && body.data.more_info) || '';
    const [branch, orderId] = String(moreInfo).split(':');
    const isApproved = body.transaction_type === 'Approved' || body.status_code === '000' || body.status === 'approved';

    if (branch && orderId && VALID_BRANCHES.includes(branch)) {
      // Idempotency: הזמנה שכבר סומנה 'paid' לא נדרסת ע"י וובהוק כפול/מאוחר (למשל 'failed' שמגיע אחרי 'paid')
      const current = (await db.ref(`pickupOrders/${branch}/${orderId}/paymentStatus`).once('value')).val();
      if (current === 'paid') return res.json({ received: true, duplicate: true });
      const d = body.data || body;
      const deferred = process.env.PAYPLUS_DEFERRED === '1';
      const upd = {
        paymentStatus: isApproved ? (deferred ? 'authorized' : 'paid') : 'failed',
        paymentUpdatedAt: Date.now(),
        paymentRaw: body,
      };
      if (isApproved && deferred) {
        upd.transactionUid = d.transaction_uid || body.transaction_uid || null;
        upd.authorizedAmount = Number(d.amount || body.amount) || null;
      }
      await db.ref(`pickupOrders/${branch}/${orderId}`).update(upd);
    }
    res.json({ received: true });
  } catch (err) {
    console.error('POST /payments/webhook error:', err.message);
    res.status(200).json({ received: true }); // תמיד 200 לוובהוק, כדי שלא ינסו שוב ושוב על שגיאה אצלנו
  }
});

// POST /payments/capture  body: { branch, orderId }  (מנהל בלבד)
// חיוב בפועל של מסגרת שאושרה (J5) - בסכום הנוכחי של ההזמנה אחרי עריכה, ולא יותר מהמסגרת.
app.post('/payments/capture', requireApiKey, express.json(), async (req, res) => {
  try {
    if (!paymentsConfigured()) return res.status(503).json({ error: 'הסליקה עדיין לא מחוברת (ממתין להגדרת PayPlus)' });
    const { branch, orderId } = req.body || {};
    if (!VALID_BRANCHES.includes(branch) || !orderId) return res.status(400).json({ error: 'branch ו-orderId חובה' });
    const ref = db.ref(`pickupOrders/${branch}/${orderId}`);
    const order = (await ref.once('value')).val();
    if (!order) return res.status(404).json({ error: 'הזמנה לא נמצאה' });
    if (order.paymentStatus === 'paid') return res.status(409).json({ error: 'ההזמנה כבר חויבה' });
    if (order.paymentStatus !== 'authorized' || !order.transactionUid) return res.status(409).json({ error: 'אין להזמנה מסגרת מאושרת לחיוב' });
    const amount = Math.round(Number(order.totalAmount || 0) * 100) / 100;
    if (!(amount > 0)) return res.status(400).json({ error: 'סכום לא תקין' });
    if (order.authorizedAmount && amount > Number(order.authorizedAmount)) return res.status(400).json({ error: 'הסכום גבוה מהמסגרת שאושרה' });
    // TODO בהפעלה: לאמת מול תיעוד PayPlus את שם ה-endpoint והשדות
    const ppRes = await fetch(`${PAYPLUS_BASE}/Transactions/ChargeByTransactionUID`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': process.env.PAYPLUS_API_KEY, 'secret-key': process.env.PAYPLUS_SECRET_KEY },
      body: JSON.stringify({ transaction_uid: order.transactionUid, amount }),
    });
    const ppData = await ppRes.json().catch(() => ({}));
    const ok = ppRes.ok && ppData && ppData.results && ppData.results.status === 'success';
    if (!ok) {
      console.error('PayPlus capture failed:', JSON.stringify(ppData).slice(0, 500));
      return res.status(502).json({ error: 'החיוב נכשל מול PayPlus', details: ppData && ppData.results });
    }
    await ref.update({ paymentStatus: 'paid', paidAmount: amount, paidAt: Date.now(), paymentUpdatedAt: Date.now() });
    res.json({ ok: true, amount });
  } catch (err) {
    console.error('POST /payments/capture error:', err.message);
    res.status(500).json({ error: 'שגיאה בחיוב', details: err.message });
  }
});

// ================= התראת פוש על הזמנה חדשה - ציבורי (נקרא מהלקוח מיד אחרי יצירת הזמנה) =================
// ================= יצירת הזמנה - כל התמחור מחושב כאן, בשרת, לא נסמך על שום מחיר שהלקוח שלח =================
// הלקוח שולח רק barcode+qty לכל פריט. השרת שולף את הקטלוג האמיתי ואת סטטוס המועדון האמיתי,
// ומחשב את המחיר בעצמו - כך שאי אפשר לזייף isClubPrice/unitPrice מהדפדפן.
function isPromoActiveServer(promo) {
  if (!promo || !promo.type) return false;
  if (!(Number(promo.val) > 0)) return false; // מבצע בלי ערך (למשל 2 ב-0) לא נחשב - מונע הזמנה בחינם
  const now = Date.now();
  if (promo.from && new Date(promo.from).getTime() > now) return false;
  if (promo.to && new Date(promo.to).getTime() < now) return false;
  // ימים בשבוע כמו במנוע: "123456" = ראשון עד שישי (1=ראשון ... 7=שבת), לפי שעון ישראל
  if (promo.days) {
    const wd = { Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7 }[new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short' })];
    if (wd && !String(promo.days).includes(String(wd))) return false;
  }
  return true;
}
// מבצע מועדון (clubPromo) גובר על המבצע הרגיל רק כשהלקוח חבר מועדון מאומת ומבצע המועדון פעיל
// הנחת מועדון באחוזים (למשל 5% ליינות) לא גוברת על מבצע רגיל פעיל - בדיוק כמו באפליקציה
function effectivePromo(product, isClubMember) {
  if (!product) return null;
  const cp = product.clubPromo;
  if (isClubMember && isPromoActiveServer(cp)) {
    if (cp.type === 'pct' && isPromoActiveServer(product.promo)) return product.promo;
    return cp;
  }
  return product.promo;
}
// ================= מייל אישור הזמנה (Gmail SMTP) =================
// משתני סביבה ב-Render: GMAIL_USER (כתובת), GMAIL_PASS (סיסמת אפליקציה בת 16 תווים מ-Google).
// אם הם לא מוגדרים - המייל פשוט לא נשלח, ההזמנה ממשיכה כרגיל.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BRANCH_NAMES = { shfayim: 'שפיים', tel_mond: 'תל מונד' };
const PAYMENT_STATUS_NAMES = { pending: 'ממתין לתשלום אונליין', paid: 'שולם', pay_at_pickup: 'תשלום באיסוף', failed: 'התשלום נכשל' };
let mailTransport = null;
function getMailTransport() {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_PASS) return null;
  if (!mailTransport) {
    mailTransport = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_PASS },
    });
  }
  return mailTransport;
}
function escHtml(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
async function sendOrderConfirmationEmail(orderId, order) {
  const useBrevo = !!process.env.BREVO_API_KEY;
  const transport = useBrevo ? null : getMailTransport();
  if (!useBrevo && !transport) {
    console.log('מייל אישור לא נשלח - BREVO_API_KEY (או GMAIL_USER/GMAIL_PASS) לא מוגדרים');
    return;
  }
  const shortId = order.orderNumber ? String(order.orderNumber) : String(orderId).slice(-6).toUpperCase();
  const rows = (order.items || []).map((it) => `
    <tr>
      <td style="padding:8px;border-bottom:1px solid #eee;">${escHtml(it.name)}</td>
      <td style="padding:8px;border-bottom:1px solid #eee;text-align:center;">${it.weighed ? (it.actualWeightGr || (it.qty || 0) * 100) + ' גרם' + (it.actualWeightGr ? '' : ' (משוער)') : it.qty}</td>
      <td style="padding:8px;border-bottom:1px solid #eee;text-align:left;">₪${Number(it.lineTotal || 0).toFixed(2)}</td>
    </tr>`).join('');
  const html = `<!DOCTYPE html><html dir="rtl" lang="he"><body style="margin:0;background:#f5f3ef;font-family:Arial,sans-serif;direction:rtl;">
  <div style="max-width:560px;margin:0 auto;background:#fff;padding:24px;">
    <h2 style="margin:0 0 6px;">תודה על ההזמנה, ${escHtml(order.customerName)}!</h2>
    <p style="margin:0 0 16px;color:#555;">ההזמנה התקבלה בבית הבירה והיין - סניף ${escHtml(BRANCH_NAMES[order.branch] || order.branch)}</p>
    <p style="margin:0 0 4px;"><b>מספר הזמנה:</b> ${escHtml(shortId)}</p>
    <p style="margin:0 0 4px;"><b>איסוף:</b> ${escHtml(order.pickupDay || '')} ${escHtml(order.pickupSlot || '')}</p>
    <p style="margin:0 0 16px;"><b>תשלום:</b> ${escHtml(PAYMENT_STATUS_NAMES[order.paymentStatus] || order.paymentStatus)}</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
      <tr style="background:#f0ece4;"><th style="padding:8px;text-align:right;">מוצר</th><th style="padding:8px;">כמות</th><th style="padding:8px;text-align:left;">מחיר</th></tr>
      ${rows}
    </table>
    <p style="font-size:17px;margin:16px 0;"><b>סה"כ: ₪${Number(order.totalAmount || 0).toFixed(2)}</b></p>
    <p style="color:#888;font-size:12px;margin-top:24px;">⚠️ צריכה מופרזת של אלכוהול מסכנת חיים ומזיקה לבריאות!</p>
  </div></body></html>`;
  const subject = `אישור הזמנה ${shortId} - בית הבירה והיין`;
  if (useBrevo) {
    // Brevo דרך HTTPS (פורט 443) - Render חוסם SMTP בשרת החינמי, אז Gmail ישיר נכשל ב-Connection timeout
    const senderEmail = process.env.EMAIL_FROM || process.env.GMAIL_USER;
    if (!senderEmail) { console.log('מייל אישור לא נשלח - חסר EMAIL_FROM (כתובת השולח המאומתת ב-Brevo)'); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { name: 'בית הבירה והיין', email: senderEmail }, to: [{ email: order.customerEmail }], subject, htmlContent: html }),
        signal: ctrl.signal,
      });
      if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 200)}`);
    } finally { clearTimeout(timer); }
  } else {
    await transport.sendMail({ from: `"בית הבירה והיין" <${process.env.GMAIL_USER}>`, to: order.customerEmail, subject, html });
  }
  console.log('📧 מייל אישור נשלח להזמנה', shortId, useBrevo ? '(Brevo)' : '(Gmail)');
}

// POST /create-order  body: { branch, items:[{barcode,qty}], pickupDay, pickupSlot, customerName, customerPhone, customerEmail, marketingConsent, payNow }
app.post('/create-order', express.json(), async (req, res) => {
  try {
    const { branch, items, pickupDay, pickupSlot, customerName, customerPhone, customerEmail, marketingConsent, payNow, campaignId } = req.body || {};
    if (!branch || !VALID_BRANCHES.includes(branch)) return res.status(400).json({ error: 'branch לא תקף' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items חובה' });
    if (!pickupSlot) return res.status(400).json({ error: 'pickupSlot חובה' });
    if (!customerName || !String(customerName).trim()) return res.status(400).json({ error: 'customerName חובה' });
    const phoneDigits = String(customerPhone || '').replace(/\D/g, '');
    if (phoneDigits.length < 9) return res.status(400).json({ error: 'customerPhone לא תקין' });

    const retailSnap = await db.ref(`retail/${branch}`).once('value');
    const retailData = retailSnap.val() || {};

    // חברות מועדון אמיתית - נבדקת כאן, לא נסמכים על שום דגל שהלקוח שלח
    // נרמול לפורמט של רשימת המועדון (05XXXXXXXX) - כדי שלקוח שהקליד +972 / בלי 0 עדיין יזוהה
    let clubPhone = phoneDigits;
    if (clubPhone.startsWith('00972')) clubPhone = clubPhone.slice(5); else if (clubPhone.startsWith('972')) clubPhone = clubPhone.slice(3);
    if (clubPhone.length === 9 && !clubPhone.startsWith('0')) clubPhone = '0' + clubPhone;
    const memberSnap = await db.ref(`clubMembers/${skKey(clubPhone)}`).once('value');
    const memberData = memberSnap.val();
    const isClubMember = !!(memberData && memberData.active !== false);
    // הנחת מועדון לפי קטגוריה (למשל יינות 5%, גבינות 10%) - זהה לחישוב באפליקציה (finalPriceOf).
    // חלה רק כשאין מבצע פעיל על המוצר ("בלי כפל מבצעים"), ולוקחים את הזול מבינה לבין מחיר מועדון ידני.
    let clubCatDiscounts = {}, catParents = {};
    if (isClubMember) {
      const [ccdSnap, hierSnap] = await Promise.all([
        db.ref(`clubCategoryDiscounts/${branch}`).once('value'),
        db.ref(`retailCategoryHierarchy/${branch}`).once('value'),
      ]);
      clubCatDiscounts = ccdSnap.val() || {};
      catParents = hierSnap.val() || {};
    }
    const topCatOf = (cat) => { let cur = cat; const seen = new Set(); while (catParents[skKey(cur)] && !seen.has(cur)) { seen.add(cur); cur = catParents[skKey(cur)]; } return cur; };

    const orderItems = [];
    for (const reqItem of items) {
      const barcode = reqItem && reqItem.barcode;
      const qty = parseInt(reqItem && reqItem.qty, 10);
      if (!barcode || !qty || qty <= 0) continue;
      if (qty > 999) return res.status(400).json({ error: 'כמות לא תקינה' });
      const product = retailData[barcode];
      if (!product || !(product.price > 0) || product.inStock === false) {
        return res.status(409).json({ error: `המוצר "${product ? product.name : barcode}" כבר לא זמין`, unavailableBarcode: barcode, unavailableName: product ? product.name : barcode });
      }
      const regularPrice = product.price || 0;
      let priceAfterPromo = regularPrice;
      // מוצר שקיל: המחיר במוצר הוא לק"ג, ו-qty הוא מספר יחידות של 100 גרם. מבצעי כמות לא חלים על מוצרים שקילים.
      const isWeighed = !!product.weighed && !!(req.body && req.body.weighedV); // weighedV - רק אפליקציה מעודכנת שמכירה מוצרים שקילים (גרסה ישנה ממשיכה לעבוד כרגיל)
      let promo = effectivePromo(product, isClubMember);
      if (isWeighed && promo && (promo.type === 'mix' || promo.type === 'bundle')) promo = null;
      if (isPromoActiveServer(promo)) {
        if (promo.type === 'pct') priceAfterPromo = priceAfterPromo * (1 - (promo.val || 0) / 100);
        else if (promo.type === 'fixed') priceAfterPromo = promo.val || priceAfterPromo;
      }
      // הנחת מועדון באחוזים (למשל 5% ליינות) כשיש גם מבצע רגיל: במבצע מחיר/אחוז - הזול מביניהם; במבצע כמות - על היחידות שלא נכנסו לחבילה (מחושב בהמשך)
      const cpr = product.clubPromo;
      const clubPct = (isClubMember && cpr && cpr.type === 'pct' && isPromoActiveServer(cpr) && promo !== cpr) ? (Number(cpr.val) || 0) : 0;
      if (clubPct && isPromoActiveServer(promo) && (promo.type === 'fixed' || promo.type === 'pct')) {
        priceAfterPromo = Math.min(priceAfterPromo, regularPrice * (1 - clubPct / 100));
      }
      const clubPrice = product.clubPrice > 0 ? product.clubPrice : null;
      let useClubPrice = !!(isClubMember && clubPrice && clubPrice < priceAfterPromo);
      let appliedPrice = useClubPrice ? clubPrice : priceAfterPromo;
      if (isClubMember && !isPromoActiveServer(promo) && product.category && !product.noClubDiscount) {
        const cat = product.category, top = topCatOf(cat);
        const pct = Number(clubCatDiscounts[cat] ?? clubCatDiscounts[top] ?? 0) || 0;
        if (pct > 0) {
          const catPrice = regularPrice * (1 - pct / 100);
          if (catPrice < appliedPrice) { appliedPrice = catPrice; useClubPrice = true; }
        }
      }

      let lineTotal = appliedPrice * qty * (isWeighed ? 0.1 : 1);

      // מבצעי כמות: כל המוצרים עם אותו מבצע (אותה כמות ואותו מחיר) נספרים ביחד, גם אם הם מוצרים שונים
      const mixP = (!isWeighed && promo && (promo.type === 'mix' || promo.type === 'bundle') && isPromoActiveServer(promo) && Number(promo.qty) > 1) ? promo : null;
      if (mixP) lineTotal = regularPrice * qty;
      orderItems.push({
        ...(mixP && clubPct ? { _clubPct: clubPct, _used: 0 } : {}),
        ...(mixP ? { _mixKey: (mixP.type === 'bundle' ? 'q' : String(mixP.group || '').trim()) + '|' + mixP.qty + '|' + mixP.val, _mixQty: Number(mixP.qty), _mixVal: Number(mixP.val), _mixUnit: regularPrice, ...(mixP.type === 'mix' ? { mixGroup: String(mixP.group || '') } : {}) } : {}),
        barcode, name: product.name, qty,
        ...(isWeighed ? { weighed: true, estWeightGr: qty * 100 } : {}),
        unitPrice: appliedPrice, // שם השדה נשאר תואם למה שהקוד הקיים (מסך סטטוס, עריכת הזמנה) כבר קורא
        lineTotal,
        regularPrice, clubPrice: clubPrice || null,
        appliedPrice, isClubPrice: useClubPrice,
      });
    }
    if (!orderItems.length) return res.status(400).json({ error: 'אין פריטים תקפים בהזמנה' });

    // מבצע מיקס: כל היחידות מאותה קבוצה נספרות ביחד (למשל 5 ב-60 על בירות שונות).
    // היחידות היקרות נכנסות קודם לחבילות, וההנחה מתחלקת יחסית בין השורות. זהה לחישוב בסל באפליקציה.
    const mixGroups = {};
    orderItems.forEach((it, idx) => {
      if (!it._mixKey) return;
      const g = (mixGroups[it._mixKey] = mixGroups[it._mixKey] || { qty: it._mixQty, val: it._mixVal, units: [] });
      for (let i = 0; i < it.qty; i++) g.units.push({ idx, unit: it._mixUnit });
    });
    Object.values(mixGroups).forEach((g) => {
      const n = Math.floor(g.units.length / g.qty);
      if (!n) return;
      g.units.sort((a, b) => b.unit - a.unit);
      const chosen = g.units.slice(0, n * g.qty);
      chosen.forEach((u) => { if (orderItems[u.idx]._clubPct) orderItems[u.idx]._used += 1; });
      const sum = chosen.reduce((a, u) => a + u.unit, 0);
      const d = sum - n * g.val;
      if (!(d > 0)) return;
      const gd = {};
      chosen.forEach((u) => { gd[u.idx] = (gd[u.idx] || 0) + d * (u.unit / sum); });
      // עיגול לאגורות בלי לאבד אגורה - ההפרש נזקף לשורה הראשונה, כך שסך החבילה יוצא בדיוק
      const ks = Object.keys(gd); let acc = 0;
      ks.forEach((k) => { gd[k] = Math.round(gd[k] * 100) / 100; acc += gd[k]; });
      gd[ks[0]] = Math.round((gd[ks[0]] + (Math.round(d * 100) / 100 - acc)) * 100) / 100;
      ks.forEach((k) => { orderItems[k].lineTotal -= gd[k]; orderItems[k].mixApplied = true; });
    });
    // יחידות ממבצע כמות שלא השלימו חבילה - מקבלות את הנחת המועדון באחוזים
    orderItems.forEach((it) => {
      if (!it._clubPct) return;
      const left = Math.max(0, it.qty - (it._used || 0));
      if (left) { const d = left * it.regularPrice * it._clubPct / 100; it.lineTotal -= d; it.clubPctDiscount = Math.round(d * 100) / 100; }
    });
    orderItems.forEach((it) => { delete it._mixKey; delete it._mixQty; delete it._mixVal; delete it._mixUnit; delete it._clubPct; delete it._used; });

    const totalItems = orderItems.reduce((s, it) => s + (it.weighed ? 1 : it.qty), 0);
    // עיגול לאגורות - אחרת הנחת אחוזים יוצרת סכומים כמו 89.99999 (מגיעים גם לסליקה ולמייל)
    orderItems.forEach((it) => {
      it.unitPrice = Math.round(it.unitPrice * 100) / 100;
      it.appliedPrice = it.unitPrice;
      it.lineTotal = Math.round(it.lineTotal * 100) / 100;
    });
    const totalAmount = Math.round(orderItems.reduce((s, it) => s + it.lineTotal, 0) * 100) / 100;

    const order = {
      branch, items: orderItems, totalItems, totalAmount,
      pickupDay, pickupSlot,
      customerName: String(customerName).trim(), customerPhone: phoneDigits,
      status: 'new', paymentStatus: payNow ? 'pending' : 'pay_at_pickup',
      createdAt: Date.now(), createdAtISO: new Date().toISOString(),
      marketingConsent: !!marketingConsent,
    };
    if (isClubMember) order.clubMemberPhone = clubPhone;
    const email = String(customerEmail || '').trim().toLowerCase();
    if (email && EMAIL_RE.test(email)) order.customerEmail = email;

    // מספר הזמנה מספרי רץ לכל סניף (1001, 1002...) - טרנזקציה אטומית כך ששתי הזמנות במקביל לא יקבלו אותו מספר
    try {
      const tx = await db.ref(`orderCounters/${branch}`).transaction((cur) => (Number(cur) || 1000) + 1);
      if (tx.committed) order.orderNumber = tx.snapshot.val();
    } catch (e) {
      console.error('הקצאת מספר הזמנה נכשלה (ההזמנה תישמר בלי מספר):', e.message);
    }
    // שיוך להודעה שיווקית - אם הלקוח הגיע מלחיצה על הודעה ב-48 השעות האחרונות
    let attributedCampaign = null;
    if (campaignId) {
      try { if (await getActiveCampaign(branch, campaignId)) { attributedCampaign = campaignId; order.campaignId = campaignId; } } catch (e) {}
    }
    const ref = await db.ref(`pickupOrders/${branch}`).push(order);
    res.json({ ok: true, orderId: ref.key, order });
    if (attributedCampaign) {
      bumpCampaignStats(branch, attributedCampaign, { orders: 1, revenue: totalAmount }).catch((e) => console.error('campaign stats failed:', e.message));
    }

    // מייל אישור - אחרי שההזמנה נשמרה ואחרי שהלקוח קיבל תשובה. כישלון מייל לא משפיע על ההזמנה.
    if (order.customerEmail) {
      sendOrderConfirmationEmail(ref.key, order).catch((e) => console.error('מייל אישור נכשל (ההזמנה תקינה):', e.message));
    }
  } catch (err) {
    console.error('POST /create-order error:', err.message);
    res.status(500).json({ error: 'יצירת ההזמנה נכשלה, נסה שוב', details: err.message });
  }
});

// ================= ביטול הזמנה ע"י הלקוח - ציבורי, אבל מוגן בבדיקה שה-order קיים ובסטטוס 'new' בלבד =================
// POST /cancel-order  body: { branch, orderId }
// הלקוח יכול לבטל הזמנה רק אם היא בסטטוס 'new' (טרם התחיל טיפול בה)
app.post('/cancel-order', express.json(), async (req, res) => {
  try {
    const { branch, orderId, phoneLast4 } = req.body || {};
    if (!branch || !orderId || !VALID_BRANCHES.includes(branch)) {
      return res.status(400).json({ error: 'branch ו-orderId תקפים חובה' });
    }
    const last4 = String(phoneLast4 || '').replace(/\D/g, '');
    if (last4.length !== 4) {
      return res.status(400).json({ error: 'יש להזין 4 ספרות אחרונות של הטלפון' });
    }

    const orderRef = db.ref(`pickupOrders/${branch}/${orderId}`);
    const orderSnap = await orderRef.once('value');
    const order = orderSnap.val();

    if (!order) {
      return res.status(404).json({ error: 'הזמנה לא נמצאה' });
    }

    // אימות טלפון - רק מי שיודע את מספר הטלפון שבהזמנה יכול לבטל אותה
    if (!safeEqual(String(order.customerPhone || '').slice(-4), last4)) {
      return res.status(403).json({ error: 'מספר הטלפון לא תואם להזמנה' });
    }

    // ביטול מותר רק בסטטוס 'new'
    if ((order.status || 'new') !== 'new') {
      return res.status(409).json({ error: `לא ניתן לבטל הזמנה בסטטוס "${order.status || 'new'}" - יש לפנות לסניף` });
    }

    // עדכון ב-Firebase
    await orderRef.update({
      status: 'cancelled',
      cancelledAt: Date.now(),
      cancelledBy: 'customer',
    });

    // שידור התראה ללקוח (לא דורש API key כשהקוד שלנו קורא - זה בעצמו בתוך השרת)
    // אבל זה עדיף לעשות async - לא לחכות להתראה לפני תגובה ללקוח
    setImmediate(async () => {
      try {
        const tokensSnap = await db.ref(`customerPushTokens/${branch}/${orderId}`).once('value');
        const tokensData = tokensSnap.val() || {};
        const entries = Object.entries(tokensData).filter(([k, t]) => t && t.token);
        const tokens = entries.map(([k, t]) => t.token);

        if (tokens.length > 0) {
          const message = {
            notification: {
              title: 'בית הבירה והיין',
              body: 'ההזמנה שלך בוטלה בהצלחה',
            },
            data: { orderId: String(orderId), branch: String(branch), type: 'order-cancelled' },
            tokens,
          };
          const result = await admin.messaging().sendEachForMulticast(message);

          // ניקוי טוקנים לא תקפים
          const invalidKeys = [];
          result.responses.forEach((r, i) => {
            if (!r.success && r.error && ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(r.error.code)) {
              invalidKeys.push(entries[i][0]);
            }
          });
          if (invalidKeys.length) {
            const cleanup = {};
            invalidKeys.forEach((k) => { cleanup[k] = null; });
            await db.ref(`customerPushTokens/${branch}/${orderId}`).update(cleanup);
          }
        }
      } catch (notifyErr) {
        console.error('Error sending cancel notification:', notifyErr.message);
        // לא משנה אם ההתראה נכשלה - הביטול כבר בוצע
      }
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('POST /cancel-order error:', err.message);
    res.status(500).json({ error: 'ביטול ההזמנה נכשל, נסה שוב', details: err.message });
  }
});

//
// למה ציבורי ולא מוגן ב-API Key: הלקוח עצמו (לא admin) הוא זה שיוצר את ההזמנה ומודיע עליה.
// ה-endpoint רק שולח התראה - לא חושף/משנה נתונים רגישים, ומאמת שההזמנה אכן קיימת ב-Firebase לפני השליחה.
//
// POST /notify-new-order?api_key=...  body: { branch, orderId }
// ציבורי - בלי API Key (המפתח לא אמור להיות בקוד של הלקוח). ההגנה: ההזמנה חייבת להיות קיימת,
// חדשה (עד 30 דקות), ולא קיבלה כבר התראה - כך שאי אפשר להציף את הניהול בהתראות או לספור רכישה פעמיים בכרטיס הלקוח.
app.post('/notify-new-order', async (req, res) => {
  try {
    const { branch, orderId } = req.body || {};
    console.log('📢 [/notify-new-order] Received:', { branch, orderId });
    if (!branch || !orderId || !VALID_BRANCHES.includes(branch)) {
      return res.status(400).json({ error: 'branch ו-orderId תקפים חובה' });
    }
    // מוודאים שההזמנה אכן קיימת (לא סתם שולחים התראות שרירותיות)
    const orderSnap = await db.ref(`pickupOrders/${branch}/${orderId}`).once('value');
    const order = orderSnap.val();
    if (!order) return res.status(404).json({ error: 'הזמנה לא נמצאה' });
    if (order.adminNotifiedAt) return res.json({ ok: true, sent: 0, note: 'כבר נשלחה התראה להזמנה הזו' });
    if (!order.createdAt || Date.now() - order.createdAt > 30 * 60 * 1000) {
      return res.status(409).json({ error: 'ההזמנה ישנה מדי להתראה' });
    }
    await db.ref(`pickupOrders/${branch}/${orderId}`).update({ adminNotifiedAt: Date.now() });

    const tokensSnap = await db.ref(`adminPushTokens/${branch}`).once('value');
    const tokensData = tokensSnap.val() || {};
    const entries = Object.entries(tokensData).filter(([k, t]) => t && t.token); // [deviceKey, {token,...}]
    const tokens = entries.map(([k, t]) => t.token);

    console.log('📝 Found', tokens.length, 'admin tokens');
    if (!tokens.length) {
      return res.json({ ok: true, sent: 0, note: 'אין מכשירי admin רשומים להתראות בסניף הזה' });
    }

    const message = {
      notification: {
        title: 'הזמנה חדשה 🔔',
        body: `${order.orderNumber ? '#' + order.orderNumber + ' · ' : ''}${order.customerName || 'לקוח'} · ₪${(order.totalAmount || 0).toFixed(2)} · ${(order.items || []).length} פריטים`,
      },
      data: { orderId: String(orderId), branch: String(branch), type: 'new-order' },
      tokens,
    };
    console.log('📤 Sending FCM...');
    const result = await admin.messaging().sendEachForMulticast(message);

    // מנקים מזהי מכשיר שכבר לא תקפים (המשתמש הסיר הרשאה/מחק את האפליקציה) כדי לא לצבור זבל
    const invalidKeys = [];
    result.responses.forEach((r, i) => {
      if (!r.success && r.error && ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(r.error.code)) {
        invalidKeys.push(entries[i][0]); // המפתח האמיתי (deviceId), לא הטוקן
      }
    });
    if (invalidKeys.length) {
      const cleanup = {};
      invalidKeys.forEach((k) => { cleanup[k] = null; });
      await db.ref(`adminPushTokens/${branch}`).update(cleanup);
    }
    console.log('✅ Sent:', result.successCount, 'Failed:', result.failureCount,
      result.responses.filter((r) => !r.success).map((r) => r.error && r.error.code).join(',') || '');

    // עדכון כרטיס לקוח (customerProfiles) - עכשיו נעשה כאן, בצד השרת, במקום שהלקוח יכתוב ישירות ל-Firebase.
    // זה מאפשר לנעול את הנתיב הזה מכתיבה אנונימית ישירה בלי לשבור את התכונה עצמה.
    try {
      const phoneKey = skKey(order.customerPhone || '');
      if (phoneKey) {
        const retailSnap = await db.ref(`retail/${branch}`).once('value');
        const retailData = retailSnap.val() || {};
        const updates = {
          name: order.customerName || '',
          phone: order.customerPhone || '',
          lastOrderAt: Date.now(),
          totalOrders: admin.database.ServerValue.increment(1),
          totalSpent: admin.database.ServerValue.increment(order.totalAmount || 0),
        };
        (order.items || []).forEach((item) => {
          const product = retailData[item.barcode];
          const category = product && product.category;
          if (category) updates[`categoryCounts/${skKey(category)}`] = admin.database.ServerValue.increment(item.weighed ? 1 : (item.qty || 1));
        });
        await db.ref(`customerProfiles/${branch}/${phoneKey}`).update(updates);
      }
    } catch (profileErr) {
      console.error('עדכון כרטיס לקוח נכשל (ההזמנה עצמה תקינה):', profileErr.message);
    }

    res.json({ ok: true, sent: result.successCount, failed: result.failureCount });
  } catch (err) {
    console.error('POST /notify-new-order error:', err.message);
    // לעולם לא נכשיל את יצירת ההזמנה בגלל שגיאת התראה - הלקוח כבר קיבל אישור הזמנה
    res.status(200).json({ ok: false, error: err.message });
  }
});

// (הועבר לכאן - לפני בדיקת ה-API Key - כי הלקוח קורא לנתיבים האלה בלי מפתח. קודם הם החזירו 401 והתראות ללקוחות לא נרשמו)
// ================= רישום הסכמה שיווקית - ציבורי (לקוח אנונימי), אבל דרך השרת לא כתיבה ישירה =================
// טוקן ה-FCM עצמו חייב להיווצר בדפדפן (API של הדפדפן), אבל השמירה ל-Firebase עוברת כאן,
// כדי שהלקוח לא יצטרך הרשאת כתיבה ישירה לנתיב marketingPushTokens.
// ================= סטטיסטיקת הודעות שיווקיות (נשלח / הגיע / לחצו / הזמינו) =================
// הנתונים נשמרים ב-promoSlides/{branch}/campaigns/{id}/stats - קריא לכולם (מספרים בלבד), כתיבה רק מהשרת.
// הספירה אנונימית - לא נשמר מי לחץ, רק כמה.
const CAMPAIGN_ID_RE = /^[A-Za-z0-9_-]{10,40}$/;
async function getActiveCampaign(branch, campaignId, maxAgeDays = 14) {
  if (!VALID_BRANCHES.includes(branch) || !CAMPAIGN_ID_RE.test(String(campaignId || ''))) return null;
  const snap = await db.ref(`promoSlides/${branch}/campaigns/${campaignId}`).once('value');
  const c = snap.val();
  if (!c || c.test) return null;
  if (!c.createdAt || Date.now() - c.createdAt > maxAgeDays * 24 * 60 * 60 * 1000) return null;
  return c;
}
function bumpCampaignStats(branch, campaignId, fields) {
  return db.ref(`promoSlides/${branch}/campaigns/${campaignId}/stats`).transaction((cur) => {
    const st = cur || {};
    Object.entries(fields).forEach(([k, v]) => { st[k] = Math.round(((Number(st[k]) || 0) + v) * 100) / 100; });
    return st;
  });
}
// POST /campaign-event  body: { branch, campaignId, type: 'delivered' | 'click' }  - ציבורי (נקרא מה-Service Worker ומהאפליקציה)
app.post('/campaign-event', express.json(), async (req, res) => {
  try {
    const { branch, campaignId, type } = req.body || {};
    if (!['delivered', 'click'].includes(type)) return res.status(400).json({ error: 'type לא תקף' });
    const c = await getActiveCampaign(branch, campaignId);
    if (!c) return res.json({ ok: false });
    await bumpCampaignStats(branch, campaignId, { [type]: 1 });
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /campaign-event error:', err.message);
    res.status(200).json({ ok: false });
  }
});

// POST /register-marketing-token  body: { branch, phone, deviceId, token }
app.post('/register-marketing-token', express.json(), async (req, res) => {
  try {
    const { branch, phone, deviceId, token } = req.body || {};
    if (!branch || !phone || !deviceId || !token || !VALID_BRANCHES.includes(branch)) {
      return res.status(400).json({ error: 'branch, phone, deviceId ו-token תקפים חובה' });
    }
    await db.ref(`marketingPushTokens/${branch}/${skKey(phone)}/${deviceId}`).set({ token, consentedAt: Date.now() });
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /register-marketing-token error:', err.message);
    res.status(200).json({ ok: false, error: err.message }); // לא נכשיל את חוויית הלקוח בגלל זה
  }
});

// אותו עיקרון - התראה על הזמנה ספציפית ("קבל התראה כשההזמנה מוכנה")
// POST /register-order-token  body: { branch, orderId, deviceId, token }
app.post('/register-order-token', express.json(), async (req, res) => {
  try {
    const { branch, orderId, deviceId, token } = req.body || {};
    if (!branch || !orderId || !deviceId || !token || !VALID_BRANCHES.includes(branch)) {
      return res.status(400).json({ error: 'branch, orderId, deviceId ו-token תקפים חובה' });
    }
    // מוודאים שההזמנה אכן קיימת - לא נרשום טוקן להזמנה שלא קיימת
    const orderSnap = await db.ref(`pickupOrders/${branch}/${orderId}`).once('value');
    if (!orderSnap.val()) return res.status(404).json({ error: 'הזמנה לא נמצאה' });
    await db.ref(`customerPushTokens/${branch}/${orderId}/${deviceId}`).set({ token, createdAt: Date.now() });
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /register-order-token error:', err.message);
    res.status(200).json({ ok: false, error: err.message });
  }
});

// ======================================================================
// אימות צוות (מערכת ספקים /orders + מערכת משימות /tasks) — הצעה, לא פורסם
// השרת מאמת קוד מנהל / סיסמת עובד מול Firebase (Admin SDK) ומחזיר Custom Token
// עם הרשאות (claims). פרטי ההתחברות לא נמצאים בקוד צד לקוח ולא קריאים ללקוח.
// ======================================================================
const staffLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10, // 10 ניסיונות ל-15 דקות לכל IP — מונע ניחוש של קוד בן 4 ספרות
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'יותר מדי ניסיונות התחברות. נסה שוב בעוד 15 דקות.' },
});
const staffPinLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, standardHeaders: true, legacyHeaders: false, message: { error: 'יותר מדי ניסיונות. נסה שוב בעוד 15 דקות.' } });
const SAFE_ID = /^[-_A-Za-z0-9]{1,40}$/;

// רשימת שמות עובדים פעילים למסך ההתחברות — רק id + name (בלי סיסמאות/תפקידים)
app.get('/staff/workers', async (req, res) => {
  try {
    const branch = String(req.query.branch || '');
    if (!VALID_BRANCHES.includes(branch)) return res.status(400).json({ error: 'branch לא תקף' });
    const v = (await db.ref(`workers/${branch}`).once('value')).val() || {};
    const list = Object.entries(v)
      .filter(([, w]) => w && w.active !== false)
      .map(([id, w]) => ({ id, name: String(w.name || '') }));
    res.json({ ok: true, workers: list });
  } catch (err) {
    console.error('GET /staff/workers error:', err.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// POST /staff/login  body: { app:'orders'|'tasks', branch, role:'manager'|'worker', workerId, secret }
app.post('/staff/login', staffLoginLimiter, express.json(), async (req, res) => {
  try {
    const { app: staffApp, branch, role, workerId, secret } = req.body || {};
    if (!['orders', 'tasks'].includes(staffApp)) return res.status(400).json({ error: 'app לא תקף' });
    if (!secret) return res.status(400).json({ error: 'חסר קוד/סיסמה' });

    let uid, claims, name = '';
    if (staffApp === 'tasks' || role === 'manager') {
      const pin = (await db.ref('config/managerPin').once('value')).val();
      if (!pin) return res.status(503).json({ error: 'קוד מנהל לא מוגדר' }); // אין יותר ברירת מחדל 1234
      if (!safeEqual(String(secret), String(pin))) return res.status(401).json({ error: 'קוד שגוי' });
      if (staffApp === 'tasks') { uid = 'staff-tasks'; claims = { staff: 'tasks', staffRole: 'owner' }; }
      else { uid = 'staff-owner'; claims = { staff: 'orders', staffRole: 'owner' }; }
    } else {
      if (!VALID_BRANCHES.includes(branch) || !SAFE_ID.test(String(workerId || ''))) return res.status(400).json({ error: 'פרטים לא תקפים' });
      const w = (await db.ref(`workers/${branch}/${workerId}`).once('value')).val();
      if (!w || w.active === false) return res.status(401).json({ error: 'המשתמש הזה לא פעיל' });
      if (!w.password || !safeEqual(String(secret), String(w.password))) return res.status(401).json({ error: 'סיסמה שגויה' });
      uid = `staff-${branch}-${workerId}`;
      claims = { staff: 'orders', staffRole: w.role === 'store_manager' ? 'store_manager' : 'worker', branch, wid: workerId };
      name = String(w.name || '');
      db.ref(`workers/${branch}/${workerId}/lastLogin`).set(new Date().toISOString()).catch(() => {});
    }
    const token = await admin.auth().createCustomToken(uid, claims);
    res.json({ ok: true, token, staffRole: claims.staffRole, name });
  } catch (err) {
    console.error('POST /staff/login error:', err.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// POST /staff/change-pin  (Authorization: Bearer <idToken של בעל העסק>)  body: { current, next }
app.post('/staff/change-pin', staffPinLimiter, express.json(), async (req, res) => {
  try {
    const h = req.headers.authorization || '';
    const decoded = h.startsWith('Bearer ') ? await admin.auth().verifyIdToken(h.slice(7)).catch(() => null) : null;
    if (!decoded || decoded.staff !== 'orders' || decoded.staffRole !== 'owner') return res.status(401).json({ error: 'אין הרשאה' });
    const { current, next } = req.body || {};
    const pin = (await db.ref('config/managerPin').once('value')).val();
    if (!pin || !safeEqual(String(current || ''), String(pin))) return res.status(401).json({ error: 'קוד נוכחי שגוי' });
    if (!/^\d{4,12}$/.test(String(next || ''))) return res.status(400).json({ error: 'קוד חייב להיות 4–12 ספרות' });
    await db.ref('config/managerPin').set(String(next));
    // מנתק סשנים קיימים של בעל העסק ושל מערכת המשימות (נכנס לתוקף תוך שעה לכל היותר)
    await Promise.all(['staff-owner', 'staff-tasks'].map((u) => admin.auth().revokeRefreshTokens(u).catch(() => {})));
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /staff/change-pin error:', err.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// ---- אפשרות B בלבד: סטטוס הזמנה דרך השרת (בלי שם/טלפון/אימייל) ----
// GET /order-status?branch=..&orderId=..
app.get('/order-status', async (req, res) => {
  try {
    const branch = String(req.query.branch || ''), orderId = String(req.query.orderId || '');
    if (!VALID_BRANCHES.includes(branch) || !/^[-_A-Za-z0-9]{15,30}$/.test(orderId)) return res.status(400).json({ error: 'פרטים לא תקפים' });
    const o = (await db.ref(`pickupOrders/${branch}/${orderId}`).once('value')).val();
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    const pick = (it) => ({ name: it.name, qty: it.qty, replacedFrom: it.replacedFrom || null, replacedBy: it.replacedBy || null, ...(it.weighed ? { weighed: true, actualWeightGr: it.actualWeightGr || null } : {}) });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, order: {
      branch: o.branch || branch, status: o.status || 'new', paymentStatus: o.paymentStatus || null,
      orderNumber: o.orderNumber || null, pickupDay: o.pickupDay || null, pickupSlot: o.pickupSlot || null,
      totalAmount: o.totalAmount, totalItems: o.totalItems, marketingConsent: !!o.marketingConsent,
      items: (o.items || []).map(pick), removedItems: (o.removedItems || []).map(pick),
      adminNote: o.adminNote || null, adminNoteAt: o.adminNoteAt || null, cancelReason: o.cancelReason || null,
      missingProduct: o.missingProduct || null, missingProductName: o.missingProductName || null,
    } });
  } catch (err) {
    console.error('GET /order-status error:', err.message);
    res.status(500).json({ error: 'שגיאת שרת' });
  }
});

// ---------- אנליטיקה: איסוף אירועים (ציבורי, מוגבל) + סיכום למנהל (מוגן) ----------
analytics.registerAnalytics(app, { db, requireApiKey, VALID_BRANCHES });

// ---------- תזכורות Push לאפליקציית המשימות (רישום מכשיר עם טוקן התחברות + בדיקה כל דקה) ----------
require('./taskReminders').register(app, admin, db, express);
// ---------- חיבור קבוע ל-Google Tasks (ההרשאה נשמרת בשרת ומתחדשת לבד, במקום שעה אחת מהדפדפן) ----------
require('./tasksGcal').register(app, admin, db, express);
// ---------- נתוני שימוש לאפליקציית המשימות (ספירות בלבד, דוח לבעל העסק) ----------
require('./tasksStats').register(app, admin, db, express);
require('./tasksAccess').register(app, admin, db, express);
require('./tasksHealth').register(app, admin, db, express);
// אישור תנאי שימוש ומדיניות פרטיות (גרסה + תאריך)
require('./tasksConsent').register(app, admin, db, express);
// כניסה כאורח (בלי Google) + חיבור ל-Google מאוחר יותר
require('./tasksGuest').register(app, admin, db, express);
// ניהול תכל׳ס רק אחרי אימות Google של בעל העסק
require('./tasksAdmin').register(app, admin, db, express);
// גיבוי לילי של נתוני תכל׳ס (30 יום אחורה)
require('./tasksBackup').register(app, admin, db, express);
// אירועים מהיומן "תכל׳ס – מהמייל" (עוזר המייל) -> משימות בתכל׳ס + Push
require('./tasksMailCal').register(app, admin, db, express);
require('./whatsapp').register(app, admin, db, express);
require('./tasksOrg').register(app, admin, db, express);
require('./tasksTickets').register(app, admin, db, express);
require('./tasksAdminApi').register(app, admin, db, express);
// צ'אט פרטי בין שני אנשים שבעל העסק מגדיר (למשל הוא ובת זוגו)
require('./tasksChat').register(app, admin, db, express);

// ---------- Middleware אימות לכל שאר הנתיבים ----------
app.use(requireApiKey);


// ---------- עזר: קריאת ענף מ-Firebase עם timeout ----------
function readRef(path, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Firebase timeout')), timeoutMs);
    db.ref(path)
      .once('value')
      .then((snap) => {
        clearTimeout(timer);
        resolve(snap.val());
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function validateBranch(branch, res) {
  if (!branch) {
    res.status(400).json({ error: `פרמטר branch חובה (${VALID_BRANCHES.join(' / ')})` });
    return false;
  }
  if (!VALID_BRANCHES.includes(branch)) {
    res.status(400).json({ error: `branch לא תקין. ערכים תקפים: ${VALID_BRANCHES.join(' / ')}` });
    return false;
  }
  return true;
}

// ---------- עזרי נורמליזציה - Firebase לפעמים שומר מערכים כאובייקט עם מפתחות מספריים ----------
function normArr(a) {
  if (Array.isArray(a)) return a;
  if (!a) return [];
  return Object.keys(a).sort((x, y) => +x - +y).map((k) => a[k]);
}
function skKey(name) {
  return String(name).replace(/[.#$[\]/]/g, '_');
}
function isPromoActive(promo) {
  if (!promo || !promo.type) return false;
  const now = new Date();
  if (promo.from && new Date(promo.from) > now) return false;
  if (promo.to && new Date(promo.to) < now) return false;
  return true;
}

// ---------- ליבה: שליפת כל המוצרים של סניף, בפורמט אחיד ----------
async function fetchProducts(branch) {
  const data = await readRef(`suppliers/${branch}`);
  const suppliers = normArr(data);
  const products = [];

  suppliers.forEach((sup) => {
    if (!sup) return;
    const cats = normArr(sup.cats);
    cats.forEach((cat) => {
      if (!cat) return;
      const items = normArr(cat.items);
      items.forEach((name) => {
        if (!name) return;
        const isk = skKey(name);
        const priceEntry = (cat.prices || {})[isk] ?? (cat.prices || {})[name];
        const price = priceEntry ? (typeof priceEntry === 'object' ? priceEntry.b || 0 : parseFloat(priceEntry) || 0) : 0;
        const unitsPerBox = priceEntry && typeof priceEntry === 'object' ? priceEntry.unitsPerBox || 0 : 0;
        const barcode = (cat.barcodes || {})[isk] ?? (cat.barcodes || {})[name] ?? '';
        const image = (cat.images || {})[isk] ?? (cat.images || {})[name] ?? '';
        const promoRaw = (cat.promos || {})[isk] ?? (cat.promos || {})[name] ?? null;
        const promoActive = isPromoActive(promoRaw);
        products.push({
          barcode: barcode || null,
          name,
          category: cat.cat || null,
          supplier: sup.label || sup.key || '',
          unitPrice: price,
          unitsPerBox: unitsPerBox || null,
          promoActive,
          promoType: promoActive ? promoRaw.type : null,
          promoValue: promoActive ? promoRaw.val : null,
          imageUrl: image || null,
        });
      });
    });
  });

  return products;
}

// ---------- ליבה: שליפת הזמנות (מהיסטוריית ההזמנות) ----------
// מקבל timestamp (מספר) או תאריך פשוט כמו 2026-08-23 - ומחזיר מילישניות.
// כש-endOfDay=true (בשביל פרמטר to) ותאריך בלי שעה נמסר, מתייחסים לסוף אותו היום (23:59:59.999)
// כדי שהתאריך האחרון ייכלל בטווח באופן טבעי.
function parseDateParam(value, endOfDay = false) {
  if (!value) return null;
  if (/^\d+$/.test(String(value))) return Number(value); // timestamp מספרי טהור
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const t = new Date(value).getTime();
  if (isNaN(t)) return null;
  return isDateOnly && endOfDay ? t + (24 * 60 * 60 * 1000 - 1) : t;
}

async function fetchOrders(branch, { from, to } = {}) {
  const historyData = await readRef(`orderHistory/${branch}`);
  if (!historyData) return [];

  const records = Object.entries(historyData).map(([id, rec]) => ({ id, ...rec }));
  const fromMs = parseDateParam(from, false);
  const toMs = parseDateParam(to, true);

  let filtered = records;
  if (fromMs != null) filtered = filtered.filter((r) => r.date && new Date(r.date).getTime() >= fromMs);
  if (toMs != null) filtered = filtered.filter((r) => r.date && new Date(r.date).getTime() <= toMs);

  return filtered;
}

function ordersToManeoRows(orderRecords, barcodeMap) {
  const rows = [];
  orderRecords.forEach((rec) => {
    normArr(rec.items).forEach((item) => {
      if (!item) return;
      const barcode = barcodeMap ? barcodeMap.get(`${item.cat}||${item.name}`) : null;
      rows.push({
        orderId: rec.id,
        date: rec.date || null,
        supplier: rec.supLabel || '',
        barcode: barcode || '',
        name: item.name || '',
        quantity: item.lineUnits ?? ((item.cartons || 0) + (item.units || 0)) ?? 0,
        unitPrice: item.price ?? 0,
        discount: item.promo ? item.promo.val || 0 : 0,
      });
    });
  });
  return rows;
}

// ================= JSON API =================

// GET /products?branch=shfayim
app.get('/products', async (req, res) => {
  try {
    const { branch } = req.query;
    if (!validateBranch(branch, res)) return;
    const products = await fetchProducts(branch);
    res.json({ branch, count: products.length, products });
  } catch (err) {
    console.error('GET /products error:', err.message);
    res.status(502).json({ error: 'שגיאה בקריאת מוצרים', details: err.message });
  }
});

// GET /orders?branch=shfayim&format=maneo&from=...&to=...
app.get('/orders', async (req, res) => {
  try {
    const { branch, format, from, to } = req.query;
    if (!validateBranch(branch, res)) return;

    const [orderRecords, products] = await Promise.all([
      fetchOrders(branch, { from, to }),
      fetchProducts(branch),
    ]);
    const barcodeMap = new Map();
    products.forEach((p) => barcodeMap.set(`${p.category}||${p.name}`, p.barcode));

    if (format === 'maneo') {
      const rows = ordersToManeoRows(orderRecords, barcodeMap);
      return res.json({ branch, format: 'maneo', count: rows.length, rows });
    }

    res.json({ branch, count: orderRecords.length, orders: orderRecords });
  } catch (err) {
    console.error('GET /orders error:', err.message);
    res.status(502).json({ error: 'שגיאה בקריאת הזמנות', details: err.message });
  }
});

// ================= דף ייצוא ידני (טופס פשוט - בלי צורך לבנות קישורים ידנית) =================

// GET /export?api_key=... - דף עם טופס: בחירת סניף + טווח תאריכים + כפתור הורדה
app.get('/export', (req, res) => {
  const key = req.query.api_key || '';
  const today = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html dir="rtl" lang="he">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ייצוא הזמנות - בית הבירה והיין</title>
<style>
  body{font-family:Arial,sans-serif;background:#f5f3ef;margin:0;padding:24px;direction:rtl;}
  .card{max-width:420px;margin:0 auto;background:white;border-radius:12px;padding:24px;box-shadow:0 1px 4px rgba(0,0,0,.08);}
  h1{font-size:19px;margin:0 0 18px;}
  label{display:block;font-size:13px;font-weight:700;margin:14px 0 5px;color:#444;}
  select,input[type=date]{width:100%;padding:9px 10px;border:1.5px solid #ddd;border-radius:8px;font-size:14px;box-sizing:border-box;}
  button{width:100%;margin-top:20px;padding:12px;background:#1f6feb;color:white;border:none;border-radius:8px;font-size:15px;font-weight:700;cursor:pointer;}
  button:hover{background:#1a5fd1;}
  .err{color:#c0392b;font-size:13px;margin-top:10px;}
</style>
</head>
<body>
  <div class="card">
    <h1>📥 ייצוא הזמנות ל-Excel</h1>
    <form action="/files/orders.xlsx" method="get">
      <input type="hidden" name="api_key" value="${key.replace(/"/g, '&quot;')}">
      <label>סניף</label>
      <select name="branch">
        <option value="tel_mond">תל מונד</option>
        <option value="shfayim">שפיים</option>
      </select>
      <label>מתאריך</label>
      <input type="date" name="from" value="${today}">
      <label>עד תאריך</label>
      <input type="date" name="to" value="${today}">
      <button type="submit">⬇ הורד קובץ Excel</button>
    </form>
    ${!key ? '<div class="err">⚠️ חסר api_key בכתובת - הוסף ?api_key=... לסוף הקישור</div>' : ''}
  </div>
</body>
</html>`);
});

// ================= קבצי Excel (לינק סטטי להורדה - למערכות שלא תומכות ב-API רגיל) =================

// GET /files/products.xlsx?branch=shfayim&api_key=...
app.get('/files/products.xlsx', async (req, res) => {
  try {
    const { branch } = req.query;
    if (!validateBranch(branch, res)) return;
    const products = await fetchProducts(branch);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('מוצרים');
    ws.views = [{ rightToLeft: true }];
    ws.columns = [
      { header: 'ברקוד', key: 'barcode', width: 16 },
      { header: 'שם מוצר', key: 'name', width: 35 },
      { header: 'קטגוריה', key: 'category', width: 18 },
      { header: 'ספק', key: 'supplier', width: 20 },
      { header: 'מחיר יחידה', key: 'unitPrice', width: 12 },
      { header: 'יח\' בקרטון', key: 'unitsPerBox', width: 12 },
      { header: 'מבצע פעיל', key: 'promoActive', width: 10 },
      { header: 'סוג מבצע', key: 'promoType', width: 10 },
      { header: 'ערך מבצע', key: 'promoValue', width: 10 },
      { header: 'קישור לתמונה', key: 'imageUrl', width: 45 },
    ];
    ws.getRow(1).font = { bold: true };
    products.forEach((p) => {
      const row = ws.addRow(p);
      if (p.imageUrl) {
        row.getCell('imageUrl').value = { text: p.imageUrl, hyperlink: p.imageUrl };
        row.getCell('imageUrl').font = { color: { argb: 'FF1155CC' }, underline: true };
      }
    });

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="products-${branch}.xlsx"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  } catch (err) {
    console.error('GET /files/products.xlsx error:', err.message);
    res.status(502).json({ error: 'שגיאה ביצירת קובץ Excel', details: err.message });
  }
});

// GET /files/orders.xlsx?branch=shfayim&api_key=...
app.get('/files/orders.xlsx', async (req, res) => {
  try {
    const { branch, from, to } = req.query;
    if (!validateBranch(branch, res)) return;

    const [orderRecords, products] = await Promise.all([
      fetchOrders(branch, { from, to }),
      fetchProducts(branch),
    ]);
    const barcodeMap = new Map();
    products.forEach((p) => barcodeMap.set(`${p.category}||${p.name}`, p.barcode));
    const rows = ordersToManeoRows(orderRecords, barcodeMap);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('הזמנות');
    ws.views = [{ rightToLeft: true }];
    ws.columns = [
      { header: 'מזהה הזמנה', key: 'orderId', width: 22 },
      { header: 'תאריך', key: 'date', width: 20 },
      { header: 'ספק', key: 'supplier', width: 20 },
      { header: 'ברקוד', key: 'barcode', width: 16 },
      { header: 'שם מוצר', key: 'name', width: 35 },
      { header: 'כמות', key: 'quantity', width: 10 },
      { header: 'מחיר יחידה', key: 'unitPrice', width: 12 },
      { header: 'הנחה', key: 'discount', width: 10 },
    ];
    ws.getRow(1).font = { bold: true };
    rows.forEach((r) => ws.addRow(r));

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="orders-${branch}.xlsx"`);
    res.setHeader('Content-Length', buffer.length);
    res.end(buffer);
  } catch (err) {
    console.error('GET /files/orders.xlsx error:', err.message);
    res.status(502).json({ error: 'שגיאה ביצירת קובץ Excel', details: err.message });
  }
});

// ================= קבצי CSV (לינק ישיר - תואם למנוע ולמערכות קופה) =================

// פונקציית עזר: הופכת ערך לשדה CSV תקין (בורחת מפסיקים, גרשיים, שורות חדשות)
function toCsvField(value) {
  if (value === null || value === undefined) return '';
  const s = String(value);
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}
function toCsvRow(fields) {
  return fields.map(toCsvField).join(',');
}

// GET /files/products.csv?branch=shfayim&api_key=...
app.get('/files/products.csv', async (req, res) => {
  try {
    const { branch } = req.query;
    if (!validateBranch(branch, res)) return;
    const products = await fetchProducts(branch);

    const headers = ['barcode', 'name', 'category', 'supplier', 'unitPrice', 'unitsPerBox', 'promoActive', 'promoType', 'promoValue'];
    const lines = [
      toCsvRow(headers),
      ...products.map((p) => toCsvRow([
        p.barcode, p.name, p.category, p.supplier,
        p.unitPrice, p.unitsPerBox,
        p.promoActive ? '1' : '0', p.promoType || '', p.promoValue || '',
      ])),
    ];
    // UTF-8 BOM כדי שאקסל יזהה עברית נכון
    const bom = '﻿';
    const csv = bom + lines.join('\r\n');
    const buf = Buffer.from(csv, 'utf8');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (err) {
    console.error('GET /files/products.csv error:', err.message);
    res.status(502).json({ error: 'שגיאה ביצירת קובץ CSV', details: err.message });
  }
});

// GET /files/orders.csv?branch=shfayim&api_key=...&from=YYYY-MM-DD&to=YYYY-MM-DD
app.get('/files/orders.csv', async (req, res) => {
  try {
    const { branch, from, to } = req.query;
    if (!validateBranch(branch, res)) return;

    const [orderRecords, products] = await Promise.all([
      fetchOrders(branch, { from, to }),
      fetchProducts(branch),
    ]);
    const barcodeMap = new Map();
    products.forEach((p) => barcodeMap.set(`${p.category}||${p.name}`, p.barcode));
    const rows = ordersToManeoRows(orderRecords, barcodeMap);

    const headers = ['orderId', 'date', 'supplier', 'barcode', 'name', 'quantity', 'unitPrice', 'discount'];
    const lines = [
      toCsvRow(headers),
      ...rows.map((r) => toCsvRow([
        r.orderId, r.date, r.supplier, r.barcode,
        r.name, r.quantity, r.unitPrice, r.discount || '',
      ])),
    ];
    const bom = '﻿';
    const csv = bom + lines.join('\r\n');
    const buf = Buffer.from(csv, 'utf8');

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Length', buf.length);
    res.end(buf);
  } catch (err) {
    console.error('GET /files/orders.csv error:', err.message);
    res.status(502).json({ error: 'שגיאה ביצירת קובץ CSV', details: err.message });
  }
});

// ================= סנכרון מוצרים מ-WooCommerce =================
//
// TODO לפני הפעלה בפועל:
//   1. ב-WooCommerce (וורדפרס): הגדרות -> תקדם -> REST API -> צור מפתח חדש
//      (מספיקה הרשאת "קריאה בלבד" - Read)
//   2. להגדיר ב-Render 2 משתני סביבה: WOOCOMMERCE_CONSUMER_KEY, WOOCOMMERCE_CONSUMER_SECRET
//      (לעולם לא בקוד/ב-Firebase/בצד לקוח - רק כמשתני סביבה כאן בשרת)
//   3. (אופציונלי) WOOCOMMERCE_URL אם הכתובת שונה מברירת המחדל למטה

const WOOCOMMERCE_URL = process.env.WOOCOMMERCE_URL || 'https://beit-habira.com';

function woocommerceConfigured() {
  return !!(process.env.WOOCOMMERCE_CONSUMER_KEY && process.env.WOOCOMMERCE_CONSUMER_SECRET);
}

// שולף את כל המוצרים מ-WooCommerce, כולל דפדוף מלא (Pagination) - לא רק עמוד ראשון
async function fetchAllWooCommerceProducts() {
  const products = [];
  let page = 1;
  const perPage = 100;
  while (true) {
    const url = `${WOOCOMMERCE_URL}/wp-json/wc/v3/products?per_page=${perPage}&page=${page}&status=publish` +
      `&consumer_key=${encodeURIComponent(process.env.WOOCOMMERCE_CONSUMER_KEY)}` +
      `&consumer_secret=${encodeURIComponent(process.env.WOOCOMMERCE_CONSUMER_SECRET)}`;
    const wcRes = await fetch(url);
    if (!wcRes.ok) {
      throw new Error(`WooCommerce API החזיר שגיאה (עמוד ${page}): ${wcRes.status} ${wcRes.statusText}`);
    }
    const batch = await wcRes.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    products.push(...batch);
    if (batch.length < perPage) break; // הגענו לעמוד האחרון
    page++;
    if (page > 200) break; // הגנת בטיחות - לא אמור לקרות בקטלוג רגיל
  }
  return products;
}

// שולף את כל קטגוריות WooCommerce (עם parent) - כדי לשמר מבנה הורה/ילד (יין -> יין אדום) ולא רק רשימה שטוחה
async function fetchAllWooCommerceCategories() {
  const cats = [];
  let page = 1;
  while (true) {
    const url = `${WOOCOMMERCE_URL}/wp-json/wc/v3/products/categories?per_page=100&page=${page}` +
      `&consumer_key=${encodeURIComponent(process.env.WOOCOMMERCE_CONSUMER_KEY)}` +
      `&consumer_secret=${encodeURIComponent(process.env.WOOCOMMERCE_CONSUMER_SECRET)}`;
    const wcRes = await fetch(url);
    if (!wcRes.ok) {
      throw new Error(`WooCommerce קטגוריות - שגיאה (עמוד ${page}): ${wcRes.status} ${wcRes.statusText}`);
    }
    const batch = await wcRes.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    cats.push(...batch);
    if (batch.length < 100) break;
    page++;
    if (page > 50) break;
  }
  return cats;
}

function normalizeWooProduct(wp, categoryParentById) {
  // אם למוצר יש כמה קטגוריות, מעדיפים את המדויקת ביותר (זו שיש לה הורה - כלומר תת-קטגוריה) על פני קטגוריה ראשית כללית
  let categoryObj = null;
  if (wp.categories && wp.categories.length) {
    categoryObj = wp.categories.find((c) => categoryParentById && categoryParentById[c.id]) || wp.categories[0];
  }
  const category = (categoryObj && categoryObj.name) ? String(categoryObj.name).trim() : '';
  const image = (wp.images && wp.images[0] && wp.images[0].src) ? wp.images[0].src : '';
  const regularPrice = parseFloat(wp.regular_price || wp.price || 0) || 0;
  const salePrice = parseFloat(wp.sale_price || 0) || 0;
  const onSale = !!wp.on_sale && salePrice > 0 && salePrice < regularPrice;
  return {
    wooId: wp.id,
    sku: wp.sku || '',
    name: wp.name || '',
    image,
    category,
    price: regularPrice,
    promo: onSale ? { type: 'fixed', val: salePrice } : null,
    inStock: wp.stock_status === 'instock',
  };
}

// POST /sync/woocommerce?branch=shfayim - מריץ סנכרון מלא, נקרא מכפתור "עדכן מוצרים מהאתר" בניהול
app.post('/sync/woocommerce', requireApiKey, async (req, res) => {
  const branch = req.query.branch;
  if (!validateBranch(branch, res)) return;
  if (!woocommerceConfigured()) {
    return res.status(503).json({
      error: 'WooCommerce לא מוגדר',
      details: 'חסרים משתני הסביבה WOOCOMMERCE_CONSUMER_KEY ו-WOOCOMMERCE_CONSUMER_SECRET ב-Render',
    });
  }

  const stats = { foundOnSite: 0, beforeInFirebase: 0, added: 0, updated: 0, pendingReview: 0, errors: [] };

  try {
    // שלב 1: גיבוי מלא לפני כל שינוי - snapshot עם חותמת זמן, לא נמחק אף פעם אוטומטית
    const currentSnap = await db.ref(`retail/${branch}`).once('value');
    const currentData = currentSnap.val() || {};
    stats.beforeInFirebase = Object.keys(currentData).length;
    await db.ref(`retailBackups/${branch}/${Date.now()}`).set(currentData);

    // שלב 2: משיכת כל המוצרים מהאתר, עם Pagination מלא
    const wooProducts = await fetchAllWooCommerceProducts();
    stats.foundOnSite = wooProducts.length;

    // שלב 2.5: משיכת קטגוריות ובניית מבנה הורה/ילד (יין -> יין אדום), כדי לשמר תתי-קטגוריות ולא רשימה שטוחה
    const wooCategories = await fetchAllWooCommerceCategories();
    const categoryNameById = {};
    wooCategories.forEach((c) => { categoryNameById[c.id] = String(c.name).trim(); });
    const categoryParentById = {}; // { categoryId: parentCategoryId } - רק לקטגוריות שיש להן הורה אמיתי
    const categoryHierarchyUpdates = {}; // { "שם תת-קטגוריה": "שם קטגוריית-על" } - בפורמט ש-Firebase שלנו כבר יודע לקרוא
    wooCategories.forEach((c) => {
      if (c.parent && c.parent !== 0 && categoryNameById[c.parent]) {
        categoryParentById[c.id] = c.parent;
        const childName = categoryNameById[c.id];
        const parentName = categoryNameById[c.parent];
        categoryHierarchyUpdates[skKey(childName)] = parentName;
      }
    });
    if (Object.keys(categoryHierarchyUpdates).length) {
      await db.ref(`retailCategoryHierarchy/${branch}`).update(categoryHierarchyUpdates);
    }

    // שלב 3: התאמה - קודם לפי wooId (מזהה יציב), ואז לפי SKU כגיבוי
    const byWooId = {};
    const bySku = {};
    Object.entries(currentData).forEach(([key, item]) => {
      if (item && item.wooId) byWooId[item.wooId] = key;
      if (item && item.sku) bySku[item.sku] = key;
    });

    const updates = {};
    const matchedKeys = new Set();

    wooProducts.forEach((wp) => {
      const norm = normalizeWooProduct(wp, categoryParentById);
      if (!norm.name || !norm.price) {
        stats.errors.push(`מוצר WooCommerce ${wp.id} דולג - חסר שם או מחיר תקין`);
        return;
      }
      const existingKey = byWooId[norm.wooId] || (norm.sku && bySku[norm.sku]) || null;
      if (existingKey) {
        matchedKeys.add(existingKey);
        updates[existingKey] = { ...currentData[existingKey], ...norm, syncedFromWoo: true, status: 'active', lastSyncAt: Date.now() };
        stats.updated++;
      } else {
        const newKey = `woo_${norm.wooId}`;
        updates[newKey] = { ...norm, syncedFromWoo: true, status: 'active', lastSyncAt: Date.now(), updatedAt: Date.now() };
        stats.added++;
      }
    });

    // שלב 4: מוצרים שהיו מסונכרנים בעבר מהאתר אך נעלמו ממנו -> מועברים ל"דורש בדיקה", לעולם לא נמחקים
    Object.entries(currentData).forEach(([key, item]) => {
      if (item && item.syncedFromWoo && item.wooId && !matchedKeys.has(key)) {
        updates[key] = { ...item, status: 'pending_review', reviewReason: 'לא נמצא באתר', lastSyncAt: Date.now() };
        stats.pendingReview++;
      }
    });

    // שלב 5: כתיבה אחת מרוכזת - לא כותבים חלקי-חלקי כדי לא להשאיר מצב ביניים אם משהו נכשל באמצע
    await db.ref(`retail/${branch}`).update(updates);

    res.json({ ok: true, branch, stats, syncedAt: new Date().toISOString() });
  } catch (err) {
    console.error('POST /sync/woocommerce error:', err.message);
    res.status(502).json({ error: 'סנכרון נכשל', details: err.message, stats });
  }
});

// GET /sync/status?branch=shfayim - מצב הסנכרון האחרון, לדשבורד בניהול
app.get('/sync/status', requireApiKey, async (req, res) => {
  const branch = req.query.branch;
  if (!validateBranch(branch, res)) return;
  try {
    const snap = await db.ref(`retail/${branch}`).once('value');
    const items = Object.values(snap.val() || {});
    const lastSyncAt = items.reduce((max, it) => Math.max(max, (it && it.lastSyncAt) || 0), 0);
    res.json({
      configured: woocommerceConfigured(),
      lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
      totalProducts: items.length,
      active: items.filter((it) => it && it.status !== 'pending_review').length,
      pendingReview: items.filter((it) => it && it.status === 'pending_review').length,
      noPrice: items.filter((it) => it && !(it.price > 0)).length,
      noImage: items.filter((it) => it && !it.image).length,
    });
  } catch (err) {
    res.status(502).json({ error: 'שגיאה בקריאת סטטוס', details: err.message });
  }
});

// ================= התראת פוש ללקוח על שינוי סטטוס - מוגן ב-API Key (נקרא רק מהניהול) =================
//
// POST /notify-order-status?api_key=...  body: { branch, orderId, status }
const CUSTOMER_STATUS_MESSAGES = {
  new: 'ההזמנה שלך התקבלה',
  preparing: 'אנחנו מכינים את ההזמנה שלך',
  missing_product: 'חסר מוצר בהזמנה שלך - אנחנו בודקים את זה',
  ready: 'ההזמנה שלך מוכנה לאיסוף! 🎉',
  collected: 'ההזמנה נאספה - תודה שקנית אצלנו',
  cancelled: 'ההזמנה בוטלה',
};
app.post('/notify-order-status', requireApiKey, async (req, res) => {
  try {
    const { branch, orderId, status, customMessage } = req.body || {};
    if (!branch || !orderId || !VALID_BRANCHES.includes(branch)) {
      return res.status(400).json({ error: 'branch ו-orderId תקפים חובה' });
    }
    if (!status && !customMessage) {
      return res.status(400).json({ error: 'צריך status או customMessage' });
    }
    const tokensSnap = await db.ref(`customerPushTokens/${branch}/${orderId}`).once('value');
    const tokensData = tokensSnap.val() || {};
    const entries = Object.entries(tokensData).filter(([k, t]) => t && t.token);
    const tokens = entries.map(([k, t]) => t.token);

    console.log('📲 [/notify-order-status]', { branch, orderId, status: status || 'custom', customerTokens: tokens.length });
    if (!tokens.length) {
      return res.json({ ok: true, sent: 0, note: 'הלקוח לא הפעיל התראות להזמנה הזו' });
    }

    const message = {
      notification: {
        title: 'בית הבירה והיין',
        body: customMessage || CUSTOMER_STATUS_MESSAGES[status] || 'סטטוס ההזמנה שלך התעדכן',
      },
      data: { orderId: String(orderId), branch: String(branch), type: 'order-status' },
      // Urgency high: אנדרואיד מוסר מיד גם כשהטלפון במצב חיסכון; link: לחיצה על ההתראה פותחת את מסך ההזמנה
      webpush: {
        headers: { Urgency: 'high' },
        notification: { icon: '/retail/icon-192.png', dir: 'rtl' },
        fcmOptions: { link: `https://beit-habira.com/retail/?branch=${encodeURIComponent(branch)}&viewOrder=${encodeURIComponent(orderId)}` },
      },
      tokens,
    };
    const result = await admin.messaging().sendEachForMulticast(message);

    const invalidKeys = [];
    result.responses.forEach((r, i) => {
      if (!r.success && r.error && ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(r.error.code)) {
        invalidKeys.push(entries[i][0]);
      }
    });
    if (invalidKeys.length) {
      const cleanup = {};
      invalidKeys.forEach((k) => { cleanup[k] = null; });
      await db.ref(`customerPushTokens/${branch}/${orderId}`).update(cleanup);
    }
    console.log('✅ [/notify-order-status] Sent:', result.successCount, 'Failed:', result.failureCount,
      result.responses.filter((r) => !r.success).map((r) => r.error && r.error.code).join(',') || '');

    res.json({ ok: true, sent: result.successCount, failed: result.failureCount });
  } catch (err) {
    console.error('POST /notify-order-status error:', err.message);
    res.status(200).json({ ok: false, error: err.message });
  }
});

// ================= שידור הודעה שיווקית - רק למי שהסכים במפורש (marketingPushTokens) =================
//
// POST /broadcast-message?branch=shfayim  body: { title, body, image?, link? }  (image/link = הודעת מבצע עם תמונה)
app.post('/broadcast-message', requireApiKey, async (req, res) => {
  try {
    const branch = req.query.branch;
    if (!validateBranch(branch, res)) return;
    const { title, body, image, link, campaignId } = req.body || {};
    if (!title || !body) return res.status(400).json({ error: 'title ו-body חובה' });
    // הודעה עם תמונה (אופציונלי): תמונה רק מ-Cloudinary שלנו, לינק רק לאפליקציה שלנו
    if (image && !(typeof image === 'string' && image.length < 600 && /^https:\/\/res\.cloudinary\.com\//.test(image))) {
      return res.status(400).json({ error: 'כתובת תמונה לא חוקית' });
    }
    if (link && !(typeof link === 'string' && link.length < 600 && link.startsWith('https://beit-habira.com/retail/'))) {
      return res.status(400).json({ error: 'קישור לא חוקי' });
    }
    const pushMessage = {
      notification: image ? { title, body, imageUrl: image } : { title, body },
      data: { type: 'marketing', title: String(title), body: String(body), link: link || '', image: image || '', campaignId: '', branch: String(branch) },
      webpush: {
        headers: { Urgency: 'high' },
        notification: Object.assign({ icon: '/retail/icon-192.png', dir: 'rtl' }, image ? { image } : {}),
      },
    };
    if (link) pushMessage.webpush.fcmOptions = { link };

    // testOnly = הודעת ניסיון: נשלחת רק למכשירי המנהל (adminPushTokens), לא ללקוחות
    const testOnly = !!(req.body && req.body.testOnly);
    if (testOnly) {
      const aSnap = await db.ref(`adminPushTokens/${branch}`).once('value');
      const aTokens = Object.values(aSnap.val() || {}).filter((t) => t && t.token).map((t) => t.token);
      if (!aTokens.length) return res.json({ ok: true, sent: 0, note: 'אין מכשירי מנהל רשומים להתראות' });
      const r = await admin.messaging().sendEachForMulticast({ ...pushMessage, tokens: aTokens });
      console.log('🧪 [/broadcast-message test] Sent:', r.successCount, 'Failed:', r.failureCount);
      return res.json({ ok: true, sent: r.successCount, failed: r.failureCount, test: true });
    }
    const statsCampaign = (campaignId && await getActiveCampaign(branch, campaignId)) ? campaignId : null;
    if (statsCampaign) pushMessage.data.campaignId = statsCampaign;
    const snap = await db.ref(`marketingPushTokens/${branch}`).once('value');
    const data = snap.val() || {};
    // המבנה: { phoneKey: { tokenKey: {token, consentedAt} } } - שוטחים לרשימת טוקנים
    const tokenEntries = []; // [[phoneKey, tokenKey, token], ...] - לצורך ניקוי מדויק אחר כך
    Object.entries(data).forEach(([phoneKey, tokensObj]) => {
      Object.entries(tokensObj || {}).forEach(([tokenKey, t]) => {
        if (t && t.token) tokenEntries.push([phoneKey, tokenKey, t.token]);
      });
    });

    if (!tokenEntries.length) {
      return res.json({ ok: true, sent: 0, note: 'אין לקוחות שהסכימו לקבל עדכונים' });
    }

    // FCM מגביל ל-500 טוקנים לכל קריאת sendEachForMulticast - מחלקים למנות
    const BATCH_SIZE = 500;
    let totalSent = 0;
    let totalFailed = 0;
    const invalidEntries = [];
    for (let i = 0; i < tokenEntries.length; i += BATCH_SIZE) {
      const batch = tokenEntries.slice(i, i + BATCH_SIZE);
      const tokens = batch.map((e) => e[2]);
      const result = await admin.messaging().sendEachForMulticast({ ...pushMessage, tokens });
      totalSent += result.successCount;
      totalFailed += result.failureCount;
      result.responses.forEach((r, idx) => {
        if (!r.success && r.error && ['messaging/invalid-registration-token', 'messaging/registration-token-not-registered'].includes(r.error.code)) {
          invalidEntries.push(batch[idx]);
        }
      });
    }

    if (invalidEntries.length) {
      const cleanup = {};
      invalidEntries.forEach(([phoneKey, tokenKey]) => { cleanup[`${phoneKey}/${tokenKey}`] = null; });
      await db.ref(`marketingPushTokens/${branch}`).update(cleanup);
    }

    if (statsCampaign) {
      await db.ref(`promoSlides/${branch}/campaigns/${statsCampaign}/stats`).update({ sent: totalSent, failed: totalFailed, sentAt: Date.now() });
    }
    res.json({ ok: true, sent: totalSent, failed: totalFailed });
  } catch (err) {
    console.error('POST /broadcast-message error:', err.message);
    res.status(502).json({ error: 'שידור ההודעה נכשל', details: err.message });
  }
});

// ================= טיפול בשגיאות כלליות =================

app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint לא נמצא' });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'שגיאת שרת פנימית' });
});

// ---------- הפעלת השרת ----------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Beit HaBira API רץ על פורט ${PORT}`);
});
