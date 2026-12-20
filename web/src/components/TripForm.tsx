import {
  ArrowDownUp,
  ArrowRight,
  ChevronDown,
  Clock,
  MapPin,
  Search,
} from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { useLingui } from "@lingui/react/macro";
import { dateLabel } from "../i18n";
import { colomboDate, nextDay } from "../types";
import type { CatalogStop, Language, Place } from "../types";
import type { PublicPlace } from "../lib/placeSearch";
import type { Spot } from "../lib/spot";
import type { TimeMode } from "../state/useTrip";
import StopPicker, { type StopSection } from "./StopPicker";
import { Button } from "./ui/Button";
import { cardClass } from "./ui/Card";
import { Field } from "./ui/Field";
import { IconButton } from "./ui/IconButton";

const HELPER = "pb-3 text-sm leading-relaxed";
const CHIP =
  "inline-flex min-h-11 items-center rounded-full border px-4 text-sm font-semibold";

type DateChoice = "today" | "tomorrow" | "pick";

function DateChips({
  date,
  onDateChange,
}: {
  date: string;
  onDateChange: (date: string) => void;
}) {
  const { t, i18n } = useLingui();
  const labelId = useId();
  const pickRef = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const today = colomboDate();
  const tomorrow = nextDay(today);
  const choice: DateChoice = picking
    ? "pick"
    : date === today
      ? "today"
      : date === tomorrow
        ? "tomorrow"
        : "pick";
  const choose = (next: DateChoice) => {
    setPicking(next === "pick");
    if (next === "today") onDateChange(today);
    else if (next === "tomorrow") onDateChange(tomorrow);
    else requestAnimationFrame(() => pickRef.current?.focus());
  };
  const chips: { value: DateChoice; label: string }[] = [
    { value: "today", label: t`Today` },
    { value: "tomorrow", label: t`Tomorrow` },
    {
      value: "pick",
      // A picked date names itself, so the chip reads "Sat, 17 Oct".
      label:
        choice === "pick" && date && !picking
          ? dateLabel(i18n, date)
          : t`Pick a date`,
    },
  ];
  return (
    <div className="mb-4">
      <p id={labelId} className="mb-2 text-sm font-semibold text-muted">
        {t`Travel date`}
      </p>
      <div
        className="flex flex-wrap gap-2"
        role="group"
        aria-labelledby={labelId}
      >
        {chips.map((chip) => (
          <button
            key={chip.value}
            type="button"
            aria-pressed={choice === chip.value}
            className={`${CHIP} ${
              choice === chip.value
                ? "border-ink bg-ink text-white"
                : "border-line bg-white text-ink hover-fine:bg-tint-50"
            }`}
            onClick={() => choose(chip.value)}
          >
            {chip.label}
          </button>
        ))}
      </div>
      {choice === "pick" && (
        <div className="mt-2 flex min-h-13 items-center rounded-md border border-line bg-card px-3 py-2 text-md">
          <input
            ref={pickRef}
            type="date"
            className="min-h-9 w-full bg-transparent text-ink max-md:min-h-12"
            aria-label={t`Travel date`}
            required
            min={today}
            value={date}
            onChange={(event) => onDateChange(event.target.value)}
          />
        </div>
      )}
    </div>
  );
}

function TimeChips({
  mode,
  arriveBy,
  onModeChange,
  onArriveByChange,
}: {
  mode: TimeMode;
  arriveBy: string;
  onModeChange: (mode: TimeMode) => void;
  onArriveByChange: (time: string) => void;
}) {
  const { t } = useLingui();
  const labelId = useId();
  const chips: { value: TimeMode; label: string }[] = [
    { value: "next", label: t`Next buses` },
    { value: "arrive", label: t`Arrive by` },
    { value: "last", label: t`Last buses` },
  ];
  return (
    <div className="mb-4">
      <p id={labelId} className="mb-2 text-sm font-semibold text-muted">
        {t`Which buses?`}
      </p>
      <div
        role="group"
        aria-labelledby={labelId}
        className="flex flex-wrap gap-2"
      >
        {chips.map((chip) => (
          <button
            key={chip.value}
            type="button"
            aria-pressed={mode === chip.value}
            className={`${CHIP} ${
              mode === chip.value
                ? "border-ink bg-ink text-white"
                : "border-line bg-white text-ink hover-fine:bg-tint-50"
            }`}
            onClick={() => onModeChange(chip.value)}
          >
            {chip.label}
          </button>
        ))}
      </div>
      {mode === "arrive" && (
        <Field
          layout="inline"
          className="mt-2"
          label={t`Arrive by (Sri Lanka time)`}
        >
          <input
            type="time"
            className="min-h-9 max-w-44 bg-transparent text-ink max-md:min-h-12"
            required
            value={arriveBy}
            onChange={(event) => onArriveByChange(event.target.value)}
          />
        </Field>
      )}
    </div>
  );
}

/** What a picker needs to offer places and pins as well as stops. */
export interface EndOptions {
  spot: Spot | null;
  action: ReactNode;
  detail: ReactNode;
  stopFor: (spot: Spot) => CatalogStop | undefined;
  onPickOnMap: () => void;
}

