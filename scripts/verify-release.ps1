#requires -Version 5.1
<#
.SYNOPSIS
    Check that a built Folio installer is fully signed before it is published.

.DESCRIPTION
    A release build can succeed and still be unsigned, in whole or in part:
    scripts/sign-windows.ps1 skips when the certificate is not in the store,
    and NSIS ignores a signing failure on the uninstaller. Nothing in the
    build notices. This script does. scripts/release-set.mjs runs it on the
    staged installer before it writes the update manifest, and again on the
    installer downloaded back from the draft release.

    It vouches for the one file it is pointed at. The updater signature
    (.sig) is checked by scripts/release-set.mjs, not here.

    It checks three files: the installer, and the folio.exe and uninstall.exe
    packed inside it. Each must carry a valid Authenticode signature from the
    certificate pinned in scripts/sign-windows.ps1, with a timestamp (without
    one the signature dies when the certificate expires).

    The two packed files are extracted with 7-Zip into a directory created
    for this run and removed afterwards, so a file left over from an earlier
    check can never be the one that is verified.

    7-Zip runs under a time limit and is stopped if it overruns, so a stalled
    extraction ends in a failure and not a hang.

    Exit code 0 means all three are signed. Anything else means do not publish.

.PARAMETER Version
    The version that was built, e.g. 1.1.0. Selects
    src-tauri/target/release/bundle/nsis/Folio_<Version>_x64-setup.exe.

.PARAMETER Setup
    Verify this installer file instead. Use it on the installer downloaded
    back from the draft release: that is the file users will get.

.PARAMETER ExpectVersion
    Also require the installer and the folio.exe inside it to carry this
    product version, which catches an installer built before the version
    bump and renamed. Defaults to -Version when that is given.

.PARAMETER SevenZip
    Path to 7z.exe. Default: the one on PATH, else the one under Program Files.

.PARAMETER TimeoutSeconds
    How long the extraction may take. Default 120; it normally takes one.

.EXAMPLE
    npm run release:verify -- -Version 1.1.0

.EXAMPLE
    npm run release:verify -- -Setup C:\path\to\Folio_1.1.0_x64-setup.exe
#>

param(
    [string]$Version,
    [string]$Setup,
    [string]$ExpectVersion,
    [string]$SevenZip,
    [ValidateRange(1, 3600)][int]$TimeoutSeconds = 120
)

$ErrorActionPreference = 'Stop'

# Windows PowerShell cannot load its own Microsoft.PowerShell.Security (and so
# has no Get-AuthenticodeSignature) when it inherits PowerShell 7's module
# path, which is what happens when Node or npm was started from PowerShell 7.
# Putting its own modules first makes it find the right copy.
if ($PSVersionTable.PSEdition -ne 'Core') {
    $env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
}

$repo = Split-Path -Parent $PSScriptRoot

if (-not $Setup) {
    if ($Version -notmatch '^\d+\.\d+\.\d+$') {
        Write-Host 'Usage: verify-release.ps1 -Version <x.y.z>   or   -Setup <path to installer>'
        exit 2
    }
    $Setup = Join-Path $repo "src-tauri\target\release\bundle\nsis\Folio_${Version}_x64-setup.exe"
    if (-not $ExpectVersion) { $ExpectVersion = $Version }
}
if ($ExpectVersion -and $ExpectVersion -notmatch '^\d+\.\d+\.\d+$') {
    Write-Host 'Usage: -ExpectVersion takes a version like 1.2.3'
    exit 2
}
if (-not (Test-Path -LiteralPath $Setup -PathType Leaf)) {
    Write-Host "[verify-release] FAILED: installer not found: $Setup"
    exit 1
}
$Setup = (Resolve-Path -LiteralPath $Setup).Path

# The pinned thumbprint has one home: the sign script.
. (Join-Path $PSScriptRoot 'sign-windows.ps1') -DefineOnly
$ErrorActionPreference = 'Stop'
if ($Thumbprint -notmatch '^[0-9a-fA-F]{40}$') {
    Write-Host '[verify-release] FAILED: could not read the pinned thumbprint from scripts/sign-windows.ps1'
    exit 1
}

