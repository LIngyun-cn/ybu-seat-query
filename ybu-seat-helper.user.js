// ==UserScript==
// @name         延边大学图书馆 · 超级查座助手
// @namespace    https://office.chaoxing.com/
// @version      0.7.0
// @description  在超星学习通延边大学图书馆座位预约页面内加载全屏 Web 应用前端：全馆 11 张 1:1 矢量座位图点选（2,275 座）、总览热力、跨楼层查空座、30分钟时间轴、最长空闲榜、收藏与接口自检，零跨域、免复制 Cookie。
// @author       LIngyun-cn
// @license      MIT
// @homepageURL  https://github.com/LIngyun-cn/ybu-seat-query
// @supportURL   https://github.com/LIngyun-cn/ybu-seat-query/issues
// @updateURL    https://raw.githubusercontent.com/LIngyun-cn/ybu-seat-query/main/ybu-seat-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/LIngyun-cn/ybu-seat-query/main/ybu-seat-helper.user.js
// @match        https://office.chaoxing.com/front/third/apps/seat/*
// @match        https://office.chaoxing.com/front/apps/seat/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_VERSION = '0.7.0';
  const DEFAULT_DEPT_ID_ENC = '98df8bfefd90a91e';
  const APP_ENTRY_URL = `https://office.chaoxing.com/front/third/apps/seat/index?fidEnc=${DEFAULT_DEPT_ID_ENC}#app`;
  const CHAOXING_LOGIN_BASE = 'https://passport2.chaoxing.com/login?newversion=true';

  function buildChaoxingLoginUrl(targetUrl = APP_ENTRY_URL) {
    const safeTarget = String(targetUrl || APP_ENTRY_URL).trim() || APP_ENTRY_URL;
    return `${CHAOXING_LOGIN_BASE}&refer=${encodeURIComponent(safeTarget)}`;
  }

  function isAuthErrorMessage(msg) {
    return /(登录|未登录|HTTP\s*401|HTTP\s*403|返回了\s*HTML|没有查到阅览室数据)/i.test(String(msg || ''));
  }
  const WEEKDAY_PREFIXES = ['mon', 'tues', 'wed', 'thur', 'fri', 'sat', 'sun'];
  const FAVORITES_KEY = 'ybu_seat_helper_favorites_v1';
  const PREFS_KEY = 'ybu_seat_helper_prefs_v2';
  const UI_STATE_KEY = 'ybu_seat_helper_ui_state_v1';
  const SCAN_CACHE_KEY = 'ybu_seat_helper_scan_cache_v2';
  const CAPTURED_APIS_KEY = 'ybu_seat_helper_captured_apis_v1';
  const SENSITIVE_KEY_RE = /(uid|user|name|phone|mobile|student|card|token|cookie|enc|email|idcard)/i;
  const SAFE_NAME_KEYS = new Set([
    'firstLevelName',
    'secondLevelName',
    'thirdLevelName',
    'seatName',
    'roomName',
    'deptName',
  ]);
  const MAX_CAPTURED = 20;

  // ---------------------------------------------------------------------------
  // 纯时间、区间、房间解析与演示数据（浏览器与 Node 单测共用）
  // ---------------------------------------------------------------------------

  function parseHHMM(text) {
    if (typeof text !== 'string') {
      throw new Error(`时间格式无效，应为 HH:MM：${String(text)}`);
    }
    const cleaned = text.trim();
    const m = /^(\d{1,2}):(\d{2})$/.exec(cleaned);
    if (!m) {
      throw new Error(`时间格式无效，应为 HH:MM：${text}`);
    }
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour === 24 && minute === 0) return 1440;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      throw new Error(`时间超出范围 00:00..24:00：${text}`);
    }
    return hour * 60 + minute;
  }

  function formatHHMM(minutes) {
    if (typeof minutes !== 'number' || minutes < 0 || minutes > 1440) {
      throw new Error(`分钟数超出范围 0..1440：${minutes}`);
    }
    const h = Math.floor(minutes / 60);
    const m = Math.floor(minutes % 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function formatDuration(minutes) {
    const hours = minutes / 60;
    if (Math.abs(hours - Math.round(hours)) < 1e-6) {
      return `${Math.round(hours)}h`;
    }
    return `${hours.toFixed(1)}h`;
  }

  function formatRange(iv) {
    return `${formatHHMM(iv.startMin)}-${formatHHMM(iv.endMin)}`;
  }

  function upgradePlanUrl(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return '';
    if (/^https:\/\//i.test(trimmed)) return trimmed;
    if (/^http:\/\/pan-yz\.chaoxing\.com\//i.test(trimmed)) {
      return `https://${trimmed.slice(7)}`;
    }
    if (/^http:\/\//i.test(trimmed)) return trimmed;
    return '';
  }

  function mergeIntervals(intervals, clampStart = null, clampEnd = null) {
    const clipped = [];
    for (const iv of intervals || []) {
      if (!iv) continue;
      const start = clampStart === null ? iv.startMin : Math.max(iv.startMin, clampStart);
      const end = clampEnd === null ? iv.endMin : Math.min(iv.endMin, clampEnd);
      if (end > start) {
        clipped.push({ startMin: start, endMin: end });
      }
    }
    if (clipped.length === 0) return [];
    clipped.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);

    const merged = [{ startMin: clipped[0].startMin, endMin: clipped[0].endMin }];
    for (let i = 1; i < clipped.length; i += 1) {
      const iv = clipped[i];
      const last = merged[merged.length - 1];
      if (iv.startMin <= last.endMin) {
        if (iv.endMin > last.endMin) {
          last.endMin = iv.endMin;
        }
      } else {
        merged.push({ startMin: iv.startMin, endMin: iv.endMin });
      }
    }
    return merged;
  }

  function computeFreeIntervals(openStart, openEnd, busy, pauses = []) {
    if (openEnd <= openStart) return [];
    const blocked = [...(busy || []), ...(pauses || [])];
    const mergedBlocked = mergeIntervals(blocked, openStart, openEnd);
    const free = [];
    let cursor = openStart;
    for (const iv of mergedBlocked) {
      if (iv.startMin > cursor) {
        free.push({ startMin: cursor, endMin: iv.startMin });
      }
      if (iv.endMin > cursor) {
        cursor = iv.endMin;
      }
    }
    if (cursor < openEnd) {
      free.push({ startMin: cursor, endMin: openEnd });
    }
    return free;
  }

  function coveringFreeInterval(freeIntervals, queryStart, queryEnd) {
    if (queryEnd <= queryStart) return null;
    for (const iv of freeIntervals || []) {
      if (iv.startMin <= queryStart && iv.endMin >= queryEnd) {
        return iv;
      }
    }
    return null;
  }

  function longestFreeInterval(freeIntervals, afterMin = null) {
    let best = null;
    for (const iv of freeIntervals || []) {
      const start = afterMin === null ? iv.startMin : Math.max(iv.startMin, afterMin);
      const end = iv.endMin;
      if (end <= start) continue;
      const dur = end - start;
      if (
        !best ||
        dur > best.durationMin ||
        (dur === best.durationMin && start < best.startMin)
      ) {
        best = { startMin: start, endMin: end, durationMin: dur };
      }
    }
    return best;
  }

  function parseIsoDayWeekdayIndex(day) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || '').trim());
    if (!m) {
      const now = new Date();
      return (now.getDay() + 6) % 7;
    }
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const jsDay = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
    return (jsDay + 6) % 7; // 0=mon .. 6=sun
  }

  function parseTimeValue(value) {
    if (value === null || value === undefined || typeof value === 'boolean') return null;
    if (typeof value === 'number' && Number.isFinite(value)) {
      let ts = value;
      if (ts > 1_000_000_000_000) ts /= 1000;
      if (ts > 1_000_000_000) {
        const chinaSec = Math.floor(ts) + 8 * 3600;
        const secOfDay = ((chinaSec % 86400) + 86400) % 86400;
        return Math.floor(secOfDay / 60);
      }
      if (ts >= 0 && ts <= 86_400_000 && ts > 1440) {
        return Math.floor(ts / 60_000);
      }
      return null;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) return null;
      if (/^\d{10,}$/.test(text)) {
        return parseTimeValue(Number(text));
      }
      const m = /(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
      if (m) {
        try {
          return parseHHMM(`${String(Number(m[1])).padStart(2, '0')}:${m[2]}`);
        } catch (_err) {
          return null;
        }
      }
    }
    return null;
  }

  function normalizeSeatNum(raw, width = 3) {
    if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
    const text = String(raw).trim();
    if (!text) return null;
    const pad = Math.max(3, width);
    if (/^\d+$/.test(text)) return text.padStart(pad, '0');
    const m = /^(\d+)[号座]?$/.exec(text);
    if (m) return m[1].padStart(pad, '0');
    return text;
  }

  function parsePauseItems(rawPauses) {
    if (!Array.isArray(rawPauses)) return [];
    const result = [];
    for (const entry of rawPauses) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const s = parseTimeValue(entry.startTime ?? entry.beginTime ?? entry.start);
        const e = parseTimeValue(entry.endTime ?? entry.end);
        if (s !== null && e !== null && e > s) {
          result.push({ startMin: s, endMin: e });
        }
      } else if (typeof entry === 'string' && entry.includes('-')) {
        const idx = entry.indexOf('-');
        const s = parseTimeValue(entry.slice(0, idx));
        const e = parseTimeValue(entry.slice(idx + 1));
        if (s !== null && e !== null && e > s) {
          result.push({ startMin: s, endMin: e });
        }
      }
    }
    return result;
  }

  function buildSeatNumbers(startSeatNum, capacity) {
    const start = Number(startSeatNum) || 1;
    const cap = Math.max(0, Number(capacity) || 0);
    const endNum = start + Math.max(cap - 1, 0);
    const width = Math.max(3, String(endNum).length);
    const list = [];
    for (let i = 0; i < cap; i += 1) {
      list.push(String(start + i).padStart(width, '0'));
    }
    return { list, width };
  }

  function parseRoomItem(item, day, deptIdEnc = DEFAULT_DEPT_ID_ENC) {
    const weekdayIdx = parseIsoDayWeekdayIndex(day);
    const prefix = WEEKDAY_PREFIXES[weekdayIdx];
    const special = item.seatSpecialTime || {};

    const openStart = parseTimeValue(special[`${prefix}StartTime`] || '08:00') ?? parseHHMM('08:00');
    const openEnd = parseTimeValue(special[`${prefix}EndTime`] || '22:30') ?? parseHHMM('22:30');
    const pauseIntervals = parsePauseItems(special[`${prefix}PauseTimes`]);

    const building = String(item.firstLevelName || '').trim();
    const floor = String(item.secondLevelName || '').trim();
    const name = String(item.thirdLevelName || '').trim();
    const capacity = Number(item.capacity || 0);
    const startSeatNum = Number(item.startSeatNum || 1);
    const { width: seatPadWidth } = buildSeatNumbers(startSeatNum, capacity);
    const id = Number(item.id);
    const fullName = [building, floor, name].filter(Boolean).join(' ');

    return {
      id,
      building,
      floor,
      name,
      fullName,
      capacity,
      startSeatNum,
      seatPadWidth,
      openStart,
      openEnd,
      pauseIntervals,
      reserveBeforeTime: String(item.reserveBeforeTime || '').trim(),
      status: Number(item.status || 0),
      planUrl: upgradePlanUrl(item.planUrl || ''),
      deptIdEnc,
      selectUrl(targetDay) {
        return `https://office.chaoxing.com/front/third/apps/seat/select?id=${id}&day=${encodeURIComponent(
          targetDay
        )}&backLevel=2&fidEnc=${encodeURIComponent(deptIdEnc)}`;
      },
      seatNumbers() {
        return buildSeatNumbers(startSeatNum, capacity).list;
      },
    };
  }

  function extractIntervalFromDict(entry) {
    const sRaw =
      entry.startTime !== undefined && entry.startTime !== null
        ? entry.startTime
        : entry.beginTime !== undefined && entry.beginTime !== null
          ? entry.beginTime
          : entry.start;
    const eRaw = entry.endTime !== undefined && entry.endTime !== null ? entry.endTime : entry.end;
    const s = parseTimeValue(sRaw);
    const e = parseTimeValue(eRaw);
    if (s === null || e === null || e <= s) return null;
    return { startMin: s, endMin: e };
  }

  function extractSeatKeyFromDict(entry) {
    for (const key of ['seatNum', 'seatId', 'seatName', 'num']) {
      const val = entry[key];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return val;
      }
    }
    return null;
  }

  function parseUsedTimesPayload(rawPayload, seatPadWidth = 3) {
    const occupied = {};
    const warnings = [];
    const data = rawPayload && typeof rawPayload === 'object' ? rawPayload.data : null;
    if (data === null || data === undefined) return { occupied, warnings };

    if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.seatReserves)) {
      const reserves = data.seatReserves;
      if (reserves.length === 0) return { occupied, warnings };
      let unparsedCount = 0;
      for (const item of reserves) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          unparsedCount += 1;
          continue;
        }
        const seatNum = normalizeSeatNum(extractSeatKeyFromDict(item), seatPadWidth);
        const iv = extractIntervalFromDict(item);
        if (!seatNum || !iv) {
          unparsedCount += 1;
          continue;
        }
        if (!occupied[seatNum]) occupied[seatNum] = [];
        occupied[seatNum].push(iv);
      }
      if (unparsedCount > 0) {
        warnings.push(
          `getusedseatnums 的 seatReserves 中存在 ${unparsedCount} 条未能识别的记录，可在“收藏与自检”中复制脱敏报告核对字段。`
        );
      }
    } else if (Array.isArray(data)) {
      if (data.length === 0) return { occupied, warnings };
      let unparsedCount = 0;
      for (const item of data) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          unparsedCount += 1;
          continue;
        }
        const seatNum = normalizeSeatNum(extractSeatKeyFromDict(item), seatPadWidth);
        const iv = extractIntervalFromDict(item);
        if (!seatNum || !iv) {
          unparsedCount += 1;
          continue;
        }
        if (!occupied[seatNum]) occupied[seatNum] = [];
        occupied[seatNum].push(iv);
      }
      if (unparsedCount > 0) {
        warnings.push(
          `getusedseatnums 列表中存在 ${unparsedCount} 条未能识别的记录，可在“收藏与自检”中复制脱敏报告核对字段。`
        );
      }
    } else if (typeof data === 'object') {
      const keys = Object.keys(data);
      if (keys.length === 0) return { occupied, warnings };
      let unparsedCount = 0;
      for (const key of keys) {
        const seatNum = normalizeSeatNum(key, seatPadWidth);
        const value = data[key];
        if (!seatNum) {
          unparsedCount += 1;
          continue;
        }
        if (Array.isArray(value)) {
          for (const entry of value) {
            let iv = null;
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
              iv = extractIntervalFromDict(entry);
            } else if (typeof entry === 'string' && entry.includes('-')) {
              const idx = entry.indexOf('-');
              const s = parseTimeValue(entry.slice(0, idx));
              const e = parseTimeValue(entry.slice(idx + 1));
              if (s !== null && e !== null && e > s) {
                iv = { startMin: s, endMin: e };
              }
            }
            if (iv) {
              if (!occupied[seatNum]) occupied[seatNum] = [];
              occupied[seatNum].push(iv);
            } else {
              unparsedCount += 1;
            }
          }
        } else if (value && typeof value === 'object') {
          const iv = extractIntervalFromDict(value);
          if (iv) {
            if (!occupied[seatNum]) occupied[seatNum] = [];
            occupied[seatNum].push(iv);
          } else {
            unparsedCount += 1;
          }
        } else {
          unparsedCount += 1;
        }
      }
      if (unparsedCount > 0) {
        warnings.push(
          `getusedseatnums 字典中存在 ${unparsedCount} 条未能识别的记录，可在“收藏与自检”中复制脱敏报告核对字段。`
        );
      }
    } else {
      warnings.push(
        `getusedseatnums 的 data 字段类型为 ${typeof data}，暂不支持直接解析，请打开“收藏与自检”查看。`
      );
    }

    return { occupied, warnings };
  }

  function parseDisabledSeatsFromRoomInfo(rawInfoPayload, seatPadWidth = 3) {
    const data = rawInfoPayload && typeof rawInfoPayload === 'object' ? rawInfoPayload.data : null;
    const attrs = data && typeof data === 'object' ? data.seatAttributes : null;
    if (!Array.isArray(attrs) || attrs.length === 0) return [];
    const disabled = new Set();
    for (const entry of attrs) {
      if (!entry || typeof entry !== 'object') continue;
      const isReserve = entry.isReserve;
      if (isReserve === 0 || isReserve === false || String(isReserve).trim() === '0') {
        const seatNum = normalizeSeatNum(entry.seatNum, seatPadWidth);
        if (seatNum) disabled.add(seatNum);
      }
    }
    return Array.from(disabled).sort();
  }

  function buildRoomAvailability(room, occupiedMap, afterMin = null, disabledSeats = []) {
    const disabledSet = new Set(
      (disabledSeats || []).map((s) => normalizeSeatNum(s, room.seatPadWidth)).filter(Boolean)
    );
    const seats = [];
    for (const seatNum of room.seatNumbers()) {
      if (disabledSet.has(seatNum)) {
        seats.push({
          room,
          seatNum,
          busy: [],
          free: [],
          longestFree: null,
          longestFreeAfter: null,
          disabled: true,
        });
        continue;
      }
      const busy = mergeIntervals(occupiedMap[seatNum] || [], room.openStart, room.openEnd);
      const free = computeFreeIntervals(room.openStart, room.openEnd, busy, room.pauseIntervals);
      const longest = longestFreeInterval(free, null);
      const longestAfter = afterMin === null ? longest : longestFreeInterval(free, afterMin);
      seats.push({
        room,
        seatNum,
        busy,
        free,
        longestFree: longest,
        longestFreeAfter: longestAfter,
        disabled: false,
      });
    }
    return seats;
  }

  function buildRoomSummary(room, avails, queryStart, queryEnd) {
    const totalSeats = avails.length || room.capacity || 0;
    let freeCount = 0;
    let disabledCount = 0;
    let longestFreeMin = 0;
    for (const item of avails) {
      if (item.disabled) {
        disabledCount += 1;
        continue;
      }
      if (coveringFreeInterval(item.free, queryStart, queryEnd)) {
        freeCount += 1;
      }
      if (item.longestFree && item.longestFree.durationMin > longestFreeMin) {
        longestFreeMin = item.longestFree.durationMin;
      }
    }
    const bookableSeats = Math.max(0, totalSeats - disabledCount);
    const freeRate = bookableSeats > 0 ? Math.round((freeCount / bookableSeats) * 100) : 0;
    return {
      totalSeats,
      disabledCount,
      bookableSeats,
      freeCount,
      freeRate,
      longestFreeMin,
    };
  }

  function pad3(n) {
    return String(n).padStart(3, '0');
  }

  function arr3(nums) {
    return nums.map((n) => pad3(n));
  }

  function seatRange(start, end, step = 1) {
    const out = [];
    if (step > 0) {
      for (let i = start; i <= end; i += step) out.push(pad3(i));
    } else {
      for (let i = start; i >= end; i += step) out.push(pad3(i));
    }
    return out;
  }

  function normalizeFloorTag(floorStr) {
    const s = String(floorStr || '').trim().toUpperCase();
    if (!s) return '';
    const digit = /([1-9])\s*(?:F|楼|层)/.exec(s);
    if (digit) return `${digit[1]}F`;
    const cnMap = { 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };
    const cn = /([一二三四五六七八九])\s*(?:楼|层|F)/.exec(s);
    if (cn) return `${cnMap[cn[1]]}F`;
    if (/^[1-9]$/.test(s)) return `${s}F`;
    return s;
  }

  function generateFloorPlan2FStudy() {
    // 科技馆二楼自习室（2F，216 座）
    const bands = [];
    for (let r = 11; r >= 0; r -= 1) {
      const blocks = [];
      const bL = r * 10;
      blocks.push({
        colStart: 1,
        top: arr3([bL + 4, bL + 3, bL + 10, bL + 9, bL + 8]),
        bottom: arr3([bL + 1, bL + 2, bL + 5, bL + 6, bL + 7]),
      });
      if (r === 9 || r === 7 || r === 5 || r === 3) {
        const q = (r - 3) / 2;
        const bM = 200 + q * 4;
        blocks.push({
          colStart: 2,
          top: arr3([bM + 4, bM + 3]),
          bottom: arr3([bM + 1, bM + 2]),
        });
      }
      if (r >= 2 && r <= 9) {
        const q = r - 2;
        const bR = 120 + q * 10;
        blocks.push({
          colStart: 3,
          top: arr3([bR + 6, bR + 5, bR + 4, bR + 10, bR + 9]),
          bottom: arr3([bR + 1, bR + 2, bR + 3, bR + 7, bR + 8]),
        });
      }
      bands.push({ blocks });
    }
    return {
      key: '2f_study',
      layoutType: 'grid',
      roomId: 4906,
      floor: '2F',
      keywords: ['智慧学习空间', '二楼自习', '2F自习', '自习室'],
      totalSeats: 216,
      title: '2F 智慧学习空间',
      padDisplay: false,
      colTemplate: 'minmax(0, 5fr) minmax(0, 2fr) minmax(0, 5fr)',
      colGap: 18,
      rowGap: 11,
      minWidth: 680,
      directions: { top: '东', bottom: '西', left: '北', right: '南' },
      entrance: { label: '入口', position: 'bottom' },
      overlays: [],
      bands,
    };
  }

  function generateFloorPlan4908() {
    // 科技馆三楼南区（3F 研习学习区，295 座）：左6 / 中4 / 右5，右上5排为办公区
    const bands = [];
    for (let m = 5; m >= 1; m -= 1) {
      const base = 195 + (m - 1) * 20;
      bands.push({
        blocks: [
          { colStart: 1, top: seatRange(base + 11, base + 16, 1), bottom: seatRange(base + 10, base + 5, -1) },
          { colStart: 2, top: seatRange(base + 17, base + 20, 1), bottom: seatRange(base + 4, base + 1, -1) },
        ],
      });
    }
    for (let k = 6; k >= 1; k -= 1) {
      const base = 15 + (k - 1) * 30;
      bands.push({
        blocks: [
          { colStart: 1, top: seatRange(base + 16, base + 21, 1), bottom: seatRange(base + 15, base + 10, -1) },
          { colStart: 2, top: seatRange(base + 22, base + 25, 1), bottom: seatRange(base + 9, base + 6, -1) },
          { colStart: 3, top: seatRange(base + 26, base + 30, 1), bottom: seatRange(base + 5, base + 1, -1) },
        ],
      });
    }
    bands.push({
      blocks: [
        { colStart: 1, top: seatRange(1, 6, 1), bottom: [] },
        { colStart: 2, top: seatRange(7, 10, 1), bottom: [] },
        { colStart: 3, top: seatRange(11, 15, 1), bottom: [] },
      ],
    });
    return {
      key: '3f_south',
      layoutType: 'grid',
      roomId: 4908,
      floor: '3F',
      keywords: ['南区', '研习'],
      totalSeats: 295,
      title: '科技馆三楼南区 · 3F 研习学习区',
      padDisplay: false,
      colTemplate: 'minmax(0, 6fr) minmax(0, 4fr) minmax(0, 5fr)',
      colGap: 18,
      rowGap: 11,
      minWidth: 680,
      directions: null,
      entrance: { label: '门口', position: 'bottom' },
      overlays: [{ type: 'office', label: '办公区', colStart: 3, colSpan: 1, rowStart: 1, rowSpan: 5 }],
      bands,
    };
  }

  function generateFloorPlan4907() {
    // 科技馆三楼东区（3F 自主学习区，240 座）：4 列块 [2, 4, 4, 2]，共 10 个双排
    const bands = [];
    for (let r = 9; r >= 0; r -= 1) {
      const base = r * 24;
      bands.push({
        blocks: [
          { colStart: 1, top: seatRange(base + 24, base + 23, -1), bottom: seatRange(base + 1, base + 2, 1) },
          { colStart: 2, top: seatRange(base + 22, base + 19, -1), bottom: seatRange(base + 3, base + 6, 1) },
          { colStart: 3, top: seatRange(base + 18, base + 15, -1), bottom: seatRange(base + 7, base + 10, 1) },
          { colStart: 4, top: seatRange(base + 14, base + 13, -1), bottom: seatRange(base + 11, base + 12, 1) },
        ],
      });
    }
    return {
      key: '3f_east',
      layoutType: 'grid',
      roomId: 4907,
      floor: '3F',
      keywords: ['东区', '自主'],
      totalSeats: 240,
      title: '科技馆三楼东区 · 3F 自主学习区',
      padDisplay: true,
      colTemplate: 'minmax(0, 2fr) minmax(0, 4fr) minmax(0, 4fr) minmax(0, 2fr)',
      colGap: 16,
      rowGap: 12,
      minWidth: 680,
      directions: null,
      entrance: { label: '入口', position: 'bottom' },
      overlays: [],
      bands,
    };
  }

  function generateFloorPlan4FSouth() {
    // 科技馆四楼南区（4F，348 座）
    const bands = [];
    for (let r = 11; r >= 0; r -= 1) {
      const blocks = [];
      if (r === 11) {
        blocks.push({ colStart: 1, top: seatRange(139, 144, 1), bottom: seatRange(133, 138, 1) });
      } else {
        const bL = r * 12;
        blocks.push({
          colStart: 1,
          top: arr3([bL + 4, bL + 3, bL + 8, bL + 7, bL + 12, bL + 11]),
          bottom: arr3([bL + 1, bL + 2, bL + 5, bL + 6, bL + 9, bL + 10]),
        });
      }

      if (r === 11) {
        blocks.push({ colStart: 2, top: seatRange(237, 240, 1), bottom: seatRange(233, 236, 1) });
      } else if (r === 0) {
        blocks.push({ colStart: 2, top: seatRange(149, 152, 1), bottom: seatRange(145, 148, 1) });
      } else {
        const bM = 144 + r * 8;
        blocks.push({
          colStart: 2,
          top: arr3([bM + 4, bM + 3, bM + 8, bM + 7]),
          bottom: arr3([bM + 1, bM + 2, bM + 5, bM + 6]),
        });
      }

      if (r <= 8) {
        if (r === 0) {
          blocks.push({ colStart: 3, top: seatRange(247, 252, 1), bottom: seatRange(241, 246, 1) });
        } else {
          const bR = 240 + r * 12;
          blocks.push({
            colStart: 3,
            top: arr3([bR + 4, bR + 3, bR + 8, bR + 7, bR + 12, bR + 11]),
            bottom: arr3([bR + 1, bR + 2, bR + 5, bR + 6, bR + 9, bR + 10]),
          });
        }
      }
      bands.push({ blocks });
    }
    return {
      key: '4f_south',
      layoutType: 'grid',
      roomId: null,
      floor: '4F',
      keywords: ['南区', '四楼南'],
      totalSeats: 348,
      title: '科技馆四楼南区',
      padDisplay: false,
      colTemplate: 'minmax(0, 6fr) minmax(0, 4fr) minmax(0, 6fr)',
      colGap: 18,
      rowGap: 11,
      minWidth: 740,
      directions: null,
      entrance: { label: '门口', position: 'bottom' },
      overlays: [{ type: 'compass', label: '指南针', colStart: 3, colSpan: 1, rowStart: 1, rowSpan: 3 }],
      bands,
    };
  }

  function generateFloorPlan4FEast() {
    // 科技馆四楼东区（4F，108 座）
    const bands = [];
    for (let r = 8; r >= 0; r -= 1) {
      const b = r * 12;
      bands.push({
        blocks: [
          { colStart: 2, top: arr3([b + 4, b + 3, b + 8, b + 7]), bottom: arr3([b + 1, b + 2, b + 5, b + 6]) },
          { colStart: 3, top: arr3([b + 12, b + 11]), bottom: arr3([b + 9, b + 10]) },
        ],
      });
    }
    return {
      key: '4f_east',
      layoutType: 'grid',
      roomId: null,
      floor: '4F',
      keywords: ['东区', '四楼东'],
      totalSeats: 108,
      title: '科技馆四楼东区',
      padDisplay: true,
      colTemplate: 'minmax(90px, 3fr) minmax(0, 4fr) minmax(0, 2fr)',
      colGap: 18,
      rowGap: 12,
      minWidth: 620,
      directions: null,
      entrance: { label: '门口', position: 'bottom' },
      overlays: [{ type: 'books', label: '图书', colStart: 1, colSpan: 1, rowStart: 1, rowSpan: 9 }],
      bands,
    };
  }

  function generateFloorPlan5FSouth() {
    // 科技馆五楼南区（5F，264 座）
    const bands = [];
    for (let r = 10; r >= 0; r -= 1) {
      const bL = r * 8;
      const bM = 88 + r * 8;
      const bR = 176 + r * 8;
      bands.push({
        blocks: [
          { colStart: 1, top: arr3([bL + 4, bL + 3, bL + 8, bL + 7]), bottom: arr3([bL + 1, bL + 2, bL + 5, bL + 6]) },
          { colStart: 2, top: arr3([bM + 4, bM + 3, bM + 8, bM + 7]), bottom: arr3([bM + 1, bM + 2, bM + 5, bM + 6]) },
          { colStart: 3, top: arr3([bR + 4, bR + 3, bR + 8, bR + 7]), bottom: arr3([bR + 1, bR + 2, bR + 5, bR + 6]) },
        ],
      });
    }
    return {
      key: '5f_south',
      layoutType: 'grid',
      roomId: null,
      floor: '5F',
      keywords: ['南区', '五楼南'],
      totalSeats: 264,
      title: '科技馆五楼南区',
      padDisplay: false,
      colTemplate: 'minmax(0, 4fr) minmax(0, 4fr) minmax(0, 4fr)',
      colGap: 18,
      rowGap: 11,
      minWidth: 680,
      directions: { top: '南', bottom: '北', left: '东', right: '西' },
      entrance: { label: '入口', position: 'bottom' },
      overlays: [],
      bands,
    };
  }

  function generateFloorPlan5FEast() {
    // 科技馆五楼东区（5F，108 座）
    const bands = [];
    for (let r = 8; r >= 0; r -= 1) {
      const b = r * 12;
      bands.push({
        blocks: [
          { colStart: 1, top: arr3([b + 4, b + 3, b + 8, b + 7]), bottom: arr3([b + 1, b + 2, b + 5, b + 6]) },
          { colStart: 2, top: arr3([b + 12, b + 11]), bottom: arr3([b + 9, b + 10]) },
        ],
      });
    }
    return {
      key: '5f_east',
      layoutType: 'grid',
      roomId: null,
      floor: '5F',
      keywords: ['东区', '五楼东'],
      totalSeats: 108,
      title: '科技馆五楼东区',
      padDisplay: true,
      colTemplate: 'minmax(0, 4fr) minmax(0, 2fr)',
      colGap: 24,
      rowGap: 12,
      minWidth: 520,
      directions: { top: '东', bottom: '北', left: '北', right: '西' },
      entrance: { label: '门口', position: 'bottom' },
      overlays: [],
      bands,
    };
  }

  function generateFloorPlan6FSouth() {
    // 科技楼6楼 工业类图书阅览室南（6F，184 座）
    const bands = [];
    // Band 0: 顶部右侧跨列 8 座长桌
    bands.push({
      blocks: [
        { colStart: 3, colSpan: 2, top: seatRange(8, 1, -1), bottom: seatRange(9, 16, 1) },
      ],
    });
    // Bands 1..8: 8 组 20 座双排
    for (let i = 0; i < 8; i += 1) {
      const b = 16 + i * 20;
      bands.push({
        blocks: [
          { colStart: 2, top: arr3([b + 10, b + 9, b + 8, b + 7]), bottom: arr3([b + 11, b + 12, b + 13, b + 14]) },
          { colStart: 3, top: arr3([b + 6, b + 5]), bottom: arr3([b + 15, b + 16]) },
          { colStart: 4, top: arr3([b + 4, b + 3, b + 2, b + 1]), bottom: arr3([b + 17, b + 18, b + 19, b + 20]) },
        ],
      });
    }
    // Band 9: 底部右侧两张 2+2 桌
    bands.push({
      blocks: [
        { colStart: 3, top: arr3([183, 182]), bottom: arr3([184, 181]) },
        { colStart: 4, top: arr3([179, 178]), bottom: arr3([180, 177]) },
      ],
    });
    return {
      key: '6f_south',
      layoutType: 'grid',
      roomId: null,
      floor: '6F',
      keywords: ['南', '工业类图书阅览室南'],
      totalSeats: 184,
      title: '科技楼6楼 · 工业类图书阅览室南',
      padDisplay: true,
      colTemplate: 'minmax(76px, 2.4fr) minmax(0, 4fr) minmax(0, 2fr) minmax(0, 4fr)',
      colGap: 16,
      rowGap: 12,
      minWidth: 700,
      directions: null,
      entrance: { label: '入口 ↓', position: 'top' },
      overlays: [
        { type: 'shelves', label: '书架区', colStart: 1, colSpan: 1, rowStart: 1, rowSpan: 8 },
        { type: 'office', label: '办公区', colStart: 1, colSpan: 1, rowStart: 9, rowSpan: 2 },
      ],
      bands,
    };
  }

  function generateFloorPlan6FEast() {
    // 科技楼6楼 工业类图书阅览室东（6F，144 座，竖排双列）
    const columns = [];
    for (let c = 0; c < 9; c += 1) {
      const b = c * 16;
      columns.push({
        upper: {
          left: arr3([b + 1, b + 2, b + 3, b + 4]),
          right: arr3([b + 16, b + 15, b + 14, b + 13]),
        },
        lower: {
          left: arr3([b + 5, b + 6, b + 7, b + 8]),
          right: arr3([b + 12, b + 11, b + 10, b + 9]),
        },
      });
    }
    return {
      key: '6f_east',
      layoutType: 'vertical_cols',
      roomId: null,
      floor: '6F',
      keywords: ['东', '工业类图书阅览室东'],
      totalSeats: 144,
      title: '科技楼6楼 · 工业类图书阅览室东',
      padDisplay: true,
      shelfCount: 20,
      minWidth: 780,
      leftMarker: '入口 →',
      rightMarker: '→ 通往办公区',
      columns,
    };
  }

  function generateFloorPlan7FEast() {
    // 科技馆七楼座位图（图书区，7F，126 座）
    const bands = [];
    for (let r = 8; r >= 0; r -= 1) {
      const bM = r * 6;
      const bR = 54 + r * 8;
      bands.push({
        blocks: [
          { colStart: 2, top: arr3([bM + 6, bM + 5, bM + 4]), bottom: arr3([bM + 1, bM + 2, bM + 3]) },
          { colStart: 3, top: arr3([bR + 4, bR + 3, bR + 8, bR + 7]), bottom: arr3([bR + 1, bR + 2, bR + 5, bR + 6]) },
        ],
      });
    }
    return {
      key: '7f_east',
      layoutType: 'grid',
      roomId: null,
      floor: '7F',
      keywords: ['东', '图书', '七楼座位图'],
      totalSeats: 126,
      title: '科技馆七楼座位图（图书区）',
      padDisplay: false,
      colTemplate: 'minmax(90px, 3fr) minmax(0, 3fr) minmax(0, 4fr)',
      colGap: 18,
      rowGap: 12,
      minWidth: 640,
      directions: null,
      entrance: { label: '入口', position: 'bottom' },
      overlays: [{ type: 'books', label: '图书', colStart: 1, colSpan: 1, rowStart: 1, rowSpan: 9 }],
      bands,
    };
  }

  function generateFloorPlan7FSouth() {
    // 科技馆七楼南区（7F，242 座）
    const bands = [];
    for (let r = 10; r >= 0; r -= 1) {
      const bL = r * 8;
      const bM = 88 + r * 6;
      const bR = 154 + r * 8;
      let midTop;
      let midBottom;
      if (r === 1) {
        midTop = arr3([98, 99, 100]);
        midBottom = arr3([95, 96, 97]);
      } else if (r === 2) {
        midTop = arr3([104, 105, 106]);
        midBottom = arr3([101, 102, 103]);
      } else if (r === 5) {
        midTop = arr3([121, 120, 119]);
        midBottom = arr3([122, 123, 124]);
      } else {
        midTop = arr3([bM + 6, bM + 5, bM + 4]);
        midBottom = arr3([bM + 1, bM + 2, bM + 3]);
      }
      bands.push({
        blocks: [
          { colStart: 1, top: arr3([bL + 4, bL + 3, bL + 8, bL + 7]), bottom: arr3([bL + 1, bL + 2, bL + 5, bL + 6]) },
          { colStart: 2, top: midTop, bottom: midBottom },
          { colStart: 3, top: arr3([bR + 4, bR + 3, bR + 8, bR + 7]), bottom: arr3([bR + 1, bR + 2, bR + 5, bR + 6]) },
        ],
      });
    }
    return {
      key: '7f_south',
      layoutType: 'grid',
      roomId: null,
      floor: '7F',
      keywords: ['南区', '七楼南'],
      totalSeats: 242,
      title: '科技馆七楼南区',
      padDisplay: false,
      colTemplate: 'minmax(0, 4fr) minmax(0, 3fr) minmax(0, 4fr)',
      colGap: 18,
      rowGap: 11,
      minWidth: 680,
      directions: null,
      entrance: { label: '门口', position: 'bottom' },
      overlays: [],
      bands,
    };
  }

  const FLOOR_PLANS = [
    generateFloorPlan2FStudy(),
    generateFloorPlan4908(),
    generateFloorPlan4907(),
    generateFloorPlan4FSouth(),
    generateFloorPlan4FEast(),
    generateFloorPlan5FSouth(),
    generateFloorPlan5FEast(),
    generateFloorPlan6FSouth(),
    generateFloorPlan6FEast(),
    generateFloorPlan7FEast(),
    generateFloorPlan7FSouth(),
  ];

  function collectFloorPlanSeats(plan) {
    const seats = [];
    if (!plan) return seats;
    if (plan.layoutType === 'vertical_cols') {
      for (const col of plan.columns) {
        seats.push(...col.upper.left, ...col.upper.right, ...col.lower.left, ...col.lower.right);
      }
      return seats;
    }
    for (const band of plan.bands) {
      for (const blk of band.blocks) {
        if (!blk) continue;
        seats.push(...blk.top, ...blk.bottom);
      }
    }
    return seats;
  }

  function computeExtraMapSeats(room, plan) {
    if (!room || !plan || typeof room.seatNumbers !== 'function') return [];
    const mappedSet = new Set(collectFloorPlanSeats(plan));
    return room.seatNumbers().filter((s) => !mappedSet.has(s));
  }

  function getRoomFloorPlan(roomId) {
    const id = Number(roomId);
    return FLOOR_PLANS.find((p) => p.roomId !== null && p.roomId === id) || null;
  }

  function resolveRoomFloorPlan(room) {
    if (!room) return null;
    // 1. 精确 roomId 匹配
    const byId = getRoomFloorPlan(room.id);
    if (byId) return byId;

    const floorTag = normalizeFloorTag(room.floor);
    const cap = Number(room.capacity || 0);
    // 2. 精确 (标准化楼层, 座位数) 匹配
    if (floorTag && cap > 0) {
      const exact = FLOOR_PLANS.filter((p) => p.floor === floorTag && p.totalSeats === cap);
      if (exact.length === 1) return exact[0];
    }
    // 3. 容差 ≤ 5 座时再按楼层 + 关键词兜底匹配，防止 256 座的 4906 误配到 216 座的 2F 自习室
    if (floorTag && cap > 0) {
      const text = `${room.fullName || ''} ${room.name || ''}`;
      const fuzzy = FLOOR_PLANS.filter(
        (p) =>
          p.floor === floorTag &&
          Math.abs(p.totalSeats - cap) <= 5 &&
          p.keywords.some((kw) => text.includes(kw))
      );
      if (fuzzy.length === 1) return fuzzy[0];
    }
    return null;
  }

  function classifySeatStatus(avail, queryStart, queryEnd) {
    if (avail && avail.disabled) {
      return 'disabled';
    }
    if (!avail || !Array.isArray(avail.free) || avail.free.length === 0) {
      return 'full';
    }
    const cov = coveringFreeInterval(avail.free, queryStart, queryEnd);
    if (cov) {
      return cov.endMin - cov.startMin >= 360 ? 'free_long' : 'free';
    }
    return 'partial';
  }

  function createDemoDataset(day, deptIdEnc = DEFAULT_DEPT_ID_ENC) {
    const mkTime = (s, e) => ({
      monStartTime: s, monEndTime: e, monPauseTimes: [],
      tuesStartTime: s, tuesEndTime: e, tuesPauseTimes: [],
      wedStartTime: s, wedEndTime: e, wedPauseTimes: [],
      thurStartTime: s, thurEndTime: e, thurPauseTimes: [],
      friStartTime: s, friEndTime: e, friPauseTimes: [],
      satStartTime: s, satEndTime: e, satPauseTimes: [],
      sunStartTime: s, sunEndTime: e, sunPauseTimes: [],
    });

    const rawRooms = [
      { id: 4906, firstLevelName: '科技图书馆', secondLevelName: '2F', thirdLevelName: '智慧学习空间', capacity: 256, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: 'http://pan-yz.chaoxing.com/thumbnail/origin/058d37f63d9f3a28ab27a5984c64e1b6', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 4908, firstLevelName: '科技图书馆', secondLevelName: '3F', thirdLevelName: '研习学习区', capacity: 295, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: 'http://pan-yz.chaoxing.com/thumbnail/origin/5ac55906316718e39ef845e9820589ca', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 4907, firstLevelName: '科技图书馆', secondLevelName: '3F', thirdLevelName: '自主学习区', capacity: 240, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: 'http://pan-yz.chaoxing.com/thumbnail/origin/479ad495db050e7ba2a5b0bb0b9d0566', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9002, firstLevelName: '科技图书馆', secondLevelName: '4F', thirdLevelName: '南区', capacity: 348, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9003, firstLevelName: '科技图书馆', secondLevelName: '4F', thirdLevelName: '东区', capacity: 108, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9004, firstLevelName: '科技图书馆', secondLevelName: '5F', thirdLevelName: '南区', capacity: 264, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9005, firstLevelName: '科技图书馆', secondLevelName: '5F', thirdLevelName: '东区', capacity: 108, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9006, firstLevelName: '科技图书馆', secondLevelName: '6F', thirdLevelName: '工业类图书阅览室南', capacity: 184, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9007, firstLevelName: '科技图书馆', secondLevelName: '6F', thirdLevelName: '工业类图书阅览室东', capacity: 144, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9008, firstLevelName: '科技图书馆', secondLevelName: '7F', thirdLevelName: '东区（图书区）', capacity: 126, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
      { id: 9009, firstLevelName: '科技图书馆', secondLevelName: '7F', thirdLevelName: '南区', capacity: 242, startSeatNum: 1, reserveBeforeTime: '07:45', status: 0, planUrl: '', seatSpecialTime: mkTime('08:00', '22:30') },
    ];

    const iv = (a, b) => ({ startMin: parseHHMM(a), endMin: parseHHMM(b) });
    const patterns = [
      [],
      [iv('19:30', '22:30')],
      [iv('08:00', '12:30'), iv('13:30', '18:30')],
      [iv('08:00', '22:30')],
      [iv('14:00', '18:00')],
      [iv('08:00', '10:30'), iv('14:00', '17:00')],
      [],
      [iv('08:30', '12:00'), iv('13:00', '16:30')],
      [iv('18:00', '22:30')],
      [iv('12:30', '15:30')],
      [iv('08:00', '22:30')],
      [iv('09:30', '11:30'), iv('19:00', '22:30')],
    ];

    const rooms = rawRooms.map((r) => parseRoomItem(r, day, deptIdEnc));
    const occupancy = {};
    rooms.forEach((room, idx) => {
      const map = {};
      for (const seatNum of room.seatNumbers()) {
        const n = Number(seatNum);
        map[seatNum] = patterns[(n + idx * 3 + Math.floor(n / 15)) % patterns.length];
      }
      occupancy[room.id] = map;
    });

    return { rooms, occupancy };
  }

  function sanitizeForProbe(obj) {
    if (obj === null || obj === undefined) return obj;
    if (Array.isArray(obj)) {
      const sample = obj.slice(0, 3).map((item) => sanitizeForProbe(item));
      if (obj.length > 3) {
        sample.push(`... (total ${obj.length} items, truncated)`);
      }
      return sample;
    }
    if (typeof obj === 'object') {
      const cleaned = {};
      for (const [k, v] of Object.entries(obj)) {
        if (!SAFE_NAME_KEYS.has(k) && SENSITIVE_KEY_RE.test(k)) {
          cleaned[k] = '<redacted>';
        } else {
          cleaned[k] = sanitizeForProbe(v);
        }
      }
      return cleaned;
    }
    return obj;
  }

  function computeDefaultQueryRange(nowDate = new Date()) {
    const total = nowDate.getHours() * 60 + nowDate.getMinutes();
    const rounded = Math.ceil(total / 30) * 30;
    const startMin = Math.min(Math.max(rounded, 480), 1290); // 08:00..21:30
    const endMin = Math.min(Math.max(startMin + 180, startMin + 30), 1350); // <= 22:30
    return {
      queryFrom: formatHHMM(startMin),
      queryTo: formatHHMM(endMin),
    };
  }

  function formatClockHHMM(tsMs) {
    if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return '';
    const d = new Date(tsMs);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function serializeScanCache(deptIdEnc, day, rawRoomItems, occupancyByRoom, savedAt = Date.now()) {
    return JSON.stringify({
      version: 2,
      deptIdEnc: String(deptIdEnc || ''),
      day: String(day || ''),
      savedAt: Number(savedAt) || Date.now(),
      rawRoomItems: Array.isArray(rawRoomItems) ? rawRoomItems : [],
      occupancyByRoom: occupancyByRoom && typeof occupancyByRoom === 'object' ? occupancyByRoom : {},
    });
  }

  function deserializeScanCache(rawJson, expectedDeptIdEnc, expectedDay) {
    if (!rawJson || typeof rawJson !== 'string') return null;
    try {
      const parsed = JSON.parse(rawJson);
      if (
        !parsed ||
        parsed.version !== 2 ||
        parsed.deptIdEnc !== expectedDeptIdEnc ||
        parsed.day !== expectedDay ||
        !Array.isArray(parsed.rawRoomItems) ||
        !parsed.occupancyByRoom ||
        typeof parsed.occupancyByRoom !== 'object' ||
        Array.isArray(parsed.occupancyByRoom)
      ) {
        return null;
      }
      const rooms = parsed.rawRoomItems.map((item) => parseRoomItem(item, expectedDay, expectedDeptIdEnc));
      return {
        savedAt: Number(parsed.savedAt) || 0,
        rawRoomItems: parsed.rawRoomItems,
        rooms,
        occupancyByRoom: parsed.occupancyByRoom,
      };
    } catch (_err) {
      return null;
    }
  }

  function diffOccupiedSeatSets(fullDayOccupied, windowOccupied) {
    const fullSet = new Set(Object.keys(fullDayOccupied || {}));
    const winSet = new Set(Object.keys(windowOccupied || {}));
    const inWindowButNotFullDay = [];
    const inFullDayButNotWindow = [];
    for (const s of winSet) {
      if (!fullSet.has(s)) inWindowButNotFullDay.push(s);
    }
    for (const s of fullSet) {
      if (!winSet.has(s)) inFullDayButNotWindow.push(s);
    }
    inWindowButNotFullDay.sort();
    inFullDayButNotWindow.sort();
    return {
      fullDaySeatCount: fullSet.size,
      windowSeatCount: winSet.size,
      inWindowButNotFullDay,
      inFullDayButNotWindow,
    };
  }

  function truncateSample(sample, maxLen = 900) {
    if (sample === null || sample === undefined) return sample;
    try {
      const str = JSON.stringify(sample);
      if (typeof str === 'string' && str.length > maxLen) {
        return { _truncated: true, length: str.length, preview: str.slice(0, maxLen) };
      }
      return sample;
    } catch (_err) {
      return '<unserializable>';
    }
  }

  function compactCapturedApis(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const pathname = String(entry.url || '').split('?')[0];
      if (pathname.includes('/data/apps/seat/i18n')) continue;
      const dedupKey = `${String(entry.method || 'GET').toUpperCase()} ${pathname} ${entry.pagePath || ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const isNoisy =
        pathname.includes('/data/apps/seat/room/list') || pathname.includes('/data/apps/seat/getusedseatnums');
      out.push({
        time: entry.time,
        pagePath: entry.pagePath || '',
        method: entry.method,
        url: entry.url,
        status: entry.status,
        reqBody: entry.reqBody,
        dataKeys: Array.isArray(entry.dataKeys) ? entry.dataKeys : [],
        contains217: Boolean(entry.contains217),
        sample: isNoisy
          ? { omittedForBrevity: true, dataKeys: Array.isArray(entry.dataKeys) ? entry.dataKeys : [] }
          : truncateSample(entry.sample, 900),
      });
    }
    return out;
  }

  function planSeatSchedules(roomAvailsList, queryStart, queryEnd, options = {}) {
    if (!Array.isArray(roomAvailsList) || roomAvailsList.length === 0 || queryEnd <= queryStart) {
      return { fullMatchCount: 0, totalQueryMin: Math.max(0, queryEnd - queryStart), plans: [] };
    }
    const maxSwitches = Math.min(3, Math.max(1, Number(options.maxSwitches) || 2));
    const maxSegments = maxSwitches + 1;
    const totalQueryMin = queryEnd - queryStart;
    const rawMinSeg = Number(options.minSegmentMin);
    const minSegCfg = Number.isFinite(rawMinSeg) && rawMinSeg > 0 ? Math.min(Math.max(rawMinSeg, 30), 240) : 60;
    const effMinSeg = Math.min(minSegCfg, totalQueryMin);
    const scopeMode = ['same_room', 'prefer_same_room', 'any'].includes(options.scopeMode)
      ? options.scopeMode
      : 'prefer_same_room';
    const maxPlans = Math.min(10, Math.max(1, Number(options.maxPlans) || 5));
    const favSet = options.favorites instanceof Set
      ? options.favorites
      : new Set(Array.isArray(options.favorites) ? options.favorites : []);

    // Build 30-min discrete grid covering [queryStart, queryEnd]
    const grid = [queryStart];
    for (let t = queryStart + 30; t < queryEnd; t += 30) grid.push(t);
    if (grid[grid.length - 1] !== queryEnd) grid.push(queryEnd);
    const M = grid.length - 1;

    // Flatten valid non-disabled seats & count full-duration matches
    let fullMatchCount = 0;
    const roomEntries = [];
    for (const avails of roomAvailsList) {
      if (!Array.isArray(avails) || avails.length === 0) continue;
      const valid = [];
      for (const s of avails) {
        if (!s || s.disabled || !Array.isArray(s.free) || s.free.length === 0) continue;
        if (coveringFreeInterval(s.free, queryStart, queryEnd)) fullMatchCount += 1;
        valid.push(s);
      }
      if (valid.length > 0) {
        roomEntries.push({ room: valid[0].room, seats: valid });
      }
    }

    const TRANSFER_RANK = {
      same_room: 0,
      same_floor: 1,
      same_building: 2,
      cross_building: 3,
    };

    const isBetterDp = (cand, cur) => {
      if (!cur) return true;
      if (cand.coveredMin !== cur.coveredMin) return cand.coveredMin > cur.coveredMin;
      if (cand.minSegMin !== cur.minSegMin) return cand.minSegMin > cur.minSegMin;
      if (cand.bufferMin !== cur.bufferMin) return cand.bufferMin > cur.bufferMin;
      return cand.favCount > cur.favCount;
    };

    const isBetterFinal = (cand, cur) => {
      if (!cur) return true;
      if (cand.coveredMin !== cur.coveredMin) return cand.coveredMin > cur.coveredMin;
      if (cand.segments.length !== cur.segments.length) return cand.segments.length < cur.segments.length;
      if (cand.minSegMin !== cur.minSegMin) return cand.minSegMin > cur.minSegMin;
      if (cand.bufferMin !== cur.bufferMin) return cand.bufferMin > cur.bufferMin;
      return cand.favCount > cur.favCount;
    };

    const finalizePlan = (dpState) => {
      const segs = dpState.segments.map((s) => ({
        room: s.room,
        seatNum: s.seatNum,
        key: s.key,
        startMin: s.startMin,
        endMin: s.endMin,
        durationMin: s.durationMin,
        freeInterval: s.freeInterval,
        overlapWithNextMin: 0,
      }));
      for (let idx = 0; idx < segs.length - 1; idx += 1) {
        const cur = segs[idx];
        const nxt = segs[idx + 1];
        if (cur.endMin === nxt.startMin && cur.freeInterval && nxt.freeInterval) {
          cur.overlapWithNextMin = Math.min(
            Math.max(0, cur.freeInterval.endMin - cur.endMin),
            Math.max(0, nxt.startMin - nxt.freeInterval.startMin)
          );
        }
      }
      const gaps = [];
      let cursor = queryStart;
      for (const s of segs) {
        if (s.startMin > cursor) gaps.push({ startMin: cursor, endMin: s.startMin });
        if (s.endMin > cursor) cursor = s.endMin;
      }
      if (cursor < queryEnd) gaps.push({ startMin: cursor, endMin: queryEnd });

      const roomIds = new Set(segs.map((s) => s.room.id));
      const floorKeys = new Set(segs.map((s) => `${s.room.building}|${s.room.floor}`));
      const buildings = new Set(segs.map((s) => s.room.building));
      let transferLevel = 'cross_building';
      if (roomIds.size <= 1) transferLevel = 'same_room';
      else if (floorKeys.size <= 1) transferLevel = 'same_floor';
      else if (buildings.size <= 1) transferLevel = 'same_building';

      const coveredMin = dpState.coveredMin;
      return {
        segments: segs,
        gaps,
        coveredMin,
        totalQueryMin,
        coverageRate: Math.round((coveredMin / totalQueryMin) * 100),
        isFullCoverage: coveredMin >= totalQueryMin,
        switches: Math.max(0, segs.length - 1),
        minSegMin: Number.isFinite(dpState.minSegMin) ? dpState.minSegMin : 0,
        bufferMin: dpState.bufferMin,
        favCount: dpState.favCount,
        transferLevel,
        transferRank: TRANSFER_RANK[transferLevel],
        signature: segs.map((s) => `${s.room.id}:${s.seatNum}:${s.startMin}-${s.endMin}`).join('|'),
      };
    };

    const solvePool = (seatPool, excludeKeys) => {
      if (!seatPool || seatPool.length === 0) return null;
      const filteredPool = [];
      for (const s of seatPool) {
        const key = `${s.room.id}:${s.seatNum}`;
        if (excludeKeys && excludeKeys.has(key)) continue;
        // Skip seats that cannot even cover effMinSeg within [queryStart, queryEnd]
        const useful = [];
        for (const iv of s.free) {
          const cs = Math.max(iv.startMin, queryStart);
          const ce = Math.min(iv.endMin, queryEnd);
          if (ce - cs >= effMinSeg) useful.push(iv);
        }
        if (useful.length > 0) {
          filteredPool.push({ seat: s, key, isFav: favSet.has(key), useful });
        }
      }
      if (filteredPool.length === 0) return null;

      // Precompute best seat for every valid (i, j)
      const bestSeat = Array.from({ length: M }, () => new Array(M + 1).fill(null));
      for (let i = 0; i < M; i += 1) {
        const tS = grid[i];
        for (let j = i + 1; j <= M; j += 1) {
          const tE = grid[j];
          if (tE - tS < effMinSeg) continue;
          let best = null;
          let bestScore = -1;
          for (const item of filteredPool) {
            let covIv = null;
            for (const iv of item.useful) {
              if (iv.startMin <= tS && iv.endMin >= tE) {
                covIv = iv;
                break;
              }
            }
            if (!covIv) continue;
            const score =
              (item.isFav ? 120 : 0) +
              Math.min(tS - covIv.startMin, 120) +
              Math.min(covIv.endMin - tE, 120);
            if (
              !best ||
              score > bestScore ||
              (score === bestScore &&
                (item.seat.room.id < best.seat.room.id ||
                  (item.seat.room.id === best.seat.room.id &&
                    item.seat.seatNum.localeCompare(best.seat.seatNum) < 0)))
            ) {
              best = { seat: item.seat, freeInterval: covIv, key: item.key, isFav: item.isFav };
              bestScore = score;
            }
          }
          bestSeat[i][j] = best;
        }
      }

      // DP[k][j]: best schedule using exactly k segments ending at grid index <= j
      const dp = Array.from({ length: maxSegments + 1 }, () => new Array(M + 1).fill(null));
      dp[0][0] = { coveredMin: 0, minSegMin: Infinity, bufferMin: 0, favCount: 0, segments: [] };

      for (let k = 0; k <= maxSegments; k += 1) {
        for (let j = 1; j <= M; j += 1) {
          // Skip transition (allow unavoidable gaps)
          if (dp[k][j - 1] && isBetterDp(dp[k][j - 1], dp[k][j])) {
            dp[k][j] = dp[k][j - 1];
          }
          if (k === 0) continue;
          for (let i = 0; i < j; i += 1) {
            const cand = bestSeat[i][j];
            const prev = dp[k - 1][i];
            if (!cand || !prev) continue;
            const prevSeg = prev.segments.length > 0 ? prev.segments[prev.segments.length - 1] : null;
            if (prevSeg && prevSeg.key === cand.key) continue;
            const segDur = grid[j] - grid[i];
            const handoffOverlap =
              prevSeg && prevSeg.endMin === grid[i]
                ? Math.min(
                    Math.max(0, prevSeg.freeInterval.endMin - grid[i]),
                    Math.max(0, grid[i] - cand.freeInterval.startMin)
                  )
                : 0;
            const nextState = {
              coveredMin: prev.coveredMin + segDur,
              minSegMin: prev.segments.length === 0 ? segDur : Math.min(prev.minSegMin, segDur),
              bufferMin: prev.bufferMin + handoffOverlap,
              favCount: prev.favCount + (cand.isFav ? 1 : 0),
              segments: prev.segments.concat({
                room: cand.seat.room,
                seatNum: cand.seat.seatNum,
                key: cand.key,
                startMin: grid[i],
                endMin: grid[j],
                durationMin: segDur,
                freeInterval: cand.freeInterval,
              }),
            };
            if (isBetterDp(nextState, dp[k][j])) {
              dp[k][j] = nextState;
            }
          }
        }
      }

      let bestFinal = null;
      for (let k = 2; k <= maxSegments; k += 1) {
        const st = dp[k][M];
        if (st && st.coveredMin > 0 && isBetterFinal(st, bestFinal)) {
          bestFinal = st;
        }
      }
      if (!bestFinal && fullMatchCount === 0 && dp[1][M] && dp[1][M].coveredMin > 0) {
        bestFinal = dp[1][M];
      }
      return bestFinal ? finalizePlan(bestFinal) : null;
    };

    const rawPlans = [];
    const seenSig = new Set();
    const collect = (plan) => {
      if (!plan || plan.coveredMin <= 0 || seenSig.has(plan.signature)) return;
      seenSig.add(plan.signature);
      rawPlans.push(plan);
    };

    // 1. Always try per-room stitching (up to 2 diverse plans per room)
    for (const entry of roomEntries) {
      const excl = new Set();
      for (let run = 0; run < 2; run += 1) {
        const p = solvePool(entry.seats, excl);
        if (!p) break;
        collect(p);
        excl.add(p.segments[0].key);
      }
    }

    // 2. Cross-room pools when allowed
    if (scopeMode !== 'same_room') {
      const byFloor = new Map();
      const byBuilding = new Map();
      const allSeats = [];
      for (const entry of roomEntries) {
        const fKey = `${entry.room.building}|${entry.room.floor}`;
        if (!byFloor.has(fKey)) byFloor.set(fKey, { rooms: 0, seats: [] });
        byFloor.get(fKey).rooms += 1;
        byFloor.get(fKey).seats.push(...entry.seats);

        const bKey = entry.room.building || '';
        if (!byBuilding.has(bKey)) byBuilding.set(bKey, { rooms: 0, seats: [] });
        byBuilding.get(bKey).rooms += 1;
        byBuilding.get(bKey).seats.push(...entry.seats);

        allSeats.push(...entry.seats);
      }

      for (const grp of byFloor.values()) {
        if (grp.rooms >= 2) collect(solvePool(grp.seats, new Set()));
      }
      for (const grp of byBuilding.values()) {
        if (grp.rooms >= 2) collect(solvePool(grp.seats, new Set()));
      }
      if (roomEntries.length >= 2) {
        const excl = new Set();
        for (let run = 0; run < 3; run += 1) {
          const p = solvePool(allSeats, excl);
          if (!p) break;
          collect(p);
          excl.add(p.segments[0].key);
        }
      }
    }

    rawPlans.sort((a, b) => {
      if (a.isFullCoverage !== b.isFullCoverage) return a.isFullCoverage ? -1 : 1;
      if (b.coveredMin !== a.coveredMin) return b.coveredMin - a.coveredMin;
      if (a.switches !== b.switches) return a.switches - b.switches;
      if (a.transferRank !== b.transferRank) return a.transferRank - b.transferRank;
      if (b.minSegMin !== a.minSegMin) return b.minSegMin - a.minSegMin;
      if (b.bufferMin !== a.bufferMin) return b.bufferMin - a.bufferMin;
      return b.favCount - a.favCount;
    });

    // Limit identical first seat to max 2 plans for genuine variety
    const firstSeatCounts = new Map();
    const selected = [];
    for (const p of rawPlans) {
      if (selected.length >= maxPlans) break;
      const fKey = p.segments[0].key;
      const cnt = firstSeatCounts.get(fKey) || 0;
      if (cnt >= 2) continue;
      firstSeatCounts.set(fKey, cnt + 1);
      selected.push(p);
    }

    return {
      fullMatchCount,
      totalQueryMin,
      plans: selected,
    };
  }

  function formatPlanSummaryText(plan, day, queryStart, queryEnd) {
    if (!plan || !Array.isArray(plan.segments)) return '';
    const levelLabel = {
      same_room: '同阅览室',
      same_floor: '同楼层',
      same_building: '同场馆',
      cross_building: '跨场馆',
    }[plan.transferLevel] || '';
    const header = `${day} ${formatHHMM(queryStart)}-${formatHHMM(queryEnd)} 拼座方案（${
      plan.isFullCoverage ? '全程无缝覆盖' : `覆盖 ${plan.coverageRate}%`
    }，换座 ${plan.switches} 次${levelLabel ? ` · ${levelLabel}` : ''}）`;
    const lines = [header];
    plan.segments.forEach((seg, idx) => {
      lines.push(
        `段${idx + 1} ${formatHHMM(seg.startMin)}-${formatHHMM(seg.endMin)} (${formatDuration(
          seg.durationMin
        )}) ${seg.room.fullName} ${seg.seatNum}号`
      );
      if (seg.overlapWithNextMin > 0) {
        lines.push(`  ⇄ ${formatHHMM(seg.endMin)} 换座（有 ${seg.overlapWithNextMin} 分钟重叠缓冲）`);
      }
    });
    if (Array.isArray(plan.gaps) && plan.gaps.length > 0) {
      lines.push(`空档：${plan.gaps.map((g) => `${formatHHMM(g.startMin)}-${formatHHMM(g.endMin)}`).join('、')}`);
    }
    return lines.join('\n');
  }

  // Node 单元测试导出入口（不影响浏览器环境）
  if (typeof window === 'undefined') {
    globalThis.__YBU_SEAT_TEST_HOOKS__ = {
      DEFAULT_DEPT_ID_ENC,
      CHAOXING_LOGIN_BASE,
      buildChaoxingLoginUrl,
      isAuthErrorMessage,
      computeDefaultQueryRange,
      formatClockHHMM,
      serializeScanCache,
      deserializeScanCache,
      diffOccupiedSeatSets,
      compactCapturedApis,
      planSeatSchedules,
      formatPlanSummaryText,
      parseHHMM,
      formatHHMM,
      formatDuration,
      formatRange,
      upgradePlanUrl,
      mergeIntervals,
      computeFreeIntervals,
      coveringFreeInterval,
      longestFreeInterval,
      parseRoomItem,
      parseUsedTimesPayload,
      parseDisabledSeatsFromRoomInfo,
      buildRoomAvailability,
      buildRoomSummary,
      FLOOR_PLANS,
      collectFloorPlanSeats,
      computeExtraMapSeats,
      normalizeFloorTag,
      generateFloorPlan4908,
      generateFloorPlan4907,
      getRoomFloorPlan,
      resolveRoomFloorPlan,
      classifySeatStatus,
      createDemoDataset,
      sanitizeForProbe,
    };
    return;
  }

  // ---------------------------------------------------------------------------
  // 浏览器环境：防重复挂载 & 辅助函数
  // ---------------------------------------------------------------------------
  if (window.__YBU_SEAT_HELPER_MOUNTED__) return;
  window.__YBU_SEAT_HELPER_MOUNTED__ = true;

  const isSelectPage = /\/seat\/select\b/i.test(window.location.pathname);

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getTodayLocalStr() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function detectDeptIdEnc() {
    try {
      const params = new URLSearchParams(window.location.search);
      return (params.get('fidEnc') || params.get('deptIdEnc') || DEFAULT_DEPT_ID_ENC).trim();
    } catch (_err) {
      return DEFAULT_DEPT_ID_ENC;
    }
  }

  function loadFavorites() {
    try {
      const raw = window.localStorage.getItem(FAVORITES_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr.map(String) : []);
    } catch (_err) {
      return new Set();
    }
  }

  function saveFavorites(set) {
    try {
      window.localStorage.setItem(FAVORITES_KEY, JSON.stringify(Array.from(set)));
    } catch (_err) {
      // ignore
    }
  }

  function loadPrefs() {
    const fallback = { theme: 'light', autoOpen: true };
    try {
      const raw = window.localStorage.getItem(PREFS_KEY);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return {
        theme: parsed && parsed.theme === 'dark' ? 'dark' : 'light',
        autoOpen: parsed && typeof parsed.autoOpen === 'boolean' ? parsed.autoOpen : true,
      };
    } catch (_err) {
      return fallback;
    }
  }

  function savePrefs(prefs) {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (_err) {
      // ignore
    }
  }

  function isValidHHMM(str) {
    if (typeof str !== 'string') return false;
    try {
      parseHHMM(str);
      return true;
    } catch (_err) {
      return false;
    }
  }

  function loadUiState(todayStr) {
    const defRange = computeDefaultQueryRange();
    const fallback = {
      tab: 'overview',
      queryFrom: defRange.queryFrom,
      queryTo: defRange.queryTo,
      building: '',
      floor: '',
      keyword: '',
      roomFilterId: '',
      mapRoomId: '4908',
      mapZoom: 1,
      mapOnlyFree: false,
      seatStatusFilter: 'free',
      favOnly: false,
      sortBy: 'longest',
      viewMode: 'cards',
      longAfter: '',
      longMinHours: 2,
      planMaxSwitches: 2,
      planMinSegMin: 60,
      planScopeMode: 'prefer_same_room',
    };
    try {
      const raw = window.localStorage.getItem(UI_STATE_KEY);
      if (!raw) return fallback;
      const p = JSON.parse(raw);
      if (!p || typeof p !== 'object') return fallback;
      const validTabs = new Set(['overview', 'map', 'seats', 'plan', 'longest', 'tools']);
      const sameDay = p.savedDay === todayStr;
      return {
        tab: validTabs.has(p.tab) ? p.tab : fallback.tab,
        queryFrom: sameDay && isValidHHMM(p.queryFrom) ? p.queryFrom : fallback.queryFrom,
        queryTo: sameDay && isValidHHMM(p.queryTo) ? p.queryTo : fallback.queryTo,
        building: typeof p.building === 'string' ? p.building : '',
        floor: typeof p.floor === 'string' ? p.floor : '',
        keyword: typeof p.keyword === 'string' ? p.keyword : '',
        roomFilterId: p.roomFilterId !== undefined && p.roomFilterId !== null ? String(p.roomFilterId) : '',
        mapRoomId: p.mapRoomId ? String(p.mapRoomId) : fallback.mapRoomId,
        mapZoom: typeof p.mapZoom === 'number' && p.mapZoom >= 0.65 && p.mapZoom <= 1.6 ? p.mapZoom : 1,
        mapOnlyFree: Boolean(p.mapOnlyFree),
        seatStatusFilter: ['free', 'all', 'busy'].includes(p.seatStatusFilter) ? p.seatStatusFilter : 'free',
        favOnly: Boolean(p.favOnly),
        sortBy: p.sortBy === 'seat' ? 'seat' : 'longest',
        viewMode: p.viewMode === 'grid' ? 'grid' : 'cards',
        longAfter: p.longAfter === '__NOW__' || isValidHHMM(p.longAfter) ? p.longAfter : '',
        longMinHours: [1, 2, 3, 4, 6].includes(Number(p.longMinHours)) ? Number(p.longMinHours) : 2,
        planMaxSwitches: [1, 2, 3].includes(Number(p.planMaxSwitches)) ? Number(p.planMaxSwitches) : 2,
        planMinSegMin: [30, 60, 90, 120].includes(Number(p.planMinSegMin)) ? Number(p.planMinSegMin) : 60,
        planScopeMode: ['same_room', 'prefer_same_room', 'any'].includes(p.planScopeMode)
          ? p.planScopeMode
          : 'prefer_same_room',
      };
    } catch (_err) {
      return fallback;
    }
  }

  function saveUiState() {
    try {
      window.localStorage.setItem(
        UI_STATE_KEY,
        JSON.stringify({
          savedDay: state.day,
          tab: state.tab,
          queryFrom: state.queryFrom,
          queryTo: state.queryTo,
          building: state.building,
          floor: state.floor,
          keyword: state.keyword,
          roomFilterId: state.roomFilterId,
          mapRoomId: state.mapRoomId,
          mapZoom: state.mapZoom,
          mapOnlyFree: state.mapOnlyFree,
          seatStatusFilter: state.seatStatusFilter,
          favOnly: state.favOnly,
          sortBy: state.sortBy,
          viewMode: state.viewMode,
          longAfter: state.longAfter,
          longMinHours: state.longMinHours,
          planMaxSwitches: state.planMaxSwitches,
          planMinSegMin: state.planMinSegMin,
          planScopeMode: state.planScopeMode,
        })
      );
    } catch (_err) {
      // ignore
    }
  }

  function clearUiState() {
    try {
      window.localStorage.removeItem(UI_STATE_KEY);
    } catch (_err) {
      // ignore
    }
  }

  function loadScanCache(deptIdEnc, day) {
    try {
      const raw = window.localStorage.getItem(SCAN_CACHE_KEY);
      return deserializeScanCache(raw, deptIdEnc, day);
    } catch (_err) {
      return null;
    }
  }

  function saveScanCache() {
    try {
      const dayCache = state.occupancyByDay[state.day] || {};
      const payload = serializeScanCache(
        state.deptIdEnc,
        state.day,
        state.rawRoomItems,
        dayCache,
        state.lastScanAt || Date.now()
      );
      window.localStorage.setItem(SCAN_CACHE_KEY, payload);
    } catch (_err) {
      // ignore quota errors
    }
  }

  function clearScanCache() {
    try {
      window.localStorage.removeItem(SCAN_CACHE_KEY);
    } catch (_err) {
      // ignore
    }
  }

  function loadCapturedApis() {
    try {
      const raw = window.localStorage.getItem(CAPTURED_APIS_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.slice(0, 25) : [];
    } catch (_err) {
      return [];
    }
  }

  function saveCapturedApis(list) {
    try {
      window.localStorage.setItem(CAPTURED_APIS_KEY, JSON.stringify((list || []).slice(0, 25)));
    } catch (_err) {
      // ignore quota errors
    }
  }

  // ---------------------------------------------------------------------------
  // 被动同源接口记录器（只读记录 /data/apps/seat/，跨页签持久化、不改请求响应、不碰 Cookie）
  // ---------------------------------------------------------------------------
  let capturedRequests = loadCapturedApis();

  function sanitizeReqBody(reqBodyText) {
    if (!reqBodyText || typeof reqBodyText !== 'string') return '';
    const trimmed = reqBodyText.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{')) {
      try {
        return sanitizeForProbe(JSON.parse(trimmed));
      } catch (_err) {
        return '<non-json>';
      }
    }
    if (trimmed.includes('=')) {
      const params = new URLSearchParams(trimmed);
      const out = {};
      for (const [k, v] of params.entries()) {
        if (!SAFE_NAME_KEYS.has(k) && SENSITIVE_KEY_RE.test(k)) {
          out[k] = '<redacted>';
        } else {
          out[k] = v;
        }
      }
      return out;
    }
    return trimmed.slice(0, 200);
  }

  function recordCaptured(method, rawUrl, status, bodyText, reqBodyText = '') {
    try {
      const urlObj = new URL(rawUrl, window.location.origin);
      if (urlObj.origin !== window.location.origin) return;
      if (!urlObj.pathname.includes('/data/apps/seat/')) return;
      if (urlObj.pathname.includes('/data/apps/seat/i18n')) return;
      const safeParams = new URLSearchParams();
      for (const [k, v] of urlObj.searchParams.entries()) {
        if (!SAFE_NAME_KEYS.has(k) && SENSITIVE_KEY_RE.test(k)) {
          safeParams.set(k, '<redacted>');
        } else {
          safeParams.set(k, v);
        }
      }
      const queryStr = safeParams.toString();
      const entry = {
        time: new Date().toTimeString().slice(0, 8),
        pagePath: window.location.pathname,
        method: String(method || 'GET').toUpperCase(),
        url: queryStr ? `${urlObj.pathname}?${queryStr}` : urlObj.pathname,
        status,
        reqBody: sanitizeReqBody(reqBodyText),
        dataKeys: [],
        contains217: typeof bodyText === 'string' && /(^|[^0-9])217([^0-9]|$)/.test(bodyText),
        sample: null,
      };
      if (bodyText && bodyText.trim().startsWith('{')) {
        try {
          const parsedJson = JSON.parse(bodyText);
          if (parsedJson && parsedJson.data && typeof parsedJson.data === 'object' && !Array.isArray(parsedJson.data)) {
            entry.dataKeys = Object.keys(parsedJson.data);
          }
          entry.sample = sanitizeForProbe(parsedJson);
        } catch (_err) {
          entry.sample = '<non-json>';
        }
      }
      const latest = loadCapturedApis();
      latest.unshift(entry);
      if (latest.length > 25) latest.length = 25;
      capturedRequests = latest;
      saveCapturedApis(capturedRequests);
    } catch (_err) {
      // ignore
    }
  }

  function bodyArgToString(body) {
    if (!body) return '';
    if (typeof body === 'string') return body;
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
    return '';
  }

  function installPassiveSniffer() {
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch;
      window.fetch = function (...args) {
        const input = args[0];
        const init = args[1] || {};
        const rawUrl = typeof input === 'string' ? input : (input && input.url) || '';
        const method = init.method || (input && input.method) || 'GET';
        const reqBodyText = bodyArgToString(init.body);
        const promise = origFetch.apply(this, args);
        if (rawUrl && String(rawUrl).includes('/data/apps/seat/')) {
          promise
            .then((res) => {
              try {
                res
                  .clone()
                  .text()
                  .then((text) => recordCaptured(method, rawUrl, res.status, text, reqBodyText))
                  .catch(() => {});
              } catch (_err) {
                // ignore
              }
            })
            .catch(() => {});
        }
        return promise;
      };
    }

    if (typeof window.XMLHttpRequest === 'function') {
      const origOpen = window.XMLHttpRequest.prototype.open;
      const origSend = window.XMLHttpRequest.prototype.send;
      window.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__ybuMethod = method;
        this.__ybuUrl = url;
        return origOpen.call(this, method, url, ...rest);
      };
      window.XMLHttpRequest.prototype.send = function (...args) {
        if (this.__ybuUrl && String(this.__ybuUrl).includes('/data/apps/seat/')) {
          const reqBodyText = bodyArgToString(args[0]);
          this.addEventListener('load', () => {
            try {
              const text = typeof this.responseText === 'string' ? this.responseText : '';
              recordCaptured(this.__ybuMethod, this.__ybuUrl, this.status, text, reqBodyText);
            } catch (_err) {
              // ignore
            }
          });
        }
        return origSend.apply(this, args);
      };
    }
  }

  installPassiveSniffer();

  // ---------------------------------------------------------------------------
  // 状态与同源 API
  // ---------------------------------------------------------------------------
  const prefs = loadPrefs();
  const initialDeptIdEnc = detectDeptIdEnc();
  const initialDay = getTodayLocalStr();
  const savedUi = loadUiState(initialDay);
  const initialCache = loadScanCache(initialDeptIdEnc, initialDay);
  const state = {
    deptIdEnc: initialDeptIdEnc,
    day: initialDay,
    demoMode: false,
    open: false,
    tab: savedUi.tab,
    theme: prefs.theme,
    autoOpen: prefs.autoOpen,
    queryFrom: savedUi.queryFrom,
    queryTo: savedUi.queryTo,
    building: savedUi.building,
    floor: savedUi.floor,
    keyword: savedUi.keyword,
    roomFilterId: savedUi.roomFilterId,
    mapRoomId: savedUi.mapRoomId,
    mapZoom: savedUi.mapZoom,
    mapOnlyFree: savedUi.mapOnlyFree,
    mapSearch: '',
    mapSelectedSeat: '',
    seatSearch: '',
    seatStatusFilter: savedUi.seatStatusFilter, // 'free' | 'all' | 'busy'
    favOnly: savedUi.favOnly,
    sortBy: savedUi.sortBy,
    viewMode: savedUi.viewMode, // 'cards' | 'grid'
    selectedSeatKey: '',
    longAfter: savedUi.longAfter,
    longMinHours: savedUi.longMinHours,
    planMaxSwitches: savedUi.planMaxSwitches,
    planMinSegMin: savedUi.planMinSegMin,
    planScopeMode: savedUi.planScopeMode,
    rawRoomItems: initialCache ? initialCache.rawRoomItems : [],
    rooms: initialCache ? initialCache.rooms : [],
    roomsLoadedForKey: initialCache && initialCache.rooms.length > 0 ? `${initialDeptIdEnc}:${initialDay}` : '',
    occupancyByDay: initialCache ? { [initialDay]: initialCache.occupancyByRoom } : {}, // real: { [day]: { [roomId]: { occupied, warnings } } }
    lastScanAt: initialCache ? initialCache.savedAt : 0,
    demoRooms: [],
    demoOccupancy: {},
    hasScannedDay:
      initialCache && Object.keys(initialCache.occupancyByRoom).length > 0 ? { [initialDay]: true } : {},
    lastWarnings: [],
    favorites: loadFavorites(),
    scanning: false,
    cancelScan: false,
    lastProbeText: '',
    lastError: '',
    prevOverflow: '',
  };

  async function fetchJsonSameOrigin(path, params) {
    const url = new URL(path, window.location.origin);
    for (const [k, v] of Object.entries(params || {})) {
      url.searchParams.set(k, String(v ?? ''));
    }
    const res = await fetch(url.toString(), {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json, text/plain, */*' },
    });
    if (res.redirected && /passport\d*\.chaoxing\.com/i.test(res.url || '')) {
      throw new Error('尚未登录超星学习通或登录态已过期，请先登录网页版学习通后再刷新本页');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`登录态已过期（HTTP ${res.status}），请刷新页面重新登录学习通`);
    }
    if (!res.ok) throw new Error(`接口请求失败（HTTP ${res.status}）：${path}`);
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      throw new Error('登录态可能已过期（返回了 HTML），请刷新页面重新登录');
    }
    return JSON.parse(text);
  }

  function ensureDemoLoaded() {
    if (state.demoRooms.length === 0) {
      const ds = createDemoDataset(state.day, state.deptIdEnc);
      state.demoRooms = ds.rooms;
      state.demoOccupancy = ds.occupancy;
    }
  }

  function getActiveRooms() {
    return state.demoMode ? state.demoRooms : state.rooms;
  }

  function getActiveOccupancyMap(roomId) {
    if (state.demoMode) {
      return state.demoOccupancy[roomId] || {};
    }
    const cache = state.occupancyByDay[state.day];
    if (!cache || !cache[roomId]) return null;
    return cache[roomId].occupied;
  }

  function getActiveDisabledSeats(roomId) {
    if (state.demoMode) return [];
    const cache = state.occupancyByDay[state.day];
    if (!cache || !cache[roomId]) return [];
    return Array.isArray(cache[roomId].disabledSeats) ? cache[roomId].disabledSeats : [];
  }

  function isRoomScanned(roomId) {
    return getActiveOccupancyMap(roomId) !== null;
  }

  async function fetchRooms(force = false) {
    if (state.demoMode) {
      ensureDemoLoaded();
      return state.demoRooms;
    }
    const key = `${state.deptIdEnc}:${state.day}`;
    if (!force && state.roomsLoadedForKey === key && state.rooms.length > 0) {
      return state.rooms;
    }
    const raw = await fetchJsonSameOrigin('/data/apps/seat/room/list', {
      time: '',
      cpage: 1,
      pageSize: 100,
      firstLevelName: '',
      secondLevelName: '',
      thirdLevelName: '',
      day: state.day,
      deptIdEnc: state.deptIdEnc,
    });
    const list = (raw && raw.data && raw.data.seatRoomList) || [];
    state.rawRoomItems = list;
    state.rooms = list.map((item) => parseRoomItem(item, state.day, state.deptIdEnc));
    state.roomsLoadedForKey = key;
    return state.rooms;
  }

  async function postFormSameOrigin(path, formParams) {
    const url = new URL(path, window.location.origin);
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(formParams || {})) {
      body.set(k, String(v ?? ''));
    }
    const res = await fetch(url.toString(), {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        Accept: 'application/json, text/plain, */*',
      },
      body: body.toString(),
    });
    if (res.redirected && /passport\d*\.chaoxing\.com/i.test(res.url || '')) {
      throw new Error('尚未登录超星学习通或登录态已过期，请先登录网页版学习通后再刷新本页');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`登录态已过期（HTTP ${res.status}），请刷新页面重新登录学习通`);
    }
    if (!res.ok) throw new Error(`接口请求失败（HTTP ${res.status}）：${path}`);
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      throw new Error('登录态可能已过期（返回了 HTML），请刷新页面重新登录');
    }
    return JSON.parse(text);
  }

  async function fetchRoomUsedSeatsRaw(roomId, day, startTime = '08:00', endTime = '22:30') {
    return postFormSameOrigin('/data/apps/seat/getusedseatnums', {
      roomId,
      startTime,
      endTime,
      day,
      fidEnc: state.deptIdEnc,
    });
  }

  async function fetchRoomFullDayOccupancyRaw(room, day) {
    const openStart = room ? formatHHMM(room.openStart) : '08:00';
    const openEnd = room ? formatHHMM(room.openEnd) : '22:30';
    const roomId = room ? room.id : 4906;
    const raw = await fetchRoomUsedSeatsRaw(roomId, day, openStart, openEnd);
    if (raw && raw.success !== false) {
      return raw;
    }

    // 若服务端限制单次查询跨度，自动按 3 小时分段拉取并按预约 id 去重合并
    const startMin = room ? room.openStart : parseHHMM('08:00');
    const endMin = room ? room.openEnd : parseHHMM('22:30');
    const dedup = new Map();
    for (let cursor = startMin; cursor < endMin; cursor += 180) {
      const chunkEnd = Math.min(cursor + 180, endMin);
      await sleep(60);
      const chunk = await fetchRoomUsedSeatsRaw(roomId, day, formatHHMM(cursor), formatHHMM(chunkEnd));
      const list = (chunk && chunk.data && Array.isArray(chunk.data.seatReserves))
        ? chunk.data.seatReserves
        : [];
      for (const item of list) {
        const key = item && item.id !== undefined && item.id !== null
          ? `id:${item.id}`
          : `${item?.seatNum}|${item?.startTime}|${item?.endTime}`;
        if (!dedup.has(key)) dedup.set(key, item);
      }
    }
    return {
      data: { seatReserves: Array.from(dedup.values()) },
      success: true,
    };
  }

  async function fetchRoomInfoRaw(roomId, day) {
    return fetchJsonSameOrigin('/data/apps/seat/room/info', {
      id: roomId,
      day,
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  let updateProgress = () => {};

  async function scanRooms(rooms, forceRefresh = false) {
    if (state.demoMode) {
      ensureDemoLoaded();
      state.lastWarnings = [];
      state.hasScannedDay[`demo:${state.day}`] = true;
      return { cancelled: false, warnings: [] };
    }
    if (!state.occupancyByDay[state.day]) state.occupancyByDay[state.day] = {};
    const dayCache = state.occupancyByDay[state.day];
    if (forceRefresh) {
      for (const r of rooms) delete dayCache[r.id];
    }

    const warnings = [];
    const total = rooms.length;
    let done = 0;
    let cursor = 0;
    const concurrency = Math.min(3, Math.max(1, total));
    updateProgress(0, total, '正在连接超星接口...');

    async function worker() {
      while (true) {
        if (state.cancelScan) return;
        const idx = cursor;
        cursor += 1;
        if (idx >= total) return;
        const room = rooms[idx];
        try {
          if (dayCache[room.id]) {
            warnings.push(
              ...dayCache[room.id].warnings.map((w) => `[${room.id} ${room.fullName}] ${w}`)
            );
          } else {
            await sleep(80);
            const [raw, infoRaw] = await Promise.all([
              fetchRoomFullDayOccupancyRaw(room, state.day),
              fetchRoomInfoRaw(room.id, state.day).catch(() => null),
            ]);
            const parsed = parseUsedTimesPayload(raw, room.seatPadWidth);
            const disabledSeats = infoRaw ? parseDisabledSeatsFromRoomInfo(infoRaw, room.seatPadWidth) : [];
            dayCache[room.id] = { occupied: parsed.occupied, disabledSeats, warnings: parsed.warnings };
            warnings.push(...parsed.warnings.map((w) => `[${room.id} ${room.fullName}] ${w}`));
          }
        } catch (err) {
          warnings.push(`[${room.id} ${room.fullName}] 拉取失败：${err.message || err}`);
          delete dayCache[room.id];
        }
        done += 1;
        updateProgress(done, total, room.fullName);
      }
    }

    const workers = [];
    for (let i = 0; i < concurrency; i += 1) workers.push(worker());
    await Promise.all(workers);
    state.lastWarnings = warnings;
    if (Object.keys(dayCache).length > 0) {
      state.lastScanAt = Date.now();
      saveScanCache();
    }
    if (!state.cancelScan && Object.keys(dayCache).length > 0) {
      state.hasScannedDay[state.day] = true;
    }
    return { cancelled: state.cancelScan, warnings };
  }

  function filterRooms(rooms, { building = '', floor = '', keyword = '', roomId = '' } = {}) {
    const bKw = building.trim().toLowerCase();
    const fKw = floor.trim().toLowerCase();
    const kKw = keyword.trim().toLowerCase();
    return rooms.filter((r) => {
      if (roomId && String(r.id) !== String(roomId)) return false;
      if (bKw && !r.building.toLowerCase().includes(bKw)) return false;
      if (fKw && !r.floor.toLowerCase().includes(fKw)) return false;
      if (kKw && !r.fullName.toLowerCase().includes(kKw) && !r.name.toLowerCase().includes(kKw)) {
        return false;
      }
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // Shadow DOM 全屏现代前端 UI（document-start 下等 DOM 就绪再挂载）
  // ---------------------------------------------------------------------------
  function mountApp() {
  const host = document.createElement('div');
  host.id = 'ybu-seat-app-root';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;';
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const STYLE = `
    :host {
      --bg: #f1f5f9;
      --surface: #ffffff;
      --surface-2: #f8fafc;
      --border: #e2e8f0;
      --text: #0f172a;
      --text-2: #475569;
      --text-3: #94a3b8;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --accent-soft: #eff6ff;
      --free: #10b981;
      --free-soft: #ecfdf5;
      --amber: #f59e0b;
      --amber-soft: #fffbeb;
      --busy: #ef4444;
      --busy-soft: #fef2f2;
      --pause: #cbd5e1;
      --shadow: 0 1px 3px rgba(15, 23, 42, .06), 0 8px 24px rgba(15, 23, 42, .04);
      --radius: 14px;
    }
    .shell[data-theme="dark"] {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --border: #263244;
      --text: #f1f5f9;
      --text-2: #cbd5e1;
      --text-3: #64748b;
      --accent: #3b82f6;
      --accent-hover: #2563eb;
      --accent-soft: rgba(59, 130, 246, .16);
      --free: #22c55e;
      --free-soft: rgba(34, 197, 94, .14);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, .14);
      --busy: #f87171;
      --busy-soft: rgba(248, 113, 113, .14);
      --pause: #475569;
      --shadow: 0 2px 10px rgba(0, 0, 0, .35);
    }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    .fab {
      position: fixed; right: 16px; bottom: calc(20px + env(safe-area-inset-bottom, 0px));
      pointer-events: auto; display: inline-flex; align-items: center; gap: 6px;
      padding: 11px 18px; border: none; border-radius: 999px;
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      color: #fff; font-size: 14px; font-weight: 600; cursor: pointer;
      box-shadow: 0 8px 24px rgba(37, 99, 235, .4);
      transition: transform .15s ease;
    }
    .fab:hover { transform: translateY(-1px); }
    .shell {
      position: fixed; inset: 0; pointer-events: auto;
      display: none; flex-direction: column;
      background: var(--bg); color: var(--text);
      overflow: hidden;
    }
    .shell.open { display: flex; }

    /* Top Bar */
    .topbar {
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: calc(10px + env(safe-area-inset-top, 0px)) 16px 0;
      flex-shrink: 0;
    }
    .topbar-row {
      max-width: 1200px; margin: 0 auto;
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; flex-wrap: wrap; padding-bottom: 10px;
    }
    .brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .brand-logo {
      width: 30px; height: 30px; border-radius: 9px;
      background: linear-gradient(135deg, #2563eb, #0ea5e9);
      color: #fff; font-weight: 800; font-size: 14px;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .brand-title { font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
    .mode-switch {
      display: inline-flex; padding: 2px; border-radius: 999px;
      background: var(--surface-2); border: 1px solid var(--border);
    }
    .mode-btn {
      border: none; background: transparent; color: var(--text-2);
      padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
      cursor: pointer;
    }
    .mode-btn.active { background: var(--accent); color: #fff; }
    .mode-btn.demo.active { background: #d97706; color: #fff; }
    .top-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .date-input {
      padding: 6px 10px; border-radius: 9px; border: 1px solid var(--border);
      background: var(--surface-2); color: var(--text); font-size: 13px;
    }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 5px;
      padding: 7px 14px; border-radius: 9px; font-size: 13px; font-weight: 600;
      cursor: pointer; border: 1px solid transparent; text-decoration: none;
      white-space: nowrap; transition: background .15s ease, opacity .15s ease;
    }
    .btn-primary { background: var(--accent); color: #fff; }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-primary:disabled { opacity: .6; cursor: not-allowed; }
    .btn-ghost { background: var(--surface-2); color: var(--text-2); border-color: var(--border); }
    .btn-ghost:hover { color: var(--text); }
    .btn-danger { background: var(--busy-soft); color: var(--busy); border-color: transparent; }
    .btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 8px; }

    .tabs {
      max-width: 1200px; margin: 0 auto;
      display: flex; gap: 4px; overflow-x: auto; scrollbar-width: none;
    }
    .tabs::-webkit-scrollbar { display: none; }
    .tab {
      border: none; border-bottom: 2px solid transparent; background: transparent;
      color: var(--text-2); font-size: 13px; font-weight: 600;
      padding: 9px 14px; cursor: pointer; white-space: nowrap;
    }
    .tab.active { color: var(--accent); border-bottom-color: var(--accent); }

    /* Progress Bar */
    .progress-strip {
      display: none; background: var(--surface-2); border-bottom: 1px solid var(--border);
      padding: 6px 16px; flex-shrink: 0;
    }
    .progress-strip.show { display: block; }
    .progress-inner {
      max-width: 1200px; margin: 0 auto;
      display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--text-2);
    }
    .progress-track {
      flex: 1; height: 7px; border-radius: 999px; background: var(--border); overflow: hidden;
    }
    .progress-fill { height: 100%; width: 0%; background: var(--accent); transition: width .15s ease; }

    /* Main Content */
    .main {
      flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch;
      padding: 16px 16px calc(32px + env(safe-area-inset-bottom, 0px));
    }
    .container { max-width: 1200px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }

    .panel {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px 16px; box-shadow: var(--shadow);
    }
    .panel-title { font-size: 14px; font-weight: 700; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }

    .query-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
      gap: 10px; align-items: end;
    }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field label { font-size: 12px; color: var(--text-2); }
    .field select, .field input[type="text"] {
      padding: 7px 9px; border-radius: 9px; border: 1px solid var(--border);
      background: var(--surface-2); color: var(--text); font-size: 13px; width: 100%;
    }
    .preset-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
    .chip-btn {
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text-2);
      padding: 4px 10px; border-radius: 999px; font-size: 12px; cursor: pointer;
    }
    .chip-btn:hover { border-color: var(--accent); color: var(--accent); }
    .chip-btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }

    /* KPI Grid */
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
    .kpi {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px 16px; box-shadow: var(--shadow);
    }
    .kpi-label { font-size: 12px; color: var(--text-2); margin-bottom: 6px; }
    .kpi-val { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
    .kpi-sub { font-size: 12px; color: var(--text-3); margin-top: 2px; }
    .kpi-val.accent { color: var(--accent); }
    .kpi-val.free { color: var(--free); }

    /* Room Heatmap Grid */
    .room-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 12px; }
    .room-card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px; box-shadow: var(--shadow);
      display: flex; flex-direction: column; gap: 10px;
    }
    .room-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
    .room-badges { display: flex; gap: 5px; flex-wrap: wrap; margin-bottom: 4px; }
    .badge {
      padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 600;
      background: var(--surface-2); color: var(--text-2); border: 1px solid var(--border);
    }
    .badge.free { background: var(--free-soft); color: var(--free); border-color: transparent; }
    .badge.amber { background: var(--amber-soft); color: var(--amber); border-color: transparent; }
    .badge.busy { background: var(--busy-soft); color: var(--busy); border-color: transparent; }
    .badge.disabled { background: var(--surface-2); color: var(--text-3); border-color: var(--border); }
    .badge.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
    .room-name { font-size: 15px; font-weight: 700; }
    .meta { font-size: 12px; color: var(--text-2); }
    .heat-track { height: 9px; border-radius: 999px; background: var(--surface-2); overflow: hidden; border: 1px solid var(--border); }
    .heat-fill { height: 100%; border-radius: 999px; transition: width .25s ease; }
    .heat-fill.free { background: var(--free); }
    .heat-fill.amber { background: var(--amber); }
    .heat-fill.busy { background: var(--busy); }
    .room-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: auto; }

    /* Alerts & Legends */
    .banner {
      padding: 9px 12px; border-radius: 10px; font-size: 12px;
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    }
    .banner.demo { background: var(--amber-soft); color: #b45309; border: 1px solid rgba(245, 158, 11, .35); }
    .shell[data-theme="dark"] .banner.demo { color: #fcd34d; }
    .banner.warn { background: var(--amber-soft); color: #92400e; border: 1px solid rgba(245, 158, 11, .3); }
    .shell[data-theme="dark"] .banner.warn { color: #fde68a; }
    .banner.err { background: var(--busy-soft); color: var(--busy); border: 1px solid rgba(239, 68, 68, .3); }
    .banner.info { background: var(--accent-soft); color: var(--accent); border: 1px solid rgba(37, 99, 235, .25); }
    .legend { display: inline-flex; align-items: center; gap: 10px; font-size: 12px; color: var(--text-2); }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 4px; vertical-align: middle; }
    .dot.free { background: var(--free); }
    .dot.busy { background: var(--busy); }
    .dot.pause { background: var(--pause); }

    /* Seat Cards & Timelines */
    .seat-cards { display: flex; flex-direction: column; gap: 10px; }
    .seat-card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 12px 14px; box-shadow: var(--shadow);
      display: flex; flex-direction: column; gap: 8px;
    }
    .seat-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .seat-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .seat-num {
      padding: 3px 9px; border-radius: 8px; background: var(--accent-soft);
      color: var(--accent); font-weight: 800; font-size: 13px;
    }
    .fav-btn {
      border: none; background: transparent; font-size: 18px; line-height: 1;
      color: var(--text-3); cursor: pointer; padding: 0 2px;
    }
    .fav-btn.on { color: #f59e0b; }
    .tl-bar { display: flex; width: 100%; height: 11px; border-radius: 5px; overflow: hidden; gap: 1px; background: var(--surface-2); }
    .tl-cell { flex: 1; height: 100%; }
    .tl-cell.free { background: var(--free); }
    .tl-cell.busy { background: var(--busy); }
    .tl-cell.pause { background: var(--pause); }
    .tl-cell.query { box-shadow: inset 0 0 0 1.5px #1d4ed8; }
    .shell[data-theme="dark"] .tl-cell.query { box-shadow: inset 0 0 0 1.5px #93c5fd; }
    .tl-ticks { display: flex; justify-content: space-between; font-size: 10px; color: var(--text-3); margin-top: 2px; }

    /* Compact Seat Grid */
    .grid-group { margin-bottom: 14px; }
    .grid-group-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; gap: 8px; flex-wrap: wrap; }
    .seat-chip-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 7px; }
    .seat-chip {
      border: 1px solid var(--border); border-radius: 10px; padding: 7px 6px;
      background: var(--surface-2); color: var(--text); cursor: pointer;
      display: flex; flex-direction: column; align-items: center; gap: 2px;
      transition: transform .1s ease, border-color .15s ease;
    }
    .seat-chip:hover { border-color: var(--accent); transform: translateY(-1px); }
    .seat-chip.selected { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
    .seat-chip.high { background: var(--free-soft); border-color: rgba(16, 185, 129, .35); }
    .seat-chip.mid { background: var(--accent-soft); border-color: rgba(37, 99, 235, .3); }
    .seat-chip.low { background: var(--amber-soft); border-color: rgba(245, 158, 11, .35); }
    .seat-chip.partial { background: var(--amber-soft); border-color: rgba(245, 158, 11, .45); }
    .seat-chip.full { background: var(--busy-soft); border-color: rgba(239, 68, 68, .4); }
    .seat-chip.disabled { background: var(--surface-2); border-style: dashed; border-color: var(--border); opacity: 0.72; }
    .seat-chip .num { font-size: 13px; font-weight: 800; }
    .seat-chip .dur { font-size: 11px; color: var(--text-2); }
    .detail-drawer {
      margin-top: 10px; padding: 12px 14px; border-radius: 12px;
      background: var(--surface-2); border: 1px solid var(--accent);
      display: flex; flex-direction: column; gap: 8px;
    }

    /* Empty & Probe */
    .empty {
      padding: 28px 16px; text-align: center; color: var(--text-2); font-size: 13px;
      background: var(--surface); border: 1px dashed var(--border); border-radius: var(--radius);
    }
    pre.probe-pre {
      margin: 8px 0 0; padding: 12px; border-radius: 10px;
      background: #0f172a; color: #e2e8f0; font-size: 11px;
      overflow: auto; max-height: 320px; white-space: pre-wrap; word-break: break-all;
    }
    .seg-toggle { display: inline-flex; border: 1px solid var(--border); border-radius: 9px; overflow: hidden; background: var(--surface-2); }
    .seg-btn { border: none; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 600; padding: 6px 10px; cursor: pointer; }
    .seg-btn.active { background: var(--accent); color: #fff; }
    .check-inline { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text-2); cursor: pointer; }

    /* Lightbox */
    .lightbox {
      position: fixed; inset: 0; pointer-events: auto;
      background: rgba(2, 6, 23, .75); display: none;
      align-items: center; justify-content: center; padding: 16px; z-index: 2147483645;
    }
    .lightbox.open { display: flex; }
    .lightbox-card {
      background: var(--surface); color: var(--text); border-radius: 14px;
      max-width: 960px; width: 100%; max-height: 90vh; overflow: hidden;
      display: flex; flex-direction: column;
    }
    .lightbox-head {
      padding: 10px 14px; border-bottom: 1px solid var(--border);
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
    }
    .lightbox-body { padding: 12px; overflow: auto; text-align: center; background: var(--surface-2); }
    .lightbox-body img { max-width: 100%; height: auto; border-radius: 8px; }

    /* Interactive Vector Floor Plan Map */
    .map-toolbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 10px; margin-top: 10px;
    }
    .map-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12px; color: var(--text-2); }
    .swatch { display: inline-block; width: 12px; height: 12px; border-radius: 3px; vertical-align: middle; margin-right: 4px; border: 1px solid rgba(15,23,42,.15); }
    .swatch.free_long { background: #15803d; }
    .swatch.free { background: #4ade80; }
    .swatch.partial { background: #fbbf24; }
    .swatch.full { background: #f87171; }
    .swatch.disabled { background: repeating-linear-gradient(135deg, #cbd5e1 0 3px, #94a3b8 3px 6px); }
    .swatch.unknown { background: #cbd5e1; }
    .zoom-ctrl { display: inline-flex; align-items: center; gap: 4px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 9px; padding: 2px; }
    .zoom-ctrl button { border: none; background: transparent; color: var(--text); font-weight: 700; width: 28px; height: 26px; border-radius: 6px; cursor: pointer; font-size: 14px; }
    .zoom-ctrl button:hover { background: var(--surface); }
    .zoom-val { font-size: 12px; color: var(--text-2); min-width: 40px; text-align: center; font-weight: 600; }

    .map-viewport {
      overflow: auto; -webkit-overflow-scrolling: touch;
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px; box-shadow: var(--shadow);
    }
    .map-sheet {
      min-width: 680px; margin: 0 auto;
      border: 2px solid #047857; border-radius: 10px; overflow: hidden;
      background: var(--surface);
      transform-origin: top left;
      width: calc(100% * var(--map-scale, 1));
      font-size: calc(12px * var(--map-scale, 1));
    }
    .shell[data-theme="dark"] .map-sheet { border-color: #10b981; background: #0f172a; }
    .map-sheet-head {
      background: linear-gradient(135deg, #065f46, #047857);
      color: #ffffff; padding: 10px 14px;
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    }
    .map-sheet-head .sub { font-size: 11px; opacity: .9; }
    .map-sheet-body {
      padding: 14px 12px 10px;
      position: relative;
    }
    .map-grid-4908 {
      display: grid;
      grid-template-columns: minmax(0, 6fr) minmax(0, 4fr) minmax(0, 5fr);
      column-gap: 18px;
      row-gap: 11px;
      align-items: stretch;
    }
    .map-grid-4907 {
      display: grid;
      grid-template-columns: minmax(0, 2fr) minmax(0, 4fr) minmax(0, 4fr) minmax(0, 2fr);
      column-gap: 16px;
      row-gap: 12px;
      align-items: stretch;
    }
    .desk-pair {
      display: flex; flex-direction: column;
      border: 1px solid rgba(15, 23, 42, .22);
      border-radius: 4px; overflow: hidden;
      background: rgba(148, 163, 184, .12);
    }
    .shell[data-theme="dark"] .desk-pair { border-color: rgba(148, 163, 184, .35); }
    .desk-subrow {
      display: grid;
      grid-auto-flow: column;
      grid-auto-columns: minmax(0, 1fr);
    }
    .desk-subrow + .desk-subrow {
      border-top: 2px solid rgba(15, 23, 42, .35);
    }
    .shell[data-theme="dark"] .desk-subrow + .desk-subrow { border-top-color: rgba(226, 232, 240, .45); }
    .map-seat {
      position: relative;
      border: none;
      border-right: 1px solid rgba(15, 23, 42, .18);
      height: calc(28px * var(--map-scale, 1));
      min-height: 24px;
      padding: 0 1px;
      font-size: clamp(9px, calc(10.5px * var(--map-scale, 1)), 14px);
      font-weight: 700;
      line-height: 1;
      cursor: pointer;
      display: flex; align-items: center; justify-content: center;
      transition: transform .08s ease, filter .12s ease, opacity .15s ease;
    }
    .map-seat:last-child { border-right: none; }
    .map-seat:hover { filter: brightness(1.08); z-index: 2; }
    .map-seat.free_long { background: #15803d; color: #f0fdf4; }
    .map-seat.free { background: #4ade80; color: #052e16; }
    .map-seat.partial { background: #fbbf24; color: #451a03; }
    .map-seat.full { background: #f87171; color: #450a0a; }
    .map-seat.disabled { background: repeating-linear-gradient(135deg, #cbd5e1 0 4px, #e2e8f0 4px 8px); color: #64748b; }
    .shell[data-theme="dark"] .map-seat.disabled { background: repeating-linear-gradient(135deg, #1e293b 0 4px, #334155 4px 8px); color: #64748b; }
    .map-seat.unknown { background: #e2e8f0; color: #334155; }
    .shell[data-theme="dark"] .map-seat.unknown { background: #334155; color: #e2e8f0; }
    .map-seat.dimmed { opacity: 0.22; }
    .map-seat.selected {
      z-index: 4;
      box-shadow: inset 0 0 0 2.5px #1d4ed8, 0 0 0 2.5px #93c5fd;
    }
    .map-seat.match-search {
      z-index: 5;
      animation: ybuPulse 1.1s infinite;
    }
    @keyframes ybuPulse {
      0%, 100% { box-shadow: inset 0 0 0 2.5px #1d4ed8, 0 0 0 2px rgba(59, 130, 246, .85); }
      50% { box-shadow: inset 0 0 0 2.5px #1d4ed8, 0 0 0 6px rgba(59, 130, 246, .18); }
    }
    .map-seat .fav-dot {
      position: absolute; top: 1px; right: 2px;
      font-size: 8px; line-height: 1; color: #fde047;
      text-shadow: 0 1px 2px rgba(0, 0, 0, .65);
    }
    .office-block, .books-block, .shelves-block, .compass-block {
      border-radius: 6px;
      display: flex; align-items: center; justify-content: center;
      font-weight: 800; text-align: center;
    }
    .office-block {
      background: linear-gradient(135deg, #065f46, #047857);
      color: #ecfdf5;
      font-size: calc(16px * var(--map-scale, 1));
      letter-spacing: 0.2em;
      box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .15);
    }
    .books-block {
      background: linear-gradient(180deg, #065f46, #0f766e);
      color: #ecfdf5;
      font-size: calc(15px * var(--map-scale, 1));
      letter-spacing: 0.35em;
      writing-mode: vertical-rl;
      box-shadow: inset 0 0 0 2px rgba(255, 255, 255, .14);
    }
    .shelves-block {
      background: repeating-linear-gradient(
        180deg,
        #d6d3c4 0px, #d6d3c4 10px,
        transparent 10px, transparent 16px
      );
      border: 1px dashed rgba(100, 116, 139, .5);
      color: #334155;
      font-size: calc(12px * var(--map-scale, 1));
      letter-spacing: 0.2em;
      writing-mode: vertical-rl;
      text-shadow: 0 0 4px rgba(255,255,255,.9);
    }
    .shell[data-theme="dark"] .shelves-block {
      background: repeating-linear-gradient(
        180deg,
        #334155 0px, #334155 10px,
        transparent 10px, transparent 16px
      );
      color: #e2e8f0;
      text-shadow: 0 0 4px rgba(15,23,42,.95);
    }
    .compass-block {
      flex-direction: column;
      gap: 4px;
      border: 1.5px dashed var(--border);
      background: var(--surface-2);
      color: var(--text-2);
      font-size: calc(12px * var(--map-scale, 1));
    }
    .compass-rose {
      width: calc(48px * var(--map-scale, 1));
      height: calc(48px * var(--map-scale, 1));
      border-radius: 50%;
      border: 2px solid var(--text-2);
      display: flex; align-items: center; justify-content: center;
      font-size: calc(10px * var(--map-scale, 1));
      line-height: 1.1; font-weight: 800;
    }
    .map-dir-wrap {
      display: grid;
      grid-template-columns: 18px minmax(0, 1fr) 18px;
      align-items: center;
      gap: 6px;
    }
    .map-dir-label {
      font-size: 11px; font-weight: 700; color: var(--text-2);
      text-align: center; user-select: none;
    }
    .map-dir-top { margin-bottom: 6px; }
    .map-dir-bottom { margin-top: 6px; }

    /* 6F East Vertical Columns Layout */
    .v-shelves {
      display: grid;
      grid-template-columns: repeat(20, minmax(0, 1fr));
      gap: 4px;
      margin-bottom: 14px;
      padding: 4px 2px 10px;
      border-bottom: 1px dashed var(--border);
    }
    .v-shelf {
      height: calc(64px * var(--map-scale, 1));
      min-height: 44px;
      border-radius: 3px;
      background: #d6d3c4;
      color: #475569;
      font-size: 9px;
      font-weight: 700;
      display: flex; align-items: center; justify-content: center;
      writing-mode: vertical-rl;
      letter-spacing: 0.2em;
    }
    .shell[data-theme="dark"] .v-shelf { background: #334155; color: #cbd5e1; }
    .v-floor-row {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      gap: 10px;
      align-items: center;
    }
    .v-side-tag {
      font-size: 11px; font-weight: 700; color: var(--text-2);
      writing-mode: vertical-rl; letter-spacing: 0.15em;
      padding: 6px 2px; border-radius: 6px;
      background: var(--surface-2); border: 1px solid var(--border);
    }
    .v-cols-grid {
      display: grid;
      grid-template-columns: repeat(9, minmax(0, 1fr));
      gap: 10px;
    }
    .v-col-group {
      display: flex; flex-direction: column; gap: 12px;
    }
    .v-desk {
      display: grid;
      grid-template-columns: 1fr 1fr;
      border: 1px solid rgba(15, 23, 42, .22);
      border-radius: 4px; overflow: hidden;
      background: rgba(148, 163, 184, .1);
    }
    .shell[data-theme="dark"] .v-desk { border-color: rgba(148, 163, 184, .35); }
    .v-desk-side {
      display: flex; flex-direction: column;
    }
    .v-desk-side + .v-desk-side {
      border-left: 2px solid rgba(15, 23, 42, .35);
    }
    .shell[data-theme="dark"] .v-desk-side + .v-desk-side { border-left-color: rgba(226, 232, 240, .45); }
    .v-desk .map-seat {
      border-right: none;
      border-bottom: 1px solid rgba(15, 23, 42, .18);
      height: calc(25px * var(--map-scale, 1));
      min-height: 22px;
    }
    .v-desk .map-seat:last-child { border-bottom: none; }

    .map-entrance {
      display: flex; justify-content: center;
    }
    .map-entrance.top {
      margin-bottom: 8px; padding-bottom: 6px; border-bottom: 1px solid var(--border);
    }
    .map-entrance.bottom {
      margin-top: 8px; padding-top: 6px; border-top: 1px solid var(--border);
    }
    .entrance-tag {
      padding: 2px 18px;
      border-left: 2px solid var(--text-2);
      border-right: 2px solid var(--text-2);
      font-size: 12px; font-weight: 700; color: var(--text-2);
      letter-spacing: 0.35em; padding-left: calc(18px + 0.35em);
    }
    .map-fallback-img {
      max-width: 100%; height: auto; border-radius: 8px;
      border: 1px solid var(--border); background: #fff;
    }
    .extra-seats-box {
      margin-top: 12px; padding-top: 10px;
      border-top: 1px dashed var(--border);
    }
    .extra-seats-title {
      font-size: 12px; font-weight: 700; color: var(--text-2); margin-bottom: 8px;
    }
    .extra-seats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
      gap: 4px;
    }
    .extra-seats-grid .map-seat {
      border: 1px solid rgba(15, 23, 42, .18);
      border-radius: 4px;
    }

    /* Seat Stitch Planner */
    .plan-cards { display: flex; flex-direction: column; gap: 12px; }
    .plan-card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: var(--radius); padding: 14px; box-shadow: var(--shadow);
      display: flex; flex-direction: column; gap: 10px;
    }
    .plan-head {
      display: flex; align-items: center; justify-content: space-between;
      gap: 8px; flex-wrap: wrap;
    }
    .plan-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .plan-tl-bar {
      display: flex; width: 100%; height: 14px; border-radius: 6px;
      overflow: hidden; gap: 1px; background: var(--surface-2);
    }
    .plan-tl-cell { flex: 1; height: 100%; }
    .plan-seg-0 { background: #2563eb; color: #fff; }
    .plan-seg-1 { background: #10b981; color: #fff; }
    .plan-seg-2 { background: #8b5cf6; color: #fff; }
    .plan-seg-3 { background: #f59e0b; color: #fff; }
    .plan-seg-gap {
      background: repeating-linear-gradient(135deg, #cbd5e1 0 4px, #e2e8f0 4px 8px);
    }
    .shell[data-theme="dark"] .plan-seg-gap {
      background: repeating-linear-gradient(135deg, #334155 0 4px, #1e293b 4px 8px);
    }
    .plan-steps { display: flex; flex-direction: column; gap: 6px; }
    .plan-step {
      display: flex; align-items: center; justify-content: space-between;
      gap: 8px; flex-wrap: wrap;
      padding: 8px 10px; border-radius: 10px;
      background: var(--surface-2); border: 1px solid var(--border);
    }
    .plan-step-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .plan-step-tag {
      font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 6px;
      white-space: nowrap;
    }
    .plan-step-time { font-size: 13px; font-weight: 700; }
    .plan-handoff {
      font-size: 11px; color: var(--text-2); padding-left: 12px;
      display: flex; align-items: center; gap: 6px;
    }
    .plan-gap-row {
      font-size: 12px; font-weight: 600; color: #b45309;
      background: var(--amber-soft); border: 1px dashed rgba(245, 158, 11, .5);
      border-radius: 8px; padding: 6px 10px;
    }
    .shell[data-theme="dark"] .plan-gap-row { color: #fcd34d; }
  `;

  shadow.innerHTML = `
    <style>${STYLE}</style>
    <button class="fab" id="fabBtn">${isSelectPage ? '返回超级查座' : '打开全屏查座'}</button>

    <div class="shell" id="shell" data-theme="${escapeHtml(state.theme)}">
      <header class="topbar">
        <div class="topbar-row">
          <div class="brand">
            <span class="brand-logo">延</span>
            <span class="brand-title">延大图书馆 · 超级查座</span>
            <span class="badge accent">v${SCRIPT_VERSION}</span>
            <div class="mode-switch" role="group" aria-label="数据模式">
              <button class="mode-btn active" id="modeLiveBtn">实时模式</button>
              <button class="mode-btn demo" id="modeDemoBtn">演示预览</button>
            </div>
          </div>
          <div class="top-actions">
            <input class="date-input" id="dayInput" type="date" />
            <span class="meta" id="cacheTimeBadge" style="display:none;white-space:nowrap;"></span>
            <button class="btn btn-primary" id="globalScanBtn">扫描全馆</button>
            <button class="btn btn-ghost btn-sm" id="themeBtn">${state.theme === 'dark' ? '浅色' : '深色'}</button>
            <button class="btn btn-ghost btn-sm" id="exitAppBtn">切回原版</button>
          </div>
        </div>
        <nav class="tabs">
          <button class="tab active" data-tab="overview">总览热力</button>
          <button class="tab" data-tab="map">座位图选座</button>
          <button class="tab" data-tab="seats">空位明细</button>
          <button class="tab" data-tab="plan">拼座规划</button>
          <button class="tab" data-tab="longest">最长空闲榜</button>
          <button class="tab" data-tab="tools">收藏与自检</button>
        </nav>
      </header>

      <div class="progress-strip" id="progressStrip">
        <div class="progress-inner">
          <span id="progressText">准备中...</span>
          <div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>
          <button class="btn btn-danger btn-sm" id="cancelScanBtn">取消</button>
        </div>
      </div>

      <main class="main" id="mainScroll">
        <div class="container" id="viewRoot"></div>
      </main>
    </div>

    <div class="lightbox" id="lightbox">
      <div class="lightbox-card">
        <div class="lightbox-head">
          <strong id="lightboxTitle">座位平面图</strong>
          <div style="display:flex;gap:8px;align-items:center;">
            <a class="btn btn-ghost btn-sm" id="lightboxOpenRaw" href="#" target="_blank" rel="noopener">新窗口打开原图</a>
            <button class="btn btn-ghost btn-sm" id="lightboxClose">关闭</button>
          </div>
        </div>
        <div class="lightbox-body">
          <img id="lightboxImg" alt="阅览室座位平面图" />
        </div>
      </div>
    </div>
  `;

  const $ = (sel) => shadow.querySelector(sel);
  const fabBtn = $('#fabBtn');
  const shell = $('#shell');
  const viewRoot = $('#viewRoot');
  const dayInput = $('#dayInput');
  const progressStrip = $('#progressStrip');
  const progressFill = $('#progressFill');
  const progressText = $('#progressText');
  const cacheTimeBadge = $('#cacheTimeBadge');
  const globalScanBtn = $('#globalScanBtn');
  const modeLiveBtn = $('#modeLiveBtn');
  const modeDemoBtn = $('#modeDemoBtn');
  const themeBtn = $('#themeBtn');
  const lightbox = $('#lightbox');

  dayInput.value = state.day;

  updateProgress = function (done, total, label) {
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    progressFill.style.width = `${pct}%`;
    progressText.textContent = `${done}/${total} · ${label}`;
  };

  function setAppOpen(isOpen) {
    if (isOpen && !state.open) {
      state.prevOverflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = 'hidden';
    } else if (!isOpen && state.open) {
      document.documentElement.style.overflow = state.prevOverflow || '';
    }
    state.open = isOpen;
    shell.classList.toggle('open', isOpen);
    fabBtn.style.display = isOpen ? 'none' : 'inline-flex';
    if (isOpen) {
      loadRoomsIfNeededAndRender();
    }
  }

  function updateCacheBadge() {
    if (!state.demoMode && state.lastScanAt > 0 && state.hasScannedDay[state.day]) {
      const hhmm = formatClockHHMM(state.lastScanAt);
      cacheTimeBadge.textContent = hhmm ? `缓存 ${hhmm}` : '已缓存';
      cacheTimeBadge.style.display = 'inline';
      globalScanBtn.textContent = '刷新全馆';
    } else {
      cacheTimeBadge.style.display = 'none';
      globalScanBtn.textContent = '扫描全馆';
    }
  }

  function setDemoMode(enabled) {
    state.demoMode = enabled;
    modeLiveBtn.classList.toggle('active', !enabled);
    modeDemoBtn.classList.toggle('active', enabled);
    state.selectedSeatKey = '';
    state.roomFilterId = '';
    state.lastError = '';
    updateCacheBadge();
    if (enabled) {
      ensureDemoLoaded();
      state.lastWarnings = [];
      renderCurrentView();
    } else {
      loadRoomsIfNeededAndRender();
    }
  }

  function renderTimelineHtml(room, busy, queryStart = null, queryEnd = null) {
    const step = 30;
    const mergedBusy = mergeIntervals(busy, room.openStart, room.openEnd);
    const mergedPause = mergeIntervals(room.pauseIntervals, room.openStart, room.openEnd);
    const cells = [];
    for (let s = room.openStart; s < room.openEnd; s += step) {
      const e = Math.min(s + step, room.openEnd);
      let cls = 'free';
      if (mergedPause.some((iv) => iv.startMin < e && iv.endMin > s)) cls = 'pause';
      else if (mergedBusy.some((iv) => iv.startMin < e && iv.endMin > s)) cls = 'busy';
      const inQuery =
        queryStart !== null && queryEnd !== null && s >= queryStart && e <= queryEnd ? ' query' : '';
      cells.push(
        `<div class="tl-cell ${cls}${inQuery}" title="${formatHHMM(s)}-${formatHHMM(e)} ${
          cls === 'free' ? '空闲' : cls === 'busy' ? '已占' : '暂停'
        }"></div>`
      );
    }
    const ticks = [];
    for (let h = Math.ceil(room.openStart / 120) * 2; h <= Math.floor(room.openEnd / 60); h += 2) {
      ticks.push(`<span>${String(h).padStart(2, '0')}</span>`);
    }
    return `
      <div>
        <div class="tl-bar">${cells.join('')}</div>
        <div class="tl-ticks">${ticks.join('')}</div>
      </div>
    `;
  }

  function buildTimeOptionsHtml(startStr, endStr, selectedValue, extras = []) {
    const start = parseHHMM(startStr);
    const end = parseHHMM(endStr);
    const out = [];
    for (const ex of extras) {
      const sel = ex.value === selectedValue ? ' selected' : '';
      out.push(`<option value="${escapeHtml(ex.value)}"${sel}>${escapeHtml(ex.label)}</option>`);
    }
    for (let t = start; t <= end; t += 30) {
      const val = formatHHMM(t);
      const sel = val === selectedValue ? ' selected' : '';
      out.push(`<option value="${val}"${sel}>${val}</option>`);
    }
    return out.join('');
  }

  function legendHtml() {
    return `<span class="legend">
      <span><i class="dot free"></i>空闲</span>
      <span><i class="dot busy"></i>已占</span>
      <span><i class="dot pause"></i>暂停</span>
    </span>`;
  }

  function noticesHtml() {
    const parts = [];
    if (state.demoMode) {
      parts.push(`
        <div class="banner demo">
          <span>当前为<strong>演示预览模式</strong>（使用模拟占座数据体验全屏效果），切回「实时模式」即可查询你的真实馆内数据。</span>
          <button class="btn btn-ghost btn-sm" id="switchToLiveInline">切回实时</button>
        </div>
      `);
    }
    if (state.lastError) {
      if (isAuthErrorMessage(state.lastError)) {
        parts.push(`
          <div class="banner err">
            <span>${escapeHtml(state.lastError)}（学习通网页版无显眼入口，登录后会自动跳回，或收藏直达链接再次打开）</span>
            <div style="display:flex;gap:6px;flex-wrap:wrap;flex-shrink:0;">
              <a class="btn btn-primary btn-sm" href="${escapeHtml(buildChaoxingLoginUrl(window.location.href || APP_ENTRY_URL))}">去学习通登录 →</a>
              <button class="btn btn-ghost btn-sm" id="switchToDemoOnErr">先看演示预览</button>
            </div>
          </div>
        `);
      } else {
        parts.push(`<div class="banner err"><span>${escapeHtml(state.lastError)}</span></div>`);
      }
    }
    if (!state.demoMode && state.lastWarnings.length > 0) {
      parts.push(
        `<div class="banner warn"><span>${state.lastWarnings.slice(0, 3).map(escapeHtml).join('<br/>')}${
          state.lastWarnings.length > 3 ? `<br/>... 另有 ${state.lastWarnings.length - 3} 条提示` : ''
        }</span></div>`
      );
    }
    return parts.join('');
  }

  function bindCommonNotices() {
    const btn = viewRoot.querySelector('#switchToLiveInline');
    if (btn) btn.addEventListener('click', () => setDemoMode(false));
    const demoErrBtn = viewRoot.querySelector('#switchToDemoOnErr');
    if (demoErrBtn) demoErrBtn.addEventListener('click', () => setDemoMode(true));
  }

  function openPlanLightbox(room) {
    if (!room.planUrl) return;
    $('#lightboxTitle').textContent = `${room.fullName} · 平面图`;
    $('#lightboxImg').src = room.planUrl;
    $('#lightboxOpenRaw').href = room.planUrl;
    lightbox.classList.add('open');
  }

  function bindFavButtons(container) {
    container.querySelectorAll('.fav-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const key = btn.getAttribute('data-fav');
        if (!key) return;
        if (state.favorites.has(key)) {
          state.favorites.delete(key);
          btn.classList.remove('on');
          btn.textContent = '☆';
        } else {
          state.favorites.add(key);
          btn.classList.add('on');
          btn.textContent = '★';
        }
        saveFavorites(state.favorites);
        if (state.tab === 'tools') renderCurrentView();
      });
    });
  }

  function roundUpNowToHalfHour() {
    const now = new Date();
    const total = now.getHours() * 60 + now.getMinutes();
    const rounded = Math.ceil(total / 30) * 30;
    return Math.min(Math.max(rounded, parseHHMM('08:00')), parseHHMM('21:30'));
  }

  function getValidatedQueryRange() {
    let s = parseHHMM('09:00');
    let e = parseHHMM('12:00');
    try {
      s = parseHHMM(state.queryFrom);
      e = parseHHMM(state.queryTo);
    } catch (_err) {
      // fallback
    }
    if (e <= s) {
      e = Math.min(s + 180, 1350);
    }
    return { startMin: s, endMin: e };
  }

  // ---------------------------------------------------------------------------
  // 各视图渲染
  // ---------------------------------------------------------------------------

  function renderOverview() {
    const allRooms = getActiveRooms();
    const { startMin, endMin } = getValidatedQueryRange();
    const buildings = Array.from(new Set(allRooms.map((r) => r.building).filter(Boolean)));
    const floors = Array.from(new Set(allRooms.map((r) => r.floor).filter(Boolean)));
    const filteredRooms = filterRooms(allRooms, {
      building: state.building,
      floor: state.floor,
      keyword: state.keyword,
    });

    let totalSeats = 0;
    let scannedRoomCount = 0;
    let totalFree = 0;
    let globalLongestMin = 0;
    const summaries = [];

    for (const room of filteredRooms) {
      const occ = getActiveOccupancyMap(room.id);
      if (occ !== null) {
        scannedRoomCount += 1;
        const avails = buildRoomAvailability(room, occ, null, getActiveDisabledSeats(room.id));
        const sum = buildRoomSummary(room, avails, startMin, endMin);
        totalSeats += sum.totalSeats;
        totalFree += sum.freeCount;
        if (sum.longestFreeMin > globalLongestMin) globalLongestMin = sum.longestFreeMin;
        summaries.push({ room, scanned: true, sum });
      } else {
        totalSeats += room.capacity;
        summaries.push({ room, scanned: false, sum: null });
      }
    }

    const overallRate = scannedRoomCount > 0 && totalSeats > 0 ? Math.round((totalFree / totalSeats) * 100) : null;

    const presets = [
      { id: 'am', label: '上午 08:30-12:00', from: '08:30', to: '12:00' },
      { id: 'pm', label: '下午 14:00-18:00', from: '14:00', to: '18:00' },
      { id: 'ev', label: '晚上 18:30-22:30', from: '18:30', to: '22:30' },
      { id: 'next3', label: '接下来 3h', from: '__NEXT3__', to: '__NEXT3__' },
    ];

    const roomCardsHtml = summaries.length
      ? summaries
          .map(({ room, scanned, sum }) => {
            const hours = `${formatHHMM(room.openStart)}-${formatHHMM(room.openEnd)}`;
            let level = 'accent';
            let statusHtml = `<div class="meta">尚未扫描该区实时占座 · 开放 ${hours}</div>`;
            if (scanned && sum) {
              level = sum.freeRate >= 50 ? 'free' : sum.freeRate >= 20 ? 'amber' : 'busy';
              statusHtml = `
                <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
                  <span>${
                    sum.disabledCount > 0
                      ? `全程空位 <strong>${sum.freeCount}</strong> / ${sum.bookableSeats} 可约（${sum.disabledCount} 禁约）`
                      : `全程空位 <strong>${sum.freeCount}</strong> / ${sum.totalSeats} 座`
                  }</span>
                  <span class="badge ${level}">${sum.freeRate}% 空闲</span>
                </div>
                <div class="heat-track"><div class="heat-fill ${level}" style="width:${sum.freeRate}%"></div></div>
                <div class="meta">最长连续空闲 ${formatDuration(sum.longestFreeMin)} · 开放 ${hours}</div>
              `;
            }
            const hasVecMap = Boolean(resolveRoomFloorPlan(room));
            const planBtn = room.planUrl
              ? `<button class="btn btn-ghost btn-sm" data-plan="${room.id}">平面图</button>`
              : '';
            return `
              <div class="room-card">
                <div class="room-head">
                  <div>
                    <div class="room-badges">
                      ${room.building ? `<span class="badge">${escapeHtml(room.building)}</span>` : ''}
                      ${room.floor ? `<span class="badge accent">${escapeHtml(room.floor)}</span>` : ''}
                      ${hasVecMap ? '<span class="badge free">1:1 矢量图</span>' : ''}
                      <span class="badge">ID ${room.id}</span>
                    </div>
                    <div class="room-name">${escapeHtml(room.name || room.fullName)}</div>
                  </div>
                </div>
                ${statusHtml}
                <div class="room-actions">
                  ${
                    hasVecMap
                      ? `<button class="btn btn-primary btn-sm" data-open-map="${room.id}">点图选座</button>`
                      : `<button class="btn btn-ghost btn-sm" data-open-map="${room.id}">座位图</button>`
                  }
                  <button class="btn btn-ghost btn-sm" data-goto-room="${room.id}">看空座</button>
                  ${planBtn}
                  <a class="btn btn-ghost btn-sm" href="${escapeHtml(room.selectUrl(state.day))}" target="_blank" rel="noopener">原页 →</a>
                </div>
              </div>
            `;
          })
          .join('')
      : `<div class="empty">${state.demoMode ? '无匹配阅览室' : '尚未加载到阅览室，点顶部「扫描全馆」或切到「演示预览」体验。'}</div>`;

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="panel-title">
          <span>快速查空座条件</span>
          <span class="meta">当前查询时段：${formatHHMM(startMin)} - ${formatHHMM(endMin)}</span>
        </div>
        <div class="query-grid">
          <div class="field">
            <label>开始时间</label>
            <select id="ovFrom">${buildTimeOptionsHtml('08:00', '22:00', state.queryFrom)}</select>
          </div>
          <div class="field">
            <label>结束时间</label>
            <select id="ovTo">${buildTimeOptionsHtml('08:30', '22:30', state.queryTo)}</select>
          </div>
          <div class="field">
            <label>场馆</label>
            <select id="ovBuilding">
              <option value="">全部场馆</option>
              ${buildings
                .map(
                  (b) =>
                    `<option value="${escapeHtml(b)}"${b === state.building ? ' selected' : ''}>${escapeHtml(b)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>楼层</label>
            <select id="ovFloor">
              <option value="">全部楼层</option>
              ${floors
                .map(
                  (f) =>
                    `<option value="${escapeHtml(f)}"${f === state.floor ? ' selected' : ''}>${escapeHtml(f)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>区域关键词</label>
            <input id="ovKeyword" type="text" value="${escapeHtml(state.keyword)}" placeholder="如 研习 / 智慧" />
          </div>
          <button class="btn btn-primary" id="ovGoBtn" style="height:35px;">立即查空座</button>
        </div>
        <div class="preset-row">
          <span class="meta">快捷时段：</span>
          ${presets
            .map((p) => {
              const active = state.queryFrom === p.from && state.queryTo === p.to ? ' active' : '';
              return `<button class="chip-btn${active}" data-preset-from="${p.from}" data-preset-to="${p.to}">${p.label}</button>`;
            })
            .join('')}
        </div>
      </section>

      <section class="kpi-grid">
        <div class="kpi">
          <div class="kpi-label">开放自习区域</div>
          <div class="kpi-val">${filteredRooms.length}</div>
          <div class="kpi-sub">已扫描 ${scannedRoomCount} / ${filteredRooms.length} 区</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">覆盖座位数</div>
          <div class="kpi-val">${totalSeats}</div>
          <div class="kpi-sub">${escapeHtml(state.day)}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">该时段全程空位</div>
          <div class="kpi-val free">${scannedRoomCount > 0 ? totalFree : '--'}</div>
          <div class="kpi-sub">${overallRate !== null ? `空位率 ${overallRate}%` : '点「扫描全馆」获取'}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">最长连续空闲</div>
          <div class="kpi-val accent">${scannedRoomCount > 0 ? formatDuration(globalLongestMin) : '--'}</div>
          <div class="kpi-sub">${state.demoMode ? '演示数据' : '每日 07:45 开放预约'}</div>
        </div>
      </section>

      <section>
        <div class="panel-title">
          <span>各区域空位热力总览（${filteredRooms.length}）</span>
          ${
            !state.demoMode && scannedRoomCount === 0
              ? '<span class="meta">今晚可先查看全部 16 区开放信息与直达链接，或切右上角「演示预览」体验热力图</span>'
              : ''
          }
        </div>
        <div class="room-grid">${roomCardsHtml}</div>
      </section>
    `;

    bindCommonNotices();
    $('#ovFrom').addEventListener('change', (e) => {
      state.queryFrom = e.target.value;
      saveUiState();
      renderOverview();
    });
    $('#ovTo').addEventListener('change', (e) => {
      state.queryTo = e.target.value;
      saveUiState();
      renderOverview();
    });
    $('#ovBuilding').addEventListener('change', (e) => {
      state.building = e.target.value;
      saveUiState();
      renderOverview();
    });
    $('#ovFloor').addEventListener('change', (e) => {
      state.floor = e.target.value;
      saveUiState();
      renderOverview();
    });
    $('#ovKeyword').addEventListener('input', (e) => {
      state.keyword = e.target.value;
      saveUiState();
    });
    $('#ovGoBtn').addEventListener('click', async () => {
      state.keyword = $('#ovKeyword').value;
      state.roomFilterId = '';
      saveUiState();
      if (getActiveRooms().length === 0 || (!state.demoMode && !state.hasScannedDay[state.day])) {
        await triggerScan(false);
      }
      switchTab('seats');
    });
    viewRoot.querySelectorAll('[data-preset-from]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pf = btn.getAttribute('data-preset-from');
        const pt = btn.getAttribute('data-preset-to');
        if (pf === '__NEXT3__') {
          const s = roundUpNowToHalfHour();
          const e = Math.min(s + 180, parseHHMM('22:30'));
          state.queryFrom = formatHHMM(s);
          state.queryTo = formatHHMM(Math.max(e, s + 30));
        } else {
          state.queryFrom = pf;
          state.queryTo = pt;
        }
        saveUiState();
        renderOverview();
      });
    });
    viewRoot.querySelectorAll('[data-open-map]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.mapRoomId = btn.getAttribute('data-open-map') || '4908';
        state.mapSelectedSeat = '';
        saveUiState();
        switchTab('map');
      });
    });
    viewRoot.querySelectorAll('[data-goto-room]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        state.roomFilterId = btn.getAttribute('data-goto-room') || '';
        saveUiState();
        if (!state.demoMode && !isRoomScanned(Number(state.roomFilterId))) {
          const target = getActiveRooms().filter((r) => String(r.id) === state.roomFilterId);
          if (target.length) await runScanWithUi(target, false);
        }
        switchTab('seats');
      });
    });
    viewRoot.querySelectorAll('[data-plan]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rid = Number(btn.getAttribute('data-plan'));
        const room = allRooms.find((r) => r.id === rid);
        if (room) openPlanLightbox(room);
      });
    });
  }

  function captureInputFocus(inputId) {
    const active = shadow.activeElement;
    if (active && active.id === inputId) {
      return {
        id: inputId,
        start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
        end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null,
      };
    }
    return null;
  }

  function restoreInputFocus(saved) {
    if (!saved) return;
    const el = shadow.querySelector(`#${saved.id}`);
    if (!el || typeof el.focus !== 'function') return;
    el.focus();
    if (saved.start !== null && saved.end !== null && typeof el.setSelectionRange === 'function') {
      try {
        el.setSelectionRange(saved.start, saved.end);
      } catch (_err) {
        // ignore
      }
    }
  }

  function renderSeatsView() {
    const savedFocus = captureInputFocus('sSeatSearch');
    const allRooms = getActiveRooms();
    const { startMin, endMin } = getValidatedQueryRange();
    const rooms = state.roomFilterId
      ? filterRooms(allRooms, { roomId: state.roomFilterId })
      : filterRooms(allRooms, {
          building: state.building,
          floor: state.floor,
          keyword: state.keyword,
        });

    const matches = [];
    const scannedRoomAvailsList = [];
    let scannedRooms = 0;
    let totalSeats = 0;
    const seatSearchKw = state.seatSearch.trim().replace(/^0+/, '');
    const statusMode = state.seatStatusFilter || 'free';

    for (const room of rooms) {
      const occ = getActiveOccupancyMap(room.id);
      if (occ === null) continue;
      scannedRooms += 1;
      const avails = buildRoomAvailability(room, occ, null, getActiveDisabledSeats(room.id));
      scannedRoomAvailsList.push(avails);
      totalSeats += avails.length;
      for (const item of avails) {
        const favKey = `${room.id}:${item.seatNum}`;
        if (state.favOnly && !state.favorites.has(favKey)) continue;
        if (state.seatSearch.trim()) {
          const sNorm = item.seatNum.replace(/^0+/, '');
          if (!item.seatNum.includes(state.seatSearch.trim()) && (!seatSearchKw || !sNorm.includes(seatSearchKw))) {
            continue;
          }
        }
        const status = classifySeatStatus(item, startMin, endMin);
        const cov = coveringFreeInterval(item.free, startMin, endMin);
        if (statusMode === 'free' && !cov) continue;
        if (statusMode === 'busy' && cov) continue;
        const durMin = cov
          ? cov.endMin - cov.startMin
          : (item.longestFree ? item.longestFree.durationMin : 0);
        matches.push({ item, status, cov, durMin, favKey });
      }
    }

    if (state.sortBy === 'seat') {
      matches.sort((a, b) => a.item.room.id - b.item.room.id || a.item.seatNum.localeCompare(b.item.seatNum));
    } else {
      matches.sort(
        (a, b) =>
          b.durMin - a.durMin ||
          a.item.room.id - b.item.room.id ||
          a.item.seatNum.localeCompare(b.item.seatNum)
      );
    }

    const modeLabel =
      statusMode === 'all' ? '个座位' : statusMode === 'busy' ? '个部分/已占座位' : '个全程空位';
    const formatSeatStatusBadge = ({ status, cov, durMin }) => {
      if (status === 'disabled') {
        return `<span class="badge disabled">系统不可预约（停用/保留）</span>`;
      }
      if (cov) {
        return `<span class="badge free">覆盖 ${escapeHtml(formatRange(cov))} · ${formatDuration(durMin)}</span>`;
      }
      if (status === 'partial') {
        return `<span class="badge amber">该时段冲突 · 最长 ${formatDuration(durMin)}</span>`;
      }
      return `<span class="badge busy">全天已占满</span>`;
    };

    let contentHtml = '';
    let autoPlans = [];
    if (scannedRooms === 0) {
      contentHtml = `<div class="empty">还没有扫描座位数据，请点下方按钮或顶部「扫描全馆」。<br/><br/><button class="btn btn-primary" id="seatsScanNowBtn">立即扫描</button></div>`;
    } else if (matches.length === 0) {
      if (statusMode === 'free' && !state.seatSearch.trim() && !state.favOnly) {
        const planRes = planSeatSchedules(scannedRoomAvailsList, startMin, endMin, {
          maxSwitches: state.planMaxSwitches,
          minSegmentMin: state.planMinSegMin,
          scopeMode: state.planScopeMode,
          maxPlans: 3,
          favorites: state.favorites,
        });
        autoPlans = planRes.plans;
      }
      if (autoPlans.length > 0) {
        contentHtml = `
          <div class="banner info">
            <span>在 ${formatHHMM(startMin)}-${formatHHMM(endMin)} 内没有全程空座，已自动为您拼出 <strong>${autoPlans.length}</strong> 个换座方案</span>
            <button class="btn btn-primary btn-sm" id="gotoPlanTabBtn">自定义拼座参数 →</button>
          </div>
          ${renderPlanCardsHtml(autoPlans, startMin, endMin)}
        `;
      } else {
        contentHtml = `<div class="empty">在 ${formatHHMM(startMin)}-${formatHHMM(endMin)} 内没有符合筛选条件的座位。${
          statusMode === 'free'
            ? `<br/><br/><button class="btn btn-ghost btn-sm" id="gotoPlanTabBtn">前往拼座规划尝试放宽条件 →</button>`
            : ''
        }</div>`;
      }
    } else if (state.viewMode === 'cards') {
      const shown = matches.slice(0, 80);
      contentHtml = `
        <div class="banner info">
          <span>扫描 ${scannedRooms} 区 / ${totalSeats} 座，命中 <strong>${matches.length}</strong> ${modeLabel}${
        matches.length > 80 ? '（展示前 80 条，可切紧凑网格查看全部）' : ''
      }</span>
          ${legendHtml()}
        </div>
        <div class="seat-cards">
          ${shown
            .map((entry) => {
              const { item, favKey } = entry;
              const isFav = state.favorites.has(favKey);
              return `
                <div class="seat-card">
                  <div class="seat-top">
                    <div class="seat-left">
                      <button class="fav-btn${isFav ? ' on' : ''}" data-fav="${escapeHtml(favKey)}" title="收藏">${
                isFav ? '★' : '☆'
              }</button>
                      <span class="seat-num">${escapeHtml(item.seatNum)}号</span>
                      <strong>${escapeHtml(item.room.fullName)}</strong>
                      ${formatSeatStatusBadge(entry)}
                    </div>
                    <a class="btn btn-primary btn-sm" href="${escapeHtml(item.room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座 →</a>
                  </div>
                  ${renderTimelineHtml(item.room, item.busy, startMin, endMin)}
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    } else {
      // 紧凑座位网格模式
      const byRoom = new Map();
      for (const m of matches) {
        if (!byRoom.has(m.item.room.id)) byRoom.set(m.item.room.id, []);
        byRoom.get(m.item.room.id).push(m);
      }
      const groups = [];
      for (const [, items] of byRoom.entries()) {
        const room = items[0].item.room;
        const selectedMatch = items.find((m) => m.favKey === state.selectedSeatKey);
        const drawerHtml = selectedMatch
          ? (() => {
              const { item, favKey } = selectedMatch;
              const isFav = state.favorites.has(favKey);
              const busyTxt = item.disabled
                ? '该座位在超星后台设为不可预约（isReserve=0）'
                : item.busy.map(formatRange).join(', ') || '全天无人预约';
              const freeTxt = item.disabled ? '不可约' : item.free.map(formatRange).join(', ') || '无';
              return `
                <div class="detail-drawer">
                  <div class="seat-top">
                    <div class="seat-left">
                      <button class="fav-btn${isFav ? ' on' : ''}" data-fav="${escapeHtml(favKey)}">${
                isFav ? '★' : '☆'
              }</button>
                      <span class="seat-num">${escapeHtml(item.seatNum)}号</span>
                      <strong>${escapeHtml(room.fullName)}</strong>
                      ${formatSeatStatusBadge(selectedMatch)}
                    </div>
                    <a class="btn btn-primary btn-sm" href="${escapeHtml(room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座 →</a>
                  </div>
                  ${renderTimelineHtml(room, item.busy, startMin, endMin)}
                  <div class="meta">已占：${escapeHtml(busyTxt)} ｜ 空闲：${escapeHtml(freeTxt)}</div>
                </div>
              `;
            })()
          : '';
        groups.push(`
          <div class="panel grid-group">
            <div class="grid-group-head">
              <div><strong>${escapeHtml(room.fullName)}</strong> <span class="badge accent">${items.length} ${modeLabel}</span></div>
              <a class="btn btn-ghost btn-sm" href="${escapeHtml(room.selectUrl(state.day))}" target="_blank" rel="noopener">打开该区 →</a>
            </div>
            <div class="seat-chip-grid">
              ${items
                .map(({ item, status, cov, durMin, favKey }) => {
                  const tier =
                    status === 'disabled'
                      ? 'disabled'
                      : !cov
                        ? (status === 'full' ? 'full' : 'partial')
                        : (durMin >= 480 ? 'high' : durMin >= 240 ? 'mid' : 'low');
                  const durLabel =
                    status === 'disabled'
                      ? '不可约'
                      : !cov
                        ? (status === 'full' ? '已满' : `冲突·${formatDuration(durMin)}`)
                        : formatDuration(durMin);
                  const sel = favKey === state.selectedSeatKey ? ' selected' : '';
                  const star = state.favorites.has(favKey) ? '★ ' : '';
                  return `<button class="seat-chip ${tier}${sel}" data-pick-seat="${escapeHtml(favKey)}">
                    <span class="num">${star}${escapeHtml(item.seatNum)}</span>
                    <span class="dur">${durLabel}</span>
                  </button>`;
                })
                .join('')}
            </div>
            ${drawerHtml}
          </div>
        `);
      }
      contentHtml = `
        <div class="banner info">
          <span>命中 <strong>${matches.length}</strong> ${modeLabel} · 点击任意座位编号展开当天时间轴明细</span>
          ${legendHtml()}
        </div>
        ${groups.join('')}
      `;
    }

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="query-grid">
          <div class="field">
            <label>阅览室</label>
            <select id="sRoom">
              <option value="">全部阅览室</option>
              ${allRooms
                .map(
                  (r) =>
                    `<option value="${r.id}"${String(r.id) === String(state.roomFilterId) ? ' selected' : ''}>${escapeHtml(r.fullName)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>开始时间</label>
            <select id="sFrom">${buildTimeOptionsHtml('08:00', '22:00', state.queryFrom)}</select>
          </div>
          <div class="field">
            <label>结束时间</label>
            <select id="sTo">${buildTimeOptionsHtml('08:30', '22:30', state.queryTo)}</select>
          </div>
          <div class="field">
            <label>座位状态</label>
            <select id="sStatusFilter">
              <option value="free"${statusMode === 'free' ? ' selected' : ''}>仅全程空闲</option>
              <option value="all"${statusMode === 'all' ? ' selected' : ''}>全部座位</option>
              <option value="busy"${statusMode === 'busy' ? ' selected' : ''}>仅部分/已占</option>
            </select>
          </div>
          <div class="field">
            <label>座位号筛选</label>
            <input id="sSeatSearch" type="text" value="${escapeHtml(state.seatSearch)}" placeholder="如 034" />
          </div>
          <div class="field">
            <label>排序方式</label>
            <select id="sSort">
              <option value="longest"${state.sortBy === 'longest' ? ' selected' : ''}>连续空闲最长</option>
              <option value="seat"${state.sortBy === 'seat' ? ' selected' : ''}>座位号升序</option>
            </select>
          </div>
        </div>
        <div class="preset-row" style="justify-content:space-between;">
          <label class="check-inline">
            <input type="checkbox" id="sFavOnly"${state.favOnly ? ' checked' : ''} />
            <span>只看我的收藏座位</span>
          </label>
          <div class="seg-toggle">
            <button class="seg-btn${state.viewMode === 'cards' ? ' active' : ''}" data-vmode="cards">时间轴卡片</button>
            <button class="seg-btn${state.viewMode === 'grid' ? ' active' : ''}" data-vmode="grid">紧凑座位网格</button>
          </div>
        </div>
      </section>
      ${contentHtml}
    `;

    bindCommonNotices();
    bindFavButtons(viewRoot);
    const scanBtn = viewRoot.querySelector('#seatsScanNowBtn');
    if (scanBtn) scanBtn.addEventListener('click', () => triggerScan(false));
    const gotoPlanBtn = viewRoot.querySelector('#gotoPlanTabBtn');
    if (gotoPlanBtn) gotoPlanBtn.addEventListener('click', () => switchTab('plan'));
    if (autoPlans.length > 0) bindPlanCopyButtons(autoPlans, startMin, endMin);
    $('#sRoom').addEventListener('change', (e) => {
      state.roomFilterId = e.target.value;
      saveUiState();
      renderSeatsView();
    });
    $('#sFrom').addEventListener('change', (e) => {
      state.queryFrom = e.target.value;
      saveUiState();
      renderSeatsView();
    });
    $('#sTo').addEventListener('change', (e) => {
      state.queryTo = e.target.value;
      saveUiState();
      renderSeatsView();
    });
    $('#sStatusFilter').addEventListener('change', (e) => {
      state.seatStatusFilter = e.target.value;
      saveUiState();
      renderSeatsView();
    });
    $('#sSeatSearch').addEventListener('input', (e) => {
      state.seatSearch = e.target.value;
      renderSeatsView();
    });
    $('#sSort').addEventListener('change', (e) => {
      state.sortBy = e.target.value;
      saveUiState();
      renderSeatsView();
    });
    $('#sFavOnly').addEventListener('change', (e) => {
      state.favOnly = e.target.checked;
      saveUiState();
      renderSeatsView();
    });
    viewRoot.querySelectorAll('[data-vmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.viewMode = btn.getAttribute('data-vmode');
        saveUiState();
        renderSeatsView();
      });
    });
    viewRoot.querySelectorAll('[data-pick-seat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-pick-seat');
        state.selectedSeatKey = state.selectedSeatKey === key ? '' : key;
        renderSeatsView();
      });
    });
    restoreInputFocus(savedFocus);
  }

  function renderPlanTimelineHtml(plan, queryStart, queryEnd) {
    const step = 30;
    const cells = [];
    for (let s = queryStart; s < queryEnd; s += step) {
      const e = Math.min(s + step, queryEnd);
      const segIdx = plan.segments.findIndex((seg) => seg.startMin <= s && seg.endMin >= e);
      if (segIdx >= 0) {
        const seg = plan.segments[segIdx];
        const cls = `plan-seg-${segIdx % 4}`;
        cells.push(
          `<div class="plan-tl-cell ${cls}" title="${escapeHtml(
            `${formatHHMM(s)}-${formatHHMM(e)} · 段${segIdx + 1} ${seg.room.fullName} ${seg.seatNum}号`
          )}"></div>`
        );
      } else {
        cells.push(`<div class="plan-tl-cell plan-seg-gap" title="${formatHHMM(s)}-${formatHHMM(e)} 暂无可约空座"></div>`);
      }
    }
    const ticks = [];
    const spanHours = (queryEnd - queryStart) / 60;
    const tickStepMin = spanHours <= 6 ? 60 : 120;
    for (let t = queryStart; t <= queryEnd; t += tickStepMin) {
      ticks.push(`<span>${formatHHMM(t)}</span>`);
    }
    if (ticks.length > 0 && ticks[ticks.length - 1] !== `<span>${formatHHMM(queryEnd)}</span>`) {
      if ((queryEnd - queryStart) % tickStepMin !== 0) {
        ticks.push(`<span>${formatHHMM(queryEnd)}</span>`);
      }
    }
    return `
      <div>
        <div class="plan-tl-bar">${cells.join('')}</div>
        <div class="tl-ticks">${ticks.join('')}</div>
      </div>
    `;
  }

  function renderPlanCardsHtml(plans, queryStart, queryEnd) {
    const levelMeta = {
      same_room: { text: '同阅览室', cls: 'free' },
      same_floor: { text: '同楼层', cls: 'accent' },
      same_building: { text: '同场馆', cls: '' },
      cross_building: { text: '跨场馆', cls: 'amber' },
    };
    return `
      <div class="plan-cards">
        ${plans
          .map((plan, pIdx) => {
            const lm = levelMeta[plan.transferLevel] || { text: '', cls: '' };
            const covBadge = plan.isFullCoverage
              ? `<span class="badge free">全程无缝覆盖</span>`
              : `<span class="badge amber">覆盖 ${plan.coverageRate}%（有空档）</span>`;
            const steps = [];
            let cursor = queryStart;
            plan.segments.forEach((seg, sIdx) => {
              if (seg.startMin > cursor) {
                steps.push(
                  `<div class="plan-gap-row">⚠ ${formatHHMM(cursor)}-${formatHHMM(seg.startMin)}（${formatDuration(
                    seg.startMin - cursor
                  )}）暂无可约空座</div>`
                );
              }
              const favKey = `${seg.room.id}:${seg.seatNum}`;
              const isFav = state.favorites.has(favKey);
              const ivHint = seg.freeInterval ? `（该座空闲 ${formatRange(seg.freeInterval)}）` : '';
              steps.push(`
                <div class="plan-step">
                  <div class="plan-step-left">
                    <span class="plan-step-tag plan-seg-${sIdx % 4}">段 ${sIdx + 1}</span>
                    <span class="plan-step-time">${formatHHMM(seg.startMin)}-${formatHHMM(seg.endMin)}</span>
                    <span class="meta">(${formatDuration(seg.durationMin)})</span>
                    <strong>${escapeHtml(seg.room.fullName)}</strong>
                    <span class="seat-num">${isFav ? '★ ' : ''}${escapeHtml(seg.seatNum)}号</span>
                    <span class="meta">${escapeHtml(ivHint)}</span>
                  </div>
                  <a class="btn btn-primary btn-sm" href="${escapeHtml(seg.room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座 →</a>
                </div>
              `);
              if (sIdx < plan.segments.length - 1 && seg.endMin === plan.segments[sIdx + 1].startMin) {
                const bufTxt =
                  seg.overlapWithNextMin > 0
                    ? `有 ${seg.overlapWithNextMin} 分钟重叠缓冲，可从容换座`
                    : '紧邻衔接，请提前收拾';
                steps.push(`<div class="plan-handoff">⇄ ${formatHHMM(seg.endMin)} 换座 · ${bufTxt}</div>`);
              }
              cursor = seg.endMin;
            });
            if (cursor < queryEnd) {
              steps.push(
                `<div class="plan-gap-row">⚠ ${formatHHMM(cursor)}-${formatHHMM(queryEnd)}（${formatDuration(
                  queryEnd - cursor
                )}）暂无可约空座</div>`
              );
            }
            return `
              <div class="plan-card">
                <div class="plan-head">
                  <div class="plan-badges">
                    <span class="badge accent">#${pIdx + 1}</span>
                    ${covBadge}
                    <span class="badge">换座 ${plan.switches} 次</span>
                    ${lm.text ? `<span class="badge ${lm.cls}">${lm.text}</span>` : ''}
                  </div>
                  <button class="btn btn-ghost btn-sm" data-copy-plan="${pIdx}">复制行程</button>
                </div>
                ${renderPlanTimelineHtml(plan, queryStart, queryEnd)}
                <div class="plan-steps">${steps.join('')}</div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  function bindPlanCopyButtons(plans, queryStart, queryEnd) {
    viewRoot.querySelectorAll('[data-copy-plan]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-copy-plan'));
        const plan = plans[idx];
        if (!plan) return;
        copyText(formatPlanSummaryText(plan, state.day, queryStart, queryEnd), btn, '复制行程');
      });
    });
  }

  function renderPlanView() {
    const allRooms = getActiveRooms();
    const { startMin, endMin } = getValidatedQueryRange();
    const buildings = Array.from(new Set(allRooms.map((r) => r.building).filter(Boolean)));
    const floors = Array.from(new Set(allRooms.map((r) => r.floor).filter(Boolean)));
    const rooms = state.roomFilterId
      ? filterRooms(allRooms, { roomId: state.roomFilterId })
      : filterRooms(allRooms, {
          building: state.building,
          floor: state.floor,
          keyword: state.keyword,
        });

    const roomAvailsList = [];
    let scannedRooms = 0;
    for (const room of rooms) {
      const occ = getActiveOccupancyMap(room.id);
      if (occ === null) continue;
      scannedRooms += 1;
      roomAvailsList.push(buildRoomAvailability(room, occ, null, getActiveDisabledSeats(room.id)));
    }

    const presets = [
      { id: 'am', label: '上午 08:30-12:00', from: '08:30', to: '12:00' },
      { id: 'pm', label: '下午 14:00-18:00', from: '14:00', to: '18:00' },
      { id: 'ev', label: '晚上 18:30-22:30', from: '18:30', to: '22:30' },
      { id: 'next3', label: '接下来 3h', from: '__NEXT3__', to: '__NEXT3__' },
    ];

    let bodyHtml = '';
    let result = { fullMatchCount: 0, totalQueryMin: endMin - startMin, plans: [] };
    if (scannedRooms === 0) {
      bodyHtml = `<div class="empty">还没有扫描座位数据，请点下方按钮或顶部「扫描全馆」后再自动规划。<br/><br/><button class="btn btn-primary" id="planScanNowBtn">立即扫描全馆</button></div>`;
    } else {
      result = planSeatSchedules(roomAvailsList, startMin, endMin, {
        maxSwitches: state.planMaxSwitches,
        minSegmentMin: state.planMinSegMin,
        scopeMode: state.planScopeMode,
        maxPlans: 5,
        favorites: state.favorites,
      });

      const fullBanner =
        result.fullMatchCount > 0
          ? `<div class="banner info">
              <span>当前筛选范围内已有 <strong>${result.fullMatchCount}</strong> 个全程空座，无需换座（下方仍列出分段拼座备选）</span>
              <button class="btn btn-primary btn-sm" id="planGotoFullBtn">去看全程空座 →</button>
            </div>`
          : '';

      if (result.plans.length === 0) {
        bodyHtml = `${fullBanner}<div class="empty">当前参数下没有可拼接的座位方案。可尝试放宽「单段至少」为 30 分钟、提高「最多换座」次数，或将「换座范围」改为「全馆自由混拼」。</div>`;
      } else {
        bodyHtml = `
          ${fullBanner}
          <div class="banner info">
            <span>已基于 <strong>${scannedRooms}</strong> 个已扫描阅览室生成 <strong>${result.plans.length}</strong> 个最优拼座方案（自动排除不可预约座）</span>
            <span class="meta">时段 ${formatHHMM(startMin)}-${formatHHMM(endMin)}（${formatDuration(result.totalQueryMin)}）</span>
          </div>
          ${renderPlanCardsHtml(result.plans, startMin, endMin)}
        `;
      }
    }

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="panel-title">
          <span>自动拼座规划</span>
          <span class="meta">无全程空座时，按时间自动拼出最少换座方案</span>
        </div>
        <div class="query-grid">
          <div class="field">
            <label>开始时间</label>
            <select id="pFrom">${buildTimeOptionsHtml('08:00', '22:00', state.queryFrom)}</select>
          </div>
          <div class="field">
            <label>结束时间</label>
            <select id="pTo">${buildTimeOptionsHtml('08:30', '22:30', state.queryTo)}</select>
          </div>
          <div class="field">
            <label>阅览室</label>
            <select id="pRoom">
              <option value="">全部阅览室</option>
              ${allRooms
                .map(
                  (r) =>
                    `<option value="${r.id}"${String(r.id) === String(state.roomFilterId) ? ' selected' : ''}>${escapeHtml(r.fullName)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>场馆</label>
            <select id="pBuilding">
              <option value="">全部场馆</option>
              ${buildings
                .map(
                  (b) =>
                    `<option value="${escapeHtml(b)}"${b === state.building ? ' selected' : ''}>${escapeHtml(b)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>楼层</label>
            <select id="pFloor">
              <option value="">全部楼层</option>
              ${floors
                .map(
                  (f) =>
                    `<option value="${escapeHtml(f)}"${f === state.floor ? ' selected' : ''}>${escapeHtml(f)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>最多换座</label>
            <select id="pMaxSwitch">
              ${[1, 2, 3]
                .map((n) => `<option value="${n}"${state.planMaxSwitches === n ? ' selected' : ''}>最多 ${n} 次</option>`)
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>单段至少</label>
            <select id="pMinSeg">
              <option value="30"${state.planMinSegMin === 30 ? ' selected' : ''}>30 分钟</option>
              <option value="60"${state.planMinSegMin === 60 ? ' selected' : ''}>1 小时</option>
              <option value="90"${state.planMinSegMin === 90 ? ' selected' : ''}>1.5 小时</option>
              <option value="120"${state.planMinSegMin === 120 ? ' selected' : ''}>2 小时</option>
            </select>
          </div>
          <div class="field">
            <label>换座范围</label>
            <select id="pScope">
              <option value="prefer_same_room"${state.planScopeMode === 'prefer_same_room' ? ' selected' : ''}>优先同阅览室（可跨区）</option>
              <option value="same_room"${state.planScopeMode === 'same_room' ? ' selected' : ''}>仅限同阅览室</option>
              <option value="any"${state.planScopeMode === 'any' ? ' selected' : ''}>全馆自由混拼</option>
            </select>
          </div>
        </div>
        <div class="preset-row">
          <span class="meta">快捷时段：</span>
          ${presets
            .map((p) => {
              const active = state.queryFrom === p.from && state.queryTo === p.to ? ' active' : '';
              return `<button class="chip-btn${active}" data-plan-preset-from="${p.from}" data-plan-preset-to="${p.to}">${p.label}</button>`;
            })
            .join('')}
        </div>
      </section>
      ${bodyHtml}
    `;

    bindCommonNotices();
    if (result.plans.length > 0) bindPlanCopyButtons(result.plans, startMin, endMin);
    const scanBtn = viewRoot.querySelector('#planScanNowBtn');
    if (scanBtn) scanBtn.addEventListener('click', () => triggerScan(false));
    const gotoFullBtn = viewRoot.querySelector('#planGotoFullBtn');
    if (gotoFullBtn) {
      gotoFullBtn.addEventListener('click', () => {
        state.seatStatusFilter = 'free';
        saveUiState();
        switchTab('seats');
      });
    }
    $('#pFrom').addEventListener('change', (e) => {
      state.queryFrom = e.target.value;
      saveUiState();
      renderPlanView();
    });
    $('#pTo').addEventListener('change', (e) => {
      state.queryTo = e.target.value;
      saveUiState();
      renderPlanView();
    });
    $('#pRoom').addEventListener('change', (e) => {
      state.roomFilterId = e.target.value;
      saveUiState();
      renderPlanView();
    });
    $('#pBuilding').addEventListener('change', (e) => {
      state.building = e.target.value;
      saveUiState();
      renderPlanView();
    });
    $('#pFloor').addEventListener('change', (e) => {
      state.floor = e.target.value;
      saveUiState();
      renderPlanView();
    });
    $('#pMaxSwitch').addEventListener('change', (e) => {
      state.planMaxSwitches = Number(e.target.value);
      saveUiState();
      renderPlanView();
    });
    $('#pMinSeg').addEventListener('change', (e) => {
      state.planMinSegMin = Number(e.target.value);
      saveUiState();
      renderPlanView();
    });
    $('#pScope').addEventListener('change', (e) => {
      state.planScopeMode = e.target.value;
      saveUiState();
      renderPlanView();
    });
    viewRoot.querySelectorAll('[data-plan-preset-from]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pf = btn.getAttribute('data-plan-preset-from');
        const pt = btn.getAttribute('data-plan-preset-to');
        if (pf === '__NEXT3__') {
          const s = roundUpNowToHalfHour();
          const e = Math.min(s + 180, parseHHMM('22:30'));
          state.queryFrom = formatHHMM(s);
          state.queryTo = formatHHMM(Math.max(e, s + 30));
        } else {
          state.queryFrom = pf;
          state.queryTo = pt;
        }
        saveUiState();
        renderPlanView();
      });
    });
  }

  function renderLongestView() {
    const allRooms = getActiveRooms();
    const buildings = Array.from(new Set(allRooms.map((r) => r.building).filter(Boolean)));
    const floors = Array.from(new Set(allRooms.map((r) => r.floor).filter(Boolean)));
    const rooms = filterRooms(allRooms, { building: state.building, floor: state.floor });

    let afterMin = null;
    if (state.longAfter === '__NOW__') {
      const now = new Date();
      afterMin = now.getHours() * 60 + now.getMinutes();
    } else if (state.longAfter) {
      afterMin = parseHHMM(state.longAfter);
    }
    const minDurationMin = Math.round(Number(state.longMinHours || 2) * 60);

    const ranked = [];
    let scannedRooms = 0;
    for (const room of rooms) {
      const occ = getActiveOccupancyMap(room.id);
      if (occ === null) continue;
      scannedRooms += 1;
      for (const item of buildRoomAvailability(room, occ, afterMin, getActiveDisabledSeats(room.id))) {
        const iv = afterMin === null ? item.longestFree : item.longestFreeAfter;
        if (!iv || iv.durationMin < minDurationMin) continue;
        ranked.push({ item, iv, favKey: `${room.id}:${item.seatNum}` });
      }
    }
    ranked.sort(
      (a, b) =>
        b.iv.durationMin - a.iv.durationMin ||
        a.iv.startMin - b.iv.startMin ||
        a.item.room.id - b.item.room.id ||
        a.item.seatNum.localeCompare(b.item.seatNum)
    );

    let bodyHtml = '';
    if (scannedRooms === 0) {
      bodyHtml = `<div class="empty">还没有扫描座位数据，请点「扫描全馆」后再查看排行。<br/><br/><button class="btn btn-primary" id="longScanNowBtn">立即扫描全馆</button></div>`;
    } else if (ranked.length === 0) {
      bodyHtml = `<div class="empty">没有满足“至少连续 ${state.longMinHours} 小时”的座位。</div>`;
    } else {
      const shown = ranked.slice(0, 50);
      bodyHtml = `
        <div class="banner info">
          <span>共 <strong>${ranked.length}</strong> 座符合${afterMin !== null ? `（自 ${formatHHMM(afterMin)} 起）` : ''}，展示前 ${shown.length} 名</span>
          ${legendHtml()}
        </div>
        <div class="seat-cards">
          ${shown
            .map(({ item, iv, favKey }, idx) => {
              const isFav = state.favorites.has(favKey);
              return `
                <div class="seat-card">
                  <div class="seat-top">
                    <div class="seat-left">
                      <span class="badge accent">#${idx + 1}</span>
                      <button class="fav-btn${isFav ? ' on' : ''}" data-fav="${escapeHtml(favKey)}">${
                isFav ? '★' : '☆'
              }</button>
                      <span class="seat-num">${escapeHtml(item.seatNum)}号</span>
                      <strong>${escapeHtml(item.room.fullName)}</strong>
                      <span class="badge free">最长 ${escapeHtml(formatRange(iv))} · ${formatDuration(iv.durationMin)}</span>
                    </div>
                    <a class="btn btn-primary btn-sm" href="${escapeHtml(item.room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座 →</a>
                  </div>
                  ${renderTimelineHtml(item.room, item.busy, iv.startMin, iv.endMin)}
                </div>
              `;
            })
            .join('')}
        </div>
      `;
    }

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="query-grid">
          <div class="field">
            <label>从何时起</label>
            <select id="lAfter">${buildTimeOptionsHtml('08:00', '22:00', state.longAfter, [
              { value: '', label: '不限（全天）' },
              { value: '__NOW__', label: '现在起' },
            ])}</select>
          </div>
          <div class="field">
            <label>至少连续</label>
            <select id="lMinHours">
              ${[1, 2, 3, 4, 6]
                .map((h) => `<option value="${h}"${Number(state.longMinHours) === h ? ' selected' : ''}>${h} 小时</option>`)
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>场馆</label>
            <select id="lBuilding">
              <option value="">全部场馆</option>
              ${buildings
                .map(
                  (b) =>
                    `<option value="${escapeHtml(b)}"${b === state.building ? ' selected' : ''}>${escapeHtml(b)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>楼层</label>
            <select id="lFloor">
              <option value="">全部楼层</option>
              ${floors
                .map(
                  (f) =>
                    `<option value="${escapeHtml(f)}"${f === state.floor ? ' selected' : ''}>${escapeHtml(f)}</option>`
                )
                .join('')}
            </select>
          </div>
        </div>
      </section>
      ${bodyHtml}
    `;

    bindCommonNotices();
    bindFavButtons(viewRoot);
    const scanBtn = viewRoot.querySelector('#longScanNowBtn');
    if (scanBtn) scanBtn.addEventListener('click', () => triggerScan(false));
    $('#lAfter').addEventListener('change', (e) => {
      state.longAfter = e.target.value;
      saveUiState();
      renderLongestView();
    });
    $('#lMinHours').addEventListener('change', (e) => {
      state.longMinHours = Number(e.target.value);
      saveUiState();
      renderLongestView();
    });
    $('#lBuilding').addEventListener('change', (e) => {
      state.building = e.target.value;
      saveUiState();
      renderLongestView();
    });
    $('#lFloor').addEventListener('change', (e) => {
      state.floor = e.target.value;
      saveUiState();
      renderLongestView();
    });
  }

  function buildProbeReportText(probeResultObj = null) {
    return JSON.stringify(
      {
        day: state.day,
        deptIdEnc: state.deptIdEnc,
        checkedAt: new Date().toISOString(),
        probe: probeResultObj,
        capturedSeatApis: compactCapturedApis(capturedRequests),
      },
      null,
      2
    );
  }

  function renderToolsView() {
    const allRooms = getActiveRooms();
    const roomMap = new Map(allRooms.map((r) => [String(r.id), r]));
    const favKeys = Array.from(state.favorites);
    const favHtml = favKeys.length
      ? `<div class="seat-cards">
          ${favKeys
            .map((key) => {
              const [rid, snum] = key.split(':');
              const room = roomMap.get(rid);
              const occ = room ? getActiveOccupancyMap(room.id) : null;
              let statusHtml = `<span class="meta">${room ? '尚未扫描该区实时占座' : `房间 ID ${escapeHtml(rid)}`}</span>`;
              let tlHtml = '';
              if (room && occ) {
                const isDisabled = getActiveDisabledSeats(room.id).includes(snum);
                if (isDisabled) {
                  statusHtml = `<span class="badge disabled">系统不可预约（停用/保留）</span>`;
                } else {
                  const busy = mergeIntervals(occ[snum] || [], room.openStart, room.openEnd);
                  const free = computeFreeIntervals(room.openStart, room.openEnd, busy, room.pauseIntervals);
                  const best = longestFreeInterval(free);
                  statusHtml = best
                    ? `<span class="badge free">最长连续 ${escapeHtml(formatRange(best))} (${formatDuration(best.durationMin)})</span>`
                    : `<span class="badge busy">全天已占满</span>`;
                  tlHtml = renderTimelineHtml(room, busy);
                }
              }
              const jump = room
                ? `<a class="btn btn-primary btn-sm" href="${escapeHtml(room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座 →</a>`
                : '';
              return `
                <div class="seat-card">
                  <div class="seat-top">
                    <div class="seat-left">
                      <span class="seat-num">${escapeHtml(snum)}号</span>
                      <strong>${escapeHtml(room ? room.fullName : `房间 ${rid}`)}</strong>
                      ${statusHtml}
                    </div>
                    <div style="display:flex;gap:6px;">
                      ${jump}
                      <button class="btn btn-danger btn-sm" data-rm-fav="${escapeHtml(key)}">移除</button>
                    </div>
                  </div>
                  ${tlHtml}
                </div>
              `;
            })
            .join('')}
        </div>`
      : `<div class="empty">还没有收藏座位。在「空位明细」或「最长空闲榜」里点 ☆ 即可收藏常用座位。</div>`;

    capturedRequests = loadCapturedApis();
    const probeText = state.lastProbeText || buildProbeReportText(null);

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="panel-title"><span>我的常用座位（${favKeys.length}）</span></div>
        ${favHtml}
      </section>

      <section class="panel">
        <div class="panel-title"><span>界面偏好与快捷入口</span></div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <label class="check-inline">
            <input type="checkbox" id="prefAutoOpen"${state.autoOpen ? ' checked' : ''} />
            <span>打开超星座位首页时，默认全屏进入超级查座（选座提交页永远不遮挡）</span>
          </label>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <a class="btn btn-ghost btn-sm" href="${escapeHtml(buildChaoxingLoginUrl(APP_ENTRY_URL))}" target="_blank" rel="noopener noreferrer">打开学习通网页登录（扫码 / 账密）</a>
            <span class="meta">超星网页版主页找不到图书馆选座入口，换设备或登录过期时请先通过上方按钮登录，再打开下方直达链接（iPhone Safari 可添加到主屏幕）。</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="meta">iPhone Safari 添加主屏幕专用直达链接：</span>
            <code style="font-size:11px;padding:3px 7px;border-radius:6px;background:var(--surface-2);border:1px solid var(--border);word-break:break-all;">${escapeHtml(APP_ENTRY_URL)}</code>
            <button class="btn btn-ghost btn-sm" id="copyEntryUrlBtn">复制链接</button>
            <button class="btn btn-ghost btn-sm" id="clearCacheBtn">清除本地缓存</button>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-title">
          <span>07:45 开放后接口自检</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-primary btn-sm" id="probeRunBtn">一键检测房间 4906 接口</button>
            <button class="btn btn-ghost btn-sm" id="probeCopyBtn">复制脱敏报告</button>
          </div>
        </div>
        <div class="meta">已自动被动记录 <strong>${capturedRequests.length}</strong> 条 /data/apps/seat/ 请求（跨页签持久化；打开官方选座页后切回本页即可看到）。敏感个人信息与凭证均已自动脱敏。</div>
        <pre class="probe-pre" id="probePre">${escapeHtml(probeText)}</pre>
      </section>
    `;

    bindCommonNotices();
    viewRoot.querySelectorAll('[data-rm-fav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.favorites.delete(btn.getAttribute('data-rm-fav'));
        saveFavorites(state.favorites);
        renderToolsView();
      });
    });
    $('#prefAutoOpen').addEventListener('change', (e) => {
      state.autoOpen = e.target.checked;
      savePrefs({ theme: state.theme, autoOpen: state.autoOpen });
    });
    $('#copyEntryUrlBtn').addEventListener('click', () => copyText(APP_ENTRY_URL, $('#copyEntryUrlBtn'), '复制链接'));
    $('#clearCacheBtn').addEventListener('click', () => {
      clearScanCache();
      clearUiState();
      state.occupancyByDay = {};
      state.hasScannedDay = {};
      state.lastScanAt = 0;
      const def = computeDefaultQueryRange();
      state.queryFrom = def.queryFrom;
      state.queryTo = def.queryTo;
      updateCacheBadge();
      renderToolsView();
    });
    $('#probeCopyBtn').addEventListener('click', () =>
      copyText(state.lastProbeText || buildProbeReportText(null), $('#probeCopyBtn'), '复制脱敏报告')
    );
    $('#probeRunBtn').addEventListener('click', async () => {
      const pre = $('#probePre');
      pre.textContent = '正在检测 room/list、getusedseatnums 及选座页隐藏接口（房间 4906）...';
      try {
        capturedRequests = loadCapturedApis();
        const rooms = await fetchRooms(true);
        const room4906 = rooms.find((r) => r.id === 4906) || null;
        const usedRaw = await fetchRoomFullDayOccupancyRaw(room4906, state.day);
        const parsed = parseUsedTimesPayload(usedRaw, room4906 ? room4906.seatPadWidth : 3);
        const seatCount = Object.keys(parsed.occupied).length;
        const intervalCount = Object.values(parsed.occupied).reduce((a, b) => a + b.length, 0);
        const allSeatNums = room4906 ? room4906.seatNumbers() : [];
        const unoccupiedSeatsSample = allSeatNums.filter((s) => !parsed.occupied[s]).slice(0, 30);

        const winRaw = await fetchRoomUsedSeatsRaw(4906, state.day, state.queryFrom, state.queryTo);
        const winParsed = parseUsedTimesPayload(winRaw, room4906 ? room4906.seatPadWidth : 3);
        const windowDiff = diffOccupiedSeatSets(parsed.occupied, winParsed.occupied);

        const redactSameOriginUrl = (rawUrl) => {
          try {
            const u = new URL(rawUrl, window.location.origin);
            const sp = new URLSearchParams();
            for (const [k, v] of u.searchParams.entries()) {
              sp.set(k, !SAFE_NAME_KEYS.has(k) && SENSITIVE_KEY_RE.test(k) ? '<redacted>' : v);
            }
            const qs = sp.toString();
            return qs ? `${u.pathname}?${qs}` : u.pathname;
          } catch (_err) {
            return String(rawUrl || '');
          }
        };

        const resourceRawUrls = [];
        const resourceSeatUrls = [];
        const seenRes = new Set();
        try {
          if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
            for (const ent of performance.getEntriesByType('resource')) {
              const name = ent && ent.name ? String(ent.name) : '';
              if (!name.includes('/data/apps/seat/')) continue;
              const u = new URL(name, window.location.origin);
              if (u.origin !== window.location.origin) continue;
              const fullRel = `${u.pathname}${u.search}`;
              if (seenRes.has(fullRel)) continue;
              seenRes.add(fullRel);
              resourceRawUrls.push(fullRel);
              resourceSeatUrls.push(redactSameOriginUrl(name));
            }
          }
        } catch (_err) {
          // ignore
        }

        const redactSnippet = (raw) =>
          String(raw || '')
            .replace(/("(?:uid|user\w*|token|cookie|enc|fidEnc|deptIdEnc|phone|mobile|email|idcard|student\w*)"\s*:\s*)(?:"[^"]*"|\d+)/gi, '$1"<redacted>"')
            .replace(/((?:fidEnc|deptIdEnc|uid|token|cookie|enc)=)[^&"'\\s]+/gi, '$1<redacted>');

        const selectHtmlApiPaths = [];
        const selectHtmlSnippets = [];
        try {
          const selectUrl = `/front/third/apps/seat/select?id=4906&day=${encodeURIComponent(state.day)}&backLevel=2&fidEnc=${encodeURIComponent(state.deptIdEnc)}`;
          const htmlRes = await fetch(new URL(selectUrl, window.location.origin).toString(), {
            method: 'GET',
            credentials: 'include',
          });
          const htmlTxt = await htmlRes.text();
          const pathMatches = htmlTxt.match(/\/data\/apps\/seat\/[a-zA-Z0-9_/-]+/g) || [];
          const seenPaths = new Set();
          for (const p of pathMatches) {
            if (p.includes('/i18n') || seenPaths.has(p)) continue;
            seenPaths.add(p);
            selectHtmlApiPaths.push(p);
          }
          const kwRe = /(?:disable|forbid|unusable|seatStop|seatStatus|seatPause|blackSeat|(^|[^0-9])217([^0-9]|$))/gi;
          let m;
          const seenKw = new Set();
          while ((m = kwRe.exec(htmlTxt)) !== null && selectHtmlSnippets.length < 5) {
            const label = m[0].trim().toLowerCase().slice(0, 16);
            if (seenKw.has(label)) continue;
            seenKw.add(label);
            const sIdx = Math.max(0, m.index - 80);
            const eIdx = Math.min(htmlTxt.length, m.index + 140);
            selectHtmlSnippets.push(redactSnippet(htmlTxt.slice(sIdx, eIdx).replace(/\s+/g, ' ')));
          }
        } catch (_err) {
          // ignore
        }

        const candidateExtra = [];
        const seenExtra = new Set();
        const pushExtra = (relUrl) => {
          if (!relUrl || seenExtra.has(relUrl)) return;
          if (
            relUrl.includes('/data/apps/seat/room/list') ||
            relUrl.includes('/data/apps/seat/getusedseatnums') ||
            relUrl.includes('/data/apps/seat/i18n')
          ) {
            return;
          }
          seenExtra.add(relUrl);
          candidateExtra.push(relUrl);
        };
        for (const r of resourceRawUrls) pushExtra(r);
        pushExtra(`/data/apps/seat/room/info?id=4906&day=${encodeURIComponent(state.day)}`);
        pushExtra(`/data/apps/seat/room/info?roomId=4906&day=${encodeURIComponent(state.day)}`);
        pushExtra(`/data/apps/seat/info?id=4906&day=${encodeURIComponent(state.day)}`);
        pushExtra('/data/apps/seat/seat/list?roomId=4906');
        pushExtra(`/data/apps/seat/config?roomId=4906&fidEnc=${encodeURIComponent(state.deptIdEnc)}`);
        for (const p of selectHtmlApiPaths) {
          if (/(info|seat|disable|unusable|stop|rule|pause)/i.test(p)) {
            pushExtra(
              `${p}?id=4906&roomId=4906&day=${encodeURIComponent(state.day)}&fidEnc=${encodeURIComponent(state.deptIdEnc)}`
            );
          }
        }

        const extraEndpoints = [];
        for (const relUrl of candidateExtra) {
          try {
            const resp = await fetch(new URL(relUrl, window.location.origin).toString(), {
              method: 'GET',
              credentials: 'include',
              headers: { Accept: 'application/json, text/plain, */*' },
            });
            const txt = await resp.text();
            let parsedExtra = null;
            let dataKeys = [];
            if (txt && txt.trim().startsWith('{')) {
              try {
                const obj = JSON.parse(txt);
                if (obj && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
                  dataKeys = Object.keys(obj.data);
                }
                parsedExtra = sanitizeForProbe(obj);
              } catch (_err) {
                parsedExtra = '<non-json>';
              }
            }
            const has217 = typeof txt === 'string' && /(^|[^0-9])217([^0-9]|$)/.test(txt);
            const item = {
              url: redactSameOriginUrl(relUrl),
              status: resp.status,
              dataKeys,
              contains217: has217,
              sample: truncateSample(parsedExtra, 900),
            };
            if (has217) {
              const m217 = /(^|[^0-9])217([^0-9]|$)/.exec(txt);
              if (m217) {
                const si = Math.max(0, m217.index - 100);
                const ei = Math.min(txt.length, m217.index + 160);
                item.match217Snippet = redactSnippet(txt.slice(si, ei));
              }
            }
            extraEndpoints.push(item);
          } catch (err) {
            extraEndpoints.push({
              url: redactSameOriginUrl(relUrl),
              error: String((err && err.message) || err),
            });
          }
        }

        const selectDomSeat217 = [];
        if (isSelectPage && typeof document !== 'undefined') {
          try {
            const allEls = document.querySelectorAll('*');
            for (const el of allEls) {
              if (el.children && el.children.length > 0) continue;
              const txt = (el.textContent || '').trim();
              if (txt !== '217' && txt !== '0217') continue;
              selectDomSeat217.push({
                text: txt,
                tag: el.tagName ? el.tagName.toLowerCase() : '',
                className: typeof el.className === 'string' ? el.className : '',
                parentClassName:
                  el.parentElement && typeof el.parentElement.className === 'string'
                    ? el.parentElement.className
                    : '',
              });
              if (selectDomSeat217.length >= 3) break;
            }
          } catch (_err) {
            // ignore
          }
        }

        let roomInfo4906 = null;
        try {
          const infoUrl = `/data/apps/seat/room/info?id=4906&day=${encodeURIComponent(state.day)}`;
          const infoRes = await fetch(new URL(infoUrl, window.location.origin).toString(), {
            method: 'GET',
            credentials: 'include',
            headers: { Accept: 'application/json, text/plain, */*' },
          });
          const infoTxt = await infoRes.text();
          if (infoTxt && infoTxt.trim().startsWith('{')) {
            const infoObj = JSON.parse(infoTxt);
            const infoData = infoObj && infoObj.data && typeof infoObj.data === 'object' ? infoObj.data : {};
            const attrs = infoData.seatAttributes;
            let seatAttributesCount = 0;
            const seatAttributesMatch = [];
            if (Array.isArray(attrs)) {
              seatAttributesCount = attrs.length;
              for (const item of attrs) {
                const s = JSON.stringify(item || '');
                if (/(^|[^0-9])(217|0?01)([^0-9]|$)/.test(s)) {
                  seatAttributesMatch.push(sanitizeForProbe(item));
                  if (seatAttributesMatch.length >= 4) break;
                }
              }
            } else if (attrs && typeof attrs === 'object') {
              const keys = Object.keys(attrs);
              seatAttributesCount = keys.length;
              for (const k of keys) {
                if (/(^|[^0-9])(217|0?01)([^0-9]|$)/.test(k)) {
                  seatAttributesMatch.push({ key: k, value: sanitizeForProbe(attrs[k]) });
                  if (seatAttributesMatch.length >= 4) break;
                }
              }
            }
            const seatRoomSeatKeys = {};
            if (infoData.seatRoom && typeof infoData.seatRoom === 'object') {
              for (const [k, v] of Object.entries(infoData.seatRoom)) {
                if (/(seat|disable|forbid|unusable|stop|pause|lock|black|status|num)/i.test(k)) {
                  seatRoomSeatKeys[k] = sanitizeForProbe(v);
                }
              }
            }
            const m217 = /(^|[^0-9])217([^0-9]|$)/.exec(infoTxt);
            const match217Snippet = m217
              ? redactSnippet(
                  infoTxt.slice(Math.max(0, m217.index - 120), Math.min(infoTxt.length, m217.index + 180))
                )
              : '';
            roomInfo4906 = {
              status: infoRes.status,
              dataKeys: Object.keys(infoData),
              seatAttributesCount,
              seatAttributesMatch,
              seatAttributes: truncateSample(sanitizeForProbe(attrs), 1500),
              seatIntervalMap: truncateSample(sanitizeForProbe(infoData.seatIntervalMap), 800),
              seatLabels: truncateSample(sanitizeForProbe(infoData.seatLabels), 800),
              seatRoomSeatKeys: truncateSample(seatRoomSeatKeys, 800),
              match217Snippet,
            };
          }
        } catch (err) {
          roomInfo4906 = { error: String((err && err.message) || err) };
        }

        capturedRequests = loadCapturedApis();
        const usedDataObj = usedRaw && usedRaw.data && typeof usedRaw.data === 'object' ? usedRaw.data : null;
        const usedSeatsDataKeys = usedDataObj && !Array.isArray(usedDataObj) ? Object.keys(usedDataObj) : [];
        const seatReservesLength =
          usedDataObj && Array.isArray(usedDataObj.seatReserves) ? usedDataObj.seatReserves.length : 0;

        const text = JSON.stringify(
          {
            day: state.day,
            deptIdEnc: state.deptIdEnc,
            checkedAt: new Date().toISOString(),
            probe: {
              roomId: 4906,
              parsedOccupiedSeatCount: seatCount,
              disabledSeatsCount: roomInfo4906 && roomInfo4906.status === 200
                ? roomInfo4906.seatAttributesCount
                : 0,
              disabledSeats:
                roomInfo4906 && roomInfo4906.status === 200 && Array.isArray(roomInfo4906.seatAttributes)
                  ? parseDisabledSeatsFromRoomInfo({ data: { seatAttributes: roomInfo4906.seatAttributes } }, 3)
                  : [],
              unoccupiedBookableSeatsSample: unoccupiedSeatsSample.filter(
                (s) =>
                  !(
                    roomInfo4906 &&
                    Array.isArray(roomInfo4906.seatAttributes) &&
                    parseDisabledSeatsFromRoomInfo(
                      { data: { seatAttributes: roomInfo4906.seatAttributes } },
                      3
                    ).includes(s)
                  )
              ),
              roomInfoStatus: roomInfo4906 ? roomInfo4906.status : 0,
              warnings: parsed.warnings.concat(winParsed.warnings),
            },
            capturedSeatApis: compactCapturedApis(capturedRequests),
          },
          null,
          2
        );
        state.lastProbeText = text;
        pre.textContent = text;
      } catch (err) {
        pre.textContent = `检测失败：${err.message || err}`;
      }
    });
  }

  async function copyText(text, btnEl, defaultLabel) {
    try {
      await navigator.clipboard.writeText(text);
      btnEl.textContent = '已复制 ✓';
    } catch (_err) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        btnEl.textContent = '已复制 ✓';
      } catch (_err2) {
        btnEl.textContent = '请手动复制';
      }
      document.body.removeChild(ta);
    }
    setTimeout(() => {
      btnEl.textContent = defaultLabel;
    }, 1600);
  }

  function renderMapSeatDetailCard(room, seatNum, avail, startMin, endMin) {
    const favKey = `${room.id}:${seatNum}`;
    const isFav = state.favorites.has(favKey);
    const hasScan = avail !== null;
    let statusBadge = `<span class="badge">尚未扫描该区实时占座</span>`;
    let tlHtml = '';
    let detailMeta = '点顶部「扫描全馆」或切右上角「演示预览」即可看到该座位全天占用。';

    if (hasScan) {
      const status = classifySeatStatus(avail, startMin, endMin);
      const cov = coveringFreeInterval(avail.free, startMin, endMin);
      if (status === 'disabled') {
        statusBadge = `<span class="badge disabled">系统不可预约（isReserve=0）</span>`;
        detailMeta = '该座位在超星后台被设为停用/保留（不可预约），因此在原选座页显示为灰色。';
      } else {
        if (status === 'free_long' && cov) {
          statusBadge = `<span class="badge free">全程空闲 · 连续 ${formatDuration(cov.endMin - cov.startMin)}（${escapeHtml(formatRange(cov))}）</span>`;
        } else if (status === 'free' && cov) {
          statusBadge = `<span class="badge free">全程空闲 · 连续 ${formatDuration(cov.endMin - cov.startMin)}（${escapeHtml(formatRange(cov))}）</span>`;
        } else if (status === 'partial') {
          statusBadge = `<span class="badge amber">该时段有冲突 · 部分时段空闲</span>`;
        } else {
          statusBadge = `<span class="badge busy">全天已占满</span>`;
        }
        tlHtml = renderTimelineHtml(room, avail.busy, startMin, endMin);
        const busyTxt = avail.busy.map(formatRange).join(', ') || '全天无人预约';
        const freeTxt = avail.free.map(formatRange).join(', ') || '无空闲';
        detailMeta = `已占：${busyTxt} ｜ 空闲：${freeTxt}`;
      }
    }

    return `
      <section class="panel" id="mapDetailCard" style="border-color:var(--accent);">
        <div class="seat-top">
          <div class="seat-left">
            <button class="fav-btn${isFav ? ' on' : ''}" data-fav="${escapeHtml(favKey)}" title="收藏座位">${
      isFav ? '★' : '☆'
    }</button>
            <span class="seat-num">${escapeHtml(seatNum)}号</span>
            <strong>${escapeHtml(room.fullName)}</strong>
            ${statusBadge}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <a class="btn btn-primary btn-sm" href="${escapeHtml(room.selectUrl(state.day))}" target="_blank" rel="noopener">去选座（原页面）→</a>
          </div>
        </div>
        ${tlHtml ? `<div style="margin-top:8px;">${tlHtml}</div>` : ''}
        <div class="meta" style="margin-top:6px;">${escapeHtml(detailMeta)}</div>
      </section>
    `;
  }

  function renderMapView(preserveScroll = false) {
    const savedFocus = captureInputFocus('mSearch');
    const prevViewport = viewRoot.querySelector('.map-viewport');
    const savedLeft = preserveViewportScroll(preserveScroll, prevViewport, 'scrollLeft');
    const savedTop = preserveViewportScroll(preserveScroll, prevViewport, 'scrollTop');

    const allRooms = getActiveRooms();
    // 优先定位到用户所选房间，否则默认优先选带 1:1 矢量图的房间（4908 优先）
    let room = allRooms.find((r) => String(r.id) === String(state.mapRoomId));
    if (!room) {
      room =
        allRooms.find((r) => r.id === 4908) ||
        allRooms.find((r) => resolveRoomFloorPlan(r) !== null) ||
        allRooms[0] ||
        null;
      if (room) state.mapRoomId = String(room.id);
    }

    const { startMin, endMin } = getValidatedQueryRange();
    const plan = room ? resolveRoomFloorPlan(room) : null;
    const occ = room ? getActiveOccupancyMap(room.id) : null;
    const scanned = occ !== null;
    const availMap = new Map();
    const stats = { free_long: 0, free: 0, partial: 0, full: 0, disabled: 0 };

    if (room && scanned) {
      for (const item of buildRoomAvailability(room, occ, null, getActiveDisabledSeats(room.id))) {
        availMap.set(item.seatNum, item);
        stats[classifySeatStatus(item, startMin, endMin)] += 1;
      }
    }

    const searchRaw = state.mapSearch.trim();
    const searchNorm = searchRaw.replace(/^0+/, '');
    const isSearchHit = (seatNum) => {
      if (!searchRaw) return false;
      const numNorm = seatNum.replace(/^0+/, '');
      return seatNum === searchRaw.padStart(3, '0') || (searchNorm && numNorm === searchNorm);
    };

    const renderSeatBtn = (seatNum, padDisplay) => {
      const avail = scanned ? availMap.get(seatNum) || null : null;
      const status = scanned && avail ? classifySeatStatus(avail, startMin, endMin) : 'unknown';
      const label = padDisplay ? seatNum : String(Number(seatNum));
      const favKey = `${room.id}:${seatNum}`;
      const isFav = state.favorites.has(favKey);
      const isSel = state.mapSelectedSeat === seatNum;
      const isDim = state.mapOnlyFree && scanned && status !== 'free_long' && status !== 'free';
      const isHit = isSearchHit(seatNum);
      let tip = `${seatNum}号`;
      if (scanned && avail) {
        if (avail.disabled) {
          tip += ' · 系统不可预约（停用/保留）';
        } else {
          const cov = coveringFreeInterval(avail.free, startMin, endMin);
          if (cov) {
            tip += ` · 全程空闲 ${formatRange(cov)} (${formatDuration(cov.endMin - cov.startMin)})`;
          } else if (avail.free.length > 0) {
            tip += ` · 部分空闲: ${avail.free.map(formatRange).join(', ')}`;
          } else {
            tip += ' · 全天已满';
          }
        }
      } else {
        tip += ' · 未扫描';
      }
      const cls = [
        'map-seat',
        status,
        isDim ? 'dimmed' : '',
        isSel ? 'selected' : '',
        isHit ? 'match-search' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<button class="${cls}" data-map-seat="${escapeHtml(seatNum)}" title="${escapeHtml(tip)}">${
        isFav ? '<span class="fav-dot">★</span>' : ''
      }${escapeHtml(label)}</button>`;
    };

    let mapCanvasHtml = '';
    if (!room) {
      mapCanvasHtml = `<div class="empty">还没有加载到阅览室，请点顶部「扫描全馆」或切右上角「演示预览」。</div>`;
    } else if (plan) {
      const scale = Number(state.mapZoom || 1).toFixed(2);
      const summaryTxt = scanned
        ? `长时全程空 ${stats.free_long} ｜ 全程空 ${stats.free} ｜ 部分空 ${stats.partial} ｜ 已满 ${stats.full}${
            stats.disabled > 0 ? ` ｜ 不可约 ${stats.disabled}` : ''
          }`
        : `共 ${plan.totalSeats} 座 · 点「扫描全馆」或切「演示预览」点亮实时颜色`;

      let innerMapHtml = '';
      if (plan.layoutType === 'vertical_cols') {
        const shelvesHtml = Array.from({ length: plan.shelfCount || 20 })
          .map(() => '<div class="v-shelf">书架</div>')
          .join('');
        const colsHtml = plan.columns
          .map((col) => {
            const renderVDesk = (desk) => `
              <div class="v-desk">
                <div class="v-desk-side">${desk.left.map((s) => renderSeatBtn(s, plan.padDisplay)).join('')}</div>
                <div class="v-desk-side">${desk.right.map((s) => renderSeatBtn(s, plan.padDisplay)).join('')}</div>
              </div>
            `;
            return `<div class="v-col-group">${renderVDesk(col.upper)}${renderVDesk(col.lower)}</div>`;
          })
          .join('');
        innerMapHtml = `
          <div class="v-shelves">${shelvesHtml}</div>
          <div class="v-floor-row">
            <div class="v-side-tag">${escapeHtml(plan.leftMarker || '入口')}</div>
            <div class="v-cols-grid">${colsHtml}</div>
            <div class="v-side-tag">${escapeHtml(plan.rightMarker || '')}</div>
          </div>
        `;
      } else {
        const cellsHtml = [];
        for (let bIdx = 0; bIdx < plan.bands.length; bIdx += 1) {
          const band = plan.bands[bIdx];
          for (const blk of band.blocks) {
            if (!blk) continue;
            const colSpan = blk.colSpan || 1;
            const colCss = colSpan > 1 ? `${blk.colStart} / span ${colSpan}` : `${blk.colStart}`;
            const topRow = `<div class="desk-subrow">${blk.top
              .map((s) => renderSeatBtn(s, plan.padDisplay))
              .join('')}</div>`;
            const bottomRow =
              blk.bottom && blk.bottom.length
                ? `<div class="desk-subrow">${blk.bottom
                    .map((s) => renderSeatBtn(s, plan.padDisplay))
                    .join('')}</div>`
                : '';
            cellsHtml.push(
              `<div class="desk-pair" style="grid-row:${bIdx + 1};grid-column:${colCss};">${topRow}${bottomRow}</div>`
            );
          }
        }
        for (const ov of plan.overlays || []) {
          const colCss = (ov.colSpan || 1) > 1 ? `${ov.colStart} / span ${ov.colSpan}` : `${ov.colStart}`;
          const rowCss = `${ov.rowStart} / span ${ov.rowSpan}`;
          if (ov.type === 'compass') {
            cellsHtml.push(
              `<div class="compass-block" style="grid-column:${colCss};grid-row:${rowCss};">
                <div class="compass-rose">北<br/>西 · 东<br/>南</div>
                <span>方位示意</span>
              </div>`
            );
          } else {
            const cls =
              ov.type === 'books' ? 'books-block' : ov.type === 'shelves' ? 'shelves-block' : 'office-block';
            cellsHtml.push(
              `<div class="${cls}" style="grid-column:${colCss};grid-row:${rowCss};">${escapeHtml(ov.label)}</div>`
            );
          }
        }

        const gridHtml = `
          <div style="display:grid;grid-template-columns:${plan.colTemplate};column-gap:${plan.colGap || 16}px;row-gap:${plan.rowGap || 11}px;align-items:stretch;">
            ${cellsHtml.join('')}
          </div>
        `;
        const entTop =
          plan.entrance && plan.entrance.position === 'top'
            ? `<div class="map-entrance top"><span class="entrance-tag">${escapeHtml(plan.entrance.label)}</span></div>`
            : '';
        const entBottom =
          plan.entrance && plan.entrance.position !== 'top'
            ? `<div class="map-entrance bottom"><span class="entrance-tag">${escapeHtml(plan.entrance.label)}</span></div>`
            : '';

        if (plan.directions) {
          innerMapHtml = `
            ${entTop}
            <div class="map-dir-label map-dir-top">${escapeHtml(plan.directions.top || '')}</div>
            <div class="map-dir-wrap">
              <div class="map-dir-label">${escapeHtml(plan.directions.left || '')}</div>
              <div>${gridHtml}</div>
              <div class="map-dir-label">${escapeHtml(plan.directions.right || '')}</div>
            </div>
            <div class="map-dir-label map-dir-bottom">${escapeHtml(plan.directions.bottom || '')}</div>
            ${entBottom}
          `;
        } else {
          innerMapHtml = `${entTop}${gridHtml}${entBottom}`;
        }
      }

      const extraSeats = computeExtraMapSeats(room, plan);
      const extraSeatsHtml = extraSeats.length
        ? `<div class="extra-seats-box">
            <div class="extra-seats-title">图中未标出的补充座位（${Number(extraSeats[0])}–${Number(
              extraSeats[extraSeats.length - 1]
            )} 号，共 ${extraSeats.length} 座）</div>
            <div class="extra-seats-grid">${extraSeats.map((s) => renderSeatBtn(s, plan.padDisplay)).join('')}</div>
          </div>`
        : '';

      mapCanvasHtml = `
        <div class="map-viewport">
          <div class="map-sheet" style="--map-scale:${scale};min-width:${plan.minWidth || 680}px;">
            <div class="map-sheet-head">
              <div>
                <strong>延边大学图书馆 · ${escapeHtml(plan.title)}</strong>
                <div class="sub">${escapeHtml(state.day)} ｜ 查询时段 ${formatHHMM(startMin)}-${formatHHMM(endMin)}</div>
              </div>
              <span class="sub">${escapeHtml(summaryTxt)}</span>
            </div>
            <div class="map-sheet-body">
              ${innerMapHtml}
              ${extraSeatsHtml}
            </div>
          </div>
        </div>
      `;
    } else {
      // 未录矢量图的区域：平面图 + 彩色编号矩阵对照
      const chips = scanned
        ? room
            .seatNumbers()
            .map((s) => renderSeatBtn(s, true))
            .join('')
        : room
            .seatNumbers()
            .map((s) => renderSeatBtn(s, true))
            .join('');
      mapCanvasHtml = `
        <div class="banner info">
          <span>该区域暂未录入 1:1 矢量坐标，以下为<strong>原版平面图 + 实时变色座位矩阵对照</strong>。把该区平面图截图发给我即可同样升级成 1:1 点图选座！</span>
        </div>
        <div class="panel" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;align-items:start;">
          <div>
            ${
              room.planUrl
                ? `<img class="map-fallback-img" src="${escapeHtml(room.planUrl)}" alt="${escapeHtml(room.fullName)}平面图" />`
                : `<div class="empty">该区域暂无平面图图片</div>`
            }
          </div>
          <div>
            <div class="panel-title"><span>座位编号矩阵（${room.capacity} 座）</span></div>
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(44px,1fr));gap:4px;">
              ${chips}
            </div>
          </div>
        </div>
      `;
    }

    const detailHtml =
      room && state.mapSelectedSeat
        ? renderMapSeatDetailCard(
            room,
            state.mapSelectedSeat,
            scanned ? availMap.get(state.mapSelectedSeat) || null : null,
            startMin,
            endMin
          )
        : '';

    const roomOptions = allRooms
      .map((r) => {
        const tag = resolveRoomFloorPlan(r) ? ' [1:1矢量图]' : '';
        const sel = room && r.id === room.id ? ' selected' : '';
        return `<option value="${r.id}"${sel}>${escapeHtml(r.fullName)}${tag} (${r.capacity}座)</option>`;
      })
      .join('');

    viewRoot.innerHTML = `
      ${noticesHtml()}
      <section class="panel">
        <div class="query-grid">
          <div class="field" style="grid-column:span 2 / auto;">
            <label>选择阅览室</label>
            <select id="mRoom">${roomOptions || '<option value="">暂无阅览室</option>'}</select>
          </div>
          <div class="field">
            <label>开始时间</label>
            <select id="mFrom">${buildTimeOptionsHtml('08:00', '22:00', state.queryFrom)}</select>
          </div>
          <div class="field">
            <label>结束时间</label>
            <select id="mTo">${buildTimeOptionsHtml('08:30', '22:30', state.queryTo)}</select>
          </div>
          <div class="field">
            <label>定位座位号</label>
            <input id="mSearch" type="text" value="${escapeHtml(state.mapSearch)}" placeholder="如 188 / 034" />
          </div>
          ${
            room && !scanned && !state.demoMode
              ? `<button class="btn btn-primary" id="mScanOneBtn" style="height:35px;">扫描本区</button>`
              : `<button class="btn btn-ghost" id="mClearSelBtn" style="height:35px;">清除高亮</button>`
          }
        </div>
        <div class="map-toolbar">
          <div class="map-legend">
            <span><i class="swatch free_long"></i>长时全程空(≥6h)</span>
            <span><i class="swatch free"></i>全程空闲</span>
            <span><i class="swatch partial"></i>部分时段空</span>
            <span><i class="swatch full"></i>全天已满</span>
            <span><i class="swatch disabled"></i>不可预约</span>
            <span><i class="swatch unknown"></i>未扫描</span>
            <label class="check-inline" style="margin-left:6px;">
              <input type="checkbox" id="mOnlyFree"${state.mapOnlyFree ? ' checked' : ''} />
              <span>只高亮全程空位</span>
            </label>
          </div>
          <div class="zoom-ctrl">
            <button id="mZoomOut" title="缩小">−</button>
            <span class="zoom-val">${Math.round(state.mapZoom * 100)}%</span>
            <button id="mZoomIn" title="放大">+</button>
            <button id="mZoomReset" title="重置缩放" style="width:auto;padding:0 6px;font-size:11px;">重置</button>
          </div>
        </div>
      </section>
      ${detailHtml}
      ${mapCanvasHtml}
    `;

    bindCommonNotices();
    bindFavButtons(viewRoot);

    const newViewport = viewRoot.querySelector('.map-viewport');
    if (preserveScroll && newViewport) {
      newViewport.scrollLeft = savedLeft;
      newViewport.scrollTop = savedTop;
    }

    const mRoom = $('#mRoom');
    if (mRoom) {
      mRoom.addEventListener('change', (e) => {
        state.mapRoomId = e.target.value;
        state.mapSelectedSeat = '';
        saveUiState();
        renderMapView(false);
      });
    }
    $('#mFrom').addEventListener('change', (e) => {
      state.queryFrom = e.target.value;
      saveUiState();
      renderMapView(true);
    });
    $('#mTo').addEventListener('change', (e) => {
      state.queryTo = e.target.value;
      saveUiState();
      renderMapView(true);
    });
    $('#mSearch').addEventListener('input', (e) => {
      state.mapSearch = e.target.value;
      renderMapView(true);
      const hit = viewRoot.querySelector('.map-seat.match-search');
      if (hit && typeof hit.scrollIntoView === 'function') {
        hit.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      }
    });
    $('#mOnlyFree').addEventListener('change', (e) => {
      state.mapOnlyFree = e.target.checked;
      saveUiState();
      renderMapView(true);
    });
    $('#mZoomOut').addEventListener('click', () => {
      state.mapZoom = Math.max(0.65, Math.round((state.mapZoom - 0.15) * 100) / 100);
      saveUiState();
      renderMapView(true);
    });
    $('#mZoomIn').addEventListener('click', () => {
      state.mapZoom = Math.min(1.6, Math.round((state.mapZoom + 0.15) * 100) / 100);
      saveUiState();
      renderMapView(true);
    });
    $('#mZoomReset').addEventListener('click', () => {
      state.mapZoom = 1;
      saveUiState();
      renderMapView(false);
    });
    const scanOneBtn = viewRoot.querySelector('#mScanOneBtn');
    if (scanOneBtn && room) {
      scanOneBtn.addEventListener('click', () => runScanWithUi([room], false));
    }
    const clearBtn = viewRoot.querySelector('#mClearSelBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        state.mapSearch = '';
        state.mapSelectedSeat = '';
        renderMapView(true);
      });
    }
    viewRoot.querySelectorAll('[data-map-seat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const seatNum = btn.getAttribute('data-map-seat');
        state.mapSelectedSeat = state.mapSelectedSeat === seatNum ? '' : seatNum;
        renderMapView(true);
      });
    });
    restoreInputFocus(savedFocus);
  }

  function preserveViewportScroll(flag, el, prop) {
    if (!flag || !el) return 0;
    return el[prop] || 0;
  }

  function renderCurrentView() {
    updateCacheBadge();
    shadow.querySelectorAll('.tab').forEach((el) => {
      el.classList.toggle('active', el.getAttribute('data-tab') === state.tab);
    });
    if (state.tab === 'overview') renderOverview();
    else if (state.tab === 'map') renderMapView(false);
    else if (state.tab === 'seats') renderSeatsView();
    else if (state.tab === 'plan') renderPlanView();
    else if (state.tab === 'longest') renderLongestView();
    else renderToolsView();
  }

  function switchTab(name) {
    state.tab = name;
    saveUiState();
    renderCurrentView();
    $('#mainScroll').scrollTop = 0;
  }

  async function loadRoomsIfNeededAndRender() {
    state.lastError = '';
    try {
      await fetchRooms(false);
    } catch (err) {
      state.lastError = err.message || String(err);
    }
    renderCurrentView();
  }

  async function runScanWithUi(targetRooms, forceRefresh) {
    if (state.scanning) return;
    state.scanning = true;
    state.cancelScan = false;
    state.lastError = '';
    globalScanBtn.disabled = true;
    progressStrip.classList.add('show');
    try {
      await scanRooms(targetRooms, forceRefresh);
    } catch (err) {
      state.lastError = err.message || String(err);
    } finally {
      state.scanning = false;
      state.cancelScan = false;
      globalScanBtn.disabled = false;
      setTimeout(() => progressStrip.classList.remove('show'), 450);
      renderCurrentView();
    }
  }

  async function triggerScan(forceRefresh) {
    try {
      const rooms = await fetchRooms(forceRefresh);
      if (rooms.length === 0) {
        state.lastError = '没有查到阅览室数据，请确认已登录或切到「演示预览」';
        renderCurrentView();
        return;
      }
      await runScanWithUi(rooms, forceRefresh);
    } catch (err) {
      state.lastError = err.message || String(err);
      renderCurrentView();
    }
  }

  // 事件绑定
  fabBtn.addEventListener('click', () => setAppOpen(true));
  $('#exitAppBtn').addEventListener('click', () => setAppOpen(false));
  $('#cancelScanBtn').addEventListener('click', () => {
    state.cancelScan = true;
  });
  globalScanBtn.addEventListener('click', () => triggerScan(true));
  modeLiveBtn.addEventListener('click', () => setDemoMode(false));
  modeDemoBtn.addEventListener('click', () => setDemoMode(true));
  themeBtn.addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    shell.setAttribute('data-theme', state.theme);
    themeBtn.textContent = state.theme === 'dark' ? '浅色' : '深色';
    savePrefs({ theme: state.theme, autoOpen: state.autoOpen });
  });
  dayInput.addEventListener('change', () => {
    if (!dayInput.value) return;
    state.day = dayInput.value;
    state.selectedSeatKey = '';
    saveUiState();
    if (state.demoMode) {
      const ds = createDemoDataset(state.day, state.deptIdEnc);
      state.demoRooms = ds.rooms;
      state.demoOccupancy = ds.occupancy;
      renderCurrentView();
    } else {
      const cached = loadScanCache(state.deptIdEnc, state.day);
      if (cached) {
        state.rawRoomItems = cached.rawRoomItems;
        state.rooms = cached.rooms;
        state.roomsLoadedForKey = cached.rooms.length > 0 ? `${state.deptIdEnc}:${state.day}` : '';
        state.occupancyByDay[state.day] = cached.occupancyByRoom;
        state.hasScannedDay[state.day] = Object.keys(cached.occupancyByRoom).length > 0;
        state.lastScanAt = cached.savedAt;
        renderCurrentView();
      } else {
        state.lastScanAt = 0;
        loadRoomsIfNeededAndRender();
      }
    }
  });
  window.addEventListener('storage', (e) => {
    if (!e) return;
    if (e.key === SCAN_CACHE_KEY) {
      const cached = deserializeScanCache(e.newValue, state.deptIdEnc, state.day);
      if (cached) {
        state.rawRoomItems = cached.rawRoomItems;
        state.rooms = cached.rooms;
        state.roomsLoadedForKey = cached.rooms.length > 0 ? `${state.deptIdEnc}:${state.day}` : '';
        state.occupancyByDay[state.day] = cached.occupancyByRoom;
        state.hasScannedDay[state.day] = Object.keys(cached.occupancyByRoom).length > 0;
        state.lastScanAt = cached.savedAt;
        if (state.open && !state.demoMode) renderCurrentView();
      }
    } else if (e.key === UI_STATE_KEY) {
      const synced = loadUiState(state.day);
      state.queryFrom = synced.queryFrom;
      state.queryTo = synced.queryTo;
      state.building = synced.building;
      state.floor = synced.floor;
      state.keyword = synced.keyword;
      state.roomFilterId = synced.roomFilterId;
      state.mapRoomId = synced.mapRoomId;
      state.mapZoom = synced.mapZoom;
      state.mapOnlyFree = synced.mapOnlyFree;
      state.seatStatusFilter = synced.seatStatusFilter;
      state.favOnly = synced.favOnly;
      state.sortBy = synced.sortBy;
      state.viewMode = synced.viewMode;
      state.longAfter = synced.longAfter;
      state.longMinHours = synced.longMinHours;
      state.planMaxSwitches = synced.planMaxSwitches;
      state.planMinSegMin = synced.planMinSegMin;
      state.planScopeMode = synced.planScopeMode;
      if (state.open) renderCurrentView();
    } else if (e.key === FAVORITES_KEY) {
      state.favorites = loadFavorites();
      if (state.open) renderCurrentView();
    } else if (e.key === CAPTURED_APIS_KEY) {
      capturedRequests = loadCapturedApis();
    }
  });
  shadow.querySelectorAll('.tab').forEach((el) => {
    el.addEventListener('click', () => switchTab(el.getAttribute('data-tab')));
  });
  $('#lightboxClose').addEventListener('click', () => lightbox.classList.remove('open'));
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) lightbox.classList.remove('open');
  });

  // 初始启动：首页/列表页按偏好或 #app 自动全屏展开，选座提交页保持不遮挡
  const shouldAutoOpen =
    !isSelectPage && (window.location.hash.toLowerCase().includes('app') || state.autoOpen);
  if (shouldAutoOpen) {
    setAppOpen(true);
  }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountApp, { once: true });
  } else {
    mountApp();
  }
})();
