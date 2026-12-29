import { useCallback, useEffect, useRef, useState } from "react";
import onlineOrderService from "../services/onlineOrderService";

// OnlineOrderBridge — the glue between the native till shell (InWallzTill.exe) and
// the Swiggy/Zomato partner view it can show full-width.
//
// Opening the partner view is driven by the cashier's "Online" tab (it posts
// { type: 'online-show', platforms } to the shell). This component only handles
// the way BACK: when staff print an order on a partner dashboard, the shell
// captures the printout TEXT and posts it here, and we book it via
// /api/online-orders/ingest and show the result (or, if items aren't linked yet,
// say which ones).
//
// Does nothing in an ordinary browser, so it is safe to mount everywhere.

const inShell = () =>
    typeof window !== "undefined" && window.chrome && window.chrome.webview;

const label = (p) => (String(p).toLowerCase() === "swiggy" ? "Swiggy" : "Zomato");

export default function OnlineOrderBridge() {
    const [toast, setToast] = useState(null);       // { kind, text }
    const lastCapture = useRef({ text: "", at: 0 });

    const showToast = useCallback((kind, text) => {
        setToast({ kind, text });
        window.setTimeout(() => setToast((t) => (t && t.text === text ? null : t)), 6000);
    }, []);

    // Receive a captured printout from the partner view and book it.
    useEffect(() => {
        if (!inShell()) return undefined;

        const onMessage = async (e) => {
            const d = e && e.data;
            if (!d || d.type !== "online-capture") return;

            const text = String(d.text || "");
            const platform = String(d.platform || "");
            if (!text.trim()) return;

            // The hook can fire twice (print override + beforeprint); ignore an
            // identical capture seen moments ago.
            const now = Date.now();
            if (text === lastCapture.current.text && now - lastCapture.current.at < 8000) return;
            lastCapture.current = { text, at: now };

            try {
                const res = await onlineOrderService.ingest(platform, text);
                const data = res.data?.data || {};
                if (data.duplicate) {
                    showToast("info", `${label(platform)} order already in InWallz${data.order_number ? " (" + data.order_number + ")" : ""}.`);
                } else {
                    showToast(
                        "ok",
                        `${label(platform)} order booked${data.order_number ? ": " + data.order_number : ""}` +
                        `${data.grand_total != null ? " · ₹" + data.grand_total : ""}`
                    );
                }
            } catch (err) {
                const r = err.response;
                if (r && r.status === 409 && r.data && r.data.code === "unmapped_items") {
                    const list = (r.data.unmapped || []).join(", ");
                    // Needs the owner to act, so a clear blocking prompt (bridged to
                    // the tidy in-app popup) rather than a toast that scrolls away.
                    window.alert(
                        `This ${label(platform)} order has items not linked to your menu yet:\n\n` +
                        list +
                        `\n\nLink them in Settings → Online Items, then print the order again.`
                    );
                } else {
                    showToast("warn", (r && r.data && r.data.message) || "Could not book the online order.");
                }
            }
        };

        window.chrome.webview.addEventListener("message", onMessage);
        return () => {
            try { window.chrome.webview.removeEventListener("message", onMessage); } catch (e) { /* noop */ }
        };
    }, [showToast]);

    if (!inShell()) return null;

    return (
        <>
            {toast && (
                <div
                    role="status"
                    style={{
                        position: "fixed", left: "50%", bottom: 64, transform: "translateX(-50%)",
                        zIndex: 9001, maxWidth: "80vw", padding: "10px 16px", borderRadius: 8,
                        color: "#fff", fontSize: 14, boxShadow: "0 4px 14px rgba(0,0,0,0.3)",
                        background:
                            toast.kind === "ok" ? "#16a34a" :
                            toast.kind === "warn" ? "#b45309" : "#334155",
                    }}
                >
                    {toast.text}
                </div>
            )}
        </>
    );
}
