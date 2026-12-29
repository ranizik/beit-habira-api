// ⚠️ קובץ מיוצר - אל תערוך אותו ביד.
// מקור: tasks-app/index.html בריפו beit-habira-push.
// לרענון:  node tools/sync-parser.js ../beit-habira-push/tasks-app/index.html
// נוצר: 2026-12-29
//
// המפענח נכתב לדפדפן ומשתמש ב-curLang/tr/HEB_CH גלובליים. בשרת אין ממשק,
// אז מספקים להם ערכי ברירת מחדל: עברית, ובלי תרגום.
'use strict';
let curLang = 'he';
const tr = (s) => s;
const HEB_CH = /[\u0590-\u05FF]/;

const DAY_PART={'בוקר':'08:00','צהריים':'12:00','אחה"צ':'16:00','אחהצ':'16:00','אחרי הצהריים':'16:00','ערב':'19:00','לילה':'21:00'};
const DAY_PART_H=8, DAY_PART_E=19;
const HEB_NUMS = {'אחת עשרה':11,'אחד עשרה':11,'שתים עשרה':12,'שתיים עשרה':12,'אחת':1,'אחד':1,'שתיים':2,'שתים':2,'שלוש':3,'ארבע':4,'חמש':5,'שש':6,'שבע':7,'שמונה':8,'תשע':9,'עשר':10};
// ימים בחודש במילים (1-31): "בעשרים בנובמבר", "מחמישה עשר לדצמבר", "בשלושים ואחד בדצמבר"
const DAY_WORDS = (function(){
  const U={'אחד':1,'אחת':1,'שניים':2,'שנים':2,'שתיים':2,'שתים':2,'שלושה':3,'שלוש':3,'ארבעה':4,'ארבע':4,'חמישה':5,'חמש':5,'שישה':6,'ששה':6,'שש':6,'שבעה':7,'שבע':7,'שמונה':8,'תשעה':9,'תשע':9};
  const m={'עשרה':10,'עשר':10,'עשרים':20,'שלושים':30,'שלושים ואחד':31,'שלושים ואחת':31};
  for(const w in U){
    m[w]=U[w];
    m[w+' עשר']=10+U[w]; m[w+' עשרה']=10+U[w];
    m['עשרים ו'+w]=20+U[w];
  }
  return m;
})();
// מנרמל טקסט מדיבור: מספרים במילים → ספרות, 14.00 → 14:00, סימני כיוון נסתרים
function normalizeHebrewTime(text) {
  let s = String(text||'').replace(/[‎‏‪-‮]/g,'').replace(/[–־]/g,'-');
  // יום בחודש שנאמר במילים → ספרה, לפני פענוח השעה (אחרת "בחמש עשרה בדצמבר" נקלט כ-5:00).
  // רק כשאחריו שם חודש או "לחודש" - כדי ש"לקנות שלושה בקבוקים" לא יהפוך לתאריך.
  {
    const kw=Object.keys(DAY_WORDS).sort((a,b)=>b.length-a.length).map(k=>k.replace(/ /g,'\\s+')).join('|');
    const mn='(?:ינואר|פברואר|מרץ|מרס|אפריל|מאי|יוני|יולי|אוגוסט|ספטמבר|אוקטובר|נובמבר|דצמבר)';
    s = s.replace(new RegExp('(^|\\s)(מה|לה|[במלה])?-?('+kw+')(?=\\s+(?:[בל]?'+mn+'|לחודש|בחודש)(?=\\s|$|[,.]))','g'),
      (all,sp,pre,w)=> sp+(pre?pre+'-':'')+DAY_WORDS[w.replace(/\s+/g,' ')]);

    // "מה-22" נשמע בהכתבה בדיוק כמו "מאה עשרים ושתיים" – ההכתבה כותבת 122.
    // מספר תלת-ספרתי 1XX לפני שם חודש / "לחודש" / "עד" הוא תמיד "מה-XX".
    s = s.replace(new RegExp('(^|\\s)(?:מה|[במלה])?-?1(\\d{2})(?!\\d)(?=\\s+(?:[בל]?'+mn+'|לחודש|בחודש|עד|ועד)(?=\\s|$|[,.]))','g'),
      (all,sp,dd)=> (+dd>=1 && +dd<=31) ? sp+'מ-'+dd : all);
  }
  const words = Object.keys(HEB_NUMS).sort((a,b)=>b.length-a.length).join('|');
  // דקות: "וחצי", "ורבע", "ו-9 דקות", "ותשע", "ועשרים וחמש", "4 09"
  const TENS={'עשרים':20,'שלושים':30,'ארבעים':40,'חמישים':50};
  const UNITS=Object.keys(HEB_NUMS).filter(w=>HEB_NUMS[w]<10).join('|'), tens=Object.keys(TENS).join('|');
  // "שתיים אפס שמונה" - ככה אומרים שעה בדיבור, וההכתבה מחזירה בדיוק את זה.
  // בלי זה הדקות נבלעות והמילים נשארות תקועות בשם המשימה.
  const MIN='(?:\\s+(וחצי|ורבע)|\\s+ו-?\\s*(\\d{2}|\\d(?=\\s+דקות))(?:\\s+דקות)?|\\s+ו('+tens+')(?:\\s+ו('+UNITS+'))?(?:\\s+דקות)?|\\s+ו('+UNITS+'|שתים|שתיים)\\s+עשרה(?:\\s+דקות)?|\\s+ו(עשר|עשרה|'+UNITS+')(?:\\s+דקות)?|\\s+אפס\\s+('+UNITS+')(?:\\s+דקות)?|\\s+אפס\\s*(\\d)(?:\\s+דקות)?|\\s+(\\d{2}))?(?=\\s|$|[,.])';
  const toMin=(frac,dig,t,tu,te,u,z,zd,d2)=> frac==='וחצי'?30 : frac==='ורבע'?15 : dig?+dig : t?TENS[t]+(tu?HEB_NUMS[tu]:0) : te?10+HEB_NUMS[te] : u?(u==='עשרה'?10:HEB_NUMS[u]) : z?HEB_NUMS[z] : zd?+zd : d2?+d2 : 0;
  s = s.replace(new RegExp('(בשעה|שעה|ב-?)\\s*('+words+'|\\d{1,2})(?![\\d:./])'+MIN,'g'), (all,pre,h,frac,dig,t,tu,te,u,z,zd,d2)=>{
    const H = /^\d+$/.test(h) ? +h : HEB_NUMS[h];
    // "בשעה שלוש 05" מפורש - כן. "בארבע 09" בלי המילה שעה - לא סביר, לא נוגעים.
    if (d2 && !/^\d+$/.test(h) && !/שעה/.test(pre)) return all;
    if (/^\d+$/.test(h) && !(frac||dig||t||te||u||z||zd||d2)) return all; // "ב-15" לבד - מטופל בהמשך (אולי תאריך)
    const M = toMin(frac,dig,t,tu,te,u,z,zd,d2);
    if (H>23 || M>59) return all;
    return 'בשעה '+H+':'+String(M).padStart(2,'0');
  });
  // "בשעה 409" / "בשעה 1609" (המיקרופון השמיט את הנקודתיים) - רק אחרי "בשעה"
  s = s.replace(/(בשעה|שעה)\s*(\d{1,2})(\d{2})(?!\d)/g, (all,pre,h,m)=> (+h<=23 && +m<=59) ? 'בשעה '+(+h)+':'+m : all);
  s = s.replace(/(בשעה|שעה|ב-?)\s*(\d{1,2})\.(\d{2})(?!\d)/g, 'בשעה $2:$3');
  s = s.replace(/(\d{1,2}):(\d{2})\s+(וחצי|ורבע)/g, '$1:$2');
  s = s.replace(/(\d{1,2}:\d{2})\s+דקות(?=\s|$|[,.])/g, '$1'); // "4:14 דקות" מהמיקרופון
  // שעה בלי "בשעה" לפניה (למשל "משימת בדיקה 3:42") - גם היא שעה ולא חלק מהשם
  s = s.replace(/(\d{1,2}):(\d{2})(?!\d)/g, (all,h,m,off,str)=> (/(בשעה|שעה|ב-?)\s*$/.test(str.slice(0,off)) || +h>23 || +m>59) ? all : 'בשעה '+h+':'+m);
  return s;
}

