param([string]$NodePath = 'node', [string]$WranglerPath, [switch]$PrepareOnly, [switch]$DeployPrepared, [switch]$ManagedReadRouting, [switch]$EnableManagedSimulation, [string]$VerifiedTypecheckRevision, [ValidateSet('neo', 'enzua')][string]$ProductBrand = 'neo')
$ErrorActionPreference = "Stop"
if ($PrepareOnly -and $DeployPrepared) { throw 'Choose prepare or deploy, not both.' }
if ($DeployPrepared -and $EnableManagedSimulation) { throw 'Enable managed Simulation when preparing the release.' }
if ($ProductBrand -eq 'enzua') { throw 'Refusing to publish Enzua to neo-preview. Use scripts/deploy-enzua.ps1 for the separate Enzua Worker.' }

function Invoke-NeoNode {
    param([string]$Entry, [string[]]$Arguments)
    $savedPreference = $ErrorActionPreference
    try {
        # Windows PowerShell represents native stderr warnings as ErrorRecords.
        # Preserve their text and decide failure using the actual process exit code.
        $ErrorActionPreference = "Continue"
        & $NodePath $Entry @Arguments 2>&1 | ForEach-Object { $_.ToString() }
        $nativeExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $savedPreference
    }
    if ($nativeExitCode -ne 0) { throw "Node tool failed with exit code ${nativeExitCode}: $Entry" }
}

$EXPECTED_WORKER = "neo-preview"
$EXPECTED_ACCOUNT = "a8f39d59dfcd73614466adf7d87a907d"
$EXPECTED_URL = "https://neo-preview.neo-hospitality.workers.dev"

