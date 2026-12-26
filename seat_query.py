#!/usr/bin/env python3
"""延边大学图书馆（超星学习通）座位查询 CLI 工具。"""

from __future__ import annotations

import argparse
from datetime import datetime
import json
from pathlib import Path
import sys

from ybu_seat.client import (
    DEFAULT_DEPT_ID_ENC,
    ChaoxingSeatClient,
    load_cookie,
    parse_used_times_payload,
    sanitize_for_probe,
)
from ybu_seat.demo_data import load_demo_data
from ybu_seat.models import (
    RoomInfo,
    SeatAvailability,
    TimeInterval,
    format_duration,
    format_hhmm,
    parse_hhmm,
)
from ybu_seat.timeline import (
    build_room_availability,
    covering_free_interval,
    filter_rooms,
    query_free_seats,
    rank_longest_free,
    render_timeline_bar,
    render_timeline_ruler,
)


def _configure_utf8_stdout() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    if hasattr(sys.stderr, "reconfigure"):
        try:
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _load_rooms_and_occupancy(
    *,
    day: str,
    demo: bool,
    cookie_file: Path | None,
    building: str | None = None,
    floor: str | None = None,
    room_keyword: str | None = None,
    room_id: int | None = None,
    need_occupancy: bool = True,
) -> tuple[list[RoomInfo], dict[int, dict[str, list[TimeInterval]]], list[str]]:
    warnings: list[str] = []
    if demo:
        all_rooms, all_occ = load_demo_data()
        rooms = filter_rooms(
            all_rooms,
            building=building,
            floor=floor,
            room_keyword=room_keyword,
            room_id=room_id,
        )
        return rooms, {r.id: all_occ.get(r.id, {}) for r in rooms}, warnings

    cookie = load_cookie(cookie_file=cookie_file)
    client = ChaoxingSeatClient(cookie=cookie, dept_id_enc=DEFAULT_DEPT_ID_ENC)
    all_rooms = client.fetch_rooms(day)
    rooms = filter_rooms(
        all_rooms,
        building=building,
        floor=floor,
        room_keyword=room_keyword,
        room_id=room_id,
    )
    if not need_occupancy or not rooms:
        return rooms, {}, warnings

    occ, occ_warnings = client.fetch_all_rooms_occupancy(rooms, day)
    warnings.extend(occ_warnings)
    return rooms, occ, warnings


def _print_warnings(warnings: list[str]) -> None:
    if not warnings:
        return
    print("\n[提示]")
    for w in warnings:
        print(f"  - {w}")


def _print_jump_urls(rooms: list[RoomInfo], day: str) -> None:
    seen: set[int] = set()
    unique: list[RoomInfo] = []
    for r in rooms:
        if r.id not in seen:
            seen.add(r.id)
            unique.append(r)
    if not unique:
        return
    print("\n[直达选座页链接]")
    for r in unique:
        print(f"  {r.id} {r.full_name}: {r.select_url(day)}")


def _format_legend(ascii_mode: bool) -> str:
    if ascii_mode:
        return "图例: . 空闲  # 已占  x 暂停（每格 30 分钟）"
    return "图例: ░ 空闲  █ 已占  · 暂停（每格 30 分钟）"


def _cmd_rooms(args: argparse.Namespace) -> int:
    day = args.day
    rooms, _, warnings = _load_rooms_and_occupancy(
        day=day,
        demo=args.demo,
        cookie_file=Path(args.cookie_file) if args.cookie_file else None,
        building=args.building,
        floor=args.floor,
        room_keyword=args.room,
        need_occupancy=False,
    )
    mode = " [演示模式]" if args.demo else ""
    print(f"延边大学图书馆阅览室列表（{day}）{mode}，共 {len(rooms)} 个区域")
    if not rooms:
        print("没有匹配的阅览室。")
        return 0

    print("-" * 86)
    print(f"{'ID':<6} {'区域':<28} {'座位':<10} {'开放时段':<13} {'开放预约':<8} {'状态'}")
    print("-" * 86)
    for r in rooms:
        seat_range = f"{r.capacity}座"
        hours = f"{format_hhmm(r.open_start)}-{format_hhmm(r.open_end)}"
        status_text = "正常" if r.status == 0 else f"状态{r.status}"
        print(
            f"{r.id:<6} {r.full_name:<28} {seat_range:<10} {hours:<13} "
            f"{r.reserve_before_time or '-':<8} {status_text}"
        )
    _print_jump_urls(rooms, day)
    _print_warnings(warnings)
    return 0