let pendingRep='', pendingDate2='', pendingDate2For='';  // הדיבור מעביר גם ׳עד תאריך׳ להוספת המשימה
function parseHebrewDateTime(text, noRange) {
  text = normalizeHebrewTime(text);
  let rep='';
  if (/כל\s+(?:יום\s+)?(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)(?=\s|$|[,.])/.test(text)) { rep='weekly'; text=text.replace(/כל\s+(?:יום\s+)?(?=(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת))/,'ביום '); }
  else if (/כל\s+יום(?=\s|$|[,.])/.test(text)) { rep='daily'; text=text.replace(/כל\s+יום/,' '); }
  else if (/כל\s+שבוע(?=\s|$|[,.])/.test(text)) { rep='weekly'; text=text.replace(/כל\s+שבוע/,' '); }
  else if (/כל\s+חודש(?=\s|$|[,.])/.test(text)) { rep='monthly'; text=text.replace(/כל\s+חודש/,' '); }
  const now = new Date();
  let date = null, date2 = null, time = null;
  const days = {ראשון:0,שני:1,שלישי:2,רביעי:3,חמישי:4,שישי:5,שבת:6};

  // ── טווח תאריכים בדיבור (19-11-2026): "מ-20 עד 24 בנובמבר", "מ-1.12 עד 5.12",
  //    "מהיום עד מחר", "מיום ראשון עד רביעי". עובדים לפי מילים ולא בביטוי אחד,
  //    אחרת מילה כמו "מלאי" נתפסת בטעות כ-"מ...". כל צד נבדק במפענח עצמו,
  //    ומתקבל רק אם כולו תאריך (לא נשאר ממנו טקסט) - כך "בשעה 8" לא נבלע.
  let rngA=null, rngB=null;
  if (!noRange) {
    const DOW_ONLY=/^(?:יום\s+)?(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)$/;
    const prep=x=>DOW_ONLY.test(x)?('ביום '+x.replace(/^יום\s+/,'')):x;
    // "מתאריך 20", "מה-20", "ל-ה-24" – מילות קישור שאפשר להתעלם מהן
    // "מתאריך 20", "מה-20", וגם "מה היום" – ההכתבה מפצלת "מהיום" לשתי מילים
    const bare=x=>x.replace(/^תאריך\s+/,'').replace(/^ה[־-]?(?=\d)/,'').replace(/^ה\s+(?=\S)/,'').trim();
    const mark=x=>/^ה[־-]?\d/.test(x)||/^תאריך\s/.test(x);
    const whole=x=>{ const r=parseHebrewDateTime(prep(x), true); return (r.date && !r.cleanText.trim()) ? r : null; };
    const num=x=>{ if(/^\d{1,2}$/.test(x)) return +x; const k=x.replace(/\s+/g,' ').trim(); return DAY_WORDS[k]||null; };
    // "בין 20 ל-24 בנובמבר" / "בין יום ראשון ליום רביעי" → מנוסח מחדש כ-"מ... עד ..."
    { const t0=text.split(/\s+/).filter(Boolean), bi=t0.indexOf('בין');
      if (bi>=0 && bi+2<t0.length) {
        for (let j=bi+2; j<Math.min(t0.length,bi+5); j++) {
          const m=t0[j].match(/^ל[־-]?(.+)$/);
          if (m && /^(?:תאריך$|ה[־-]?\d|\d|יום$|ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)/.test(m[1])) {
            text=t0.slice(0,bi).concat(['מ-'+t0[bi+1]], t0.slice(bi+2,j), ['עד', m[1]], t0.slice(j+1)).join(' ');
            break;
          }
        }
      }
    }
    const tk=text.split(/\s+/).filter(Boolean);
    for (let i=1; i<tk.length-1 && !rngA; i++) {
      if (tk[i]!=='עד' && tk[i]!=='ועד') continue;
      for (let al=Math.min(3,i); al>=1 && !rngA; al--) {
        const aRaw=tk.slice(i-al,i).join(' ');
        if (!/^מ[־-]?/.test(aRaw)) continue;
        const aPre=aRaw.replace(/^מ[־-]?\s*/,''), A=bare(aPre);
        // "לנסוע לחו״ל מה עד ה-23" – המיקרופון בלע את תאריך ההתחלה. נשארה רק "מ"/"מה",
        // והכוונה היא מהיום.
        const aEmpty=!A || A==='ה';
        if (aEmpty && al>1) continue;
        for (let bl=Math.min(3,tk.length-i-1); bl>=1 && !rngA; bl--) {
          const bPre=tk.slice(i+1,i+1+bl).join(' ').replace(/^ל[־-]?\s*/,''), B=bare(bPre);
          if (!B) continue;
          const pa=aEmpty?null:whole(A), pb=whole(B);
          let da=pa&&pa.date, db=pb&&pb.date;
          const nA=aEmpty?null:num(A), nB=num(B);
          if (aEmpty && db) da=new Date(now.getFullYear(), now.getMonth(), now.getDate());
          if(!da && nA && db && nA>=1 && nA<=31){
            da=new Date(db.getFullYear(), db.getMonth(), nA);
            if(da>db) da=new Date(db.getFullYear(), db.getMonth()-1, nA);
          }
          if(!db && nB && da && nB>=1 && nB<=31){
            db=new Date(da.getFullYear(), da.getMonth(), nB);
            if(db<da) db=new Date(da.getFullYear(), da.getMonth()+1, nB);
          }
          // "מ-23 עד ה-27" – שני הצדדים מספר יום בלי חודש. רק אם אחד הצדדים
          // סומן כתאריך ("ה-27" / "תאריך 27"), אחרת "מ-2 עד 5 ארגזים" ייתפס בטעות.
          if(!da && !db && nA && nB && nA<=31 && nB<=31 && (mark(aPre)||mark(bPre))){
            const t0=new Date(now.getFullYear(), now.getMonth(), now.getDate());
            da=new Date(t0.getFullYear(), t0.getMonth(), nA);
            if(da<t0) da=new Date(t0.getFullYear(), t0.getMonth()+1, nA);
            db=new Date(da.getFullYear(), da.getMonth(), nB);
            if(db<da) db=new Date(da.getFullYear(), da.getMonth()+1, nB);
          }
          if(da && db && DOW_ONLY.test(B)){ while(db<da) db=new Date(db.getFullYear(), db.getMonth(), db.getDate()+7); }
          // "מה-19 לחודש עד ה-23 לחודש" כשהיום כבר ה-22: ההתחלה מתגלגלת לחודש
          // הבא והסיום נשאר בחודש הנוכחי, הטווח נראה הפוך, וההתאמה הנכונה
          // נדחית לטובת התאמה קצרה יותר שמשאירה "לחודש" בשם המשימה.
          if(da && db && db<da){ const c=new Date(db.getFullYear(), db.getMonth()+1, db.getDate()); if(c>=da) db=c; }
          if(da && db && db>=da){
            rngA=da; rngB=db;
            if(pa&&pa.time) time=pa.time;
            tk.splice(i-al, al+1+bl);
            text=tk.join(' ');
          }
        }
      }
    }
  }

  if (/היום/.test(text)) date = new Date(now);
  if (/מחרתיים/.test(text)) { date=new Date(now); date.setDate(date.getDate()+2); }
  else if (/מחר/.test(text)) { date=new Date(now); date.setDate(date.getDate()+1); }

  const dowM = text.match(/(?:ביום|יום)\s+(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)/);
  if (dowM) {
    const target=days[dowM[1]], curr=now.getDay();
    let diff=target-curr; if(diff<=0) diff+=7;
    date=new Date(now); date.setDate(date.getDate()+diff);
  }

  // תאריכים בדיבור: "ב-15 בנובמבר", "15 לחודש", "בעוד שבוע", "בעוד 3 ימים", "שבוע הבא", "ראשון הבא"
  // (מטופל לפני השעה ונמחק מהטקסט - אחרת "ב-15" היה נקלט כשעה)
  {
    const MON={ינואר:0,פברואר:1,מרץ:2,מרס:2,אפריל:3,מאי:4,יוני:5,יולי:6,אוגוסט:7,ספטמבר:8,אוקטובר:9,נובמבר:10,דצמבר:11};
    const NUM={'אחד':1,'אחת':1,'שניים':2,'שתיים':2,'שני':2,'שתי':2,'שלושה':3,'שלוש':3,'ארבעה':4,'ארבע':4,'חמישה':5,'חמש':5,'שישה':6,'שש':6,'שבעה':7,'שבע':7,'שמונה':8,'תשעה':9,'תשע':9,'עשרה':10,'עשר':10};
    const today=new Date(now.getFullYear(),now.getMonth(),now.getDate());
    const addDays=n=>{ const d=new Date(today); d.setDate(d.getDate()+n); return d; };
    const addMonths=n=>{ const d=new Date(today); d.setMonth(d.getMonth()+n); return d; };
    const mNames=Object.keys(MON).join('|');
    let m;
    if((m=text.match(new RegExp('(^|\\s)(?:ב-?|ה-?)?(\\d{1,2})\\s*(?:ב|ל|של\\s+)?('+mNames+')(?:\\s*(\\d{4}))?(?=\\s|$|[,.])')))){
      const dd=+m[2], mm=MON[m[3]]; let yy=m[4]?+m[4]:today.getFullYear();
      let d=new Date(yy,mm,dd); if(!m[4]&&d<today) d=new Date(yy+1,mm,dd);
      if(dd>=1&&dd<=31){ date=d; text=text.replace(m[0],m[1]); }
    } else if((m=text.match(new RegExp('(^|\\s)(ב|ל|עד|של)?-?\\s*('+mNames+')(?:\\s*(\\d{4}))?(?=\\s|$|[,.])')))
              && (m[4] || (m[2] && m[3]!=='מאי'))){
      // חודש בלי יום: "לאוקטובר 2027", "באוקטובר", "בנובמבר 2027" ← ה-1 בחודש (או היום אם זה החודש הנוכחי)
      const mm=MON[m[3]]; let yy=m[4]?+m[4]:today.getFullYear();
      if(!m[4]&&mm<today.getMonth()) yy++;
      let d=new Date(yy,mm,1); if(d<today) d=new Date(today);
      date=d; text=text.replace(m[0],m[1]);
    } else if((m=text.match(/(^|\s)(?:[בה]-?)?(\d{1,2})\s+(?:לחודש|בחודש)(\s+הבא)?(?=\s|$|[,.])/))){
      const dd=+m[2]; let d=new Date(today.getFullYear(),today.getMonth()+(m[3]?1:0),dd); if(d<today) d=new Date(today.getFullYear(),today.getMonth()+1,dd);
      if(dd>=1&&dd<=31){ date=d; text=text.replace(m[0],m[1]); }
    } else if((m=text.match(/(^|\s)בעוד\s+(?:(\d{1,3}|אחד|אחת|שניים|שתיים|שני|שתי|שלושה|שלוש|ארבעה|ארבע|חמישה|חמש|שישה|שש|שבעה|שבע|שמונה|תשעה|תשע|עשרה|עשר)\s+)?(יום|יומיים|ימים|שבוע|שבועיים|שבועות|חודש|חודשיים|חודשים)(?=\s|$|[,.])/))){
      const n=m[2]?(/^\d+$/.test(m[2])?+m[2]:NUM[m[2]]):1, u=m[3];
      date = u==='יומיים'?addDays(2) : u==='שבועיים'?addDays(14) : u==='חודשיים'?addMonths(2)
           : /^(יום|ימים)$/.test(u)?addDays(n) : /^(שבוע|שבועות)$/.test(u)?addDays(7*n) : addMonths(n);
      text=text.replace(m[0],m[1]);
    } else if((m=text.match(/(^|\s)בעוד\s+(?:(\d{1,3}|רבע|חצי|אחד|אחת|שניים|שתיים|שני|שתי|שלושה|שלוש|ארבעה|ארבע|חמישה|חמש|שישה|שש|שבעה|שבע|שמונה|תשעה|תשע|עשרה|עשר)\s+)?(שעה|שעתיים|שעות|דקה|דקותיים|דקות|רגע)(?=\s|$|[,.])/))){
      // "בעוד שעה" / "בעוד 20 דקות" - זמן יחסי לעכשיו. חייב לרוץ אחרי
      // "בעוד X ימים": שם היחידות שונות, אז אין התנגשות.
      const w=m[2], u=m[3];
      const n = !w ? 1 : (/^\d+$/.test(w) ? +w : (w==='רבע'?0.25 : w==='חצי'?0.5 : (NUM[w]||1)));
      const mins = u==='שעתיים' ? 120 : u==='דקותיים' ? 2 : u==='רגע' ? 5
                 : /^(שעה|שעות)$/.test(u) ? Math.round(n*60) : Math.round(n);
      const t=new Date(now.getTime()+mins*60000);
      date=new Date(t.getFullYear(),t.getMonth(),t.getDate());
      time=String(t.getHours()).padStart(2,'0')+':'+String(t.getMinutes()).padStart(2,'0');
      text=text.replace(m[0],m[1]);
    } else if((m=text.match(/(^|\s)(?:ב)?שבוע\s+הבא(?=\s|$|[,.])/))){ date=addDays(7); text=text.replace(m[0],m[1]); }
    else if((m=text.match(/(^|\s)(?:ב)?חודש\s+הבא(?=\s|$|[,.])/))){ date=addMonths(1); text=text.replace(m[0],m[1]); }
    else if((m=text.match(/(^|\s)(?:ב?יום\s+)?(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)\s+הבא(?=\s|$|[,.])/))){
      let diff=days[m[2]]-now.getDay(); if(diff<=0) diff+=7; date=addDays(diff); text=text.replace(m[0],m[1]);
    }
  }

  const dmatch = text.match(/(\d{1,2})[\/\.](\d{1,2})(?:[\/\.](\d{4}|\d{2}))?/);
  if (dmatch){ let yy=dmatch[3]?+dmatch[3]:now.getFullYear(); if(yy<100) yy+=2000; date=new Date(yy, parseInt(dmatch[2])-1, parseInt(dmatch[1])); }

  const tmatch = text.match(/(?:בשעה|שעה|ב-?)\s*(\d{1,2})(?!\d|[\/.]\d)(?::(\d{2}))?(?:\s*(בבוקר|בצהריים|אחה"צ|אחרי הצהריים|בערב|בלילה))?/);
  if (tmatch) {
    let h=parseInt(tmatch[1]), m=tmatch[2]?parseInt(tmatch[2]):0, p=tmatch[3]||'';
    if(p==='בצהריים'&&h<11) h+=12;
    if((p==='אחה"צ'||p==='אחרי הצהריים'||p==='בערב')&&h<12) h+=12;
    if(p==='בלילה'&&h<8) h+=12;
    // בלי "בבוקר": 1-6 נחשב אחה"צ (שעות עבודה בחנות)
    if(!p&&h>=1&&h<=6) h+=12;
    if(h>=0&&h<=23) time=String(h).padStart(2,'0')+':'+String(m).padStart(2,'0');
  }

  // חלק מהיום בלי שעה: "מחר בערב", "בבוקר". עד היום זה נבלע והמשימה נשמרה
  // בלי תזכורת בכלל - המשתמש אמר מתי והאפליקציה התעלמה.
  if(!time){
    const dm=text.match(/(^|\s)(בבוקר|בוקר|בצהריים|צהריים|אחה"צ|אחהצ|אחרי\s+הצהריים|בערב|ערב|בלילה|לילה)(?=\s|$|[,.])/);
    if(dm){
      const k=dm[2].replace(/^ב/,'').replace(/\s+/g,' ');
      time = DAY_PART[k] || DAY_PART[dm[2]] || null;
      if(time){
        text=text.replace(dm[0],dm[1]);
        // "בערב" בלי יום: היום, ואם השעה כבר עברה - מחר. בלי זה תזכורת
        // שנקבעה ב-21:00 ל"בערב" הייתה נולדת כבר באיחור.
        if(!date){
          const [hh,mm2]=time.split(':').map(Number);
          const d0=new Date(now.getFullYear(),now.getMonth(),now.getDate(),hh,mm2);
          date=new Date(now.getFullYear(),now.getMonth(),now.getDate()+(d0<=now?1:0));
        }
      }
    }
  }

  let clean = text;
  clean = clean.replace(/(?:ביום|יום)\s+(ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת)/g,'');
  clean = clean.replace(/מחרתיים|מחר|היום/g,'');
  clean = clean.replace(/(?:ב-?)?\d{1,2}[\/\.]\d{1,2}(?:[\/\.](?:\d{4}|\d{2}))?/g,''); // תאריך מספרי (ב-15/11) - לפני השעה
  clean = clean.replace(/(?:בשעה|שעה|ב-?)\s*\d{1,2}(?!\d|[\/.]\d)(?::\d{2})?(?:\s*(?:בבוקר|בצהריים|אחה"צ|אחרי הצהריים|בערב|בלילה))?/g,'');
  clean = clean.replace(/\d{1,2}[\/\.]\d{1,2}/g,'');
  if (rngA){ date=rngA; date2=rngB; }   // הטווח גובר על זיהוי של תאריך בודד
  if (rep && !date) date = new Date(now);
  // "לנסוע לחו״ל עד ה-23" – אחרי שהתאריך יצא, נשארת מילת קישור יתומה בשם
  if (date) clean = clean.replace(/\s*(?:עד|ועד|מ|מה)\s*$/,'').replace(/(^|\s)(?:עד|ועד)\s+(?=$)/,'$1');
  return {cleanText: clean.trim().replace(/\s+/g,' '), date, date2, time, rep};
}
// ── זיהוי תאריך/שעה/חזרתיות/דחיפות/אחראי בשפות נוספות (en/ar/ru/fr/es) – אותה תוצאה כמו המפענח העברי ──
// טקסט עם אותיות עבריות תמיד עובר במפענח העברי (גם כשהממשק בשפה אחרת)
const PARSE_LANG={
  en:{
    today:/\btoday\b|\btonight\b/, tomorrow:/\btomorrow\b/, after:/\b(?:the\s+)?day\s+after\s+tomorrow\b/,
    dows:[['sunday'],['monday'],['tuesday'],['wednesday'],['thursday'],['friday'],['saturday']],
    dowPre:'(?:on\\s+|next\\s+|this\\s+)?',
    months:[['january','jan'],['february','feb'],['march','mar'],['april','apr'],['may'],['june','jun'],['july','jul'],['august','aug'],['september','sep','sept'],['october','oct'],['november','nov'],['december','dec']],
    datePre:'(?:on\\s+(?:the\\s+)?)?', ord:'(?:st|nd|rd|th)?', of:'(?:\\s+of)?',
    inDays:/\bin\s+(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+(day|days|week|weeks|month|months)\b/, nextWeek:/\bnext\s+week\b/, nextMonth:/\bnext\s+month\b/,
    nums:{a:1,an:1,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12},
    atPre:'(?:at|by|around)', hourWords:'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve',
    am:/\b(?:am|a\.m\.|in\s+the\s+morning|morning)\b/, pm:/\b(?:pm|p\.m\.|in\s+the\s+(?:afternoon|evening)|tonight|at\s+night|evening|afternoon)\b/,
    noon:/\b(?:at\s+)?noon\b|\bmidday\b/, half:/(?:\bat\s+)?\bhalf\s+past\s+/, quarterPast:/(?:\bat\s+)?\bquarter\s+past\s+/, quarterTo:/(?:\bat\s+)?\bquarter\s+to\s+/,
    halfSuffix:null, quarterSuffix:null,
    rep:[[/\bevery\s+day\b|\bdaily\b|\beach\s+day\b/,'daily'],[/\bevery\s+week\b|\bweekly\b/,'weekly'],[/\bevery\s+month\b|\bmonthly\b/,'monthly']],
    repDow:/\bevery\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/,
    pri:[[/(^|\s)(?:not\s+urgent|no\s+rush|low\s+priority|whenever)(?=\s|$|[,.!])/,'low'],[/(^|\s)(?:medium\s+priority|normal\s+priority)(?=\s|$|[,.!])/,'med'],[/(^|\s)(?:very\s+urgent|urgent(?:ly)?|asap|high\s+priority|important)(?=\s|$|[,.!])/,'high']],
    who:/(^|\s)(?:assigned\s+to|assign\s+to|responsible:?)\s+(\S+(?:\s+\S+)?)/,
    catPre:['for','at','in','to','category'],
  },
  ar:{
    today:/(^|\s)(?:اليوم|الليلة)(?=\s|$)/, tomorrow:/(^|\s)(?:غدا|غدًا|غداً|بكرة|بكره)(?=\s|$)/, after:/(^|\s)(?:بعد\s+(?:غد|غدا|بكرة|بكره))(?=\s|$)/,
    dows:[['الأحد','الاحد'],['الاثنين','الإثنين','الأثنين'],['الثلاثاء'],['الأربعاء','الاربعاء'],['الخميس'],['الجمعة','الجمعه'],['السبت']],
    dowPre:'(?:يوم\\s+)?',
    months:[['يناير','كانون الثاني'],['فبراير','شباط'],['مارس','آذار'],['أبريل','ابريل','نيسان'],['مايو','أيار'],['يونيو','حزيران'],['يوليو','تموز'],['أغسطس','اغسطس','آب'],['سبتمبر','أيلول'],['أكتوبر','اكتوبر','تشرين الأول'],['نوفمبر','تشرين الثاني'],['ديسمبر','كانون الأول']],
    datePre:'(?:في\\s+)?', ord:'', of:'(?:\\s+من)?',
    inDays:/(^|\s)بعد\s+(\d+|يوم|يومين|أسبوع|اسبوع|أسبوعين|شهر)(?:\s+(أيام|ايام|يوم|أسابيع|اسابيع|أسبوع|شهور|أشهر))?(?=\s|$)/, nextWeek:/الأسبوع\s+(?:القادم|الجاي|المقبل)|الاسبوع\s+(?:القادم|الجاي|المقبل)/, nextMonth:/الشهر\s+(?:القادم|الجاي|المقبل)/,
    nums:{'يوم':1,'يومين':2,'أسبوع':1,'اسبوع':1,'أسبوعين':2,'شهر':1},
    atPre:'(?:الساعة|الساعه|في\\s+الساعة|ع\\s*الساعة)', hourWords:'الحادية\\s+عشرة|الثانية\\s+عشرة|الواحدة|الثانية|الثالثة|الرابعة|الخامسة|السادسة|السابعة|الثامنة|التاسعة|العاشرة|واحدة|ثنتين|ثلاثة|أربعة|خمسة|ستة|سبعة|ثمانية|تسعة|عشرة',
    am:/(^|\s)(?:صباحا|صباحًا|صباحاً|الصبح|في\s+الصباح|الفجر)(?=\s|$)/, pm:/(^|\s)(?:مساء|مساءً|مساءا|المسا|بالليل|ليلا|ليلًا|العصر|بعد\s+الظهر)(?=\s|$)/,
    noon:/(^|\s)(?:الظهر|الظهيرة)(?=\s|$)/, half:null, quarterPast:null, quarterTo:null,
    halfSuffix:/\s+(?:و\s*نص|ونص|والنصف|و\s*النصف)(?=\s|$)/, quarterSuffix:/\s+(?:و\s*ربع|وربع|والربع)(?=\s|$)/,
    rep:[[/كل\s+يوم(?=\s|$)|يوميا|يوميًا/,'daily'],[/كل\s+(?:أسبوع|اسبوع)(?=\s|$)|أسبوعيا|اسبوعيا/,'weekly'],[/كل\s+شهر(?=\s|$)|شهريا/,'monthly']],
    repDow:/كل\s+(?:يوم\s+)?(الأحد|الاحد|الاثنين|الإثنين|الثلاثاء|الأربعاء|الاربعاء|الخميس|الجمعة|السبت)/,
    pri:[[/(^|\s)(?:غير\s+عاجل|مش\s+مستعجل|مو\s+مستعجل|ليس\s+عاجلا|أولوية\s+منخفضة)(?=\s|$)/,'low'],[/(^|\s)(?:أولوية\s+متوسطة)(?=\s|$)/,'med'],[/(^|\s)(?:عاجل\s+جدا|عاجل|مستعجل|ضروري|مهم\s+جدا|مهم|أولوية\s+عالية)(?=\s|$)/,'high']],
    who:/(^|\s)(?:مسؤولية|بمسؤولية|المسؤول|المسؤولة|على)\s+(\S+(?:\s+\S+)?)/,
    catPre:['لل','ل','في','فئة'], catJoin:true,
  },
  ru:{
    today:/(^|\s)(?:сегодня|вечером\s+сегодня)(?=\s|$|[,.])/, tomorrow:/(^|\s)завтра(?=\s|$|[,.])/, after:/(^|\s)послезавтра(?=\s|$|[,.])/,
    dows:[['воскресенье','воскресение'],['понедельник'],['вторник'],['среду','среда'],['четверг'],['пятницу','пятница'],['субботу','суббота']],
    dowPre:'(?:в\\s+|во\\s+|в\\s+следующ\\S*\\s+|в\\s+эт\\S*\\s+)?',
    months:[['января','январь'],['февраля','февраль'],['марта','март'],['апреля','апрель'],['мая','май'],['июня','июнь'],['июля','июль'],['августа','август'],['сентября','сентябрь'],['октября','октябрь'],['ноября','ноябрь'],['декабря','декабрь']],
    datePre:'', ord:'(?:-?го|-?е)?', of:'',
    inDays:/(^|\s)через\s+(\d+|день|два|две|три|четыре|пять|шесть|семь|неделю|месяц)(?:\s+(дня|дней|день|недели|недель|неделю|месяца|месяцев))?(?=\s|$|[,.])/, nextWeek:/на\s+следующей\s+неделе/, nextMonth:/в\s+следующем\s+месяце/,
    nums:{'день':1,'два':2,'две':2,'три':3,'четыре':4,'пять':5,'шесть':6,'семь':7,'неделю':1,'месяц':1},
    atPre:'(?:в|к|около)', hourWords:'час|один|два|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать',
    am:/(^|\s)(?:утра|утром)(?=\s|$|[,.])/, pm:/(^|\s)(?:дня|вечера|вечером|днём|днем|ночи)(?=\s|$|[,.])/,
    noon:/(^|\s)(?:в\s+)?полдень(?=\s|$|[,.])/, half:null, quarterPast:null, quarterTo:null,
    halfSuffix:/\s+с\s+половиной(?=\s|$|[,.])/, quarterSuffix:null, hourSuffix:/\s+(?:час(?:а|ов)?)(?=\s|$|[,.])/,
    rep:[[/(^|\s)(?:каждый\s+день|ежедневно)(?=\s|$|[,.])/,'daily'],[/(^|\s)(?:каждую\s+неделю|еженедельно)(?=\s|$|[,.])/,'weekly'],[/(^|\s)(?:каждый\s+месяц|ежемесячно)(?=\s|$|[,.])/,'monthly']],
    repDow:/(?:каждый|каждую|каждое|по)\s+(понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье|понедельникам|вторникам|средам|четвергам|пятницам|субботам|воскресеньям)/,
    pri:[[/(^|\s)(?:не\s+срочно|не\s+горит|низкий\s+приоритет)(?=\s|$|[,.!])/,'low'],[/(^|\s)(?:средний\s+приоритет)(?=\s|$|[,.!])/,'med'],[/(^|\s)(?:очень\s+срочно|срочно|срочная|срочный|важно|высокий\s+приоритет)(?=\s|$|[,.!])/,'high']],
    who:/(^|\s)(?:ответственный|ответственная|поручить|назначить)\s+(\S+(?:\s+\S+)?)/,
    catPre:['для','на','в','категория'],
    // "домой" / "на работу" נאמרים בלי מילת יחס לפני שם הקטגוריה, אז
    // הכלל הרגיל (מילת יחס + שם) מפספס אותם והמילה נשארת בכותרת
    catBare:[['בית',/(^|\s)домой(?=\s|$|[,.!])/],['עבודה',/(^|\s)на\s+работу(?=\s|$|[,.!])/]],
  },
  fr:{
    today:/(^|\s)(?:aujourd'hui|aujourd’hui|ce\s+soir)(?=\s|$|[,.])/, tomorrow:/(^|\s)demain(?=\s|$|[,.])/, after:/(^|\s)après-demain|apres-demain|après\s+demain(?=\s|$|[,.])/,
    dows:[['dimanche'],['lundi'],['mardi'],['mercredi'],['jeudi'],['vendredi'],['samedi']],
    dowPre:'(?:ce\\s+)?',
    months:[['janvier'],['février','fevrier'],['mars'],['avril'],['mai'],['juin'],['juillet'],['août','aout'],['septembre'],['octobre'],['novembre'],['décembre','decembre']],
    datePre:'(?:le\\s+)?', ord:'(?:er)?', of:'',
    inDays:/(^|\s)dans\s+(\d+|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\s+(jour|jours|semaine|semaines|mois)(?=\s|$|[,.])/, nextWeek:/la\s+semaine\s+prochaine/, nextMonth:/le\s+mois\s+prochain/,
    nums:{un:1,une:1,deux:2,trois:3,quatre:4,cinq:5,six:6,sept:7,huit:8,neuf:9,dix:10},
    atPre:'(?:à|a|vers)', hourWords:'une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze',
    am:/(^|\s)(?:du\s+matin|le\s+matin|ce\s+matin|matin)(?=\s|$|[,.])/, pm:/(^|\s)(?:de\s+l'après-midi|de\s+l’après-midi|du\s+soir|le\s+soir|ce\s+soir|cet\s+après-midi|après-midi|apres-midi|soir|dans\s+la\s+nuit|la\s+nuit)(?=\s|$|[,.])/,
    noon:/(^|\s)(?:à\s+)?midi(?=\s|$|[,.])/, half:null, quarterPast:null, quarterTo:null,
    halfSuffix:/\s+et\s+demie?(?=\s|$|[,.])/, quarterSuffix:/\s+et\s+quart(?=\s|$|[,.])/, hourSuffix:/\s*(?:h|heures?)(?=\s|$|[,.]|\d)/,
    rep:[[/(^|\s)(?:tous\s+les\s+jours|chaque\s+jour|quotidiennement)(?=\s|$|[,.])/,'daily'],[/(^|\s)(?:toutes\s+les\s+semaines|chaque\s+semaine)(?=\s|$|[,.])/,'weekly'],[/(^|\s)(?:tous\s+les\s+mois|chaque\s+mois)(?=\s|$|[,.])/,'monthly']],
    repDow:/(?:chaque|tous\s+les)\s+(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)s?/,
    pri:[[/(^|\s)(?:pas\s+urgent|rien\s+ne\s+presse|priorité\s+basse)(?=\s|$|[,.!])/,'low'],[/(^|\s)(?:priorité\s+moyenne)(?=\s|$|[,.!])/,'med'],[/(^|\s)(?:très\s+urgent|urgent|urgente|important|importante|priorité\s+haute)(?=\s|$|[,.!])/,'high']],
    who:/(^|\s)(?:responsable|assigné\s+à|assignée\s+à|attribué\s+à)\s+(\S+(?:\s+\S+)?)/,
    catPre:['pour','au','à','a','catégorie'],
  },
  es:{
    today:/(^|\s)(?:hoy|esta\s+noche)(?=\s|$|[,.])/, tomorrow:/(^|\s)mañana(?!\s+de\s+la)(?=\s|$|[,.])/, after:/(^|\s)pasado\s+mañana(?=\s|$|[,.])/,
    dows:[['domingo'],['lunes'],['martes'],['miércoles','miercoles'],['jueves'],['viernes'],['sábado','sabado']],
    dowPre:'(?:el\\s+|este\\s+|el\\s+próximo\\s+|el\\s+proximo\\s+)?',
    months:[['enero'],['febrero'],['marzo'],['abril'],['mayo'],['junio'],['julio'],['agosto'],['septiembre','setiembre'],['octubre'],['noviembre'],['diciembre']],
    datePre:'(?:el\\s+)?', ord:'', of:'(?:\\s+de)?',
    inDays:/(^|\s)(?:en|dentro\s+de)\s+(\d+|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(día|días|dia|dias|semana|semanas|mes|meses)(?=\s|$|[,.])/, nextWeek:/la\s+(?:semana\s+que\s+viene|próxima\s+semana|proxima\s+semana)/, nextMonth:/el\s+(?:mes\s+que\s+viene|próximo\s+mes|proximo\s+mes)/,
    nums:{un:1,una:1,dos:2,tres:3,cuatro:4,cinco:5,seis:6,siete:7,ocho:8,nueve:9,diez:10},
    atPre:'(?:a\\s+las|a\\s+la|sobre\\s+las|hacia\\s+las)', hourWords:'una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce',
    am:/(^|\s)(?:de\s+la\s+mañana|por\s+la\s+mañana)(?=\s|$|[,.])/, pm:/(^|\s)(?:de\s+la\s+tarde|de\s+la\s+noche|por\s+la\s+tarde|por\s+la\s+noche|esta\s+noche|esta\s+tarde)(?=\s|$|[,.])/,
    noon:/(^|\s)(?:al\s+)?mediodía|mediodia(?=\s|$|[,.])/, half:null, quarterPast:null, quarterTo:null,
    halfSuffix:/\s+y\s+media(?=\s|$|[,.])/, quarterSuffix:/\s+y\s+cuarto(?=\s|$|[,.])/,
    rep:[[/(^|\s)(?:todos\s+los\s+días|todos\s+los\s+dias|cada\s+día|cada\s+dia|a\s+diario)(?=\s|$|[,.])/,'daily'],[/(^|\s)(?:todas\s+las\s+semanas|cada\s+semana|semanalmente)(?=\s|$|[,.])/,'weekly'],[/(^|\s)(?:todos\s+los\s+meses|cada\s+mes|mensualmente)(?=\s|$|[,.])/,'monthly']],
    repDow:/(?:cada|todos\s+los)\s+(lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)s?/,
    pri:[[/(^|\s)(?:no\s+urgente|no\s+es\s+urgente|sin\s+prisa|prioridad\s+baja)(?=\s|$|[,.!])/,'low'],[/(^|\s)(?:prioridad\s+media)(?=\s|$|[,.!])/,'med'],[/(^|\s)(?:muy\s+urgente|urgente|importante|prioridad\s+alta)(?=\s|$|[,.!])/,'high']],
    who:/(^|\s)(?:responsable|a\s+cargo\s+de|asignado\s+a|asignada\s+a|asignar\s+a)\s+(\S+(?:\s+\S+)?)/,
    catPre:['para','en','de','categoría'],
  },
};
const P_ESC=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
function parseIntl(text, lang){
  const L=PARSE_LANG[lang]; if(!L) return {date:null,time:null,rep:'',cleanText:text};
  let t=' '+String(text).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/\s+/g,' ').trim()+' ';
  const low=s=>lang==='ar'?s:s.toLowerCase();
  let s=low(t); // מחפשים בגרסה מוקטנת ומוחקים מהמקור באותם מיקומים
  const cut=(m)=>{ if(!m) return; const i=m.index+(m[1]&&/^\s+$/.test(m[1])?m[1].length:0), len=m[0].length-(i-m.index); t=t.slice(0,i)+' '.repeat(len)+t.slice(i+len); s=s.slice(0,i)+' '.repeat(len)+s.slice(i+len); };
  const now=new Date(), today=new Date(now.getFullYear(),now.getMonth(),now.getDate());
  const addDays=n=>{ const d=new Date(today); d.setDate(d.getDate()+n); return d; };
  let date=null, time=null, rep='', m;
  const word=r=>new RegExp('(^|\\s)'+r+'(?=\\s|$|[,.!?])');
  const num=x=>/^\d+$/.test(x)?+x:(L.nums[x]||null);
  // חזרתיות
  if((m=s.match(L.repDow))){ rep='weekly'; const dn=m[1]; L.dows.forEach((names,i)=>{ if(names.some(n=>dn.startsWith(n.slice(0,4)))){ let diff=i-now.getDay(); if(diff<0) diff+=7; date=addDays(diff); } }); cut(m); }
  else for(const [re,r] of L.rep){ if((m=s.match(re))){ rep=r; cut(m); break; } }
  // בוקר/ערב/צהריים – לפני התאריך ("de la mañana" אינו "מחר")
  let isAm=false, isPm=false;
  if((m=s.match(L.noon))){ time='12:00'; cut(m); }
  let partTxt='';
  if((m=s.match(L.am))){ isAm=true; partTxt=m[0]; cut(m); }
  if((m=s.match(L.pm))){ isPm=true; partTxt=m[0]; if(/tonight|ce\s+soir|esta\s+noche|بالليل|الليلة/.test(m[0])) date=new Date(today); cut(m); }
  // "in an hour" / "через 20 минут" / "dans 20 minutes"
  if(!time&&(m=s.match(/(^|\s)(?:in|dans|en|dentro\s+de|через|بعد)\s+(\d{1,3}|an|a|une|un|una|uno|час|ساعة|saa)?\s*(hours?|heures?|horas?|hora|minutes?|minuts?|mins?|minutos?|minuto|часа?|часов|минут[уы]?|минуты|دقيقة|دقائق|ساعة|ساعات)(?=\s|$|[,.!])/))){
    const w=m[2]||'', u=m[3];
    const n = /^\d+$/.test(w) ? +w : 1;
    const isH=/hour|heure|hora|час|ساع/.test(u);
    const d=new Date(now.getTime()+(isH?n*60:n)*60000);
    date=new Date(d.getFullYear(),d.getMonth(),d.getDate());
    time=String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
    cut(m);
  }
  // תאריך
  if(date){}
  else if((m=s.match(L.after))){ date=addDays(2); cut(m); }
  else if((m=s.match(L.tomorrow))){ date=addDays(1); cut(m); }
  else if((m=s.match(L.today))){ date=new Date(today); if(/tonight|ce\s+soir|esta\s+noche|الليلة/.test(m[0])) isPm=true; cut(m); }
  if(!date){
    for(let i=0;i<7&&!date;i++){ for(const n of L.dows[i]){ if((m=s.match(word(L.dowPre+P_ESC(n))))){ let diff=i-now.getDay(); if(diff<=0) diff+=7; if(/next|следующ|próximo|proximo/.test(m[0])&&diff<7&&lang==='en') diff+=0; date=addDays(diff); cut(m); break; } } }
  }
  if(!date){
    const mNames=L.months.map((ns,i)=>ns.map(n=>[n,i])).flat().sort((a,b)=>b[0].length-a[0].length);
    const alt=mNames.map(x=>P_ESC(x[0])).join('|'), idx=n=>mNames.find(x=>x[0]===n)[1];
    const mk=(dd,mon,yy)=>{ let y=yy?+yy:today.getFullYear(); let d=new Date(y,idx(mon),+dd); if(!yy&&d<today) d=new Date(y+1,idx(mon),+dd); return (+dd>=1&&+dd<=31)?d:null; };
    if((m=s.match(new RegExp('(^|\\s)'+L.datePre+'(\\d{1,2})'+L.ord+L.of+'\\s+('+alt+')\\.?(?:\\s+(\\d{4}))?(?=\\s|$|[,.])')))){ date=mk(m[2],m[3],m[4]); if(date) cut(m); }
    else if((m=s.match(new RegExp('(^|\\s)(?:on\\s+)?('+alt+')\\.?\\s+(\\d{1,2})'+L.ord+'(?:,?\\s+(\\d{4}))?(?=\\s|$|[,.])')))){ date=mk(m[3],m[2],m[4]); if(date) cut(m); }
    else if((m=s.match(/(^|\s)(?:on\s+|le\s+|el\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?=\s|$|[,])/))){
      let a=+m[2], b=+m[3]; if(lang==='en'&&a<=12&&b>12){ [a,b]=[b,a]; } // 11/15 = 15 בנובמבר
      if(a>=1&&a<=31&&b>=1&&b<=12){ let y=m[4]?(+m[4]<100?2000+ +m[4]:+m[4]):today.getFullYear(); let d=new Date(y,b-1,a); if(!m[4]&&d<today) d=new Date(y+1,b-1,a); date=d; cut(m); }
    }
  }
  if(!date&&(m=s.match(L.inDays))){
    const g=m.slice(1).filter(x=>x!==undefined&&!/^\s*$/.test(x)); const n=num(g[0])||1; const unit=(g[1]||g[0]||'');
    const mult=/week|недел|semaine|semana|أسبوع|اسبوع/.test(unit)?7:/month|месяц|mois|mes|شهر/.test(unit)?30:1;
    if(/أسبوعين|اسبوعين|يومين/.test(g[0])) date=addDays(2*(/يومين/.test(g[0])?1:7)); else date=addDays(n*mult); cut(m);
  }
  if(!date&&(m=s.match(L.nextWeek))){ date=addDays(7); cut(m); }
  if(!date&&(m=s.match(L.nextMonth))){ const d=new Date(today); d.setMonth(d.getMonth()+1); date=d; cut(m); }
  // שעה
  if(!time){
    const HW=L.hourWords, hw=x=>{ if(/^\d+$/.test(x)) return +x; const list=HW.split('|').map(v=>v.replace(/\\s\+/g,' ')); const i=list.indexOf(x.replace(/\s+/g,' ')); if(i<0) return null; if(lang==='ar'){ const base=[11,12,1,2,3,4,5,6,7,8,9,10,1,2,3,4,5,6,7,8,9,10]; return base[i]; } if(lang==='ru'&&i===0) return 1; return lang==='ru'?i:i+1; };
    const H='(\\d{1,2}|'+HW+')';
    let hh=null, mm=0;
    if(L.half&&(m=s.match(new RegExp(L.half.source+H+'(?=\\s|$)')))){ hh=hw(m[1]); mm=30; cut(m); }
    else if(L.quarterPast&&(m=s.match(new RegExp(L.quarterPast.source+H+'(?=\\s|$)')))){ hh=hw(m[1]); mm=15; cut(m); }
    else if(L.quarterTo&&(m=s.match(new RegExp(L.quarterTo.source+H+'(?=\\s|$)')))){ hh=hw(m[1]); if(hh!=null){ hh=hh===1?12:hh-1; mm=45; } cut(m); }
    else if((m=s.match(/(^|\s)(?:at\s+|à\s+|a\s+las\s+|a\s+la\s+|в\s+|الساعة\s+)?(\d{1,2})[:.h](\d{2})(?:\s*h)?(?=\s|$|[,.!]|[ap]m)/))){ hh=+m[2]; mm=+m[3]; cut(m); }
    else if(lang==='en'&&(m=s.match(/(^|\s)(?:at\s+)?(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)(?=\s|$|[,.!])/))){ hh=+m[2]; if(/p/.test(m[3])) isPm=true; else isAm=true; cut(m); }
    else if(lang==='fr'&&(m=s.match(/(^|\s)(?:à\s+|a\s+|vers\s+)?(\d{1,2})\s*h(?:eures?)?(?:\s*(\d{2}))?(?=\s|$|[,.!])/))){ hh=+m[2]; mm=m[3]?+m[3]:0; cut(m); }
    else if((m=s.match(new RegExp('(^|\\s)'+L.atPre+'\\s+'+H+'(?:\\s+(\\d{2}))?'+(L.hourSuffix?'(?:'+L.hourSuffix.source+')?':'')+'(?=\\s|$|[,.!])')))){ hh=hw(m[2]); if(m[3]) mm=+m[3]; cut(m); }
    if(hh!=null){
      // "ونص" / "et demie" / "y media" אחרי השעה
      const rest=s;
      if(L.halfSuffix&&(m=rest.match(L.halfSuffix))&&mm===0){ mm=30; cut(m); }
      else if(L.quarterSuffix&&(m=rest.match(L.quarterSuffix))&&mm===0){ mm=15; cut(m); }
      if(hh>=0&&hh<=23&&mm>=0&&mm<=59){
        if(isPm&&hh<12) hh+=12; else if(isAm&&hh===12) hh=0;
        else if(!isAm&&!isPm&&hh>=1&&hh<=6) hh+=12; // כמו בעברית: 1–6 בלי "בבוקר" = אחר הצהריים
        time=String(hh).padStart(2,'0')+':'+String(mm).padStart(2,'0');
      }
    }
  }
  // "tomorrow evening" בלי שעה: עד היום מילת חלק-היום נמחקה ולא נשאר כלום.
  // אותן ברירות מחדל כמו בעברית, כדי ששש השפות יתנהגו זהה.
  if(!time&&partTxt){
    time = /morning|mañana|manana|matin|утр|صباح/.test(partTxt) ? DAY_PART['בוקר']
         : /afternoon|tarde|après-midi|apres-midi|après\s+midi|дня|днём|днем|بعد\s*الظهر/.test(partTxt) ? DAY_PART['אחה"צ']
         : /night|nuit|ноч|ليل/.test(partTxt) ? DAY_PART['לילה']
         : DAY_PART['ערב'];
  }
  // חלק-יום בלי יום: היום, ואם השעה עברה - מחר
  if(time&&!date&&partTxt){
    const [hh2,mm2]=time.split(':').map(Number);
    const d0=new Date(now.getFullYear(),now.getMonth(),now.getDate(),hh2,mm2);
    date=new Date(now.getFullYear(),now.getMonth(),now.getDate()+(d0<=now?1:0));
  }
  const cleanText=t.replace(/\s+/g,' ').replace(/\s+([,.!?])/g,'$1').replace(/^[\s,.\-–]+|[\s,\-–]+$/g,'').trim();
  return {date,time,rep,cleanText};
}
// דחיפות / קטגוריה / אחראי בשפה הנוכחית
function intlPri(name, lang){
  const L=PARSE_LANG[lang]; if(!L) return {name,pri:''};
  const s=lang==='ar'?name:name.toLowerCase();
  for(const [re,p] of L.pri){ const m=s.match(re); if(m&&(name.slice(0,m.index)+name.slice(m.index+m[0].length)).trim()){ return {name:(name.slice(0,m.index)+(m[1]||' ')+name.slice(m.index+m[0].length)).replace(/\s+/g,' ').trim(),pri:p}; } }
  return {name,pri:''};
}
function intlCat(name, lang, cats){
  const L=PARSE_LANG[lang]; if(!L) return {name,cat:''};
  const s=lang==='ar'?name:name.toLowerCase();
  // צורות שלא דורשות מילת יחס ("домой"), לפני הכלל הרגיל
  for(const [c,re] of (L.catBare||[])){
    if(!cats.includes(c)) continue;
    const m=s.match(re);
    if(m){ const rest=(name.slice(0,m.index)+(m[1]||'')+name.slice(m.index+m[0].length)).replace(/\s+/g,' ').trim(); if(rest) return {name:rest,cat:c}; }
  }
  const opts=cats.map(c=>[c,(typeof tr==='function'?tr(c):c)]).flatMap(([c,d])=>[[c,d],[c,c]]).filter(x=>x[1]).sort((a,b)=>b[1].length-a[1].length);
  for(const [c,d] of opts){
    let dd=P_ESC(lang==='ar'?d:d.toLowerCase());
    if(lang==='ru') dd=dd.replace(/[аяоеиыуюь]$/,'')+'[а-яё]{0,3}'; // יחסות: дом → дома, работа → работы
    const pre=L.catPre.map(P_ESC).join('|');
    const re=L.catJoin?new RegExp('(^|\\s)(?:(?:'+pre+')\\s*|ال)?'+dd.replace(/^ال/,'(?:ال)?')+'(?=\\s|$|[,.!])'):new RegExp('(^|\\s)(?:(?:'+pre+')\\s+(?:the\\s+|la\\s+|le\\s+|el\\s+|l\'|los\\s+|las\\s+)?)'+dd+'(?=\\s|$|[,.!])');
    const m=s.match(re);
    if(m){ const rest=(name.slice(0,m.index)+(m[1]||'')+name.slice(m.index+m[0].length)).replace(/\s+/g,' ').trim(); if(rest) return {name:rest,cat:c}; }
  }
  return {name,cat:''};
}
function intlWho(name, lang, members){
  const L=PARSE_LANG[lang]; if(!L||!members.length) return {name,who:null};
  const m=name.match(L.who); if(!m) return {name,who:null};
  const words=m[2].split(' ');
  for(const n of [words.join(' '),words[0]]){
    const hit=members.find(x=>x.name.toLowerCase()===n.toLowerCase()||x.name.split(' ')[0].toLowerCase()===n.toLowerCase());
    if(hit){ const full=m[0].slice(0,m[0].length-m[2].length)+n; return {name:name.replace(full,' ').replace(/\s+/g,' ').trim(),who:{uid:hit.uid,name:hit.name}}; }
  }
  return {name,who:null};
}
const PARSE_LANG_OF=text=>HEB_CH.test(text)?'he':(PARSE_LANG[curLang]?curLang:'he');
function parseDateTime(text){ const l=PARSE_LANG_OF(text); return l==='he'?parseHebrewDateTime(text):parseIntl(text,l); }

module.exports = {
  parseHebrewDateTime,
  parseIntl,
  intlCat,
  DAY_PART,
  setLang(l) { curLang = l; },
};