export function TripForm({
  from,
  to,
  date,
  onFromChange,
  onToChange,
  onSwap,
  onDateChange,
  timeMode,
  arriveBy,
  onTimeModeChange,
  onArriveByChange,
  onSubmit,
  searching,
  invalidSameStop,
  stops,
  stopsLoading,
  places,
  routeColors,
  language,
  locationBusy,
  locationMessage,
  onLocate,
  fromIsNearest,
  stopSections,
  ends,
  publicPlaces,
  onPickerOpen,
}: {
  from: CatalogStop | null;
  to: CatalogStop | null;
  date: string;
  onFromChange: (stop: CatalogStop | null, spot?: Spot | null) => void;
  onToChange: (stop: CatalogStop | null, spot?: Spot | null) => void;
  onSwap: () => void;
  onDateChange: (date: string) => void;
  timeMode: TimeMode;
  arriveBy: string;
  onTimeModeChange: (mode: TimeMode) => void;
  onArriveByChange: (time: string) => void;
  onSubmit: () => void;
  searching: boolean;
  invalidSameStop: boolean;
  stops: CatalogStop[];
  stopsLoading: boolean;
  places: ReadonlyArray<Place>;
  routeColors: ReadonlyMap<string, string>;
  language: Language;
  locationBusy: boolean;
  locationMessage: string;
  onLocate: () => void;
  fromIsNearest: boolean;
  stopSections: readonly StopSection[];
  ends: Record<"from" | "to", EndOptions>;
  publicPlaces: readonly PublicPlace[] | undefined;
  onPickerOpen: () => void;
}) {
  const { t } = useLingui();
  // Most trips are the next buses today, so the other choices wait behind one row.
  const [whenOpen, setWhenOpen] = useState(
    () => date !== colomboDate() || timeMode !== "next",
  );
  const whenRef = useRef<HTMLDivElement>(null);
  return (
    <form
      className="relative"
      // The submit handler moves a past date to today instead of letting the browser block the search.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div
        className={`relative flex items-stretch gap-2.5 px-3 py-3.5 max-md:gap-2 ${cardClass()}`}
      >
        <div
          className="flex w-6 flex-col items-center pt-6 pb-5 text-ink"
          aria-hidden="true"
        >
          <span className="mt-1 size-3 rounded-full border-2 border-ink" />
          <i className="my-1 min-h-12 flex-1 border-l-2 border-dotted border-line-strong" />
          <MapPin size={19} />
        </div>
        <div className="min-w-0 flex-1">
          <StopPicker
            label={t`From`}
            labelNote={fromIsNearest ? t`(nearest)` : undefined}
            placeholder={t`Choose a start stop`}
            value={from}
            stops={stops}
            language={language}
            loading={stopsLoading}
            routeColors={routeColors}
            places={places}
            sections={stopSections}
            spot={ends.from.spot}
            action={ends.from.action}
            stopFor={ends.from.stopFor}
            onPickOnMap={ends.from.onPickOnMap}
            // A start that already came from the rider's location doesn't offer it again.
            onLocate={fromIsNearest ? undefined : onLocate}
            locating={locationBusy}
            publicPlaces={publicPlaces}
            onOpen={onPickerOpen}
            onChange={onFromChange}
          />
          {ends.from.detail}
          <div className="my-3 mr-7 border-t border-line" />
          <div data-stop="to">
            <StopPicker
              label={t`Where to?`}
              placeholder={t`Type a stop or a place`}
              value={to}
              stops={stops}
              language={language}
              loading={stopsLoading}
              routeColors={routeColors}
              places={places}
              sections={stopSections}
              prominent
              spot={ends.to.spot}
              action={ends.to.action}
              stopFor={ends.to.stopFor}
              onPickOnMap={ends.to.onPickOnMap}
              publicPlaces={publicPlaces}
              onOpen={onPickerOpen}
              onChange={onToChange}
            />
            {ends.to.detail}
          </div>
        </div>
        <IconButton
          variant="tinted"
          className="-ml-2 self-center max-md:-ml-1"
          label={t`Swap starting and destination stops`}
          disabled={!from && !to}
          onClick={onSwap}
        >
          <ArrowDownUp size={19} />
        </IconButton>
      </div>
      <p
        className={`min-h-4 text-sm leading-relaxed text-muted ${locationBusy || locationMessage ? "pt-2 pb-3" : ""}`}
        role="status"
      >
        {locationBusy ? t`Finding your location…` : locationMessage}
      </p>
      {whenOpen ? (
        <div ref={whenRef}>
          <DateChips date={date} onDateChange={onDateChange} />
          <TimeChips
            mode={timeMode}
            arriveBy={arriveBy}
            onModeChange={onTimeModeChange}
            onArriveByChange={onArriveByChange}
          />
        </div>
      ) : (
        <Button
          variant="quiet"
          className="mb-3 -ml-2"
          aria-expanded={false}
          onClick={() => {
            setWhenOpen(true);
            requestAnimationFrame(() =>
              whenRef.current?.querySelector("button")?.focus(),
            );
          }}
        >
          <Clock size={17} aria-hidden="true" />
          {t`Today`} · {t`Next buses`}
          <ChevronDown size={16} className="text-muted" aria-hidden="true" />
        </Button>
      )}
      {invalidSameStop && (
        <p className={`${HELPER} text-danger`} role="alert">
          {t`Choose a different destination from your starting stop.`}
        </p>
      )}
      <Button
        variant="primary"
        size="lg"
        block
        align="start"
        type="submit"
        disabled={
          !from ||
          !to ||
          !date ||
          invalidSameStop ||
          (timeMode === "arrive" && !arriveBy)
        }
        // Stays focusable while searching so keyboard focus isn't lost.
        aria-disabled={searching}
      >
        <Search size={20} />
        {searching ? t`Finding your buses…` : t`Find my bus`}
        <ArrowRight size={20} />
      </Button>
    </form>
  );
}