def _cmd_free(args: argparse.Namespace) -> int:
    day = args.day
    start_min = parse_hhmm(args.time_from)
    end_min = parse_hhmm(args.time_to)
    if end_min <= start_min:
        raise ValueError("--to 必须晚于 --from")

    rooms, occupancy, warnings = _load_rooms_and_occupancy(
        day=day,
        demo=args.demo,
        cookie_file=Path(args.cookie_file) if args.cookie_file else None,
        building=args.building,
        floor=args.floor,
        room_keyword=args.room,
        room_id=args.room_id,
        need_occupancy=True,
    )
    if not rooms:
        print("没有匹配的阅览室。")
        return 0

    availabilities: list[SeatAvailability] = []
    for room in rooms:
        availabilities.extend(build_room_availability(room, occupancy.get(room.id, {})))

    matched = query_free_seats(availabilities, start_min, end_min)
    shown = matched[: max(1, args.limit)]

    mode = " [演示模式]" if args.demo else ""
    print(
        f"全程空闲查询（{day} {format_hhmm(start_min)}-{format_hhmm(end_min)}）{mode}："
        f"扫描 {len(rooms)} 区 / {len(availabilities)} 座，命中 {len(matched)} 座"
        + (f"（显示前 {len(shown)} 座）" if len(matched) > len(shown) else "")
    )
    if not shown:
        print("该时段内没有全程空闲的座位。")
        _print_warnings(warnings)
        return 0

    print("-" * 86)
    print(f"{'房间ID':<7} {'区域':<24} {'座位':<6} {'覆盖连续空闲':<16} {'最长时长'}")
    print("-" * 86)
    for item in shown:
        cov = covering_free_interval(item.free, start_min, end_min)
        cov_str = cov.format_range() if cov else "-"
        dur_str = format_duration(cov.duration_min) if cov else "-"
        print(
            f"{item.room.id:<7} {item.room.full_name:<24} {item.seat_num:<6} "
            f"{cov_str:<16} {dur_str}"
        )

    if args.show_timeline:
        print()
        print(_format_legend(args.ascii))
        for room_id in dict.fromkeys(item.room.id for item in shown):
            room_items = [item for item in shown if item.room.id == room_id]
            room = room_items[0].room
            ruler = render_timeline_ruler(room.open_start, room.open_end)
            print(f"\n[{room.id}] {room.full_name}")
            print(f"      {ruler}")
            for item in room_items:
                bar = render_timeline_bar(
                    room.open_start,
                    room.open_end,
                    item.busy,
                    pause_intervals=room.pause_intervals,
                    ascii_mode=args.ascii,
                )
                cov = covering_free_interval(item.free, start_min, end_min)
                cov_str = f"  ({cov.format_range()}, {format_duration(cov.duration_min)})" if cov else ""
                print(f"  {item.seat_num} {bar}{cov_str}")

    _print_jump_urls([item.room for item in shown], day)
    _print_warnings(warnings)
    return 0


def _cmd_longest(args: argparse.Namespace) -> int:
    day = args.day
    after_min = parse_hhmm(args.after) if args.after else None
    min_duration_min = max(1, int(round(args.min_hours * 60)))

    rooms, occupancy, warnings = _load_rooms_and_occupancy(
        day=day,
        demo=args.demo,
        cookie_file=Path(args.cookie_file) if args.cookie_file else None,
        building=args.building,
        floor=args.floor,
        room_keyword=args.room,
        room_id=args.room_id,
        need_occupancy=True,
    )
    if not rooms:
        print("没有匹配的阅览室。")
        return 0

    availabilities: list[SeatAvailability] = []
    for room in rooms:
        availabilities.extend(
            build_room_availability(room, occupancy.get(room.id, {}), after_min=after_min)
        )

    ranked = rank_longest_free(
        availabilities,
        after_min=after_min,
        min_duration_min=min_duration_min,
    )
    shown = ranked[: max(1, args.top)]

    mode = " [演示模式]" if args.demo else ""
    after_note = f"，自 {format_hhmm(after_min)} 起" if after_min is not None else ""
    print(
        f"最长连续空闲榜（{day}{after_note}，至少 {format_duration(min_duration_min)}）{mode}："
        f"共 {len(ranked)} 座符合"
        + (f"（显示前 {len(shown)} 座）" if len(ranked) > len(shown) else "")
    )
    if not shown:
        print("没有符合条件的座位。")
        _print_warnings(warnings)
        return 0

    print("-" * 86)
    print(f"{'排名':<5} {'房间ID':<7} {'区域':<24} {'座位':<6} {'最长连续空闲':<16} {'时长'}")
    print("-" * 86)
    for idx, item in enumerate(shown, start=1):
        iv = item.longest_free_after if after_min is not None else item.longest_free
        range_str = iv.format_range() if iv else "-"
        dur_str = format_duration(iv.duration_min) if iv else "-"
        print(
            f"{idx:<5} {item.room.id:<7} {item.room.full_name:<24} {item.seat_num:<6} "
            f"{range_str:<16} {dur_str}"
        )

    if shown:
        print()
        print(_format_legend(args.ascii))
        sample_room = shown[0].room
        print(f"      {render_timeline_ruler(sample_room.open_start, sample_room.open_end)}")
        for item in shown[: min(10, len(shown))]:
            bar = render_timeline_bar(
                item.room.open_start,
                item.room.open_end,
                item.busy,
                pause_intervals=item.room.pause_intervals,
                ascii_mode=args.ascii,
            )
            print(f"  {item.seat_num} {bar}  [{item.room.id}] {item.room.full_name}")

    _print_jump_urls([item.room for item in shown], day)
    _print_warnings(warnings)
    return 0


