set -euo pipefail
adb shell input keyevent 82
adb install tests/android/update-baseline.apk
adb shell appops set app.poppy.ops REQUEST_INSTALL_PACKAGES allow
adb shell am start -W -n app.poppy.ops/.Home
python3 tests/android/verify-update.py
