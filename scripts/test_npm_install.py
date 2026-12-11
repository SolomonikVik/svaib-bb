"""Smoke-test BB's native selection and loading of the verified npm artifact."""

import argparse
import base64
import contextlib
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.parse
import urllib.request

from npm_release import NAME, variant_engines

PREVIOUS = "0.0.0"  # Test registry only, never exported or uploaded.


def previous_tarball(archive, bundles):
    """A prebuilt predecessor for this exact SDK, including the first matrix release."""
    version_fields = {
        "package/package.json": "version",
        **{f"package/dist/{kind}.meta.json": "pluginVersion" for kind in ("server", "app", "host")},
        "package/npm-release.json": "pluginVersion",
    }
    output = io.BytesIO()
    with tarfile.open(archive) as source, tarfile.open(fileobj=output, mode="w:gz", compresslevel=1) as tar:
        for member in source:
            payload = source.extractfile(member) if member.isfile() else None
            if member.name.startswith("package/dist/") and Path(member.name).name in bundles:
                payload = io.BytesIO(bundles[Path(member.name).name])
                member.size = payload.getbuffer().nbytes
            if member.name in version_fields:
                doc = json.load(payload)
                doc[version_fields[member.name]] = PREVIOUS
                if member.name == "package/dist/host.meta.json":
                    doc["artifactDigest"] = hashlib.sha256(bundles["host.js"]).hexdigest()
                payload = io.BytesIO(json.dumps(doc).encode())
                member.size = payload.getbuffer().nbytes
            tar.addfile(member, payload)
    return output.getvalue()


def smoke(tool, archive, entries, version, npm_cache):
    target = next(item for item in entries if item["version"] == version)
    data = archive.read_bytes()
    with tarfile.open(archive) as tar:
        manifest = json.load(tar.extractfile("package/package.json"))
        expected = {
            name: tar.extractfile("package/dist/" + name).read()
            for name in ("app.js", "app.css", "server.js", "host.js")
        }
    assert manifest["version"] == version
    assert manifest["engines"] == variant_engines(target), manifest["engines"]
    build_attempts = []
    previous_name = f"{NAME}-{PREVIOUS}.tgz"
    previous_bundles = {name: body + b"\n/* smoke predecessor */\n" for name, body in expected.items()}
    previous_data = previous_tarball(archive, previous_bundles)
    use_previous = threading.Event()

    class Registry(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            path = urllib.parse.urlsplit(self.path).path
            if path == "/" + NAME or path.startswith("/" + NAME + "/"):
                body = json.dumps(previous_packument if use_previous.is_set() else packument).encode()
                content_type = "application/json"
            elif path == "/" + archive.name:
                body = data
                content_type = "application/octet-stream"
            elif path == "/" + previous_name:
                body = previous_data
                content_type = "application/octet-stream"
            elif path.startswith("/" + NAME + "-") or "esbuild" in urllib.parse.unquote(path).lower():
                build_attempts.append(path)
                return self.send_error(403, "unexpected package or local build")
            else:
                self.send_response(302)
                self.send_header("Location", "https://registry.npmjs.org" + path)
                return self.end_headers()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Registry) as httpd:
        registry = f"http://127.0.0.1:{httpd.server_port}"
        # Each worker sees all planned npm versions. Only its archive is served.
        # If BB selects any of the other candidates, installation fails.
        versions = {}
        for item in entries:
            v = item["version"]
            versions[v] = {
                "name": NAME, "version": v,
                "engines": variant_engines(item),
                "dist": {"tarball": f"{registry}/{NAME}-{v}.tgz"},
            }
        def metadata(v, filename, body):
            return {**manifest, "version": v, "dist": {
                "tarball": registry + "/" + filename,
                "integrity": "sha512-" + base64.b64encode(hashlib.sha512(body).digest()).decode(),
                "shasum": hashlib.sha1(body).hexdigest(),
            }}

        versions[version] = metadata(version, archive.name, data)
        versions[PREVIOUS] = metadata(PREVIOUS, previous_name, previous_data)
        packument = {"name": NAME, "versions": versions, "dist-tags": {"latest": entries[-1]["version"]}}
        previous_packument = {"name": NAME, "versions": {PREVIOUS: versions[PREVIOUS]},
                             "dist-tags": {"latest": PREVIOUS}}
        worker = threading.Thread(target=httpd.serve_forever, daemon=True)
        worker.start()
        try:
            run_bb(tool, registry, target, expected, previous_bundles, build_attempts, npm_cache, use_previous)
        finally:
            httpd.shutdown()
            worker.join()


