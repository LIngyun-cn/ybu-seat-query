"""时间区间合并、空闲计算、排序筛选与 30 分钟时间轴渲染。"""

from __future__ import annotations

from .models import RoomInfo, SeatAvailability, TimeInterval


def merge_intervals(
    intervals: list[TimeInterval],
    clamp_start: int | None = None,
    clamp_end: int | None = None,
) -> list[TimeInterval]:
    """合并重叠或相邻的时间区间，可选裁剪到 [clamp_start, clamp_end)。"""
    clipped: list[TimeInterval] = []
    for iv in intervals:
        start = iv.start_min if clamp_start is None else max(iv.start_min, clamp_start)
        end = iv.end_min if clamp_end is None else min(iv.end_min, clamp_end)
        if end > start:
            clipped.append(TimeInterval(start, end))

    if not clipped:
        return []

    clipped.sort(key=lambda x: (x.start_min, x.end_min))
    merged = [clipped[0]]
    for iv in clipped[1:]:
        last = merged[-1]
        if iv.start_min <= last.end_min:
            if iv.end_min > last.end_min:
                merged[-1] = TimeInterval(last.start_min, iv.end_min)
        else:
            merged.append(iv)
    return merged


def compute_free_intervals(
    open_start: int,
    open_end: int,
    busy: list[TimeInterval],
    pause_intervals: list[TimeInterval] | None = None,
) -> list[TimeInterval]:
    """从开放时段中扣除已占用与闭馆/暂停时段，返回升序合并的空闲区间。"""
    if open_end <= open_start:
        return []
    blocked = list(busy)
    if pause_intervals:
        blocked.extend(pause_intervals)
    merged_blocked = merge_intervals(blocked, clamp_start=open_start, clamp_end=open_end)

    free: list[TimeInterval] = []
    cursor = open_start
    for iv in merged_blocked:
        if iv.start_min > cursor:
            free.append(TimeInterval(cursor, iv.start_min))
        cursor = max(cursor, iv.end_min)
    if cursor < open_end:
        free.append(TimeInterval(cursor, open_end))
    return free


def is_fully_free(
    free_intervals: list[TimeInterval],
    query_start: int,
    query_end: int,
) -> bool:
    """判断 [query_start, query_end) 是否完全被某一段连续空闲区间覆盖。"""
    if query_end <= query_start:
        return False
    return any(iv.start_min <= query_start and iv.end_min >= query_end for iv in free_intervals)


def covering_free_interval(
    free_intervals: list[TimeInterval],
    query_start: int,
    query_end: int,
) -> TimeInterval | None:
    """返回完整覆盖 [query_start, query_end) 的那段连续空闲区间。"""
    for iv in free_intervals:
        if iv.start_min <= query_start and iv.end_min >= query_end:
            return iv
    return None


def longest_free_interval(
    free_intervals: list[TimeInterval],
    after_min: int | None = None,
) -> TimeInterval | None:
    """返回最长连续空闲区间；若指定 after_min，则仅统计从 after_min 起的可用部分。"""
    candidates: list[TimeInterval] = []
    for iv in free_intervals:
        if after_min is None:
            if iv.duration_min > 0:
                candidates.append(iv)
        else:
            start = max(iv.start_min, after_min)
            if iv.end_min > start:
                candidates.append(TimeInterval(start, iv.end_min))

    if not candidates:
        return None
    # 按时长降序，时长相同取最早开始时间
    return max(candidates, key=lambda x: (x.duration_min, -x.start_min))


def render_timeline_ruler(open_start: int, open_end: int, step_min: int = 30) -> str:
    """生成与 30 分钟格子严格对齐的偶数整点标尺。"""
    if open_end <= open_start or step_min <= 0:
        return ""
    num_slots = (open_end - open_start + step_min - 1) // step_min
    chars = [" "] * num_slots
    for slot_idx in range(num_slots):
        t = open_start + slot_idx * step_min
        if t % 120 == 0:
            label = f"{t // 60:02d}"
            if slot_idx + len(label) <= num_slots and all(
                chars[slot_idx + offset] == " " for offset in range(len(label))
            ):
                for offset, ch in enumerate(label):
                    chars[slot_idx + offset] = ch
    return "".join(chars)


