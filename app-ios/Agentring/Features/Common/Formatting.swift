import Foundation

/// Times in the log style: 24 h, zero padded, so columns line up and 03:12 is never ambiguous.
enum Clock {
    static func date(ms: Int64) -> Date {
        Date(timeIntervalSince1970: TimeInterval(ms) / 1000)
    }

    static func time(_ date: Date) -> String {
        date.formatted(Date.VerbatimFormatStyle(
            format: "\(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits)",
            timeZone: .current, calendar: .current))
    }

    static func time(ms: Int64) -> String { time(date(ms: ms)) }

    /// "14:05" today, "12 Oct 14:05" otherwise.
    static func stamp(ms: Int64) -> String {
        let d = date(ms: ms)
        if Calendar.current.isDateInToday(d) { return time(d) }
        return d.formatted(.dateTime.day().month(.abbreviated)) + " " + time(d)
    }

    static func duration(ms: Int64) -> String {
        Duration.milliseconds(ms).formatted(.time(pattern: ms >= 3_600_000 ? .hourMinuteSecond : .minuteSecond))
    }
}
