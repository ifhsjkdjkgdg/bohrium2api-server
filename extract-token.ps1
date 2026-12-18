# extract-token.ps1 - print the brmToken from the Bohrium SciX desktop cookie store.
# Usage:
#   .\extract-token.ps1                 # print token only
#   .\extract-token.ps1 -EnvVar         # print "BOHR_TOKEN=<token>"
#   .\extract-token.ps1 -Path C:\path\.cookies
param(
    [string]$Path = (Join-Path $env:LOCALAPPDATA 'com.bohrium.scix\.cookies'),
    [switch]$EnvVar
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Path)) {
    throw "cookie store not found: $Path (log in to 玻尔·科学空间 first)"
}

$raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
$token = $null

try {
    $parsed = ConvertFrom-Json -InputObject $raw
    if ($null -ne $parsed) {
        if ($parsed -is [System.Array]) { $entries = $parsed } else { $entries = @($parsed) }
        foreach ($e in $entries) {
            $cookie = [string]$e.raw_cookie
            if ($cookie -match '(?:^|;\s*)brmToken=([^;\s]+)') {
                $token = $Matches[1].Trim()
                break
            }
        }
        if (-not $token) {
            foreach ($e in $entries) {
                $cookie = [string]$e.raw_cookie
                if ($cookie -match '(?:^|;\s*)sso-brmToken=([^;\s]+)') {
                    $token = $Matches[1].Trim()
                    break
                }
            }
        }
    }
} catch {
    if ($raw -match '(?:^|;\s*)(?:sso-)?brmToken=([^;\s]+)') {
        $token = $Matches[1].Trim()
    }
}

if (-not $token) {
    throw "brmToken not found in $Path"
}

if ($EnvVar) {
    Write-Output "BOHR_TOKEN=$token"
} else {
    Write-Output $token
}
