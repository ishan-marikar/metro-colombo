import { describe, expect, it } from "vitest";
import { towardsPlaces } from "../src/lib/towards";

describe("towardsPlaces", () => {
  it("drops repeats, whatever their case", () => {
    expect(
      towardsPlaces(["Colombo", "Makumbura", "Fort", "MAKUMBURA"]),
    ).toEqual(["Colombo", "Makumbura", "Fort"]);
  });

  it("leaves out the stop itself", () => {
    expect(
      towardsPlaces(["Colombo", "Makumbura", "Kadawatha"], "makumbura "),
    ).toEqual(["Colombo", "Kadawatha"]);
  });

  it("keeps nothing when the stop is the only place named", () => {
    expect(towardsPlaces(["Kottawa", ""], "Kottawa")).toEqual([]);
  });
});
