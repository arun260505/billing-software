// Charges, and the one way to total a bill on screen.
//
// GST and the service charge are CHARGE ROWS (Admin → Charges), not settings.
// A row's charge_role decides which line of the bill it lands on:
//
//   'Tax'     -> the GST line          (orders.tax)
//   'Service' -> the service line      (orders.service_charge)
//   'Charge'  -> an itemised extra     (packing, delivery, AC …)
//
// auto_apply = 1 puts it on every bill of a matching order type; auto_apply = 0
// leaves it as a chip the cashier taps at settle time.
//
// This mirrors backend/utils/billing.js exactly: same filtering, same rounding,
// same order of operations. The backend is still the authority — it recomputes
// every total it stores — but the screen must predict it correctly, because a
// receipt that disagrees with the database is the bug this module exists to
// prevent.
//
// There is deliberately no default rate. GST used to be a hardcoded 5% (plus a
// 2% service charge) applied to every bill with no way to switch it off, which
// is wrong for every restaurant not registered for GST. No tax charge row now
// means no tax.

export const ROLES = { TAX: "Tax", SERVICE: "Service", CHARGE: "Charge" };

// Round to paise the way the backend does.
export const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Anything unrecognised is an ordinary charge — never silently a tax. */
export function normalizeRole(role) {
    const r = String(role || "").trim().toLowerCase();
    if (r === "tax") return ROLES.TAX;
    if (r === "service") return ROLES.SERVICE;
    return ROLES.CHARGE;
}

/** A charge row is usable only with a name and a numeric amount. */
export function isValidCharge(c) {
    return Boolean(c) &&
        String(c.charge_name || "").trim() !== "" &&
        Number.isFinite(Number(c.amount));
}

/**
 * Does this charge apply to an order of this type? Rows carrying none of the
 * applies_* flags (charges already stored on a settled order) always apply.
 */
export function appliesToOrderType(charge, orderType) {
    const hasFlags =
        "applies_dinein" in charge ||
        "applies_takeaway" in charge ||
        "applies_delivery" in charge;
    if (!hasFlags) return true;

    const t = String(orderType || "Dine-In").toLowerCase();
    if (t === "takeaway" || t === "parcel" || t === "take away") {
        return Boolean(Number(charge.applies_takeaway));
    }
    if (t === "delivery") return Boolean(Number(charge.applies_delivery));
    return Boolean(Number(charge.applies_dinein));
}

const isActiveCharge = (c) => String(c.status || "Active") === "Active";

/**
 * A charge the bill applies on its own, locked, with nobody choosing it:
 * auto_apply AND not removable — this is where GST / service charge live.
 * Mirrors backend/utils/billing.js isLockedAuto.
 */
export const isLockedAuto = (c) =>
    Boolean(Number(c.auto_apply)) && !Boolean(Number(c.removable));

/**
 * A charge that shows on the bill screen as a PRE-SELECTED chip: applied to
 * every matching bill, but the cashier/waiter can tap it off (auto_apply AND
 * removable). A packing / parcel fee an admin marked "apply to all, but can be
 * removed".
 */
export const isPreselectedCharge = (c) =>
    Boolean(Number(c.auto_apply)) && Boolean(Number(c.removable));

/**
 * The charges that belong on a bill: active, valid, matching the order type.
 * `onlyAuto` keeps just the LOCKED autos — the ones applied without anyone
 * choosing them (see isLockedAuto).
 */
export function applicableCharges(charges, orderType, onlyAuto = false) {
    return (Array.isArray(charges) ? charges : []).filter(
        (c) =>
            isValidCharge(c) &&
            isActiveCharge(c) &&
            appliesToOrderType(c, orderType) &&
            (!onlyAuto || isLockedAuto(c))
    );
}

/** GST / service charge / locked fees — on the bill before anyone touches it. */
export function autoChargesFor(charges, orderType) {
    return applicableCharges(charges, orderType, true);
}

/**
 * The chips on the bill screen: everything that is not a locked auto. Opt-in
 * charges start unselected; removable autos (isPreselectedCharge) start selected.
 */
export function optionalChargesFor(charges, orderType) {
    return applicableCharges(charges, orderType).filter((c) => !isLockedAuto(c));
}

// For a removable extra, admin decides where it STARTS ticked. Cashier defaults
// ON (a row with no column yet reads as on); the waiter app defaults OFF.
const preselectsCashier = (c) =>
    isPreselectedCharge(c) &&
    (c.preselect_cashier === undefined || c.preselect_cashier === null
        ? true
        : Boolean(Number(c.preselect_cashier)));
const preselectsWaiter = (c) =>
    isPreselectedCharge(c) && Boolean(Number(c.preselect_waiter));

