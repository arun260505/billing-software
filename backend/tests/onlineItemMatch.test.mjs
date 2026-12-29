import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// Pure helpers, no DB import — runnable under plain `node --test`.
const { matchItems, normName, platformLabel } = require("../utils/onlineItemMatch.js");

const PARSED = [
  { name: "Mini Idly", qty: 1, price: 130, lineTotal: 130 },
  { name: "Idly (2 Pcs)", qty: 2, price: 80, lineTotal: 160 },
];

test("maps items that have a mapping; collects the rest as unmapped", () => {
  const mapRows = [
    { external_name: "Mini Idly", menu_item_id: 11 },
    // "Idly (2 Pcs)" intentionally unmapped
  ];
  const { mapped, unmapped } = matchItems(PARSED, mapRows);
  assert.deepEqual(mapped, [{ menu_item_id: 11, quantity: 1, external_name: "Mini Idly" }]);
  assert.deepEqual(unmapped, ["Idly (2 Pcs)"]);
});

test("matching ignores case and extra spaces", () => {
  const mapRows = [
    { external_name: "  mini   idly ", menu_item_id: 11 },
    { external_name: "IDLY (2 PCS)", menu_item_id: 22 },
  ];
  const { mapped, unmapped } = matchItems(PARSED, mapRows);
  assert.equal(unmapped.length, 0);
  assert.deepEqual(mapped, [
    { menu_item_id: 11, quantity: 1, external_name: "Mini Idly" },
    { menu_item_id: 22, quantity: 2, external_name: "Idly (2 Pcs)" },
  ]);
});

test("no mappings -> everything is unmapped (so ingest refuses to book)", () => {
  const { mapped, unmapped } = matchItems(PARSED, []);
  assert.equal(mapped.length, 0);
  assert.deepEqual(unmapped, ["Mini Idly", "Idly (2 Pcs)"]);
});

test("normName + platformLabel helpers", () => {
  assert.equal(normName("  Masala  Dosa "), "masala dosa");
  assert.equal(platformLabel("swiggy"), "Swiggy");
  assert.equal(platformLabel("ZOMATO"), "Zomato");
  assert.equal(platformLabel("foo"), null);
});
