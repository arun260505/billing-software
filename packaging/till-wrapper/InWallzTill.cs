// InWallz Till — a tiny native window that hosts the till web app in WebView2.
//
// Why this exists: launched through Edge's --app mode, the taskbar/title icon was
// drawn (and cached) by Edge and came out blurry. As a real Windows program the
// icon is drawn by Windows straight from the embedded .ico — crisp, exactly like
// the installer's icon. It also drops the last browser chrome so it feels like a
// real POS app.
//
// Online orders (Swiggy/Zomato): the till page (its "Online" tab) can ask the
// shell to show the Swiggy / Zomato PARTNER dashboards in the lower area, below
// the till's header and table bar (which stay visible and usable), each in its
// own WebView2 pane (staff log in once; the session persists in the same user
// data folder). A "Back to Billing" button returns to the till. When
// staff print an order on a dashboard, an injected hook grabs the printout TEXT
// and hands it to the till page, which books it as a Delivery bill via
// /api/online-orders/ingest. It only shows when the till page asks (shops with
// Swiggy/Zomato on, inside this shell), so every other till is unchanged.
//
// Kept to C# 5 so it compiles with the in-box .NET Framework compiler (csc.exe),
// no SDK needed. References the WebView2 SDK DLLs in .\lib and needs the Evergreen
// WebView2 runtime (present on current Win10/11).
//
// Usage: InWallzTill.exe [url]   (defaults to http://localhost:5050/)

