import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(__dirname, '..', 'ybu-seat-helper.user.js');
const code = fs.readFileSync(scriptPath, 'utf8');

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
  Date,
  Math,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Set,
  Map,
  RegExp,
  JSON,
  Error,
};
sandbox.globalThis = sandbox;

vm.runInNewContext(code, sandbox, { filename: scriptPath });
const H = sandbox.__YBU_SEAT_TEST_HOOKS__;
assert.ok(H, '应当在无 window 环境下导出 __YBU_SEAT_TEST_HOOKS__');

// 1. parseHHMM / formatHHMM
assert.equal(H.parseHHMM('00:00'), 0);
assert.equal(H.parseHHMM('08:30'), 510);
assert.equal(H.parseHHMM('22:30'), 1350);
assert.equal(H.parseHHMM('24:00'), 1440);
assert.equal(H.formatHHMM(510), '08:30');
assert.equal(H.formatHHMM(1350), '22:30');
assert.equal(H.formatDuration(210), '3.5h');
assert.equal(H.formatDuration(180), '3h');
assert.throws(() => H.parseHHMM('25:00'));

const toHostArray = (arr) => Array.from(arr);

// 2. mergeIntervals & computeFreeIntervals
const merged = H.mergeIntervals([
  { startMin: H.parseHHMM('09:00'), endMin: H.parseHHMM('11:00') },
  { startMin: H.parseHHMM('10:30'), endMin: H.parseHHMM('12:00') },
  { startMin: H.parseHHMM('12:00'), endMin: H.parseHHMM('13:00') },
  { startMin: H.parseHHMM('15:00'), endMin: H.parseHHMM('16:00') },
]);
assert.deepEqual(
  toHostArray(merged.map((iv) => H.formatRange(iv))),
  ['09:00-13:00', '15:00-16:00']
);

const free = H.computeFreeIntervals(
  H.parseHHMM('08:00'),
  H.parseHHMM('22:30'),
  [
    { startMin: H.parseHHMM('08:00'), endMin: H.parseHHMM('10:00') },
    { startMin: H.parseHHMM('14:00'), endMin: H.parseHHMM('16:00') },
  ],
  [{ startMin: H.parseHHMM('12:00'), endMin: H.parseHHMM('12:30') }]
);
assert.deepEqual(
  toHostArray(free.map((iv) => H.formatRange(iv))),
  ['10:00-12:00', '12:30-14:00', '16:00-22:30']
);

// 3. coveringFreeInterval & longestFreeInterval
const cov = H.coveringFreeInterval(free, H.parseHHMM('17:00'), H.parseHHMM('21:00'));
assert.ok(cov);
assert.equal(H.formatRange(cov), '16:00-22:30');
assert.equal(H.coveringFreeInterval(free, H.parseHHMM('11:30'), H.parseHHMM('13:00')), null);

const tieFree = [
  { startMin: H.parseHHMM('08:00'), endMin: H.parseHHMM('11:00') },
  { startMin: H.parseHHMM('13:00'), endMin: H.parseHHMM('16:00') },
  { startMin: H.parseHHMM('18:00'), endMin: H.parseHHMM('20:00') },
];
assert.equal(H.formatRange(H.longestFreeInterval(tieFree)), '08:00-11:00');
assert.equal(H.formatRange(H.longestFreeInterval(tieFree, H.parseHHMM('10:00'))), '13:00-16:00');

// 4. parseRoomItem (验证延大真实 JSON 与 JS 周几映射 tues / thur / fri)
const realRoom = {
  id: 4906,
  capacity: 256,
  startSeatNum: 1,
  firstLevelName: '科技图书馆',
  secondLevelName: ' 2F ',
  thirdLevelName: '智慧学习空间',
  reserveBeforeTime: '07:45',
  status: 0,
  planUrl: 'http://pan-yz.chaoxing.com/thumbnail/origin/058d37f63d9f3a28ab27a5984c64e1b6',
  seatSpecialTime: {
    friStartTime: '08:00',
    friEndTime: '22:30',
    friPauseTimes: [],
    tuesStartTime: '08:30',
    tuesEndTime: '22:00',
    thurStartTime: '09:00',
    thurEndTime: '21:30',
  },
};
const fri = H.parseRoomItem(realRoom, '2026-12-25', H.DEFAULT_DEPT_ID_ENC);
assert.equal(fri.id, 4906);
assert.equal(fri.floor, '2F');
assert.equal(fri.fullName, '科技图书馆 2F 智慧学习空间');
assert.equal(H.formatHHMM(fri.openStart), '08:00');
assert.equal(H.formatHHMM(fri.openEnd), '22:30');
assert.equal(fri.seatNumbers()[0], '001');
assert.equal(fri.seatNumbers().at(-1), '256');
assert.ok(fri.selectUrl('2026-12-25').includes('id=4906'));
assert.ok(fri.selectUrl('2026-12-25').includes(H.DEFAULT_DEPT_ID_ENC));

