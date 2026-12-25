"""Tests for scripts/release.py.

Nothing here may reach git, npm or GitHub: a release script under test must not
be able to release. Every test starts with subprocess and urlopen replaced by
stubs that fail, and then mocks only the calls it expects.
"""

import importlib.util
import io
import json
import subprocess
import sys
import unittest
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("release", ROOT / "scripts" / "release.py")
release = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(release)

TAG_SHA = "a" * 40
OLD_SHA = "b" * 40
ALIAS_SHA = "c" * 40


class Offline(unittest.TestCase):
    def setUp(self):
        self.patch(subprocess, "run", side_effect=AssertionError("unmocked subprocess call"))
        self.patch(urllib.request, "urlopen", side_effect=AssertionError("unmocked network call"))
        self.patch(release.time, "sleep")
        self.output = io.StringIO()
        redirect = redirect_stdout(self.output)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    def patch(self, target, name, **kwargs):
        patcher = mock.patch.object(target, name, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()


class SiteVersionSpots(Offline):
    def test_every_pattern_matches_its_expected_count_in_the_current_files(self):
        for path, pattern, _, expected in release.SITE_VERSION_SPOTS:
            with self.subTest(file=path.name, pattern=pattern.pattern):
                hits = len(pattern.findall(path.read_text(encoding="utf-8")))
                self.assertEqual(hits, expected)

    def test_a_new_version_is_written_into_every_occurrence(self):
        written = {}
        self.patch(Path, "write_text", autospec=True,
                   side_effect=lambda path, text, **_: written.__setitem__(path.name, text))
        release.sync_site_version("99.0.0")
        self.assertEqual(written["index.html"].count("LunarWerxs/NormWind@v99"), 2)
        self.assertIn('"softwareVersion": "99.0.0"', written["index.html"])


class ChangelogEntry(Offline):
    ENTRY = ("<details>\n<summary><strong>v9.9.9</strong>: {date} · Things</summary>\n\n<br/>\n\n"
             "- one change\n\n</details>\n")

    def notes(self, date):
        self.patch(Path, "read_text", return_value=self.ENTRY.format(date=date))
        subprocess.run.side_effect = None
        subprocess.run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
        return release.release_notes_from_readme("9.9.9")

    def test_an_entry_still_marked_unreleased_is_refused(self):
        with self.assertRaises(SystemExit) as stopped:
            self.notes("unreleased")
        self.assertIn("release date", str(stopped.exception))

    def test_a_dated_entry_is_used(self):
        self.assertIn("one change", self.notes("2026-01-02"))


class MajorAlias(Offline):
    def move(self, new_version, alias_version, alias_sha=ALIAS_SHA):
        calls = []

        def fake_run(cmd, **_):
            calls.append(cmd)
            return TAG_SHA if cmd[1] == "rev-list" else ""

        self.patch(release, "run", side_effect=fake_run)
        self.patch(release, "_remote_ref_sha", return_value=alias_sha)
        subprocess.run.side_effect = None
        subprocess.run.return_value = mock.Mock(
            returncode=0, stdout=json.dumps({"version": alias_version}), stderr="")
        release.move_major_alias(new_version, "token")
        return [c for c in calls if c[1] in ("push", "tag")]

    def test_does_not_move_backwards(self):
        self.assertEqual(self.move("4.1.1", "4.1.2"), [])
        self.assertIn("left alone", self.output.getvalue())

    def test_compares_numbers_not_text(self):
        self.assertEqual(self.move("4.9.0", "4.10.0"), [])

    def test_moves_forwards(self):
        self.assertIn(["git", "push", "origin", "refs/tags/v4", "--force"], self.move("4.1.3", "4.1.2"))

    def test_rerun_for_the_current_version_works(self):
        self.assertNotIn("push", [c[1] for c in self.move("4.1.2", "4.1.2", alias_sha=TAG_SHA)])
        self.assertIn("already points at", self.output.getvalue())

    def test_creates_an_alias_origin_does_not_have(self):
        self.assertIn("push", [c[1] for c in self.move("5.0.0", "", alias_sha="")])


def workflow_run(run_id, sha, status="completed", conclusion="success", number=None):
    return {
        "id": run_id, "run_number": number or run_id, "name": "Release", "head_sha": sha,
        "status": status, "conclusion": conclusion, "html_url": f"https://example.test/{run_id}",
    }


class Workflow(Offline):
    def setUp(self):
        super().setUp()
        self.patch(release, "run", return_value=TAG_SHA)
        self.on_npm = self.patch(release, "npm_has_version", return_value=False)

    def github(self, *runs):
        def fake_api(method, path, body, token, **_):
            if "/actions/runs?" in path:
                return {"workflow_runs": list(runs)}
            return next(r for r in runs if path.endswith(f"/{r['id']}"))

        return self.patch(release, "github_api", side_effect=fake_api)

    def test_the_run_is_matched_by_commit_not_by_name(self):
        self.github(
            workflow_run(1, OLD_SHA, conclusion="failure", number=9),
            workflow_run(2, TAG_SHA, number=8),
        )
        self.on_npm.return_value = True
        release.await_actions_publish("4.1.3", "token")
        self.assertIn("https://example.test/2", self.output.getvalue())
        self.assertNotIn("https://example.test/1", self.output.getvalue())

    def test_local_publish_refuses_while_a_run_is_active(self):
        for status in ("queued", "in_progress", "waiting"):
            with self.subTest(status=status):
                self.github(workflow_run(1, TAG_SHA, status=status, conclusion=None))
                with self.assertRaises(SystemExit) as stopped:
                    release.local_publish_needed("4.1.3", "token")
                self.assertIn(status, str(stopped.exception))

    def test_local_publish_waits_for_the_run_of_a_just_pushed_tag(self):
        listings = [[], [workflow_run(1, TAG_SHA, status="queued", conclusion=None)]]
        self.patch(release, "release_workflow_runs", side_effect=listings)
        with self.assertRaises(SystemExit):
            release.local_publish_needed("4.1.3", "token")

    def test_local_publish_goes_ahead_after_a_failed_run(self):
        self.github(workflow_run(1, TAG_SHA, conclusion="failure"))
        self.assertTrue(release.local_publish_needed("4.1.3", "token"))

    def test_local_publish_goes_ahead_when_no_run_appears(self):
        self.github()
        self.assertTrue(release.local_publish_needed("4.1.3", "token"))

    def test_local_publish_is_skipped_when_npm_has_the_version(self):
        self.github(workflow_run(1, TAG_SHA))
        self.on_npm.return_value = True
        self.assertFalse(release.local_publish_needed("4.1.3", "token"))

    def test_local_publish_refuses_after_a_successful_run(self):
        self.github(workflow_run(1, TAG_SHA))
        with self.assertRaises(SystemExit):
            release.local_publish_needed("4.1.3", "token")

    def test_publish_locally_is_wired_to_the_check(self):
        self.patch(sys, "argv", new=["release.py", "4.1.3", "--publish-locally", "--release-notes", "n"])
        self.patch(release, "load_env", return_value={"NODE_AUTH_TOKEN": "t"})
        self.patch(release, "gh_cli_token_fallback", return_value="token")
        for name in ("assert_git_state", "assert_github_credentials", "assert_ci_passed",
                     "bump_version", "npm_dry_run", "git_commit_tag_push"):
            self.patch(release, name)
        publish = self.patch(release, "npm_publish")
        self.github(workflow_run(1, TAG_SHA, status="in_progress", conclusion=None))
        with self.assertRaises(SystemExit):
            release.main()
        publish.assert_not_called()


if __name__ == "__main__":
    unittest.main()
