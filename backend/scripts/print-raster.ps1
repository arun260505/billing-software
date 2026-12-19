# Spool a pre-built ESC/POS RASTER receipt (an image bill) to a named Windows
# printer as RAW bytes, with no dialog. The caller (directPrint.printRaster) has
# already written the full byte stream - ESC @ reset, the GS v 0 raster bands,
# the feed and the cut - into $Path, so this script just ships those bytes AS-IS.
# It must NOT re-encode or wrap them (that is what print-text.ps1 does for text).
#
#   powershell -File print-raster.ps1 -Path <binfile> -PrinterName "TVS-E RP 3230"

param(
    [string]$Path,
    [string]$PrinterName
)

$ErrorActionPreference = "Stop"

# Same RAW winspool helper as print-text.ps1. Reuse the cached DLL it compiled so
# the type loads in ~50ms; compile it here only if that cache is missing.
$code = @'
using System;
using System.Runtime.InteropServices;
public static class RawPrinter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DOCINFO {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDatatype;
    }
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool OpenPrinter(string src, out IntPtr h, IntPtr pd);
    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool ClosePrinter(IntPtr h);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool StartDocPrinter(IntPtr h, int level, ref DOCINFO di);
    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndDocPrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool StartPagePrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndPagePrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool WritePrinter(IntPtr h, byte[] buf, int count, out int written);

    public static void Send(string printer, byte[] data) {
        IntPtr h;
        if (!OpenPrinter(printer, out h, IntPtr.Zero))
            throw new Exception("OpenPrinter failed for " + printer);
        try {
            DOCINFO di = new DOCINFO();
            di.pDocName = "InWallz Receipt (image)";
            di.pDatatype = "RAW";
            if (!StartDocPrinter(h, 1, ref di)) throw new Exception("StartDocPrinter failed.");
            if (!StartPagePrinter(h)) throw new Exception("StartPagePrinter failed.");
            int written;
            bool ok = WritePrinter(h, data, data.Length, out written);
            EndPagePrinter(h);
            EndDocPrinter(h);
            if (!ok || written != data.Length) throw new Exception("WritePrinter incomplete.");
        } finally {
            ClosePrinter(h);
        }
    }
}
'@

$dllPath = Join-Path $PSScriptRoot "RawPrinter.dll"
if (-not (Test-Path $dllPath)) {
    try {
        Add-Type -TypeDefinition $code -Language CSharp -OutputAssembly $dllPath
    } catch {
        if (-not ("RawPrinter" -as [type])) { Add-Type -TypeDefinition $code -Language CSharp }
    }
}
if (-not ("RawPrinter" -as [type])) { Add-Type -Path $dllPath }

if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
    Write-Error "Raster file not found: $Path"
    exit 2
}

$printer = Get-Printer -Name $PrinterName -ErrorAction SilentlyContinue
if (-not $printer) {
    Write-Error "Printer not installed: $PrinterName"
    exit 3
}

$bytes = [System.IO.File]::ReadAllBytes($Path)
if ($null -eq $bytes -or $bytes.Length -eq 0) {
    Write-Error "Raster file is empty."
    exit 2
}

[RawPrinter]::Send($PrinterName, $bytes)
exit 0
