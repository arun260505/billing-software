import AppRoutes from "./routes/AppRoutes";
import NetworkGate from "./components/NetworkGate";
import WifiGuard from "./components/WifiGuard";
import ServerConfig from "./components/ServerConfig";
import AppNotify, { installAlertBridge } from "./components/AppNotify";
import OnlineOrderBridge from "./components/OnlineOrderBridge";
import OwnerNotificationDaemon from "./ownerApp/OwnerNotificationDaemon";
import { isNativeApp, getStoredServer, hasBakedApiUrl, isManualMode, isOwnerApp } from "./services/serverConfig";

// Every window.alert() in the app now shows as a tidy in-app popup (AppNotify)
// instead of the browser's "localhost:5050 says …" box. Installed once, here.
installAlertBridge();

function App() {

    // The server-address setup and the "same WiFi" gate are LAN/APK concerns.
    // The cloud + cashier run in a browser against a reachable backend, so they
    // render the app directly — no setup, no gate (a false block there would
    // lock the admin out for nothing).
    let inner;
    if (isNativeApp() && isOwnerApp()) {

        // Salon-owner app: the FULL admin panel (all owner options), cloud-
        // connected so it works on ANY network — no LAN discovery or same-WiFi
        // gate. OwnerNotificationDaemon polls the alerts feed in the background
        // and raises phone notifications while the owner uses the admin screens.
        inner = (
            <>
                <AppRoutes />
                <OwnerNotificationDaemon />
            </>
        );
    } else if (isNativeApp()) {

        // Cloud APK (URL baked in): connects to the cloud but must be on the
        // same WiFi as the cashier — WifiGuard enforces that and blocks on
        // mobile data.
        if (hasBakedApiUrl()) {
            inner = (
                <WifiGuard>
                    <AppRoutes />
                </WifiGuard>
            );
        // LAN APK: the NetworkGate auto-discovers the till on the WiFi, so there
        // is no IP to type — on the same network it just connects, on any other
        // network it shows "not on the restaurant network" and can close.
        // ServerConfig appears only if the user explicitly chose manual entry
        // (a rare network the scan could not reach) and hasn't set one yet.
        } else if (isManualMode() && !getStoredServer()) {
            inner = <ServerConfig />;
        } else {
            inner = (
                <NetworkGate>
                    <AppRoutes />
                </NetworkGate>
            );
        }
    } else {
        inner = <AppRoutes />;
    }

    return (
        <>
            {inner}
            <AppNotify />
            {/* Swiggy/Zomato sidebar bridge — active only inside the till shell
                on a shop with online channels on; a no-op everywhere else. */}
            <OnlineOrderBridge />
        </>
    );

}

export default App;
