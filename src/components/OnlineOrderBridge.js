import { useCallback, useEffect, useRef, useState } from "react";
import onlineOrderService from "../services/onlineOrderService";
import printerSettingService from "../services/printerSettingService";

// OnlineOrderBridge — the glue between the native till shell (InWallzTill.exe) and
// the Swiggy/Zomato sidebar it can show.
//
//   1. If we're running INSIDE the shell (WebView2) and this shop has Swiggy/Zomato
//      switched on, tell the shell to open the sidebar for those platforms.
//   2. When staff print an order on the partner dashboard, the shell captures the
//      printout TEXT and posts it here; we book it via /api/online-orders/ingest
//      and show the result (or, if items aren't linked yet, say which ones).
//
// Does nothing in an ordinary browser or on a shop with no online channels, so it
// is safe to mount everywhere.

const inShell = () =>
    typeof window !== "undefined" && window.chrome && window.chrome.webview;

const label = (p) => (String(p).toLowerCase() === "swiggy" ? "Swiggy" : "Zomato");

export default function OnlineOrderBridge() {
    const [toast, setToast] = useState(null);       // { kind, text }
    const [hasSidebar, setHasSidebar] = useState(false);
    const announced = useRef(false);
    const lastCapture = useRef({ text: "", at: 0 });

    const showToast = useCallback((kind, text) => {
        setToast({ kind, text });
        window.setTimeout(() => setToast((t) => (t && t.text === text ? null : t)), 6000);
    }, []);

    // 1. Ask the shell to open the sidebar once we know which platforms are on.
    useEffect(() => {
        if (!inShell()) return undefined;

        const tryAnnounce = async () => {
            if (announced.current) return;
            if (!localStorage.getItem("token")) return; // wait until logged in
            try {
                const res = await printerSettingService.getPrinterSetting();
                const ch = String(res.data?.data?.setting?.order_channels || "")
                    .split(",")
                    .map((s) => s.trim().toLowerCase());
                const platforms = ["swiggy", "zomato"].filter((p) => ch.includes(p));
                announced.current = true; // read succeeded — announce once per session
                if (platforms.length) {
                    window.chrome.webview.postMessage({ type: "online-sidebar", platforms });
                    setHasSidebar(true);
                }
            } catch (e) {
                /* no token yet / transient — the interval retries */
            }
        };

        tryAnnounce();
        const timer = window.setInterval(tryAnnounce, 10000);
        return () => window.clearInterval(timer);
    }, []);

    // 2. Receive a captured printout and book it.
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

    const toggleSidebar = () => {
        if (inShell()) window.chrome.webview.postMessage({ type: "online-sidebar-toggle" });
    };

    if (!inShell()) return null;

    return (
        <>
            {hasSidebar && (
                <button
                    type="button"
                    onClick={toggleSidebar}
                    title="Show / hide the Swiggy / Zomato panel"
                    style={{
                        position: "fixed", right: 12, bottom: 12, zIndex: 9000,
                        padding: "8px 12px", borderRadius: 999, border: "none",
                        background: "#1f2937", color: "#fff", fontSize: 13, cursor: "pointer",
                        boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
                    }}
                >
                    ⇄ Online
                </button>
            )}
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