# PowerShell variable names ignore case: $sevenZip below is the -SevenZip
# parameter, already set when the caller passed one.
if ($SevenZip) {
    if (-not (Test-Path -LiteralPath $SevenZip -PathType Leaf)) {
        Write-Host "[verify-release] FAILED: -SevenZip not found: $SevenZip"
        exit 1
    }
    $sevenZip = (Resolve-Path -LiteralPath $SevenZip).Path
} else {
    $onPath = Get-Command 7z.exe -ErrorAction SilentlyContinue
    if ($onPath) { $sevenZip = $onPath.Source }
}
if (-not $sevenZip) {
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
        if (-not $root) { continue }
        $candidate = Join-Path $root '7-Zip\7z.exe'
        if (Test-Path -LiteralPath $candidate) { $sevenZip = $candidate; break }
    }
}
if (-not $sevenZip) {
    Write-Host '[verify-release] FAILED: 7-Zip is needed to look inside the installer. Install it (winget install 7zip.7zip) and run this again.'
    exit 1
}

$failures = 0
function Test-Signed([string]$Label, [string]$File) {
    $problems = @()
    $sig = Get-AuthenticodeSignature -LiteralPath $File
    if ($sig.Status -ne 'Valid') {
        $problems += "status is $($sig.Status)"
    }
    if (-not $sig.SignerCertificate) {
        $problems += 'no signer'
    } elseif ($sig.SignerCertificate.Thumbprint -ne $Thumbprint) {
        $problems += "signed by $($sig.SignerCertificate.Thumbprint.ToLowerInvariant()), not the pinned certificate"
    }
    if (-not $sig.TimeStamperCertificate) {
        $problems += 'no timestamp'
    }
    if ($problems.Count -gt 0) {
        $script:failures++
        Write-Host ("[verify-release] FAIL {0}: {1}" -f $Label, ($problems -join '; '))
    } else {
        Write-Host ("[verify-release] ok   {0}: signed by {1}, timestamped" -f $Label, $sig.SignerCertificate.Subject.Split(',')[0])
    }
}

function Test-ProductVersion([string]$Label, [string]$File) {
    if (-not $ExpectVersion) { return }
    $found = (Get-Item -LiteralPath $File).VersionInfo.ProductVersion
    if ($found -ne $ExpectVersion) {
        $script:failures++
        Write-Host ("[verify-release] FAIL {0}: product version is '{1}', expected {2}" -f $Label, $found, $ExpectVersion)
    }
}

# Run 7-Zip and wait at most $TimeoutSeconds. Returns its exit code, or
# $null when it had to be stopped. Only the process started here is
# stopped (with anything it started), by its id.
function Invoke-Extraction([string[]]$Names, [string]$LogFile) {
    # No path here can contain a double quote (Windows forbids it in names),
    # and none ends in a backslash, so plain quoting is enough.
    $arguments = @('e', "`"$Setup`"", "`"-o$work`"") + $Names + @('-y')
    $process = Start-Process -FilePath $sevenZip -ArgumentList $arguments -NoNewWindow -PassThru `
        -RedirectStandardOutput $LogFile -RedirectStandardError "$LogFile.err"
    $null = $process.Handle   # without this, ExitCode stays empty in Windows PowerShell
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
        $null = $process.WaitForExit(5000)
        return $null
    }
    $process.WaitForExit()   # lets the redirected output finish
    return $process.ExitCode
}

# A directory nobody else has written to: created here, under a random name.
$work = Join-Path ([System.IO.Path]::GetTempPath()) ('folio-verify-' + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Test-Signed 'installer' $Setup
    Test-ProductVersion 'installer' $Setup

    $packed = @('folio.exe', 'uninstall.exe')
    # The log sits beside the work directory, not in it: 7-Zip writes there.
    $logFile = "$work.log"
    $exitCode = Invoke-Extraction $packed $logFile
    if ($null -eq $exitCode) {
        $failures++
        Write-Host "[verify-release] FAIL extraction: 7-Zip did not finish in $TimeoutSeconds seconds and was stopped"
    } elseif ($exitCode -ne 0) {
        $failures++
        Write-Host "[verify-release] FAIL extraction: 7-Zip exit $exitCode"
        foreach ($part in @($logFile, "$logFile.err")) {
            if (Test-Path -LiteralPath $part) { Write-Host ((Get-Content -LiteralPath $part -Raw) + '').Trim() }
        }
    }
    foreach ($name in $packed) {
        $file = Join-Path $work $name
        if (Test-Path -LiteralPath $file -PathType Leaf) {
            Test-Signed "$name (inside the installer)" $file
            if ($name -eq 'folio.exe') { Test-ProductVersion "$name (inside the installer)" $file }
        } else {
            $failures++
            Write-Host "[verify-release] FAIL $name (inside the installer): not found in the installer"
        }
    }
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "$work.log", "$work.log.err" -Force -ErrorAction SilentlyContinue
}

if ($failures -gt 0) {
    Write-Host "[verify-release] FAILED: $failures problem(s) in $Setup. Do not publish this build."
    exit 1
}
Write-Host "[verify-release] all three signatures are good: $Setup"
exit 0
