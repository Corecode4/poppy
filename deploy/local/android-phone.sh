#!/usr/bin/env bash
# A phone for the demo: an Android emulator whose Chrome reaches the laptop's stack on localhost.
#
#   deploy/local/android-phone.sh setup   download the system image (~1.5 GB, once) and create the AVD
#   deploy/local/android-phone.sh start   boot it, forward ports, open the guest app (optional: a link)
#
# adb reverse maps the phone's localhost:3100/8000 to the laptop, so the page is a secure context
# (microphone and Web Push work) without HTTPS. The Google Play image is needed for Chrome and push.
set -euo pipefail
SDK=${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}
AVD=${AVD:-poppy_phone}
IMAGE=${IMAGE:-"system-images;android-35;google_apis_playstore;x86_64"}
POPPY_PORT=${POPPY_PORT:-3100}
BRAIN_PORT=${BRAIN_PORT:-8000}
export PATH="$SDK/cmdline-tools/latest/bin:$SDK/emulator:$SDK/platform-tools:$PATH"

case "${1:-}" in
  setup)
    yes | sdkmanager --licenses >/dev/null || true
    sdkmanager "platform-tools" "emulator" "$IMAGE"
    if ! emulator -list-avds | grep -qx "$AVD"; then
      echo no | avdmanager create avd -n "$AVD" -k "$IMAGE" -d pixel_7
    fi
    echo "created $AVD; run: make phone"
    ;;
  start)
    emulator -list-avds | grep -qx "$AVD" || { echo "no $AVD yet: run make phone-setup"; exit 1; }
    if ! adb devices | grep -q "^emulator-"; then
      # 2 GB is enough for Chrome; GPU on the host keeps it smooth
      nohup emulator -avd "$AVD" -memory 2048 -gpu host -no-snapshot-save -no-boot-anim >/tmp/poppy-emulator.log 2>&1 &
      echo "booting $AVD (log: /tmp/poppy-emulator.log)…"
    fi
    adb wait-for-device
    until [ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 2; done
    adb reverse tcp:"$POPPY_PORT" tcp:"$POPPY_PORT"
    adb reverse tcp:"$BRAIN_PORT" tcp:"$BRAIN_PORT"
    url=${2:-"http://localhost:$POPPY_PORT/poppy-guest.html"}
    adb shell am start -a android.intent.action.VIEW -d "'$url'" com.android.chrome >/dev/null
    echo "phone ready: localhost:$POPPY_PORT and :$BRAIN_PORT forwarded, guest app opened"
    ;;
  open)
    adb shell am start -a android.intent.action.VIEW -d "'${2:?url}'" com.android.chrome >/dev/null
    ;;
  *) echo "usage: $0 setup|start [url]|open url"; exit 2 ;;
esac
