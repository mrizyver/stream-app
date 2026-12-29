"""Silent PipeWire integration test. Requires WirePlumber 0.5 and pw-play."""
from array import array
from contextlib import ExitStack
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import wave

HELPER = Path(__file__).with_name("audio-capture").resolve()
RATE = 48000


def start(stack, args, **kwargs):
    child = subprocess.Popen(args, **kwargs)

    def stop():
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()

    stack.callback(stop)
    return child


def wait_for(predicate):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        result = predicate()
        if result:
            return result
        time.sleep(0.1)
    raise TimeoutError("PipeWire startup or stream transition timed out")


def play(stack, folder, frequency, label):
    path = folder / f"{frequency}.wav"
    samples = array("h", (int(5000 * math.sin(2 * math.pi * frequency * n / RATE))
                          for n in range(RATE)))
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, RATE, 0, "NONE", ""))
        stream.writeframes(samples.tobytes() * 60)
    return start(stack, ["pw-play", "--target", "roomtone-test",
                         f"--properties={{application.name={label}}}", path])


def amplitude(samples, frequency):
    period = RATE // math.gcd(RATE, frequency)
    groups = [sum(samples[i::period]) for i in range(period)]
    phase = 2 * math.pi * frequency / RATE
    x = sum(v * math.cos(phase * i) for i, v in enumerate(groups))
    y = sum(v * math.sin(phase * i) for i, v in enumerate(groups))
    return 4 * math.hypot(x, y) / len(samples)


def check(path, expected, optional=()):
    # Read a complete second from the most recent frames, independent of the writer.
    start = path.stat().st_size
    wait_for(lambda: path.stat().st_size >= start + RATE * 8)
    with path.open("rb") as stream:
        stream.seek(start)
        pcm = array("f", stream.read(RATE * 8))
    for channel in (0, 1):
        # A Hann window limits false positives from a player joining mid-buffer.
        samples = [value * (0.5 - 0.5 * math.cos(2 * math.pi * n / RATE))
                   for n, value in enumerate(pcm[channel::2])]
        levels = {hz: amplitude(samples, hz) for hz in (440, 660, 1100)}
        print("Channel", channel, levels)
        if any(levels[hz] < 0.04 for hz in expected):
            raise RuntimeError("Missing selected playback")
        if any(levels[hz] >= levels[440] * 0.001 for hz in levels if hz not in expected + optional):
            raise RuntimeError("Unselected audio exceeds the -60 dB threshold")


def active_taps():
    # PipeWire's short port names vary across releases. Inspect the active
    # graph by node identity instead of matching the output of pw-link.
    graph = json.loads(subprocess.check_output(["pw-dump"]))
    nodes = [entry["info"] for entry in graph if entry["type"] == "PipeWire:Interface:Node"]
    return sum(node["props"].get("node.name") == "desktop-call-capture" and
               node["state"] == "running" for node in nodes)


def run():
    with ExitStack() as stack:
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        # Isolate all sockets and disable hardware discovery. No physical sink is available.
        os.environ.update(XDG_RUNTIME_DIR=str(folder), PIPEWIRE_RUNTIME_DIR=str(folder),
                          PIPEWIRE_REMOTE="pipewire-0", XDG_STATE_HOME=str(folder),
                          XDG_CONFIG_HOME=str(folder))
        start(stack, ["pipewire"])
        wait_for(lambda: (folder / "pipewire-0").is_socket())
        start(stack, ["wireplumber", "--profile", "policy"])
        wait_for(lambda: b"default" in subprocess.check_output(["pw-cli", "ls", "Metadata"]))
        subprocess.run(["pw-cli", "create-node", "adapter",
                        "{ factory.name=support.null-audio-sink node.name=roomtone-test "
                        "object.linger=true media.class=Audio/Sink audio.position=[ FL FR ] }"], check=True)
        wait_for(lambda: b"roomtone-test" in subprocess.check_output(["pw-cli", "ls", "Node"]))
        call = play(stack, folder, 1100, "Call")
        player = play(stack, folder, 440, "Player")

        def find_player():
            return next((row["id"] for row in json.loads(subprocess.check_output([HELPER, "list"]))
                         if row["label"] == "Player"), None)

        serial = wait_for(find_player)
        wait_for(lambda: subprocess.check_output(["pw-link", "-l"]).count(b"roomtone-test") >= 2)
        for target in (serial, "system"):
            path = folder / f"{target}.pcm"
            with path.open("wb") as stream:
                capture = start(stack, [HELPER, "capture", target, str(call.pid)], stdout=stream)
            # The system tap emits silence before WirePlumber links the player.
            try:
                wait_for(lambda: active_taps() == 1)
            except TimeoutError:
                print("Capture status", capture.poll(), "player", player.poll(), "call", call.poll())
                print(subprocess.check_output(["pw-link", "-l"], text=True))
                raise
            wait_for(lambda: path.stat().st_size >= RATE * 2)
            check(path, (440,))
            if target == "system":
                play(stack, folder, 660, "Second")
                wait_for(lambda: active_taps() == 2)
                check(path, (440,), (660,))
                check(path, (440, 660))
                capture.terminate()
            else:
                player.terminate()
            capture.wait(timeout=3)
            if target == serial:
                player.wait(timeout=3)
            if capture.returncode:
                raise RuntimeError("Capture failed to exit cleanly")
            wait_for(lambda: b"desktop-call-capture" not in subprocess.check_output(["pw-link", "-l"]))
            if target == serial:
                player = play(stack, folder, 440, "Player")
                wait_for(find_player)
        stale = subprocess.run([HELPER, "capture", serial, str(call.pid)],
                               stdout=subprocess.PIPE, timeout=3)
        if stale.returncode == 0 or stale.stdout:
            raise RuntimeError("A removed playback node incorrectly fell back to another source")


if __name__ == "__main__":
    if sys.platform != "linux" or sys.byteorder != "little":
        raise SystemExit("Requires little-endian Linux")
    run()