using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace InWallzTill
{
    static class Program
    {
        static Mutex _mutex;

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();
        // PER_MONITOR_AWARE_V2 — so the WebView2 content renders at the real screen
        // DPI (crisp) instead of being bitmap-stretched from 100% (blurry).
        static readonly IntPtr PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        [STAThread]
        static void Main(string[] args)
        {
            // Must run before any window is created.
            try { if (!SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)) SetProcessDPIAware(); }
            catch { try { SetProcessDPIAware(); } catch { } }

            // Single instance: if the till is already open, just exit quietly.
            bool created;
            _mutex = new Mutex(true, "InWallzTill_SingleInstance", out created);
            if (!created) return;

            string url = (args != null && args.Length > 0 && !string.IsNullOrEmpty(args[0]))
                ? args[0]
                : "http://localhost:5050/";

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(url));
        }
    }

    public class MainForm : Form
    {
        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        private const int WM_SETICON = 0x0080;
        private const int ICON_SMALL = 0;
        private const int ICON_BIG = 1;

        // The partner dashboards shown in the sidebar. Plain constants so they are
        // easy to adjust if Swiggy/Zomato move their partner login.
        private const string SWIGGY_URL = "https://partner.swiggy.com";
        private const string ZOMATO_URL = "https://www.zomato.com/partners/onlineordering";
        private const string OWNLY_URL = "https://partner.ownly.food/";
        private const int SIDEBAR_WIDTH = 440;

        private readonly string _url;
        private CoreWebView2Environment _env;

        // Layout: a split container — the till on top, the partner view in the
        // bottom pane (collapsed until the till page asks for it).
        private SplitContainer _split;
        private WebView2 _mainWeb;

        // Partner view: one WebView2 per enabled platform, hosted directly in the
        // bottom pane and filling it. Only the chosen platform's pane is visible;
        // the till's own Swiggy/Zomato chips pick which (no tabs, no back bar — the
        // chips toggle the view and a table/Counter tap closes it).
        private readonly Dictionary<string, WebView2> _panes = new Dictionary<string, WebView2>();

        private Icon _small, _big;

        public MainForm(string url)
        {
            _url = url;
            Text = "InWallz Billing";
            StartPosition = FormStartPosition.CenterScreen;
            Width = 1280;
            Height = 800;
            WindowState = FormWindowState.Maximized;

            // The window icon — pulled from the .ico's NATIVE frames so the small
            // title-bar icon (16px) and the taskbar icon (32px) are each crisp,
            // instead of one large frame scaled down (which looked blurry).
            try
            {
                string ico = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app.ico");
                if (File.Exists(ico))
                {
                    _small = new Icon(ico, new Size(16, 16));
                    _big = new Icon(ico, new Size(32, 32));
                    Icon = _big;   // fallback for anything that reads Form.Icon
                }
            }
            catch { /* fall back to the embedded exe icon */ }

            _split = new SplitContainer();
            _split.Dock = DockStyle.Fill;
            _split.Orientation = Orientation.Horizontal; // Panel1 = top (till), Panel2 = bottom (partner)
            _split.FixedPanel = FixedPanel.Panel1;       // keep the top till strip height on resize
            _split.Panel2Collapsed = true;               // hidden until asked for
            _split.SplitterWidth = 4;

            _mainWeb = new WebView2();
            _mainWeb.Dock = DockStyle.Fill;
            _split.Panel1.Controls.Add(_mainWeb);

            Controls.Add(_split);

            Load += OnLoad;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Give Windows the exact-size frames for the title bar and taskbar.
            try
            {
                if (_small != null) SendMessage(Handle, WM_SETICON, (IntPtr)ICON_SMALL, _small.Handle);
                if (_big != null) SendMessage(Handle, WM_SETICON, (IntPtr)ICON_BIG, _big.Handle);
            }
            catch { /* leave the default */ }
        }

        private async void OnLoad(object sender, EventArgs e)
        {
            try
            {
                // Keep the WebView's data (cache, logins) in the user's profile.
                string dataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "InWallzTill", "WebView2");
                Directory.CreateDirectory(dataDir);

                // Let partner pages play their new-order ring without a click, so
                // the alarm fires even while the pane sits hidden in the background.
                var opts = new CoreWebView2EnvironmentOptions();
                opts.AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required";
                _env = await CoreWebView2Environment.CreateAsync(null, dataDir, opts);
                await _mainWeb.EnsureCoreWebView2Async(_env);

                // A POS shell: no default context menu, no dev tools, no status bar.
                _mainWeb.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _mainWeb.CoreWebView2.Settings.AreDevToolsEnabled = false;
                _mainWeb.CoreWebView2.Settings.IsStatusBarEnabled = false;

                // The till page talks to the shell through this channel: it asks for
                // the sidebar (which platforms), and can toggle it.
                _mainWeb.CoreWebView2.WebMessageReceived += OnMainMessage;

                _mainWeb.CoreWebView2.Navigate(_url);

                // Watch the Windows notification feed for Ownly new-order toasts and ring
                // the till alarm. Native thread, so it works even on the Counter view.
                StartNotificationWatcher();
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Could not start the till view.\r\n\r\n" + ex.Message +
                    "\r\n\r\nIf this keeps happening, the WebView2 runtime may be missing.",
                    "InWallz Billing", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        // ── Messages from the till page (the main WebView) ──────────────────────
        // { type: 'online-show', platforms:['swiggy','zomato'], top: 150 } -> open
        //     the partner dashboards in the lower area, BELOW the till's table bar
        //     (the "Online" tab asks for this). 'top' is the CSS-pixel Y where the
        //     till's billing area begins, so the split lands just under the tables.
        // { type: 'online-hide' }                                          -> back
        private void OnMainMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            string json;
            try { json = args.WebMessageAsJson; }
            catch { return; }
            if (string.IsNullOrEmpty(json)) return;

            if (json.IndexOf("online-hide", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                HideOnline();
                return;
            }

            // Preload the partner panes HIDDEN (on login) so they keep listening for
            // new orders in the background — the alarm can fire before the cashier
            // ever opens the Swiggy/Zomato view.
            if (json.IndexOf("online-preload", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                var pre = new List<string>();
                if (json.IndexOf("swiggy", StringComparison.OrdinalIgnoreCase) >= 0) pre.Add("swiggy");
                if (json.IndexOf("zomato", StringComparison.OrdinalIgnoreCase) >= 0) pre.Add("zomato");
                if (json.IndexOf("ownly", StringComparison.OrdinalIgnoreCase) >= 0) pre.Add("ownly");
                if (pre.Count > 0) { var ignore = EnsureSidebar(pre); }
                return;
            }

            if (json.IndexOf("online-show", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                var platforms = new List<string>();
                // Deliberately simple: look for the platform names in the payload
                // rather than pulling in a JSON parser (keeps the csc build light).
                if (json.IndexOf("swiggy", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("swiggy");
                if (json.IndexOf("zomato", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("zomato");
                if (json.IndexOf("ownly", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("ownly");
                if (platforms.Count == 0) return;
                ShowOnline(platforms, ParseActive(json), ParseTop(json));
            }
        }

        // Pull the "top" number (physical px) out of the message. Crude on purpose,
        // to avoid pulling a JSON parser into the csc build; falls back to 150.
        private static int ParseTop(string json)
        {
            try
            {
                int i = json.IndexOf("\"top\"", StringComparison.OrdinalIgnoreCase);
                if (i < 0) return 150;
                i = json.IndexOf(':', i);
                if (i < 0) return 150;
                i++;
                while (i < json.Length && (json[i] == ' ' || json[i] == '\t')) i++;
                int start = i;
                while (i < json.Length && (char.IsDigit(json[i]) || json[i] == '-')) i++;
                int val;
                if (int.TryParse(json.Substring(start, i - start), out val)) return val;
            }
            catch { }
            return 150;
        }

        // Pull the "active" platform (swiggy / zomato) out of the message, so we
        // show the pane the till's chip asked for. Falls back to empty.
        private static string ParseActive(string json)
        {
            try
            {
                int i = json.IndexOf("\"active\"", StringComparison.OrdinalIgnoreCase);
                if (i < 0) return "";
                i = json.IndexOf(':', i);
                if (i < 0) return "";
                int q1 = json.IndexOf('"', i + 1);
                if (q1 < 0) return "";
                int q2 = json.IndexOf('"', q1 + 1);
                if (q2 < 0) return "";
                return json.Substring(q1 + 1, q2 - q1 - 1).ToLowerInvariant();
            }
            catch { }
            return "";
        }

        // Show one partner dashboard in the lower pane, keeping the till's header
        // and table bar visible in the top pane. 'topPx' is where the till's
        // billing area starts, in PHYSICAL pixels (the till already scaled it).
        private async void ShowOnline(List<string> platforms, string active, int topPx)
        {
            await EnsureSidebar(platforms);
            if (string.IsNullOrEmpty(active) && platforms.Count > 0) active = platforms[0];
            SelectPane(active);
            try
            {
                _split.Panel1Collapsed = false;
                _split.Panel2Collapsed = false;

                // topPx already comes in PHYSICAL pixels — the till multiplied its
                // CSS measurement by window.devicePixelRatio, which is reliable (the
                // control's DeviceDpi wrongly reports 96 here). The SplitContainer
                // works in physical px too, so use it directly. +6 px breathing room.
                int dist = topPx + 6;

                int max = _split.Height - 120;
                if (max < 80) max = 80;
                if (dist < 60) dist = 60;
                if (dist > max) dist = max;
                _split.SplitterDistance = dist;
            }
            catch { }
        }

        // Show only the chosen platform's pane.
        private void SelectPane(string active)
        {
            if (string.IsNullOrEmpty(active)) return;
            foreach (KeyValuePair<string, WebView2> kv in _panes)
                kv.Value.Visible = (kv.Key == active);
            WebView2 w;
            if (_panes.TryGetValue(active, out w)) w.BringToFront();
        }

        // Return to billing: hide the partner view so the till fills the window.
        private void HideOnline()
        {
            try { _split.Panel1Collapsed = false; _split.Panel2Collapsed = true; }
            catch { }
        }

        // Make a partner WebView2 for each enabled platform, hosted directly in the
        // bottom pane and filling it. No back bar / no tab strip — the till's own
        // Swiggy/Zomato chips pick which pane shows (SelectPane) and close it.
        private async System.Threading.Tasks.Task EnsureSidebar(List<string> platforms)
        {
            foreach (string p in platforms)
            {
                if (_panes.ContainsKey(p)) continue;

                string url = p == "swiggy" ? SWIGGY_URL : (p == "ownly" ? OWNLY_URL : ZOMATO_URL);

                var web = new WebView2();
                web.Dock = DockStyle.Fill;
                web.Visible = false;                 // SelectPane shows the chosen one
                _split.Panel2.Controls.Add(web);
                _panes[p] = web;

                try
                {
                    await web.EnsureCoreWebView2Async(_env);
                    // Inject the hooks BEFORE any page script runs: the print hook
                    // (books the order) and the new-order alert hook (rings the till).
                    await web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(CaptureScript(p));
                    await web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(AlertScript(p));
                    // NOTE: Ownly signals new orders via a Windows OS push notification
                    // that neither page JS nor the WebView2 SDK can intercept. Rather than
                    // scrape its (open-shadow-root) order list from inside the pane — which
                    // only runs while the pane is foreground and un-throttled — we now watch
                    // the Windows notification feed itself from a native background thread
                    // (StartNotificationWatcher / NotifWatchLoop). That fires even while the
                    // cashier is on the Counter view. The old in-pane OrderWatchScript is
                    // superseded and no longer injected.
                    web.CoreWebView2.WebMessageReceived += OnPaneMessage;
                    // Always grant the partner dashboards notification permission:
                    // Ownly (and the others) push new-order alerts through browser
                    // notifications, so this clears their "Notifications are blocked"
                    // banner and lets the real order toasts through.
                    web.CoreWebView2.PermissionRequested += OnPanePermission;
                    // Swiggy/Zomato/Ownly all open the receipt in a SEPARATE print
                    // window (window.open). Host that window ourselves with the same
                    // capture hook so its window.print() grabs the receipt text and
                    // books the order. Capture the platform for the hosted window.
                    string plat = p;
                    web.CoreWebView2.NewWindowRequested += delegate (object s2, CoreWebView2NewWindowRequestedEventArgs e2) { HostPrintWindow(e2, plat); };
                    // Ownly loads its dashboard (and prints its receipt) inside an
                    // IFRAME. A message posted from an iframe does NOT raise the main
                    // CoreWebView2.WebMessageReceived — it raises the FRAME's event. So
                    // wire every child frame's WebMessageReceived to the same handler,
                    // otherwise the capture/alert posts from inside Ownly are lost.
                    web.CoreWebView2.FrameCreated += OnPaneFrameCreated;
                    web.CoreWebView2.Navigate(url);
                }
                catch
                {
                    // A pane that fails to start must not take the till down; the
                    // other pane (and the till) keep working.
                }
            }
        }

        // Auto-allow a partner dashboard's notification permission (and nothing
        // else), so it stops showing "Notifications are blocked" and its real
        // new-order notifications fire — which is how Ownly signals new orders.
        private void OnPanePermission(object sender, CoreWebView2PermissionRequestedEventArgs e)
        {
            try
            {
                if (e.PermissionKind == CoreWebView2PermissionKind.Notifications)
                    e.State = CoreWebView2PermissionState.Allow;
            }
            catch { }
        }

        // Every child frame (iframe) of a partner pane gets its WebMessageReceived
        // wired to the same handler — so a capture/alert posted from inside Ownly's
        // iframe reaches the till just like one from the top document.
        private void OnPaneFrameCreated(object sender, CoreWebView2FrameCreatedEventArgs e)
        {
            try { e.Frame.WebMessageReceived += OnPaneMessage; }
            catch { }
        }

        // A partner dashboard opened its receipt in a SEPARATE print window
        // (window.open). Host it in our own small window with the capture hook
        // injected, so when that window calls window.print() the hook grabs the
        // receipt TEXT and posts it to the till for booking. The window also shows
        // the normal print dialog, so the physical ticket still prints as before.
        private async void HostPrintWindow(CoreWebView2NewWindowRequestedEventArgs e, string platform)
        {
            CoreWebView2Deferral deferral = e.GetDeferral();
            try
            {
                Form f = new Form();
                f.Text = "InWallz \u2014 " + platform + " order";
                f.Width = 480;
                f.Height = 680;
                f.StartPosition = FormStartPosition.CenterParent;
                f.ShowIcon = false;
                WebView2 pop = new WebView2();
                pop.Dock = DockStyle.Fill;
                f.Controls.Add(pop);
                f.Show(this);
                await pop.EnsureCoreWebView2Async(_env);
                // Inject BEFORE the window navigates so window.print is wrapped.
                await pop.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(CaptureScript(platform));
                pop.CoreWebView2.WebMessageReceived += OnPaneMessage;
                pop.CoreWebView2.PermissionRequested += OnPanePermission;
                e.NewWindow = pop.CoreWebView2;
            }
            catch { /* if hosting fails, the window simply won't be captured */ }
            finally { deferral.Complete(); }
        }

        // The hook injected into each partner page. When the page prints (staff tap
        // its Print button), grab the receipt TEXT and post it to the shell, then
        // let the real print proceed so the ticket still prints.
        //
        // Print detection must be ROBUST: WebView2 does not reliably fire the DOM
        // `beforeprint` event, and a dashboard may print via Ctrl+P, a button that
        // calls window.print(), or an on-screen print view. So we listen on ALL of:
        //   - window.print override (covers programmatic window.print())
        //   - the 'beforeprint' event
        //   - matchMedia('print') change (Chromium fires this whenever the page
        //     enters print mode, however print was triggered — the reliable one)
        //   - Ctrl/Cmd+P keydown (belt-and-braces)
        // grab() is throttled so these overlapping triggers post only once.
        private static string CaptureScript(string platform)
        {
            return
                "(function(){" +
                "if(window.__inwallzHook){return;}window.__inwallzHook=true;" +
                "var P='" + platform + "';var lastGrab=0;" +
                // grab(force): post the page's text to the shell. force=true (the
                // manual button) bypasses the throttle that stops the overlapping
                // print triggers from double-posting.
                "function grab(force){try{var n=Date.now();if(!force&&n-lastGrab<1500)return;lastGrab=n;" +
                "var t=document.body?document.body.innerText:'';" +
                "if(t&&window.chrome&&window.chrome.webview){window.chrome.webview.postMessage({type:'online-capture',platform:P,text:t});return true;}}catch(e){}return false;}" +
                // Auto-capture on print (convenience; may not fire in every WebView2
                // print path, which is why the manual button below is the sure path).
                "var rp=(typeof window.print==='function')?window.print.bind(window):null;" +
                "window.print=function(){grab();return rp?rp():undefined;};" +
                "window.addEventListener('beforeprint',function(){grab();});" +
                "try{var mm=window.matchMedia&&window.matchMedia('print');if(mm){var h=function(e){if(!e||e.matches){grab();}};" +
                "if(mm.addEventListener){mm.addEventListener('change',h);}else if(mm.addListener){mm.addListener(h);}}}catch(e){}" +
                "window.addEventListener('keydown',function(e){try{if((e.ctrlKey||e.metaKey)&&(e.key==='p'||e.key==='P')){grab();}}catch(_){}},true);" +
                // When THIS document is the separate print window the dashboard opened
                // (window.opener is set), its whole body IS the receipt — auto-capture
                // it on load, even if the dashboard prints before our print hook runs.
                "var _popup=false;try{_popup=(window.opener&&window.opener!==window)?true:false;}catch(e){_popup=false;}" +
                "if(_popup){var _ag=function(){grab(true);};document.addEventListener('DOMContentLoaded',_ag);window.addEventListener('load',_ag);setTimeout(_ag,500);setTimeout(_ag,1100);if(document.readyState!=='loading'){setTimeout(_ag,120);}}" +
                // Manual, always-works capture button pinned to the partner page. The
                // staff open the order and tap it — no dependence on print events.
                "function mkBtn(){try{if(document.getElementById('__inwallzCap')||!document.body)return;" +
                "var b=document.createElement('button');b.id='__inwallzCap';b.type='button';" +
                "b.textContent='\\u2193 Capture to InWallz';" +
                // Style via individual CSSOM properties, NOT setAttribute('style',...):
                // a strict page CSP (Ownly has one) blocks the inline style ATTRIBUTE,
                // which left the button present but unstyled/invisible. CSSOM property
                // writes are not subject to style-src, so this shows on every partner.
                "var S=b.style;S.position='fixed';S.zIndex='2147483647';S.right='14px';S.bottom='14px';" +
                "S.padding='11px 16px';S.background='#ff297d';S.color='#fff';S.border='none';" +
                "S.borderRadius='9px';S.fontFamily='Arial,sans-serif';S.fontSize='14px';S.fontWeight='700';" +
                "S.boxShadow='0 4px 14px rgba(0,0,0,.35)';S.cursor='pointer';" +
                "b.addEventListener('click',function(ev){ev.preventDefault();ev.stopPropagation();var ok=grab(true);b.textContent=ok?'\\u2713 Sent to InWallz':'\\u2717 Nothing to send';b.style.background=ok?'#16a34a':'#b45309';setTimeout(function(){b.textContent='\\u2193 Capture to InWallz';b.style.background='#ff297d';},2200);},true);" +
                "document.body.appendChild(b);}catch(e){}}" +
                "if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',mkBtn);}else{mkBtn();}" +
                "setInterval(mkBtn,3000);" +
                "})();";
        }

        // The new-order watcher injected into each partner page. It runs even while
        // the pane is hidden in the background. When the dashboard signals a new
        // order — by raising a browser notification, or putting a count in the tab
        // title — it posts 'online-alert' to the shell, which rings the till.
        // Throttled so a looping ring doesn't spam.
        //
        // We deliberately do NOT hook HTMLMediaElement.play / AudioBufferSourceNode
        // because these dashboards (Ownly especially) play a short UI "click" sound
        // on EVERY button/option tap, which made the till beep on every click. Real
        // new orders always raise a browser notification (we auto-grant that
        // permission) and/or change the tab title to "(1) ..."; a UI click does
        // neither, so notification + title are the reliable, false-positive-free
        // signals.
        private static string AlertScript(string platform)
        {
            return
                "(function(){" +
                "if(window.__inwallzAlert){return;}window.__inwallzAlert=true;" +
                "var P='" + platform + "';var last=0;" +
                // Arm only a few seconds after the page loads, so a login / startup
                // notification (e.g. the 'enable notifications' prompt) does not ring.
                // A real order always arrives long after the dashboard is up, so this
                // never swallows a genuine one.
                "var armed=false;setTimeout(function(){armed=true;},10000);" +
                "function post(t,o){try{if(window.chrome&&window.chrome.webview){o.type=t;o.platform=P;window.chrome.webview.postMessage(o);}}catch(e){}}" +
                "function ring(via){if(!armed)return;var n=Date.now();if(n-last<2500)return;last=n;post('online-alert',{via:via});}" +
                // Log EVERY notification + title change with its exact text to a quiet
                // file on disk (the shell writes it; nothing shows on screen) — so we
                // can learn what a NEW-ORDER signal says vs 'ready?'/rider, then make
                // ring() fire on new-order text only.
                "function logN(via,text){post('online-notif-log',{via:via,text:String(text==null?'':text).slice(0,300),at:Date.now()});}" +
                "try{var ON=window.Notification;if(ON){var NN=function(a,b){try{var bd=(b&&b.body)?(' \\u2014 '+b.body):'';logN('notify',(a==null?'':a)+bd);ring('notify');}catch(e){}return new ON(a,b);};NN.permission=ON.permission;NN.requestPermission=function(){return ON.requestPermission.apply(ON,arguments);};window.Notification=NN;}}catch(e){}" +
                "try{var seen=document.title;var fire=function(){var t=document.title||'';if(t!==seen){seen=t;logN('title',t);if(/\\(\\d+\\)|new order/i.test(t))ring('title');}};var mo=new MutationObserver(fire);var w=function(){var el=document.querySelector('title');if(el){mo.observe(el,{childList:true});}else{setTimeout(w,1500);}};w();}catch(e){}" +
                "})();";
        }

        // Background NEW-ORDER watcher for the OWNLY pane. Two facts force this:
        //  (1) Ownly signals a new order with a Windows OS *push* notification that
        //      neither page JS (window.Notification) nor this WebView2 SDK can see,
        //      so AlertScript never fires for it;
        //  (2) Ownly renders its whole dashboard inside an OPEN shadow root (and some
        //      same-origin iframes), so document.body.innerText doesn't reach it.
        // So we deep-scan the pane (descending into open shadow roots + same-origin
        // iframes) every few seconds and track each order as a (time + rupee amount)
        // signature — stable across a New->Preparing status change. When a NEW
        // signature appears after a short arm delay we post 'online-alert', which the
        // till's existing alarm turns into the beep + Ownly chip blink (unchanged).
        // Only the TOP frame runs it (the scan reaches into iframes itself). It also
        // logs a one-time text snapshot + each new signature to the notif log, so the
        // trigger can be verified / tuned from a real order without DevTools on site.
        private static string OrderWatchScript(string platform)
        {
            return
                "(function(){" +
                "if(window.top!==window.self){return;}" +
                "if(window.__inwallzOW){return;}window.__inwallzOW=true;" +
                "var P='" + platform + "';" +
                "function post(t,o){try{if(window.chrome&&window.chrome.webview){o.type=t;o.platform=P;window.chrome.webview.postMessage(o);}}catch(e){}}" +
                "function logN(via,text){post('online-notif-log',{via:via,text:String(text==null?'':text).slice(0,600),at:Date.now()});}" +
                // Collect text across the DOM, piercing OPEN shadow roots + same-origin iframes.
                "function deep(root,parts,b){if(!root||b.n<=0){return;}var k=root.childNodes;for(var i=0;i<k.length;i++){if(b.n<=0){return;}var n=k[i];if(n.nodeType===3){var t=(n.nodeValue||'').replace(/\\s+/g,' ');if(t.replace(/\\s/g,'')){parts.push(t);b.n--;}}else if(n.nodeType===1){try{if(n.shadowRoot){deep(n.shadowRoot,parts,b);}}catch(e){}if(n.tagName==='IFRAME'){try{if(n.contentDocument&&n.contentDocument.body){deep(n.contentDocument.body,parts,b);}}catch(e){}}deep(n,parts,b);}}}" +
                "function scan(){var parts=[];try{deep(document.body,parts,{n:6000});}catch(e){}return parts.join(' ');}" +
                // An order signature = clock time + rupee amount (e.g. '8:17 AM 201.6').
                "function sigs(txt){var re=/(\\d{1,2}:\\d{2}\\s*[AP]M)\\s*[^A-Za-z0-9]{0,6}(?:Rs\\.?|\\u20B9)\\s*([\\d,]+(?:\\.\\d+)?)/ig;var s={};var m;while((m=re.exec(txt))){s[(m[1]+' '+m[2]).replace(/\\s+/g,' ')]=1;}return s;}" +
                "var seen={};var armed=false;var lastLen=-1;var dumps=0;" +
                // Arm after 12s so the orders already on screen at open don't ring.
                "setTimeout(function(){armed=true;},12000);" +
                // Diagnostic: log a snapshot each time the scanned text GROWS (the SPA fills
                // in over several seconds), capped at 8, with char length + signature count,
                // so we can see whether the deep-scan ever reaches the order rows.
                "function tick(){try{var txt=scan();var s=sigs(txt);var ns=0;for(var q in s){ns++;}if(dumps<8&&txt.length!==lastLen){lastLen=txt.length;dumps++;logN('ownly-scan','len='+txt.length+' sigs='+ns+' :: '+txt.slice(0,440));}for(var k in s){if(!seen[k]){seen[k]=1;if(armed){logN('ownly-order',k);post('online-alert',{via:'orderlist'});}}}}catch(e){}}" +
                "setTimeout(tick,3000);setInterval(tick,4000);" +
                "})();";
        }

        // Messages from a partner pane:
        //  - 'online-capture'   : a printed order, forwarded to the till page to book.
        //  - 'online-alert'     : a new-order signal, forwarded to ring the alarm.
        //  - 'online-notif-log' : every partner notification/title change — written to
        //                         a quiet log FILE (not shown on screen) so we can
        //                         learn new-order wording and later ring on it only.
        private void OnPaneMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            string json;
            try { json = args.WebMessageAsJson; }
            catch { return; }
            if (string.IsNullOrEmpty(json)) return;

            // Notification-wording log: write to disk, never to the screen.
            if (json.IndexOf("online-notif-log", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                WriteNotifLog(json);
                return;
            }

            if (json.IndexOf("online-capture", StringComparison.OrdinalIgnoreCase) < 0
                && json.IndexOf("online-alert", StringComparison.OrdinalIgnoreCase) < 0) return;

            try
            {
                if (_mainWeb != null && _mainWeb.CoreWebView2 != null)
                    _mainWeb.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch { /* if the till page isn't ready, the capture is simply dropped */ }
        }

        // ── Windows notification watcher (Ownly new-order alarm) ────────────────
        // Ownly raises a new order as a persistent/service-worker PUSH shown by Windows
        // as a desktop toast. Page JS and the WebView2 SDK can't see it, but once it is
        // a Windows toast it sits in the notification feed, which any app may read (with
        // the user's "notification access" consent). We poll that feed on a native
        // background thread — so it works regardless of which pane is on screen — and
        // ring the existing till alarm when a NEW toast mentions Ownly. WinRT types are
        // resolved by name at runtime (no Windows SDK / winmd needed to compile).
        private volatile bool _notifWatchStarted = false;
        private readonly System.Collections.Generic.HashSet<uint> _seenNotif =
            new System.Collections.Generic.HashSet<uint>();

        private void StartNotificationWatcher()
        {
            if (_notifWatchStarted) return;
            _notifWatchStarted = true;
            try
            {
                var th = new System.Threading.Thread(NotifWatchLoop);
                th.IsBackground = true;          // dies with the app
                th.Name = "InWallzNotifWatch";
                th.Start();
            }
            catch { /* if we can't spawn the watcher, the till is otherwise unaffected */ }
        }

        private static Type WinRT(string name, string asm)
        {
            try { return Type.GetType(name + ", " + asm + ", ContentType=WindowsRuntime"); }
            catch { return null; }
        }

        // Block until a WinRT IAsyncOperation finishes (Status != Started/0).
        private static void AwaitOp(object op, Type tInfo)
        {
            try
            {
                var p = tInfo.GetProperty("Status");
                int n = 0;
                while (Convert.ToInt32(p.GetValue(op)) == 0 && n++ < 800)
                    System.Threading.Thread.Sleep(10);
            }
            catch { }
        }

        private static string NotifApp(object un, Type tUN, Type tAppInfo, Type tDisp)
        {
            try
            {
                object ai = tUN.GetProperty("AppInfo").GetValue(un);
                if (ai == null) return "";
                object di = tAppInfo.GetProperty("DisplayInfo").GetValue(ai);
                if (di == null) return "";
                return Convert.ToString(tDisp.GetProperty("DisplayName").GetValue(di));
            }
            catch { return ""; }
        }

        private static string NotifText(object un, Type tUN, Type tNotif, Type tVisual, Type tBinding)
        {
            try
            {
                object notif = tUN.GetProperty("Notification").GetValue(un);
                object vis = tNotif.GetProperty("Visual").GetValue(notif);
                object bind = tVisual.GetMethod("GetBinding").Invoke(vis, new object[] { "ToastGeneric" });
                if (bind == null) return "";
                object els = tBinding.GetMethod("GetTextElements").Invoke(bind, null);
                var sb = new System.Text.StringBuilder();
                int j = 0;
                Type tEl = WinRT("Windows.UI.Notifications.NotificationBindingElement", "Windows.UI.Notifications");
                foreach (object el in (System.Collections.IEnumerable)els)
                {
                    object tv = null;
                    var pd = el.GetType().GetProperty("Text");
                    if (pd != null) tv = pd.GetValue(el);
                    if (tv == null && tEl != null)
                    {
                        var pe = tEl.GetProperty("Text");
                        if (pe != null) tv = pe.GetValue(el);
                    }
                    if (j++ > 0) sb.Append(" | ");
                    sb.Append(Convert.ToString(tv));
                }
                return sb.ToString();
            }
            catch { return ""; }
        }

        // Minimal JSON string escaper (C# 5, no interpolation).
        private static string Jstr(string s)
        {
            if (s == null) return "\"\"";
            var sb = new System.Text.StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < ' ') sb.Append(' ');
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        private void NotifWatchLoop()
        {
            try
            {
                Type tL = WinRT("Windows.UI.Notifications.Management.UserNotificationListener", "Windows.UI.Notifications.Management");
                Type tK = WinRT("Windows.UI.Notifications.NotificationKinds", "Windows.UI.Notifications");
                Type tUN = WinRT("Windows.UI.Notifications.UserNotification", "Windows.UI.Notifications");
                Type tAppInfo = WinRT("Windows.ApplicationModel.AppInfo", "Windows.ApplicationModel");
                Type tDisp = WinRT("Windows.ApplicationModel.AppDisplayInfo", "Windows.ApplicationModel");
                Type tNotif = WinRT("Windows.UI.Notifications.Notification", "Windows.UI.Notifications");
                Type tVisual = WinRT("Windows.UI.Notifications.NotificationVisual", "Windows.UI.Notifications");
                Type tBinding = WinRT("Windows.UI.Notifications.NotificationBinding", "Windows.UI.Notifications");
                Type tInfo = WinRT("Windows.Foundation.IAsyncInfo", "Windows.Foundation");
                Type tOpBase = WinRT("Windows.Foundation.IAsyncOperation`1", "Windows.Foundation");
                if (tL == null || tK == null || tUN == null || tInfo == null || tOpBase == null)
                {
                    WriteNotifLog("{\"type\":\"online-notif-log\",\"via\":\"watcher\",\"text\":\"WinRT notification types unavailable\"}");
                    return;
                }

                object listener = tL.GetProperty("Current").GetValue(null);

                // Ask for notification access (first run shows a consent dialog on a
                // machine that hasn't granted it yet). If it stays denied, the user can
                // enable it later in Settings > Privacy > Notifications; we log the state.
                string access = "";
                try { access = Convert.ToString(tL.GetMethod("GetAccessStatus").Invoke(listener, null)); }
                catch { }
                if (access != "Allowed")
                {
                    try
                    {
                        object rop = tL.GetMethod("RequestAccessAsync").Invoke(listener, null);
                        AwaitOp(rop, tInfo);
                        access = Convert.ToString(tL.GetMethod("GetAccessStatus").Invoke(listener, null));
                    }
                    catch (Exception e)
                    {
                        WriteNotifLog("{\"type\":\"online-notif-log\",\"via\":\"watcher\",\"text\":\"RequestAccess failed: " + e.Message.Replace("\"", "'") + "\"}");
                    }
                }
                WriteNotifLog("{\"type\":\"online-notif-log\",\"via\":\"watcher\",\"text\":\"notification access = " + access + "\"}");
                if (access != "Allowed") return; // can't read the feed without consent

                object toastKind = Enum.ToObject(tK, 1); // NotificationKinds.Toast
                Type tListT = typeof(System.Collections.Generic.IReadOnlyList<>).MakeGenericType(tUN);
                Type tOp = tOpBase.MakeGenericType(tListT);
                var mGetResults = tOp.GetMethod("GetResults");
                var mGetNotifs = tL.GetMethod("GetNotificationsAsync", new Type[] { tK });
                if (mGetNotifs == null) mGetNotifs = tL.GetMethod("GetNotificationsAsync");

                bool armed = false; // first pass just records existing toasts (no ring)
                while (true)
                {
                    try
                    {
                        object op = mGetNotifs.Invoke(listener, new object[] { toastKind });
                        AwaitOp(op, tInfo);
                        object list = mGetResults.Invoke(op, null);
                        foreach (object un in (System.Collections.IEnumerable)list)
                        {
                            uint id;
                            try { id = (uint)tUN.GetProperty("Id").GetValue(un); }
                            catch { continue; }

                            bool isNew;
                            lock (_seenNotif)
                            {
                                isNew = !_seenNotif.Contains(id);
                                if (isNew) _seenNotif.Add(id);
                            }
                            if (!isNew || !armed) continue;

                            string app = NotifApp(un, tUN, tAppInfo, tDisp);
                            string text = NotifText(un, tUN, tNotif, tVisual, tBinding);
                            string hay = ((app == null ? "" : app) + " " + (text == null ? "" : text)).ToLowerInvariant();
                            // Detect which food platform raised this desktop toast. Ownly
                            // has no page to scrape (OS push only); Swiggy/Zomato also push
                            // native toasts, so logging/ringing all three here gives one
                            // unified new-order alarm + a single on-disk log for every
                            // channel.
                            string platform = null;
                            if (hay.IndexOf("ownly") >= 0) platform = "ownly";
                            else if (hay.IndexOf("zomato") >= 0) platform = "zomato";
                            else if (hay.IndexOf("swiggy") >= 0) platform = "swiggy";
                            bool matched = platform != null;

                            WriteNotifLog("{\"type\":\"online-notif-log\",\"via\":\"os-toast\",\"match\":" +
                                (matched ? "true" : "false") + (matched ? ",\"platform\":\"" + platform + "\"" : "") +
                                ",\"app\":" + Jstr(app) + ",\"text\":" + Jstr(text) + "}");

                            if (matched) RingFromWatcher(platform);
                        }
                    }
                    catch { /* a single bad scan never kills the loop */ }

                    lock (_seenNotif) { if (_seenNotif.Count > 4000) _seenNotif.Clear(); }
                    armed = true;
                    System.Threading.Thread.Sleep(2000);
                }
            }
            catch (Exception ex)
            {
                try { WriteNotifLog("{\"type\":\"online-notif-log\",\"via\":\"watcher\",\"text\":\"watcher fatal: " + ex.Message.Replace("\"", "'") + "\"}"); }
                catch { }
            }
        }

        // Post 'online-alert' to the till page (on the UI thread) to ring the existing
        // alarm + blink the platform chip, exactly as a captured/DOM-detected order does.
        private void RingFromWatcher(string platform)
        {
            try
            {
                if (_mainWeb == null || _mainWeb.IsDisposed) return;
                _mainWeb.BeginInvoke((Action)(() =>
                {
                    try
                    {
                        if (_mainWeb.CoreWebView2 != null)
                            _mainWeb.CoreWebView2.PostWebMessageAsJson(
                                "{\"type\":\"online-alert\",\"platform\":\"" + platform + "\",\"via\":\"os-toast\"}");
                    }
                    catch { }
                }));
            }
            catch { }
        }

        // Append a partner notification/title signal to a small on-disk log, so we can
        // read what each one says (new order vs 'ready?' vs rider) without anything
        // showing on the till screen. Self-trims so it never grows without bound.
        private static readonly object _notifLogLock = new object();
        private void WriteNotifLog(string json)
        {
            try
            {
                string dir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "InWallzTill");
                Directory.CreateDirectory(dir);
                string path = Path.Combine(dir, "online-notifications.log");
                lock (_notifLogLock)
                {
                    try { if (File.Exists(path) && new FileInfo(path).Length > 524288) File.WriteAllText(path, ""); }
                    catch { }
                    File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + json + Environment.NewLine);
                }
            }
            catch { /* logging must never disrupt the till */ }
        }
    }
}
