"""Measure a virtual return tone under the call root against a separate virtual player."""
from contextlib import ExitStack
import json
import subprocess
import sys

from check_capture import HELPER, TEST_CAPTURE, amplitude, read_second, start, system_measurement


def check(root, player, returned, mode="restricted"):
    if mode not in ("restricted", "unrestricted"):
        raise ValueError("Invalid system test mode")
    apps = json.loads(subprocess.check_output([HELPER, "list"]))
    if not {player, returned}.issubset({app["id"] for app in apps}):
        raise RuntimeError("Both virtual players must be active")
    parent = subprocess.check_output(["ps", "-o", "ppid=", "-p", returned], text=True).strip()
    if parent != root:
        raise RuntimeError("The return player must be a direct child of the call root")
    # A missing tone cannot establish isolation. Read the child by itself first,
    # using the separate player as the excluded process.
    with ExitStack() as stack:
        control = start(stack, [HELPER, "capture", returned, player], stdout=subprocess.PIPE)
        # Allow Core Audio to attach the new tap before the positive control.
        read_second(control.stdout, 12000)
        reference = read_second(control.stdout)
        levels = [amplitude(reference[channel::2], 1100) for channel in (0, 1)]
        print("Return control", levels, flush=True)
        if not all(0.11 < level < 0.13 for level in levels):
            raise RuntimeError("No reference signal from the virtual return player")
    with ExitStack() as stack:
        command = [HELPER, "capture", "system", root] if mode == "unrestricted" else [
            TEST_CAPTURE, "capture", "system", root, player]
        capture = start(stack, command, stdout=subprocess.PIPE)
        if mode == "unrestricted":
            # Do not keep a second of the system mix in memory. The return
            # player is already active while the system tap is brought up.
            for _ in range(20):
                read_second(capture.stdout, 2400)
            ratios = system_measurement(capture.stdout, 2, reference=440, returned=1100)
            print("Unrestricted Electron system tap, peak return/reference", ratios)
        else:
            for _ in range(2):
                samples = read_second(capture.stdout)
                for channel in (0, 1):
                    signal = amplitude(samples[channel::2], 440)
                    leak = amplitude(samples[channel::2], 1100)
                    print("Channel", channel, "player", signal, "call return", leak)
                    if not (signal >= 0.01 and leak < signal * 0.001):
                        raise RuntimeError("Player missing or call leakage exceeds -60 dB")
        capture.terminate()
        if capture.wait(timeout=3):
            raise RuntimeError("Capture failed to exit cleanly")


if __name__ == "__main__":
    check(*sys.argv[1:])
