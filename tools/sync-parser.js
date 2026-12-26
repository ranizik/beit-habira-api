// מייצר את tasksParse.js מתוך המפענח האמיתי של האפליקציה, במקום להעתיק ביד.
// כך אין שתי גרסאות שמתפצלות: אחרי שינוי במפענח באפליקציה מריצים שוב.
//
//   node tools/sync-parser.js ../beit-habira-push/tasks-app/index.html
//
const fs = require('fs');
const path = require('path');

const src = process.argv[2];
if (!src) { console.error('שימוש: node tools/sync-parser.js <נתיב ל-index.html>'); process.exit(1); }
const HTML = fs.readFileSync(src, 'utf8');

const START = 'const DAY_PART={';
const END_MARK = 'function parseDateTime(text){';
const a = HTML.indexOf(START);
const b = HTML.indexOf(END_MARK);
if (a < 0 || b < 0) throw new Error('לא נמצא הבלוק של המפענח ב-' + src);
const body = HTML.slice(a, HTML.indexOf('\n', b + END_MARK.length) + 1);

const out = `// ⚠️ קובץ מיוצר - אל תערוך אותו ביד.
// מקור: tasks-app/index.html בריפו beit-habira-push.
// לרענון:  node tools/sync-parser.js ../beit-habira-push/tasks-app/index.html
// נוצר: ${new Date().toISOString().slice(0, 10)}
//
// המפענח נכתב לדפדפן ומשתמש ב-curLang/tr/HEB_CH גלובליים. בשרת אין ממשק,
// אז מספקים להם ערכי ברירת מחדל: עברית, ובלי תרגום.
'use strict';
let curLang = 'he';
const tr = (s) => s;
const HEB_CH = /[\\u0590-\\u05FF]/;

${body}
module.exports = {
  parseHebrewDateTime,
  parseIntl,
  intlCat,
  DAY_PART,
  setLang(l) { curLang = l; },
};
`;

const dest = path.join(__dirname, '..', 'tasksParse.js');
fs.writeFileSync(dest, out);
console.log('נכתב ' + dest + ' (' + out.split('\n').length + ' שורות)');
