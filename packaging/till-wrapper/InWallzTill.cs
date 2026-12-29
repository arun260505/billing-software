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
        private const int SIDEBAR_WIDTH = 440;

        private readonly string _url;
        private CoreWebView2Environment _env;

        // Layout: a split container — the till on top, the partner view in the
        // bottom pane (collapsed until the till page asks for it).
        private SplitContainer _split;
        private WebView2 _mainWeb;

        // Partner view: one WebView2 per enabled platform, hosted directly in the
        // bottom pane. Only the chosen platform's pane is visible; the till's own
        // Swiggy/Zomato chips pick which (so there is no second row of tabs here).
        private Panel _onlineBar;
        private bool _sidebarBuilt;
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

                _env = await CoreWebView2Environment.CreateAsync(null, dataDir, null);
                await _mainWeb.EnsureCoreWebView2Async(_env);

                // A POS shell: no default context menu, no dev tools, no status bar.
                _mainWeb.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _mainWeb.CoreWebView2.Settings.AreDevToolsEnabled = false;
                _mainWeb.CoreWebView2.Settings.IsStatusBarEnabled = false;

                // The till page talks to the shell through this channel: it asks for
                // the sidebar (which platforms), and can toggle it.
                _mainWeb.CoreWebView2.WebMessageReceived += OnMainMessage;

                _mainWeb.CoreWebView2.Navigate(_url);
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

            if (json.IndexOf("online-show", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                var platforms = new List<string>();
                // Deliberately simple: look for the platform names in the payload
                // rather than pulling in a JSON parser (keeps the csc build light).
                if (json.IndexOf("swiggy", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("swiggy");
                if (json.IndexOf("zomato", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("zomato");
                if (platforms.Count == 0) return;
                ShowOnline(platforms, ParseActive(json), ParseTop(json));
            }
        }

        // Pull the "top" number (CSS px) out of the message. Crude on purpose, to
        // avoid pulling a JSON parser into the csc build; falls back to 150.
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
        // and table bar visible in the top pane. 'topCss' is where the till's
        // billing area starts, converted to device pixels for the splitter.
        private async void ShowOnline(List<string> platforms, string active, int topCss)
        {
            await EnsureSidebar(platforms);
            if (string.IsNullOrEmpty(active) && platforms.Count > 0) active = platforms[0];
            SelectPane(active);
            try
            {
                _split.Panel1Collapsed = false;
                _split.Panel2Collapsed = false;

                int dist = topCss;
                try { dist = (int)Math.Round(topCss * (_mainWeb.DeviceDpi / 96.0)); }
                catch { }

                int max = _split.Height - 120;
                if (max < 80) max = 80;
                if (dist < 60) dist = 60;
                if (dist > max) dist = max;
                _split.SplitterDistance = dist;
            }
            catch { }
        }

        // Show only the chosen platform's pane; keep the Back bar on top.
        private void SelectPane(string active)
        {
            if (string.IsNullOrEmpty(active)) return;
            foreach (KeyValuePair<string, WebView2> kv in _panes)
                kv.Value.Visible = (kv.Key == active);
            WebView2 w;
            if (_panes.TryGetValue(active, out w)) w.BringToFront();
            if (_onlineBar != null) _onlineBar.BringToFront();
        }

        // Return to billing: hide the partner view so the till fills the window.
        private void HideOnline()
        {
            try { _split.Panel1Collapsed = false; _split.Panel2Collapsed = true; }
            catch { }
        }

        // Build the bottom pane (once): a "Back to Billing" bar on top, and a
        // partner WebView2 per platform hosted directly below it (no tab strip —
        // the till's own Swiggy/Zomato chips pick which pane is visible).
        private async System.Threading.Tasks.Task EnsureSidebar(List<string> platforms)
        {
            if (!_sidebarBuilt)
            {
                _onlineBar = new Panel();
                _onlineBar.Dock = DockStyle.Top;
                _onlineBar.Height = 46;
                _onlineBar.BackColor = Color.FromArgb(17, 24, 39);
                var back = new Button();
                back.Text = "\u2190  Back to Billing";
                back.TextAlign = System.Drawing.ContentAlignment.MiddleCenter;
                back.Font = new Font("Segoe UI", 10F, FontStyle.Bold);
                back.Width = 190;
                back.Height = 34;
                back.Left = 8;
                back.Top = 6;
                back.FlatStyle = FlatStyle.Flat;
                back.FlatAppearance.BorderSize = 0;
                back.ForeColor = Color.White;
                back.BackColor = Color.FromArgb(55, 65, 81);
                back.Cursor = Cursors.Hand;
                back.Click += delegate { HideOnline(); };
                _onlineBar.Controls.Add(back);
                _split.Panel2.Controls.Add(_onlineBar);

                _sidebarBuilt = true;
            }

            foreach (string p in platforms)
            {
                if (_panes.ContainsKey(p)) continue;

                string url = p == "swiggy" ? SWIGGY_URL : ZOMATO_URL;

                var web = new WebView2();
                web.Dock = DockStyle.Fill;
                web.Visible = false;                 // SelectPane shows the chosen one
                _split.Panel2.Controls.Add(web);
                _onlineBar.BringToFront();            // keep the Back bar above the pane
                _panes[p] = web;

                try
                {
                    await web.EnsureCoreWebView2Async(_env);
                    // Inject the print hook BEFORE any page script runs, so it is in
                    // place the first time staff print an order.
                    await web.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(CaptureScript(p));
                    web.CoreWebView2.WebMessageReceived += OnPaneMessage;
                    web.CoreWebView2.Navigate(url);
                }
                catch
                {
                    // A pane that fails to start must not take the till down; the
                    // other pane (and the till) keep working.
                }
            }
        }

        // The hook injected into each partner page. When the page prints (staff tap
        // its Print button), grab the receipt TEXT and post it to the shell, then
        // let the real print proceed so the ticket still prints.
        private static string CaptureScript(string platform)
        {
            return
                "(function(){" +
                "if(window.__inwallzHook){return;}window.__inwallzHook=true;" +
                "var P='" + platform + "';" +
                "function grab(){try{var t=document.body?document.body.innerText:'';" +
                "if(window.chrome&&window.chrome.webview){window.chrome.webview.postMessage({type:'online-capture',platform:P,text:t});}}catch(e){}}" +
                "var rp=(typeof window.print==='function')?window.print.bind(window):null;" +
                "window.print=function(){grab();return rp?rp():undefined;};" +
                "window.addEventListener('beforeprint',grab);" +
                "})();";
        }

        // A captured printout from a sidebar pane — forward it verbatim to the till
        // page, which calls the authenticated ingest endpoint and shows the result.
        private void OnPaneMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            string json;
            try { json = args.WebMessageAsJson; }
            catch { return; }
            if (string.IsNullOrEmpty(json)) return;
            if (json.IndexOf("online-capture", StringComparison.OrdinalIgnoreCase) < 0) return;

            try
            {
                if (_mainWeb != null && _mainWeb.CoreWebView2 != null)
                    _mainWeb.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch { /* if the till page isn't ready, the capture is simply dropped */ }
        }
    }
}
