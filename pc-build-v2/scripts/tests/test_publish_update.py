from contextlib import redirect_stdout
from datetime import date
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location("publish_update", Path(__file__).parents[1] / "publish_update.py")
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class PublisherTests(unittest.TestCase):
    def test_automatic_next_version_and_unpublished_version(self):
        self.assertEqual(publisher.select_version("0.1.21", "0.1.21", None), "0.1.22")
        self.assertEqual(publisher.select_version("0.2.0", "0.1.21", None), "0.2.0")
        self.assertEqual(publisher.select_version("0.1.21", None, None), "0.1.21")

    def test_public_manifest_uses_the_publisher_agent(self):
        response = Mock()
        response.read.return_value = b'{"version":"0.1.21","schemaVersion":1,"channel":"stable"}'
        with patch.object(publisher.urllib.request, "urlopen") as download:
            download.return_value.__enter__.return_value = response
            self.assertEqual(publisher.fetch_public_manifest()["version"], "0.1.21")
            request = download.call_args.args[0]
            self.assertEqual(request.get_header("User-agent"), "CRToolsPublisher/1.0")

    def test_rejects_replayed_versions_and_shell_arguments(self):
        for current, public, requested in [
            ("0.1.21", "0.1.22", None), ("0.1.21", "0.1.21", "0.1.21"),
            ("0.1.21", "0.1.20", "0.1.19"), ("0.1.21", None, "1.2.3 & echo secret"),
        ]:
            with self.subTest(requested=requested), self.assertRaises(publisher.PublishError):
                publisher.select_version(current, public, requested)

    def test_release_refuses_dirty_or_unsynchronized_main(self):
        for values in [["work/task"], ["main", " M source.ts"], ["main", "", "", "abc", "def"]]:
            runner = Mock()
            runner.git.side_effect = values
            with self.subTest(values=values), self.assertRaises(publisher.PublishError):
                publisher.assert_release_source(runner, Path("repository"))

    def test_failed_check_stops_before_runtime_build_or_upload(self):
        runner = Mock()
        runner.run.return_value = "v22.17.0"
        with tempfile.TemporaryDirectory() as directory:
            runner.root = Path(directory)
            python = runner.root / ".venv/Scripts/python.exe"
            python.parent.mkdir(parents=True)
            python.touch()
            runner.npm.side_effect = [None, None, publisher.PublishError("typecheck failed")]
            with patch.object(publisher, "windows_archive_tool", return_value=Path("7z.exe")), \
                    self.assertRaises(publisher.PublishError):
                runner.environment = {}
                publisher.build_local(runner)
        self.assertNotIn("runtime:build", str(runner.npm.call_args_list))
        runner.gh.assert_not_called()

    def test_skip_e2e_skips_only_the_desktop_suite_and_says_so(self):
        runner = Mock()
        runner.run.return_value = "v22.17.0"
        with tempfile.TemporaryDirectory() as directory:
            runner.root = Path(directory)
            for path in [".venv/Scripts/python.exe", "resources/python-runtime/python.exe",
                         "resources/runtime-integrity.json"]:
                (runner.root / path).parent.mkdir(parents=True, exist_ok=True)
                (runner.root / path).touch()
            (runner.root / "package.json").write_text('{"version": "1.2.3"}', "utf-8")
            release = runner.root / "release"
            (release / "win-unpacked/resources").mkdir(parents=True)
            (release / "CR_Tools_V2_Setup_1.2.3.exe").write_bytes(b"MZinstaller")
            (release / "win-unpacked/resources/app-version.json").write_text(
                '{"version": "1.2.3"}', "utf-8")
            runner.environment = {}
            with patch.object(publisher, "windows_archive_tool", return_value=Path("7z.exe")):
                checks = publisher.build_local(runner, skip_e2e=True)
        self.assertNotIn("test:e2e:windows", str(runner.npm.call_args_list))
        self.assertIn("build:unpacked", str(runner.npm.call_args_list))
        self.assertEqual(checks, [publisher.E2E_SKIPPED if name == publisher.E2E_CHECK else name
                                  for name in publisher.CHECKS])

    def test_receipt_matches_saved_artifact_and_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "release").mkdir()
            (root / "resources").mkdir()
            (root / "package.json").write_text('{"version":"0.1.22"}', "utf-8")
            artifact = root / "release/CR_Tools_V2_Setup_0.1.22.exe"
            artifact.write_bytes(b"MZlocal installer")
            (root / "resources/runtime-integrity.json").write_text("{}", "utf-8")
            receipt = publisher.save_receipt(root, root / "published", "a" * 40,
                                             "29d970c1-fc4f-4bea-a767-8f108d3b8739", publisher.CHECKS)
            self.assertEqual(receipt["artifact"]["sha512"], publisher.file_hash(root / "published" / artifact.name))
            artifact.write_bytes(b"MZchanged after export")
            self.assertNotEqual(receipt["artifact"]["sha512"], publisher.file_hash(artifact))

    def test_public_verification_rejects_other_installer_without_downloading(self):
        receipt = {"version": "0.1.22", "artifact": {"fileName": "CR_Tools_V2_Setup_0.1.22.exe",
                   "size": 10, "sha512": "a" * 128}}
        manifest = {"version": "0.1.22", "artifact": {"fileName": "other.exe", "size": 10}}
        with patch.object(publisher, "fetch_public_manifest", return_value=manifest), \
                patch.object(publisher.urllib.request, "urlopen") as download:
            with self.assertRaises(publisher.PublishError):
                publisher.verify_public_artifact(receipt)
            download.assert_not_called()

    def setting(self, value):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        (root / "scripts").mkdir()
        (root / publisher.OLD_DOMAIN_SETTING).write_text(json.dumps(value), "utf-8")
        return root

    def test_only_the_setting_ends_publication_to_the_old_domain(self):
        on, off = self.setting({"oldDomain": "on"}), self.setting({"oldDomain": "off"})
        self.assertTrue(publisher.old_domain_is_served(on, date(2027, 1, 23)))
        with self.assertRaisesRegex(publisher.PublishError, "old-domain off"):
            publisher.old_domain_is_served(on, date(2027, 1, 24))
        self.assertFalse(publisher.old_domain_is_served(off, date(2027, 1, 10)))
        self.assertFalse(publisher.old_domain_is_served(off, date(2027, 2, 1)))
        for broken in ({}, {"oldDomain": False}, {"oldDomain": "on", "other": 1}, []):
            with self.subTest(broken=broken), self.assertRaises(publisher.PublishError):
                publisher.old_domain_is_served(self.setting(broken), date(2027, 1, 10))
        publisher.old_domain_setting(publisher.ROOT)

    def release(self, root, fetch, mode="release", version=None, today=date(2027, 1, 10), **options):
        args = Mock(mode=mode, version=version, plan=True, yes=False, skip_e2e=False, critical=False)
        args.configure_mock(**options)
        (root / "package.json").write_text('{"version":"0.2.0"}', "utf-8")
        runner = Mock(root=root)
        runner.git.return_value = "main"
        output = io.StringIO()
        with patch.object(publisher, "fetch_public_manifest", side_effect=fetch), \
                patch.object(publisher, "assert_release_source", return_value="a" * 40), \
                patch.object(publisher, "date", wraps=date) as clock, \
                patch.object(publisher.shutil, "which", return_value="tool"), \
                patch.object(publisher.sys, "platform", "win32"), redirect_stdout(output):
            clock.today.return_value = today
            publisher.publish(args, runner)
        return output.getvalue(), runner

    def test_unavailable_old_domain_stops_the_release_and_is_not_a_finished_move(self):
        def fetch(answer):
            def fetched(base=publisher.PUBLIC_BASE):
                if base != publisher.OLD_DOMAIN_BASE:
                    return None
                if isinstance(answer, Exception):
                    raise answer
                return answer
            return fetched
        root = self.setting({"oldDomain": "on"})
        for answer in (None, publisher.PublishError("Public update manifest returned HTTP 410."),
                       publisher.urllib.error.URLError("timed out"), ValueError("not JSON")):
            with self.subTest(answer=answer), \
                    self.assertRaisesRegex(publisher.PublishError, "does not mean the move is finished"):
                self.release(root, fetch(answer))
        self.assertEqual(publisher.old_domain_setting(root), "on")
        output, _ = self.release(root, fetch({"version": "0.1.35"}))
        self.assertIn(f"{publisher.PUBLIC_BASE}, {publisher.OLD_DOMAIN_BASE}", output)

    def test_after_the_switch_the_old_domain_is_never_contacted(self):
        asked = []

        def fetch(base=publisher.PUBLIC_BASE):
            asked.append(base)
            return {"version": "0.1.36"}
        root = self.setting({"oldDomain": "off"})
        for today in (date(2027, 1, 20), date(2027, 2, 1)):
            output, _ = self.release(root, fetch, today=today)
            self.assertNotIn("artcsworld", output)
        self.assertEqual(set(asked), {publisher.PUBLIC_BASE})
        state = {"bases": [publisher.PUBLIC_BASE, publisher.OLD_DOMAIN_BASE]}
        with redirect_stdout(io.StringIO()):
            self.assertEqual(publisher.bases_to_verify(state, root), [publisher.PUBLIC_BASE])

    def test_switch_needs_the_same_release_at_both_addresses(self):
        def manifest(version, digest="x"):
            return {"version": version, "artifact": {"sha512": digest}}

        def fetch(old, new):
            return lambda base=publisher.PUBLIC_BASE: old if base == publisher.OLD_DOMAIN_BASE else new
        root = self.setting({"oldDomain": "on"})
        for old, new in [(manifest("0.1.35"), manifest("0.2.0")), (manifest("0.1.35"), None),
                         (manifest("0.2.0"), manifest("0.2.0", "other")), (None, manifest("0.2.0"))]:
            with self.subTest(old=old, new=new), self.assertRaises(publisher.PublishError):
                self.release(root, fetch(old, new), "old-domain", "off")
        same = fetch(manifest("0.2.0"), manifest("0.2.0"))
        output, runner = self.release(root, same, "old-domain", "off")
        self.assertIn("on -> off", output)
        self.assertNotIn("push", str(runner.git.call_args_list))
        # After the domain is gone nobody asks it, and it cannot be turned on again.
        output, _ = self.release(root, None, "old-domain", "off", today=date(2027, 1, 24))
        self.assertIn("on -> off", output)
        with self.assertRaisesRegex(publisher.PublishError, "no longer ours"):
            self.release(self.setting({"oldDomain": "off"}), None, "old-domain", "on", today=date(2027, 1, 24))

    def test_switch_and_its_return_are_commits_on_main(self):
        with tempfile.TemporaryDirectory() as directory:
            origin, work = Path(directory) / "origin.git", Path(directory) / "work"
            environment = {"GIT_CONFIG_GLOBAL": publisher.os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
                           "GIT_AUTHOR_NAME": "test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
                           "GIT_COMMITTER_NAME": "test", "GIT_COMMITTER_EMAIL": "test@example.invalid"}
            with patch.dict(publisher.os.environ, environment):
                runner = publisher.Runner(work / "pc-build-v2", Path(directory) / "log.txt")
                if publisher.shutil.which("git.exe") is None:
                    runner.git = lambda *args, cwd=None: runner.run(["git", *args], cwd=cwd, capture=True)
                runner.git("init", "--quiet", "--bare", "-b", "main", str(origin), cwd=Path(directory))
                runner.git("clone", "--quiet", str(origin), str(work), cwd=Path(directory))
                runner.git("checkout", "--quiet", "-B", "main", cwd=work)
                (runner.root / "scripts").mkdir(parents=True)
                (runner.root / publisher.OLD_DOMAIN_SETTING).write_text('{ "oldDomain": "on" }\n', "utf-8")
                runner.git("add", ".", cwd=work)
                runner.git("commit", "--quiet", "-m", "start", cwd=work)
                runner.git("push", "--quiet", "origin", "main", cwd=work)
                published = {"version": "0.2.0", "artifact": {"sha512": "x"}}
                for value in ("off", "on"):
                    args = Mock(version=value, plan=False, yes=True)
                    with patch.object(publisher, "fetch_public_manifest", return_value=published), \
                            patch.object(publisher, "date", wraps=date) as clock, \
                            redirect_stdout(io.StringIO()):
                        clock.today.return_value = date(2027, 1, 19)
                        publisher.switch_old_domain(args, runner)
                    self.assertEqual(publisher.old_domain_setting(runner.root), value)
                    self.assertEqual(runner.git("rev-parse", "HEAD", cwd=work),
                                     runner.git("rev-parse", "main", cwd=origin))
                    self.assertEqual(runner.git("status", "--porcelain", cwd=work), "")
                self.assertEqual(len(runner.git("worktree", "list", cwd=work).splitlines()), 1)

    def test_version_is_newer_than_both_addresses(self):
        newest = publisher.newest_published([None, {"version": "0.1.35"}])
        self.assertEqual(newest, "0.1.35")
        self.assertEqual(publisher.newest_published([{"version": "0.1.9"}, {"version": "0.1.10"}]), "0.1.10")
        self.assertIsNone(publisher.newest_published([None]))
        with self.assertRaises(publisher.PublishError):
            publisher.select_version("0.1.35", newest, "0.1.35")

    def test_test_channel_receipt_never_passes_for_a_release(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("release-test", "resources"):
                (root / name).mkdir()
            (root / "package.json").write_text('{"version":"0.1.35"}', "utf-8")
            (root / "release-test/CR_Tools_V2_Setup_9.0.1.exe").write_bytes(b"MZtest")
            (root / "resources/runtime-integrity.json").write_text("{}", "utf-8")
            receipt = publisher.save_receipt(root, root / "published", "a" * 40, "id",
                                             publisher.TEST_CHECKS, mode="channel-test", version="9.0.1")
        self.assertEqual((receipt["mode"], receipt["version"]), ("channel-test", "9.0.1"))
        self.assertRegex(receipt["builtAt"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")

    def test_release_environment_never_carries_the_test_channel(self):
        with patch.dict(publisher.os.environ, {"CR_TOOLS_TEST_UPDATES_ORIGIN": "http://127.0.0.1"}):
            runner = publisher.Runner(Path("."), Path("unused.log"))
        self.assertNotIn("CR_TOOLS_TEST_UPDATES_ORIGIN", runner.environment)

    def test_workflows_work_in_a_private_repository_on_the_free_plan(self):
        workflows = Path(__file__).parents[3] / ".github/workflows"
        for name in ("pc-build-v2-local-publish.yml", "build-and-publish.yml"):
            source = (workflows / name).read_text("utf-8")
            self.assertNotRegex(source, r"(?m)^\s+environment:")
            self.assertEqual(source.count("upload-artifact@"), source.count("retention-days: 1"), name)

    def test_only_one_workflow_can_publish_v2(self):
        repository = Path(__file__).parents[3]
        signing = [path.name for path in (repository / ".github/workflows").iterdir()
                   if "CR_TOOLS_V2_UPDATE_PRIVATE_KEY_B64" in path.read_text("utf-8")
                   or "promote-update.sh" in path.read_text("utf-8")]
        self.assertEqual(signing, [publisher.WORKFLOW])
        self.assertIn("scripts/update-addresses.json",
                      (repository / ".github/workflows" / publisher.WORKFLOW).read_text("utf-8"))
        self.assertFalse((repository / "pc-build-v2/publish-update.sh").exists())

    def test_no_shell_is_used_for_npm(self):
        runner = publisher.Runner(Path("."), Path("unused.log"))
        runner.run = Mock()
        with patch.object(publisher.shutil, "which", return_value="C:/Node Space/npm.cmd"), \
                patch.object(Path, "is_file", return_value=True):
            runner.npm("run", "build")
        self.assertEqual(runner.run.call_args.args[0], ["node.exe", str(Path("C:/Node Space/node_modules/npm/bin/npm-cli.js")), "run", "build"])

    def test_archive_tool_rejects_x86_and_accepts_x64(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / "7-Zip/7z.exe"
            archive.parent.mkdir()
            header = bytearray(128)
            header[:2] = b"MZ"
            header[0x3C:0x40] = (64).to_bytes(4, "little")
            header[64:70] = b"PE\0\0\x4c\x01"
            archive.write_bytes(header)
            with patch.dict(publisher.os.environ, {"ProgramFiles": directory}), \
                    patch.object(publisher.shutil, "which", return_value=None):
                with self.assertRaises(publisher.PublishError):
                    publisher.windows_archive_tool()
                header[68:70] = b"\x64\x86"
                archive.write_bytes(header)
                self.assertEqual(publisher.windows_archive_tool(), archive.resolve())


if __name__ == "__main__":
    unittest.main()
