// onlineOrderParser.js — turn a Swiggy/Zomato order printout (plain TEXT, as
// captured from the partner dashboard's print view) into a structured order we
// can feed into InWallz.
//
// WHY text, not an API: Anandhi has no Swiggy/Zomato POS API access (aggregator
// setup was ₹1.5L; direct POS partner needs ~500 outlets). Both partner
// dashboards print a clean TEXT receipt (verified: Zomato from a real sample,
// Swiggy confirmed text by the owner). The till wrapper captures that text when
// staff hit Print, and this module parses it.
//
// IMPORTANT — this is a best-effort reader of someone else's receipt layout. If
// Swiggy/Zomato redesign their printout, the shapes below must be re-checked.
// Keep it defensive: never throw on a weird line; collect what we can and report
// what we could not read, so the till can warn staff instead of silently
// dropping an order.

// Pull the first rupee/number value out of a line, e.g. "Total ₹110" -> 110,
// "Discount -₹100" -> -100. Returns null when there's no number.
function money(line) {
  if (!line) return null;
  const m = String(line).replace(/,/g, "").match(/(-?)\s*₹?\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[2]);
  if (!Number.isFinite(n)) return null;
  return m[1] === "-" ? -n : n;
}

// An item's quantity/price line: "1 x 130 ₹130", "2 x 80 ₹160", "1 X 90 ₹90".
// Captures qty, unit price, line total. The line total may be absent on some
// layouts, so it's optional and we fall back to qty*price.
const QTY_LINE = /^\s*(\d+(?:\.\d+)?)\s*[xX×]\s*₹?\s*(\d+(?:\.\d+)?)\s*(?:₹?\s*(\d+(?:\.\d+)?))?\s*$/;

// Lines that are clearly NOT an item name (totals block, boilerplate). Used to
// stop collecting items and to skip noise when looking back for a name.
const NOT_A_NAME = /^(summary|taxes?|discount|delivery charge|packaging|total|sub\s*total|grand total|send cutlery|this is not a tax invoice|paid|unpaid|delivery by|pickup|otp\b|name\s*:|address\s*:|fssai)/i;

function detectPlatform(text) {
  const t = text.toLowerCase();
  if (t.includes("zomato")) return "zomato";
  if (t.includes("swiggy")) return "swiggy";
  if (t.includes("ownly") || t.includes("ownl")) return "ownly";
  return "unknown";
}

// Ownly's printout is a different shape from Swiggy/Zomato: it has NO prices,
// just item lines "Name x Qty" (e.g. "Idly (2 pcs) x 1"), a "Customer: <name>"
// line, and an "Order : <long-id> <short-no>" line. Prices come from the shop's
// own menu (Ownly is the shop's own ordering site, so the menu rate is correct)
// — the parser leaves price null and matchToMenu fills it from the menu.
//
// An item line: the item NAME, then " x <qty>" at the very end. The name may
// contain parentheses ("Idly (2 pcs)") but not a trailing " x <number>".
const OWNLY_ITEM = /^(.+?)\s+[xX×]\s*(\d+)\s*$/;

function parseOwnly(lines, raw) {
  const warnings = [];
  const items = [];
  for (const line of lines) {
    if (!line) continue;
    const m = line.match(OWNLY_ITEM);
    if (!m) continue;
    const name = m[1].trim();
    // Skip label/noise lines that happen to end in a number but aren't items.
    if (!name || name.length < 2) continue;
    if (NOT_A_NAME.test(name)) continue;
    if (/^(total|order|bill|table|fssai|gst|phone|ph|mobile|otp|customer|date)\b/i.test(name)) continue;
    const qty = Math.max(1, Number(m[2]) || 1);
    items.push({ name, qty, price: null, lineTotal: null });
  }
  if (items.length === 0) warnings.push("No items could be read from this Ownly printout.");

  // Order number: the "Order :" line carries a long id and a short no.
  // ("179843268398220 0120"). Use the LONGEST digit run as the stable ref.
  let externalNumber = null;
  for (const line of lines) {
    if (!/order\s*:/i.test(line)) continue;
    const groups = (line.match(/\d{3,}/g) || []).sort((a, b) => b.length - a.length);
    if (groups.length) { externalNumber = groups[0]; break; }
  }

  const customerName = labelled(lines, "Customer") || labelled(lines, "Name");

  return {
    ok: items.length > 0,
    platform: "ownly",
    externalNumber,
    otp: labelled(lines, "OTP"),
    customerName,
    address: labelled(lines, "Address"),
    paid: null,            // Ownly prints no payment state; treat as Paid downstream
    items,
    taxes: null,
    discount: null,
    total: null,           // no amount on the bill — menu prices fill it in
    warnings,
    raw,
  };
}

// Grab "Label: value" style single-line fields.
function labelled(lines, label) {
  const re = new RegExp("^\\s*" + label + "\\s*:\\s*(.+)$", "i");
  for (const l of lines) {
    const m = l.match(re);
    if (m) return m[1].trim();
  }
  return null;
}

