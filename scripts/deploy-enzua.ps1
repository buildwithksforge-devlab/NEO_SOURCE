param(
    [string]$NodePath = 'node',
    [string]$WranglerPath,
    [switch]$PrepareOnly,
    [switch]$DeployPrepared
)

$ErrorActionPreference = 'Stop'
if ($PrepareOnly -and $DeployPrepared) { throw 'Choose prepare or deploy, not both.' }
if (!$PrepareOnly -and !$DeployPrepared) { $PrepareOnly = $true }

$EXPECTED_WORKER = 'enzua'
$EXPECTED_ACCOUNT = '83239d4e723de10a1bdcbc5e36ff7c6e'
$EXPECTED_URL = 'https://enzua.enzuaio.workers.dev'
$env:VITE_PRODUCT_BRAND = 'enzua'
$env:VITE_PUBLIC_SITE_URL = $EXPECTED_URL
$env:PUBLIC_SITE_URL = $EXPECTED_URL
$env:NEO_RELEASE_TARGET = $EXPECTED_URL

Set-Location (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Test-ConfiguredViteValue {
    param([string]$Name)
    if (![string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($Name))) { return $true }
    foreach ($file in @('.env', '.env.local', '.env.production', '.env.production.local')) {
        if (!(Test-Path -LiteralPath $file)) { continue }
        foreach ($line in Get-Content -LiteralPath $file) {
            if ($line -notmatch ('^\s*' + [regex]::Escape($Name) + '\s*=(.*)$')) { continue }
            $value = $Matches[1].Trim().Trim('"').Trim("'")
            if (![string]::IsNullOrWhiteSpace($value)) { return $true }
        }
    }
    return $false
}

foreach ($name in @('VITE_SUPABASE_URL', 'VITE_SUPABASE_PUBLISHABLE_KEY')) {
    if (!(Test-ConfiguredViteValue -Name $name)) {
        throw "Enzua build is missing required browser configuration '$name'. Set it in the Enzua build environment; do not put service-role credentials in VITE_* variables."
    }
}

function Invoke-EnzuaNode {
    param([string]$Entry, [string[]]$Arguments)
    $savedPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = & $NodePath $Entry @Arguments 2>&1 | ForEach-Object { $_.ToString() }
        $nativeExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $savedPreference
    }
    if ($nativeExitCode -ne 0) {
        throw "Node tool failed with exit code ${nativeExitCode}: $Entry`n$($output -join "`n")"
    }
    return $output
}

$tscEntry = Join-Path (Get-Location).Path 'node_modules/typescript/bin/tsc'
$viteEntry = Join-Path (Get-Location).Path 'node_modules/vite/bin/vite.js'
$wranglerEntry = Join-Path (Get-Location).Path 'node_modules/wrangler/bin/wrangler.js'
if ($WranglerPath) {
    if (!(Test-Path -LiteralPath $WranglerPath)) { throw 'Specified installed Wrangler was not found.' }
    $wranglerEntry = $WranglerPath
}
if (!(Test-Path -LiteralPath $wranglerEntry)) {
    $cachedWrangler = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'npm-cache/_npx') -Directory -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        ForEach-Object { Join-Path $_.FullName 'node_modules/wrangler/bin/wrangler.js' } |
        Where-Object { Test-Path -LiteralPath $_ } |
        Select-Object -First 1
    if (!$cachedWrangler) { throw 'Install Wrangler before Enzua deployment; no package was downloaded.' }
    $wranglerEntry = $cachedWrangler
}
if (!(Test-Path -LiteralPath $tscEntry) -or !(Test-Path -LiteralPath $viteEntry)) {
    throw 'Install project dependencies before Enzua deployment.'
}

function Invoke-EnzuaWrangler {
    param([string[]]$Arguments)
    Invoke-EnzuaNode -Entry $wranglerEntry -Arguments $Arguments
}

$configPath = '.output/server/wrangler.json'
if (!$DeployPrepared) {
    Invoke-EnzuaNode -Entry 'scripts/check-migration-versions.mjs' -Arguments @()
    Invoke-EnzuaNode -Entry $tscEntry -Arguments @('--noEmit')
    Invoke-EnzuaNode -Entry $viteEntry -Arguments @('build', '--configLoader', 'runner')
    Invoke-EnzuaNode -Entry 'scripts/build-smoke.mjs' -Arguments @('--no-build')

    if (!(Test-Path -LiteralPath $configPath)) {
        $nitroManifestPath = '.output/nitro.json'
        $nitroManifest = if (Test-Path -LiteralPath $nitroManifestPath) {
            Get-Content $nitroManifestPath -Raw | ConvertFrom-Json
        } else { $null }
        if ($null -eq $nitroManifest -or
            $nitroManifest.preset -ne 'cloudflare-module' -or
            $nitroManifest.config.cloudflare.deployConfig -ne $true -or
            !(Test-Path -LiteralPath '.output/server/index.mjs') -or
            !(Test-Path -LiteralPath '.output/public')) {
            throw 'The built output is not a verified Cloudflare module. Enzua release stopped.'
        }
        $fallback = [pscustomobject]@{
            name = $EXPECTED_WORKER
            main = 'index.mjs'
            compatibility_date = '2026-11-13'
            compatibility_flags = @('nodejs_compat')
            no_bundle = $true
            rules = @(@{ type = 'ESModule'; globs = @('**/*.mjs', '**/*.js') })
            assets = @{ binding = 'ASSETS'; directory = '../public' }
        }
        [System.IO.File]::WriteAllText(
            (Join-Path (Get-Location).Path $configPath),
            (ConvertTo-Json $fallback -Depth 20),
            (New-Object System.Text.UTF8Encoding($false))
        )
    }

    $config = Get-Content $configPath -Raw | ConvertFrom-Json
    if ($config.name -and $config.name -ne $EXPECTED_WORKER) {
        throw "Generated config targets '$($config.name)', not the Enzua Worker."
    }
    $config.name = $EXPECTED_WORKER
    if ($config.PSObject.Properties.Name -contains 'account_id') {
        $config.account_id = $EXPECTED_ACCOUNT
    } else {
        $config | Add-Member -NotePropertyName account_id -NotePropertyValue $EXPECTED_ACCOUNT
    }
    $config.compatibility_date = '2026-11-13'
    if ($config.PSObject.Properties.Name -contains 'keep_vars') {
        $config.keep_vars = $true
    } else {
        $config | Add-Member -NotePropertyName keep_vars -NotePropertyValue $true
    }
    if (!$config.vars) { $config | Add-Member -NotePropertyName vars -NotePropertyValue ([pscustomobject]@{}) }
    $config.vars | Add-Member -NotePropertyName PUBLIC_SITE_URL -NotePropertyValue $EXPECTED_URL -Force
    $config.vars | Add-Member -NotePropertyName NEO_PAYMENT_QUEUE_ENABLED -NotePropertyValue 'false' -Force
    $config.vars | Add-Member -NotePropertyName NEO_PAYMENT_QUEUE_DRAIN_ENABLED -NotePropertyValue 'false' -Force
    if ($config.queues -and ((@($config.queues.producers).Count + @($config.queues.consumers).Count) -gt 0)) {
        throw 'Enzua release refuses to attach an unverified payment queue. Keep direct callback intake and queue processing disabled.'
    }
    [System.IO.File]::WriteAllText(
        (Join-Path (Get-Location).Path $configPath),
        (ConvertTo-Json $config -Depth 100),
        (New-Object System.Text.UTF8Encoding($false))
    )
    if ($config.name -ne $EXPECTED_WORKER -or $config.account_id -ne $EXPECTED_ACCOUNT -or
        $config.keep_vars -ne $true -or $config.vars.NEO_PAYMENT_QUEUE_ENABLED -ne 'false' -or
        $config.vars.NEO_PAYMENT_QUEUE_DRAIN_ENABLED -ne 'false') {
        throw 'Enzua Worker target or payment safeguards failed local verification.'
    }
    Invoke-EnzuaNode -Entry 'scripts/release-artifact-guard.mjs' -Arguments @('prepare') | Out-Host
    if ($PrepareOnly) {
        Write-Host "Prepared Enzua for $EXPECTED_URL on Worker '$EXPECTED_WORKER'. No deployment was made."
        return
    }
}

Invoke-EnzuaNode -Entry 'scripts/release-artifact-guard.mjs' -Arguments @('verify') | Out-Host
$verify = Get-Content $configPath -Raw | ConvertFrom-Json
if ($verify.name -ne $EXPECTED_WORKER -or $verify.account_id -ne $EXPECTED_ACCOUNT -or
    $verify.vars.PUBLIC_SITE_URL -ne $EXPECTED_URL -or $verify.vars.NEO_PAYMENT_QUEUE_ENABLED -ne 'false' -or
    $verify.vars.NEO_PAYMENT_QUEUE_DRAIN_ENABLED -ne 'false') {
    throw 'Prepared artifact no longer targets Enzua or payment safeguards changed.'
}

# Report required Worker secret names only; secret values are never read or printed.
$secretOutput = Invoke-EnzuaWrangler -Arguments @('secret', 'list', '--name', $EXPECTED_WORKER, '--format', 'json', '--config', $configPath)
try { $secretNames = @($secretOutput -join "`n" | ConvertFrom-Json | ForEach-Object { $_.name }) }
catch { throw 'Could not verify Enzua Worker secret names. Deployment stopped.' }
$requiredSecrets = @('SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SERVICE_ROLE_KEY')
$missingSecrets = @($requiredSecrets | Where-Object { $_ -notin $secretNames })
if ($missingSecrets.Count -gt 0) {
    throw "Enzua deployment stopped. Configure these Worker secrets by name in the Enzua account: $($missingSecrets -join ', '). Secret values were not read."
}
$bridgeNames = @('NEO_BRIDGE_ORIGIN', 'NEO_BRIDGE_SECRET')
$configuredBridgeNames = @($bridgeNames | Where-Object { $_ -in $secretNames })
if ($configuredBridgeNames.Count -eq 1) {
    throw 'Enzua deployment stopped. NEO_BRIDGE_ORIGIN and NEO_BRIDGE_SECRET must either both be configured or both be absent.'
}

Invoke-EnzuaWrangler -Arguments @('deploy', '--config', $configPath) | Out-Host
Invoke-EnzuaNode -Entry 'scripts/check-enzua-public-runtime.mjs' -Arguments @($EXPECTED_URL) | Out-Host
