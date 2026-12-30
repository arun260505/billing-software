// onlineItemMatch.js — PURE helpers for the Swiggy/Zomato bridge (no DB import),
// so they can be unit-tested on their own. The model re-exports these.

// Normalise a name for matching: trim, lowercase, collapse inner whitespace.
// Mapping is stored with the name AS PRINTED, but matched loosely so a stray
// double-space or case difference doesn't lose an order.
function normName(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// A looser key: the name with any "( … )" portion/size note removed, e.g.
// "Idly (2 pcs)" -> "idly", "Podi Idly (2)" -> "podi idly". Used as a SAFE
// auto-link so an Ownly item whose printed name carries a portion note still
// matches the menu line ("Idly") without the owner hand-linking every item.
function baseName(s) {
  return normName(String(s || "").replace(/\([^)]*\)/g, " "));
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
//   menuRows:    [{ id, name, price }]               (this shop's menu_items)
//   mapRows:     [{ external_name, menu_item_id }]   (this platform's manual links)
//   -> { matched:  [{ menu_item_id, quantity, price, total, name }],
//        unmatched:[{ name, quantity, price, total }] }
//
// Resolution order for each printed item:
//   1. A manual link (Settings → Online Items): the printed name → a menu item.
//   2. A direct normalised name match against the menu.
//   3. A base-name match (portion note in "( … )" ignored) — but ONLY when that
//      base is unique in the menu, so "Idly (2 pcs)" auto-links to "Idly" with no
//      hand-mapping, while an ambiguous base stays unmatched (never guesses).
//   4. Otherwise unmatched (still recorded, by printed name).
//
// Price rule: Swiggy/Zomato print their own price, so that is kept as the sale.
// Ownly prints NO price — and we deliberately do NOT guess one (a wrong name
// match would book a wrong amount). So an Ownly line is always recorded at ₹0:
// its QUANTITY still counts in reports (when it maps to a menu line), but no
// money is ever assumed. Swiggy/Zomato keep their printed price. The optional
// `platform` tells us which rule to apply ("ownly" => never price).
function matchToMenu(parsedItems, menuRows, mapRows, platform) {
  const isOwnly = String(platform || "").toLowerCase() === "ownly";
  const menuByName = new Map(
    (menuRows || []).map((r) => [normName(r.name), { id: Number(r.id), price: Number(r.price) || 0 }])
  );
  const menuById = new Map(
    (menuRows || []).map((r) => [Number(r.id), { id: Number(r.id), price: Number(r.price) || 0 }])
  );
  const mapByName = new Map(
    (mapRows || []).map((r) => [normName(r.external_name), Number(r.menu_item_id)])
  );
  // Base-name index, with a count so an ambiguous base (two menu lines sharing it)
  // is never auto-matched.
  const menuByBase = new Map();
  const baseCount = new Map();
  for (const r of menuRows || []) {
    const b = baseName(r.name);
    baseCount.set(b, (baseCount.get(b) || 0) + 1);
    menuByBase.set(b, { id: Number(r.id), price: Number(r.price) || 0 });
  }

  const matched = [];
  const unmatched = [];
  for (const it of parsedItems || []) {
    const quantity = Math.max(1, Number(it.qty) || 1);
    const key = normName(it.name);
    // 1) manual link, 2) exact menu name, 3) unique base name.
    const mappedId = mapByName.get(key);
    let hit = (mappedId && menuById.get(mappedId)) || menuByName.get(key) || null;
    if (!hit) {
      const b = baseName(it.name);
      if (baseCount.get(b) === 1) hit = menuByBase.get(b) || null;
    }
    // Ownly: never assume a price (stays ₹0, quantity only). Others: keep the
    // printed price; if a platform somehow printed none, fall back to the menu.
    let price = Number(it.price) || 0;
    if (!isOwnly && !price && hit && hit.price) price = hit.price;
    const total = isOwnly
      ? 0
      : (it.lineTotal != null ? Number(it.lineTotal) : Number((quantity * price).toFixed(2)));
    if (hit) matched.push({ menu_item_id: hit.id, quantity, price, total, name: it.name });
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
