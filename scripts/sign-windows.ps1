#requires -Version 5.1
<#
.SYNOPSIS
    Wrapper invoked by Tauri's bundle.windows.signCommand.

.DESCRIPTION
    Tauri runs signCommand against every staged binary going into the bundle:
    the app .exe, the final .msi/-setup.exe installer, AND every vendor DLL
    along the way (Wix UI/Util extensions, NSIS plugins). Vendor DLLs are
    already signed by their authors and don't need OK Studio's signature --
    re-signing them is wasteful and increases exposure to Windows Defender
    file-lock failures during the build.

    Behavior:
      - .exe / .msi  --> sign with the OK Studio EV cert via the SafeNet
                       eToken, retrying up to 5 times with linear backoff
                       (mirrors alpha-osk/build/windows/sign.py and
                       MacroVox/scripts/sign-windows.ps1).
      - .tmp that is an executable --> sign it the same way. NSIS hands
                       over the uninstaller under a temporary name
                       (nstXXXX.tmp) before it is packed into the installer,
                       so going by the extension alone shipped uninstall.exe
                       unsigned through 1.1.0.
      - .tmp that cannot be read (a scanner holding it) --> retry, then fail.
                       It is never treated as "not an executable": that would
                       skip the uninstaller without a trace.
      - everything else (.dll, other .tmp, etc.) --> exit 0 without doing
        anything.
      - missing/garbled path (e.g. literal "%1" if Tauri's substitution
        misbehaves) --> log and exit 0 so the bundle keeps moving.

    Cert is identified by SHA-1 thumbprint to disambiguate if multiple certs
    are present in the user store. When that certificate is not in the store
    the script skips, so dev and CI builds pass unsigned. It fails instead,
    with the reason, in the two cases where skipping or retrying would hide
    a real problem on the signing host: the pinned certificate has expired,
    or a different OK Studio code signing certificate is present (a renewal
    whose thumbprint has not been put in $Thumbprint yet).

    A FAILURE HERE DOES NOT ALWAYS FAIL THE BUILD. Tauri checks this script's
    exit code for the app and the installer, but it passes the uninstaller
    through a bare NSIS `!uninstfinalize`, and NSIS ignores that command's
    result. So an uninstaller that could not be signed still gets packed, and
    the installer around it is then signed normally. The check for that is
    scripts/verify-release.ps1, which scripts/release-set.mjs runs on the
    staged installer before it will write an update manifest.

.PARAMETER Path
    Absolute path to the file Tauri wants signed. Tauri substitutes %1 in
    the signCommand template with this value.

.PARAMETER DefineOnly
    Define the variables and functions and return without touching anything.
    scripts/test-sign-windows.ps1 and scripts/verify-release.ps1 dot-source
    the script this way.

.NOTES
    The eToken is invisible to elevated processes -- invoke `tauri build`
    from a non-elevated PowerShell with the token plugged in.
#>

param(
    [Parameter(Mandatory = $false, Position = 0)]
    [string]$Path,
    [switch]$DefineOnly
)

# Don't use Stop here -- we want to exit 0 on unexpected input rather than
# crash the bundle for a vendor file we'd skip anyway.
$ErrorActionPreference = 'Continue'

# OK Studio Inc. EV cert (same cert as alpha-osk / MacroVox;
# see alpha-osk/build/windows/sign.py).
$Thumbprint   = 'fc22b5221318f3f3f6b3eb2d969d7f99091557bf'
$TimestampUrl = 'http://timestamp.digicert.com'
$MaxAttempts  = 5

