// ─────────────────────────────────────────────────────────────
// 카드 앱 이용내역 캡처 → 문자 인식(OCR) 텍스트 → 이용내역 행
// (삼성카드 앱 '카드이용내역' 화면 기준. 다른 카드 앱도 비슷한 배치면 대부분 읽혀요)
//
//  가맹점명 ............ 25,360 원      ← 금액이 끝에 있는 줄 = 한 건의 시작
//  26.11.26 18:06 | 일시불              ← 다음 몇 줄 안의 날짜(·시간)
//  30,000 JPY                           ← 외화 금액이 있으면 해외 결제
// ─────────────────────────────────────────────────────────────

const AMOUNT_END = /(-?\d{1,3}(?:[,.]\d{3})+|-?\d{3,})\s*원\s*\S{0,2}\s*$/;
const DATE_LINE = /^\D{0,3}(\d{2})\s*[.,]?\s*(\d{2})\s*[.,]?\s*(\d{2})(?:\s+(\d{1,2})\s*[:.]\s*(\d{2}))?/;
const HEADER_DATE = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/;
const FOREIGN = /(\d[\d,.]*)\s*(JPY|USD|EUR|CNY|GBP|HKD|TWD|THB|VND|SGD|AUD|CAD|PHP|CHF|NZD|MYR|IDR)\b/;
const pad = (n) => String(n).padStart(2, '0');

// 아이콘 등이 글자로 잘못 읽힌 앞뒤 찌꺼기 지우기
function cleanMerchant(s) {
  const t = s.replace(/[|_]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const junkHead = (x) => !/[가-힣A-Za-z]{2,}/.test(x) && !/^\(주\)$|^㈜$/.test(x);
  const junkTail = (x) => x.length === 1 || (x.length <= 2 && /[^가-힣A-Za-z0-9]/.test(x))
    || (/^[A-Za-z]{2}$/.test(x) && /[가-힣]/.test(t.join(' '))); // 한글 상호 뒤의 'AE' 같은 아이콘 글자
  while (t.length > 1 && junkHead(t[0])) t.shift();
  while (t.length > 1 && junkTail(t[t.length - 1])) t.pop();
  return t.join(' ').trim();
}

function validYmd(yy, mm, dd, today) {
  const y = 2000 + Number(yy);
  const cy = today.getFullYear();
  if (y < cy - 2 || y > cy + 1) return null;
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  return `${y}-${pad(mm)}-${pad(dd)}`;
}

export function parseScreenshotText(text, today = new Date()) {
  let lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 화면의 총 건수·합계 (예: "총 7건 2,581,837 원") → 인식 결과 검증용
  let total = null;
  const totalIdx = lines.findIndex((l) => /^총\s*\d+\s*건/.test(l));
  if (totalIdx >= 0) {
    const m = lines[totalIdx].match(/^총\s*(\d+)\s*건.*?([\d,]{4,})\s*원/);
    if (m) total = { count: Number(m[1]), amount: Number(m[2].replace(/[^\d]/g, '')) };
    lines = lines.slice(totalIdx + 1);
  }
  const stop = lines.findIndex((l) => /여기까지|이용안내/.test(l));
  if (stop >= 0) lines = lines.slice(0, stop);

  // 연도 힌트: "2026.11.01~2026.11.30" 같은 기간 표기
  const rangeYear = (String(text).match(/(20\d{2})\s*[.\-]\s*\d{1,2}\s*[.\-]\s*\d{1,2}\s*~/) || [])[1];
  const baseYear = rangeYear ? Number(rangeYear) : today.getFullYear();

  const rows = [];
  let headerDate = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h = line.match(HEADER_DATE);
    if (h && !AMOUNT_END.test(line)) {
      headerDate = `${baseYear}-${pad(h[1])}-${pad(h[2])}`;
      continue;
    }
    const am = line.match(AMOUNT_END);
    if (!am || /총|이용금액|합계|결제예정|납부/.test(line)) continue;
    const merchantRaw = cleanMerchant(line.slice(0, am.index));
    if (!merchantRaw) continue;
    let amount = Number(am[1].replace(/[^\d-]/g, ''));
    if (!amount) continue;

    // 이 건에 딸린 줄들 (다음 금액 줄 전까지, 최대 4줄)
    const block = [];
    for (let j = i + 1; j < lines.length && j <= i + 4; j++) {
      if (AMOUNT_END.test(lines[j]) || (HEADER_DATE.test(lines[j]) && !DATE_LINE.test(lines[j]))) break;
      block.push(lines[j]);
    }
    let date = null, time = '';
    for (const b of block) {
      const d = b.match(DATE_LINE);
      if (d) {
        date = validYmd(d[1], Number(d[2]), Number(d[3]), today);
        if (date && d[4]) time = `${pad(d[4])}:${d[5]}`;
        if (date) break;
      }
    }
    date = date || headerDate;
    if (!date) continue;
    const fx = block.map((b) => b.match(FOREIGN)).find(Boolean);
    const cancel = amount < 0 || /취소/.test(line) || block.some((b) => /취소/.test(b));
    rows.push({
      line: rows.length + 1, date, time, merchantRaw, amount: Math.abs(amount), cancel,
      approval: '', cardLabel: '', overseas: !!fx || block.some((b) => /해외/.test(b)),
      note: fx ? `${fx[1]} ${fx[2]}` : '',
    });
  }
  return { rows, total };
}

// 여러 장 캡처를 합치기: 날짜·시간·금액이 같은 건은 겹친 부분으로 보고 하나만 남김
export function mergeScreenshotRows(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const r of list) {
      const k = r.time ? `${r.date} ${r.time}|${r.amount}|${r.cancel}` : null;
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      out.push({ ...r, line: out.length + 1 });
    }
  }
  return out;
}

// 캡처에 보이는 카드 이름으로 결제수단 추측
export function guessCard(text) {
  const t = String(text).toUpperCase();
  if (/MILEAGE|앤마일리지|스카이패스/.test(t)) return 'samsung_andmileage';
  if (/PLAN\+|쏠\s*플랜|SOL\s*PLAN/.test(t)) return 'shinhan_solplan';
  if (/하이포인트|HI-?POINT/.test(t)) return 'shinhan_hipoint';
  return null;
}