const tues = H.parseRoomItem(realRoom, '2026-12-22', H.DEFAULT_DEPT_ID_ENC);
assert.equal(H.formatHHMM(tues.openStart), '08:30');
assert.equal(H.formatHHMM(tues.openEnd), '22:00');

const thur = H.parseRoomItem(realRoom, '2026-12-24', H.DEFAULT_DEPT_ID_ENC);
assert.equal(H.formatHHMM(thur.openStart), '09:00');
assert.equal(H.formatHHMM(thur.openEnd), '21:30');

// 5. parseUsedTimesPayload
const pList = H.parseUsedTimesPayload({
  success: true,
  data: [
    { seatNum: '34', startTime: '08:00', endTime: '11:30' },
    { seatNum: 34, beginTime: '2026-12-25 14:00', endTime: '2026-12-25 17:00' },
  ],
});
assert.equal(pList.warnings.length, 0);
assert.deepEqual(
  toHostArray(pList.occupied['034'].map((iv) => H.formatRange(iv))),
  ['08:00-11:30', '14:00-17:00']
);

const sMs = Date.UTC(2026, 11, 25, 1, 30); // 北京时间 09:30
const eMs = Date.UTC(2026, 11, 25, 4, 0);  // 北京时间 12:00
const pMs = H.parseUsedTimesPayload({
  success: true,
  data: [{ seatId: 7, startTime: sMs, endTime: eMs }],
});
assert.equal(pMs.warnings.length, 0);
assert.deepEqual(
  toHostArray(pMs.occupied['007'].map((iv) => H.formatRange(iv))),
  ['09:30-12:00']
);

const pDict = H.parseUsedTimesPayload({
  success: true,
  data: {
    5: ['08:00-10:00', { start: '13:00', end: '15:30' }],
  },
});
assert.equal(pDict.warnings.length, 0);
assert.deepEqual(
  toHostArray(pDict.occupied['005'].map((iv) => H.formatRange(iv))),
  ['08:00-10:00', '13:00-15:30']
);

// 6. sanitizeForProbe
const cleaned = H.sanitizeForProbe({
  success: true,
  data: [
    {
      roomId: 4906,
      firstLevelName: '科技图书馆',
      seatName: '034',
      uid: 123456,
      userName: '张三',
      token: 'secret',
      startTime: '08:00',
      endTime: '11:00',
    },
    { roomId: 4906, seatNum: '002' },
    { roomId: 4906, seatNum: '003' },
    { roomId: 4906, seatNum: '004' },
  ],
});
assert.equal(cleaned.data[0].roomId, 4906);
assert.equal(cleaned.data[0].firstLevelName, '科技图书馆');
assert.equal(cleaned.data[0].seatName, '034');
assert.equal(cleaned.data[0].uid, '<redacted>');
assert.equal(cleaned.data[0].userName, '<redacted>');
assert.equal(cleaned.data[0].token, '<redacted>');
assert.equal(cleaned.data.length, 4);
assert.ok(String(cleaned.data[3]).includes('truncated'));

// 7. upgradePlanUrl
assert.equal(
  H.upgradePlanUrl('http://pan-yz.chaoxing.com/thumbnail/origin/abc'),
  'https://pan-yz.chaoxing.com/thumbnail/origin/abc'
);
assert.equal(
  H.upgradePlanUrl('https://pan-yz.chaoxing.com/thumbnail/origin/abc'),
  'https://pan-yz.chaoxing.com/thumbnail/origin/abc'
);
assert.equal(H.upgradePlanUrl('javascript:alert(1)'), '');
assert.equal(H.upgradePlanUrl(''), '');

