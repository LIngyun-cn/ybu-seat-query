"""核心数据模型与时间工具。"""

from __future__ import annotations

from dataclasses import dataclass, field


def parse_hhmm(text: str) -> int:
    """将 'HH:MM' 解析为自 00:00 起的分钟数，允许范围 00:00..24:00。"""
    cleaned = text.strip()
    parts = cleaned.split(":")
    if len(parts) != 2:
        raise ValueError(f"时间格式无效，应为 HH:MM：{text!r}")
    try:
        hour = int(parts[0])
        minute = int(parts[1])
    except ValueError as exc:
        raise ValueError(f"时间格式无效，应为 HH:MM：{text!r}") from exc

    if hour == 24 and minute == 0:
        return 24 * 60
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError(f"时间超出范围 00:00..24:00：{text!r}")
    return hour * 60 + minute


def format_hhmm(minutes: int) -> str:
    """将自 00:00 起的分钟数格式化为 'HH:MM'。"""
    if not (0 <= minutes <= 24 * 60):
        raise ValueError(f"分钟数超出范围 0..1440：{minutes}")
    hour, minute = divmod(minutes, 60)
    return f"{hour:02d}:{minute:02d}"


def format_duration(minutes: int) -> str:
    """将时长（分钟）格式化为简洁的小时字符串，例如 3.5h。"""
    hours = minutes / 60.0
    if abs(hours - round(hours)) < 1e-6:
        return f"{int(round(hours))}h"
    return f"{hours:.1f}h"


@dataclass(frozen=True)
class TimeInterval:
    """半开时间区间 [start_min, end_min)，单位为自 00:00 起的分钟数。"""

    start_min: int
    end_min: int

    def __post_init__(self) -> None:
        if self.end_min < self.start_min:
            raise ValueError(
                f"时间区间结束早于开始：{format_hhmm(self.start_min)}-{format_hhmm(self.end_min)}"
            )

    @property
    def duration_min(self) -> int:
        return self.end_min - self.start_min

    def format_range(self) -> str:
        return f"{format_hhmm(self.start_min)}-{format_hhmm(self.end_min)}"


@dataclass
class RoomInfo:
    """阅览室/自习区元数据。"""

    id: int
    building: str
    floor: str
    name: str
    capacity: int
    start_seat_num: int
    open_start: int
    open_end: int
    pause_intervals: list[TimeInterval] = field(default_factory=list)
    reserve_before_time: str = ""
    status: int = 0
    plan_url: str = ""
    dept_id_enc: str = "98df8bfefd90a91e"

    @property
    def full_name(self) -> str:
        return " ".join(p for p in (self.building, self.floor, self.name) if p)

    @property
    def seat_pad_width(self) -> int:
        end_num = self.start_seat_num + max(self.capacity - 1, 0)
        return max(3, len(str(end_num)))

    def seat_numbers(self) -> list[str]:
        width = self.seat_pad_width
        return [
            f"{n:0{width}d}"
            for n in range(self.start_seat_num, self.start_seat_num + self.capacity)
        ]

    def select_url(self, day: str) -> str:
        return (
            f"https://office.chaoxing.com/front/third/apps/seat/select"
            f"?id={self.id}&day={day}&backLevel=2&fidEnc={self.dept_id_enc}"
        )


@dataclass
class SeatAvailability:
    """单个座位在某一天的占用/空闲分析结果。"""

    room: RoomInfo
    seat_num: str
    busy: list[TimeInterval]
    free: list[TimeInterval]
    longest_free: TimeInterval | None
    longest_free_after: TimeInterval | None
