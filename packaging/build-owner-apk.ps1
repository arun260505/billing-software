# Build the InWallz OWNER APK (cloud-connected admin panel for the shop owner).
# ASCII-only, no here-strings, so it parses cleanly under Windows PowerShell 5.1.
#
# The owner app is the SAME React bundle as the cashier/admin, built with:
#   REACT_APP_TARGET=owner       -> App.js renders the FULL admin panel + the
#                                   OwnerNotificationDaemon, and SKIPS the LAN /
#                                   same-WiFi gates (it talks to the cloud, so it
#                                   must work on mobile data / any network).
#   REACT_APP_API_URL=<cloud>/api -> every request goes to the cloud, not a till.
#
# It installs as a SEPARATE Android package (com.inwallz.billing) from the waiter
# APK (com.inwallz.waiter), so a phone can hold both. The Android project is
# wired for the waiter package, so this script flips applicationId + app label
# to the owner values just for this build, then restores them in `finally`.
#
# Run from the repo root:  powershell -File packaging\build-owner-apk.ps1
#   -CloudUrl https://billing.inwallz.in   (optional) the cloud origin to bake;
#                                          "/api" is appended. Defaults to prod.

param(
    [string]$CloudUrl = "https://billing.inwallz.in"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot          # ...\billing-software
$override = Join-Path $repo ".env.production.local"

$gradle   = Join-Path $repo "android\app\build.gradle"
$strings  = Join-Path $repo "android\app\src\main\res\values\strings.xml"
# Keep the backups OUTSIDE the Android source tree: the resource merger scans
# res\values\ and FAILS on any file there not ending in .xml (a .ownerbak beside
# strings.xml breaks mergeDebugResources).
$gradleBak  = Join-Path $env:TEMP "inwallz_owner_build.gradle.bak"
$stringsBak = Join-Path $env:TEMP "inwallz_owner_strings.xml.bak"

$apiUrl = ($CloudUrl.TrimEnd('/')) + "/api"

Write-Host "1/6  Writing temporary env override (owner target + cloud API URL)..." -ForegroundColor Cyan
Write-Host "     API: $apiUrl" -ForegroundColor DarkGray
$envLines = @("REACT_APP_API_URL=$apiUrl", "REACT_APP_TARGET=owner")
Set-Content -Path $override -Value $envLines -Encoding Ascii

# Back up the Android files we are about to flip, so `finally` can restore them.
Copy-Item $gradle  $gradleBak  -Force
Copy-Item $strings $stringsBak -Force

try {
    Set-Location $repo

    Write-Host "2/6  Building the React bundle (owner, cloud API baked)..." -ForegroundColor Cyan
    $env:GENERATE_SOURCEMAP = "false"
    $env:CI = "false"
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "React build failed" }

    # Guard: the baked bundle MUST carry the cloud API URL (the owner app is
    # useless pointed at a LAN till). Fail loudly if the override did not take.
    $bundle = Get-ChildItem "$repo\build\static\js\main.*.js" | Select-Object -First 1
    if (-not (Select-String -Path $bundle.FullName -Pattern 'billing.inwallz.in' -SimpleMatch -Quiet)) {
        throw "Bundle did NOT bake the cloud API URL - the owner override did not take. Aborting."
    }
    Write-Host "     guard OK: cloud API URL baked into $($bundle.Name)" -ForegroundColor DarkGray

    Write-Host "3/6  Syncing into the Android project..." -ForegroundColor Cyan
    & npx cap sync android
    if ($LASTEXITCODE -ne 0) { throw "cap sync failed" }

    Write-Host "4/6  Flipping package -> com.inwallz.billing, label -> InWallz Owner..." -ForegroundColor Cyan
    # applicationId = the INSTALLED package (owner); namespace stays waiter (it's
    # only the internal R-class / source package, so MainActivity resolves).
    # NOTE: write BOM-less (Ascii) - Set-Content -Encoding UTF8 prepends a BOM in
    # Windows PowerShell 5.1, and Groovy rejects a BOM on build.gradle line 1.
    (Get-Content $gradle)  -replace 'applicationId\s+"com\.inwallz\.waiter"', 'applicationId "com.inwallz.billing"' | Set-Content $gradle -Encoding Ascii
    (Get-Content $strings) -replace 'InWallz Waiter', 'InWallz Owner' | Set-Content $strings -Encoding Ascii

    Write-Host "5/6  Assembling the debug APK..." -ForegroundColor Cyan
    Set-Location "$repo\android"
    & .\gradlew.bat assembleDebug
    if ($LASTEXITCODE -ne 0) { throw "gradle assembleDebug failed" }
    Set-Location $repo

    Write-Host "6/6  Exporting the APK..." -ForegroundColor Cyan
    $out = "$repo\packaging\Output"
    if (-not (Test-Path $out)) { New-Item -ItemType Directory -Path $out | Out-Null }
    $stamp = Get-Date -Format "yyyyMMdd-HHmm"
    $dest = Join-Path $out "InWallz-Owner-$stamp.apk"
    Copy-Item "$repo\android\app\build\outputs\apk\debug\app-debug.apk" $dest -Force
    Write-Host "`nDONE -> $dest" -ForegroundColor Green
    Write-Host "Install: adb install -r `"$dest`"  (package com.inwallz.billing)" -ForegroundColor Green
}
finally {
    if (Test-Path $override) { Remove-Item $override -Force }
    if (Test-Path $gradleBak)  { Move-Item $gradleBak  $gradle  -Force }
    if (Test-Path $stringsBak) { Move-Item $stringsBak $strings -Force }
    Remove-Item Env:\GENERATE_SOURCEMAP -ErrorAction SilentlyContinue
    Remove-Item Env:\CI -ErrorAction SilentlyContinue
    Set-Location $repo
}
