import { useCallback, useState } from "react";
import {
  EMPTY_SAVED,
  loadSavedPlaces,
  storeSavedPlaces,
  type SavedPlaces,
} from "../lib/savedPlaces";

export function useSavedPlaces() {
  const [saved, setSaved] = useState(() => loadSavedPlaces());
  const [sessionOnly, setSessionOnly] = useState(false);
  const update = useCallback((next: SavedPlaces) => {
    setSaved(next);
    setSessionOnly(!storeSavedPlaces(next));
  }, []);
  const clear = useCallback(() => update(EMPTY_SAVED), [update]);
  return { saved, sessionOnly, update, clear };
}

export type SavedPlacesState = ReturnType<typeof useSavedPlaces>;
