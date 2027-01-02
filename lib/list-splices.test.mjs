import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { applySplices, splicedRange } = await jiti.import("./list-splices.ts");

test("outside the spliced range a list holds what it held, the tail at the same distance from its end", () => {
  let seed = 3;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let made = 0;
  for (let round = 0; round < 2000; round++) {
    const previous = Array.from({ length: random(12) }, () => ({ n: made++ }));
    const splices = [];
    let length = previous.length;
    for (let n = random(4); n > 0; n--) {
      const index = random(length + 1);
      const remove = random(Math.min(2, length - index) + 1);
      const insert = Array.from({ length: random(3) }, () => ({ n: made++ }));
      splices.push({ index, remove, insert });
      length += insert.length - remove;
    }
    const { next, removed } = applySplices(previous, splices, (item) => item);
    assert.equal(next.length, length);
    assert.equal(removed.length, splices.reduce((sum, splice) => sum + splice.remove, 0));
    const { start, end } = splicedRange(splices, previous.length);
    const shift = next.length - previous.length;
    for (let i = 0; i < next.length; i++) {
      if (i < start) assert.equal(next[i], previous[i], `round ${round}: head ${i}`);
      else if (i >= end) assert.equal(next[i], previous[i - shift], `round ${round}: tail ${i}`);
    }
  }
});