// 8. createDemoDataset & buildRoomSummary
const demo = H.createDemoDataset('2026-12-25', H.DEFAULT_DEPT_ID_ENC);
assert.equal(demo.rooms.length, 11);
const demo4908 = demo.rooms.find((r) => r.id === 4908);
const demo4907 = demo.rooms.find((r) => r.id === 4907);
const demo4906 = demo.rooms.find((r) => r.id === 4906);
assert.ok(demo4908 && demo4908.capacity === 295);
assert.ok(demo4907 && demo4907.capacity === 240);
assert.ok(demo4906 && demo4906.capacity === 256 && demo4906.planUrl.startsWith('https://'));

const demoAvails = H.buildRoomAvailability(demo4906, demo.occupancy[demo4906.id]);
assert.equal(demoAvails.length, 256);
const demoSummary = H.buildRoomSummary(
  demo4906,
  demoAvails,
  H.parseHHMM('09:00'),
  H.parseHHMM('12:00')
);
assert.equal(demoSummary.totalSeats, 256);
assert.ok(demoSummary.freeCount > 0 && demoSummary.freeCount <= 256);
assert.ok(demoSummary.freeRate >= 0 && demoSummary.freeRate <= 100);
assert.ok(demoSummary.longestFreeMin > 0);

// 9. 全馆 11 张矢量座位图精确 1..totalSeats 双射校验（总计 2,271 座）
const plans = toHostArray(H.FLOOR_PLANS);
assert.equal(plans.length, 11);
const expectedCounts = {
  '2f_study': 216,
  '3f_south': 295,
  '3f_east': 240,
  '4f_south': 348,
  '4f_east': 108,
  '5f_south': 264,
  '5f_east': 108,
  '6f_south': 184,
  '6f_east': 144,
  '7f_east': 126,
  '7f_south': 242,
};
let grandTotal = 0;
const planByKey = {};
for (const plan of plans) {
  planByKey[plan.key] = plan;
  assert.equal(plan.totalSeats, expectedCounts[plan.key], `totalSeats mismatch for ${plan.key}`);
  const seats = toHostArray(H.collectFloorPlanSeats(plan));
  assert.equal(seats.length, plan.totalSeats, `seat count mismatch for ${plan.key}`);
  const unique = new Set(seats);
  assert.equal(unique.size, plan.totalSeats, `duplicate seat in ${plan.key}`);
  for (let n = 1; n <= plan.totalSeats; n += 1) {
    const k = String(n).padStart(3, '0');
    assert.ok(unique.has(k), `missing seat ${k} in ${plan.key}`);
  }
  grandTotal += plan.totalSeats;
}
assert.equal(grandTotal, 2275);

// 逐图关键位置点检（与用户上传的原图一一对应）
// 2f_study
assert.deepEqual(toHostArray(planByKey['2f_study'].bands[0].blocks[0].top), ['114', '113', '120', '119', '118']);
assert.deepEqual(toHostArray(planByKey['2f_study'].bands[2].blocks[1].top), ['216', '215']);
assert.deepEqual(toHostArray(planByKey['2f_study'].bands[2].blocks[2].top), ['196', '195', '194', '200', '199']);
assert.deepEqual(toHostArray(planByKey['2f_study'].bands[11].blocks[0].bottom), ['001', '002', '005', '006', '007']);

// 3f_south (4908)
assert.equal(planByKey['3f_south'].overlays[0].label, '办公区');
assert.deepEqual(toHostArray(planByKey['3f_south'].bands[0].blocks[0].top), ['286', '287', '288', '289', '290', '291']);
assert.deepEqual(toHostArray(planByKey['3f_south'].bands[0].blocks[1].top), ['292', '293', '294', '295']);
assert.deepEqual(toHostArray(planByKey['3f_south'].bands[11].blocks[2].top), ['011', '012', '013', '014', '015']);

// 3f_east (4907)
assert.deepEqual(toHostArray(planByKey['3f_east'].bands[0].blocks[0].top), ['240', '239']);
assert.deepEqual(toHostArray(planByKey['3f_east'].bands[9].blocks[3].bottom), ['011', '012']);

// 4f_south (特殊顶排 + 中间特殊底排 + 指南针覆盖右上 3 排)
assert.deepEqual(toHostArray(planByKey['4f_south'].bands[0].blocks[0].top), ['139', '140', '141', '142', '143', '144']);
assert.deepEqual(toHostArray(planByKey['4f_south'].bands[0].blocks[1].top), ['237', '238', '239', '240']);
assert.equal(planByKey['4f_south'].bands[0].blocks.length, 2); // 右列指南针
assert.deepEqual(toHostArray(planByKey['4f_south'].bands[11].blocks[1].bottom), ['145', '146', '147', '148']);
assert.deepEqual(toHostArray(planByKey['4f_south'].bands[11].blocks[2].top), ['247', '248', '249', '250', '251', '252']);
assert.deepEqual(toHostArray(planByKey['4f_south'].bands[3].blocks[2].top), ['340', '339', '344', '343', '348', '347']);

