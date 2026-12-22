// תוכן התשובה של /health. מופרד מ-server.js כדי שאפשר יהיה לבדוק אותו
// בלי להרים שרת ובלי Firebase.
// מזהה ה-build נחוץ כדי להוכיח איזו גרסה באמת רצה: פריסה יכולה לעבור
// בירוק בלי שהקוד החדש מגיש. רק קומיט וזמן - שום דבר רגיש.
const STARTED_AT = new Date().toISOString();

function buildHealth(env = process.env, startedAt = STARTED_AT, uptimeSec = process.uptime()) {
  const raw = env.RENDER_GIT_COMMIT || env.GIT_COMMIT || '';
  return {
    status: 'ok',
    commit: raw ? String(raw).slice(0, 7) : 'dev',   // מקומית אין משתנה - 'dev', בלי לשבור כלום
    startedAt,
    uptimeSec: Math.round(uptimeSec),
  };
}

module.exports = { buildHealth, STARTED_AT };
