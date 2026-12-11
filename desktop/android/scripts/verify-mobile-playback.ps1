param([Parameter(Mandatory)][string[]]$Serial)
$ErrorActionPreference = 'Stop'
$adb = Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe'
$testClass = 'cn.miningqwq.music.ShellInstrumentedTest'
$testRunner = 'cn.miningqwq.music.queuevalidation.test/androidx.test.runner.AndroidJUnitRunner'
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    & .\gradlew.bat -PnativeQueueValidation assembleDebug assembleDebugAndroidTest
    if ($LASTEXITCODE) { throw 'Could not build the isolated playback test APKs.' }
    foreach ($device in $Serial) {
        if ((& $adb -s $device get-state) -ne 'device') { throw "Device unavailable: $device" }
        $model = & $adb -s $device shell getprop ro.product.model
        $api = & $adb -s $device shell getprop ro.build.version.sdk
        Write-Output "Testing $device ($model, API $api)"
        foreach ($apk in 'app/build/outputs/apk/debug/app-debug.apk', 'app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk') {
            & $adb -s $device install -r -t $apk
            if ($LASTEXITCODE) { throw "Could not install $apk on $device" }
        }
        foreach ($method in 'overlayPermissionReflectsSystemSettingsOnReturn', 'mixedPlaybackWithoutOverlayPermission', 'mixedPlaybackAndLyricWindowOverOtherApp') {
            $result = & $adb -s $device shell am instrument -w -e class "$testClass#$method" $testRunner
            $code = $LASTEXITCODE
            $result | Write-Output
            if ($code -ne 0 -or ($result -join "`n") -notmatch '(?m)^OK \(1 test\)\s*$') {
                throw "$method failed on $device"
            }
        }
    }
} finally { Pop-Location }