// 4f_east
assert.deepEqual(toHostArray(planByKey['4f_east'].bands[0].blocks[0].top), ['100', '099', '104', '103']);
assert.deepEqual(toHostArray(planByKey['4f_east'].bands[8].blocks[1].bottom), ['009', '010']);

// 5f_south
assert.deepEqual(toHostArray(planByKey['5f_south'].bands[0].blocks[2].top), ['260', '259', '264', '263']);
assert.deepEqual(toHostArray(planByKey['5f_south'].bands[10].blocks[0].bottom), ['001', '002', '005', '006']);

// 5f_east
assert.deepEqual(toHostArray(planByKey['5f_east'].bands[0].blocks[1].top), ['108', '107']);
assert.deepEqual(toHostArray(planByKey['5f_east'].bands[8].blocks[0].bottom), ['001', '002', '005', '006']);

// 6f_south (顶部 8+8 长桌 + 底部 2+2 双桌)
assert.equal(planByKey['6f_south'].entrance.position, 'top');
assert.deepEqual(toHostArray(planByKey['6f_south'].bands[0].blocks[0].top), ['008', '007', '006', '005', '004', '003', '002', '001']);
assert.deepEqual(toHostArray(planByKey['6f_south'].bands[0].blocks[0].bottom), ['009', '010', '011', '012', '013', '014', '015', '016']);
assert.deepEqual(toHostArray(planByKey['6f_south'].bands[1].blocks[0].top), ['026', '025', '024', '023']);
assert.deepEqual(toHostArray(planByKey['6f_south'].bands[9].blocks[0].top), ['183', '182']);
assert.deepEqual(toHostArray(planByKey['6f_south'].bands[9].blocks[1].bottom), ['180', '177']);

// 6f_east (竖排 9 列)
assert.equal(planByKey['6f_east'].layoutType, 'vertical_cols');
assert.equal(planByKey['6f_east'].columns.length, 9);
assert.deepEqual(toHostArray(planByKey['6f_east'].columns[0].upper.left), ['001', '002', '003', '004']);
assert.deepEqual(toHostArray(planByKey['6f_east'].columns[0].upper.right), ['016', '015', '014', '013']);
assert.deepEqual(toHostArray(planByKey['6f_east'].columns[8].lower.right), ['140', '139', '138', '137']);

// 7f_east
assert.deepEqual(toHostArray(planByKey['7f_east'].bands[0].blocks[0].top), ['054', '053', '052']);
assert.deepEqual(toHostArray(planByKey['7f_east'].bands[0].blocks[1].top), ['122', '121', '126', '125']);
assert.deepEqual(toHostArray(planByKey['7f_east'].bands[8].blocks[0].bottom), ['001', '002', '003']);

// 7f_south (含原图 3 排特殊中列序号)
assert.deepEqual(toHostArray(planByKey['7f_south'].bands[0].blocks[2].top), ['238', '237', '242', '241']);
assert.deepEqual(toHostArray(planByKey['7f_south'].bands[5].blocks[1].top), ['121', '120', '119']);
assert.deepEqual(toHostArray(planByKey['7f_south'].bands[5].blocks[1].bottom), ['122', '123', '124']);
assert.deepEqual(toHostArray(planByKey['7f_south'].bands[8].blocks[1].top), ['104', '105', '106']);
assert.deepEqual(toHostArray(planByKey['7f_south'].bands[9].blocks[1].top), ['098', '099', '100']);

