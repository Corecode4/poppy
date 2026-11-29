param(
  [Parameter(Mandatory)][int]$Version,
  [Parameter(Mandatory)][string]$Origin,
  [Parameter(Mandatory)][string]$Gradle,
  [string]$OutputDirectory,
  [string]$UpdateDirectory
)
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot
$private = Join-Path $env:LOCALAPPDATA 'PoppyPrivate'
$env:POPPY_KEYSTORE = Join-Path $private 'poppy-release.jks'
$protected = Get-Content (Join-Path $private 'android-signing.dpapi') | ConvertTo-SecureString
$env:POPPY_SIGN_PASSWORD = [Net.NetworkCredential]::new('', $protected).Password
try {
  & $Gradle -p "$project/android" assembleRelease "-PpoppyVersion=$Version" "-PpoppyOrigin=$Origin"
  if ($LASTEXITCODE) { throw 'Android build failed' }
  $apk = Join-Path $project 'android/build/outputs/apk/release/PoppyAndroid-release.apk'
  $buildTools = Get-ChildItem "$env:ANDROID_HOME/build-tools" -Directory | Sort-Object Name -Descending | Select-Object -First 1
  $cert = & "$($buildTools.FullName)/apksigner.bat" verify --print-certs $apk
  if ($LASTEXITCODE) { throw 'APK signature verification failed' }
  $fingerprint = [regex]::Match(($cert -join "`n"), 'certificate SHA-256 digest: ([0-9a-fA-F]{64})').Groups[1].Value
  if (!$fingerprint) { throw 'Missing signing fingerprint' }
  if (!$OutputDirectory) { $OutputDirectory = Join-Path $private 'releases' }
  New-Item -ItemType Directory -Force $OutputDirectory | Out-Null
  $destination = Join-Path $OutputDirectory "Poppy-1.0.$Version.apk"
  Copy-Item -LiteralPath $apk -Destination $destination -Force
  if ($UpdateDirectory) {
    $releases = Join-Path $UpdateDirectory 'releases'
    New-Item -ItemType Directory -Force $releases | Out-Null
    $releasePath = Join-Path $releases "poppy-1.0.$Version.apk"
    $digest = (Get-FileHash $apk).Hash.ToLowerInvariant()
    if ((Test-Path $releasePath) -and (Get-FileHash $releasePath).Hash -ine $digest) {
      throw 'This version has already been staged. Use a higher version code.'
    }
    if (!(Test-Path $releasePath)) { Copy-Item -LiteralPath $apk -Destination $releasePath }
    @{ versionCode = $Version; sha256 = $digest } | ConvertTo-Json | Set-Content (Join-Path $UpdateDirectory 'update.json')
  }
  Write-Output $destination
} finally { Remove-Item Env:POPPY_SIGN_PASSWORD }
