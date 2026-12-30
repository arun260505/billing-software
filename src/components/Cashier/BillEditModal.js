import { useState } from "react";
import { allAutoChargesFor, billTotals, resolveDiscount } from "../../utils/rates";
import useEscapeClose from "../../hooks/useEscapeClose";
import { isSalon } from "../../utils/businessType";
import ReprintKotModal from "../ReprintKotModal";

// A settled bill, opened for correction: adjust a quantity that was rung up
// twice, drop an item that was never served, add one that was missed — then
// reprint. Totals shown here are the ones that will be saved and charged.
//
// The tax and service lines used to be a hardcoded 5% and 2% here, so correcting
// a bill at a restaurant on any other rate — or on none at all — quoted a total
// the backend then refused to agree with. They now come from the restaurant's
// own charge rows (Admin → Charges), like everywhere else.
function BillEditModal({ bill, items, menuItems, busy, chargedTotal, charges = [],
                         onSetQty, onRemoveGroup, onAddItem, onReprint, onSaveOnly, onReprintKot, onWhatsApp, onClose,
                         stylistOptions = [], onSetStylist, readOnly = false,
                         // Online bills: the verbatim captured platform slip + a reprint handler.
                         onlineReceipt = null, onReprintSlip }) {

    // Esc closes this modal (src/hooks/useEscapeClose.js).
    useEscapeClose(onClose);

    const [method, setMethod] = useState(bill.payment_method || "Cash");
    const [adding, setAdding] = useState(false);
    const [search, setSearch] = useState("");
    // Reprint-KOT item picker (for when a kitchen ticket didn't print fully).
    const [showReprintKot, setShowReprintKot] = useState(false);
    const [rkBusy, setRkBusy] = useState(false);
    // Online bills: show / reprint the captured platform slip.
    const [showSlip, setShowSlip] = useState(false);
    const [slipBusy, setSlipBusy] = useState(false);

    // Merge the order_item rows into one display line per item + price (+ stylist,
    // so a salon service done by two stylists stays as two editable lines). For a
    // restaurant every stylist_id is null, so grouping is unchanged.
    const groups = [];
    const byKey = {};
    // Only online bills (Swiggy/Zomato/Ownly) carry the slip name in line_name;
    // on a normal bill oi.notes can be a genuine item note, so never let it stand
    // in for the item name there.
    const isOnlineBill = ["Swiggy", "Zomato", "Ownly"].includes(bill.source);
    items.forEach((it) => {
        // Online: show the EXACT slip name (e.g. "Parota (2 pcs)") instead of the
        // menu line it mapped to for reports. Normal bills keep item_name.
        const dispName = (isOnlineBill && it.line_name) ? it.line_name : it.item_name;
        const key = `${dispName}|${it.price}|${it.stylist_id || ""}`;
        if (!byKey[key]) {
            byKey[key] = { key, item_name: dispName, price: Number(it.price), qty: 0, rows: [], stylist_id: it.stylist_id || null };
            groups.push(byKey[key]);
        }
        byKey[key].qty += Number(it.quantity);
        byKey[key].rows.push(it);
    });

    // Same arithmetic as backend/utils/billing.js, so the figure on screen is
    // the figure that gets saved.
    const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

    const subtotal = money(groups.reduce((s, g) => s + g.price * g.qty, 0));

    // The bill's discount carries through a correction exactly as the backend
    // recomputes it: a percentage is re-taken off the new subtotal, a flat amount
    // stays (capped at the subtotal).
    const hasPercent = bill.discount_percent !== null && bill.discount_percent !== undefined;
    const discount = resolveDiscount(subtotal, {
        percent: hasPercent ? bill.discount_percent : null,
        amount: bill.discount
    });
    const discountLabel = hasPercent ? `Discount (${Number(bill.discount_percent)}%)` : "Discount";

    const {
        tax: gst,
        service_charge: service,
        grand_total: total,
        tax_lines: taxLines,
        service_lines: serviceLines,
        charge_lines: chargeLines
    } = billTotals(subtotal, allAutoChargesFor(charges, bill.order_type || (bill.table_name ? "Dine-In" : "Takeaway")), discount);

    // What the customer was actually charged when this bill was settled.
    const charged = Number(chargedTotal || 0);
    const difference = Math.round((total - charged) * 100) / 100;
    const changed = Math.abs(difference) >= 0.01;

    const inc = (g) => onSetQty(g.rows[0].id, Number(g.rows[0].quantity) + 1);
    const dec = (g) => {
        const row = g.rows[g.rows.length - 1];
        onSetQty(row.id, Number(row.quantity) - 1);
    };

    const addable = (menuItems || []).filter((mi) =>
        mi.item_name.toLowerCase().includes(search.trim().toLowerCase())
    );
    const pick = (mi) => { onAddItem(mi); setSearch(""); setAdding(false); };

    // A salon bill is identified by its customer and stylist, and holds services.
    const salon = isSalon();
    const noun = salon ? "service" : "item";
    const where = salon
        ? [bill.customer_name || "Walk-in", bill.stylist_name && `Stylist: ${bill.stylist_name}`].filter(Boolean).join(" · ")
        : bill.table_name ? `Table ${bill.table_name}` : "Counter";

    return (
        <div className="tbill-overlay" onClick={onClose}>
            <div className="tbill-modal" onClick={(e) => e.stopPropagation()}>

                <div className="tbill-head">
                    <div>
                        <h2>Bill {bill.order_number}</h2>
                        <span className="tbill-sub">
                            {readOnly
                                ? `${bill.source || "Online"} order · view only`
                                : `${where} · settled · correct & reprint`}
                        </span>
                    </div>
                    <button className="tbill-close" onClick={onClose} disabled={busy}>✕</button>
                </div>

                <div className="tbill-body">
                    {groups.length === 0 ? (
                        <p className="tbill-empty">No {noun}s on this bill.</p>
                    ) : (
                        groups.map((g) => (
                            <div key={g.key} className="tbill-row">
                                <div className="tbill-row-info">
                                    <span className="tbill-name">{g.item_name}</span>
                                    <span className="tbill-unit">₹{g.price.toFixed(2)} each</span>
                                    {salon && onSetStylist && stylistOptions.length > 0 && (
                                        <select
                                            className="tbill-stylist"
                                            value={g.stylist_id || ""}
                                            disabled={busy}
                                            onChange={(e) => onSetStylist(g.rows, e.target.value)}
                                            title="Stylist for this service"
                                        >
                                            <option value="">— stylist —</option>
                                            {stylistOptions.map((s) => (
                                                <option key={s.id} value={s.id}>{s.full_name}</option>
                                            ))}
                                        </select>
                                    )}
                                </div>
                                <div className="tbill-row-right">
                                    {readOnly ? (
                                        <span className="tbill-qty" style={{ minWidth: 28, textAlign: "center" }}>×{g.qty}</span>
                                    ) : (
                                        <div className="tbill-stepper">
                                            <button disabled={busy} onClick={() => dec(g)}>−</button>
                                            <span className="tbill-qty">{g.qty}</span>
                                            <button className="add" disabled={busy} onClick={() => inc(g)}>+</button>
                                        </div>
                                    )}
                                    <span className="tbill-amt">₹{(g.price * g.qty).toFixed(2)}</span>
                                    {!readOnly && (
                                        <button
                                            className="tbill-del"
                                            disabled={busy || groups.length === 1}
                                            title={groups.length === 1
                                                ? `A bill must keep at least one ${noun}`
                                                : `Remove this ${noun}`}
                                            onClick={() => onRemoveGroup(g.rows)}
                                        >✕</button>
                                    )}
                                </div>
                            </div>
                        ))
                    )}

                    {!readOnly && (adding ? (
                        <div className="tbill-add">
                            <input
                                className="tbill-add-search"
                                placeholder={`Search ${noun} to add…`}
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                autoFocus
                            />
                            <div className="tbill-add-list">
                                {addable.length === 0 ? (
                                    <p className="tbill-empty">
                                        {(menuItems || []).length === 0
                                            ? (salon ? "Loading services…" : "Loading menu…")
                                            : `No matching ${noun}s.`}
                                    </p>
                                ) : (
                                    addable.slice(0, 30).map((mi) => (
                                        <button key={mi.id} className="tbill-add-row" disabled={busy} onClick={() => pick(mi)}>
                                            <span>{mi.item_name}</span>
                                            <span className="tbill-add-price">₹{Number(mi.price).toFixed(2)}</span>
                                            <span className="tbill-add-plus">＋</span>
                                        </button>
                                    ))
                                )}
                            </div>
                            <button className="tbill-add-done" onClick={() => { setAdding(false); setSearch(""); }}>Done</button>
                        </div>
                    ) : (
                        <button className="tbill-add-toggle" disabled={busy} onClick={() => setAdding(true)}>
                            ＋ Add a missed {noun}
                        </button>
                    ))}
                </div>

                <div className="tbill-foot">
                  {readOnly ? (
                    <>
                        <div className="tbill-tot"><span>Subtotal</span><span>₹{Number(bill.subtotal || 0).toFixed(2)}</span></div>
                        {Number(bill.discount) > 0 && (
                            <div className="tbill-tot"><span>Discount</span><span>−₹{Number(bill.discount).toFixed(2)}</span></div>
                        )}
                        {Number(bill.tax) > 0 && (
                            <div className="tbill-tot"><span>Taxes</span><span>₹{Number(bill.tax).toFixed(2)}</span></div>
                        )}
                        {Number(bill.service_charge) > 0 && (
                            <div className="tbill-tot"><span>Service</span><span>₹{Number(bill.service_charge).toFixed(2)}</span></div>
                        )}
                        <div className="tbill-tot grand"><span>Total</span><span>₹{Number(bill.grand_total || 0).toFixed(2)}</span></div>
                        <p className="tbill-empty" style={{ marginTop: 8 }}>
                            Online order — recorded from {bill.source || "the platform"}. View only; it can't be edited here.
                        </p>

                        {onlineReceipt && showSlip && (
                            <pre className="tbill-slip">{onlineReceipt}</pre>
                        )}

                        <div className="tbill-slip-actions">
                            {onlineReceipt && (
                                <button
                                    className="tbill-add-toggle"
                                    onClick={() => setShowSlip((v) => !v)}
                                >
                                    {showSlip ? "Hide slip" : "View captured slip"}
                                </button>
                            )}
                            {onlineReceipt && onReprintSlip && (
                                <button
                                    className="tbill-wa"
                                    disabled={slipBusy}
                                    onClick={async () => {
                                        setSlipBusy(true);
                                        try { await onReprintSlip(); }
                                        finally { setSlipBusy(false); }
                                    }}
                                >
                                    {slipBusy ? "Printing…" : "Reprint slip"}
                                </button>
                            )}
                            <button className="tbill-generate" onClick={onClose}>Close</button>
                        </div>
                    </>
                  ) : (
                    <>
                    <div className="tbill-tot"><span>Subtotal</span><span>₹{subtotal.toFixed(2)}</span></div>
                    {discount > 0 && (
                        <div className="tbill-tot"><span>{discountLabel}</span><span>−₹{discount.toFixed(2)}</span></div>
                    )}
                    {[...taxLines, ...serviceLines, ...chargeLines].map((c, i) => (
                        <div className="tbill-tot" key={`${c.charge_name}-${i}`}>
                            <span>{c.charge_name}</span><span>₹{c.amount.toFixed(2)}</span>
                        </div>
                    ))}
                    <div className="tbill-tot grand"><span>Total</span><span>₹{total.toFixed(2)}</span></div>

                    {changed && (
                        <div className={`billedit-diff${difference > 0 ? " up" : " down"}`}>
                            <span>Was charged ₹{charged.toFixed(2)}</span>
                            <span>
                                {difference > 0 ? "Collect" : "Refund"} ₹{Math.abs(difference).toFixed(2)}
                            </span>
                        </div>
                    )}

                    <div className="tbill-pay">
                        <span className="tbill-pay-label">Payment</span>
                        <div className="tbill-pay-methods">
                            {["Cash", "Card", "UPI"].map((m) => (
                                <button
                                    key={m}
                                    className={`tbill-pay-btn${method === m ? " active" : ""}`}
                                    onClick={() => setMethod(m)}
                                >{m}</button>
                            ))}
                        </div>
                    </div>

                    {(() => {
                        const totals = {
                            subtotal, gst, service, total, discount, discountLabel,
                            taxLines: [...taxLines, ...serviceLines],
                            charges: chargeLines
                        };
                        const reprintLabel = busy ? "Working…" : `🖨 ${changed ? "Save & Reprint" : "Reprint"} · ₹${total.toFixed(2)}`;
                        // With a WhatsApp handler, the corrected bill goes out as
                        // "Send on WhatsApp" (send only) or "Bill + WhatsApp" (print
                        // AND send) — no separate print-only button. Both reuse the
                        // same order number (rebill reuses the order). Without a
                        // handler, fall back to the plain reprint button.
                        if (!onWhatsApp) {
                            return (
                                <>
                                    <div className="tbill-deliver-wa">
                                        {/* Save the correction WITHOUT printing — for a
                                            fix that doesn't need a fresh paper copy. */}
                                        {onSaveOnly && (
                                            <button className="tbill-saveonly" disabled={busy || groups.length === 0}
                                                onClick={() => onSaveOnly(method, totals)}>
                                                {busy ? "Working…" : "💾 Save"}
                                            </button>
                                        )}
                                        <button className="tbill-generate" disabled={busy || groups.length === 0}
                                            onClick={() => onReprint(method, totals)}>
                                            {reprintLabel}
                                        </button>
                                    </div>
                                    {/* Re-send only the missed items to the KITCHEN (not
                                        the customer bill) — e.g. the KOT ran out of paper. */}
                                    {onReprintKot && groups.length > 0 && (
                                        <button className="tbill-reprint-kot" disabled={busy}
                                            onClick={() => setShowReprintKot(true)}>
                                            🖨 Reprint KOT (kitchen)
                                        </button>
                                    )}
                                </>
                            );
                        }
                        return (
                            <div className="tbill-deliver-wa">
                                <button className="tbill-wa" disabled={busy || groups.length === 0}
                                    onClick={() => onWhatsApp(method, totals, { print: false })}>
                                    {busy ? "Working…" : "Send on WhatsApp"}
                                </button>
                                <button className="tbill-wa tbill-wa-both" disabled={busy || groups.length === 0}
                                    onClick={() => onWhatsApp(method, totals, { print: true })}>
                                    {busy ? "Working…" : `Bill + WhatsApp · ₹${total.toFixed(2)}`}
                                </button>
                            </div>
                        );
                    })()}
                    </>
                  )}
                </div>

            </div>

            {showReprintKot && (
                <ReprintKotModal
                    title="Reprint kitchen ticket"
                    items={items}
                    busy={rkBusy}
                    onPrint={async (selectedItems) => {
                        setRkBusy(true);
                        try {
                            await onReprintKot(selectedItems);
                            setShowReprintKot(false);
                        } finally {
                            setRkBusy(false);
                        }
                    }}
                    onClose={() => setShowReprintKot(false)}
                />
            )}
        </div>
    );
}

export default BillEditModal;