// 10. resolveRoomFloorPlan 自动匹配与防误配检查
assert.equal(H.normalizeFloorTag(' 4F '), '4F');
assert.equal(H.normalizeFloorTag('六楼'), '6F');
assert.equal(H.resolveRoomFloorPlan({ id: 4908, floor: '3F', capacity: 295 }).key, '3f_south');
assert.equal(H.resolveRoomFloorPlan({ id: 4907, floor: '3F', capacity: 240 }).key, '3f_east');
assert.equal(H.resolveRoomFloorPlan({ id: 9999, floor: ' 4F ', capacity: 108 }).key, '4f_east');
assert.equal(H.resolveRoomFloorPlan({ id: 9998, floor: '5F', capacity: 108 }).key, '5f_east');
assert.equal(H.resolveRoomFloorPlan({ id: 9997, floor: '六楼', capacity: 184 }).key, '6f_south');
assert.equal(H.resolveRoomFloorPlan({ id: 9996, floor: '六楼', capacity: 144 }).key, '6f_east');
assert.equal(H.resolveRoomFloorPlan({ id: 9995, floor: '2F', capacity: 216 }).key, '2f_study');
assert.equal(H.resolveRoomFloorPlan({ id: 9994, floor: '4F', capacity: 348 }).key, '4f_south');
assert.equal(H.resolveRoomFloorPlan({ id: 9993, floor: '5F', capacity: 264 }).key, '5f_south');
assert.equal(H.resolveRoomFloorPlan({ id: 9992, floor: '7F', capacity: 126 }).key, '7f_east');
assert.equal(H.resolveRoomFloorPlan({ id: 9991, floor: '7F', capacity: 242 }).key, '7f_south');
// 4906 (2F 智慧学习空间 256 座) 精确绑定到 2f_study，并补齐 217–256 共 40 个补充座位
assert.equal(H.resolveRoomFloorPlan({ id: 4906, floor: '2F', capacity: 256, name: '智慧学习空间' }).key, '2f_study');
const extra4906 = toHostArray(H.computeExtraMapSeats(demo4906, planByKey['2f_study']));
assert.equal(extra4906.length, 40);
assert.equal(extra4906[0], '217');
assert.equal(extra4906.at(-1), '256');
const extra4908 = toHostArray(H.computeExtraMapSeats(demo4908, planByKey['3f_south']));
assert.equal(extra4908.length, 0);

// 11. classifySeatStatus
const qs = H.parseHHMM('09:00');
const qe = H.parseHHMM('12:00');
assert.equal(H.classifySeatStatus({ free: [{ startMin: 480, endMin: 1350 }] }, qs, qe), 'free_long');
assert.equal(H.classifySeatStatus({ free: [{ startMin: 480, endMin: 780 }] }, qs, qe), 'free');
assert.equal(H.classifySeatStatus({ free: [{ startMin: 780, endMin: 1000 }] }, qs, qe), 'partial');
assert.equal(H.classifySeatStatus({ free: [] }, qs, qe), 'full');

// 12. 真实 POST /data/apps/seat/getusedseatnums data.seatReserves 响应解析与脱敏（占位 uid）
const realReserves = {
  success: true,
  data: {
    seatReserves: [
      { deptId: 21132, id: 1, roomId: 4906, seatNum: '233', startTime: 1798158600000, endTime: 1798194600000, status: 1, uid: 100001 },
      { deptId: 21132, id: 2, roomId: 4906, seatNum: '021', startTime: 1798182000000, endTime: 1798209000000, status: 0, uid: 100002 },
    ],
  },
};
const parsedReserves = H.parseUsedTimesPayload(realReserves);
assert.equal(parsedReserves.warnings.length, 0);
assert.deepEqual(toHostArray(parsedReserves.occupied['233'].map((iv) => H.formatRange(iv))), ['08:30-18:30']);
assert.deepEqual(toHostArray(parsedReserves.occupied['021'].map((iv) => H.formatRange(iv))), ['15:00-22:30']);
const sanitizedReserves = H.sanitizeForProbe(realReserves);
assert.equal(sanitizedReserves.data.seatReserves[0].uid, '<redacted>');
assert.equal(sanitizedReserves.data.seatReserves[0].seatNum, '233');

// 13. 学习通网页版登录跳转链接与鉴权错误识别
const defaultLoginUrl = H.buildChaoxingLoginUrl();
assert.ok(defaultLoginUrl.startsWith('https://passport2.chaoxing.com/login?newversion=true&refer='));
assert.equal(
  new URL(defaultLoginUrl).searchParams.get('refer'),
  'https://office.chaoxing.com/front/third/apps/seat/index?fidEnc=98df8bfefd90a91e#app'
);
const customTarget = 'https://office.chaoxing.com/front/third/apps/seat/select?id=4906';
assert.equal(new URL(H.buildChaoxingLoginUrl(customTarget)).searchParams.get('refer'), customTarget);
assert.equal(H.isAuthErrorMessage('登录态已过期（HTTP 401）'), true);
assert.equal(H.isAuthErrorMessage('登录态可能已过期（返回了 HTML）'), true);
assert.equal(H.isAuthErrorMessage('没有查到阅览室数据，请确认已登录或切到「演示预览」'), true);
assert.equal(H.isAuthErrorMessage('接口请求失败（HTTP 500）'), false);

