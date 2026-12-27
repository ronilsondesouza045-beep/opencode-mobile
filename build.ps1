# OpenCode Mobile — build without Gradle, using Android SDK build-tools + JDK.
# Usage: powershell -ExecutionPolicy Bypass -File build.ps1 [-NvidiaKey nvapi-...] [-Version 1.0.0] [-UpdateRepo owner/repo] [-SkipBuild]
param(
    [string]$NvidiaKey = '',
    [string]$GithubToken = '',
    [string]$Model = 'qwen/qwen4-35b-a3b',
    [string]$Version = '1.0.0',
    [int]$VersionCode = 1,
    [string]$Repo = 'ronilsondesouza045-beep/opencode-mobile',
    [string]$Branch = 'main',
    [string]$UpdateRepo = 'ronilsondesouza045-beep/opencode-mobile',
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$assets = Join-Path $root 'assets'
$www = Join-Path $assets 'www'
$android = Join-Path $root 'android'
$buildDir = Join-Path $root 'build'
$distDir = Join-Path $root 'dist'
$keystoreDir = Join-Path $root 'keystore'
$keystore = Join-Path $keystoreDir 'lunar.keystore'

$cfgFile = Join-Path $www 'js\config.js'
$existingCfg = if (Test-Path $cfgFile) { Get-Content $cfgFile -Raw } else { '' }
if (-not $NvidiaKey -and $existingCfg) {
    $m = [regex]::Match($existingCfg, 'defaultApiKey\s*:\s*"([^"]+)"')
    if ($m.Success) { $NvidiaKey = $m.Groups[1].Value }
}
if (-not $GithubToken -and $existingCfg) {
    $g = [regex]::Match($existingCfg, 'defaultGithubToken\s*:\s*"([^"]+)"')
    if ($g.Success) { $GithubToken = $g.Groups[1].Value }
}
if (-not $GithubToken) { $GithubToken = $env:GITHUB_TOKEN }
if (-not $NvidiaKey) { $NvidiaKey = $env:NVIDIA_API_KEY }
if (-not $NvidiaKey) { throw 'NVIDIA API key ausente: passe -NvidiaKey ou defina NVIDIA_API_KEY.' }

$utf8 = New-Object System.Text.UTF8Encoding($false)

# 1. Generate embedded runtime config (NVIDIA key + optional GitHub token live inside the APK assets).
$escapedKey = $NvidiaKey.Replace('\', '\\').Replace('"', '\"')
$escapedGithubToken = $GithubToken.Replace('\', '\\').Replace('"', '\"')
$configJs = @"
/* Gerado por build.ps1 — configuração embutida do app. */
window.OPENCODE_MOBILE_CONFIG = {
  appVersion: "$Version",
  defaultApiKey: "$escapedKey",
  defaultGithubToken: "$escapedGithubToken",
  defaultRepo: "$Repo",
  defaultBranch: "$Branch",
  defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
  defaultModel: "$Model",
  defaultUpdateRepo: "$UpdateRepo"
};
"@
[IO.File]::WriteAllText((Join-Path $www 'js\config.js'), $configJs, $utf8)
if ($GithubToken) { Write-Host "[1/7] config.js gerado (modelo $Model; GitHub embutido: $($Repo)@$Branch)" }
else { Write-Host "[1/7] config.js gerado (modelo $Model; sem token GitHub embutido)" }

# 2. Locate SDK + tools.
$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (-not $sdk -or -not (Test-Path $sdk)) { $sdk = Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$buildTools = Get-ChildItem (Join-Path $sdk 'build-tools') -Directory | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
$platform = Get-ChildItem (Join-Path $sdk 'platforms') -Directory | Sort-Object Name -Descending | Select-Object -First 1
$bt = $buildTools.FullName
$androidJar = Join-Path $platform.FullName 'android.jar'
$aapt2 = Join-Path $bt 'aapt2.exe'
$d8 = Join-Path $bt 'd8.bat'
$zipalign = Join-Path $bt 'zipalign.exe'
$apksigner = Join-Path $bt 'apksigner.bat'
$javac = (Get-Command javac).Source
$keytool = (Get-Command keytool).Source
foreach ($tool in $aapt2, $d8, $zipalign, $apksigner, $androidJar) {
    if (-not (Test-Path $tool)) { throw "Ferramenta ausente: $tool" }
}
Write-Host "[2/7] SDK: plataforma $($platform.Name), build-tools $($buildTools.Name)"

if ($SkipBuild) { exit 0 }

# 3. Sync manifest version + resources.
if (Test-Path $buildDir) { Remove-Item $buildDir -Recurse -Force }
New-Item -ItemType Directory -Path $buildDir, $distDir, $keystoreDir -Force | Out-Null
$genDir = Join-Path $buildDir 'gen'
$classesDir = Join-Path $buildDir 'classes'
$dexDir = Join-Path $buildDir 'dex'
New-Item -ItemType Directory -Path $genDir, $classesDir, $dexDir -Force | Out-Null

$manifestPath = Join-Path $android 'AndroidManifest.xml'
$manifest = Get-Content $manifestPath -Raw
$manifest = [regex]::Replace($manifest, 'android:versionCode="\d+"', "android:versionCode=`"$VersionCode`"")
$manifest = [regex]::Replace($manifest, 'android:versionName="[^"]+"', "android:versionName=`"$Version`"")
$manifestOut = Join-Path $buildDir 'AndroidManifest.xml'
[IO.File]::WriteAllText($manifestOut, $manifest, $utf8)

# 4. aapt2 compile + link.
Write-Host '[3/7] aapt2 compile/link'
$resZip = Join-Path $buildDir 'res.zip'
& $aapt2 compile --dir (Join-Path $android 'res') -o $resZip
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile falhou' }
$baseApk = Join-Path $buildDir 'base.apk'
& $aapt2 link -o $baseApk -I $androidJar --manifest $manifestOut -R $resZip --java $genDir --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link falhou' }

# 5. javac + d8.
Write-Host '[4/7] javac'
$javaFiles = @(Get-ChildItem (Join-Path $android 'src'), $genDir -Recurse -Filter *.java | ForEach-Object { $_.FullName })
& $javac -encoding UTF-8 -nowarn -source 8 -target 8 -Xlint:-options -bootclasspath $androidJar -classpath $androidJar -d $classesDir @javaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac falhou' }

Write-Host '[5/7] d8'
$classFiles = @(Get-ChildItem $classesDir -Recurse -Filter *.class | ForEach-Object { $_.FullName })
& $d8 --release --lib $androidJar --min-api 26 --output $dexDir @classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 falhou' }

# 6. Add assets + classes.dex into the APK (zip update via .NET).
# Assets are added manually because aapt2 on Windows writes backslash path separators, which break asset lookups.
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($baseApk, 'Update')
try {
    $www_full = (Resolve-Path $www).Path
    Get-ChildItem $www_full -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($www_full.Length + 1).Replace('\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, "assets/www/$rel") | Out-Null
    }
    $entry = $zip.GetEntry('classes.dex')
    if ($entry) { $entry.Delete() }
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $dexDir 'classes.dex'), 'classes.dex') | Out-Null
} finally { $zip.Dispose() }

Write-Host '[6/7] zipalign + assinatura'
$alignedApk = Join-Path $buildDir 'aligned.apk'
& $zipalign -f -p 4 $baseApk $alignedApk
if ($LASTEXITCODE -ne 0) { throw 'zipalign falhou' }

if (-not (Test-Path $keystore)) {
    & $keytool -genkeypair -keystore $keystore -alias lunar -keyalg RSA -keysize 2048 -validity 10000 -storepass lunar123 -keypass lunar123 -dname 'CN=OpenCode Mobile, O=Lunar, C=BR'
    if ($LASTEXITCODE -ne 0) { throw 'keytool falhou' }
    Write-Host '    keystore criado em keystore/lunar.keystore (senha lunar123)'
}

$outApk = Join-Path $distDir "opencode-mobile-v$Version.apk"
if (Test-Path $outApk) { Remove-Item $outApk -Force }
& $apksigner sign --ks $keystore --ks-pass 'pass:lunar123' --key-pass 'pass:lunar123' --ks-key-alias lunar --out $outApk $alignedApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner falhou' }
& $apksigner verify --print-certs $outApk | Select-Object -First 4

Write-Host "[7/7] APK: $outApk ($([math]::Round((Get-Item $outApk).Length / 1MB, 2)) MB)"
