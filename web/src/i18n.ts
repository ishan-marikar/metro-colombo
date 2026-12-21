import { i18n, type I18n } from "@lingui/core";
import { msg, plural, t } from "@lingui/core/macro";
import { messages as en } from "./locales/en/messages.po";
import { messages as si } from "./locales/si/messages.po";
import { messages as ta } from "./locales/ta/messages.po";
import { messages as hi } from "./locales/hi/messages.po";
import { messages as ru } from "./locales/ru/messages.po";
import { messages as zh } from "./locales/zh/messages.po";
import { messages as de } from "./locales/de/messages.po";
import { messages as fr } from "./locales/fr/messages.po";
import { messages as ja } from "./locales/ja/messages.po";
import { messages as la } from "./locales/la/messages.po";
import { COLOMBO_OFFSET_MS, isLanguage, type Language } from "./types";

i18n.load({ en, si, ta, hi, ru, zh, de, fr, ja, la });

export { i18n };

export function towards(i18n: I18n, place: string): string {
  return t(i18n)`Towards ${place}`;
}

export function distanceLabel(i18n: I18n, meters: number): string {
  if (meters < 1000) {
    const metres = Math.round(meters);
    return t(i18n)`${metres} m`;
  }
  const km = (meters / 1000).toFixed(1);
  return t(i18n)`${km} km`;
}

export function minutesLabel(i18n: I18n, value: number): string {
  const minutes = Math.round(value);
  return t(i18n)`${minutes} min`;
}

// Month and weekday names come from the catalogs because Chrome has no Sinhala date data and Safari uses traditional month names that belong on a Poya calendar.
const WEEKDAYS = [
  msg({ message: "Sun", context: "weekday" }),
  msg({ message: "Mon", context: "weekday" }),
  msg({ message: "Tue", context: "weekday" }),
  msg({ message: "Wed", context: "weekday" }),
  msg({ message: "Thu", context: "weekday" }),
  msg({ message: "Fri", context: "weekday" }),
  msg({ message: "Sat", context: "weekday" }),
];
const MONTHS = [
  msg({ message: "Jan", context: "month" }),
  msg({ message: "Feb", context: "month" }),
  msg({ message: "Mar", context: "month" }),
  msg({ message: "Apr", context: "month" }),
  msg({ message: "May", context: "month" }),
  msg({ message: "Jun", context: "month" }),
  msg({ message: "Jul", context: "month" }),
  msg({ message: "Aug", context: "month" }),
  msg({ message: "Sep", context: "month" }),
  msg({ message: "Oct", context: "month" }),
  msg({ message: "Nov", context: "month" }),
  msg({ message: "Dec", context: "month" }),
];

export function dateLabel(i18n: I18n, isoDay: string): string {
  const date = new Date(`${isoDay}T00:00:00Z`);
  const weekday = i18n._(WEEKDAYS[date.getUTCDay()]);
  const day = date.getUTCDate();
  const month = i18n._(MONTHS[date.getUTCMonth()]);
  return t(i18n)({
    message: `${weekday}, ${day} ${month}`,
    comment: "Short travel date, e.g. Sat, 10 Oct",
  });
}

export function timeLabel(i18n: I18n, value: string): string {
  const colombo = new Date(Date.parse(value) + COLOMBO_OFFSET_MS);
  const hours = colombo.getUTCHours();
  const hour = hours % 12 || 12;
  const minute = String(colombo.getUTCMinutes()).padStart(2, "0");
  const period = hours < 12 ? t(i18n)`AM` : t(i18n)`PM`;
  return t(i18n)({
    message: `${hour}:${minute} ${period}`,
    comment: "Clock time; period is AM or PM",
  });
}

function clock(i18n: I18n, at: number) {
  const colombo = new Date(at + COLOMBO_OFFSET_MS);
  const hours = colombo.getUTCHours();
  return {
    hour: hours % 12 || 12,
    minute: String(colombo.getUTCMinutes()).padStart(2, "0"),
    period: hours < 12 ? t(i18n)`AM` : t(i18n)`PM`,
  };
}

const MINUTE_MS = 60_000;

export function timeRangeLabel(
  i18n: I18n,
  early: number,
  late: number,
): string {
  const from = Math.round(early / MINUTE_MS) * MINUTE_MS;
  const to = Math.round(late / MINUTE_MS) * MINUTE_MS;
  if (from >= to) return timeLabel(i18n, new Date(from).toISOString());
  const start = clock(i18n, from);
  const end = clock(i18n, to);
  if (start.period !== end.period) {
    const first = timeLabel(i18n, new Date(from).toISOString());
    const last = timeLabel(i18n, new Date(to).toISOString());
    return t(i18n)({
      message: `${first}–${last}`,
      comment: "Range of two clock times a bus is likely to arrive between",
    });
  }
  const { hour, minute, period } = start;
  const endHour = end.hour;
  const endMinute = end.minute;
  return t(i18n)({
    message: `${hour}:${minute}–${endHour}:${endMinute} ${period}`,
    comment:
      "Range of two clock times in the same half of the day; period is AM or PM",
  });
}

export type Countdown =
  | { kind: "now" }
  | { kind: "in"; minutes: number }
  | { kind: "left"; minutes: number }
  | { kind: "clock" };

// Past this, "Leaves in 75 min" is harder to read than "6:30 AM".
const COUNTDOWN_LIMIT_MIN = 60;

export function countdown(departure: number, now: number): Countdown {
  const ms = departure - now;
  // Rounded down while waiting, so the bus never turns up sooner than promised.
  if (ms >= 0) {
    const minutes = Math.floor(ms / 60_000);
    if (minutes === 0) return { kind: "now" };
    return minutes < COUNTDOWN_LIMIT_MIN
      ? { kind: "in", minutes }
      : { kind: "clock" };
  }
  const minutes = Math.floor(-ms / 60_000);
  return minutes === 0 ? { kind: "now" } : { kind: "left", minutes };
}

export function countdownLabel(i18n: I18n, value: Countdown): string | null {
  switch (value.kind) {
    case "now":
      return t(i18n)`Leaves now`;
    case "in":
      return t(i18n)({
        message: plural(value.minutes, {
          one: "Leaves in # min",
          other: "Leaves in # min",
        }),
      });
    case "left":
      return t(i18n)({
        message: plural(value.minutes, {
          one: "Left # min ago",
          other: "Left # min ago",
        }),
      });
    case "clock":
      return null;
  }
}

export function preferredLanguage(
  languages: readonly string[],
): Language | undefined {
  for (const tag of languages) {
    const base = tag.toLowerCase().split(/[-_]/)[0];
    if (isLanguage(base)) return base;
  }
  return undefined;
}
