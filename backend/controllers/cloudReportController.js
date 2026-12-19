const cfg = require("../sync/syncConfig");
const localActivation = require("../sync/localActivation");

// How long to wait on the cloud before treating it as unreachable. A cashier is
// watching, so this must be short enough that a dead connection fails fast with
// a clear "no internet" message rather than hanging.
const TIMEOUT_MS = 12000;

// GET /api/cloud-reports?from=&to=
//
// Till-side proxy. A cashier on the till opens the shop's reports here; the till
// fetches them from the cloud using its own machine sync key (obtained at
// activation), so the cashier sees the SAME figures the owner sees online — all
// tills combined, full history — WITHOUT a cloud login, and the cloud only ever
// returns this one shop's report data. Staff-authenticated (any role).
//
// On the cloud node CLOUD_SYNC_URL is unset, so this returns no_cloud and is
// never used there — the owner uses the real reports page instead.
exports.overview = async (req, res) => {
    if (!cfg.cloudUrl) {
        return res.status(503).json({
            success: false,
            code: "no_cloud",
            message: "Online reports aren't set up on this till."
        });
    }

    let stored = null;
    try {
        stored = await localActivation.getStored();
    } catch (_) {
        // No activation row (e.g. a cloud deployment) — handled below.
    }

    const key = (stored && stored.sync_key) || cfg.syncKey;
    const ruuid = stored && stored.restaurant_uuid;

    if (!key || !ruuid) {
        return res.status(409).json({
            success: false,
            code: "not_activated",
            message:
                "This till isn't linked to the cloud yet, so online reports aren't available."
        });
    }

    const qs = new URLSearchParams({
        restaurant_uuid: ruuid,
        from: req.query.from || "",
        to: req.query.to || ""
    }).toString();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);

    try {
        const resp = await fetch(`${cfg.cloudUrl}/api/sync/reports?${qs}`, {
            headers: { "x-sync-key": key },
            signal: ctrl.signal
        });
        const body = await resp.json().catch(() => null);

        if (!resp.ok || !body || !body.success) {
            return res.status(502).json({
                success: false,
                code: "cloud_error",
                message: (body && body.message) || "The cloud could not return the reports."
            });
        }

        return res.json({ success: true, data: body.data });
    } catch (e) {
        // Aborted (timeout) or a dead network — ask the cashier to reconnect.
        return res.status(503).json({
            success: false,
            code: "offline",
            message: "No internet connection. Please connect to the internet and try again."
        });
    } finally {
        clearTimeout(timer);
    }
};
