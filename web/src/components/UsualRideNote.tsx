import { History } from "lucide-react";
import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { dateLabel, minutesLabel, timeLabel } from "../i18n";
import type { UsualRide } from "../lib/rideHistory";
import { COLOMBO_OFFSET_MS, stopName, type Language } from "../types";

// Less than this is the ordinary spread between two buses.
const NOTABLE_MIN = 5;

export function UsualRideNote({
  usual: found,
  language,
}: {
  usual: UsualRide;
  language: Language;
}) {
  const { t, i18n } = useLingui();
  const { usual, today } = found;
  const from = stopName(found.from, language);
  const to = stopName(found.to, language);
  const typical = minutesLabel(i18n, usual.median);
  const quick = minutesLabel(i18n, usual.p10);
  const slow = minutesLabel(i18n, usual.p90);
  const clock = (hour: number) =>
    timeLabel(
      i18n,
      new Date(hour * 3_600_000 - COLOMBO_OFFSET_MS).toISOString(),
    );
  const start = clock(usual.from);
  const end = clock(usual.to);
  const since = dateLabel(i18n, found.since);
  const through = dateLabel(i18n, found.through);
  const { rides, steady, dates } = usual;
  const gap = usual.gap_median && minutesLabel(i18n, usual.gap_median);
  const longGap = usual.gap_p90 && minutesLabel(i18n, usual.gap_p90);
  const daysCounted = {
    weekday: t`Weekdays`,
    saturday: t`Saturdays`,
    sunday: t`Sundays`,
    holiday: t`Public holidays`,
  }[usual.days];
  const tookToday = today && minutesLabel(i18n, today.minutes);
  const off = today && minutesLabel(i18n, Math.abs(today.over));
  const ago = today && minutesLabel(i18n, today.ago);
  const scale = (minutes: number) => `${(minutes / (usual.p90 * 1.1)) * 100}%`;

  return (
    <div className="mt-3 rounded-md border border-line bg-card px-3 py-2.5 text-sm leading-normal">
      <p className="flex gap-1.5 font-semibold">
        <History size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
        {t`${from} to ${to} usually takes ${typical}`}
      </p>
      <div className="relative my-2 h-1.5 rounded-full bg-field" aria-hidden>
        <span
          className="absolute inset-y-0 rounded-full bg-line-strong"
          style={{
            left: scale(usual.p10),
            width: scale(usual.p90 - usual.p10),
          }}
        />
        <span
          className="absolute -inset-y-0.5 w-1 -translate-x-1/2 rounded-full bg-ink"
          style={{ left: scale(usual.median) }}
        />
      </div>
      <p className="text-muted">
        {t`Most rides take between ${quick} and ${slow}.`}
      </p>
      {today && (
        <p
          className={`mt-1 ${today.over >= NOTABLE_MIN ? "font-semibold text-warning" : ""}`}
        >
          {today.over >= NOTABLE_MIN
            ? t`Buses are slower today: the latest rides took ${tookToday}, ${off} more than usual.`
            : today.over <= -NOTABLE_MIN
              ? t`Buses are quicker today: the latest rides took ${tookToday}, ${off} less than usual.`
              : t`Today looks normal: the latest rides took ${tookToday}.`}{" "}
          <span className="font-normal text-muted">
            {t({
              message: plural(today.rides, {
                one: `# ride, finished ${ago} ago.`,
                other: `# rides, the last finished ${ago} ago.`,
              }),
            })}
          </span>
        </p>
      )}
      <details className="mt-1 text-muted">
        <summary className="inline-flex min-h-11 cursor-pointer items-center font-semibold text-ink underline underline-offset-2">
          {t`Where this comes from`}
        </summary>
        <ul className="list-disc space-y-1 pb-1 pl-4.5">
          <li>
            {t`${rides} rides on ${dates} days, worked out from bus positions.`}
          </li>
          <li>
            {t`${daysCounted}, leaving between ${start} and ${end}, ${since} to ${through}.`}
          </li>
          <li>{t`${steady} of ${rides} were within 10 min of the usual time.`}</li>
          {gap && longGap && (
            <li>
              {t`A bus came about every ${gap}. One wait in ten was over ${longGap}.`}
            </li>
          )}
          <li>{t`This is time on the bus only, without waiting or walking.`}</li>
        </ul>
      </details>
    </div>
  );
}
