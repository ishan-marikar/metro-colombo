import { expect, test } from "vitest";
import { pickedStop, spotOf, targetOf, type SpotAccess } from "../src/lib/spot";
import type { Stop } from "../src/types";

const stop = (id: string): Stop => ({
  id,
  stop_code: id,
  stop_name_en: id,
  stop_name_si: "",
  stop_name_tm: "",
  latitude: 6.9,
  longitude: 79.9,
});
const access: SpotAccess = {
  door: { name: "Home", minutes: () => 1 },
  options: ["near", "across"].map((id) => ({
    stop: stop(id),
    meters: 10,
    verified: true,
    towards: [],
  })),
};
const pin = {
  kind: "pin",
  name: "Home",
  latitude: 6.9,
  longitude: 79.9,
} as const;

test("a saved stop is only used in the direction it was chosen for", () => {
  const target = targetOf(pin, stop("across"), "from");
  const home = spotOf({ id: "p1", label: "Home", target }, "Home");
  expect(pickedStop(access, null, home, "from")).toBe("across");
  expect(pickedStop(access, null, home, "to")).toBeNull();
  expect(pickedStop(access, "across", home, "to")).toBe("across");
});
