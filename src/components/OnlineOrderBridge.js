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
//     'online-alert'), ring a looping beep + show a banner. Several orders can
//     pile up at once (a burst across platforms): each one blinks its own chip and
//     the ring keeps going until EVERY one is opened (stop-on-open) or 2 min pass.
//     No order is dropped just because another is already ringing.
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
const SAFETY_MS = 2 * 60 * 1000;   // auto-drop one platform after 2 min even if nothing opened
const BEEP_EVERY_MS = 2000;        // one "brring-brring" burst every 2s (phone-ring cadence)

export default function OnlineOrderBridge() {
    const [toast, setToast] = useState(null);       // { kind, text }
    // Every platform with a new order still waiting to be opened. A burst across
    // Swiggy + Zomato + Ownly piles up here — each blinks its own chip and the ring
    // keeps going until ALL of them are opened/silenced (so none is missed).
    const [waiting, setWaiting] = useState([]);      // ["swiggy", ...] while ringing
    const lastCapture = useRef({ text: "", at: 0 });

    // Alarm machinery kept in refs so the ringing survives re-renders.
    const audioRef = useRef(null);       // shared AudioContext
    const beepRef = useRef(null);        // the ONE shared beep interval (covers all platforms)
    const waitingRef = useRef([]);       // live mirror of `waiting` for sync reads
    const safetyRef = useRef({});        // platform -> its own 2-min auto-drop timer
    const activePaneRef = useRef(null);  // the partner pane currently open (its own ring is muted)

    const showToast = useCallback((kind, text) => {
        setToast({ kind, text });
        window.setTimeout(() => setToast((t) => (t && t.text === text ? null : t)), 6000);
    }, []);

    // A classic telephone "brring-brring" through the Web Audio API (no asset to
    // ship, no autoplay gesture needed — the till page has been interacted with by
    // login). A carrier tone whose pitch jumps ~20x/sec between two notes (the bell
    // trill / warble) played as TWO short rings with a tiny gap, like a landline.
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
            const t0 = ctx.currentTime;

            // Carrier = the ring tone; a square LFO snaps its pitch between two
            // notes (~420 Hz and ~620 Hz) to make the recognisable phone "trrr".
            const carrier = ctx.createOscillator();
            carrier.type = "triangle";
            carrier.frequency.value = 520;        // centre of the warble
            const lfo = ctx.createOscillator();
            lfo.type = "square";
            lfo.frequency.value = 20;             // 20 Hz warble = the bell trill
            const lfoGain = ctx.createGain();
            lfoGain.gain.value = 100;             // +/-100 Hz -> swings 420..620 Hz
            lfo.connect(lfoGain);
            lfoGain.connect(carrier.frequency);

            const gain = ctx.createGain();
            gain.gain.value = 0.0001;
            carrier.connect(gain);
            gain.connect(ctx.destination);

            // Two rings ("brring  brring"): each ~0.4s on with a 0.2s gap between.
            const VOL = 0.26, RING = 0.4, GAP = 0.2;
            const ringAt = (start) => {
                gain.gain.setValueAtTime(0.0001, start);
                gain.gain.exponentialRampToValueAtTime(VOL, start + 0.03);
                gain.gain.setValueAtTime(VOL, start + RING - 0.05);
                gain.gain.exponentialRampToValueAtTime(0.0001, start + RING);
            };
            ringAt(t0);
            const t1 = t0 + RING + GAP;
            ringAt(t1);

            const end = t1 + RING + 0.02;
            carrier.start(t0); lfo.start(t0);
            carrier.stop(end); lfo.stop(end);
        } catch (e) { /* audio blocked — the banner still shows */ }
    }, []);

    // Push the current waiting list to the chips (every pending platform glows)
    // and keep the single shared ring running exactly while something waits.
    const emitWaiting = useCallback((next) => {
        waitingRef.current = next;
        setWaiting(next);
        try {
            window.dispatchEvent(new CustomEvent("inwallz-order-waiting", { detail: { platforms: next } }));
        } catch (e) { /* noop */ }
        if (next.length > 0 && !beepRef.current) {
            beepOnce();
            beepRef.current = window.setInterval(beepOnce, BEEP_EVERY_MS);
        } else if (next.length === 0 && beepRef.current) {
            window.clearInterval(beepRef.current);
            beepRef.current = null;
        }
    }, [beepOnce]);

    // Drop one platform (opened or timed out). The ring stops only once the LAST
    // waiting platform is gone — the others keep blinking.
    const dropWaiting = useCallback((platform) => {
        const p = String(platform || "").toLowerCase();
        // No-op unless this platform was ACTUALLY waiting. Opening a partner pane
        // that has no pending order must not blank the waiting list — and must not
        // stomp on any other source driving the chips (so the rest keep glowing).
        if (!p || !waitingRef.current.includes(p)) return;
        if (safetyRef.current[p]) { window.clearTimeout(safetyRef.current[p]); delete safetyRef.current[p]; }
        emitWaiting(waitingRef.current.filter((x) => x !== p));
    }, [emitWaiting]);

    // Silence everything at once (banner "Silence", logout).
    const stopAll = useCallback(() => {
        Object.keys(safetyRef.current).forEach((p) => window.clearTimeout(safetyRef.current[p]));
        safetyRef.current = {};
        emitWaiting([]);
    }, [emitWaiting]);

    // A new order on `platform` — add it to the ringing set (a repeat of one
    // already waiting is ignored). Each platform gets its own 2-min safety drop.
    const addWaiting = useCallback((platform) => {
        const p = String(platform || "").toLowerCase();
        if (!p || waitingRef.current.includes(p)) return;
        // Mute OUR ring/blink for the pane you're currently viewing — that partner
        // dashboard already rings itself and its orders are on your screen. Every
        // OTHER platform still alarms so you know to switch to it.
        if (p === activePaneRef.current) return;
        safetyRef.current[p] = window.setTimeout(() => dropWaiting(p), SAFETY_MS);
        emitWaiting([...waitingRef.current, p]);
    }, [emitWaiting, dropWaiting]);

    // Mount: preload enabled partners + listen for alerts and captured printouts.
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
                addWaiting(String(d.platform || "").toLowerCase());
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
    }, [showToast, addWaiting]);

    // Opening/tapping a partner chip clears just THAT platform (the cashier is now
    // handling it); any other waiting orders keep blinking and ringing.
    useEffect(() => {
        const onOpened = (e) => dropWaiting(e && e.detail && e.detail.platform);
        window.addEventListener("inwallz-partner-opened", onOpened);
        return () => window.removeEventListener("inwallz-partner-opened", onOpened);
    }, [dropWaiting]);

    // Track which partner pane is open (the Dashboard tells us), so addWaiting can
    // mute the alarm for the platform you're currently viewing. If that platform
    // is already ringing when you open it, drop it too (you're now on it).
    useEffect(() => {
        const onActive = (e) => {
            const p = (e && e.detail && e.detail.platform) || null;
            activePaneRef.current = p;
            if (p) dropWaiting(p);
        };
        window.addEventListener("inwallz-active-platform", onActive);
        return () => window.removeEventListener("inwallz-active-platform", onActive);
    }, [dropWaiting]);

    // Clean up any running alarm on unmount (e.g. logout).
    useEffect(() => () => stopAll(), [stopAll]);

    if (!inShell()) return null;

    const first = waiting[0];
    const openFromBanner = () => {
        if (!first) return;
        dropWaiting(first);
        window.dispatchEvent(new CustomEvent("inwallz-open-partner", { detail: { platform: first } }));
    };

    const alarmColor = (first && ALARM_COLOR[first]) || "#111827";

    return (
        <>
            {waiting.length > 0 && (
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
                    <span>
                        {waiting.length === 1
                            ? `New ${label(first)} order!`
                            : `${waiting.length} new orders — ${waiting.map(label).join(", ")}`}
                    </span>
                    <button
                        type="button"
                        onClick={openFromBanner}
                        style={{
                            marginLeft: 6, padding: "6px 14px", borderRadius: 8, border: "none",
                            background: "#fff", color: alarmColor, fontWeight: 800, fontSize: 14,
                            cursor: "pointer",
                        }}
                    >
                        {waiting.length > 1 ? `Open ${label(first)}` : "Open"}
                    </button>
                    <button
                        type="button"
                        onClick={stopAll}
                        title="Silence all"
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