function externalNumber(lines, platform) {
  // Zomato: the line right after "Zomato order:" is the id ("9006 551600").
  for (let i = 0; i < lines.length; i++) {
    if (/\b(zomato|swiggy)\b.*order\s*:?\s*$/i.test(lines[i]) || /^order\s*(id|no|number|#)/i.test(lines[i])) {
      // id may be on the same line after the colon, else the next non-empty line
      const same = lines[i].split(":").slice(1).join(":").trim();
      const cand = same || (lines[i + 1] || "").trim();
      const digits = cand.replace(/[^0-9]/g, "");
      if (digits.length >= 4) return digits;
    }
  }
  // Fallback: a standalone mostly-digits line near the top (first 8 lines).
  for (let i = 0; i < Math.min(lines.length, 8); i++) {
    const digits = lines[i].replace(/[^0-9]/g, "");
    if (/^[\d\s]+$/.test(lines[i]) && digits.length >= 6) return digits;
  }
  return null;
}

/**
 * Parse printout text into a structured online order.
 * @param {string} text - the captured receipt text
 * @returns {{
 *   ok: boolean, platform: string, externalNumber: string|null, otp: string|null,
 *   customerName: string|null, address: string|null,
 *   items: Array<{name:string, qty:number, price:number, lineTotal:number}>,
 *   taxes: number|null, discount: number|null, total: number|null,
 *   warnings: string[], raw: string
 * }}
 */
function parseOnlineOrder(text) {
  const raw = String(text || "");
  const warnings = [];
  const lines = raw.split(/\r?\n/).map((l) => l.trim());

  // Ownly has its own layout (no prices, "Name x Qty" items) — parse it apart
  // from the Swiggy/Zomato qty×price logic below.
  if (detectPlatform(raw) === "ownly") return parseOwnly(lines, raw);

  const platform = detectPlatform(raw);
  if (platform === "unknown") warnings.push("Could not tell if this is Swiggy or Zomato.");

  // ── items ──────────────────────────────────────────────────────────────
  // Walk every line; when one matches the qty×price shape, the item name is the
  // nearest preceding line that isn't blank and isn't a totals/boilerplate line.
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(QTY_LINE);
    if (!m) continue;
    const qty = Number(m[1]);
    const price = Number(m[2]);
    const lineTotal = m[3] != null ? Number(m[3]) : Number((qty * price).toFixed(2));

    let name = null;
    for (let j = i - 1; j >= 0 && j >= i - 4; j--) {
      const prev = lines[j];
      if (!prev) continue;
      if (NOT_A_NAME.test(prev)) break;
      if (QTY_LINE.test(prev)) break; // two qty lines back-to-back: no name between
      name = prev;
      break;
    }
    if (!name) {
      warnings.push(`Found a price line ("${lines[i]}") with no item name above it.`);
      continue;
    }
    items.push({ name, qty, price, lineTotal });
  }
  if (items.length === 0) warnings.push("No items could be read from this printout.");

  // ── totals ─────────────────────────────────────────────────────────────
  let taxes = null, discount = null, total = null;
  for (const l of lines) {
    if (taxes == null && /^tax(es)?\b/i.test(l)) taxes = money(l);
    if (discount == null && /^discount\b/i.test(l)) { const d = money(l); discount = d == null ? null : Math.abs(d); }
    if (/^total\b/i.test(l) && !/sub\s*total/i.test(l)) total = money(l); // last "Total" wins
  }

  // Prepaid? Zomato prints a standalone "PAID" line; "UNPAID" means collect on
  // delivery. null = couldn't tell.
  let paid = null;
  for (const l of lines) {
    if (/^unpaid$/i.test(l)) { paid = false; break; }
    if (/^paid$/i.test(l)) { paid = true; break; }
  }

  const result = {
    ok: items.length > 0 && platform !== "unknown",
    platform,
    externalNumber: externalNumber(lines, platform),
    otp: labelled(lines, "OTP"),
    customerName: labelled(lines, "Name"),
    address: labelled(lines, "Address"),
    paid,
    items,
    taxes,
    discount,
    total,
    warnings,
    raw,
  };

  // Sanity check: do the item line-totals (minus discount) land near the stated
  // total? If not, flag it — staff should eyeball before it books.
  if (total != null && items.length) {
    const sum = items.reduce((s, it) => s + it.lineTotal, 0);
    const expected = sum + (taxes || 0) - (discount || 0);
    if (Math.abs(expected - total) > 1) {
      warnings.push(
        `Item math (${sum} + tax ${taxes || 0} - disc ${discount || 0} = ${expected}) ` +
        `doesn't match the printed Total (${total}). Check before booking.`
      );
    }
  }

  return result;
}

module.exports = { parseOnlineOrder, QTY_LINE, money };
