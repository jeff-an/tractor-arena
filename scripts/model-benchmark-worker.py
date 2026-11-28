#!/usr/bin/env python3
"""Run one scheduled campaign against a durable spend reservation."""
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import uuid

directory = Path(os.environ["ARENA_BENCHMARK_STATE"]).resolve()
publisher = shlex.split(os.environ["ARENA_BENCHMARK_PUBLISH_COMMAND"])
budget = int(os.environ.get("ARENA_BENCHMARK_BACKGROUND_BUDGET", "350"))
reservation = int(os.environ.get("ARENA_BENCHMARK_BATCH_RESERVATION", "50"))
if not publisher or not 0 < reservation <= budget <= 350:
    raise SystemExit("Invalid benchmark budget or publisher command.")
os.umask(0o077)
directory.mkdir(parents=True, exist_ok=True, mode=0o700)

with (directory / "worker.lock").open("a") as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("A model benchmark worker is already running.")

    # Retry an interrupted publication before paying for another campaign.
    for campaign in sorted(directory.glob("campaign-*")):
        results = campaign / "results.json"
        marker = campaign / "published"
        if results.is_file() and not marker.exists():
            subprocess.run([*publisher, str(results)], check=True)
            marker.touch(mode=0o600)

    spent = sum(json.loads(path.read_text())["reservedDollars"]
                for path in directory.glob("campaign-*/reservation.json"))
    if spent + reservation > budget:
        print("Background benchmark budget exhausted. Reserved $%d of $%d." % (spent, budget))
        raise SystemExit(0)

    campaign = directory / ("campaign-" + uuid.uuid4().hex)
    campaign.mkdir(mode=0o700)
    with (campaign / "reservation.json").open("x") as file:
        json.dump({"reservedDollars": reservation}, file)
        file.flush()
        os.fsync(file.fileno())
    for parent in (campaign, directory):
        fd = os.open(parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    print("Reserved $%d for a fresh balanced campaign. Total reserved $%d." %
          (reservation, spent + reservation), flush=True)
    results = campaign / "results.json"
    environment = dict(os.environ, ARENA_BENCHMARK_COST_LIMIT=str(reservation),
                       ARENA_BENCHMARK_CONCURRENCY=os.environ.get("ARENA_BENCHMARK_CONCURRENCY", "16"))
    command = ["node", "app/dist/src/run-model-benchmark.js", "--expanded", str(results), "60"]
    key_command = shlex.split(os.environ.get("ARENA_BENCHMARK_KEY_COMMAND", ""))
    if key_command:
        with tempfile.TemporaryFile(dir=directory) as secret:
            subprocess.run(key_command, stdout=secret, check=True)
            secret.seek(0)
            descriptor = secret.fileno()
            environment["ARENA_MODEL_API_KEY_FILE"] = f"/proc/self/fd/{descriptor}"
            subprocess.run(command, env=environment, pass_fds=(descriptor,), check=True)
    else:
        subprocess.run(command, env=environment, check=True)
    subprocess.run([*publisher, str(results)], check=True)
    (campaign / "published").touch(mode=0o600)
