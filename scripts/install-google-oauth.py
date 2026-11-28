#!/usr/bin/env python3
"""Install a Google Web OAuth client export through the arena's SSM SSH tunnel."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, build_opener


STACK = "jeff-an/tractor-arena/production"
REGION = "us-west-2"
ORIGIN = "https://tractorarena.ai"
REDIRECT_URI = ORIGIN + "/v1/auth/google/callback"
CONFIG = Path("/etc/tractor-arena/app")
RELEASES = Path("/opt/tractor-arena/releases")


def credentials(source):
    try:
        web = json.load(source)["web"]
        client_id = web["client_id"]
        secret = web["client_secret"]
        redirects = web["redirect_uris"]
    except (KeyError, TypeError, ValueError):
        raise ValueError("Use the JSON downloaded for a Google Web application OAuth client.") from None
    if not isinstance(redirects, list) or REDIRECT_URI not in redirects:
        raise ValueError(f"Register {REDIRECT_URI} in Google Cloud and download the updated client JSON.")
    if not isinstance(client_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+\.apps\.googleusercontent\.com", client_id):
        raise ValueError("The OAuth JSON has an invalid client ID.")
    if not isinstance(secret, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,512}", secret):
        raise ValueError("The OAuth JSON has an invalid client secret.")
    return client_id, secret


def write_private(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".google-oauth-", delete=False) as output:
        temporary = Path(output.name)
    try:
        temporary.write_bytes(data)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def install(config, client, release):
    files = [config / "google-client-id", config / "google-client-secret"]
    previous = [path.read_bytes() if path.exists() else None for path in files]
    try:
        for path, value in zip(files, client):
            write_private(path, value.encode("ascii") + b"\n")
        release()
    except Exception:
        for path, data in zip(files, previous):
            if data is None:
                path.unlink(missing_ok=True)
            else:
                write_private(path, data)
        try:
            release()
        except subprocess.SubprocessError:
            raise RuntimeError("The previous credentials were restored on disk. Check the arena service before retrying.") from None
        raise RuntimeError("Google OAuth installation failed and the previous configuration was restored.") from None


def install_on_host(database, arn):
    if os.geteuid() != 0:
        raise RuntimeError("Google OAuth configuration requires the arena host's deployment account.")
    client = credentials(sys.stdin)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    with (CONFIG / ".google-oauth.lock").open("a", encoding="ascii") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        release = (RELEASES.parent / "current").resolve(strict=True)
        if release.parent != RELEASES or not re.fullmatch(r"[a-f0-9]{40}", release.name):
            raise RuntimeError("Expected a pinned Tractor Arena release on the host.")
        command = ["bash", str(release / "infra/release-app.sh"), release.name, database, arn, REGION]
        install(CONFIG, client, lambda: subprocess.run(command, check=True, stdin=subprocess.DEVNULL))


def aws_environment():
    env = os.environ.copy()
    config = Path(env.get("XDG_CONFIG_HOME", str(Path.home() / ".config"))) / "tractor-arena" / ".env"
    dotenv = Path(env.get("TRACTOR_ARENA_ENV_FILE", str(config)))
    keys = {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_DEFAULT_PROFILE"}
    if dotenv.exists():
        settings = {}
        for line in dotenv.read_text().splitlines():
            key, separator, value = line.lstrip().removeprefix("export ").partition("=")
            if separator and key in keys:
                parts = shlex.split(value, comments=True)
                if len(parts) == 1 and parts[0]:
                    settings[key] = parts[0]
        if settings:
            for name in keys:
                env.pop(name, None)
            env.update(settings)
    env.update(AWS_PAGER="", AWS_REGION=REGION, AWS_DEFAULT_REGION=REGION)
    return env


def ssh_install(repo, data):
    if not shutil.which("session-manager-plugin"):
        raise RuntimeError("Install the AWS Session Manager plugin before running the importer.")
    env = aws_environment()

    def aws(*args):
        return subprocess.check_output(["aws", "--region", REGION, *args], env=env, text=True, timeout=120)

    stack = json.loads(subprocess.check_output([str(repo / "scripts/pulumi"), "stack", "output", "--stack", STACK, "--json"],
                                            cwd=repo, text=True, timeout=60))
    target = stack["instanceId"]
    if not re.fullmatch(r"i-[a-f0-9]{17}", target) or stack["url"] != ORIGIN:
        raise ValueError("The Pulumi stack does not identify the production Tractor Arena host.")
    command_id = aws("ssm", "send-command", "--instance-ids", target, "--document-name", "AWS-RunShellScript",
                     "--parameters", json.dumps({"commands": ["cat /etc/ssh/ssh_host_ed25519_key.pub"]}),
                     "--comment", "Read the Tractor Arena SSH host public key", "--query", "Command.CommandId", "--output", "text").strip()
    invocation = ("--command-id", command_id, "--instance-id", target)
    aws("ssm", "wait", "command-executed", *invocation)
    key_type, host_key, *_ = aws("ssm", "get-command-invocation", *invocation,
                                "--query", "StandardOutputContent", "--output", "text").split()
    if key_type != "ssh-ed25519" or not re.fullmatch(r"[A-Za-z0-9+/=]+", host_key):
        raise ValueError("The arena host did not return an Ed25519 public key.")

    with tempfile.TemporaryDirectory(prefix="tractor-arena-oauth-") as directory:
        identity = Path(directory) / "identity"
        known_hosts = Path(directory) / "known_hosts"
        known_hosts.write_text(f"{target} {key_type} {host_key}\n")
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(identity)], check=True)
        accepted = aws("ec2-instance-connect", "send-ssh-public-key", "--instance-id", target, "--instance-os-user", "ec2-user",
                       "--ssh-public-key", f"file://{identity}.pub", "--query", "Success", "--output", "text").strip()
        if accepted.lower() != "true":
            raise RuntimeError("EC2 Instance Connect did not accept the temporary key.")
        remote = shlex.join(["sudo", "-n", "python3", "-c", Path(__file__).read_text(), "--on-host",
                             stack["databaseHost"], stack["databaseAppSecretArn"]])
        proxy = "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p"
        subprocess.run(["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
                        "-o", "GlobalKnownHostsFile=/dev/null", "-o", f"UserKnownHostsFile={known_hosts}", "-o", f"ProxyCommand={proxy}",
                        "-o", "ConnectTimeout=15", "-i", str(identity), f"ec2-user@{target}", remote],
                       env=env, input=data, check=True, timeout=300)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        return None


def verify_sign_in(client_id):
    opener = build_opener(NoRedirect)
    for attempt in range(5):
        if attempt:
            sleep(2)
        try:
            with opener.open(ORIGIN + "/v1/auth/google/start", timeout=5):
                break
        except HTTPError as error:
            with error:
                if error.code in (502, 503, 504):
                    continue
                location = urlsplit(error.headers.get("location", ""))
                params = parse_qs(location.query)
                if (error.code == 303 and location.scheme == "https" and location.netloc == "accounts.google.com"
                        and params.get("redirect_uri") == [REDIRECT_URI] and params.get("client_id") == [client_id]):
                    print(f"Verified the Google sign-in redirect at {ORIGIN}/v1/auth/google/start.")
                    return
                break
        except (URLError, TimeoutError):
            continue
    raise RuntimeError("The production sign-in route did not redirect with the installed client ID and callback.")


def main():
    if sys.argv[1:2] == ["--on-host"]:
        install_on_host(*sys.argv[2:])
        return
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("credential_file", type=Path)
    parser.add_argument("--check", action="store_true", help="validate the client JSON locally")
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    filename = args.credential_file.resolve(strict=True)
    if filename.is_relative_to(repo):
        raise ValueError("Keep the downloaded Google credential file outside the public repository.")
    with filename.open(encoding="utf-8") as source:
        client_id, client_secret = credentials(source)
    if args.check:
        print("The Web OAuth export contains the production callback URI.")
        return
    data = json.dumps({"web": {"client_id": client_id, "client_secret": client_secret, "redirect_uris": [REDIRECT_URI]}}).encode()
    ssh_install(repo, data)
    verify_sign_in(client_id)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        sys.exit(str(error))
    except subprocess.SubprocessError:
        sys.exit("A credential installation command failed. Check the command output and the arena service state before retrying.")
