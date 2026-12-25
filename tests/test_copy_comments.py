"""Versioning tests using temporary SQLite stores and local socket pairs only."""
import base64
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock
from urllib.parse import urlencode

from test_server import Client, MOVIE, SOUND, box, server, uid


VIDEO = box(b"ftyp", b"isom0000") + box(b"moov", b"track") + box(b"mdat", b"clip")


class VersionTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = server.Store(self.root)
        self.admin = Client(self.store, self.store.key.decode())
        project = self.admin.request("POST", "/api/projects", {"title": "Project"}, status=201)
        self.guest = Client(self.store, project["token"])
        self.pid = project["id"]
        self.path = "/api/projects/" + self.pid
        self.v1 = self.upload("v1")
        self.v2 = self.upload("v2", sourceId=self.v1, fps=30)
        self.comments = self.path + "/comments"

    def upload(self, version, status=201, client=None, path=None, **options):
        meta = dict(title="Channel", fps=25, version=version, filename="Channel.mp4", duration=10)
        meta.update(options)
        url = (path or self.path) + "/videos?" + urlencode(meta)
        result = (client or self.admin).request("POST", url, VIDEO, {"Content-Type": "video/mp4"}, status)
        return result.get("id")

    def note(self, client=None, **changes):
        note = dict(id=uid(), text="Move left", author="Alex", frame=27, endFrame=63, videoId=self.v1)
        note.update(changes)
        return (client or self.guest).request("POST", self.comments, note, status=201)

    def transfer(self, ids, source=None, target=None, status=200, client=None, headers=None):
        url = self.path + "/videos/" + (target or self.v2) + "/copy-comments"
        return (client or self.admin).request("POST", url, {"sourceId": source or self.v1, "ids": ids},
                                              headers, status)

    def notes(self, version, client=None):
        return [r for r in (client or self.admin).request("GET", self.path)["comments"]
                if r["videoId"] == version]

    def test_nested_thread_attachments_authorship_and_independence(self):
        root = self.note(strokes=[{"tool": "rect", "width": .01, "color": "#aabbcc",
                                   "points": [[.1, .2], [.8, .9]]}])
        reply = self.note(self.admin, parentId=root["id"], text="Listen", author="Kim",
                          frame=75, endFrame=None, voice={"mime": "audio/webm", "duration": 1.75,
                                                          "data": base64.b64encode(SOUND).decode()})
        nested = self.note(parentId=reply["id"], text="Yes")
        self.note(text="Leave in the previous version")
        self.admin.request("PATCH", self.comments + "/" + root["id"], {"resolved": True})
        result = self.transfer([root["id"]])
        self.assertEqual((result["copied"], result["skipped"]), (1, 0))
        first, second, third = result["comments"]
        self.assertTrue(first["resolved"])
        self.assertEqual([r["mine"] for r in result["comments"]], [False, True, False])
        self.assertEqual([r["mine"] for r in self.notes(self.v2, self.guest)], [True, False, True])
        for before, after in zip([root, reply, nested], result["comments"]):
            self.assertNotEqual(before["id"], after["id"])
            self.assertEqual(after["copiedFrom"], before["id"])
            self.assertEqual(after["videoId"], self.v2)
            for name in ("created", "author", "strokes", "voice", "text"):
                self.assertEqual(before[name], after[name])
        self.assertIsNone(first["parentId"])
        self.assertEqual(second["parentId"], first["id"])
        self.assertEqual(third["parentId"], second["id"])
        self.assertEqual((first["frame"], first["endFrame"]), (32, 76))
        self.assertEqual((second["frame"], second["endFrame"]), (90, None))
        self.guest.request("PATCH", self.comments + "/" + second["id"], {"text": "No"}, status=403)
        self.guest.request("PATCH", self.comments + "/" + first["id"], {"text": "Change"})
        self.assertEqual(self.notes(self.v1)[0]["text"], root["text"])
        self.admin.request("DELETE", self.comments + "/" + reply["id"])
        self.assertEqual(self.guest.request("GET", f"/voice/{self.pid}/{second['id']}"), SOUND)
        self.assertEqual(self.transfer([root["id"]]), {"copied": 0, "skipped": 1, "comments": []})

    def test_idempotent_concurrent_retries_and_partial_repeat(self):
        a, b = self.note(), self.note()
        def copy(_):
            return self.transfer([a["id"]], client=Client(self.store, self.admin.bearer))
        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(copy, range(4)))
        self.assertEqual(sum(r["copied"] for r in responses), 1)
        self.assertEqual(sum(r["skipped"] for r in responses), 3)
        self.admin.store = server.Store(self.root)
        result = self.transfer([a["id"], b["id"]])
        self.assertEqual((result["copied"], result["skipped"]), (1, 1))
        self.assertEqual([r["copiedFrom"] for r in result["comments"]], [b["id"]])
        self.assertEqual(len(self.notes(self.v2)), 2)

    def test_all_or_nothing_if_reply_or_end_out_of_bounds(self):
        short = self.upload("v3", duration=3.0, fps=24)
        good = self.note()
        bad = self.note()
        self.note(frame=51, endFrame=75, parentId=bad["id"])
        self.transfer([good["id"], bad["id"]], target=short, status=409)
        self.assertEqual(self.notes(short), [])
        late = self.note(frame=114, endFrame=None)
        self.transfer([good["id"], late["id"]], target=short, status=409)
        self.assertEqual(self.notes(short), [])
        self.assertEqual(self.transfer([good["id"]], target=short)["copied"], 1)

    def test_rounding_matches_player_and_rejects_nonexistent_frame(self):
        slow = self.upload("v3", fps=12.5)
        a = self.note(frame=1, endFrame=5)
        note = self.transfer([a["id"]], target=slow)["comments"][0]
        self.assertEqual((note["frame"], note["endFrame"]), (1, 3))
        # 9.96s rounds to frame 125, but a 10s clip only has frames 0–124.
        b = self.note(frame=249, endFrame=None)
        self.transfer([b["id"]], target=slow, status=409)
        self.assertEqual(len(self.notes(slow)), 1)

    def test_limits_and_db_rollback_leave_no_incomplete_copy(self):
        a = self.note(voice={"mime": "audio/webm", "duration": 1.75,
                             "data": base64.b64encode(SOUND).decode()})
        b = self.note()
        roots = [a["id"], b["id"]]
        for limit in ("MAX_COPY_AUDIO", "MAX_COPY_TEXT"):
            with mock.patch.object(server, limit, 1):
                self.transfer(roots, status=413)
        # Inject a failure after the first voice has been written.
        with mock.patch.object(server, "comment_obj", side_effect=[{}, server.Error(507, "No space")]):
            self.transfer(roots, status=507)
        self.assertEqual(self.notes(self.v2), [])
        self.assertEqual(self.store.reserved, 0)
        with self.store.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM voices").fetchone()[0], 1)
        self.assertEqual(self.transfer(roots)["copied"], 2)

    def test_scope_and_validation(self):
        root = self.note()["id"]
        reply = self.note(parentId=root)["id"]
        self.transfer([root], client=self.guest, status=403)
        self.transfer([root], headers={"X-Role":"review"}, status=403)
        self.transfer([root], target=self.v1, status=409)
        self.transfer([root], source=self.v2, target=self.v1, status=409)
        self.transfer([root], target=self.upload("v1", title="Other"), status=409)
        self.transfer([root], source=uid(), status=404)
        self.transfer([root], target=uid(), status=404)
        self.transfer([root, uid()], status=404)
        other = self.admin.request("POST", "/api/projects", {"title": "Another project"}, status=201)
        movie = self.upload("v1", path="/api/projects/" + other["id"])
        self.transfer([root], target=movie, status=404)
        for bad in [None, [], root, [root, root], [reply], [False], [[]]]:
            self.transfer(bad, status=400)
        self.transfer([uid() for _ in range(501)], status=413)
        with mock.patch.object(server, "MAX_COPY_COMMENTS", 1):
            self.transfer([root], status=413)
        self.assertEqual(self.notes(self.v2), [])

    def test_restore_copied_comment_and_unique_source(self):
        root = self.note()["id"]
        copy = self.transfer([root])["comments"][0]
        path = self.comments + "/" + copy["id"]
        deleted = self.guest.request("DELETE", path)
        restored = self.guest.request("POST", path + "/restore", {"undo": deleted["undo"]})
        self.assertEqual(restored["copiedFrom"], root)
        self.assertEqual(self.transfer([root])["skipped"], 1)
        deleted = self.guest.request("DELETE", path)
        self.assertEqual(self.transfer([root])["copied"], 1)
        self.guest.request("POST", path + "/restore", {"undo": deleted["undo"]}, status=409)
        self.assertEqual(len(self.notes(self.v2)), 1)

    def test_duplicate_upload_wrong_title_and_stale_base(self):
        self.upload("v1", status=409)
        self.upload(" V2 ", status=409)
        self.upload("v3", sourceId=self.v1, status=409)
        self.upload("v3", sourceId=uid(), status=409)
        self.upload("v3", sourceId=self.v2, title="Rename", status=409)
        self.upload("v3", sourceId="", status=400)
        self.upload("v3", sourceId=self.v2)
        self.assertEqual(len(list(self.store.media.iterdir())), 3)

    def test_conflict_with_upload_already_in_flight(self):
        query = urlencode(dict(title="Channel", duration=10, version="v1"))
        self.admin.request("POST", self.path + "/videos?" + query, MOVIE,
                           {"Content-Type": "video/mp4"}, status=409)
        self.assertEqual(len(list(self.store.media.iterdir())), 2)

    def test_simultaneous_uploads_cannot_reuse_base(self):
        barrier = threading.Barrier(2)
        original = server.mp4_ok
        def synchronise(*args):
            barrier.wait(timeout=4)
            return original(*args)
        def upload(version):
            return self.upload(version, (201, 409), sourceId=self.v2,
                               client=Client(self.store, self.admin.bearer))
        with mock.patch.object(server, "mp4_ok", synchronise), ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(upload, ("v3", "v4")))
        self.assertEqual(sum(bool(x) for x in results), 1)
        self.assertEqual(len(list(self.store.media.iterdir())), 3)

    def test_additive_migration_keeps_legacy_duplicates(self):
        root = self.note()
        with self.store.connect(write=True) as db:
            db.execute("UPDATE videos SET version='v1'")
            db.execute("DROP INDEX by_source")
            db.execute("ALTER TABLE comments DROP COLUMN copied_from")
        self.admin.store = server.Store(self.root)
        self.assertEqual(len(self.admin.request("GET", self.path)["project"]["videos"]), 2)
        self.assertIsNone(self.notes(self.v1)[0]["copiedFrom"])
        self.assertEqual(self.transfer([root["id"]])["copied"], 1)
        self.upload("v1", status=409)


if __name__ == "__main__":
    unittest.main()
