param([string]$SigningDirectory = (Join-Path $env:LOCALAPPDATA 'MiningQwQMusicHarmonyOS\signing\apptest'))

$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot -Parent
$sdk = [Environment]::GetEnvironmentVariable('DEVECO_SDK_HOME', 'User')
if ($env:DEVECO_SDK_HOME) { $sdk = $env:DEVECO_SDK_HOME }
$signer = Join-Path $sdk 'default\openharmony\toolchains\lib\hap-sign-tool.jar'
$hvigor = Join-Path (Split-Path $sdk -Parent) 'bin\hvigorw.bat'
$secure = ConvertTo-SecureString (Get-Content -Raw (Join-Path $SigningDirectory 'keystore.dpapi')).Trim()
$credential = [pscredential]::new('echo-upload', $secure)
$profilePath = Join-Path $SigningDirectory 'release.p7b'
Push-Location $project
try {
    & node (Join-Path $project 'offline/build.cjs')
    if ($LASTEXITCODE) { throw 'Local frontend build failed' }
    & $hvigor assembleApp --mode project -p product=default -p buildMode=release --no-daemon
    if ($LASTEXITCODE) { throw 'Release build failed' }
    $app = (Get-Content -Raw AppScope/app.json5 | ConvertFrom-Json).app
    $output = New-Item -ItemType Directory -Force -Path dist
    foreach ($ext in 'hap', 'app') {
        $build = if ($ext -eq 'hap') { 'entry/build/default/outputs/default' } else { 'build/outputs/default' }
        $inputFile = @(Get-ChildItem -Path $build -Filter "*-unsigned.$ext")
        if ($inputFile.Count -ne 1) { throw "Expected one unsigned $ext in $build" }
        $package = Join-Path $output.FullName "MiningQwQMusic-HarmonyOS-$($app.versionName)-AppTest.$ext"
        $password = $credential.GetNetworkCredential().Password
        & java -jar $signer sign-app -mode localSign -keyAlias echo-upload -keystoreFile (Join-Path $SigningDirectory 'upload.p12') -keystorePwd $password -keyPwd $password -signAlg SHA256withECDSA -profileFile $profilePath -appCertFile (Join-Path $SigningDirectory 'release.cer') -inFile $inputFile[0].FullName -outFile $package -compatibleVersion 12
        if ($LASTEXITCODE) { throw "Signing failed for $ext" }
        $verified = Join-Path $SigningDirectory "verified-$ext.p7b"
        & java -jar $signer verify-app -inFile $package -outCertChain (Join-Path $SigningDirectory "verified-$ext.cer") -outProfile $verified
        if ($LASTEXITCODE -or (Get-FileHash $profilePath).Hash -ne (Get-FileHash $verified).Hash) { throw "Verification failed for $ext" }
        Write-Output $package
    }
} finally { Pop-Location }
