"""Approve Android's installer dialog, then verify the installed production version."""
import json
import re
import subprocess
import time
import urllib.request
import xml.etree.ElementTree as ET

def adb(*args):
    return subprocess.check_output(["adb", *args], text=True)

with urllib.request.urlopen("https://poppy-property-ops.vercel.app/android/latest.json", timeout=20) as response:
    target = int(json.load(response)["versionCode"])
assert target > 3
for _ in range(45):
    package = adb("shell", "dumpsys", "package", "app.poppy.ops")
    if re.search(rf"versionCode={target}\b", package):
        print(f"Verified installed update from 3 to {target}")
        break
    adb("shell", "uiautomator", "dump", "/sdcard/poppy.xml")
    tree = ET.fromstring(adb("shell", "cat", "/sdcard/poppy.xml"))
    for node in tree.iter("node"):
        if node.get("package") in ("com.android.packageinstaller", "com.google.android.packageinstaller", "com.google.android.permissioncontroller", "com.android.permissioncontroller") and node.get("text", "").lower() in ("update", "install"):
            left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
            adb("shell", "input", "tap", str((left+right)//2), str((top+bottom)//2))
            break
    time.sleep(2)
else:
    raise SystemExit("Android did not install the published version")