// 14. 智能默认时段、扫描缓存序列化/校验与跨窗口差异检测
assert.deepEqual(
  { ...H.computeDefaultQueryRange(new Date(2026, 11, 28, 7, 10)) },
  { queryFrom: '08:00', queryTo: '11:00' }
);
assert.deepEqual(
  { ...H.computeDefaultQueryRange(new Date(2026, 11, 28, 15, 20)) },
  { queryFrom: '15:30', queryTo: '18:30' }
);
assert.deepEqual(
  { ...H.computeDefaultQueryRange(new Date(2026, 11, 28, 21, 40)) },
  { queryFrom: '21:30', queryTo: '22:30' }
);
assert.equal(H.formatClockHHMM(new Date(2026, 11, 28, 9, 5).getTime()), '09:05');
assert.equal(H.formatClockHHMM(0), '');

const rawSampleRooms = [
  {
    id: 4906,
    firstLevelName: '科技图书馆',
    secondLevelName: '2F',
    thirdLevelName: '智慧学习空间',
    capacity: 256,
    startSeatNum: 1,
    reserveBeforeTime: '07:45',
    status: 0,
    seatSpecialTime: { monStartTime: '08:00', monEndTime: '22:30', monPauseTimes: [] },
  },
];
const sampleOcc = { 4906: { occupied: { '001': [{ startMin: 480, endMin: 720 }] }, warnings: [] } };
const cacheStr = H.serializeScanCache('98df8bfefd90a91e', '2026-12-28', rawSampleRooms, sampleOcc, 1798442400000);
const restored = H.deserializeScanCache(cacheStr, '98df8bfefd90a91e', '2026-12-28');
assert.ok(restored, '同日同 fidEnc 缓存应能正常恢复');
assert.equal(restored.rooms.length, 1);
assert.equal(restored.rooms[0].seatNumbers().length, 256);
assert.ok(restored.rooms[0].selectUrl('2026-12-28').includes('id=4906'));
assert.equal(restored.occupancyByRoom['4906'].occupied['001'][0].endMin, 720);
assert.equal(H.deserializeScanCache(cacheStr, '98df8bfefd90a91e', '2026-12-29'), null);
assert.equal(H.deserializeScanCache(cacheStr, 'other_fid', '2026-12-28'), null);
assert.equal(H.deserializeScanCache('{not-json', '98df8bfefd90a91e', '2026-12-28'), null);
// 旧版 version: 1 缓存应自动失效
const v1LegacyCache = JSON.stringify({
  version: 1,
  deptIdEnc: '98df8bfefd90a91e',
  day: '2026-12-28',
  savedAt: 1798442400000,
  rawRoomItems: rawSampleRooms,
  occupancyByRoom: sampleOcc,
});
assert.equal(H.deserializeScanCache(v1LegacyCache, '98df8bfefd90a91e', '2026-12-28'), null);

// 16. room/info seatAttributes 不可预约座位过滤（isReserve: 0）
const disabledList = toHostArray(
  H.parseDisabledSeatsFromRoomInfo({
    data: {
      seatAttributes: [
        { roomId: 4906, seatNum: '217', isReserve: 0 },
        { roomId: 4906, seatNum: '218', isReserve: 0 },
        { roomId: 4906, seatNum: '219', isReserve: '0' },
        { roomId: 4906, seatNum: '001', isReserve: 1 },
      ],
    },
  })
);
assert.deepEqual(disabledList, ['217', '218', '219']);

const testRoom = restored.rooms[0];
const availsWithDisabled = H.buildRoomAvailability(testRoom, {}, null, ['217', '218']);
const seat217 = availsWithDisabled.find((s) => s.seatNum === '217');
assert.equal(seat217.disabled, true);
assert.equal(seat217.free.length, 0);
assert.equal(seat217.longestFree, null);
assert.equal(H.classifySeatStatus(seat217, qs, qe), 'disabled');
const sumWithDisabled = H.buildRoomSummary(testRoom, availsWithDisabled, qs, qe);
assert.equal(sumWithDisabled.totalSeats, 256);
assert.equal(sumWithDisabled.disabledCount, 2);
assert.equal(sumWithDisabled.bookableSeats, 254);
assert.equal(sumWithDisabled.freeCount, 254);
assert.equal(sumWithDisabled.freeRate, 100);

