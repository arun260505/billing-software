// onlineItemMatch.js — PURE helpers for the Swiggy/Zomato bridge (no DB import),
// so they can be unit-tested on their own. The model re-exports these.

// Normalise a name for matching: trim, lowercase, collapse inner whitespace.
// Mapping is stored with the name AS PRINTED, but matched loosely so a stray
// double-space or case difference doesn't lose an order.
function normName(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// Canonical platform label stored in orders.source ("Swiggy" | "Zomato"), to
// match the values that column was designed for (see server.js orders.source).
function platformLabel(platform) {
  const p = String(platform || "").toLowerCase();
  if (p === "swiggy") return "Swiggy";
  if (p === "zomato") return "Zomato";
  return null;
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

module.exports = { normName, platformLabel, matchItems };
