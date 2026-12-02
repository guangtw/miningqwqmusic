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
$stage = [IO.Directory]::CreateTempSubdirectory('EchoAppTest-')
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
        $toSign = $inputFile[0].FullName
        if ($ext -eq 'app') {
            # assembleApp embeds the unsigned entry. Keep its declared package name and metadata.
            $toSign = Join-Path $stage.FullName 'upload.app'
            Copy-Item -LiteralPath $inputFile[0].FullName -Destination $toSign
            $archive = [IO.Compression.ZipFile]::Open($toSign, 'Update')
            try {
                $entries = @($archive.Entries | Where-Object FullName -Like '*.hap')
                if ($entries.Count -ne 1) { throw 'Expected one entry HAP in AppTest' }
                $entryName = $entries[0].FullName
                $entries[0].Delete()
                [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $signedHap, $entryName) | Out-Null
            } finally { $archive.Dispose() }
        }
        $password = $credential.GetNetworkCredential().Password
        & java -jar $signer sign-app -mode localSign -keyAlias echo-upload -keystoreFile (Join-Path $SigningDirectory 'upload.p12') -keystorePwd $password -keyPwd $password -signAlg SHA256withECDSA -profileFile $profilePath -appCertFile (Join-Path $SigningDirectory 'release.cer') -inFile $toSign -outFile $package -compatibleVersion 12
        if ($LASTEXITCODE) { throw "Signing failed for $ext" }
        $verified = Join-Path $SigningDirectory "verified-$ext.p7b"
        & java -jar $signer verify-app -inFile $package -outCertChain (Join-Path $SigningDirectory "verified-$ext.cer") -outProfile $verified
        if ($LASTEXITCODE -or (Get-FileHash $profilePath).Hash -ne (Get-FileHash $verified).Hash) { throw "Verification failed for $ext" }
        if ($ext -eq 'hap') { $signedHap = $package } else {
            $archive = [IO.Compression.ZipFile]::OpenRead($package)
            try {
                $embedded = $archive.GetEntry($entryName).Open()
                try { $innerHash = (Get-FileHash -InputStream $embedded).Hash } finally { $embedded.Dispose() }
                if ($innerHash -ne (Get-FileHash $signedHap).Hash) { throw 'Embedded HAP signature mismatch' }
            } finally { $archive.Dispose() }
        }
        Write-Output $package
    }
} finally {
    Pop-Location
    if (Test-Path -LiteralPath (Join-Path $stage.FullName 'upload.app')) {
        Remove-Item -LiteralPath (Join-Path $stage.FullName 'upload.app')
    }
    $stage.Delete()
}
