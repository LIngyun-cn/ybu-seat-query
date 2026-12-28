"""单元测试：时间区间、时间轴渲染、真实响应解析与脱敏逻辑。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from ybu_seat.client import (
    DEFAULT_DEPT_ID_ENC,
    parse_disabled_seats_from_room_info,
    parse_room_item,
    parse_used_times_payload,
    sanitize_for_probe,
)
from ybu_seat.models import TimeInterval, format_hhmm, parse_hhmm
from ybu_seat.timeline import (
    compute_free_intervals,
    is_fully_free,
    longest_free_interval,
    merge_intervals,
    render_timeline_bar,
    render_timeline_ruler,
)


class TestTimeModels(unittest.TestCase):
    def test_parse_and_format_hhmm(self) -> None:
        self.assertEqual(parse_hhmm("00:00"), 0)
        self.assertEqual(parse_hhmm("08:30"), 510)
        self.assertEqual(parse_hhmm("22:30"), 1350)
        self.assertEqual(parse_hhmm("24:00"), 1440)
        self.assertEqual(format_hhmm(510), "08:30")
        self.assertEqual(format_hhmm(1350), "22:30")
        with self.assertRaises(ValueError):
            parse_hhmm("25:00")
        with self.assertRaises(ValueError):
            parse_hhmm("12:60")
        with self.assertRaises(ValueError):
            parse_hhmm("bad")


class TestTimeline(unittest.TestCase):
    def test_merge_intervals(self) -> None:
        ivs = [
            TimeInterval(parse_hhmm("09:00"), parse_hhmm("11:00")),
            TimeInterval(parse_hhmm("10:30"), parse_hhmm("12:00")),
            TimeInterval(parse_hhmm("12:00"), parse_hhmm("13:00")),
            TimeInterval(parse_hhmm("15:00"), parse_hhmm("16:00")),
        ]
        merged = merge_intervals(ivs)
        self.assertEqual(
            [iv.format_range() for iv in merged],
            ["09:00-13:00", "15:00-16:00"],
        )

    def test_compute_free_and_is_fully_free(self) -> None:
        busy = [
            TimeInterval(parse_hhmm("08:00"), parse_hhmm("10:00")),
            TimeInterval(parse_hhmm("14:00"), parse_hhmm("16:00")),
        ]
        pauses = [TimeInterval(parse_hhmm("12:00"), parse_hhmm("12:30"))]
        free = compute_free_intervals(parse_hhmm("08:00"), parse_hhmm("22:30"), busy, pauses)
        self.assertEqual(
            [iv.format_range() for iv in free],
            ["10:00-12:00", "12:30-14:00", "16:00-22:30"],
        )
        self.assertTrue(is_fully_free(free, parse_hhmm("17:00"), parse_hhmm("21:00")))
        self.assertFalse(is_fully_free(free, parse_hhmm("11:30"), parse_hhmm("13:00")))

    def test_longest_free_interval(self) -> None:
        free = [
            TimeInterval(parse_hhmm("08:00"), parse_hhmm("11:00")),
            TimeInterval(parse_hhmm("13:00"), parse_hhmm("16:00")),
            TimeInterval(parse_hhmm("18:00"), parse_hhmm("20:00")),
        ]
        # 时长相同（3h），取最早开始的
        best = longest_free_interval(free)
        self.assertIsNotNone(best)
        self.assertEqual(best.format_range(), "08:00-11:00")

        after = longest_free_interval(free, after_min=parse_hhmm("10:00"))
        self.assertIsNotNone(after)
        self.assertEqual(after.format_range(), "13:00-16:00")

    def test_render_timeline_bar_and_ruler(self) -> None:
        open_s = parse_hhmm("08:00")
        open_e = parse_hhmm("12:00")
        busy = [TimeInterval(parse_hhmm("09:00"), parse_hhmm("10:30"))]
        pauses = [TimeInterval(parse_hhmm("11:30"), parse_hhmm("12:00"))]
        bar_ascii = render_timeline_bar(open_s, open_e, busy, pauses, step_min=30, ascii_mode=True)
        bar_uni = render_timeline_bar(open_s, open_e, busy, pauses, step_min=30, ascii_mode=False)
        ruler = render_timeline_ruler(open_s, open_e, step_min=30)
        self.assertEqual(bar_ascii, "..###..x")
        self.assertEqual(bar_uni, "░░███░░·")
        self.assertEqual(len(ruler), len(bar_ascii))
        self.assertTrue(ruler.startswith("08"))
        self.assertEqual(ruler[4:6], "10")


class TestClientParsing(unittest.TestCase):
    def test_parse_real_ybu_room_item(self) -> None:
        sample = {
            "id": 4906,
            "capacity": 256,
            "startSeatNum": 1,
            "firstLevelName": "科技图书馆",
            "secondLevelName": " 2F ",
            "thirdLevelName": "智慧学习空间",
            "reserveBeforeTime": "07:45",
            "status": 0,
            "planUrl": "http://pan-yz.chaoxing.com/thumbnail/origin/058d37f63d9f3a28ab27a5984c64e1b6",
            "seatSpecialTime": {
                "friStartTime": "08:00",
                "friEndTime": "22:30",
                "friPauseTimes": [],
                "tuesStartTime": "08:30",
                "tuesEndTime": "22:00",
                "thurStartTime": "09:00",
                "thurEndTime": "21:30",
            },
        }
        # 2026-12-25 是周五
        fri_room = parse_room_item(sample, day="2026-12-25", dept_id_enc=DEFAULT_DEPT_ID_ENC)
        self.assertEqual(fri_room.id, 4906)
        self.assertEqual(fri_room.floor, "2F")
        self.assertEqual(fri_room.full_name, "科技图书馆 2F 智慧学习空间")
        self.assertEqual(format_hhmm(fri_room.open_start), "08:00")
        self.assertEqual(format_hhmm(fri_room.open_end), "22:30")
        self.assertEqual(fri_room.seat_numbers()[0], "001")
        self.assertEqual(fri_room.seat_numbers()[-1], "256")
        self.assertIn("id=4906", fri_room.select_url("2026-12-25"))
        self.assertIn(DEFAULT_DEPT_ID_ENC, fri_room.select_url("2026-12-25"))

        # 验证 tues / thur 键名
        tues_room = parse_room_item(sample, day="2026-12-22", dept_id_enc=DEFAULT_DEPT_ID_ENC)
        self.assertEqual(format_hhmm(tues_room.open_start), "08:30")
        self.assertEqual(format_hhmm(tues_room.open_end), "22:00")
        thur_room = parse_room_item(sample, day="2026-12-24", dept_id_enc=DEFAULT_DEPT_ID_ENC)
        self.assertEqual(format_hhmm(thur_room.open_start), "09:00")
        self.assertEqual(format_hhmm(thur_room.open_end), "21:30")

    def test_parse_used_times_list_hhmm(self) -> None:
        payload = {
            "success": True,
            "data": [
                {"seatNum": "34", "startTime": "08:00", "endTime": "11:30"},
                {"seatNum": 34, "beginTime": "2026-12-25 14:00", "endTime": "2026-12-25 17:00"},
            ],
        }
        occ, warnings = parse_used_times_payload(payload)
        self.assertEqual(warnings, [])
        self.assertEqual(
            [iv.format_range() for iv in occ["034"]],
            ["08:00-11:30", "14:00-17:00"],
        )

    def test_parse_used_times_epoch_ms(self) -> None:
        tz8 = timezone(timedelta(hours=8))
        s_ms = int(datetime(2026, 12, 25, 9, 30, tzinfo=tz8).timestamp() * 1000)
        e_ms = int(datetime(2026, 12, 25, 12, 0, tzinfo=tz8).timestamp() * 1000)
        payload = {"success": True, "data": [{"seatId": 7, "startTime": s_ms, "endTime": e_ms}]}
        occ, warnings = parse_used_times_payload(payload)
        self.assertEqual(warnings, [])
        self.assertEqual([iv.format_range() for iv in occ["007"]], ["09:30-12:00"])

    def test_parse_used_times_dict_form(self) -> None:
        payload = {
            "success": True,
            "data": {
                "5": ["08:00-10:00", {"start": "13:00", "end": "15:30"}],
            },
        }
        occ, warnings = parse_used_times_payload(payload)
        self.assertEqual(warnings, [])
        self.assertEqual(
            [iv.format_range() for iv in occ["005"]],
            ["08:00-10:00", "13:00-15:30"],
        )

    def test_parse_used_seat_nums_reserves_payload(self) -> None:
        payload = {
            "success": True,
            "data": {
                "seatReserves": [
                    {
                        "deptId": 21132,
                        "id": 1,
                        "roomId": 4906,
                        "seatNum": "233",
                        "startTime": 1798158600000,
                        "endTime": 1798194600000,
                        "status": 1,
                        "uid": 100001,
                    },
                    {
                        "deptId": 21132,
                        "id": 2,
                        "roomId": 4906,
                        "seatNum": "021",
                        "startTime": 1798182000000,
                        "endTime": 1798209000000,
                        "status": 0,
                        "uid": 100002,
                    },
                ]
            },
        }
        occ, warnings = parse_used_times_payload(payload)
        self.assertEqual(warnings, [])
        self.assertEqual([iv.format_range() for iv in occ["233"]], ["08:30-18:30"])
        self.assertEqual([iv.format_range() for iv in occ["021"]], ["15:00-22:30"])
        cleaned = sanitize_for_probe(payload)
        self.assertEqual(cleaned["data"]["seatReserves"][0]["uid"], "<redacted>")
        self.assertEqual(cleaned["data"]["seatReserves"][0]["seatNum"], "233")

    def test_sanitize_for_probe(self) -> None:
        raw = {
            "success": True,
            "data": [
                {
                    "roomId": 4906,
                    "firstLevelName": "科技图书馆",
                    "seatName": "034",
                    "uid": 123456,
                    "userName": "张三",
                    "token": "secret",
                    "startTime": "08:00",
                    "endTime": "11:00",
                },
                {"roomId": 4906, "seatNum": "002"},
                {"roomId": 4906, "seatNum": "003"},
                {"roomId": 4906, "seatNum": "004"},
            ],
        }
        cleaned = sanitize_for_probe(raw)
        first = cleaned["data"][0]
        self.assertEqual(first["roomId"], 4906)
        self.assertEqual(first["firstLevelName"], "科技图书馆")
        self.assertEqual(first["seatName"], "034")
        self.assertEqual(first["uid"], "<redacted>")
        self.assertEqual(first["userName"], "<redacted>")
        self.assertEqual(first["token"], "<redacted>")
        self.assertEqual(len(cleaned["data"]), 4)
        self.assertIn("truncated", cleaned["data"][3])

    def test_parse_disabled_seats_from_room_info(self) -> None:
        raw = {
            "success": True,
            "data": {
                "seatAttributes": [
                    {"id": 718874, "roomId": 4906, "seatNum": "217", "isReserve": 0},
                    {"id": 718875, "roomId": 4906, "seatNum": "218", "isReserve": 0},
                    {"id": 718876, "roomId": 4906, "seatNum": "001", "isReserve": 1},
                    {"id": 718877, "roomId": 4906, "seatNum": "219", "isReserve": "0"},
                ]
            },
        }
        self.assertEqual(parse_disabled_seats_from_room_info(raw), ["217", "218", "219"])


if __name__ == "__main__":
    unittest.main()
