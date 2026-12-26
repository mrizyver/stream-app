"""Exercise per-app and system taps on the BlackHole 2ch virtual device only."""
from array import array
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from math import cos, gcd, isfinite, pi, sin
from pathlib import Path
from threading import Event
import json
import selectors
import shutil
import subprocess
import sys
import tempfile
import time

HELPER = Path(__file__).with_name("audio-capture")
PLAYER = Path(__file__).with_name("virtual-player")
TEST_CAPTURE = Path(__file__).with_name("test-capture")
RATE = 48000


def build_player():
    swift = ["swiftc", "-O", "-module-cache-path", PLAYER.with_name(".module-cache")]
    subprocess.run([*swift,
                    PLAYER.with_name("VirtualPlayer.swift"), "-o", PLAYER], check=True)
    subprocess.run([*swift, "-D", "ROOMTONE_TEST",
                    "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist", "-Xlinker", PLAYER.with_name("Info.plist"),
                    PLAYER.with_name("AudioCapture.swift"), "-o", TEST_CAPTURE], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", TEST_CAPTURE], check=True)


def amplitude(samples, frequency):
    period = RATE // gcd(RATE, frequency)
    sums = [sum(samples[i::period]) for i in range(period)]
    real = sum(x * cos(2 * pi * i * frequency / RATE) for i, x in enumerate(sums))
    imag = sum(x * sin(2 * pi * i * frequency / RATE) for i, x in enumerate(sums))
    return 2 * abs(complex(real, imag)) / len(samples)


def start(stack, args, **kwargs):
    child = subprocess.Popen(args, **kwargs)
    def stop():
        if child.stdin:
            child.stdin.close()
        if child.poll() is None:
            if not child.stdin:
                child.terminate()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
    stack.callback(stop)
    return child


def read_second(stream, frames=RATE):
    data = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(stream, selectors.EVENT_READ)
        deadline = time.monotonic() + 5
        while len(data) < frames * 8:
            if not selector.select(max(0, deadline - time.monotonic())):
                raise TimeoutError("Capture did not supply a second of audio")
            packet = stream.read1(frames * 8 - len(data))
            if not packet:
                raise RuntimeError("Capture stopped early")
            data.extend(packet)
    return array("f", data)


def play(stack, frequency, executable=PLAYER):
    child = start(stack, [executable, str(frequency)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    if child.stdout.readline().strip() != b"BlackHole 2ch":
        raise RuntimeError("Virtual player unavailable")
    return child


def verify_detached_helper():
    # Siblings share the outer bundle but the helper has no call-root ancestor.
    # The restricted tap sees only these virtual players.
    with ExitStack() as stack:
        contents = Path(stack.enter_context(tempfile.TemporaryDirectory())) / "Electron.app/Contents"
        main = contents / "MacOS/Electron"
        helper = contents / "Frameworks/Electron Helper.app/Contents/MacOS/Helper"
        for binary in (main, helper):
            binary.parent.mkdir(parents=True)
            shutil.copy2(PLAYER, binary)
        root = play(stack, 600, main)
        detached = play(stack, 1000, helper)
        result = subprocess.run([TEST_CAPTURE, "capture", str(detached.pid), str(root.pid), str(detached.pid)],
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=4)
        if result.returncode != 1 or b"No eligible audio process" not in result.stderr:
            raise RuntimeError("Detached call helper was eligible for app capture")
        capture = start(stack, [TEST_CAPTURE, "capture", "system", str(root.pid), str(detached.pid)],
                        stdout=subprocess.PIPE)
        if any(read_second(capture.stdout, RATE // 2)):
            raise RuntimeError("Detached call helper was eligible for system capture")
        print("Detached call helper excluded from app and system taps", flush=True)


def player_parent(stack, frequency):
    return start(stack, [sys.executable, "-c", """
import subprocess, sys
for line in sys.stdin:
    with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        if proc.stdout.readline().strip() != b"BlackHole 2ch":
            raise RuntimeError("Virtual player unavailable")
        print(proc.pid, flush=True)
        sys.stdin.readline()
        proc.stdin.close()
""", PLAYER, str(frequency)], stdin=subprocess.PIPE, stdout=subprocess.PIPE)


def verify_idle_start():
    # Keep a call-return tone active before the first eligible player starts.
    with ExitStack() as stack:
        root = play(stack, 1000)
        parent = player_parent(stack, 600)
        capture = start(stack, [TEST_CAPTURE, "capture", "system", str(root.pid), str(parent.pid)],
                        stdout=subprocess.PIPE)
        if any(read_second(capture.stdout, RATE // 2)):
            raise RuntimeError("Call return leaked during silent startup")
        parent.stdin.write(b"start\n")
        parent.stdin.flush()
        if not parent.stdout.readline().strip().isdigit():
            raise RuntimeError("Virtual player unavailable")
        read_second(capture.stdout)
        samples = read_second(capture.stdout)
        for channel in (0, 1):
            signal = amplitude(samples[channel::2], 600)
            leakage = amplitude(samples[channel::2], 1000)
            if not (signal >= 0.01 and leakage < signal * 0.001):
                raise RuntimeError("Missing signal or call leakage after silent startup")
        print("System capture started silent and followed the first eligible player", flush=True)


def system_measurement(stream, seconds, reference=600, returned=1000, done=None):
    """Keep only tone magnitudes. Reject contamination even if it is outside the return band."""
    windows = gcd(100, gcd(reference, returned))
    frames = RATE // windows
    largest = [0.0, 0.0]
    window = 0
    while window < seconds * windows or (done is not None and not done.is_set()):
        pcm = read_second(stream, frames)
        for channel in (0, 1):
            samples = pcm[channel::2]
            signal = amplitude(samples, reference)
            leakage = amplitude(samples, returned)
            if not (0.11 < signal < 0.13) or not isfinite(leakage):
                raise RuntimeError(f"Unstable reference in window {window}, channel {channel}: "
                                   f"reference {signal:.6g}, return {leakage:.6g}")
            # The known reference spans an integer number of periods per window. Subtract
            # its energy to catch additional playback without inspecting its content.
            energy = sum(x * x for x in samples) / frames
            residual = max(0, 2 * energy - signal * signal) ** 0.5
            if residual >= signal * 0.001:
                raise RuntimeError(f"Uncontrolled signal in window {window}, channel {channel}: "
                                   f"return/reference {leakage / signal:.6g}, residual/reference {residual / signal:.6g}")
            largest[channel] = max(largest[channel], leakage / signal)
        window += 1
    print("System windows measured", window, flush=True)
    return largest


def verify_restarts(stream, app, root):
    # Establish a clean floor before creating the first return process.
    # A failure here cannot be attributed to the call.
    print("Checking unrestricted reference without a return process", flush=True)
    system_measurement(stream, 2)
    done = Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        measurement = pool.submit(system_measurement, stream, 1, done=done)
        try:
            for attempt in range(3):
                root.stdin.write(b"start\n")
                root.stdin.flush()
                returned = root.stdout.readline().strip()
                if not returned.isdigit():
                    raise RuntimeError("Return player unavailable")
                with ExitStack() as controls:
                    control = start(controls, [HELPER, "capture", returned, str(app.pid)], stdout=subprocess.PIPE)
                    read_second(control.stdout, RATE // 4)
                    sample = read_second(control.stdout, RATE // 2)
                    levels = [amplitude(sample[channel::2], 1000) for channel in (0, 1)]
                    print("Return control", attempt, levels, flush=True)
                    if not all(0.11 < value < 0.13 for value in levels):
                        raise RuntimeError("Return tone is absent from the positive control")
                root.stdin.write(b"stop\n")
                root.stdin.flush()
                time.sleep(0.4)
                if measurement.done():
                    measurement.result()
        finally:
            done.set()
        print("Unrestricted system peak return/reference", measurement.result(), flush=True)


def verify_selected(stream, target, root):
    reference = read_second(stream)
    if min(amplitude(reference[channel::2], 600) for channel in (0, 1)) < 0.01:
        raise RuntimeError("Missing signal on virtual device")
    for attempt in range(3):
        root.stdin.write(b"start\n")
        root.stdin.flush()
        if not root.stdout.readline().strip().isdigit():
            raise RuntimeError("Return player unavailable")
        data = read_second(stream)
        root.stdin.write(b"stop\n")
        root.stdin.flush()
        for channel in (0, 1):
            samples = data[channel::2]
            signal, leakage = amplitude(samples, 600), amplitude(samples, 1000)
            print(target, attempt, channel, "signal", signal, "call", leakage, flush=True)
            if not (signal >= 0.01 and leakage < signal * 0.001):
                raise RuntimeError("Signal missing or leakage exceeds -60 dB")


def run(app_only, unrestricted):
    if not app_only:
        verify_detached_helper()
        verify_idle_start()
    if unrestricted and json.loads(subprocess.check_output([HELPER, "list"])):
        print("Other output streams active. Checking for contamination in every 10 ms window.", flush=True)
    with ExitStack() as stack:
        app = play(stack, 600)
        root = player_parent(stack, 1000)
        time.sleep(0.7)
        targets = [str(app.pid)] if app_only else [str(app.pid), "system"]
        for target in targets:
            with ExitStack() as capture_stack:
                command = [HELPER, "capture", target, str(root.pid)]
                if target == "system" and not unrestricted:
                    command = [TEST_CAPTURE, *command[1:], str(app.pid)]
                capture = start(capture_stack, command, stdout=subprocess.PIPE)
                # Verify a steady reference before introducing a return process.
                if target == "system" and unrestricted:
                    # Let the aggregate device settle before the reference check,
                    # before any call-return process is started.
                    for _ in range(100):
                        read_second(capture.stdout, RATE // 100)
                    verify_restarts(capture.stdout, app, root)
                else:
                    verify_selected(capture.stdout, target, root)
                capture.terminate()
                if capture.wait(timeout=3):
                    raise RuntimeError("Capture failed to exit cleanly")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app-only", action="store_true")
    parser.add_argument("--build", action="store_true", help="Only compile the test binaries")
    parser.add_argument("--unrestricted", action="store_true", help="Use the production system tap and check for contamination")
    options = parser.parse_args()
    build_player()
    if not options.build:
        run(options.app_only, options.unrestricted)
