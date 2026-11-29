set -euo pipefail
sdk="$ANDROID_HOME"
export PATH="$sdk/platform-tools:$sdk/emulator:$sdk/cmdline-tools/latest/bin:$PATH"
sudo chmod 666 /dev/kvm
sdkmanager --install "emulator" "system-images;android-35;google_apis;x86_64" >/dev/null
echo no | avdmanager create avd -n poppy -k "system-images;android-35;google_apis;x86_64" --force >/dev/null
emulator -avd poppy -no-window -noaudio -no-boot-anim -no-snapshot -gpu swiftshader_indirect >"$RUNNER_TEMP/emulator.log" 2>&1 &
trap 'adb emu kill >/dev/null 2>&1 || true' EXIT
timeout 240 adb wait-for-device
timeout 240 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 3; done'
adb shell input keyevent 82
adb install tests/android/update-baseline.apk
adb shell appops set app.poppy.ops REQUEST_INSTALL_PACKAGES allow
adb shell am start -W -n app.poppy.ops/.Home
python3 tests/android/verify-update.py
