from enum import IntEnum, StrEnum


class Status(IntEnum):
    NORMAL = 1
    ABNORMAL = 0
    MAINTENANCE = 2  # maintenance
    DND = 3  # do_not_disturb
    CHANGE_DETECTED = 4
    PAUSED = 5  # check skipped (check_enabled effective false)
    MUTED = 6  # optional history marker when notify suppressed
    UNKNOWN = 7  # gap / staleness placeholder, see staleness.py


class MessagePrefix(StrEnum):
    MSG_NORMAL = "[ 🟢 Normal ] - "
    MSG_ABNORMAL = "[ 🔴 Abnormal ] - "
    MSG_MAINTENANCE = "[ 🔵 Maintenance ] - "
    MSG_DND = "[ 🟠 DoNotDisturb ] - "
    MSG_CHANGE_DETECTED = "[ 🟣 Change Detected ] - "
    MSG_PAUSED = "[ ⏸️ Paused ] - "
    MSG_MUTED = "[ 🔇 Muted ] - "
    MSG_UNKNOWN = "[ ⚪️ UNKNOWN ] - "  # gap / staleness placeholder, see staleness.py


STATUS_TO_PREFIX: dict[Status, MessagePrefix] = {
    Status.NORMAL: MessagePrefix.MSG_NORMAL,
    Status.ABNORMAL: MessagePrefix.MSG_ABNORMAL,
    Status.MAINTENANCE: MessagePrefix.MSG_MAINTENANCE,
    Status.DND: MessagePrefix.MSG_DND,
    Status.CHANGE_DETECTED: MessagePrefix.MSG_CHANGE_DETECTED,
    Status.PAUSED: MessagePrefix.MSG_PAUSED,
    Status.MUTED: MessagePrefix.MSG_MUTED,
    Status.UNKNOWN: MessagePrefix.MSG_UNKNOWN,
}


def message_prefix(status: int | Status) -> str:
    try:
        st = Status(int(status))
    except ValueError:
        return str(MessagePrefix.MSG_ABNORMAL)
    return str(STATUS_TO_PREFIX.get(st, MessagePrefix.MSG_ABNORMAL))
