// onlineItemMatch.js — PURE helpers for the Swiggy/Zomato bridge (no DB import),
// so they can be unit-tested on their own. The model re-exports these.

// Normalise a name for matching: trim, lowercase, collapse inner whitespace.
// Mapping is stored with the name AS PRINTED, but matched loosely so a stray
// double-space or case difference doesn't lose an order.
function normName(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Canonical platform label stored in orders.source ("Swiggy" | "Zomato" |
// "Ownly"), to match the values that column was designed for (server.js
// orders.source).
function platformLabel(platform) {
  const p = String(platform || "").toLowerCase();
  if (p === "swiggy") return "Swiggy";
  if (p === "zomato") return "Zomato";
  if (p === "ownly") return "Ownly";
  return null;
}

// Soft-match the printed items to this shop's menu BY NAME (normalised), so an
// item's sales roll up under the right menu line in reports (e.g. "Idly (2 Pcs)"
// via Zomato adds to the Idly count). We do NOT use the shop's price — the
// platform's printed price/total is kept, because Swiggy/Zomato/counter rates
// differ. An item whose name doesn't match any menu line is NOT dropped and NOT
// refused: it comes back in `unmatched` so it can still be recorded (by printed
// name + amount) and still counts in Online sales.
//   parsedItems: [{ name, qty, price, lineTotal }]  (from onlineOrderParser)
//   menuRows:    [{ id, name }]                      (this shop's menu_items)
//   -> { matched:  [{ menu_item_id, quantity, price, total, name }],
//        unmatched:[{ name, quantity, price, total }] }
function matchToMenu(parsedItems, menuRows) {
  const byName = new Map(
    (menuRows || []).map((r) => [normName(r.name), Number(r.id)])
  );
  const matched = [];
  const unmatched = [];
  for (const it of parsedItems || []) {
    const quantity = Math.max(1, Number(it.qty) || 1);
    const price = Number(it.price) || 0;
    const total = it.lineTotal != null ? Number(it.lineTotal) : Number((quantity * price).toFixed(2));
    const id = byName.get(normName(it.name));
    if (id) matched.push({ menu_item_id: id, quantity, price, total, name: it.name });
    else unmatched.push({ name: it.name, quantity, price, total });
  }
  return { matched, unmatched };
}

// Match parsed items against mapping rows.
// parsedItems: [{ name, qty, price, lineTotal }]  (from onlineOrderParser)
// mapRows:     [{ external_name, menu_item_id }]  (this platform's rows)
// -> { mapped: [{ menu_item_id, quantity, external_name }], unmapped: [name,…] }
function matchItems(parsedItems, mapRows) {
  const byName = new Map(
    (mapRows || []).map((r) => [normName(r.external_name), Number(r.menu_item_id)])
  );
  const mapped = [];
  const unmapped = [];
  for (const it of parsedItems || []) {
    const id = byName.get(normName(it.name));
    if (id) mapped.push({ menu_item_id: id, quantity: it.qty, external_name: it.name });
    else unmapped.push(it.name);
  }
  return { mapped, unmapped };
}

module.exports = { normName, platformLabel, matchItems, matchToMenu };