// A parcel / packing fee belongs on a TAKEAWAY, not on a dine-in meal. On a table
// (Dine-In) order it still SHOWS as a chip, but it never starts ticked — the
// cashier adds it only if part of the order is actually parcelled. Applies to
// every restaurant.
const isParcelLikeCharge = (c) => /parcel|packing/i.test(String(c.charge_name || ""));
const skipOnDineIn = (c, orderType) =>
    String(orderType) === "Dine-In" && isParcelLikeCharge(c);

/** Removable extras that start TICKED on the cashier bill. */
export function preselectedCashierChargesFor(charges, orderType) {
    return applicableCharges(charges, orderType)
        .filter((c) => preselectsCashier(c) && !skipOnDineIn(c, orderType));
}

/** Removable extras that start TICKED on the waiter app. */
export function preselectedWaiterChargesFor(charges, orderType) {
    return applicableCharges(charges, orderType)
        .filter((c) => preselectsWaiter(c) && !skipOnDineIn(c, orderType));
}

/**
 * Every charge that applies to a matching bill on its own — locked AND removable
 * autos. Used only where a bill's charges are being RE-derived rather than picked
 * (correcting a settled bill), so a removable auto that was on the bill stays on
 * it. The chip screens use autoChargesFor + optionalChargesFor instead.
 */
export function allAutoChargesFor(charges, orderType) {
    return applicableCharges(charges, orderType).filter((c) => Boolean(Number(c.auto_apply)));
}

/**
 * Resolve charge rows to rupee amounts against the goods subtotal.
 * Percentage charges are a percentage of the subtotal, not of the taxed total.
 */
export function resolveCharges(charges, subtotal) {
    const sub = money(subtotal);
    return (Array.isArray(charges) ? charges : [])
        .filter(isValidCharge)
        .map((c) => ({
            charge_name: String(c.charge_name).trim(),
            charge_role: normalizeRole(c.charge_role),
            amount: c.charge_type === "Percentage"
                ? money((sub * Number(c.amount)) / 100)
                : money(Number(c.amount))
        }));
}

/** Bucket resolved charges into the three lines a bill shows. */
export function splitCharges(resolved) {
    const list = Array.isArray(resolved) ? resolved : [];
    const of = (role) => list.filter((c) => normalizeRole(c.charge_role) === role);
    const sum = (rows) => money(rows.reduce((s, c) => s + Number(c.amount || 0), 0));

    const tax_lines = of(ROLES.TAX);
    const service_lines = of(ROLES.SERVICE);
    const charge_lines = of(ROLES.CHARGE);

    return {
        tax: sum(tax_lines),
        service_charge: sum(service_lines),
        charges_total: sum(charge_lines),
        tax_lines,
        service_lines,
        charge_lines
    };
}

/**
 * The rupee discount on a bill: `percent` of the goods subtotal when a percent
 * is given, otherwise the flat `amount`. Never negative, never more than the
 * subtotal. Mirrors backend/utils/billing.js resolveDiscount.
 */
export function resolveDiscount(subtotal, { percent = null, amount = 0 } = {}) {
    const sub = money(subtotal);
    const hasPercent = percent !== null && percent !== undefined && percent !== "";
    const raw = hasPercent ? (sub * Number(percent)) / 100 : Number(amount);
    return money(Math.min(Math.max(Number.isFinite(raw) ? raw : 0, 0), sub));
}

/**
 * Total a bill from its subtotal and the charge rows that apply to it.
 *
 * Each bucket is rounded to paise before being summed, because those are the
 * lines the customer reads on the receipt — the total has to be the sum of what
 * is printed.
 *
 * A discount (rupees) comes off the goods first; tax and percentage charges are
 * worked out on what is left (`taxable`). `subtotal` stays the undiscounted goods.
 *
 * @param {number} subtotal
 * @param {Array}  charges  charge rows (unresolved) that apply to this bill
 * @param {number} discount rupees off the goods (clamped to 0…subtotal)
 * @returns {{subtotal, discount, taxable, tax, service_charge, charges_total,
 *            grand_total, tax_lines, service_lines, charge_lines}}
 */
export function billTotals(subtotal, charges = [], discount = 0) {
    const sub = money(subtotal);
    const disc = money(Math.min(Math.max(Number(discount) || 0, 0), sub));
    const taxable = money(sub - disc);
    const split = splitCharges(resolveCharges(charges, taxable));

    return {
        subtotal: sub,
        discount: disc,
        taxable,
        tax: split.tax,
        service_charge: split.service_charge,
        charges_total: split.charges_total,
        grand_total: money(taxable + split.tax + split.service_charge + split.charges_total),
        tax_lines: split.tax_lines,
        service_lines: split.service_lines,
        charge_lines: split.charge_lines
    };
}

/** Total from line items, for screens that hold a cart rather than a subtotal. */
export function billTotalsFromItems(items, charges = [], discount = 0) {
    return billTotals(
        (Array.isArray(items) ? items : [])
            .reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0),
        charges,
        discount
    );
}
