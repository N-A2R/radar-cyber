import { test } from "node:test";
import assert from "node:assert/strict";
import { bornerItemsNarratifs, MAX_NARRATIVE_ITEMS } from "../src/collectors/generic.js";

test("cap narratif : items traités + tronques = total reçu, cas >cap/=cap/<cap", () => {
  const petit = bornerItemsNarratifs([1, 2, 3]);
  assert.deepEqual(petit, { traites: [1, 2, 3], tronques: 0 });
  const plein = bornerItemsNarratifs(Array.from({ length: MAX_NARRATIVE_ITEMS }, (_, i) => i));
  assert.equal(plein.traites.length, MAX_NARRATIVE_ITEMS);
  assert.equal(plein.tronques, 0);
  const trop = bornerItemsNarratifs(Array.from({ length: MAX_NARRATIVE_ITEMS + 137 }, (_, i) => i));
  assert.equal(trop.traites.length, MAX_NARRATIVE_ITEMS);
  assert.equal(trop.tronques, 137);
  assert.equal(trop.traites.length + trop.tronques, MAX_NARRATIVE_ITEMS + 137);
});
