import { useCallback, useEffect, useRef, useState } from "react";
import onlineOrderService from "../services/onlineOrderService";
import printerSettingService from "../services/printerSettingService";
import { parseChannels } from "../utils/orderChannels";

// OnlineOrderBridge — the glue between the native till shell (InWallzTill.exe) and
// the Swiggy / Zomato (and any further partner) view it can show below the tables.
//
// It does three jobs, all only inside the shell (it renders nothing in a plain
// browser, so it is safe to mount everywhere):
//
//  1. PRELOAD — on login it tells the shell which partners are enabled, so the
//     shell builds their dashboards HIDDEN and keeps them listening in the
//     background. The alarm can then fire before the cashier ever opens the view.
//  2. ALARM — when a partner dashboard signals a new order (the shell posts
//     'online-alert'), ring a looping beep + show a banner until the cashier
//     opens that partner's view (stop-on-open) or 2 minutes pass (safety).
//  3. BOOK — when staff print an order on a partner dashboard, the shell captures
//     the printout TEXT ('online-capture') and we book it via the ingest endpoint.

const inShell = () =>
    typeof window !== "undefined" && window.chrome && window.chrome.webview;

const label = (p) => {
    const k = String(p).toLowerCase();
    if (k === "swiggy") return "Swiggy";
    if (k === "zomato") return "Zomato";
    if (k === "ownly") return "Ownly";
    return k ? k.charAt(0).toUpperCase() + k.slice(1) : "Online";
};

const ALARM_COLOR = { swiggy: "#fc8019", zomato: "#e23744", ownly: "#ff297d" };
const SAFETY_MS = 2 * 60 * 1000;   // stop ringing after 2 min even if nothing opened
const BEEP_EVERY_MS = 1300;

