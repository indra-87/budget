// 실행: node tests/importer.test.mjs
import assert from 'node:assert/strict';
import { parseDate, parseAmount, findHeader, extractRows, classify, buildCommit, canonicalMerchant } from '../js/importer.js';
const ok = (name, fn) => { fn(); console.log('✓', name); };
const today = new Date(2026, 10, 6);

ok('날짜/금액 파싱', () => {
  assert.equal(parseDate('2026.11.05', today), '2026-11-05');
  assert.equal(parseDate('26/11/05 13:22', today), '2026-11-05');
  assert.equal(parseDate('2026년 11월 5일', today), '2026-11-05');
  assert.equal(parseDate('11.05', today), '2026-11-05');
  assert.equal(parseDate('12.20', today), '2025-12-20');
  assert.equal(parseDate(46331, today), '2026-11-05');
  assert.equal(parseDate('20261105', today), '2026-11-05');
  assert.equal(parseDate('합계', today), null);
  assert.equal(parseAmount('12,000원'), 12000);
  assert.equal(parseAmount('-5,500'), -5500);
  assert.equal(parseAmount('△3,000'), -3000);
});

ok('사용처 통일', () => {
  assert.equal(canonicalMerchant('쿠팡(주)'), '쿠팡');
  assert.equal(canonicalMerchant('쿠팡이츠'), '쿠팡이츠');
  assert.equal(canonicalMerchant('(주)지마켓'), 'G마켓');
  assert.equal(canonicalMerchant('네이버페이'), '네이버');
  assert.equal(canonicalMerchant('동네빵집'), '동네빵집');
});

const table = [
  ['신한카드 이용내역'], [''],
  ['이용일자', '이용카드', '가맹점명', '이용금액', '승인번호', '취소상태'],
  ['2026.11.01', '본인', '쿠팡(주)', '17,130', '111', ''],
  ['2026.11.02', '본인', '(주)지마켓', '37,140', '112', ''],   // 삼진어묵 22,260 + 스팸 14,880 묶음
  ['2026.11.03', '본인', '넷플릭스', '17,000', '113', ''],    // 구독 → 신규
  ['2026.11.03', '본인', '스타벅스', '5,500', '114', ''],
  ['2026.11.04', '본인', '스타벅스', '5,500', '115', '취소'],
  ['2026.11.05', '본인', '네이버페이', '18,300', '116', ''],
  ['합계', '', '', '100,570', '', ''],
];
const txs = [
  { id: 'a', tx_date: '2026-11-01', item: '핫식스', amount: 17130, payment: '미기록', merchant: '쿠팡' },
  { id: 'b', tx_date: '2026-11-02', item: '삼진어묵', amount: 22260, payment: '미기록', merchant: 'G마켓' },
  { id: 'c', tx_date: '2026-11-02', item: '스팸', amount: 14880, payment: '미기록', merchant: 'G마켓' },
  { id: 'd', tx_date: '2026-11-04', item: '김치', amount: 18300, payment: 'shinhan_solplan', merchant: '네이버' },
  { id: 'e', tx_date: '2026-10-20', item: '과거', amount: 1000, payment: 'shinhan_solplan', merchant: 'x', import_key: 'old' },
];

ok('머리글 찾기 + 행 추출', () => {
  const { headerRow, cols } = findHeader(table);
  assert.equal(headerRow, 2);
  assert.deepEqual([cols.date, cols.merchant, cols.amount, cols.approval, cols.status], [0, 2, 3, 4, 5]);
  const rows = extractRows(table, headerRow, cols, today);
  assert.equal(rows.length, 6);
  assert.equal(rows[4].cancel, true);
});

ok('분류: 중복(단건/묶음), 신규, 취소 짝', () => {
  const { headerRow, cols } = findHeader(table);
  const items = classify(extractRows(table, headerRow, cols, today), txs, 'shinhan_solplan');
  const by = (m) => items.find((x) => x.merchantRaw === m && !x.cancel);
  assert.equal(by('쿠팡(주)').status, 'dup');
  assert.equal(by('쿠팡(주)').area, 'online');
  assert.equal(by('(주)지마켓').status, 'dup');
  assert.equal(by('(주)지마켓').matches.length, 2);
  assert.equal(by('넷플릭스').status, 'new');
  assert.equal(by('스타벅스').status, 'cancelled');
  assert.equal(items.find((x) => x.cancel).status, 'cancel');
  assert.equal(by('네이버페이').status, 'dup');
  assert.equal(by('네이버페이').matches[0].id, 'd');

  const { inserts, links } = buildCommit(items);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].item, '넷플릭스');
  assert.equal(links.length, 4);
  const la = links.find((l) => l.id === 'a');
  assert.equal(la.patch.payment, 'shinhan_solplan');
  assert.equal(la.patch.area, 'online');
  assert.equal(links.find((l) => l.id === 'd').patch.payment, undefined);

  // 반영 후 같은 파일을 다시 올리면 전부 '이미 가져옴'
  const after = txs.map((t) => { const l = links.find((x) => x.id === t.id); return l ? { ...t, ...l.patch } : t; })
    .concat(inserts.map((r, i) => ({ ...r, id: `n${i}` })));
  const again = classify(extractRows(table, headerRow, cols, today), after, 'shinhan_solplan');
  assert.equal(again.filter((x) => x.status === 'imported').length, 4);
  assert.equal(again.filter((x) => x.status === 'new' || x.status === 'dup').length, 0);
});

