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
];

/** CSV (as stored) -> the enabled channel definitions, order preserved. */
export function parseChannels(csv) {
    const set = new Set(String(csv || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    return OPTIONAL_CHANNELS.filter((c) => set.has(c.key));
}

const orderChannels = { OPTIONAL_CHANNELS, CHANNEL_BY_KEY, SETTINGS_CHANNELS, parseChannels };
export default orderChannels;