def render_timeline_bar(
    open_start: int,
    open_end: int,
    busy: list[TimeInterval],
    pause_intervals: list[TimeInterval] | None = None,
    step_min: int = 30,
    ascii_mode: bool = False,
) -> str:
    """渲染单座位时间轴，每格代表 step_min 分钟（默认 30 分钟）。

    Unicode: ░ 空闲  █ 已占  · 暂停
    ASCII:   . 空闲  # 已占  x 暂停
    """
    if open_end <= open_start or step_min <= 0:
        return ""
    free_ch, busy_ch, pause_ch = (".", "#", "x") if ascii_mode else ("░", "█", "·")
    merged_busy = merge_intervals(busy, clamp_start=open_start, clamp_end=open_end)
    merged_pause = merge_intervals(
        pause_intervals or [], clamp_start=open_start, clamp_end=open_end
    )

    out: list[str] = []
    slot_start = open_start
    while slot_start < open_end:
        slot_end = min(slot_start + step_min, open_end)
        if any(iv.start_min < slot_end and iv.end_min > slot_start for iv in merged_pause):
            out.append(pause_ch)
        elif any(iv.start_min < slot_end and iv.end_min > slot_start for iv in merged_busy):
            out.append(busy_ch)
        else:
            out.append(free_ch)
        slot_start = slot_end
    return "".join(out)


def build_room_availability(
    room: RoomInfo,
    occupied_map: dict[str, list[TimeInterval]],
    after_min: int | None = None,
) -> list[SeatAvailability]:
    """为单个阅览室生成全部座位的空闲/占用分析结果。"""
    results: list[SeatAvailability] = []
    for seat_num in room.seat_numbers():
        raw_busy = occupied_map.get(seat_num, [])
        busy = merge_intervals(raw_busy, clamp_start=room.open_start, clamp_end=room.open_end)
        free = compute_free_intervals(
            room.open_start, room.open_end, busy, pause_intervals=room.pause_intervals
        )
        longest = longest_free_interval(free)
        longest_after = longest_free_interval(free, after_min=after_min) if after_min is not None else longest
        results.append(
            SeatAvailability(
                room=room,
                seat_num=seat_num,
                busy=busy,
                free=free,
                longest_free=longest,
                longest_free_after=longest_after,
            )
        )
    return results


def filter_rooms(
    rooms: list[RoomInfo],
    building: str | None = None,
    floor: str | None = None,
    room_keyword: str | None = None,
    room_id: int | None = None,
) -> list[RoomInfo]:
    """按场馆、楼层、关键词或房间 ID 过滤阅览室列表。"""
    filtered = rooms
    if room_id is not None:
        filtered = [r for r in filtered if r.id == room_id]
    if building:
        kw = building.strip().lower()
        filtered = [r for r in filtered if kw in r.building.lower()]
    if floor:
        kw = floor.strip().lower()
        filtered = [r for r in filtered if kw in r.floor.lower()]
    if room_keyword:
        kw = room_keyword.strip().lower()
        filtered = [r for r in filtered if kw in r.full_name.lower() or kw in r.name.lower()]
    return filtered


def query_free_seats(
    availabilities: list[SeatAvailability],
    start_min: int,
    end_min: int,
) -> list[SeatAvailability]:
    """筛选全程覆盖 [start_min, end_min) 的座位，按覆盖区间连续空闲时长降序排列。"""
    matched: list[tuple[int, int, str, SeatAvailability]] = []
    for item in availabilities:
        cov = covering_free_interval(item.free, start_min, end_min)
        if cov is not None:
            matched.append((-cov.duration_min, item.room.id, item.seat_num, item))
    matched.sort(key=lambda x: (x[0], x[1], x[2]))
    return [item for *_, item in matched]


def rank_longest_free(
    availabilities: list[SeatAvailability],
    after_min: int | None = None,
    min_duration_min: int = 30,
) -> list[SeatAvailability]:
    """按最长连续空闲时长降序排序，相同长度按最早可开始时间升序。"""
    ranked: list[tuple[int, int, int, str, SeatAvailability]] = []
    for item in availabilities:
        iv = (
            item.longest_free_after
            if after_min is not None
            else item.longest_free
        )
        if iv is None or iv.duration_min < min_duration_min:
            continue
        ranked.append((-iv.duration_min, iv.start_min, item.room.id, item.seat_num, item))
    ranked.sort(key=lambda x: (x[0], x[1], x[2], x[3]))
    return [item for *_, item in ranked]