// 缓存应保留 disabledSeats
const cacheWithDisabled = H.serializeScanCache(
  '98df8bfefd90a91e',
  '2026-12-28',
  rawSampleRooms,
  { 4906: { occupied: {}, disabledSeats: ['217', '218'], warnings: [] } },
  1798442400000
);
const restoredDisabled = H.deserializeScanCache(cacheWithDisabled, '98df8bfefd90a91e', '2026-12-28');
assert.deepEqual(toHostArray(restoredDisabled.occupancyByRoom['4906'].disabledSeats), ['217', '218']);

const diffRes = H.diffOccupiedSeatSets(
  { '001': [{ startMin: 480, endMin: 720 }], '002': [{ startMin: 540, endMin: 780 }] },
  { '002': [{ startMin: 540, endMin: 780 }], '217': [{ startMin: 930, endMin: 1080 }] }
);
assert.equal(diffRes.fullDaySeatCount, 2);
assert.equal(diffRes.windowSeatCount, 2);
assert.deepEqual(toHostArray(diffRes.inWindowButNotFullDay), ['217']);
assert.deepEqual(toHostArray(diffRes.inFullDayButNotWindow), ['001']);

// 15. compactCapturedApis 去重与精简
const compacted = toHostArray(
  H.compactCapturedApis([
    {
      time: '15:40:18',
      pagePath: '/front/third/apps/seat/select',
      method: 'POST',
      url: '/data/apps/seat/getusedseatnums',
      status: 200,
      reqBody: { roomId: '4906' },
      dataKeys: ['seatReserves'],
      contains217: false,
      sample: { data: { seatReserves: [1, 2, 3] } },
    },
    {
      time: '15:40:10',
      pagePath: '/front/third/apps/seat/select',
      method: 'POST',
      url: '/data/apps/seat/getusedseatnums',
      status: 200,
      reqBody: { roomId: '4906' },
      dataKeys: ['seatReserves'],
      contains217: false,
      sample: { data: { seatReserves: [1] } },
    },
    {
      time: '15:40:09',
      pagePath: '/front/third/apps/seat/select',
      method: 'GET',
      url: '/data/apps/seat/room/info?id=4906',
      status: 200,
      reqBody: '',
      dataKeys: ['seatRoom', 'disableSeatNums'],
      contains217: true,
      sample: { data: { disableSeatNums: ['217', '218'] } },
    },
    {
      time: '15:40:08',
      pagePath: '/front/third/apps/seat/select',
      method: 'GET',
      url: '/data/apps/seat/i18n',
      status: 200,
      reqBody: '',
      dataKeys: ['messages'],
      contains217: false,
      sample: { data: { messages: { foo: 'bar' } } },
    },
  ])
);
assert.equal(compacted.length, 2);
assert.equal(compacted[0].sample.omittedForBrevity, true);
assert.equal(compacted[1].contains217, true);
assert.deepEqual(toHostArray(compacted[1].sample.data.disableSeatNums), ['217', '218']);

// 17. 自动拼座规划 planSeatSchedules & formatPlanSummaryText
const mkRoom = (id, building, floor, name, cap = 5) =>
  H.parseRoomItem(
    {
      id,
      firstLevelName: building,
      secondLevelName: floor,
      thirdLevelName: name,
      capacity: cap,
      startSeatNum: 1,
      reserveBeforeTime: '07:45',
      status: 0,
      seatSpecialTime: { monStartTime: '08:00', monEndTime: '22:30', monPauseTimes: [] },
    },
    '2026-12-28',
    '98df8bfefd90a91e'
  );
const mkSeat = (room, seatNum, freeRanges, disabled = false) => ({
  room,
  seatNum,
  busy: [],
  free: freeRanges.map(([a, b]) => ({ startMin: H.parseHHMM(a), endMin: H.parseHHMM(b) })),
  longestFree: null,
  longestFreeAfter: null,
  disabled,
});