def run_bb(tool, registry, target, expected, previous_bundles, build_attempts, npm_cache, use_previous):
    with tempfile.TemporaryDirectory(prefix="svaib-npm-smoke-") as tmp:
        root = Path(tmp)
        home = root / "home"
        home.mkdir()
        db = root / "data"
        with socket.socket() as first, socket.socket() as second:
            first.bind(("127.0.0.1", 0))
            second.bind(("127.0.0.1", 0))
            server, daemon = (str(sock.getsockname()[1]) for sock in (first, second))
        url = f"http://127.0.0.1:{server}"
        env = {k: os.environ[k] for k in ("PATH", "LANG", "SHELL", "TZ") if k in os.environ}
        env.update(HOME=str(home), BB_DATA_DIR=str(db), BB_SERVER_URL=url, NO_COLOR="1",
                   npm_config_registry=registry, npm_config_cache=str(npm_cache or root / "npm-cache"),
                   npm_config_prefer_offline="true")
        manager = tool / "dist/bb-app.js"
        cli = tool / "dist/bb.js"
        assert json.loads((tool / "package.json").read_text())["version"] == target["bb"]

        def cmd(*args, as_json=True):
            options = ["--json"] if as_json else []
            out = subprocess.check_output(["node", str(cli), *args, *options], cwd=root, env=env,
                                          text=True, timeout=180)
            return json.loads(out) if as_json else out

        def check_plugin(version):
            bundles = previous_bundles if version == PREVIOUS else expected
            until = time.monotonic() + 75
            while True:
                plugins = cmd("plugin", "list")["plugins"]
                plugin = next(item for item in plugins if item["id"] == "svaib-workplace")
                assert plugin["version"] == version, plugin["version"]
                if plugin["status"] == "running":
                    break
                if plugin["status"] != "starting" or time.monotonic() >= until:
                    raise RuntimeError("Plugin did not start: " + str(
                        (plugin["status"], plugin.get("statusDetail"))))
                time.sleep(0.5)
            app = plugin["app"]["bundle"]
            assert app["compatible"], app
            for name in ("server.js", "host.js"):
                assert (Path(plugin["rootDir"]) / "dist" / name).read_bytes() == bundles[name], name
            for field, name in (("jsUrl", "app.js"), ("cssUrl", "app.css")):
                with urllib.request.urlopen(url + app[field], timeout=10) as response:
                    assert response.read() == bundles[name], name
            # The synthetic predecessor shares the candidate's RPC contract.
            # Historical tags predate the unified setup wizard's null input.
            contract_version = target["version"] if version == "0.0.0" else version
            legacy = tuple(map(int, contract_version.split("."))) < (0, 15, 0)
            request = root / "status.json"
            request.write_text(json.dumps({"threadId": None} if legacy else None))
            reply = cmd("plugin", "rpc", "call", "svaib-workplace", "computerStatus",
                        "--input-file", str(request))
            status = reply.get("result", reply)
            assert status.get("platform") == "linux" and status.get("status") in ("ready", "idle"), status

        setting = root / "config.json"
        setting.write_text('{"schemaVersion":1,"workspaces":[]}')

        def check_setting():
            native = cmd("plugin", "config", "svaib-workplace")["values"]
            if "configPath" in native:
                assert native["configPath"] == str(setting)
                return
            # After migration the custom form no longer registers native settings.
            request = root / "workplace-settings.json"
            request.write_text("null")
            reply = cmd("plugin", "rpc", "call", "svaib-workplace", "workplaceSettings",
                        "--input-file", str(request))
            view = reply.get("result", reply)
            assert view["kind"] == "custom" and view["configPath"] == str(setting)

        output = root / "launch.log"
        try:
            for restart in (False, True):
                with output.open("ab") as log:
                    proc = subprocess.Popen(
                        ["node", str(manager), "start", "--data-dir", str(db), "--server-port", server,
                         "--host-daemon-port", daemon, "--server-bind-host", "127.0.0.1",
                         "--bundled", "--no-in-app-updates"], cwd=root, env=env, stdout=log, stderr=log,
                        start_new_session=True)
                    try:
                        for _ in range(160):
                            if proc.poll() is not None:
                                raise RuntimeError("BB exited before ready")
                            try:
                                with urllib.request.urlopen(url + "/health", timeout=1) as response:
                                    if json.load(response)["ok"]:
                                        break
                            except (OSError, ValueError):
                                pass
                            time.sleep(0.25)
                        else:
                            raise TimeoutError("BB health check")
                        # /health is available before the host worker is connected.
                        until = time.monotonic() + 75
                        while not any(host["status"] == "connected" for host in cmd("host", "list")):
                            if proc.poll() is not None or time.monotonic() >= until:
                                raise TimeoutError("BB host did not connect")
                            time.sleep(0.5)
                        if not restart:
                            cmd("plugin", "install", "npm:" + NAME, "--yes")
                            check_plugin(target["version"])
                            # Reset only the disposable smoke plugin, then exercise the
                            # real updater from a package built for this same SDK.
                            cmd("plugin", "remove", "svaib-workplace", "--yes")
                            use_previous.set()
                            cmd("plugin", "install", "npm:" + NAME, "--yes")
                            check_plugin(PREVIOUS)
                            cmd("plugin", "config", "svaib-workplace", "set", "configPath", str(setting))
                            check_setting()
                            use_previous.clear()
                            cmd("plugin", "update", "svaib-workplace", "--yes", as_json=False)
                        check_plugin(target["version"])
                        check_setting()
                    finally:
                        if proc.poll() is None:
                            proc.terminate()
                        try:
                            proc.wait(timeout=25)
                        except subprocess.TimeoutExpired:
                            os.killpg(proc.pid, signal.SIGKILL)
                            proc.wait(timeout=5)
                            raise
            logs = "\n".join(path.read_text(errors="replace") for path in (db / "logs").glob("server*.log"))
            for marker in ("ignoring prebuilt dist/server.js", "downloading the plugin build toolchain"):
                assert marker not in logs, marker
            assert not list((db / "plugins").glob("toolchain-*")) and not build_attempts, build_attempts
        except Exception:
            for path in [output, *(db / "logs").glob("server*.log")]:
                print(path.name, "\n", path.read_text(errors="replace")[-4500:])
            raise
        print(json.dumps({**target, "install": "running", "updateFromFixture": PREVIOUS,
                          "restart": "running", "settingsPreserved": True,
                          "hostRpc": "ok", "buildToolchain": False}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tool", type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--tarball", type=lambda value: Path(value).resolve(), required=True)
    parser.add_argument("--plan", type=json.loads, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--npm-cache", type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    smoke(args.tool, args.tarball, args.plan, args.version, args.npm_cache)
