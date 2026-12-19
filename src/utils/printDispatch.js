import api from "../services/api";
import { buildBillText, buildKotText, buildTestText, buildReportSlipText } from "./receiptText";
import { printBill } from "./billPrinter";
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

/**
 * The customer bill. Always the cashier printer.
 *
 * Prefers the IMAGE path, so the bill prints in the app's own font (matching the
 * on-screen preview) rather than the printer's blocky built-in font. If the
 * image path is unavailable or fails for any reason — not the till PC, no
 * printer chosen yet, a render error, the phone app — it falls straight back to
 * the proven text path (which itself falls back to the browser dialog). A bill
 * is never lost to the nicer-font attempt.
 */
export async function printBillNow({ order = {}, restaurant = {}, format = {} }) {
    const paper = (format && format.paper_size) || "thermal";

    // The phone has no thermal printer; A4 is a full document, not a roll image.
    if (!isNativeApp() && paper !== "a4") {
        try {
            const r = await printBillImage({ order, restaurant, format });
            return { direct: true, mode: "image", printer: r && r.printer };
        } catch (err) {
            console.warn(`Image bill print unavailable (${reasonFrom(err)}); using text.`);
            // fall through to the text path
        }
    }

    return dispatch({
        payload: { order, restaurant, format },
        target: "cashier",
        buildText: buildBillText,
        fallback: () => printBill({ order, restaurant, format })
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
