#!/usr/bin/env bash
set -euo pipefail

baseline="${1:-public/android/releases/poppy-1.0.26.apk}"
adb shell input keyevent 82
adb install "$baseline"
adb shell appops set app.poppy.ops REQUEST_INSTALL_PACKAGES allow
python3 tests/android/verify-update.py
