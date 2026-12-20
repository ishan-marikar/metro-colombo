import { expect, test } from "vitest";
import { turns } from "../src/lib/turns";

test("a slow answer is dropped once something newer happened", () => {
  const turn = turns();
  const slow = turn.take();
  expect(slow()).toBe(true);
  turn.take();
  expect(slow()).toBe(false);
});
