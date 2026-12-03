"""Prepare and verify the npm distribution of an already exported BB plugin."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.error
import urllib.request
import urllib.parse

NAME = "bb-plugin-svaib-workplace"
REPOSITORY = "https://github.com/SolomonikVik/svaib-bb"
LOCAL_DEPENDENCY = "bb-plugin-svaib-view-pilot"
# Historical tags keep their original single-artifact build.
BUILD_BB_VERSION = "0.48.1"
BUILD_SDK_VERSION = "0.6.104"
SDK_PACKAGE = "@get-bb/plugin-sdk"
NPM_PATCH_SLOTS = 3
STABLE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
FILES = [
    "*.ts", "*.tsx", "*.css", "tsconfig.json", "assets/", "components/",
    "dist/", "account/", "npm-release.json",
    "scripts/setup-kimi-cc.mjs",
    "scripts/verify_hook_runtime.py", "scripts/replace-pi-registration.mjs", "scripts/replace-pi-registration.d.mts",
    "scripts/setup-kimi-cc.d.mts", "scripts/kimi-diagnostic-fields.mjs",
    "scripts/kimi-diagnostic-fields.d.mts", "PLUGIN_OVERVIEW.md", "README.md",
]


def read_json(path):
    return json.loads(path.read_text())


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def validate_identity(package, tag):
    if not tag.startswith("v") or not STABLE_VERSION.fullmatch(tag[1:]):
        raise ValueError("Use a stable release tag: vX.Y.Z")
    if package.get("name") != NAME or package.get("version") != tag[1:]:
        raise ValueError("Release tag must match the plugin package name and version")


def version_key(version):
    validate_identity({"name": NAME, "version": version}, "v" + version)
    return tuple(map(int, version.split(".")))


def release_plan(tag, package, report, matrix_enabled, *, engine_ranges=None):
    validate_identity(package, tag)
    if engine_ranges not in (None, "minimums") or (engine_ranges and not matrix_enabled):
        raise ValueError("Invalid npm engine range policy")
    if not matrix_enabled:
        return [{"bb": BUILD_BB_VERSION, "sdk": BUILD_SDK_VERSION, "version": tag[1:], "matrix": False}]
    targets = report["targets"]
    if (report["status"] != "pass" or report["pluginVersion"] != tag[1:]
            or not 1 <= len(targets) <= NPM_PATCH_SLOTS
            or len({version_key(t["bb"])[:2] for t in targets}) != len(targets)):
        raise ValueError("Expected a passing compatibility report for this tag with one target per minor line")
    major, minor, patch = version_key(tag[1:])
    entries = []
    for offset, target in enumerate(sorted(targets, key=lambda t: version_key(t["bb"]))):
        version_key(target["sdk"])
        entries.append({"bb": target["bb"], "sdk": target["sdk"],
                        "version": f"{major}.{minor}.{patch + offset}", "matrix": True,
                        **({"engineRanges": engine_ranges} if engine_ranges else {})})
    return entries


def variant_engines(target):
    bb, sdk = target["bb"], target["sdk"]
    version_key(bb)
    sdk_major, _, _ = version_key(sdk)
    mode = target.get("engineRanges")
    if mode is None:  # Tags published before the minimums policy.
        return {"bb": bb, "bbPluginSdk": sdk}
    if mode != "minimums":
        raise ValueError("Invalid npm engine range policy")
    return {"bb": f">={bb}", "bbPluginSdk": f">={sdk} <{sdk_major + 1}.0.0"}


def check_tag_reservations(repo, tag, matrix):
    """A matrix tag owns three patch slots even if not all of them are built."""
    validate_identity({"name": NAME, "version": tag[1:]}, tag)
    major, minor, patch = version_key(tag[1:])
    width = NPM_PATCH_SLOTS if matrix else 1
    neighbors = [
        f"refs/tags/v{major}.{minor}.{p}"
        for p in range(max(0, patch - NPM_PATCH_SLOTS + 1), patch + width)
        if p != patch
    ]
    if not neighbors:
        return

    def git(*args):
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True)

    for line in git("ls-remote", "--tags", "--refs", "origin", *neighbors).splitlines():
        _, ref = line.split("\t")
        if ref not in neighbors:
            raise ValueError(f"Unexpected tag returned by origin: {ref}")
        other_tag = ref.removeprefix("refs/tags/")
        other_patch = version_key(other_tag[1:])[2]
        if other_patch < patch:
            # An older historical tag only uses its own patch number.
            git("fetch", "--quiet", "--depth=1", "--no-tags", "origin", ref)
            if not git("ls-tree", "--name-only", "FETCH_HEAD", "--", "bb-compatibility.json").strip():
                continue
            if json.loads(git("show", "FETCH_HEAD:bb-compatibility.json")).get("npmMatrix") is not True:
                continue
        raise ValueError(f"npm patch reservation overlaps {other_tag}; choose a free version for {tag}")


def prepare(root, tag, target=None):
    package = read_json(root / "package.json")
    validate_identity(package, tag)
    check_independent_package(root)
    dependencies = package.get("dependencies", {})
    if dependencies.get(LOCAL_DEPENDENCY) not in (
        "file:./components/view", "file:components/view"
    ):
        raise ValueError("Expected the exported local View dependency")
    for name, value in dependencies.items():
        if name != LOCAL_DEPENDENCY and not re.fullmatch(r"[0-9^~*<>=| .xX-]+", value):
            raise ValueError("Only registry version dependencies are allowed: " + name)
    if target and target["matrix"]:
        version_key(target["version"])
        if SDK_PACKAGE not in dependencies:
            raise ValueError("Expected a production dependency on the plugin SDK")
        package["version"] = target["version"]
        package["engines"] = variant_engines(target)
        dependencies[SDK_PACKAGE] = target["sdk"]
    package.pop("private", None)
    package["description"] = package["bb"]["description"]
    package["repository"] = {"type": "git", "url": "git+" + REPOSITORY + ".git"}
    package["homepage"] = REPOSITORY + "#readme"
    package["bugs"] = {"url": REPOSITORY + "/issues"}
    package["publishConfig"] = {"registry": "https://registry.npmjs.org/", "access": "public"}
    package["files"] = FILES
    # A file: dependency is unavailable on the user's computer. Ship it, including
    # its runtime dependency closure, inside the tarball instead of resolving it.
    package["bundleDependencies"] = [LOCAL_DEPENDENCY]
    package.pop("scripts", None)
    write_json(root / "package.json", package)
    revision = subprocess.check_output(
        ["git", "-C", str(root), "rev-parse", "HEAD"], text=True
    ).strip()
    write_json(root / "npm-release.json", {
        "repository": REPOSITORY, "tag": tag, "commit": revision,
        "pluginVersion": package["version"],
        **({"target": target} if target and target["matrix"] else {}),
    })


def verify_portable(root):
    """The consumer must not need a compiler or OS-specific native add-on."""
    binary_headers = (b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe",
                      b"\xfe\xed\xfa\xcf", b"\xcf\xfa\xed\xfe",
                      b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca")
    # npm may hoist registry dependencies beside the plugin. Check the entire
    # installed dependency tree, not only files nested inside the package.
    scan_root = root.parent if root.parent.name == "node_modules" else root
    for path in scan_root.rglob("*"):
        relative = path.relative_to(scan_root)
        if any(part in ("esbuild", "@esbuild") for part in relative.parts):
            raise ValueError("Build tool must not ship to the consumer: " + str(relative))
        if not path.is_file():
            continue
        if (path.suffix.lower() in (".node", ".dylib", ".dll", ".exe")
                or re.search(r"\.so(?:\.[0-9]+)*$", path.name)):
            raise ValueError("Native binary must not ship to the consumer: " + str(relative))
        with path.open("rb") as file:
            header = file.read(4)
        if header in binary_headers or header[:2] == b"MZ":
            raise ValueError("Platform executable must not ship to the consumer: " + str(relative))
    package = read_json(root / "package.json")
    if any(hook in package.get("scripts", {}) for hook in ("preinstall", "install", "postinstall", "prepare")):
        raise ValueError("The published plugin must not have installation/build hooks")


def verify_build_sdk(meta, kind, bb=BUILD_BB_VERSION, sdk=BUILD_SDK_VERSION):
    built = meta.get("builtWith", {})
    if (meta.get("sdkVersion") != sdk
            or built.get("pluginSdkVersion") != sdk
            or built.get("bbVersion") != bb):
        raise ValueError("Bundle must use the supported build target "
                         + bb + "/" + sdk + ": " + kind)


def verify(root, tag, target=None):
    package = read_json(root / "package.json")
    is_matrix = target and target["matrix"]
    version = target["version"] if is_matrix else tag[1:]
    validate_identity(package, "v" + version)
    if is_matrix and (package.get("engines") != variant_engines(target)
                      or package.get("dependencies", {}).get(SDK_PACKAGE) != target["sdk"]
                      or not {"server", "app", "host"} <= package["bb"].keys()):
        raise ValueError("Package constraints, SDK dependency or declared entries do not match the target")
    if package.get("private") or LOCAL_DEPENDENCY not in package.get("bundleDependencies", []):
        raise ValueError("Package must be public and include the local View dependency")
    source = read_json(root / "npm-release.json")
    if (source["tag"] != tag or source["pluginVersion"] != version
            or (is_matrix and source.get("target") != target)):
        raise ValueError("Release receipt does not match the tag")
    for kind in ("server", "app", "host"):
        if kind not in package["bb"]:
            continue
        meta = read_json(root / f"dist/{kind}.meta.json")
        if meta.get("pluginId") != "svaib-workplace" or meta.get("pluginVersion") != version:
            raise ValueError("Bundle identity mismatch: " + kind)
        if meta.get("artifactFormatVersion") != 1:
            raise ValueError("Unsupported bundle format: " + kind)
        if is_matrix:
            verify_build_sdk(meta, kind, target["bb"], target["sdk"])
        else:
            verify_build_sdk(meta, kind)
        if (root / f"dist/{kind}.js").stat().st_size == 0:
            raise ValueError("Empty bundle: " + kind)
        if not (root / package["bb"][kind]).is_file():
            raise ValueError("Missing declared source entry: " + kind)
    if not (root / "dist/app.css").is_file():
        raise ValueError("Missing frontend stylesheet")
    if not (root / "node_modules" / LOCAL_DEPENDENCY / "package.json").is_file():
        raise ValueError("Missing bundled View component")
    verify_portable(root)
    check_independent_package(root)
    return {"package": NAME, "version": package["version"]}


def check_independent_package(root):
    for name in ("methods", "scripts/prepare_methods.py"):
        if (root / name).exists() or (root / name).is_symlink():
            raise ValueError("Unexpected bundled Harness in the BB distribution: " + name)


def receipt(tarball, output):
    raw = tarball.read_bytes()
    write_json(output, {"filename": tarball.name, "bytes": len(raw),
                        "sha256": hashlib.sha256(raw).hexdigest()})


def registry_versions():
    request = urllib.request.Request(f"https://registry.npmjs.org/{NAME}", headers={
        "Accept": "application/vnd.npm.install-v1+json", "Cache-Control": "no-cache",
    })
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response)["versions"]
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
        return {}


def publish_set(entries, root):
    """Check every artifact and occupied version before the first write to npm."""
    if not entries:
        raise ValueError("Cannot publish an empty release set")
    published = registry_versions()
    publish = []
    checked = []
    for target in sorted(entries, key=lambda item: version_key(item["version"])):
        version = target["version"]
        directory = root / ("npm-" + version)
        path = directory / f"{NAME}-{version}.tgz"
        recorded = read_json(directory / "receipt.json")
        raw = path.read_bytes()
        if recorded != {"filename": path.name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}:
            raise ValueError("Verified archive has changed: " + path.name)
        existing = published.get(version)
        if existing is None:
            publish.append((version, path))
        elif existing["dist"]["shasum"] != hashlib.sha1(raw).hexdigest():
            raise ValueError(f"npm version {version} belongs to a different archive; choose a fresh release tag")
        checked.append((version, path))
    if entries[0].get("matrix") and publish:
        planned = {version for version, _ in checked}
        base = version_key(checked[0][0])
        higher = [version for version in published
                  if STABLE_VERSION.fullmatch(version) and version not in planned and version_key(version) >= base]
        if higher:
            raise ValueError(f"Source tag must be above published npm version {max(higher, key=version_key)}")
        first_missing = version_key(publish[0][0])
        if any(version in published and version_key(version) > first_missing for version in planned):
            raise ValueError("Earlier variants are not visible yet; wait for npm and retry the original publish job")
    # Upload in version order so the last successful upload sets latest to the
    # current BB variant. Do not wait for npm replication between uploads.
    for _, path in publish:
        subprocess.run(["npm", "publish", str(path), "--access", "public"], check=True)
    if not publish:
        print("All verified variants are already in the registry")
    with ThreadPoolExecutor(max_workers=len(checked)) as executor:
        list(executor.map(lambda item: wait_registry("v" + item[0], item[1], 900), checked))


def wait_registry(tag, tarball, timeout):
    validate_identity({"name": NAME, "version": tag.removeprefix("v")}, tag)
    expected = hashlib.sha1(tarball.read_bytes()).hexdigest()
    deadline = time.monotonic() + timeout
    url = f"https://registry.npmjs.org/{NAME}/{tag[1:]}"
    while True:
        try:
            with urllib.request.urlopen(url, timeout=15) as response:
                package = json.load(response)
            if package["dist"]["shasum"] != expected:
                raise ValueError("Registry tarball differs from the verified build artifact")
            print(json.dumps({"name": package["name"], "version": package["version"],
                              "integrity": package["dist"]["integrity"]}))
            return
        except urllib.error.HTTPError as error:
            if error.code not in (404, 429, 500, 502, 503, 504):
                raise
        except (urllib.error.URLError, TimeoutError):
            pass
        if time.monotonic() >= deadline:
            raise TimeoutError("npm accepted publication but the package is not publicly available yet; do not republish")
        time.sleep(min(10, max(0, deadline - time.monotonic())))


def check_oidc():
    """Validate the workflow's trusted publisher without publishing a version."""
    url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL")
    request_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not url or not request_token:
        raise SystemExit("OIDC check must run in GitHub Actions with id-token: write")
    separator = "&" if "?" in url else "?"
    url += separator + urllib.parse.urlencode({"audience": "npm:registry.npmjs.org"})
    try:
        request = urllib.request.Request(url, headers={"Authorization": "Bearer " + request_token})
        with urllib.request.urlopen(request, timeout=30) as response:
            identity = json.load(response)["value"]
        request = urllib.request.Request(
            "https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/" + NAME,
            data=b"", method="POST", headers={"Authorization": "Bearer " + identity},
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            credential = json.load(response)
        if credential.get("token_type") != "oidc" or not credential.get("token"):
            raise SystemExit("npm returned an unexpected OIDC exchange response")
    except urllib.error.HTTPError as error:
        raise SystemExit("Trusted publisher check failed: HTTP " + str(error.code))
    except (urllib.error.URLError, TimeoutError):
        raise SystemExit("Trusted publisher check failed: connection error")
    # Never log, persist, or pass credential values to another process.
    print(json.dumps({"package": NAME, "oidcExchange": "accepted",
                      "credentialExpires": credential.get("expires"),
                      "workflow": os.environ.get("GITHUB_WORKFLOW_REF"),
                      "published": False}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("prepare", "verify", "receipt", "wait-registry", "check-oidc", "plan", "publish-set"))
    parser.add_argument("--root", type=Path)
    parser.add_argument("--tag")
    parser.add_argument("--tarball", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--target", type=json.loads)
    parser.add_argument("--plan", type=json.loads)
    parser.add_argument("--report", type=Path)
    parser.add_argument("--source-repo", type=Path)
    args = parser.parse_args()
    if args.action == "check-oidc":
        check_oidc()
    elif args.action == "plan":
        policy_path = args.root / "bb-compatibility.json"
        policy = read_json(policy_path) if policy_path.is_file() else {}
        enabled = policy.get("npmMatrix") is True
        plan = release_plan(args.tag, read_json(args.root / "package.json"), read_json(args.report), enabled,
                            engine_ranges=policy.get("npmEngineRanges"))
        check_tag_reservations(args.root, args.tag, enabled)
        print(json.dumps(plan, separators=(",", ":")))
    elif args.action == "publish-set":
        if args.plan:
            if args.source_repo is None or not args.tag:
                parser.error("publication requires --source-repo and --tag")
            check_tag_reservations(args.source_repo, args.tag, args.plan[0]["matrix"])
        publish_set(args.plan, args.root)
    elif args.action == "wait-registry":
        if not args.tag or not args.tarball:
            parser.error("wait-registry requires --tag and --tarball")
        wait_registry(args.tag, args.tarball, args.timeout)
    elif args.action == "receipt":
        if not args.tarball or not args.output:
            parser.error("receipt requires --tarball and --output")
        receipt(args.tarball, args.output)
    else:
        if not args.root or not args.tag:
            parser.error("prepare/verify require --root and --tag")
        root = args.root.resolve()
        operation = prepare if args.action == "prepare" else verify
        result = operation(root, args.tag, args.target)
        print(json.dumps(result))


if __name__ == "__main__":
    main()
