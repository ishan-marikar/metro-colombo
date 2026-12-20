import { useEffect, useId, useRef, useState } from "react";
import { LocateFixed, Star, X } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { distanceLabel, minutesLabel, towards } from "../i18n";
import { usePlaceName } from "../lib/placeNames";
import { walkMinutesFor } from "../lib/journeyTimes";
import { LABEL_LIMIT } from "../lib/savedPlaces";
import type { Spot, StopOption } from "../lib/spot";
import type { Point } from "../lib/walking";
import { stopName, type CatalogStop, type Language } from "../types";
import type { ReactNode } from "react";
import { Button } from "./ui/Button";
import { cardClass } from "./ui/Card";
import { IconButton } from "./ui/IconButton";

const FLOATING = `absolute bottom-7.5 left-7.5 z-20 max-h-[calc(100%-60px)] w-92 overflow-y-auto p-5 shadow-card ${cardClass()}`;

export interface PlaceChoice {
  /** Null when the place is a bus stop itself. */
  spot: Spot | null;
  stopId: string;
  label: string;
  star: boolean;
}

/** Confirms where a place is on the map and which stop serves it, before it's used or saved. */
export function PlaceSheet({
  title,
  confirmLabel,
  saving,
  initialLabel,
  point,
  chosen,
  options,
  search,
  inline,
  language,
  onLocate,
  onConfirm,
  onClose,
}: {
  title: string;
  confirmLabel: string;
  /** Home, Work or an edit, which are kept without asking about a star. */
  saving: boolean;
  initialLabel: string;
  point: Point | null;
  /** A stop or public place found by searching, until the map moves away from it. */
  chosen: { stop: CatalogStop; spot: Spot | null } | null;
  options: readonly StopOption[];
  search: ReactNode;
  inline: boolean;
  language: Language;
  onLocate: () => Promise<boolean>;
  onConfirm: (choice: PlaceChoice) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useLingui();
  const place = usePlaceName();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [label, setLabel] = useState(initialLabel);
  const [star, setStar] = useState(false);
  const [stopId, setStopId] = useState<string | null>(null);
  const [locating, setLocating] = useState<"idle" | "busy" | "failed">("idle");
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    // Kept from the first run: a second (Strict Mode) run would find the heading focused.
    opener.current ??= document.activeElement;
    heading.current?.focus({ preventScroll: true });
    return () => {
      // After the close renders: on phones the opener was hidden under the sheet.
      requestAnimationFrame(() => {
        const target = opener.current;
        if (
          document.activeElement === document.body &&
          target instanceof HTMLElement &&
          target.isConnected
        )
          target.focus({ preventScroll: true });
      });
    };
  }, []);
  const stopOnly = chosen !== null && chosen.spot === null;
  const selected = stopOnly
    ? chosen.stop.id
    : (options.find((option) => option.stop.id === stopId)?.stop.id ??
      options[0]?.stop.id);
  const pinName = label.trim() || t`Pinned place`;

  const confirm = () => {
    if (!selected || (!point && !chosen)) return;
    const spot: Spot | null = chosen
      ? chosen.spot
      : { kind: "pin", name: pinName, ...point! };
    onConfirm({ spot, stopId: selected, label, star });
  };

  // High up on phones, where the lower half of the sheet starts off screen.
  const confirmButton = (
    <Button
      variant="primary"
      block
      className="mt-3"
      disabled={!selected || (!point && !chosen)}
      onClick={confirm}
    >
      {confirmLabel}
    </Button>
  );

  return (
    <section
      className={inline ? "relative px-4 pt-1 pb-6" : FLOATING}
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}
    >
      <IconButton
        variant="plain"
        className={`absolute ${inline ? "top-0 right-2" : "top-2.5 right-2.5"}`}
        label={t`Close`}
        onClick={onClose}
      >
        <X size={19} aria-hidden="true" />
      </IconButton>
      <h2
        id={headingId}
        ref={heading}
        tabIndex={-1}
        className="pr-11 text-2xl leading-tight font-semibold tracking-tight outline-none"
      >
        {title}
      </h2>
      <p className="mt-1 text-sm leading-normal text-muted">
        {t`Search, or move the map until the pin is on the entrance.`}
      </p>
      <div className="mt-3 rounded-md border border-line bg-card px-3 py-2">
        {search}
      </div>
      {inline && confirmButton}
      <Button
        variant="quiet"
        className="mt-1"
        disabled={locating === "busy"}
        onClick={() => {
          setLocating("busy");
          void onLocate().then((found) =>
            setLocating(found ? "idle" : "failed"),
          );
        }}
      >
        <LocateFixed size={17} aria-hidden="true" />
        {locating === "busy" ? t`Finding your location…` : t`Use my location`}
      </Button>
      {locating === "failed" && (
        <p className="pb-2 text-sm text-muted" role="status">
          {t`Location was not available. You can still search or move the map.`}
        </p>
      )}
      {!stopOnly && options.length > 0 && (
        <fieldset className="mt-2">
          <legend className="text-sm font-semibold text-muted">
            {t`Bus stop for this place`}
          </legend>
          {options.map(({ stop, meters, verified, towards: ends }) => {
            const walk = minutesLabel(i18n, walkMinutesFor(meters));
            const distance = distanceLabel(i18n, meters);
            return (
              <label
                key={stop.id}
                className="flex min-h-11 items-center gap-2.5 text-md"
              >
                <input
                  type="radio"
                  name={`${headingId}-stop`}
                  className="size-4 accent-ink"
                  checked={selected === stop.id}
                  onChange={() => setStopId(stop.id)}
                />
                <span className="min-w-0 flex-1">
                  <span className="font-semibold">
                    {stopName(stop, language)}
                  </span>{" "}
                  <span className="text-muted">
                    {verified
                      ? t`${walk} walk`
                      : t`nearby, ${distance} in a straight line`}
                  </span>
                  {ends.length > 0 && (
                    <span className="block text-xs text-muted">
                      {towards(i18n, ends.map(place).join(" / "))}
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {!selected && (
        <p className="mt-2 text-sm text-warning" role="status">
          {t`No Metro stop near this point. Move the map closer to a route.`}
        </p>
      )}
      <label className="mt-2 block text-sm text-muted">
        {t`Name (optional)`}
        <input
          className="mt-1 min-h-11 w-full rounded-md border border-line bg-card px-3 text-md text-ink"
          value={label}
          maxLength={LABEL_LIMIT}
          autoComplete="off"
          onChange={(event) => setLabel(event.target.value)}
        />
      </label>
      {!saving && (
        <label className="mt-1 flex min-h-11 items-center gap-2.5 text-md">
          <input
            type="checkbox"
            className="size-4 accent-ink"
            checked={star}
            onChange={(event) => setStar(event.target.checked)}
          />
          <Star size={16} aria-hidden="true" />
          {t`Save to starred places`}
        </label>
      )}
      {!inline && confirmButton}
      <p className="mt-2 text-xs leading-normal text-muted">
        {t`Pins and names stay on this device.`} © OpenStreetMap contributors
      </p>
    </section>
  );
}
