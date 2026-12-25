"""Undo tests use temporary stores and the existing in-process socket pair fixture."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_server as fixtures
from test_server import Client, SOUND, server, uid


class RestoreTest(unittest.TestCase):
    def setUp(self):
        fixtures.AppTest.setUp(self)
        fixtures.AppTest.make_video(self)
        self.item = self.comments + "/" + self.note["id"]
        self.restore = self.item + "/restore"
        self.sound = f"/voice/{self.pid}/{self.note['id']}"
        self.other = Client(self.store, self.token)

    def add(self, **fields):
        return self.client.request("POST", self.comments, dict(self.note, **fields), status=201)

    def delete(self, client=None, item=None):
        result = (client or self.client).request("DELETE", item or self.item)
        self.assertTrue(result["ok"])
        self.assertRegex(result["undo"], r"^[A-Za-z0-9_-]{43}$")
        return {"undo": result["undo"]}

    def notes(self):
        return self.client.request("GET", self.url)["comments"]

    def test_roundtrip_preserves_voice_status_strokes_and_edited_replies(self):
        self.add()
        self.owner.request("PATCH", self.item, {"resolved": True})
        expected = self.client.request("PATCH", self.item, {"text": "Change the color"})
        reply = dict(self.note, id=uid(), text="Agreed", parentId=expected["id"], voice=None)
        self.other.request("POST", self.comments, reply, status=201)
        token = self.delete()
        self.client.request("GET", self.sound, status=404)
        orphan, = self.notes()
        self.assertIsNone(orphan["parentId"])
        self.other.request("PATCH", self.comments + "/" + reply["id"], {"text": "Done"})
        self.assertEqual(self.client.request("POST", self.restore, token), expected)
        self.assertEqual(self.client.request("GET", self.sound), SOUND)
        parent, child = self.notes()
        self.assertEqual(parent, expected)
        self.assertEqual(child["text"], "Done")
        self.assertEqual(child["parentId"], expected["id"])
        self.assertFalse(child["mine"])
        self.client.request("POST", self.restore, token, status=410)
        # A retry with the original create request must still be idempotent.
        self.assertEqual(self.client.request("POST", self.comments, self.note), expected)

    def test_device_role_project_path_and_rotated_link(self):
        self.client = Client(self.store, device=False)
        self.client.login(self.token)
        expected = self.add(voice=None)
        token = self.delete()
        self.other.request("POST", self.restore, token, status=403)
        self.client.request("POST", self.restore, {"undo": uid()}, status=410)
        self.client.request("POST", self.restore, {}, status=400)
        self.client.request("POST", self.comments + "/other/restore", token, status=410)
        second = self.owner.request("POST", "/api/projects", {"title": "Second"}, status=201)
        self.owner.request("POST", self.restore.replace(self.pid, second["id"]), token, status=410)
        self.assertEqual(self.client.request("POST", self.restore, token), expected)
        second_token = self.delete()
        self.assertNotEqual(second_token, token)
        self.client.request("POST", self.restore, token, status=410)
        self.owner.request("POST", self.url + "/rotate", {})
        self.client.request("POST", self.restore, second_token, status=403)
        restored = self.owner.request("POST", self.restore, second_token)
        self.assertEqual(restored, dict(expected, mine=False))
        token = self.delete(self.owner)
        self.other.bearer = self.owner.request("GET", self.url)["project"]["token"]
        self.other.request("POST", self.restore, token, status=403)
        self.owner.request("POST", self.restore, token)

    def test_missing_or_reused_parent_and_reused_reply_id(self):
        root = self.add()
        child = self.add(id=uid(), parentId=root["id"])
        child_url = self.comments + "/" + child["id"]
        token = self.delete(item=child_url)
        self.delete()
        self.add(text="Completely different comment")
        restored = self.client.request("POST", child_url + "/restore", token)
        self.assertIsNone(restored["parentId"])
        self.delete(item=child_url)
        self.add(id=child["id"], parentId=root["id"])
        token = self.delete()
        self.delete(item=child_url)
        self.add(id=child["id"], text="Another reply")
        self.client.request("POST", self.restore, token)
        self.assertTrue(all(c["parentId"] is None for c in self.notes()))

    def test_related_deletes_in_any_order(self):
        root = self.add()
        child = self.add(id=uid(), parentId=root["id"])
        end = self.add(id=uid(), parentId=child["id"])
        urls = [self.comments + "/" + c["id"] for c in (root, child, end)]
        for deletes, restores in [
                (urls, urls), (urls[::-1], urls[::-1]), (urls, urls[::-1]),
                (urls[1:] + urls[:1], urls[2:] + urls[:2])]:
            tokens = {url: self.delete(item=url) for url in deletes}
            self.assertEqual(self.notes(), [])
            for url in restores:
                self.client.request("POST", url + "/restore", tokens[url])
            self.assertEqual(self.notes(), [root, child, end])

    def test_conflict_or_low_space_does_not_overwrite_or_consume(self):
        original = self.add()
        token = self.delete()
        replacement = self.add(text="Other", voice=None)
        self.client.request("POST", self.restore, token, status=409)
        self.assertEqual(self.notes(), [replacement])
        self.delete()
        with mock.patch.object(server, "RESERVE", 2**65):
            self.client.request("POST", self.restore, token, status=507)
        self.assertEqual(self.notes(), [])
        self.assertEqual(self.client.request("POST", self.restore, token), original)

    def test_single_use_in_parallel(self):
        self.add()
        token = self.delete()

        def restore(_):
            requester = Client(self.store, self.key)
            return requester.request("POST", self.restore, token, status=(200, 410))

        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(restore, range(4)))
        self.assertEqual(sum("id" in result for result in results), 1)
        self.assertEqual(len(self.notes()), 1)

    def test_deadline_and_idle_cleanup(self):
        self.assertEqual(server.UNDO_SECONDS, 12)
        self.add()
        with mock.patch.object(server, "UNDO_SECONDS", .05):
            token = self.delete()
        limit = time.monotonic() + 2
        while self.store.deleted.items and time.monotonic() < limit:
            time.sleep(.02)
        self.assertFalse(self.store.deleted.items)
        self.client.request("POST", self.restore, token, status=410)
        self.client.request("GET", self.sound, status=404)
        self.assertEqual(self.notes(), [])

    def test_memory_bound_evicts_oldest_first(self):
        self.add()
        other = self.add(id=uid())
        url = self.comments + "/" + other["id"]
        with mock.patch.object(server, "UNDO_ITEMS", 1):
            first = self.delete()
            second = self.delete(item=url)
        self.client.request("POST", self.restore, first, status=410)
        self.assertEqual(self.client.request("POST", url + "/restore", second), other)

    def test_audio_counts_towards_cache_limit(self):
        self.add()
        other = self.add(id=uid())
        url = self.comments + "/" + other["id"]
        first = self.delete()
        entry, = self.store.deleted.items.values()
        one = len(entry.metadata) + len(entry.sound) + len(entry.links)
        with mock.patch.object(server, "UNDO_BYTES", 2 * one - 1):
            second = self.delete(item=url)
        self.client.request("POST", self.restore, first, status=410)
        self.assertEqual(self.client.request("POST", url + "/restore", second), other)


if __name__ == "__main__":
    unittest.main()