export default function OnlineOrderBridge() {
    const [toast, setToast] = useState(null);       // { kind, text }
    const [alarm, setAlarm] = useState(null);        // { platform } while ringing
    const lastCapture = useRef({ text: "", at: 0 });

    // Alarm machinery kept in refs so the ringing survives re-renders.
    const audioRef = useRef(null);       // shared AudioContext
    const beepRef = useRef(null);        // setInterval id
    const safetyRef = useRef(null);      // setTimeout id
    const alarmingRef = useRef(false);   // are we currently ringing?

    const showToast = useCallback((kind, text) => {
        setToast({ kind, text });
        window.setTimeout(() => setToast((t) => (t && t.text === text ? null : t)), 6000);
    }, []);

    // One short beep through the Web Audio API (no asset to ship, no autoplay
    // gesture needed — the till page has been interacted with by login).
    const beepOnce = useCallback(() => {
        try {
            let ctx = audioRef.current;
            if (!ctx) {
                const AC = window.AudioContext || window.webkitAudioContext;
                if (!AC) return;
                ctx = new AC();
                audioRef.current = ctx;
            }
            if (ctx.state === "suspended" && ctx.resume) ctx.resume();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = "square";
            osc.frequency.value = 880;
            gain.gain.setValueAtTime(0.0001, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.37);
        } catch (e) { /* audio blocked — the banner still shows */ }
    }, []);

    const stopAlarm = useCallback(() => {
        alarmingRef.current = false;
        if (beepRef.current) { window.clearInterval(beepRef.current); beepRef.current = null; }
        if (safetyRef.current) { window.clearTimeout(safetyRef.current); safetyRef.current = null; }
        setAlarm(null);
    }, []);

    const startAlarm = useCallback((platform) => {
        if (alarmingRef.current) return;             // already ringing — one alarm at a time
        alarmingRef.current = true;
        setAlarm({ platform });
        beepOnce();
        beepRef.current = window.setInterval(beepOnce, BEEP_EVERY_MS);
        safetyRef.current = window.setTimeout(() => stopAlarm(), SAFETY_MS);
    }, [beepOnce, stopAlarm]);

    // Ask the shell to preload the enabled partner panes (background listening),
    // and listen for new-order alerts + captured printouts it forwards.
    useEffect(() => {
        if (!inShell()) return undefined;

        let cancelled = false;

        // 1) PRELOAD on login — which partners does this shop have switched on?
        (async () => {
            try {
                const res = await printerSettingService.getPrinterSetting();
                const platforms = parseChannels(res.data?.data?.setting?.order_channels)
                    .filter((c) => c.group === "online")
                    .map((c) => String(c.key).toLowerCase());
                if (!cancelled && platforms.length && inShell()) {
                    window.chrome.webview.postMessage({ type: "online-preload", platforms });
                }
            } catch (e) { /* no settings yet — nothing to preload */ }
        })();

        // 2) + 3) messages from the shell.
        const onMessage = async (e) => {
            const d = e && e.data;
            if (!d) return;

            // ── New-order alarm ────────────────────────────────────────────────
            if (d.type === "online-alert") {
                startAlarm(String(d.platform || "").toLowerCase());
                return;
            }

            // ── Captured printout → book the order ─────────────────────────────
            if (d.type !== "online-capture") return;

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
            cancelled = true;
            try { window.chrome.webview.removeEventListener("message", onMessage); } catch (e) { /* noop */ }
        };
    }, [showToast, startAlarm]);

    // Stop the alarm the moment a partner view is opened (by the banner's Open
    // button OR by the cashier tapping the chip directly). Dashboard fires this.
    useEffect(() => {
        const onOpened = () => stopAlarm();
        window.addEventListener("inwallz-partner-opened", onOpened);
        return () => window.removeEventListener("inwallz-partner-opened", onOpened);
    }, [stopAlarm]);

    // Tell the table bar which platform has an order waiting, so its chip can
    // glow while the alarm is ringing (and stop when it's opened/silenced).
    useEffect(() => {
        window.dispatchEvent(new CustomEvent("inwallz-order-waiting", {
            detail: { platform: alarm ? alarm.platform : null },
        }));
    }, [alarm]);

    // Clean up any running alarm on unmount (e.g. logout).
    useEffect(() => () => stopAlarm(), [stopAlarm]);

    if (!inShell()) return null;

    const openFromBanner = () => {
        const platform = alarm && alarm.platform;
        stopAlarm();
        if (platform) {
            window.dispatchEvent(new CustomEvent("inwallz-open-partner", { detail: { platform } }));
        }
    };

    const alarmColor = (alarm && ALARM_COLOR[alarm.platform]) || "#111827";

    return (
        <>
            {alarm && (
                <div
                    role="alert"
                    style={{
                        position: "fixed", top: 16, left: "50%", transform: "translateX(-50%)",
                        zIndex: 9100, display: "flex", alignItems: "center", gap: 14,
                        padding: "12px 16px", borderRadius: 12, color: "#fff", fontSize: 16,
                        fontWeight: 700, background: alarmColor,
                        boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
                        animation: "inwallz-alarm-pulse 1s ease-in-out infinite",
                    }}
                >
                    <span style={{ fontSize: 20 }}>🔔</span>
                    <span>New {label(alarm.platform)} order!</span>
                    <button
                        type="button"
                        onClick={openFromBanner}
                        style={{
                            marginLeft: 6, padding: "6px 14px", borderRadius: 8, border: "none",
                            background: "#fff", color: alarmColor, fontWeight: 800, fontSize: 14,
                            cursor: "pointer",
                        }}
                    >
                        Open
                    </button>
                    <button
                        type="button"
                        onClick={stopAlarm}
                        title="Silence"
                        style={{
                            padding: "6px 10px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.6)",
                            background: "transparent", color: "#fff", fontWeight: 700, fontSize: 14,
                            cursor: "pointer",
                        }}
                    >
                        Silence
                    </button>
                    <style>{"@keyframes inwallz-alarm-pulse{0%,100%{opacity:1}50%{opacity:.78}}"}</style>
                </div>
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
