import { useState } from "react";
import type { PlaceChoice } from "../components/PlaceSheet";
import {
  addStar,
  cleanLabel,
  fillSlot,
  findSaved,
  movePlace,
  renamePlace,
  type SavedPlace,
  type SlotName,
} from "../lib/savedPlaces";
import { stopAt, targetOf, type Spot } from "../lib/spot";
import type { StopTarget } from "../lib/stopCard";
import { turns } from "../lib/turns";
import type { Point } from "../lib/walking";
import type { CatalogStop } from "../types";
import type { SavedPlacesState } from "./useSavedPlaces";
import type { useTrip } from "./useTrip";

/** What a point on the map is being chosen for. */
export type Placing =
  | { kind: "end"; end: StopTarget }
  | { kind: "slot"; slot: SlotName }
  | { kind: "move"; place: SavedPlace };

function currentPosition(): Promise<Point | null> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) =>
        resolve({ latitude: coords.latitude, longitude: coords.longitude }),
      () => resolve(null),
      { timeout: 12000, maximumAge: 60000 },
    );
  });
}

export function usePlacing(
  stops: readonly CatalogStop[],
  trip: ReturnType<typeof useTrip>,
  savedPlaces: SavedPlacesState,
) {
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [target, setTarget] = useState<Point | null>(null);
  const [point, setPoint] = useState<Point | null>(null);
  const [chosen, setChosen] = useState<{
    stop: CatalogStop;
    spot: Spot | null;
  } | null>(null);
  const [turn] = useState(turns);
  const end = placing?.kind === "end" ? placing.end : "from";

  const open = (next: Placing) => {
    const start =
      next.kind === "move"
        ? next.place.target
        : next.kind === "end"
          ? (trip[`${next.end}Spot`] ?? trip[next.end])
          : null;
    const at =
      start && "kind" in start && start.kind === "stop"
        ? start.stop
        : (start as Point | null);
    turn.take();
    setPlacing(next);
    setChosen(null);
    setPoint(null);
    setTarget(at ? { latitude: at.latitude, longitude: at.longitude } : null);
  };
  const close = () => {
    turn.take();
    setPlacing(null);
  };
  const choose = (stop: CatalogStop | null, spot: Spot | null = null) => {
    turn.take();
    setChosen(stop && { stop, spot });
    const at = spot ?? stop;
    if (at) setTarget({ latitude: at.latitude, longitude: at.longitude });
  };
  const onPoint = (next: Point, byRider: boolean) => {
    setPoint(next);
    if (!byRider) return;
    turn.take();
    setChosen(null);
  };
  const locate = async () => {
    const current = turn.take();
    const here = await currentPosition();
    if (!current()) return true;
    if (!here) return false;
    setChosen(null);
    setPoint(here);
    setTarget(here);
    return true;
  };

  const spot: Spot | null = chosen
    ? chosen.spot
    : point && { kind: "pin", name: "", ...point };
  const options = spot && placing ? trip.optionsFor(spot, end) : [];

  const confirm = ({ spot: place, stopId, label, star }: PlaceChoice) => {
    const stop = stopAt(stops, stopId);
    if (!placing || !stop) return;
    const kept = targetOf(place, stop, end);
    const { saved, update } = savedPlaces;
    if (placing.kind === "slot") {
      const next = fillSlot(saved, placing.slot, kept);
      const id = next[placing.slot];
      update(id && cleanLabel(label) ? renamePlace(next, id, label) : next);
    } else if (placing.kind === "move") {
      const { id } = placing.place;
      update(renamePlace(movePlace(saved, id, kept), id, label));
    } else {
      if (star) {
        const next = addStar(saved, kept, label);
        const id = findSaved(next, kept)?.id;
        update(id && cleanLabel(label) ? renamePlace(next, id, label) : next);
      }
      const named =
        place && cleanLabel(label)
          ? { ...place, name: cleanLabel(label) }
          : place;
      trip.changeEnd(
        placing.end,
        stop,
        named && { ...named, stopId, stopFor: end },
      );
    }
    close();
  };

  return {
    placing,
    target,
    point,
    chosen,
    options,
    open,
    close,
    choose,
    onPoint,
    locate,
    confirm,
  };
}
