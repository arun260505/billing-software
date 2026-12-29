/**
 * Optional order channels a shop can switch on (Admin → Settings → Order types).
 * Counter and Table are always available and are NOT in this list. Each channel
 * tags the order's `source` (for the bill + reports) and picks its order_type.
 *
 * Swiggy and Zomato share the "online" group: the shop enables them together with
 * one switch and the cashier picks which one at billing time, but they are still
 * STORED and REPORTED separately (source = "Swiggy" / "Zomato").
 *
 * Kept deliberately additive: a shop with no optional channels enabled behaves
 * exactly as before (Counter + Table only).
 */
export const OPTIONAL_CHANNELS = [
    { key: "takeaway", label: "Take Away", icon: "🥡", source: "Takeaway", order_type: "Takeaway" },
    { key: "phone",    label: "Phone",     icon: "📞", source: "Phone",    order_type: "Takeaway" },
    { key: "swiggy",   label: "Swiggy",    icon: "🛵", source: "Swiggy",   order_type: "Delivery", group: "online" },
    { key: "zomato",   label: "Zomato",    icon: "🍅", source: "Zomato",   order_type: "Delivery", group: "online" },
    { key: "ownly",    label: "Ownly",     icon: "🛍️", source: "Ownly",    order_type: "Delivery", group: "online" },
];

export const CHANNEL_BY_KEY = Object.fromEntries(OPTIONAL_CHANNELS.map((c) => [c.key, c]));

/**
 * How the "Order types" selector in Admin → Settings shows the options. Swiggy
 * and Zomato collapse into a single "Swiggy / Zomato" switch (keys: both); the
 * others are one key each. Enabling a row turns on all of its keys.
 */
export const SETTINGS_CHANNELS = [
    { id: "takeaway", label: "Take Away",      icon: "🥡", keys: ["takeaway"] },
    { id: "phone",    label: "Phone",          icon: "📞", keys: ["phone"] },
    { id: "online",   label: "Swiggy / Zomato", icon: "🛵", keys: ["swiggy", "zomato"],
      sub: "One switch for both — the cashier picks Swiggy or Zomato on the bill." },
    { id: "ownly",    label: "Ownly",          icon: "🛍️", keys: ["ownly"],
      sub: "Ownly delivery — its dashboard opens below the tables, like Swiggy / Zomato." },
];

/**
 * How an order's real channel reads on the admin Orders / bills list — derived
 * from what the till actually stored (source + order_type + no_kitchen), not
 * just the coarse order_type. This makes the Type column match the names used
 * on the till and the printed bill, instead of collapsing every channel into
 * Dine-in / Takeaway / Delivery.
 *
 *   opts.isAnandhi — Anandhi Bhavan renames its channels (Counter -> Pickup,
 *   Phone -> Delivery, Swiggy/Zomato -> Online, dine-in stays Dine-in). Every
 *   other shop keeps the plain channel names (Counter / Bill Only / Table / …).
 *
 * Older orders that predate the source column (source NULL) fall back to the
 * counter / dine-in reading from order_type, so nothing shows blank.
 */
export function orderChannelMeta(order = {}, opts = {}) {
    const isAnandhi = !!opts.isAnandhi;
    const src = String(order.source || "").trim();
    const dineIn = order.order_type === "Dine-In" || !!order.table_name;
    const billOnly = Number(order.no_kitchen) === 1;

    if (dineIn) return { icon: "🍽", label: isAnandhi ? "Dine-in" : "Table" };
    if (src === "Swiggy") return { icon: "🛵", label: isAnandhi ? "Online" : "Swiggy" };
    if (src === "Zomato") return { icon: "🍅", label: isAnandhi ? "Online" : "Zomato" };
    if (src === "Ownly")  return { icon: "🛍️", label: isAnandhi ? "Online" : "Ownly" };
    if (src === "Phone")  return { icon: isAnandhi ? "🛵" : "📞", label: isAnandhi ? "Delivery" : "Phone" };
    if (src === "Takeaway") return { icon: "🥡", label: "Take Away" };
    if (billOnly) return { icon: "💵", label: "Bill Only" };
    // Plain counter sale (source "Counter", or a legacy NULL-source takeaway).
    return { icon: "📦", label: isAnandhi ? "Pickup" : "Counter" };
}

/** CSV (as stored) -> the enabled channel definitions, order preserved. */
export function parseChannels(csv) {
    const set = new Set(String(csv || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    return OPTIONAL_CHANNELS.filter((c) => set.has(c.key));
}

const orderChannels = { OPTIONAL_CHANNELS, CHANNEL_BY_KEY, SETTINGS_CHANNELS, parseChannels, orderChannelMeta };
export default orderChannels;