Set-Location (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# This script owns only the existing NEØ Worker and its guarded deployment route.
# Enzua has a separate worker and must be released with deploy-enzua.ps1.
$env:VITE_PRODUCT_BRAND = $ProductBrand

# Use installed package entrypoints; do not depend on the host NVM npm/npx trust shim.
$env:NEO_RELEASE_TARGET = $EXPECTED_URL
$tscEntry = Join-Path (Get-Location).Path "node_modules/typescript/bin/tsc"
$viteEntry = Join-Path (Get-Location).Path "node_modules/vite/bin/vite.js"
$wranglerEntry = Join-Path (Get-Location).Path "node_modules/wrangler/bin/wrangler.js"
if ($WranglerPath) {
    if (!(Test-Path -LiteralPath $WranglerPath)) { throw 'Specified installed Wrangler was not found.' }
    $wranglerEntry = $WranglerPath
}
if (!(Test-Path -LiteralPath $wranglerEntry)) {
    $cachedWrangler = Get-ChildItem (Join-Path $env:LOCALAPPDATA "npm-cache/_npx") -Directory -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        ForEach-Object { Join-Path $_.FullName "node_modules/wrangler/bin/wrangler.js" } |
        Where-Object { Test-Path -LiteralPath $_ } |
        Select-Object -First 1
    if (!$cachedWrangler) { throw "Install Wrangler before deployment; no package was downloaded." }
    $wranglerEntry = $cachedWrangler
}
if (!(Test-Path -LiteralPath $tscEntry) -or !(Test-Path -LiteralPath $viteEntry)) {
    throw "Install project dependencies before deployment."
}

if ($DeployPrepared) {
    Invoke-NeoNode -Entry 'scripts/release-artifact-guard.mjs' -Arguments @('verify')
    $configPath = '.output/server/wrangler.json'
    $verify = Get-Content $configPath -Raw | ConvertFrom-Json
    if ($verify.name -ne $EXPECTED_WORKER -or $verify.account_id -ne $EXPECTED_ACCOUNT -or $verify.keep_vars -ne $true) {
        throw 'Prepared Worker target/runtime preservation differs; deployment blocked.'
    }
} else {
$neoSourceBeforeBuild = & $NodePath 'scripts/release-artifact-guard.mjs' fingerprint
if ($LASTEXITCODE -ne 0) { throw 'Cannot fingerprint source.' }
Invoke-NeoNode -Entry "scripts/check-migration-versions.mjs"
if ($LASTEXITCODE -ne 0) { throw "Migration versions failed. Deployment cancelled." }

Write-Host ""
Write-Host "======================================" -ForegroundColor Cyan
Write-Host "$($ProductBrand.ToUpperInvariant()) PROTECTED DEPLOYMENT" -ForegroundColor Cyan
Write-Host "======================================" -ForegroundColor Cyan
Write-Host "TARGET: $EXPECTED_URL"
Write-Host "WORKER: $EXPECTED_WORKER"

# Check TypeScript before building.
Write-Host "`nChecking TypeScript..." -ForegroundColor Yellow

if ($VerifiedTypecheckRevision) {
    $neoCurrentRevision = (git rev-parse HEAD).Trim()
    $neoApplicationChanges = @(git diff --name-only HEAD -- src package.json package-lock.json vite.config.ts tsconfig.json | Where-Object { $_ -notmatch '/__tests__/' })
    $neoUntrackedApplication = @(git ls-files --others --exclude-standard -- src | Where-Object { $_ -notmatch '/__tests__/' })
    if ($neoCurrentRevision -ne $VerifiedTypecheckRevision -or $neoApplicationChanges.Count -gt 0 -or $neoUntrackedApplication.Count -gt 0) {
        throw 'Application source differs from the previously typechecked revision; full typecheck required.'
    }
    Write-Host 'Reusing completed typecheck: same revision and unchanged application source; only repair tooling/test evidence changed.'
} else {
    Invoke-NeoNode -Entry $tscEntry -Arguments @("--noEmit")
}

if ($LASTEXITCODE -ne 0) {
    throw "TypeScript failed. Deployment cancelled."
}

# Build fresh application.
Write-Host "`nBuilding NEØ..." -ForegroundColor Yellow

Invoke-NeoNode -Entry $viteEntry -Arguments @("build", "--configLoader", "runner")

if ($LASTEXITCODE -ne 0) {
    throw "Build failed. Deployment cancelled."
}

Invoke-NeoNode -Entry "scripts/build-smoke.mjs" -Arguments @("--no-build")
if ($LASTEXITCODE -ne 0) { throw "Built-server smoke failed. Deployment cancelled." }

# Nitro generates the configuration here.
$configPath = ".output/server/wrangler.json"

if (!(Test-Path $configPath)) {
    # Nitro's Cloudflare preset records the built target in nitro.json. Some
    # Vite/Nitro builds omit the companion Wrangler file, so reconstruct only
    # Nitro's documented Cloudflare-module defaults from the verified output.
    # The release gates below still set and verify the existing Worker, account,
    # runtime preservation and disabled payment queue before any deployment.
    $nitroManifestPath = '.output/nitro.json'
    $nitroManifest = if (Test-Path $nitroManifestPath) {
        Get-Content $nitroManifestPath -Raw | ConvertFrom-Json
    } else { $null }
    if ($null -eq $nitroManifest -or
        $nitroManifest.preset -ne 'cloudflare-module' -or
        $nitroManifest.config.cloudflare.deployConfig -ne $true -or
        !(Test-Path '.output/server/index.mjs') -or
        !(Test-Path '.output/public')) {
        throw "Wrangler configuration missing and the built output is not a verified Cloudflare module. Deployment cancelled."
    }
    $config = [pscustomobject]@{
        name = $EXPECTED_WORKER
        main = 'index.mjs'
        compatibility_date = '2026-11-13'
        compatibility_flags = @('nodejs_compat')
        no_bundle = $true
        rules = @(@{ type = 'ESModule'; globs = @('**/*.mjs', '**/*.js') })
        assets = @{ binding = 'ASSETS'; directory = '../public' }
    }
    $fallbackJson = ConvertTo-Json $config -Depth 20
    [System.IO.File]::WriteAllText(
        (Join-Path (Get-Location).Path $configPath),
        $fallbackJson,
        (New-Object System.Text.UTF8Encoding($false))
    )
    Write-Host 'Nitro Wrangler file was absent; reconstructed the Cloudflare module defaults from the verified build manifest.'
}

# Preserve the generated configuration before modifying it.
Copy-Item $configPath "$configPath.BEFORE_PROTECTED_DEPLOY" -Force

$config = Get-Content $configPath -Raw | ConvertFrom-Json

Write-Host "Generated Worker: $($config.name)"

# Force the existing original Worker.
$config.name = $EXPECTED_WORKER
# Keep the verified runtime contract. Nitro's local calendar date can already
# be tomorrow in Nairobi while Cloudflare still rejects it as a future UTC day.
$config.compatibility_date = "2026-11-13"

# Runtime settings belong to the existing Worker. A generated build has no
# vars; deploying it must not erase saved backend routing or provider settings.
$config | Add-Member -NotePropertyName "keep_vars" -NotePropertyValue $true -Force
if ($ManagedReadRouting -or $EnableManagedSimulation) {
    if (!($config.PSObject.Properties.Name -contains 'vars')) {
        $config | Add-Member -NotePropertyName 'vars' -NotePropertyValue ([pscustomobject]@{})
    }
}
if ($ManagedReadRouting) {
    $config.vars | Add-Member -NotePropertyName 'NEO_MANAGED_COMMS_ENABLED' -NotePropertyValue 'true' -Force
    $config.vars | Add-Member -NotePropertyName 'NEO_MANAGED_PRINT_ENABLED' -NotePropertyValue 'true' -Force
}
if ($EnableManagedSimulation) {
    $config.vars | Add-Member -NotePropertyName 'NEO_MANAGED_SIMULATION_ENABLED' -NotePropertyValue 'true' -Force
}

# Set the account explicitly.
if ($config.PSObject.Properties.Name -contains "account_id") {
    $config.account_id = $EXPECTED_ACCOUNT
} else {
    $config | Add-Member -NotePropertyName "account_id" -NotePropertyValue $EXPECTED_ACCOUNT
}

# Write UTF-8 without BOM.
$utf8 = New-Object System.Text.UTF8Encoding($false)

$json = $config | ConvertTo-Json -Depth 100

[System.IO.File]::WriteAllText(
    (Join-Path (Get-Location).Path $configPath),
    $json,
    $utf8
)

# Verify before any deployment.
$verify = Get-Content $configPath -Raw | ConvertFrom-Json

if ($verify.name -ne $EXPECTED_WORKER) {
    throw "WRONG WORKER. Deployment blocked."
}

if ($verify.account_id -ne $EXPECTED_ACCOUNT) {
    throw "WRONG CLOUDFLARE ACCOUNT. Deployment blocked."
}

if ($verify.keep_vars -ne $true) {
    throw "Runtime variable preservation disabled. Deployment blocked."
}


# NEO_PAYMENT_QUEUE_PROTECTED_BUILD_V1
# Connect the payment Worker before the release artifact
# is fingerprinted. Preparation never provisions queues.

Invoke-NeoNode `
    -Entry 'scripts/connect-payment-worker.mjs'

$paymentWorkerConfig = Get-Content `
    $configPath -Raw | ConvertFrom-Json

if (
    $paymentWorkerConfig.vars.NEO_PAYMENT_QUEUE_ENABLED -ne 'false' -or
    $paymentWorkerConfig.vars.NEO_PAYMENT_QUEUE_DRAIN_ENABLED -ne 'false'
) {
    throw 'Payment queue activation during preparation is prohibited.'
}

$neoSourceAfterBuild = & $NodePath 'scripts/release-artifact-guard.mjs' fingerprint
if ($LASTEXITCODE -ne 0 -or $neoSourceAfterBuild -ne $neoSourceBeforeBuild) {
    throw 'Source changed during build; rebuild before release.'
}
Invoke-NeoNode -Entry 'scripts/release-artifact-guard.mjs' -Arguments @('prepare')
if ($PrepareOnly) { Write-Host 'Validated release prepared; live deployment waits for shared SQL verification.'; return }
}


# NEO_PAYMENT_INFRASTRUCTURE_RELEASE_GATE_V1
# An application release can preserve the installed, disabled payment queue.
# Provisioning, changing its routing, or enabling processing needs its own rollout.
$paymentGateError = 'Payment infrastructure rollout verification pending or installed settings differ. Prepared build only; live deployment blocked.'
$previewConfig = Get-Content $configPath -Raw | ConvertFrom-Json
$queueName = 'neo-preview-payment-callbacks'
$deadLetter = "$queueName-dlq"
$candidateProducer = @($previewConfig.queues.producers | Where-Object { $_.binding -eq 'NEO_PAYMENT_QUEUE' })
$candidateConsumer = @($previewConfig.queues.consumers | Where-Object { $_.queue -eq $queueName })
if ($candidateProducer.Count -ne 1 -or $candidateProducer[0].queue -cne $queueName -or
    $candidateConsumer.Count -ne 1 -or $candidateConsumer[0].dead_letter_queue -cne $deadLetter -or
    $previewConfig.vars.NEO_PAYMENT_QUEUE_ENABLED -cne 'false' -or
    $previewConfig.vars.NEO_PAYMENT_QUEUE_DRAIN_ENABLED -cne 'false') { throw $paymentGateError }

$active = (Invoke-NeoNode -Entry $wranglerEntry -Arguments @('deployments','status','--config',$configPath,'--json') | Out-String) | ConvertFrom-Json
if (@($active.versions).Count -ne 1 -or $active.versions[0].percentage -ne 100) { throw $paymentGateError }
$versionId = $active.versions[0].version_id
$installed = (Invoke-NeoNode -Entry $wranglerEntry -Arguments @('versions','view',$versionId,'--config',$configPath,'--json') | Out-String) | ConvertFrom-Json
$bindings = $installed.resources.bindings
$producer = @($bindings | Where-Object { $_.name -eq 'NEO_PAYMENT_QUEUE' -and $_.type -eq 'queue' })
if ($producer.Count -ne 1 -or $producer[0].queue_name -cne $queueName) { throw $paymentGateError }
foreach ($flag in @('NEO_PAYMENT_QUEUE_ENABLED','NEO_PAYMENT_QUEUE_DRAIN_ENABLED')) {
    $binding = @($bindings | Where-Object { $_.name -eq $flag -and $_.type -eq 'plain_text' })
    if ($binding.Count -ne 1 -or $binding[0].text -cne 'false') { throw $paymentGateError }
}

$column = [char]0x2502
$consumers = @(Invoke-NeoNode -Entry $wranglerEntry -Arguments @('queues','consumer','worker','list',$queueName,'--config',$configPath) |
    Where-Object { $_ -match '^\s*\u2502\s*[0-9a-f]{32}\s*\u2502' })
if ($consumers.Count -ne 1) { throw $paymentGateError }
$fields = @($consumers[0].Trim().Trim($column).Split($column) | ForEach-Object { $_.Trim() })
$consumer = $candidateConsumer[0]
if ($fields.Count -ne 8 -or $fields[1] -cne $EXPECTED_WORKER -or $fields[2] -cne $deadLetter -or
    $fields[3] -ne [string]$consumer.max_batch_size -or $fields[4] -ne [string]$consumer.max_retries -or
    $fields[5] -ne [string]($consumer.max_batch_timeout * 1000) -or
    $fields[6] -ne [string]$consumer.max_concurrency -or $fields[7] -ne [string][int]$consumer.retry_delay) {
    throw $paymentGateError
}
$dlqState = Invoke-NeoNode -Entry $wranglerEntry -Arguments @('queues','info',$deadLetter,'--config',$configPath) | Out-String
if ($dlqState -notmatch '(?m)^Number of Consumers: 0\s*$') { throw $paymentGateError }
Write-Host 'Verified existing payment queue routing and disabled intake and drain.'

Invoke-NeoNode -Entry 'scripts/check-required-rollout-rpcs.mjs'
Invoke-NeoNode -Entry 'scripts/release-artifact-guard.mjs' -Arguments @('verify')

# Confirm that the original Worker already exists.
Write-Host "`nChecking original Worker..." -ForegroundColor Yellow

Invoke-NeoNode -Entry $wranglerEntry -Arguments @("deployments", "list", "--name", $EXPECTED_WORKER, "--json") | Out-Null

if ($LASTEXITCODE -ne 0) {
    throw "Original Worker not found. Deployment blocked."
}

Write-Host "`nDeploying ONLY to neo-preview ($ProductBrand brand)..." -ForegroundColor Green

Invoke-NeoNode -Entry $wranglerEntry -Arguments @("deploy", "--config", $configPath)

if ($LASTEXITCODE -ne 0) {
    throw "Deployment failed."
}

Write-Host ""
Write-Host "======================================" -ForegroundColor Green
Write-Host "$($ProductBrand.ToUpperInvariant()) DEPLOYMENT SUCCESSFUL" -ForegroundColor Green
Write-Host "======================================" -ForegroundColor Green
Write-Host $EXPECTED_URL