// Case A: 同阅览室两座无缝拼座，忽略 disabled 座位，平衡拆分并留 30 分钟重叠缓冲
const roomA = mkRoom(4906, '科技图书馆', '2F', '智慧学习空间');
const roomB = mkRoom(4908, '科技图书馆', '3F', '研习学习区');
const resA = H.planSeatSchedules(
  [
    [
      mkSeat(roomA, '001', [['14:00', '18:30']]),
      mkSeat(roomA, '002', [['17:30', '22:00']]),
      mkSeat(roomA, '217', [['14:00', '22:00']], true), // 不可预约座必须被忽略
    ],
  ],
  H.parseHHMM('14:00'),
  H.parseHHMM('22:00'),
  { maxSwitches: 2, minSegmentMin: 60, scopeMode: 'prefer_same_room', maxPlans: 5 }
);
assert.equal(resA.fullMatchCount, 0);
assert.ok(resA.plans.length >= 1);
const bestA = resA.plans[0];
assert.equal(bestA.isFullCoverage, true);
assert.equal(bestA.switches, 1);
assert.equal(bestA.transferLevel, 'same_room');
assert.equal(bestA.segments[0].seatNum, '001');
assert.equal(bestA.segments[1].seatNum, '002');
assert.equal(bestA.segments[0].endMin, H.parseHHMM('18:00'));
assert.ok(bestA.segments[0].overlapWithNextMin >= 30);

// Case B & C: 优先同阅览室；同阅览室无解时可跨区拼接
const resCross = H.planSeatSchedules(
  [
    [mkSeat(roomA, '001', [['14:00', '18:00']])],
    [mkSeat(roomB, '010', [['18:00', '22:00']])],
  ],
  H.parseHHMM('14:00'),
  H.parseHHMM('22:00'),
  { maxSwitches: 2, minSegmentMin: 60, scopeMode: 'prefer_same_room', maxPlans: 5 }
);
assert.equal(resCross.plans[0].isFullCoverage, true);
assert.equal(resCross.plans[0].transferLevel, 'same_building');
assert.equal(resCross.plans[0].switches, 1);

const resSameOnly = H.planSeatSchedules(
  [
    [mkSeat(roomA, '001', [['14:00', '18:00']])],
    [mkSeat(roomB, '010', [['18:00', '22:00']])],
  ],
  H.parseHHMM('14:00'),
  H.parseHHMM('22:00'),
  { maxSwitches: 2, minSegmentMin: 60, scopeMode: 'same_room', maxPlans: 5 }
);
assert.equal(resSameOnly.plans[0].isFullCoverage, false);

// Case D: minSegmentMin 阻止过短片段
const resMinSeg = H.planSeatSchedules(
  [
    [
      mkSeat(roomA, '001', [['14:00', '14:30']]),
      mkSeat(roomA, '002', [['14:30', '22:00']]),
    ],
  ],
  H.parseHHMM('14:00'),
  H.parseHHMM('22:00'),
  { maxSwitches: 2, minSegmentMin: 120, scopeMode: 'same_room', maxPlans: 5 }
);
assert.equal(resMinSeg.plans[0].isFullCoverage, false);
assert.equal(resMinSeg.plans[0].segments.length, 1);
assert.equal(resMinSeg.plans[0].segments[0].seatNum, '002');

// Case E: 全馆都有空档（17:00-18:00 全满）返回最大覆盖 + 明确 gaps
const resGap = H.planSeatSchedules(
  [
    [
      mkSeat(roomA, '001', [['14:00', '17:00']]),
      mkSeat(roomA, '002', [['18:00', '22:00']]),
    ],
  ],
  H.parseHHMM('14:00'),
  H.parseHHMM('22:00'),
  { maxSwitches: 2, minSegmentMin: 60, scopeMode: 'prefer_same_room', maxPlans: 5 }
);
assert.equal(resGap.plans[0].isFullCoverage, false);
assert.equal(resGap.plans[0].coveredMin, 420);
assert.equal(resGap.plans[0].gaps.length, 1);
assert.equal(H.formatRange(resGap.plans[0].gaps[0]), '17:00-18:00');

// Case F: formatPlanSummaryText 行程复制文本
const summaryText = H.formatPlanSummaryText(bestA, '2026-12-28', H.parseHHMM('14:00'), H.parseHHMM('22:00'));
assert.ok(summaryText.includes('2026-12-28'));
assert.ok(summaryText.includes('14:00-22:00'));
assert.ok(summaryText.includes('智慧学习空间'));
assert.ok(summaryText.includes('001号'));
assert.ok(summaryText.includes('002号'));

console.log('ALL_USERSCRIPT_TESTS_OK');