ok('승인번호 없을 때 같은 날 같은 금액 2건 구분', () => {
  const t = [['거래일', '가맹점', '금액'], ['2026-11-01', 'A', 1000], ['2026-11-01', 'A', 1000]];
  const { headerRow, cols } = findHeader(t);
  const items = classify(extractRows(t, headerRow, cols, today), [], 'shinhan_hipoint');
  assert.notEqual(items[0].key, items[1].key);
});


ok('순천사랑: 명세서 금액은 결제액(face)과 비교, 가져올 때 할인 적용', () => {
  const t = [['거래일', '가맹점', '금액'], ['2026-11-04', '동네마트', 10000], ['2026-11-05', '빵집', 5000]];
  const { headerRow, cols } = findHeader(t);
  const txs = [{ id: 's', tx_date: '2026-11-04', item: '장보기', amount: 9000, face_amount: 10000, discount_rate: 10, payment: '순천사랑', merchant: '동네마트' }];
  const items = classify(extractRows(t, headerRow, cols, today), txs, '순천사랑');
  assert.equal(items[0].status, 'dup');
  const { inserts } = buildCommit(items, { discountRate: 15 });
  assert.equal(inserts.length, 1);
  assert.deepEqual([inserts[0].amount, inserts[0].face_amount, inserts[0].discount_rate], [4250, 5000, 15]);
});
console.log('\n가져오기 테스트 통과');

import { parseScreenshotText, mergeScreenshotRows, guessCard } from '../js/screenshot.js';
ok('캡처 인식 텍스트 → 이용내역 (삼성카드 앱)', () => {
  const text = `삼성카드 & MILEAGE PLATINU
총 이용금액
2,581,837원
2026.11.01~2026.11.30
총 7건                                            2,581,837 원
11월 26일 목요일
> 주식회사 지마켓 멜               25,360 원
26.11.26 18:06 | 일시불                       B
118 22% 일요일
4     호텔스닷컴-익스피디아 [1      770,504 원
26.11.22 22:52 _ 일시불                       =
-검    (주)진에어 미                1,473,800 원
26.11.22 00:57 | 일시불                       에
11월 21일 토요일
... TOKYO DISNEY RESORT 260,683 원
30,000 JPY
261121 Y=
> 에스케이텔레콤 (주)              2,370 원
26.11.16 10:10 | 일시불                        El
o 주식회사 지마켓 E               22,260 원
26.11.02 17:56 _ 일시불                        티
여기까지 12월 납부하실 금액
이용안내`;
  const { rows, total } = parseScreenshotText(text, new Date(2026, 10, 29));
  assert.deepEqual(total, { count: 7, amount: 2581837 });
  assert.equal(guessCard(text), 'samsung_andmileage');
  assert.equal(parseScreenshotText('주식회사 지마켓 AE   25,360 원\n26.11.26 18:06 | 일시불', new Date(2026, 10, 29)).rows[0].merchantRaw, '주식회사 지마켓');
  assert.deepEqual(rows.map((r) => r.merchantRaw), ['주식회사 지마켓', '호텔스닷컴-익스피디아', '(주)진에어', 'TOKYO DISNEY RESORT', '에스케이텔레콤 (주)', '주식회사 지마켓']);
  assert.deepEqual(rows.map((r) => `${r.date} ${r.time}`), ['2026-11-26 18:06', '2026-11-22 22:52', '2026-11-22 00:57', '2026-11-21 ', '2026-11-16 10:10', '2026-11-02 17:56']);
  assert.equal(rows[3].overseas, true);
  assert.equal(rows[3].note, '30,000 JPY');
  // 두 장이 겹치면 날짜·시간·금액이 같은 건은 하나만
  const merged = mergeScreenshotRows([rows.slice(0, 3), rows.slice(1)]);
  assert.equal(merged.length, 6);
  // 같은 캡처를 다시 올리면 '이미 가져옴', 엑셀로 가져온 건과 겹치면 '중복 의심'
  const items = classify(rows, [], 'samsung_andmileage');
  const { inserts } = buildCommit(items);
  assert.equal(inserts[3].note, '30,000 JPY');
  const saved = inserts.map((r, i) => ({ ...r, id: `x${i}` }));
  const again = classify(parseScreenshotText(text, new Date(2026, 10, 29)).rows, saved, 'samsung_andmileage');
  assert.equal(again.filter((x) => x.status === 'imported').length, 6);
  const fromExcel = [{ id: 'e', tx_date: '2026-11-02', amount: 22260, payment: 'samsung_andmileage', import_key: 'samsung_andmileage|A|123|22260' }];
  const cross = classify(rows, fromExcel, 'samsung_andmileage');
  assert.equal(cross[5].status, 'imported');
  assert.equal(buildCommit(cross).links.length, 0);
});
console.log('캡처 테스트 통과');
