// InWallz Till — a tiny native window that hosts the till web app in WebView2.
//
// Why this exists: launched through Edge's --app mode, the taskbar/title icon was
// drawn (and cached) by Edge and came out blurry. As a real Windows program the
// icon is drawn by Windows straight from the embedded .ico — crisp, exactly like
// the installer's icon. It also drops the last browser chrome so it feels like a
// real POS app.
//
// Online-orders sidebar (Swiggy/Zomato): the window can split into the till (left)
// and a sidebar (right) that holds the Swiggy / Zomato PARTNER dashboards in their
// own WebView2 panes (staff log in once; the session persists in the same user
// data folder). When staff print an order on that dashboard, an injected hook
// grabs the printout TEXT and hands it to the till page, which books it as a
// Delivery bill via /api/online-orders/ingest. The sidebar only appears when the
// till page asks for it (shops with Swiggy/Zomato switched on), so every other
// till looks and behaves exactly as before.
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

        // Layout: a split container, till on the left, the online sidebar on the
        // right (collapsed until the till page asks for it).
        private SplitContainer _split;
        private WebView2 _mainWeb;

        // Sidebar: a tab per enabled platform, each hosting a partner WebView2.
        private TabControl _tabs;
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
            _split.Orientation = Orientation.Vertical; // Panel1 = left, Panel2 = right
            _split.FixedPanel = FixedPanel.Panel2;     // keep the sidebar width on resize
            _split.Panel2Collapsed = true;             // hidden until asked for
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
        // { type: 'online-sidebar', platforms: ['swiggy','zomato'] }  -> show panes
        // { type: 'online-sidebar-toggle' }                           -> hide/show
        private async void OnMainMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args)
        {
            string json;
            try { json = args.WebMessageAsJson; }
            catch { return; }
            if (string.IsNullOrEmpty(json)) return;

            if (json.IndexOf("online-sidebar-toggle", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                if (_sidebarBuilt) _split.Panel2Collapsed = !_split.Panel2Collapsed;
                return;
            }

            if (json.IndexOf("online-sidebar", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                var platforms = new List<string>();
                // Deliberately simple: look for the platform names in the payload
                // rather than pulling in a JSON parser (keeps the csc build light).
                if (json.IndexOf("swiggy", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("swiggy");
                if (json.IndexOf("zomato", StringComparison.OrdinalIgnoreCase) >= 0) platforms.Add("zomato");
                if (platforms.Count == 0) return;

                await EnsureSidebar(platforms);
                _split.Panel2Collapsed = false;
                try { _split.SplitterDistance = Math.Max(300, ClientSize.Width - SIDEBAR_WIDTH); }
                catch { /* window too small; leave the default split */ }
            }
        }

        // Build the sidebar (once) with a tab + partner WebView2 per platform.
        private async System.Threading.Tasks.Task EnsureSidebar(List<string> platforms)
        {
            if (!_sidebarBuilt)
            {
                _tabs = new TabControl();
                _tabs.Dock = DockStyle.Fill;
                _split.Panel2.Controls.Add(_tabs);
                _sidebarBuilt = true;
            }

            foreach (string p in platforms)
            {
                if (_panes.ContainsKey(p)) continue;

                string title = p == "swiggy" ? "Swiggy" : "Zomato";
                string url = p == "swiggy" ? SWIGGY_URL : ZOMATO_URL;

                var page = new TabPage(title);
                var web = new WebView2();
                web.Dock = DockStyle.Fill;
                page.Controls.Add(web);
                _tabs.TabPages.Add(page);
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
