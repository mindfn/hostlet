param([string]$Source)
$ErrorActionPreference = 'Stop'

if ($args.Count) { throw 'Usage: ./install.ps1 [release.tgz | URL | npm-package@version]' }
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$commandSuffix = if ($env:OS -eq 'Windows_NT') { '.cmd' } else { '' }
$npm = Get-Command "npm$commandSuffix" -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$node -or !$npm) { throw 'Install Node.js 24 or newer with npm from https://nodejs.org first.' }
$version = & $node.Source --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
    throw 'Hostlet requires Node.js 24 or newer.'
}

$download = $null
try {
    if (!$Source) {
        $adjacent = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'hostlet.tgz' } else { $null }
        if ($adjacent -and (Test-Path -LiteralPath $adjacent -PathType Leaf)) {
            $Source = $adjacent
        } else {
            $download = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
            [void][IO.Directory]::CreateDirectory($download)
            $Source = Join-Path $download 'hostlet.tgz'
            $url = 'https://github.com/mindfn/hostlet/releases/latest/download/hostlet.tgz'
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Source
            } catch {
                if (!(Get-Command gh -CommandType Application -ErrorAction SilentlyContinue)) {
                    throw "Could not download $url. Pass a local archive or use gh with repository read access. $($_.Exception.Message)"
                }
                gh release download --repo mindfn/hostlet --pattern hostlet.tgz --dir $download --clobber
                if ($LASTEXITCODE -ne 0) { throw 'Could not download the Hostlet release with gh.' }
            }
        }
    }
    & $npm.Source install --global -- $Source
    if ($LASTEXITCODE -ne 0) { throw "npm install failed (exit $LASTEXITCODE)." }
    Write-Output "Run hostlet$commandSuffix, then open http://127.0.0.1:4170 in your browser."
} finally {
    if ($download) { Remove-Item -LiteralPath $download -Recurse -Force }
}
