export const fullDayShift = 'Full Day / 24 hours';
export const dayMs = 86_400_000;
export const validShiftTime = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const dayMinutes = 24 * 60;
const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function shiftHours(shift, timing) {
  if (shift === fullDayShift) return [0, dayMinutes];
  if (!validShiftTime(timing?.start) || !validShiftTime(timing?.end) || timing.start === timing.end) return null;
  const start = minutes(timing.start);
  const end = minutes(timing.end);
  return [start, end < start ? end + dayMinutes : end];
}

export function shiftDateAt(shift, timing, date, time) {
  const hours = shiftHours(shift, timing);
  if (!hours || !validShiftTime(time)) return null;
  const [start, end] = hours;
  const current = minutes(time);
  if (current >= start && current < end) return date;
  if (current + dayMinutes < end) {
    return new Date(Date.parse(date) - dayMs).toISOString().slice(0, 10);
  }
  return null;
}

export function bookingsOverlap(first, firstTiming, second, secondTiming) {
  const firstStart = Date.parse(first.validFrom);
  const firstEnd = Date.parse(first.validUntil);
  const secondStart = Date.parse(second.validFrom);
  const secondEnd = Date.parse(second.validUntil);
  const sameDate = firstStart <= secondEnd && secondStart <= firstEnd;
  if (sameDate && (first.shift === fullDayShift || second.shift === fullDayShift)) {
    return true;
  }

  const firstHours = shiftHours(first.shift, firstTiming);
  const secondHours = shiftHours(second.shift, secondTiming);
  if (!firstHours || !secondHours) {
    return sameDate && first.shift === second.shift;
  }

  // Each shift repeats daily and can extend into the following calendar date.
  return [-1, 0, 1].some((offset) => {
    const dayOffset = offset * dayMs;
    const minuteOffset = offset * dayMinutes;
    return firstStart + dayOffset <= secondEnd && secondStart <= firstEnd + dayOffset &&
      firstHours[0] < secondHours[1] + minuteOffset && secondHours[0] + minuteOffset < firstHours[1];
  });
}
