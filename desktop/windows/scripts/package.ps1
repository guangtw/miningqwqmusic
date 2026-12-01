param([string]$Version = '1.0.0', [switch]$SkipBuild, [string]$SourceCommit = '', [switch]$VerifyWebView)
$ErrorActionPreference = 'Stop'
if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package version.' }
$workspace = Split-Path -Parent $PSScriptRoot
if (!$SkipBuild) {
    & (Join-Path $PSScriptRoot 'build.ps1')
    & dotnet run --project (Join-Path $workspace 'tests\Offline.Tests\Offline.Tests.csproj') -c Release
    if ($LASTEXITCODE -ne 0) { throw 'Offline protocol/storage checks failed.' }
    & dotnet run --project (Join-Path $workspace 'tests\Offline.Windows.Tests\Offline.Windows.Tests.csproj') -c Release
    if ($LASTEXITCODE -eq 77) { Write-Warning 'Windows media probe skipped: required OS media components unavailable.' }
    elseif ($LASTEXITCODE -ne 0) { throw 'Windows audio duration check failed.' }
    if ($VerifyWebView -or $env:GITHUB_ACTIONS -eq 'true') {
        & dotnet run --project (Join-Path $workspace 'tests\Offline.WebView2.Tests\Offline.WebView2.Tests.csproj') -c Release
        if ($LASTEXITCODE -eq 77) { Write-Warning 'Windows WebView2 smoke skipped: see runtime availability above.' }
        elseif ($LASTEXITCODE -ne 0) { throw 'Windows WebView2 offline playback check failed.' }
    }
}
$published = Join-Path $workspace 'artifacts\MiningQwQMusic-win-x64'
foreach ($name in 'offline-bridge.js','offline-shell.html','offline-shell.js','tokens.css','app.css','motion.css','refresh.css') {
    if (!(Test-Path -LiteralPath (Join-Path $published "Assets\$name") -PathType Leaf)) { throw "Offline package asset missing: $name" }
}
$release = Join-Path $workspace 'artifacts\release'
New-Item -ItemType Directory -Path $release -Force | Out-Null
$staging = Join-Path $workspace ('artifacts\package-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
$portable = Join-Path $staging 'MiningQwQMusic'
New-Item -ItemType Directory -Path $portable | Out-Null
Copy-Item -Path (Join-Path $published '*') -Destination $portable -Recurse
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Destination (Join-Path $portable 'Install.ps1')
New-Item -ItemType Directory -Path (Join-Path $portable 'notices') -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $workspace 'packaging\languages\LICENSE') -Destination (Join-Path $portable 'notices\InstallerTranslation-LICENSE.txt')
@"
Mining唱片行 $Version · Windows x64

直接运行 MiningQwQMusic.exe。请保留完整目录。
也可以安装同一 Release 中的 Setup.exe。
默认关闭到系统托盘；关闭行为和其他选项位于原有设置页。
需要系统安装 WebView2 Runtime。联网可访问音乐服务，已校验并保存在本机的歌曲可在断网时播放。
项目主页：https://github.com/guangtw/miningqwqmusic
源码提交：$SourceCommit
"@ | Set-Content -LiteralPath (Join-Path $portable '使用说明.txt') -Encoding utf8
$zip = Join-Path $release "MiningQwQMusic-Windows-$Version-x64-Portable.zip"
Compress-Archive -LiteralPath $portable -DestinationPath $zip -CompressionLevel Optimal -Force
$compiler = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$compiler) { throw 'Inno Setup 6 is required for the installer.' }
& $compiler /Q "/DAppVersion=$Version" "/DSourceDir=$published" "/DOutputDir=$release" (Join-Path $workspace 'packaging\MiningQwQMusic.iss')
if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }
$installer = Join-Path $release "MiningQwQMusic-Windows-$Version-x64-Setup.exe"
$hashes = foreach ($asset in @($zip,$installer)) { $hash=Get-FileHash -LiteralPath $asset -Algorithm SHA256; "$($hash.Hash.ToLowerInvariant())  $([IO.Path]::GetFileName($asset))" }
$hashes | Set-Content -LiteralPath (Join-Path $release 'SHA256SUMS.txt') -Encoding ascii
foreach ($line in $hashes) { Write-Host "SHA256 $line" }
foreach ($file in @($installer, (Join-Path $published 'MiningQwQMusic.exe'))) {
    $status = (Get-AuthenticodeSignature -LiteralPath $file).Status
    Write-Host "Authenticode $([IO.Path]::GetFileName($file)): $status"
}
Write-Host "Release assets: $release"
