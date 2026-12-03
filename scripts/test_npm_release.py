"""Release-boundary checks; the workflow also installs and checks the real tarball."""

import importlib.util
import io
from contextlib import redirect_stdout
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("npm_release", Path(__file__).with_name("npm_release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.package = {
            "name": release.NAME, "version": "0.5.5", "private": True,
            "bb": {"description": "Fixture"},
            "dependencies": {release.LOCAL_DEPENDENCY: "file:./components/view", "zod": "^4.6.5"},
            "scripts": {"prepare": "must not execute"},
        }
        release.write_json(self.root / "package.json", self.package)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(["git", "-C", str(self.root), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.root), "-c", "user.name=Fixture",
                        "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture"], check=True)

    def tearDown(self):
        self.temp.cleanup()

    def test_manifest_ships_builds_and_local_dependency_without_publish_hooks(self):
        release.prepare(self.root, "v0.5.5")
        package = release.read_json(self.root / "package.json")
        self.assertNotIn("private", package)
        self.assertNotIn("scripts", package)
        self.assertIn("dist/", package["files"])
        self.assertNotIn("methods/", package["files"])
        self.assertNotIn("scripts/prepare_methods.py", package["files"])
        self.assertIn("scripts/kimi-diagnostic-fields.mjs", package["files"])
        self.assertNotIn("codex-provider-prestart.patch", package["files"])
        self.assertIn("scripts/kimi-diagnostic-fields.d.mts", package["files"])
        self.assertEqual(package["bundleDependencies"], [release.LOCAL_DEPENDENCY])
        self.assertEqual(package["publishConfig"]["registry"], "https://registry.npmjs.org/")
        self.assertEqual(release.read_json(self.root / "npm-release.json")["tag"], "v0.5.5")

    def test_stale_git_export_cannot_be_packed(self):
        (self.root / "methods").mkdir()
        with self.assertRaisesRegex(ValueError, "bundled Harness"):
            release.prepare(self.root, "v0.5.5")
        self.assertEqual(release.read_json(self.root / "package.json"), self.package)

    def test_wrong_bb_builder_or_sdk_refuses_even_when_package_dependency_is_pinned(self):
        meta = {"sdkVersion": "0.6.104", "builtWith": {
            "bbVersion": "0.48.1", "pluginSdkVersion": "0.6.104"}}
        release.verify_build_sdk(meta, "server")
        for changed in ({**meta, "sdkVersion": "0.6.132"},
                        {**meta, "builtWith": {**meta["builtWith"], "bbVersion": "0.49.0"}},
                        {**meta, "builtWith": {**meta["builtWith"], "pluginSdkVersion": "0.6.132"}}):
            with self.subTest(meta=changed), self.assertRaises(ValueError):
                release.verify_build_sdk(changed, "server")

    def test_matrix_uses_the_exact_targets_and_reserves_patch_numbers(self):
        targets = [{"bb": "0.50.1", "sdk": "0.6.157"}, {"bb": "0.48.1", "sdk": "0.6.104"},
                   {"bb": "0.49.0", "sdk": "0.6.132"}]
        report = {"status": "pass", "pluginVersion": "0.5.5", "targets": targets}
        plan = release.release_plan("v0.5.5", self.package, report, True)
        self.assertEqual([(x["bb"], x["sdk"], x["version"]) for x in plan], [
            ("0.48.1", "0.6.104", "0.5.5"), ("0.49.0", "0.6.132", "0.5.6"),
            ("0.50.1", "0.6.157", "0.5.7")])
        self.assertTrue(all("engineRanges" not in target for target in plan))
        forward = release.release_plan("v0.5.5", self.package, report, True, engine_ranges="minimums")
        self.assertEqual(forward, [{**target, "engineRanges": "minimums"} for target in plan])
        self.assertEqual([release.variant_engines(target) for target in forward], [
            {"bb": ">=0.48.1", "bbPluginSdk": ">=0.6.104 <1.0.0"},
            {"bb": ">=0.49.0", "bbPluginSdk": ">=0.6.132 <1.0.0"},
            {"bb": ">=0.50.1", "bbPluginSdk": ">=0.6.157 <1.0.0"},
        ])
        for enabled, mode in ((True, "unknown"), (False, "minimums")):
            with self.assertRaisesRegex(ValueError, "engine range policy"):
                release.release_plan("v0.5.5", self.package, report, enabled, engine_ranges=mode)
        self.assertFalse(release.release_plan("v0.5.5", self.package, report, False)[0]["matrix"])
        for damage in ({"status": "fail"}, {"pluginVersion": "0.5.4"}, {"targets": []},
                       {"targets": targets + [{"bb": "0.49.1", "sdk": "0.6.140"}]}):
            with self.assertRaises(ValueError):
                release.release_plan("v0.5.5", self.package, {**report, **damage}, True)
        for count in (1, 2):
            shorter = release.release_plan("v0.5.5", self.package, {**report, "targets": targets[:count]}, True)
            self.assertEqual(len(shorter), count)

    def test_variant_receipt_binds_exact_bb_sdk_and_npm_version_to_source_tag(self):
        self.package["dependencies"][release.SDK_PACKAGE] = "0.6.104"
        self.package["engines"] = {"bb": ">=0.48.1", "bbPluginSdk": ">=0.6.104 <0.7"}
        self.package["bb"].update(server="server.ts", app="app.tsx", host="host.ts")
        release.write_json(self.root / "package.json", self.package)
        target = {"matrix": True, "bb": "0.50.1", "sdk": "0.6.157", "version": "0.5.7"}
        release.prepare(self.root, "v0.5.5", target)
        package = release.read_json(self.root / "package.json")
        self.assertEqual(package["engines"], {"bb": "0.50.1", "bbPluginSdk": "0.6.157"})
        self.assertEqual(package["dependencies"][release.SDK_PACKAGE], "0.6.157")
        self.assertEqual(package["version"], "0.5.7")
        dist = self.root / "dist"
        dist.mkdir()
        for kind in ("server", "app", "host"):
            (self.root / package["bb"][kind]).touch()
            (dist / f"{kind}.js").write_text("export default () => {}")
            release.write_json(dist / f"{kind}.meta.json", {
                "sdkMajor": 0, "sdkVersion": "0.6.157", "artifactFormatVersion": 1,
                "pluginId": "svaib-workplace", "pluginVersion": "0.5.7",
                "builtWith": {"bbVersion": "0.50.1", "pluginSdkVersion": "0.6.157"},
            })
        (dist / "app.css").touch()
        view = self.root / "node_modules" / release.LOCAL_DEPENDENCY
        view.mkdir(parents=True)
        (view / "package.json").touch()
        self.assertEqual(release.verify(self.root, "v0.5.5", target)["version"], "0.5.7")
        with self.assertRaises(ValueError):
            release.verify(self.root, "v0.5.6", target)
        package["engines"]["bb"] = ">=0.48.1"
        release.write_json(self.root / "package.json", package)
        with self.assertRaisesRegex(ValueError, "constraints"):
            release.verify(self.root, "v0.5.5", target)

        # Future BB eligibility must not loosen any of the build SDK checks.
        release.write_json(self.root / "package.json", self.package)
        forward = {**target, "engineRanges": "minimums"}
        release.prepare(self.root, "v0.5.5", forward)
        package = release.read_json(self.root / "package.json")
        self.assertEqual(package["engines"], {"bb": ">=0.50.1", "bbPluginSdk": ">=0.6.157 <1.0.0"})
        self.assertEqual(package["dependencies"][release.SDK_PACKAGE], "0.6.157")
        self.assertEqual(release.verify(self.root, "v0.5.5", forward)["version"], "0.5.7")
        meta_path = dist / "server.meta.json"
        meta = release.read_json(meta_path)
        release.write_json(meta_path, {**meta, "sdkVersion": "0.6.216"})
        with self.assertRaisesRegex(ValueError, "supported build target"):
            release.verify(self.root, "v0.5.5", forward)
        release.write_json(meta_path, meta)
        package["engines"]["bb"] = "0.50.1"
        release.write_json(self.root / "package.json", package)
        with self.assertRaisesRegex(ValueError, "constraints"):
            release.verify(self.root, "v0.5.5", forward)

    def test_tag_reservation_keeps_empty_slots_and_rejects_future_tag_collisions(self):
        def git(*args):
            subprocess.run(["git", "-C", str(self.root), *args], check=True)

        git("remote", "add", "origin", self.root.as_uri())
        git("tag", "v0.5.4")
        # A historical tag does not reserve any later slot.
        release.check_tag_reservations(self.root, "v0.5.5", matrix=True)
        release.check_tag_reservations(self.root, "v1.0.0", matrix=False)
        release.write_json(self.root / "bb-compatibility.json", {"npmMatrix": True})
        git("add", ".")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
            "commit", "-qm", "Enable matrix")
        git("tag", "v0.5.5")
        for overlap in ("v0.5.6", "v0.5.7"):
            for matrix in (True, False):
                with self.assertRaisesRegex(ValueError, "overlaps v0.5.5"):
                    release.check_tag_reservations(self.root, overlap, matrix=matrix)
        release.check_tag_reservations(self.root, "v0.5.8", matrix=True)
        git("tag", "v0.5.9")
        with self.assertRaisesRegex(ValueError, "overlaps v0.5.9"):
            release.check_tag_reservations(self.root, "v0.5.8", matrix=True)
        release.check_tag_reservations(self.root, "v0.5.8", matrix=False)
        # Both workflow entrypoints must run the guard for a legacy checkout.
        release.write_json(self.root / "bb-compatibility.json", {})
        release.write_json(self.root / "package.json", {**self.package, "version": "0.5.6"})
        report = self.root / "report.json"
        release.write_json(report, {})
        commands = [
            ["plan", "--root", str(self.root), "--report", str(report)],
            ["publish-set", "--root", str(self.root), "--source-repo", str(self.root),
             "--plan", '[{"version":"0.5.6","matrix":false}]'],
        ]
        for command in commands:
            result = subprocess.run([sys.executable, release.__file__, *command, "--tag", "v0.5.6"],
                                    text=True, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("overlaps v0.5.5", result.stderr)

    def test_publish_checks_entire_set_before_writes_and_skips_identical_versions(self):
        plan = [{"version": "0.5.5", "matrix": True}, {"version": "0.5.6", "matrix": True}]
        for item in plan:
            v = item["version"]
            lane = self.root / ("npm-" + v)
            lane.mkdir()
            tarball = lane / f"{release.NAME}-{v}.tgz"
            tarball.write_bytes(v.encode())
            release.receipt(tarball, lane / "receipt.json")
        def matching(v):
            return {"dist": {"shasum": release.hashlib.sha1(v.encode()).hexdigest()}}

        for versions, error in [
            ({"0.5.6": {"dist": {"shasum": "other"}}}, "different archive"),
            ({"0.5.9": matching("0.5.9")}, "above published npm version 0.5.9"),
            ({"0.5.6": matching("0.5.6")}, "Earlier variants are not visible"),
        ]:
            with patch.object(release, "registry_versions", return_value=versions), \
                    patch.object(release.subprocess, "run") as publish:
                with self.assertRaisesRegex(ValueError, error):
                    release.publish_set(plan, self.root)
                publish.assert_not_called()
        with patch.object(release, "registry_versions", return_value={
            "0.5.5": matching("0.5.5"), "0.6.0-beta.1": matching("0.6.0-beta.1"),
        }), \
                patch.object(release.subprocess, "run") as publish, patch.object(release, "wait_registry") as wait:
            release.publish_set(plan, self.root)
            publish.assert_called_once()
            self.assertIn("0.5.6.tgz", publish.call_args.args[0][2])
            self.assertEqual(wait.call_count, 2)

    def test_wrong_version_or_non_release_ref_refuses_prepare(self):
        for tag in ("main", "v0.5.6", "v0.5.5-beta.1", "v0.5.5;echo bad"):
            with self.subTest(tag=tag), self.assertRaises(ValueError):
                release.prepare(self.root, tag)
        self.assertFalse((self.root / "npm-release.json").exists())

    def test_other_local_url_or_git_dependencies_are_refused(self):
        for dependency in ("git+https://example.invalid/repo", "file:../outside", "https://example.invalid/pkg.tgz"):
            self.package["dependencies"]["zod"] = dependency
            release.write_json(self.root / "package.json", self.package)
            with self.subTest(dependency=dependency), self.assertRaises(ValueError):
                release.prepare(self.root, "v0.5.5")

    def test_unexported_view_path_is_refused(self):
        self.package["dependencies"][release.LOCAL_DEPENDENCY] = "file:../screen/pilot"
        release.write_json(self.root / "package.json", self.package)
        with self.assertRaises(ValueError):
            release.prepare(self.root, "v0.5.5")

    def test_tarball_receipt_detects_changed_bytes(self):
        tarball = self.root / "fixture.tgz"
        tarball.write_bytes(b"verified artifact")
        output = self.root / "receipt.json"
        release.receipt(tarball, output)
        receipt = release.read_json(output)
        self.assertEqual(receipt["sha256"], release.hashlib.sha256(tarball.read_bytes()).hexdigest())
        tarball.write_bytes(b"replaced artifact")
        self.assertNotEqual(receipt["sha256"], release.hashlib.sha256(tarball.read_bytes()).hexdigest())

    def test_native_binaries_and_esbuild_are_refused(self):
        release.prepare(self.root, "v0.5.5")
        for name, content in (("addon.node", b"native"), ("helper", b"\xcf\xfa\xed\xfe"),
                              ("helper", b"\x7fELF"), ("esbuild/index.js", b"export {}")):
            target = self.root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            with self.subTest(name=name, content=content), self.assertRaises(ValueError):
                release.verify_portable(self.root)
            target.unlink()

    def test_javascript_only_package_is_accepted_without_install_hooks(self):
        release.prepare(self.root, "v0.5.5")
        (self.root / "server.js").write_text("export default () => {}")
        release.verify_portable(self.root)
        package = release.read_json(self.root / "package.json")
        package["scripts"] = {"postinstall": "esbuild"}
        release.write_json(self.root / "package.json", package)
        with self.assertRaises(ValueError):
            release.verify_portable(self.root)

    def test_hoisted_native_dependency_is_also_refused(self):
        plugin = self.root / "node_modules" / "plugin"
        plugin.mkdir(parents=True)
        release.write_json(plugin / "package.json", {})
        sibling = plugin.parent / "native-dependency"
        sibling.mkdir()
        (sibling / "addon.node").write_bytes(b"native add-on")
        with self.assertRaises(ValueError):
            release.verify_portable(plugin)

    def test_registry_processing_is_retried_and_exact_tarball_is_checked(self):
        tarball = self.root / "fixture.tgz"
        tarball.write_bytes(b"verified package")
        package = {"name": release.NAME, "version": "0.5.5", "dist": {
            "shasum": release.hashlib.sha1(tarball.read_bytes()).hexdigest(), "integrity": "fixture"}}
        pending = release.urllib.error.HTTPError("https://registry.npmjs.org", 404, "processing", {}, None)
        with patch.object(release.urllib.request, "urlopen", side_effect=[
                pending, io.BytesIO(json.dumps(package).encode())]), patch.object(release.time, "sleep") as sleep:
            release.wait_registry("v0.5.5", tarball, 30)
            sleep.assert_called_once()
        package["dist"]["shasum"] = "wrong artifact"
        with patch.object(release.urllib.request, "urlopen", return_value=io.BytesIO(json.dumps(package).encode())):
            with self.assertRaises(ValueError):
                release.wait_registry("v0.5.5", tarball, 30)

    def test_oidc_probe_never_logs_credentials_or_publishes(self):
        environment = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://example.invalid/oidc?api-version=2",
                       "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "request-secret-fixture",
                       "GITHUB_WORKFLOW_REF": "SolomonikVik/svaib-bb/.github/workflows/publish-npm.yml@refs/heads/main"}
        output = io.StringIO()
        replies = [io.BytesIO(b'{"value":"identity-secret-fixture"}'),
                   io.BytesIO(b'{"token_type":"oidc","token":"npm-secret-fixture","expires":"fixture"}')]
        with patch.dict(release.os.environ, environment, clear=True), \
                patch.object(release.urllib.request, "urlopen", side_effect=replies) as request, \
                redirect_stdout(output):
            release.check_oidc()
        result = json.loads(output.getvalue())
        self.assertFalse(result["published"])
        self.assertEqual(result["oidcExchange"], "accepted")
        self.assertNotIn("secret-fixture", output.getvalue())
        first, second = [call.args[0] for call in request.call_args_list]
        self.assertIn("audience=npm%3Aregistry.npmjs.org", first.full_url)
        self.assertEqual(second.method, "POST")
        self.assertTrue(second.full_url.endswith("/oidc/token/exchange/package/" + release.NAME))

    def test_oidc_failure_reports_status_without_response_or_credentials(self):
        environment = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://example.invalid/oidc",
                       "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "request-secret-fixture"}
        error = release.urllib.error.HTTPError("https://example.invalid", 401, "secret-fixture", {}, None)
        with patch.dict(release.os.environ, environment, clear=True), \
                patch.object(release.urllib.request, "urlopen", side_effect=error):
            with self.assertRaises(SystemExit) as caught:
                release.check_oidc()
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertNotIn("secret-fixture", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