def _cmd_seat(args: argparse.Namespace) -> int:
    day = args.day
    raw_targets = [s.strip() for s in args.seats.split(",") if s.strip()]
    if not raw_targets:
        raise ValueError("请通过 --seats 指定至少一个座位号，例如 --seats 034,035")

    rooms, occupancy, warnings = _load_rooms_and_occupancy(
        day=day,
        demo=args.demo,
        cookie_file=Path(args.cookie_file) if args.cookie_file else None,
        room_keyword=args.room,
        room_id=args.room_id,
        need_occupancy=True,
    )
    if not rooms:
        print("没有匹配的阅览室。")
        return 0

    mode = " [演示模式]" if args.demo else ""
    print(f"指定座位时间轴（{day}）{mode}")
    print(_format_legend(args.ascii))

    matched_rooms: list[RoomInfo] = []
    for room in rooms:
        normalized_targets = [
            t.zfill(room.seat_pad_width) if t.isdigit() else t for t in raw_targets
        ]
        target_set = set(normalized_targets)
        avail_map = {
            item.seat_num: item
            for item in build_room_availability(room, occupancy.get(room.id, {}))
        }
        found = [avail_map[num] for num in normalized_targets if num in avail_map]
        if not found:
            missing = [num for num in normalized_targets if num not in avail_map]
            print(
                f"\n[{room.id}] {room.full_name}：未找到座位 {', '.join(missing)}"
                f"（范围 {room.seat_numbers()[0]}-{room.seat_numbers()[-1]}）"
            )
            continue

        matched_rooms.append(room)
        print(f"\n[{room.id}] {room.full_name}")
        print(f"      {render_timeline_ruler(room.open_start, room.open_end)}")
        for item in found:
            bar = render_timeline_bar(
                room.open_start,
                room.open_end,
                item.busy,
                pause_intervals=room.pause_intervals,
                ascii_mode=args.ascii,
            )
            free_summary = ", ".join(iv.format_range() for iv in item.free) or "无空闲"
            busy_summary = ", ".join(iv.format_range() for iv in item.busy) or "全天无人预约"
            longest_str = (
                f"{item.longest_free.format_range()} ({format_duration(item.longest_free.duration_min)})"
                if item.longest_free
                else "无"
            )
            print(f"  {item.seat_num} {bar}")
            print(f"      已占: {busy_summary}")
            print(f"      空闲: {free_summary} | 最长连续: {longest_str}")

    _print_jump_urls(matched_rooms, day)
    _print_warnings(warnings)
    return 0


