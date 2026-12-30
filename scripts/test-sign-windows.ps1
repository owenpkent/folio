#requires -Version 5.1
<#
.SYNOPSIS
    Tests for the decisions scripts/sign-windows.ps1 makes before it signs.

.DESCRIPTION
    Covers which files it selects (the uninstaller arrives as an executable
    named .tmp), what it does with a file it cannot read, and what the
    certificate store makes it do. Nothing is signed and no certificate store
    is read: the functions are loaded with -DefineOnly and given fixtures.

    Also covers what scripts/verify-release.ps1 does when it cannot do its
    job: wrong usage, a missing installer, and a 7-Zip that never finishes.

    Runs on any Windows machine, with or without the signing token:

        npm run test:sign-script

    CI runs it on the Windows runner. Exit code 0 means every case passed.
#>

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'sign-windows.ps1') -DefineOnly
$ErrorActionPreference = 'Stop'

$failed = 0
function Check([string]$Name, $Actual, $Expected) {
    if ($Actual -eq $Expected) {
        Write-Host "ok   $Name"
    } else {
        $script:failed++
        Write-Host "FAIL ${Name}: expected '$Expected', got '$Actual'"
    }
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('folio-sign-test-' + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    # --- Which files are executables -------------------------------------
    # Fixtures are cut from programs every Windows has.
    $exeBytes = [System.IO.File]::ReadAllBytes((Join-Path $env:WINDIR 'System32\where.exe'))
    $dllBytes = [System.IO.File]::ReadAllBytes((Join-Path $env:WINDIR 'System32\version.dll'))
    $pe = [System.BitConverter]::ToInt32($exeBytes, 0x3C)
    function New-Fixture([string]$Name, [byte[]]$Bytes) {
        $file = Join-Path $work $Name
        [System.IO.File]::WriteAllBytes($file, $Bytes)
        return $file
    }
    function Set-Characteristics([byte[]]$Source, [scriptblock]$Change) {
        $copy = [byte[]]$Source.Clone()
        $offset = [System.BitConverter]::ToInt32($copy, 0x3C) + 22
        $flags = [int][System.BitConverter]::ToUInt16($copy, $offset)
        $flags = & $Change $flags
        [System.BitConverter]::GetBytes([uint16]$flags).CopyTo($copy, $offset)
        return ,$copy
    }

    Check 'an executable named .tmp (the uninstaller) is an executable' `
        (Get-ImageKind -File (New-Fixture 'nstEXE.tmp' $exeBytes)) 'executable'
    Check 'a DLL named .tmp is not' `
        (Get-ImageKind -File (New-Fixture 'nstDLL.tmp' $dllBytes)) 'other'
    Check 'a text file is not' `
        (Get-ImageKind -File (New-Fixture 'nstTEXT.tmp' ([System.Text.Encoding]::ASCII.GetBytes('not a program')))) 'other'
    Check 'an empty file is not' `
        (Get-ImageKind -File (New-Fixture 'nstEMPTY.tmp' ([byte[]]@()))) 'other'
    Check 'two bytes of MZ are not' `
        (Get-ImageKind -File (New-Fixture 'nstMZ.tmp' ([byte[]](0x4D, 0x5A)))) 'other'
    Check 'a PE with the executable bit cleared is not' `
        (Get-ImageKind -File (New-Fixture 'nstNOEXEC.tmp' (Set-Characteristics $exeBytes { param($f) $f -band (-bnot 0x0002) }))) 'other'
    Check 'a PE with the DLL bit set is not' `
        (Get-ImageKind -File (New-Fixture 'nstDLLBIT.tmp' (Set-Characteristics $exeBytes { param($f) $f -bor 0x2000 }))) 'other'
    Check 'a PE cut off right after the COFF header is not' `
        (Get-ImageKind -File (New-Fixture 'nstCUT.tmp' ([byte[]]$exeBytes[0..($pe + 23)]))) 'other'
    Check 'a PE cut off inside the optional header is not' `
        (Get-ImageKind -File (New-Fixture 'nstCUT2.tmp' ([byte[]]$exeBytes[0..($pe + 40)]))) 'other'
    $badOffset = [byte[]]$exeBytes.Clone()
    [System.BitConverter]::GetBytes([int32]0x7FFFFFF0).CopyTo($badOffset, 0x3C)
    Check 'a header offset past the end of the file is not' `
        (Get-ImageKind -File (New-Fixture 'nstOFFSET.tmp' $badOffset)) 'other'

    # --- A file something else is holding --------------------------------
    # Unreadable must never come back as "not an executable": that is how a
    # scanner's lock would skip the uninstaller without a trace.
    $locked = New-Fixture 'nstLOCKED.tmp' $exeBytes
    $hold = [System.IO.File]::Open($locked, 'Open', 'Read', 'None')
    try {
        $outcome = try { Get-ImageKind -File $locked -Attempts 2 -DelaySeconds 1 6>$null } catch { 'threw' }
        Check 'a file that stays locked throws, it is not skipped' $outcome 'threw'
    } finally {
        $hold.Dispose()
    }

    # Locked when first looked at, released during the wait. Another process
    # holds it, signals that it has it, and lets go two seconds later.
    $released = New-Fixture 'nstRELEASED.tmp' $exeBytes
    $marker = Join-Path $work 'locked.marker'
    $holder = Start-Job -ArgumentList $released, $marker -ScriptBlock {
        param($file, $marker)
        $stream = [System.IO.File]::Open($file, 'Open', 'Read', 'None')
        try {
            Set-Content -LiteralPath $marker -Value 'locked'
            Start-Sleep -Seconds 2
        } finally {
            $stream.Dispose()
        }
    }
    try {
        $waited = 0
        while (-not (Test-Path -LiteralPath $marker) -and $waited -lt 300) { Start-Sleep -Milliseconds 100; $waited++ }
        Check 'the other process took the lock (test setup)' (Test-Path -LiteralPath $marker) $true
        Check 'a file released during the wait is read on a later attempt' `
            (Get-ImageKind -File $released -Attempts 5 -DelaySeconds 1 6>$null) 'executable'
    } finally {
        $holder | Wait-Job -Timeout 30 | Out-Null
        $holder | Remove-Job -Force
    }

    # --- What the certificate store allows --------------------------------
    $pin = 'a' * 40
    $now = [datetime]'2027-01-15T12:00:00Z'
    $codeSigning = [pscustomobject]@{ ObjectId = '1.3.6.1.5.5.7.3.3' }
    $serverAuth  = [pscustomobject]@{ ObjectId = '1.3.6.1.5.5.7.3.1' }
    function New-Cert([string]$Thumb, [string]$Subject, [datetime]$NotAfter, [bool]$HasPrivateKey = $true, $Usage = $codeSigning) {
        [pscustomobject]@{
            Thumbprint = $Thumb; Subject = $Subject; NotAfter = $NotAfter
            HasPrivateKey = $HasPrivateKey; EnhancedKeyUsageList = @($Usage)
        }
    }
    $ours = 'CN=OK Studio Inc., O=OK Studio Inc., C=US'
    $later = $now.AddYears(1)
    $earlier = $now.AddDays(-1)
    function Decide([object[]]$Store) { (Get-SigningDecision -Store $Store -Pin $pin -Now $now).Action }

    Check 'an empty store skips (CI, or the token is not plugged in)' (Decide @()) 'skip'
    Check 'unrelated certificates skip' `
        (Decide @(New-Cert ('b' * 40) 'CN=Someone Else' $later)) 'skip'
    Check 'the pinned certificate, in date, signs' `
        (Decide @(New-Cert $pin $ours $later)) 'sign'
    Check 'the pin matches whatever its letter case' `
        (Decide @(New-Cert $pin.ToUpperInvariant() $ours $later)) 'sign'
    Check 'the pinned certificate, expired, fails' `
        (Decide @(New-Cert $pin $ours $earlier)) 'fail'
    Check 'a renewal with the old pin still in the script fails' `
        (Decide @(New-Cert ('c' * 40) $ours $later)) 'fail'
    Check 'a renewal the CA spelled differently still fails' `
        (Decide @(New-Cert ('c' * 40) 'CN="OK Studio, Inc.", C=US' $later)) 'fail'
    Check 'the renewal next to the expired pinned certificate fails on the expiry' `
        (Decide @((New-Cert $pin $ours $earlier), (New-Cert ('c' * 40) $ours $later))) 'fail'
    Check 'the renewal, pinned, signs although the old certificate is still in the store' `
        ((Get-SigningDecision -Store @((New-Cert $pin $ours $earlier), (New-Cert ('c' * 40) $ours $later)) -Pin ('c' * 40) -Now $now).Action) 'sign'
    Check 'an OK Studio certificate that cannot sign code skips' `
        (Decide @(New-Cert ('d' * 40) $ours $later $true $serverAuth)) 'skip'
    Check 'an OK Studio certificate without its private key skips' `
        (Decide @(New-Cert ('e' * 40) $ours $later $false)) 'skip'
    Check 'an expired certificate other than the pin skips' `
        (Decide @(New-Cert ('f' * 40) $ours $earlier)) 'skip'

    $message = (Get-SigningDecision -Store @(New-Cert ('C' * 40) $ours $later) -Pin $pin -Now $now).Message
    Check 'the renewal message names the thumbprint to pin' ($message -like ('*' + ('c' * 40) + '*')) $true

    # --- The verify script, when it cannot do its job --------------------
    $verify = Join-Path $PSScriptRoot 'verify-release.ps1'
    $setupFixture = New-Fixture 'Fixture_setup.exe' $exeBytes
    function Invoke-Verify([string[]]$Arguments) {
        $output = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $verify @Arguments 2>&1 | Out-String
        return [pscustomobject]@{ ExitCode = $LASTEXITCODE; Output = $output }
    }
    Check 'verify: no arguments is a usage error' (Invoke-Verify @()).ExitCode 2
    Check 'verify: a version that is not a version is a usage error' (Invoke-Verify @('-Version', '1.2')).ExitCode 2
    $notAVersion = Invoke-Verify @('-Setup', $setupFixture, '-ExpectVersion', 'latest')
    Check 'verify: an expected version that is not a version is a usage error' $notAVersion.ExitCode 2
    Check 'verify: a missing installer fails' (Invoke-Verify @('-Setup', (Join-Path $work 'absent.exe'))).ExitCode 1

    # A stand-in for 7-Zip that runs for a minute: a batch file whose child
    # notes its own process id. The script must give up after the five seconds
    # it is allowed, stop the batch file and that child, and fail.
    $slow = Join-Path $work 'slow7z.cmd'
    $childNote = Join-Path $work 'child.pid'
    [System.IO.File]::WriteAllText($slow, '@powershell.exe -NoProfile -Command "Set-Content -LiteralPath ''%~dp0child.pid'' -Value $PID; Start-Sleep -Seconds 60"' + "`r`n")
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $stalled = Invoke-Verify @('-Setup', $setupFixture, '-SevenZip', $slow, '-TimeoutSeconds', '5')
    $watch.Stop()
    Check 'verify: a 7-Zip that never finishes fails' $stalled.ExitCode 1
    Check 'verify: and says it was stopped' ($stalled.Output -like '*did not finish in 5 seconds*') $true
    $childId = if (Test-Path -LiteralPath $childNote) { [int](Get-Content -LiteralPath $childNote -TotalCount 1) } else { 0 }
    Check 'verify: the stand-in had started a child' ($childId -gt 0) $true
    Check 'verify: and that child was stopped too' ($null -eq (Get-Process -Id $childId -ErrorAction SilentlyContinue)) $true
    Check 'verify: and does not wait for it' ($watch.Elapsed.TotalSeconds -lt 30) $true
    $leftBehind = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Filter 'folio-verify-*' -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -gt (Get-Date).AddMinutes(-2) })
    Check 'verify: and leaves no work files behind' $leftBehind.Count 0
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failed -gt 0) {
    Write-Host "$failed case(s) failed"
    exit 1
}
Write-Host 'all cases passed'
exit 0
