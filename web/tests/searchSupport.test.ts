import { expect, test } from "vitest";
import { ApiError, answersSearch } from "../src/api";
import type { JourneyPlan } from "../src/types";

const request = { from: "a", to: "b", date: "2026-12-21" };
const old = { options: [] } as unknown as JourneyPlan;
const current: JourneyPlan = {
  ...old,
  coverage: { complete: true, missing_routes: [] },
};

test("a server that ignores the arrival time or last search isn't believed", () => {
  expect(() => answersSearch({ ...request, last: true }, old)).toThrow(
    ApiError,
  );
  expect(() => answersSearch({ ...request, by: "09:00" }, old)).toThrow(
    ApiError,
  );
  expect(answersSearch(request, old)).toBe(old);
  expect(answersSearch({ ...request, last: true }, current)).toBe(current);
});
