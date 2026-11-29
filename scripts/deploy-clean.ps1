param([string]$SiteId = 'ab590b8c-119e-4c36-b8fe-dbed37cbbb6d')

$ErrorActionPreference = 'Stop'
$project = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$stage = Join-Path ([IO.Path]::GetTempPath()) ('PoppyDeploy-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null

# Copy only source files tracked by this repository. Local data and credentials never enter the build directory.
$tracked = git -C $project ls-files
if ($LASTEXITCODE -ne 0) { throw 'Could not list Poppy source files.' }
$allowedEnvTemplates = @('.env.example', '.env.staging.example', '.env.production.example')
foreach ($relative in $tracked) {
  if (($allowedEnvTemplates -notcontains $relative) -and $relative -match '(^|/)(\.env($|\.)|data/|poppy-private-archive/|test-results/)') { throw "Private path is tracked: $relative" }
  $source = Join-Path $project $relative
  $target = Join-Path $stage $relative
  New-Item -ItemType Directory -Path (Split-Path $target) -Force | Out-Null
  Copy-Item -LiteralPath $source -Destination $target
}

Push-Location $stage
try {
  npm ci --ignore-scripts
  if ($LASTEXITCODE -ne 0) { throw 'Poppy dependency install failed.' }
  npx --yes netlify-cli link --id $SiteId
  if ($LASTEXITCODE -ne 0) { throw 'Could not link the Poppy-only Netlify site.' }
  npx --yes netlify-cli build
  if ($LASTEXITCODE -ne 0) { throw 'Poppy build failed.' }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archives = Get-ChildItem (Join-Path $stage '.netlify/functions') -Filter '*.zip'
  if ($archives.Count -lt 2) { throw 'Expected Poppy API and scheduler bundles.' }
  foreach ($archive in $archives) {
    $zip = [IO.Compression.ZipFile]::OpenRead($archive.FullName)
    try {
      $privateEntries = @($zip.Entries | Where-Object { $_.FullName -match '(^|/)(\.env($|\.)|data/|poppy-private-archive/|test-results/)' })
      if ($privateEntries.Count) { throw "Private files entered $($archive.Name). Deployment stopped." }
    } finally { $zip.Dispose() }
  }
  Write-Host 'Clean Poppy bundles verified. Publishing to the Poppy-only site.'
  npx --yes netlify-cli deploy --prod --no-build --skip-functions-cache --site $SiteId
  if ($LASTEXITCODE -ne 0) { throw 'Poppy deployment failed.' }
} finally {
  Pop-Location
  Write-Host "Build staging folder: $stage"
}
