"""Approve the Poppy and Android installer dialogs and confirm the resulting version."""

import argparse
import json
import re
import subprocess
import time
import urllib.request
import xml.etree.ElementTree as ET

PACKAGE = "app.poppy.ops"
INSTALLERS = {
    "com.android.packageinstaller",
    "com.google.android.packageinstaller",
    "com.google.android.permissioncontroller",
    "com.android.permissioncontroller",
}


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=15)


def version():
    info = adb("shell", "dumpsys", "package", PACKAGE)
    found = re.search(r"\bversionCode=(\d+)\b", info)
    return int(found[1]) if found else None


def approve_prompt():
    path = "/sdcard/poppy-update-qa.xml"
    try:
        adb("shell", "uiautomator", "dump", path)
        screen = ET.fromstring(adb("shell", "cat", path))
    except (subprocess.SubprocessError, ET.ParseError):
        return None

    for node in screen.iter("node"):
        text = node.get("text", "").lower()
        package = node.get("package")
        is_poppy = package == PACKAGE and text == "install update"
        is_android = package in INSTALLERS and text in {"update", "install"}
        if is_poppy or is_android:
            left, top, right, bottom = map(int, re.findall(r"\d+", node["bounds"]))
            adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
            return "poppy" if is_poppy else "android"
    return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--origin", default="https://poppy-property-ops.vercel.app")
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()

    with urllib.request.urlopen(args.origin.rstrip("/") + "/android/worker/update.json", timeout=20) as response:
        target = int(json.load(response)["versionCode"])
    before = version()
    if before is None or before >= target:
        raise SystemExit(f"Install a Worker baseline older than {target}. Found {before}.")

    adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.Home")
    approvals = set()
    deadline = time.monotonic() + args.timeout
    while time.monotonic() < deadline:
        installed = version()
        if installed == target:
            if approvals != {"poppy", "android"}:
                raise SystemExit(f"Version {target} appeared without both updater approvals. Saw {sorted(approvals)}.")
            print(f"Poppy downloaded the update from {before} to {target}. Android installed it after approval.")
            return
        prompt = approve_prompt()
        if prompt:
            approvals.add(prompt)
        time.sleep(1)

    raise SystemExit(f"Android stayed on version {version()}. Expected {target}. Observed prompts {sorted(approvals)}.")


if __name__ == "__main__":
    main()
