import { useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Briefcase,
  House,
  MapPinned,
  Plus,
  Star,
  Trash2,
} from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import {
  deletePlace,
  emptySlot,
  LABEL_LIMIT,
  renamePlace,
  resolveStop,
  shiftStar,
  SLOTS,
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

export function SavedShortcuts({
  state,
  stops,
  language,
  onUse,
  onSet,
  onMove,
}: {
  state: SavedPlacesState;
  stops: readonly CatalogStop[];
  language: Language;
  onUse: (place: SavedPlace, name: string) => void;
  onSet: (slot: SlotName) => void;
  onMove: (place: SavedPlace) => void;
}) {
  const { t } = useLingui();
  const slotNames = useSlotNames();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const { saved, sessionOnly, update, clear } = state;
  const find = (id: string | null) =>
    saved.places.find((place) => place.id === id);
  const nameOf = (place: SavedPlace) =>
    savedName(place, stops, language) || t`Pinned place`;
  const needsReview = (place: SavedPlace) =>
    stops.length > 0 &&
    resolveStop(place.target.stop, stops).status !== "ready";
  const starred = saved.starred.flatMap((id) => find(id) ?? []);

  const shortcut = (place: SavedPlace, name: string, icon: ReactNode) => {
    const review = needsReview(place);
    return (
      <Button
        key={`${place.id}-${name}`}
        variant="neutral"
        size="sm"
        className="max-w-full"
        disabled={!stops.length}
        onClick={() => (review ? onMove(place) : onUse(place, name))}
      >
        {icon}
        <span className="truncate">{name}</span>
        {review && (
          <span className="text-2xs text-warning">{t`Check stop`}</span>
        )}
      </Button>
    );
  };

  return (
    <section className="mt-7 max-md:mt-6">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-muted">{t`Saved places`}</h2>
        {saved.places.length > 0 && (
          <Button
            variant="quiet"
            aria-expanded={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? t`Done` : t`Edit`}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {SLOTS.map((slot) => {
          const place = find(saved[slot]);
          if (place) return shortcut(place, slotNames[slot], SLOT_ICONS[slot]);
          const name = slotNames[slot];
          return (
            <Button
              key={slot}
              variant="neutral"
              size="sm"
              className="border-dashed"
              onClick={() => onSet(slot)}
            >
              <Plus size={16} aria-hidden="true" />
              {t`Set ${name}`}
            </Button>
          );
        })}
        {starred.map((place) =>
          shortcut(
            place,
            nameOf(place),
            <Star size={16} className="fill-stripe" aria-hidden="true" />,
          ),
        )}
      </div>
      {sessionOnly && (
        <p className="mt-2 text-sm text-warning" role="status">
          {t`Your browser won’t keep these. They last until you close this page.`}
        </p>
      )}
      {editing && (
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
                  {star >= 0 && starred.length > 1 && (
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
                        disabled={star === starred.length - 1}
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
              setEditing(false);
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