def _cmd_probe(args: argparse.Namespace) -> int:
    day = args.day
    room_id = args.room_id
    cookie = load_cookie(cookie_file=Path(args.cookie_file) if args.cookie_file else None)
    client = ChaoxingSeatClient(cookie=cookie, dept_id_enc=DEFAULT_DEPT_ID_ENC)

    print(f"=== 接口探测（{day}，roomId={room_id}）===")
    rooms = client.fetch_rooms(day)
    print(f"room/list 返回成功：{len(rooms)} 个阅览室")

    target_room = next((r for r in rooms if r.id == room_id), None)
    if target_room is not None:
        used_raw = client.fetch_room_full_day_raw(target_room, day)
    else:
        used_raw = client.fetch_room_used_seats_raw(room_id, day, "08:00", "22:30")
    parsed, parse_warnings = parse_used_times_payload(used_raw)
    total_intervals = sum(len(v) for v in parsed.values())
    print(
        f"POST /data/apps/seat/getusedseatnums 返回成功：识别到 {len(parsed)} 个有占用记录的座位，共 {total_intervals} 段区间"
    )
    print("\ngetusedseatnums 脱敏样本：")
    print(json.dumps(sanitize_for_probe(used_raw), ensure_ascii=False, indent=2))
    _print_warnings(parse_warnings)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="延边大学图书馆（超星学习通）座位查询工具（只读查询 + 官方选座直达链接）"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # rooms
    p_rooms = sub.add_parser("rooms", help="查看所有阅览室/自习区列表与开放时间")
    p_rooms.add_argument("--day", default=_today_str(), help="查询日期 YYYY-MM-DD（默认今天）")
    p_rooms.add_argument("--building", help="按场馆名筛选，例如 科技图书馆")
    p_rooms.add_argument("--floor", help="按楼层筛选，例如 3F")
    p_rooms.add_argument("--room", help="按区域关键词筛选")
    p_rooms.add_argument("--demo", action="store_true", help="使用本地演示数据（无需 Cookie）")
    p_rooms.add_argument("--cookie-file", help="指定 Cookie 文件路径")
    p_rooms.set_defaults(func=_cmd_rooms)

    # free
    p_free = sub.add_parser("free", help="跨楼层/全馆查询指定时段内全程空闲的座位")
    p_free.add_argument("--from", dest="time_from", required=True, help="开始时间 HH:MM")
    p_free.add_argument("--to", dest="time_to", required=True, help="结束时间 HH:MM")
    p_free.add_argument("--day", default=_today_str(), help="查询日期 YYYY-MM-DD（默认今天）")
    p_free.add_argument("--building", help="按场馆名筛选")
    p_free.add_argument("--floor", help="按楼层筛选")
    p_free.add_argument("--room", help="按区域关键词筛选")
    p_free.add_argument("--room-id", type=int, help="按房间 ID 精确筛选")
    p_free.add_argument("--limit", type=int, default=30, help="最多显示条数（默认 30）")
    p_free.add_argument("--show-timeline", action="store_true", help="同时显示 30 分钟时间轴")
    p_free.add_argument("--ascii", action="store_true", help="使用纯 ASCII 符号渲染时间轴")
    p_free.add_argument("--demo", action="store_true", help="使用本地演示数据（无需 Cookie）")
    p_free.add_argument("--cookie-file", help="指定 Cookie 文件路径")
    p_free.set_defaults(func=_cmd_free)

    # longest
    p_long = sub.add_parser("longest", help="按最长连续空闲时长排序")
    p_long.add_argument("--day", default=_today_str(), help="查询日期 YYYY-MM-DD（默认今天）")
    p_long.add_argument("--after", help="仅统计从该时间起（HH:MM）的连续空闲")
    p_long.add_argument("--min-hours", type=float, default=1.0, help="最短连续空闲小时数（默认 1.0）")
    p_long.add_argument("--top", type=int, default=20, help="显示前 N 名（默认 20）")
    p_long.add_argument("--building", help="按场馆名筛选")
    p_long.add_argument("--floor", help="按楼层筛选")
    p_long.add_argument("--room", help="按区域关键词筛选")
    p_long.add_argument("--room-id", type=int, help="按房间 ID 精确筛选")
    p_long.add_argument("--ascii", action="store_true", help="使用纯 ASCII 符号渲染时间轴")
    p_long.add_argument("--demo", action="store_true", help="使用本地演示数据（无需 Cookie）")
    p_long.add_argument("--cookie-file", help="指定 Cookie 文件路径")
    p_long.set_defaults(func=_cmd_longest)

    # seat
    p_seat = sub.add_parser("seat", help="查看指定座位的全天占用/空闲时间轴")
    p_seat.add_argument("--seats", required=True, help="座位号列表，逗号分隔，例如 034,035")
    p_seat.add_argument("--room-id", type=int, help="房间 ID，例如 4906")
    p_seat.add_argument("--room", help="区域关键词")
    p_seat.add_argument("--day", default=_today_str(), help="查询日期 YYYY-MM-DD（默认今天）")
    p_seat.add_argument("--ascii", action="store_true", help="使用纯 ASCII 符号渲染时间轴")
    p_seat.add_argument("--demo", action="store_true", help="使用本地演示数据（无需 Cookie）")
    p_seat.add_argument("--cookie-file", help="指定 Cookie 文件路径")
    p_seat.set_defaults(func=_cmd_seat)

    # probe
    p_probe = sub.add_parser("probe", help="探测真实接口并返回脱敏 JSON 样本（07:45 开放后核对用）")
    p_probe.add_argument("--room-id", type=int, default=4906, help="要探测的房间 ID（默认 4906）")
    p_probe.add_argument("--day", default=_today_str(), help="查询日期 YYYY-MM-DD（默认今天）")
    p_probe.add_argument("--cookie-file", help="指定 Cookie 文件路径")
    p_probe.set_defaults(func=_cmd_probe)

    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_utf8_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, RuntimeError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