# Classify a file from its PE headers alone: 'executable' for a Windows
# executable image that is not a DLL, 'other' for anything else. Throws if the
# file cannot be opened or read, so that the caller can tell "this is not a
# program" from "I could not look".
function Read-ImageKind([string]$File) {
    $stream = [System.IO.File]::Open($File, [System.IO.FileMode]::Open,
        [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
        $length = $stream.Length
        $reader = New-Object System.IO.BinaryReader($stream)
        if ($length -lt 0x40) { return 'other' }
        if ($reader.ReadUInt16() -ne 0x5A4D) { return 'other' }             # "MZ"
        $stream.Position = 0x3C
        $pe = $reader.ReadInt32()
        # Signature (4) + COFF file header (20) must be there.
        if ($pe -lt 0x40 -or $pe -gt $length - 24) { return 'other' }
        $stream.Position = $pe
        if ($reader.ReadUInt32() -ne 0x00004550) { return 'other' }         # "PE\0\0"
        $stream.Position = $pe + 20
        $optionalSize    = $reader.ReadUInt16()
        $characteristics = $reader.ReadUInt16()
        # The optional header a loadable image declares must fit in the file
        # and start with the PE32 or PE32+ magic.
        if ($optionalSize -lt 2 -or $pe + 24 + $optionalSize -gt $length) { return 'other' }
        $magic = $reader.ReadUInt16()
        if ($magic -ne 0x10B -and $magic -ne 0x20B) { return 'other' }
        if (($characteristics -band 0x0002) -eq 0) { return 'other' }       # IMAGE_FILE_EXECUTABLE_IMAGE
        if (($characteristics -band 0x2000) -ne 0) { return 'other' }       # IMAGE_FILE_DLL
        return 'executable'
    } finally {
        $stream.Dispose()
    }
}

# Read-ImageKind with a bounded wait for a file something else is holding.
# A virus scanner opens a freshly written executable for a moment, which is
# exactly when NSIS passes the uninstaller here. Throws when the file is still
# unreadable after the last attempt.
function Get-ImageKind {
    param(
        [Parameter(Mandatory)] [string]$File,
        [int]$Attempts = $MaxAttempts,
        [int]$DelaySeconds = 2
    )
    for ($attempt = 1; ; $attempt++) {
        try {
            return Read-ImageKind $File
        } catch {
            if ($attempt -ge $Attempts) { throw }
            Write-Host "[sign-windows] cannot read $File yet ($($_.Exception.GetBaseException().Message.Trim())); retry in $($attempt * $DelaySeconds)s..."
            Start-Sleep -Seconds ($attempt * $DelaySeconds)
        }
    }
}

# Decide what the certificate store allows: 'sign', 'skip' (no certificate of
# ours at all: a dev machine or CI) or 'fail' with the reason. $Store is the
# list of certificates to consider, so tests can pass their own.
function Get-SigningDecision {
    param(
        [object[]]$Store,
        [Parameter(Mandatory)] [string]$Pin,
        [Parameter(Mandatory)] [datetime]$Now
    )
    # String -eq is case-insensitive, so a lowercase pin matches the store's
    # uppercase thumbprints.
    $pinned = @($Store | Where-Object { $_.Thumbprint -eq $Pin })
    if ($pinned.Count -gt 0) {
        if ($pinned[0].NotAfter -le $Now) {
            # signtool would refuse it five times over with a message about
            # criteria.
            return [pscustomobject]@{
                Action  = 'fail'
                Message = ("the pinned certificate ($Pin) expired on {0:u}. Renew it and put the new thumbprint in `$Thumbprint (see docs/releasing.md, Renewing the certificate). For an unsigned local build, unplug the token." -f $pinned[0].NotAfter.ToUniversalTime())
            }
        }
        return [pscustomobject]@{ Action = 'sign'; Message = '' }
    }
    # No pinned certificate. That is the normal dev/CI case, unless another
    # OK Studio code signing certificate is sitting in the store: then this is
    # the signing host after a renewal, and skipping would ship an unsigned
    # release from a build that reports success.
    $codeSigning = '1.3.6.1.5.5.7.3.3'
    $other = @($Store | Where-Object {
        $_.Subject -like '*OK Studio*' -and $_.HasPrivateKey -and $_.NotAfter -gt $Now -and
        ($_.EnhancedKeyUsageList | Where-Object { $_.ObjectId -eq $codeSigning })
    })
    if ($other.Count -gt 0) {
        $found = ($other | ForEach-Object { $_.Thumbprint.ToLowerInvariant() }) -join ', '
        return [pscustomobject]@{
            Action  = 'fail'
            Message = "the pinned certificate ($Pin) is not in the store, but another OK Studio code signing certificate is: $found. If the certificate was renewed, put the new thumbprint in `$Thumbprint in scripts/sign-windows.ps1 (see docs/releasing.md, Renewing the certificate)."
        }
    }
    return [pscustomobject]@{ Action = 'skip'; Message = '' }
}

if ($DefineOnly) { return }

# Strip any surrounding quotes Tauri may have left in the substituted path.
if ($Path) {
    $Path = $Path.Trim('"').Trim("'")
}

# Defensive: if Tauri didn't substitute, the path will be the literal "%1"
# (or empty). Skip rather than blowing up the bundle.
if (-not $Path -or $Path -eq '%1' -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Write-Host "[sign-windows] skip (path not a file): '$Path'"
    exit 0
}

$ext = [System.IO.Path]::GetExtension($Path).ToLowerInvariant()
$signable = ($ext -eq '.exe' -or $ext -eq '.msi')
if ($ext -eq '.tmp') {
    try {
        $signable = (Get-ImageKind -File $Path) -eq 'executable'
    } catch {
        Write-Host "[sign-windows] FAILED: could not read $Path to tell whether it is the uninstaller: $($_.Exception.GetBaseException().Message.Trim())"
        Write-Host "[sign-windows] If this was the uninstaller it is unsigned. NSIS does not stop for that; staging the release (scripts/verify-release.ps1) will."
        exit 1
    }
}
if (-not $signable) {
    Write-Host "[sign-windows] skip (not .exe/.msi or an executable .tmp): $Path"
    exit 0
}

# Skip gracefully when no OK Studio cert is in the store: a dev machine
# without the eToken plugged in, or CI (GitHub's windows-latest has no token).
# This keeps `tauri build` succeeding everywhere; a real *signed* build only
# happens on the EV host with the token present.
$store = @(Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue)
$decision = Get-SigningDecision -Store $store -Pin $Thumbprint -Now (Get-Date)
if ($decision.Action -eq 'fail') {
    Write-Host "[sign-windows] FAILED: $($decision.Message)"
    exit 1
}
if ($decision.Action -eq 'skip') {
    Write-Host "[sign-windows] OK Studio EV cert not in store (dev/CI build) -- skipping: $Path"
    exit 0
}

# Resolve signtool.exe -- Tauri's signCommand spawns this script in a plain
# (non-Developer) PowerShell where the Windows SDK isn't on PATH. Prefer
# whatever's on PATH; otherwise pick the highest-versioned x64 signtool from
# the SDK install root.
$signtool = $null
$cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
if ($cmd) { $signtool = $cmd.Source }
if (-not $signtool) {
    $sdkRoots = @()
    $pf32 = [Environment]::GetEnvironmentVariable('ProgramFiles')
    $pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($pf32) { $sdkRoots += (Join-Path $pf32 'Windows Kits\10\bin') }
    if ($pf86) { $sdkRoots += (Join-Path $pf86 'Windows Kits\10\bin') }
    foreach ($root in $sdkRoots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        $found = Get-ChildItem -Path $root -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue
        $x64   = $found | Where-Object { $_.FullName -like '*\x64\signtool.exe' }
        $best  = $x64 | Sort-Object FullName -Descending | Select-Object -First 1
        if ($best) { $signtool = $best.FullName; break }
    }
}
if (-not $signtool) {
    Write-Host "[sign-windows] signtool.exe not found on PATH or in Windows Kits -- install the Windows 10/11 SDK or run from a Developer PowerShell"
    exit 1
}

for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    & $signtool sign /sha1 $Thumbprint /fd sha256 /tr $TimestampUrl /td sha256 $Path
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[sign-windows] signed (attempt $attempt): $Path"
        exit 0
    }

    if ($attempt -lt $MaxAttempts) {
        $delay = $attempt * 2
        Write-Host "[sign-windows] signtool exit $LASTEXITCODE; retry in ${delay}s (Defender lock?)..."
        Start-Sleep -Seconds $delay
    }
}

Write-Host "[sign-windows] FAILED after $MaxAttempts attempts: $Path"
exit 1
