import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Briefcase,
  House,
  MapPinned,
  Trash2,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  deletePlace,
  emptySlot,
  LABEL_LIMIT,
  renamePlace,
  shiftStar,
  slotsUsing,
  type SavedPlace,
  type SlotName,
} from "../lib/savedPlaces";
import { savedName } from "../lib/spot";
import type { SavedPlacesState } from "../state/useSavedPlaces";
import type { CatalogStop, Language } from "../types";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";

export const SLOT_ICONS: Record<SlotName, ReactNode> = {
  home: <House size={17} aria-hidden="true" />,
  work: <Briefcase size={17} aria-hidden="true" />,
};

export function useSlotNames(): Record<SlotName, string> {
  const { t } = useLingui();
  return {
    home: t({ message: "Home", context: "saved place" }),
    work: t({ message: "Work", context: "saved place" }),
  };
}

const ROW = "flex flex-wrap items-center gap-1 py-2";

export function SavedPlacesEditor({
  state,
  stops,
  language,
  editing,
  onMove,
  onDone,
}: {
  state: SavedPlacesState;
  stops: readonly CatalogStop[];
  language: Language;
  editing: boolean;
  onMove: (place: SavedPlace) => void;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const slotNames = useSlotNames();
  const [confirming, setConfirming] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { saved, sessionOnly, update, clear } = state;
  const open = editing && saved.places.length > 0;
  const nameOf = (place: SavedPlace) =>
    savedName(place, stops, language) || t`Pinned place`;
  const starred = saved.starred.length;

  useEffect(() => {
    if (!open) return;
    headingRef.current?.focus({ preventScroll: true });
    headingRef.current?.scrollIntoView({ block: "start" });
  }, [open]);

  if (!open && !sessionOnly) return null;
  return (
    <section className="mt-7 max-md:mt-6">
      {open && (
        <div className="mb-1 flex items-center justify-between gap-3">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="scroll-mt-4 text-sm font-semibold text-muted outline-none"
          >{t`Saved places`}</h2>
          <Button variant="quiet" onClick={onDone}>
            {t`Done`}
          </Button>
        </div>
      )}
      {sessionOnly && (
        <p className="mt-2 text-sm text-warning" role="status">
          {t`Your browser won’t keep these. They last until you close this page.`}
        </p>
      )}
      {open && (
        <div className="mt-3">
          <ul className="divide-y divide-line border-y border-line">
            {saved.places.map((place) => {
              const name = nameOf(place);
              const slots = slotsUsing(saved, place.id);
              const star = saved.starred.indexOf(place.id);
              const used = slots.map((slot) => slotNames[slot]).join(", ");
              return (
                <li key={place.id} className={ROW}>
                  <input
                    className="min-h-11 min-w-32 flex-1 rounded-md border border-line bg-card px-3 text-md"
                    aria-label={t`Name for ${name}`}
                    maxLength={LABEL_LIMIT}
                    placeholder={name}
                    defaultValue={place.label}
                    onBlur={(event) =>
                      update(renamePlace(saved, place.id, event.target.value))
                    }
                  />
                  {star >= 0 && starred > 1 && (
                    <>
                      <IconButton
                        variant="plain"
                        label={t`Move ${name} up`}
                        disabled={star === 0}
                        onClick={() => update(shiftStar(saved, place.id, -1))}
                      >
                        <ArrowUp size={17} aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        variant="plain"
                        label={t`Move ${name} down`}
                        disabled={star === starred - 1}
                        onClick={() => update(shiftStar(saved, place.id, 1))}
                      >
                        <ArrowDown size={17} aria-hidden="true" />
                      </IconButton>
                    </>
                  )}
                  <IconButton
                    variant="plain"
                    label={t`Change where ${name} is`}
                    onClick={() => onMove(place)}
                  >
                    <MapPinned size={17} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    variant="plain"
                    label={t`Delete ${name}`}
                    onClick={() =>
                      slots.length
                        ? setConfirming(place.id)
                        : update(deletePlace(saved, place.id))
                    }
                  >
                    <Trash2 size={17} aria-hidden="true" />
                  </IconButton>
                  {slots.length > 0 && confirming !== place.id && (
                    <span className="flex w-full flex-wrap gap-x-3">
                      {slots.map((slot) => {
                        const slotName = slotNames[slot];
                        return (
                          <Button
                            key={slot}
                            variant="quiet"
                            onClick={() => update(emptySlot(saved, slot))}
                          >
                            {SLOT_ICONS[slot]}
                            {t`Remove from ${slotName}`}
                          </Button>
                        );
                      })}
                    </span>
                  )}
                  {confirming === place.id && (
                    <div className="w-full text-sm" role="alert">
                      <p>{t`This also clears ${used}.`}</p>
                      <div className="mt-1 flex gap-2">
                        <Button
                          size="sm"
                          onClick={() => {
                            setConfirming(null);
                            update(deletePlace(saved, place.id));
                          }}
                        >
                          {t`Delete`}
                        </Button>
                        <Button
                          variant="quiet"
                          onClick={() => setConfirming(null)}
                        >
                          {t`Cancel`}
                        </Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-sm leading-normal text-muted">
            {t`Saved places stay on this device. Clearing your browser’s storage removes them.`}
          </p>
          <Button
            variant="quiet"
            onClick={() => {
              onDone();
              clear();
            }}
          >
            {t`Clear saved places`}
          </Button>
        </div>
      )}
    </section>
  );
}
