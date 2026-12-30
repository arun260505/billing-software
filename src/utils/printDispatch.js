import api from "../services/api";
import { buildBillText, buildKotText, buildTestText, buildReportSlipText } from "./receiptText";
import { printBill, isAnandhiShop } from "./billPrinter";
import { printBillImage } from "./billImagePrint";
import { printKitchenTicket } from "./kitchenPrinter";
import { printTestSlip } from "./testPrint";
import { isNativeApp } from "../services/serverConfig";

/**
 * One place that decides HOW a receipt reaches paper.
 *
 * Preferred: hand the text to the local backend, which spools it straight to the
 * configured printer — no dialog, and bills and kitchen tickets land on the right
 * device. If that is unavailable (cloud node, printer not chosen yet, printer
 * off), fall back to the old browser print dialog so a bill can still be produced
 * by hand rather than being lost.
 *
 * Every function here resolves to { direct, reason } and never rejects — a
 * printing problem must not take down the sale that produced it.
 */

async function sendDirect(text, target) {
    const res = await api.post("/print", { text, target });
    if (!res.data?.success) {
        throw new Error(res.data?.message || "Print failed.");
    }
    return res.data;
}

function reasonFrom(err) {
    return (
        err?.response?.data?.message ||
        err?.message ||
        "Could not reach the printer."
    );
}

/**
 * @param {object}   args.payload  what to print, per kind
 * @param {string}   args.target   "cashier" | "kitchen"
 * @param {function} args.buildText  payload -> text for the printer
 * @param {function} args.fallback   opens the browser print dialog
 */
// The browser print dialog only makes sense on a real browser (the cashier PC).
// On the phone (Capacitor) there is no thermal printer and no useful dialog, so
// opening the HTML template just dumps a confusing page into the waiter's app.
// There, tell the waiter what went wrong instead — almost always "no printer set
// on the till", which the manager fixes on the cashier's Printer page.
function onFailure(reason, fallback) {
    if (isNativeApp()) {
        try { window.alert(`Couldn't print: ${reason}`); } catch { /* no window */ }
        return;
    }
    fallback();
}

async function dispatch({ payload, target, buildText, fallback }) {
    let text;
    try {
        text = buildText(payload);
    } catch (e) {
        console.error("Receipt formatting failed:", e);
        onFailure("could not format the receipt.", fallback);
        return { direct: false, reason: "Could not format the receipt." };
    }

    try {
        const data = await sendDirect(text, target);
        return { direct: true, printer: data?.data?.printer };
    } catch (err) {
        const reason = reasonFrom(err);
        console.warn(`Direct print unavailable (${reason})`);
        onFailure(reason, fallback);
        return { direct: false, reason };
    }
}

/** The customer bill. Always the cashier printer. */
export function printBillNow({ order = {}, restaurant = {}, format = {} }) {
    const textDispatch = () => dispatch({
        payload: { order, restaurant, format },
        target: "cashier",
        buildText: buildBillText,
        fallback: () => printBill({ order, restaurant, format })
    });

    // Anandhi Bhavan prints the bill as an IMAGE (the app's Arial layout — the
    // approved format) instead of the printer's built-in blocky font. Any failure
    // — no printer yet, render error, network — falls back to the normal text path
    // below, so a bill is never lost. Every other shop is unchanged.
    const paper = format.paper_size || "thermal";
    if (isAnandhiShop(restaurant) && paper !== "a4") {
        return printBillImage({ order, restaurant, format })
            .then((r) => ({ direct: true, printer: r && r.printer }))
            .catch((e) => {
                console.warn(`Anandhi image bill failed (${e && e.message}); using text.`);
                return textDispatch();
            });
    }
    return textDispatch();
}

/**
 * Reprint a verbatim block of text to the cashier printer — used to reprint a
 * captured online slip (Swiggy/Zomato/Ownly) exactly as it came in. On a direct
 * failure it opens the browser print dialog with the same text so the reprint is
 * never lost.
 */
export function printRawNow(text, target = "cashier") {
    const body = String(text || "");
    return dispatch({
        payload: body,
        target,
        buildText: (t) => t,
        fallback: () => {
            try {
                const w = window.open("", "_blank", "width=380,height=600");
                if (!w) return;
                w.document.write(
                    `<pre style="font:12px/1.35 monospace;white-space:pre-wrap;margin:8px">` +
                    body.replace(/&/g, "&amp;").replace(/</g, "&lt;") +
                    `</pre>`
                );
                w.document.close();
                w.focus();
                w.print();
            } catch { /* ignore — the direct path already reported */ }
        }
    });
}

/** The kitchen ticket. Routes to the kitchen printer only on a two-printer setup. */
export function printKotNow({ order = {}, restaurant = {}, format = {} }) {
    return dispatch({
        payload: { order, restaurant, format },
        target: "kitchen",
        buildText: buildKotText,
        fallback: () => printKitchenTicket({ order, restaurant, format })
    });
}

/** A report summary slip. Always the cashier (billing) printer, never the
 *  kitchen. Fallback is the browser dialog so a report can still reach paper. */
export function printReportSlipNow({ data = {}, restaurantName = "", salon = false, range = {}, paperSize = "thermal" }) {
    return dispatch({
        payload: { data, restaurantName, salon, range, paperSize },
        target: "cashier",
        buildText: buildReportSlipText,
        fallback: () => { try { window.print(); } catch { /* no window */ } }
    });
}

/** The Test print button on the cashier's Printer page. */
export function printTestNow({ printerName = "", role = "", restaurantName = "", target = "cashier" }) {
    return dispatch({
        payload: { printerName, role, restaurantName },
        target,
        buildText: buildTestText,
        fallback: () => printTestSlip({ printerName, role, restaurantName })
    });
}

const printDispatch = { printBillNow, printKotNow, printTestNow, printReportSlipNow };

export default printDispatch;
