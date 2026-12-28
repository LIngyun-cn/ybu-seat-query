"""超星学习通图书馆座位系统只读 API 客户端与脱敏工具。"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .models import RoomInfo, TimeInterval, format_hhmm, parse_hhmm

DEFAULT_DEPT_ID_ENC = "98df8bfefd90a91e"
BASE_URL = "https://office.chaoxing.com"
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 "
    "ChaoXingStudy/ChaoXingStudy_3_6.3.5"
)
WEEKDAY_PREFIXES = ["mon", "tues", "wed", "thur", "fri", "sat", "sun"]
CHINA_TZ = timezone(timedelta(hours=8))

_SENSITIVE_KEY_RE = re.compile(
    r"(uid|user|name|phone|mobile|student|card|token|cookie|enc|email|idcard)",
    re.IGNORECASE,
)


def _default_cookie_path() -> Path:
    return Path(__file__).resolve().parent.parent / "cookie.txt"


def load_cookie(
    cookie_arg: str | None = None,
    cookie_file: Path | None = None,
) -> str:
    """按优先级加载 Cookie：显式参数 -> YBU_SEAT_COOKIE -> cookie.txt。"""
    if cookie_arg and cookie_arg.strip():
        return _clean_cookie_text(cookie_arg)

    env_cookie = os.environ.get("YBU_SEAT_COOKIE", "")
    if env_cookie.strip():
        return _clean_cookie_text(env_cookie)

    path = cookie_file if cookie_file is not None else _default_cookie_path()
    if path.exists():
        lines = [
            line.strip()
            for line in path.read_text(encoding="utf-8", errors="ignore").splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        if lines:
            return _clean_cookie_text(" ".join(lines))

    raise RuntimeError(
        "未找到超星 Cookie。请先将 cookie.example.txt 复制为 cookie.txt 并粘贴你的 Cookie，"
        "或设置环境变量 YBU_SEAT_COOKIE（不要把 Cookie 发给别人或提交到 git）。"
    )


def _clean_cookie_text(raw: str) -> str:
    cleaned = raw.strip()
    if cleaned.lower().startswith("cookie:"):
        cleaned = cleaned[7:].strip()
    return cleaned


def _parse_iso_day(day: str) -> date:
    return datetime.strptime(day, "%Y-%m-%d").date()


def _parse_time_value(value: Any) -> int | None:
    """将 'HH:MM'、'YYYY-MM-DD HH:MM'、'YYYY-MM-DDTHH:MM:SS' 或毫秒时间戳转为当天分钟数。"""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1_000_000_000_000:
            ts /= 1000.0
        if ts > 1_000_000_000:
            dt = datetime.fromtimestamp(ts, tz=CHINA_TZ)
            return dt.hour * 60 + dt.minute
        # 若为当天毫秒偏移（如 50400000 = 14h），做保守转换
        if 0 <= ts <= 86_400_000 and ts > 1440:
            return int(ts // 60_000)
        return None

    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.isdigit() and len(text) >= 10:
            return _parse_time_value(int(text))
        # 匹配结尾或中间的 HH:MM(:SS)
        m = re.search(r"(\d{1,2}):(\d{2})(?::\d{2})?$", text)
        if m:
            try:
                return parse_hhmm(f"{int(m.group(1)):02d}:{m.group(2)}")
            except ValueError:
                return None
    return None


def _normalize_seat_num(raw: Any, width: int = 3) -> str | None:
    if raw is None or isinstance(raw, bool):
        return None
    text = str(raw).strip()
    if not text:
        return None
    if text.isdigit():
        return text.zfill(max(3, width))
    # 兼容例如 "034号" 形式
    m = re.fullmatch(r"(\d+)[号座]?", text)
    if m:
        return m.group(1).zfill(max(3, width))
    return text


def _parse_pause_items(raw_pauses: Any) -> list[TimeInterval]:
    if not isinstance(raw_pauses, list):
        return []
    result: list[TimeInterval] = []
    for entry in raw_pauses:
        if isinstance(entry, dict):
            s = _parse_time_value(
                entry.get("startTime") or entry.get("beginTime") or entry.get("start")
            )
            e = _parse_time_value(entry.get("endTime") or entry.get("end"))
            if s is not None and e is not None and e > s:
                result.append(TimeInterval(s, e))
        elif isinstance(entry, str) and "-" in entry:
            parts = entry.split("-", 1)
            s = _parse_time_value(parts[0])
            e = _parse_time_value(parts[1])
            if s is not None and e is not None and e > s:
                result.append(TimeInterval(s, e))
    return result


def parse_room_item(
    item: dict[str, Any],
    day: str,
    dept_id_enc: str = DEFAULT_DEPT_ID_ENC,
) -> RoomInfo:
    """将 /data/apps/seat/room/list 返回的单个阅览室对象解析为 RoomInfo。"""
    target_date = _parse_iso_day(day)
    prefix = WEEKDAY_PREFIXES[target_date.weekday()]
    special_time = item.get("seatSpecialTime") or {}

    open_start_raw = special_time.get(f"{prefix}StartTime") or "08:00"
    open_end_raw = special_time.get(f"{prefix}EndTime") or "22:30"
    open_start = _parse_time_value(open_start_raw)
    open_end = _parse_time_value(open_end_raw)
    if open_start is None:
        open_start = parse_hhmm("08:00")
    if open_end is None:
        open_end = parse_hhmm("22:30")

    pauses = _parse_pause_items(special_time.get(f"{prefix}PauseTimes"))

    return RoomInfo(
        id=int(item["id"]),
        building=str(item.get("firstLevelName") or "").strip(),
        floor=str(item.get("secondLevelName") or "").strip(),
        name=str(item.get("thirdLevelName") or "").strip(),
        capacity=int(item.get("capacity") or 0),
        start_seat_num=int(item.get("startSeatNum") or 1),
        open_start=open_start,
        open_end=open_end,
        pause_intervals=pauses,
        reserve_before_time=str(item.get("reserveBeforeTime") or "").strip(),
        status=int(item.get("status") or 0),
        plan_url=str(item.get("planUrl") or "").strip(),
        dept_id_enc=dept_id_enc,
    )


def _extract_interval_from_dict(entry: dict[str, Any]) -> TimeInterval | None:
    s = _parse_time_value(
        entry.get("startTime")
        if entry.get("startTime") is not None
        else (entry.get("beginTime") if entry.get("beginTime") is not None else entry.get("start"))
    )
    e = _parse_time_value(
        entry.get("endTime") if entry.get("endTime") is not None else entry.get("end")
    )
    if s is None or e is None or e <= s:
        return None
    return TimeInterval(s, e)


def _extract_seat_key_from_dict(entry: dict[str, Any]) -> Any:
    for key in ("seatNum", "seatId", "seatName", "num"):
        val = entry.get(key)
        if val is not None and str(val).strip() != "":
            return val
    return None


def parse_used_times_payload(
    raw_payload: dict[str, Any],
    seat_pad_width: int = 3,
) -> tuple[dict[str, list[TimeInterval]], list[str]]:
    """防御式解析 /data/apps/seat/getusedseatnums（及旧版 getusedtimes）响应。

    返回 (occupied_map, warnings)。若 data 非空但有无法识别的条目，会写入 warnings。
    """
    occupied: dict[str, list[TimeInterval]] = {}
    warnings: list[str] = []

    data = raw_payload.get("data")
    if data is None or data == [] or data == {}:
        return occupied, warnings

    if isinstance(data, dict) and isinstance(data.get("seatReserves"), list):
        unparsed_count = 0
        for item in data["seatReserves"]:
            if not isinstance(item, dict):
                unparsed_count += 1
                continue
            seat_num = _normalize_seat_num(_extract_seat_key_from_dict(item), width=seat_pad_width)
            iv = _extract_interval_from_dict(item)
            if seat_num is None or iv is None:
                unparsed_count += 1
                continue
            occupied.setdefault(seat_num, []).append(iv)
        if unparsed_count:
            warnings.append(
                f"getusedseatnums 的 seatReserves 中存在 {unparsed_count} 条未能识别的记录，建议运行 probe 命令核对字段。"
            )
    elif isinstance(data, list):
        unparsed_count = 0
        for item in data:
            if not isinstance(item, dict):
                unparsed_count += 1
                continue
            seat_num = _normalize_seat_num(_extract_seat_key_from_dict(item), width=seat_pad_width)
            iv = _extract_interval_from_dict(item)
            if seat_num is None or iv is None:
                unparsed_count += 1
                continue
            occupied.setdefault(seat_num, []).append(iv)
        if unparsed_count:
            warnings.append(
                f"getusedseatnums 列表中存在 {unparsed_count} 条未能识别的记录，建议运行 probe 命令核对字段。"
            )
    elif isinstance(data, dict):
        unparsed_count = 0
        for key, value in data.items():
            seat_num = _normalize_seat_num(key, width=seat_pad_width)
            if seat_num is None:
                unparsed_count += 1
                continue
            if isinstance(value, list):
                for entry in value:
                    iv: TimeInterval | None = None
                    if isinstance(entry, dict):
                        iv = _extract_interval_from_dict(entry)
                    elif isinstance(entry, str) and "-" in entry:
                        parts = entry.split("-", 1)
                        s = _parse_time_value(parts[0])
                        e = _parse_time_value(parts[1])
                        if s is not None and e is not None and e > s:
                            iv = TimeInterval(s, e)
                    if iv is not None:
                        occupied.setdefault(seat_num, []).append(iv)
                    else:
                        unparsed_count += 1
            elif isinstance(value, dict):
                iv = _extract_interval_from_dict(value)
                if iv is not None:
                    occupied.setdefault(seat_num, []).append(iv)
                else:
                    unparsed_count += 1
            else:
                unparsed_count += 1
        if unparsed_count:
            warnings.append(
                f"getusedseatnums 字典中存在 {unparsed_count} 条未能识别的记录，建议运行 probe 命令核对字段。"
            )
    else:
        warnings.append(
            f"getusedseatnums 的 data 字段类型为 {type(data).__name__}，暂不支持直接解析，建议运行 probe。"
        )

    return occupied, warnings


def parse_disabled_seats_from_room_info(
    raw_payload: dict[str, Any],
    seat_pad_width: int = 3,
) -> list[str]:
    """从 /data/apps/seat/room/info 响应的 seatAttributes 中提取不可预约座位（isReserve == 0）。"""
    data = raw_payload.get("data") if isinstance(raw_payload, dict) else None
    attrs = data.get("seatAttributes") if isinstance(data, dict) else None
    if not isinstance(attrs, list):
        return []
    disabled: set[str] = set()
    for entry in attrs:
        if not isinstance(entry, dict):
            continue
        is_reserve = entry.get("isReserve")
        if is_reserve is False or is_reserve == 0 or str(is_reserve).strip() == "0":
            seat_num = _normalize_seat_num(entry.get("seatNum"), width=seat_pad_width)
            if seat_num is not None:
                disabled.add(seat_num)
    return sorted(disabled)


def sanitize_for_probe(obj: Any, _parent_key: str = "") -> Any:
    """递归脱敏 JSON 对象：隐藏潜在隐私/鉴权字段，保留房间/座位/时间字段，截断长列表。"""
    if isinstance(obj, dict):
        cleaned: dict[str, Any] = {}
        for k, v in obj.items():
            ks = str(k)
            # 保留非敏感的房间/座位名称字段（如 firstLevelName, seatName）
            is_safe_name = ks in {
                "firstLevelName",
                "secondLevelName",
                "thirdLevelName",
                "seatName",
                "roomName",
                "deptName",
            }
            if not is_safe_name and _SENSITIVE_KEY_RE.search(ks):
                cleaned[ks] = "<redacted>"
            else:
                cleaned[ks] = sanitize_for_probe(v, _parent_key=ks)
        return cleaned

    if isinstance(obj, list):
        sample = [sanitize_for_probe(item, _parent_key=_parent_key) for item in obj[:3]]
        if len(obj) > 3:
            sample.append(f"... (total {len(obj)} items, truncated)")
        return sample

    return obj


class ChaoxingSeatClient:
    """延边大学图书馆（超星学习通）只读座位查询客户端。"""

    def __init__(
        self,
        cookie: str,
        dept_id_enc: str = DEFAULT_DEPT_ID_ENC,
        timeout: float = 12.0,
    ) -> None:
        self._cookie = cookie
        self.dept_id_enc = dept_id_enc
        self.timeout = timeout

    def _get_json(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        query = urlencode(params)
        url = f"{BASE_URL}{path}?{query}" if query else f"{BASE_URL}{path}"
        req = Request(
            url,
            headers={
                "Cookie": self._cookie,
                "User-Agent": MOBILE_UA,
                "Referer": f"{BASE_URL}/front/third/apps/seat/index?fidEnc={self.dept_id_enc}",
                "Accept": "application/json, text/plain, */*",
            },
            method="GET",
        )
        try:
            with urlopen(req, timeout=self.timeout) as resp:
                final_url = resp.geturl() or ""
                if "passport2.chaoxing.com" in final_url or "/login" in final_url.lower():
                    raise RuntimeError("登录态无效或已过期，请重新复制 Cookie")
                body = resp.read().decode("utf-8", errors="replace")
        except HTTPError as exc:
            if exc.code in (401, 403):
                raise RuntimeError(f"登录态无效或已过期（HTTP {exc.code}），请重新复制 Cookie") from exc
            raise RuntimeError(f"请求超星接口失败（HTTP {exc.code}）：{path}") from exc
        except URLError as exc:
            raise RuntimeError(f"无法连接超星接口 {BASE_URL}：{exc.reason}") from exc

        stripped = body.lstrip()
        if not stripped or stripped.startswith("<"):
            raise RuntimeError("登录态无效或已过期，请重新复制 Cookie")

        try:
            data = json.loads(body)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"接口返回的不是有效 JSON：{path}") from exc

        if not isinstance(data, dict):
            raise RuntimeError(f"接口返回了意外的 JSON 顶层类型：{type(data).__name__}")
        return data

    def _post_form_json(self, path: str, form_data: dict[str, Any]) -> dict[str, Any]:
        url = f"{BASE_URL}{path}"
        encoded = urlencode({k: str(v) for k, v in form_data.items()}).encode("utf-8")
        req = Request(
            url,
            data=encoded,
            headers={
                "Cookie": self._cookie,
                "User-Agent": MOBILE_UA,
                "Referer": f"{BASE_URL}/front/third/apps/seat/index?fidEnc={self.dept_id_enc}",
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "Accept": "application/json, text/plain, */*",
            },
            method="POST",
        )
        try:
            with urlopen(req, timeout=self.timeout) as resp:
                final_url = resp.geturl() or ""
                if "passport2.chaoxing.com" in final_url or "/login" in final_url.lower():
                    raise RuntimeError("登录态无效或已过期，请重新复制 Cookie")
                body = resp.read().decode("utf-8", errors="replace")
        except HTTPError as exc:
            if exc.code in (401, 403):
                raise RuntimeError(f"登录态无效或已过期（HTTP {exc.code}），请重新复制 Cookie") from exc
            raise RuntimeError(f"请求超星接口失败（HTTP {exc.code}）：{path}") from exc
        except URLError as exc:
            raise RuntimeError(f"无法连接超星接口 {BASE_URL}：{exc.reason}") from exc

        stripped = body.lstrip()
        if not stripped or stripped.startswith("<"):
            raise RuntimeError("登录态无效或已过期，请重新复制 Cookie")

        try:
            data = json.loads(body)
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"接口返回的不是有效 JSON：{path}") from exc

        if not isinstance(data, dict):
            raise RuntimeError(f"接口返回了意外的 JSON 顶层类型：{type(data).__name__}")
        return data

    def fetch_rooms_raw(self, day: str) -> dict[str, Any]:
        return self._get_json(
            "/data/apps/seat/room/list",
            {
                "time": "",
                "cpage": 1,
                "pageSize": 100,
                "firstLevelName": "",
                "secondLevelName": "",
                "thirdLevelName": "",
                "day": day,
                "deptIdEnc": self.dept_id_enc,
            },
        )

    def fetch_rooms(self, day: str) -> list[RoomInfo]:
        payload = self.fetch_rooms_raw(day)
        room_list = (payload.get("data") or {}).get("seatRoomList") or []
        return [parse_room_item(item, day=day, dept_id_enc=self.dept_id_enc) for item in room_list]

    def fetch_config(self) -> dict[str, Any]:
        return self._get_json("/data/apps/seat/config", {"fidEnc": self.dept_id_enc})

    def fetch_room_info_raw(self, room_id: int, day: str) -> dict[str, Any]:
        return self._get_json(
            "/data/apps/seat/room/info",
            {"id": room_id, "day": day},
        )

    def fetch_room_used_times_raw(self, room_id: int, day: str) -> dict[str, Any]:
        return self._get_json(
            "/data/apps/seat/getusedtimes",
            {"roomId": room_id, "day": day},
        )

    def fetch_room_used_seats_raw(
        self,
        room_id: int,
        day: str,
        start_time: str = "08:00",
        end_time: str = "22:30",
    ) -> dict[str, Any]:
        return self._post_form_json(
            "/data/apps/seat/getusedseatnums",
            {
                "roomId": room_id,
                "startTime": start_time,
                "endTime": end_time,
                "day": day,
                "fidEnc": self.dept_id_enc,
            },
        )

    def fetch_room_full_day_raw(self, room: RoomInfo, day: str) -> dict[str, Any]:
        open_start = format_hhmm(room.open_start)
        open_end = format_hhmm(room.open_end)
        raw = self.fetch_room_used_seats_raw(room.id, day, open_start, open_end)
        if raw.get("success") is not False:
            return raw

        dedup: dict[str, dict[str, Any]] = {}
        cursor = room.open_start
        while cursor < room.open_end:
            chunk_end = min(cursor + 180, room.open_end)
            time.sleep(0.06)
            chunk = self.fetch_room_used_seats_raw(
                room.id, day, format_hhmm(cursor), format_hhmm(chunk_end)
            )
            reserves = ((chunk.get("data") or {}).get("seatReserves")) or []
            for item in reserves:
                if not isinstance(item, dict):
                    continue
                if item.get("id") is not None:
                    key = f"id:{item['id']}"
                else:
                    key = f"{item.get('seatNum')}|{item.get('startTime')}|{item.get('endTime')}"
                dedup.setdefault(key, item)
            cursor = chunk_end
        return {"data": {"seatReserves": list(dedup.values())}, "success": True}

    def fetch_all_rooms_occupancy(
        self,
        rooms: list[RoomInfo],
        day: str,
        max_workers: int = 4,
    ) -> tuple[dict[int, dict[str, list[TimeInterval]]], list[str]]:
        if not rooms:
            return {}, []

        worker_count = min(4, max(1, max_workers), len(rooms))
        occupancy: dict[int, dict[str, list[TimeInterval]]] = {}
        warnings: list[str] = []

        def _fetch_one(room: RoomInfo) -> tuple[int, dict[str, list[TimeInterval]], list[str]]:
            time.sleep(0.08)
            raw = self.fetch_room_full_day_raw(room, day)
            parsed, room_warnings = parse_used_times_payload(raw, seat_pad_width=room.seat_pad_width)
            try:
                info_raw = self.fetch_room_info_raw(room.id, day)
                for seat_num in parse_disabled_seats_from_room_info(
                    info_raw, seat_pad_width=room.seat_pad_width
                ):
                    parsed[seat_num] = [TimeInterval(room.open_start, room.open_end)]
            except Exception:
                pass
            prefixed = [f"[{room.id} {room.full_name}] {w}" for w in room_warnings]
            return room.id, parsed, prefixed

        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = [pool.submit(_fetch_one, room) for room in rooms]
            for fut in as_completed(futures):
                room_id, parsed, room_warnings = fut.result()
                occupancy[room_id] = parsed
                warnings.extend(room_warnings)

        return occupancy, warnings
