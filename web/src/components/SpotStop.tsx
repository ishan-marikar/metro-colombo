import { useId } from "react";
import { Footprints } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { towardsPlaces } from "../lib/towards";
import { distanceLabel, minutesLabel, towards } from "../i18n";
import { usePlaceName } from "../lib/placeNames";
import { walkMinutesFor } from "../lib/journeyTimes";
import type { SpotAccess } from "../lib/spot";
import { stopName, type Language } from "../types";

/** Which stop stands for a chosen place, how far it is, and a way to override it. */
export function SpotStop({
  access,
  pick,
  language,
  onPick,
}: {
  access: SpotAccess;
  pick: string | null;
  language: Language;
  onPick: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const id = useId();
  const place = usePlaceName();
  const { options } = access;
  if (!options.length) return null;
  const verified = options[0].verified;
  return (
    <div className="pb-1 text-sm text-muted">
      <label htmlFor={id} className="flex items-center gap-1.5">
        <Footprints size={15} className="shrink-0" aria-hidden="true" />
        <span className="sr-only">{t`Bus stop for this place`}</span>
        <select
          id={id}
          className="min-h-11 min-w-0 flex-1 truncate bg-transparent font-semibold text-ink"
          value={pick ?? ""}
          onChange={(event) => onPick(event.target.value)}
        >
          {options.length > 1 && (
            <option value="">{t`Best of the closest stops`}</option>
          )}
          {options.map(({ stop, meters, towards: ends }) => {
            const shown = towardsPlaces(
              ends.map(place),
              stopName(stop, language),
            );
            const name = [
              stopName(stop, language),
              shown.length && towards(i18n, shown.join(" / ")),
            ]
              .filter(Boolean)
              .join(" · ");
            const distance = distanceLabel(i18n, meters);
            const walk = minutesLabel(i18n, walkMinutesFor(meters));
            return (
              <option key={stop.id} value={options.length > 1 ? stop.id : ""}>
                {verified
                  ? t`${name} · ${walk} walk`
                  : t`${name} · nearby, ${distance} in a straight line`}
              </option>
            );
          })}
        </select>
      </label>
      {!verified && (
        <p className="pb-1 leading-normal">
          {t`We couldn’t confirm a walking path. Check the map before you set off.`}
        </p>
      )}
    </div>
  );
}
