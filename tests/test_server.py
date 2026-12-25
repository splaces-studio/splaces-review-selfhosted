"""Integration tests run over local socket pairs, with no external service."""
import base64
import concurrent.futures
import contextlib
import http.client
from http.cookies import SimpleCookie
import json
from pathlib import Path
import socket
import struct
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock
import urllib.parse
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


def box(tag, body):
    return struct.pack(">I", len(body) + 8) + tag + body


MOVIE = box(b"ftyp", b"isom\x00\x00\x00\x01mp42") + box(b"moov", b"track") + box(b"mdat", bytes(range(248)) * 5000)
PHOTO = b"\xff\xd8\xffmock\xff\xd9"
SOUND = b"\x1aE\xdf\xa3" + bytes(range(256))


def uid():
    return str(uuid.uuid4())


class Client:
    def __init__(self, store, bearer=None, device=True):
        self.store = store
        self.bearer = bearer
        self.device = uid() if device else None
        self.cookies = {}
        self.set_cookies = []

    def request(self, method, path, body=None, headers=None, status=200):
        a, b = socket.socketpair()
        a.settimeout(8)
        b.settimeout(8)

        def handle():
            with b:
                server.Handler(b, ("127.0.0.1", 1), types.SimpleNamespace(store=self.store))

        thread = threading.Thread(target=handle, daemon=True)
        thread.start()
        connection = http.client.HTTPConnection("kadr.local")
        connection.sock = a
        h = {"Connection": "close", "X-Forwarded-Proto": "https"}
        if self.device:
            h["X-Device"] = self.device
        if self.bearer:
            h["Authorization"] = "Bearer " + self.bearer
        if self.cookies:
            h["Cookie"] = "; ".join(k + "=" + v for k, v in self.cookies.items())
        if body is not None and not isinstance(body, bytes):
            h["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        h.update(headers or {})
        with contextlib.closing(connection):
            try:
                connection.request(method, path, body=body, headers=h)
            except BrokenPipeError:
                # The handler may reject the headers before the body is sent.
                # Still read and verify the actual error response below.
                if not all(code >= 400 for code in (status if isinstance(status, tuple) else (status,))):
                    raise
            response = connection.getresponse()
            raw = response.read()
            self.headers = response.headers
            self.set_cookies = self.headers.get_all("Set-Cookie", [])
            for item in self.set_cookies:
                self.cookies.update({k: v.value for k, v in SimpleCookie(item).items()})
            if response.status not in (status if isinstance(status, tuple) else (status,)):
                raise AssertionError(f"{method} {path}: {response.status} instead of {status}, {raw[:300]!r}")
        thread.join(timeout=3)
        assert not thread.is_alive()
        if response.headers.get_content_type() == "application/json" and method != "HEAD":
            data = json.loads(raw)
            if response.status >= 400:
                assert isinstance(data.get("error"), str)
            return data
        return raw

    def login(self, key, **kwargs):
        return self.request("POST", "/api/session", {"token": key}, **kwargs)


class AppTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = server.Store(self.root)
        self.key = (self.root / "owner.key").read_text().strip()
        self.owner = Client(self.store, self.key)
        self.project = self.owner.request("POST", "/api/projects", {"title": "Check"}, status=201)
        self.pid = self.project["id"]
        self.token = self.project["token"]
        self.url = "/api/projects/" + self.pid
        self.client = Client(self.store)
        self.client.login(self.token)
        self.upload_path = self.url + "/videos?" + urllib.parse.urlencode(dict(
            filename="Video 4.mp4", title="Harbor", version="v7", duration=10, fps=25))
        self.video_type = {"Content-Type": "video/mp4"}

    def make_video(self):
        self.video = self.owner.request("POST", self.upload_path, MOVIE, self.video_type, 201)
        self.media = f"/media/{self.pid}/{self.video['id']}"
        self.comments = self.url + "/comments"
        self.note = {
            "id": uid(), "author": "Jordan", "text": "Fix", "videoId": self.video["id"],
            "frame": 45, "endFrame": 73, "strokes": [
                {"tool": "arrow", "points": [[0, 0.1], [1, .95]], "width": .004, "color": "#c0ffEE"}
            ],
            "voice": {"mime": "audio/webm;codecs=opus", "data": base64.b64encode(SOUND).decode(), "duration": 3.2},
        }

    def test_image_lifecycle_and_access(self):
        self.make_video()
        png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        images = [{"mime": "image/png", "data": png}]
        note = dict(self.note, text="", voice=None, strokes=[], images=images)
        obj = self.client.request("POST", self.comments, note, status=201)
        self.assertEqual(self.client.request("POST", self.comments, note), obj)
        self.assertEqual(obj["images"], [{"mime": "image/png"}])
        self.assertNotIn(png, json.dumps(self.client.request("GET", self.url)))
        self.client.request("POST", self.comments, dict(note, images=images * 2), status=409)
        path = self.comments + "/" + note["id"]
        img = "/image/" + self.pid + "/" + note["id"] + "/0"
        self.assertEqual(self.owner.request("GET", img), base64.b64decode(png))
        self.assertEqual(self.owner.headers.get_content_type(), "image/png")
        self.assertIn("no-store", self.owner.headers["Cache-Control"])
        Client(self.store).request("GET", img, status=403)
        self.client.request("GET", img[:-1] + "1", status=404)
        self.client.request("PATCH", path, {"text": ""})
        token = self.client.request("DELETE", path)["undo"]
        self.client.request("GET", img, status=404)
        self.assertEqual(self.client.request("POST", path + "/restore", {"undo": token}), obj)
        self.assertEqual(self.client.request("GET", img + "?thumb=1"), base64.b64decode(png))
        second = self.owner.request("POST", self.upload_path.replace("v7", "v8") +
                                    "&sourceId=" + self.video["id"], MOVIE, self.video_type, 201)
        copy = self.owner.request("POST", self.url + "/videos/" + second["id"] + "/copy-comments",
                                  {"sourceId": self.video["id"], "ids": [note["id"]]})["comments"][0]
        self.client.request("DELETE", path)
        clone = img.replace(note["id"], copy["id"])
        self.assertEqual(self.client.request("GET", clone), base64.b64decode(png))
        self.owner.request("POST", self.url + "/rotate", {})
        self.client.request("GET", clone, status=403)

    def test_invalid_images_are_atomic(self):
        self.make_video()
        svg = base64.b64encode(b"<svg onload='alert(1)'/>").decode()
        for images, code in [([{}] * 5, 400), (None, 400), ([{"mime": "image/jpeg", "data": "!"}], 400),
                             ([{"mime": "image/svg+xml", "data": svg}], 415),
                             ([{"mime": "image/png", "data": svg}], 415),
                             ([{"mime": "image/jpeg", "data": "A" * (4 * server.MIB)}], 413)]:
            self.client.request("POST", self.comments, dict(self.note, images=images), status=code)
        self.assertEqual(self.client.request("GET", self.url)["comments"], [])

    def test_preview_access_and_fallback(self):
        self.make_video()
        path = self.media + ".preview.mp4"
        self.store.previews.encoder = None
        self.client.request("GET", path, status=204)
        (self.store.media / (self.video["id"] + ".preview.mp4")).write_bytes(MOVIE)
        Client(self.store).request("GET", path, status=403)
        self.assertEqual(self.client.request("GET", path, headers={"Range":"bytes=0-63"}, status=206), MOVIE[:64])
        self.owner.request("POST", self.url + "/rotate", {})
        self.client.request("GET", path, status=403)

    def test_scoped_login_and_rotation(self):
        self.assertEqual(len(self.key), 43)
        self.assertEqual((self.root / "owner.key").stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.key.encode(), server.Store(self.root).key)
        self.assertTrue(all("HttpOnly" in x and "Secure" in x and "SameSite=Lax" in x
                            and self.token not in x for x in self.client.set_cookies))
        self.assertEqual(self.owner.request("GET", "/api/session"), {"owner": True, "projectId": None})
        self.assertEqual(self.client.request("GET", "/api/session"), {"owner": False, "projectId": self.pid})
        self.client.request("GET", "/api/projects", status=403)
        self.client.request("POST", self.url + "/rotate", {}, status=403)
        self.assertNotIn("token", self.client.request("GET", self.url)["project"])
        second = self.owner.request("POST", "/api/projects", {"title": "Other"}, status=201)
        self.client.request("GET", "/api/projects/" + second["id"], status=403)
        self.client.login(second["token"])
        self.assertEqual(self.client.request("GET", self.url)["project"]["id"], self.pid)
        self.assertEqual(self.client.request("GET", "/api/session?projectId=" + self.pid)["projectId"], self.pid)
        self.client.login(self.key)
        r = {"X-Role": "review"}
        self.assertTrue(self.client.request("GET", "/api/session")["owner"])
        self.assertEqual(self.client.request("GET", "/api/session", headers=r)["projectId"], second["id"])
        self.client.request("GET", "/api/projects", headers=r, status=403)
        self.assertNotIn("token", self.client.request("GET", self.url, headers=r)["project"])
        rotation = self.owner.request("POST", self.url + "/rotate", {})
        self.assertNotEqual(rotation["token"], self.token)
        self.client.request("GET", self.url, headers=r, status=403)
        Client(self.store, self.token).request("GET", self.url, status=403)
        self.client.login(self.token, status=403)
        self.client.login(rotation["token"])
        self.client.request("GET", self.url, headers=r)
        projects = self.owner.request("GET", "/api/projects")["projects"]
        self.assertEqual(projects[0]["id"], second["id"])
        self.assertEqual(projects[1]["token"], rotation["token"])

    def test_stream_and_range(self):
        self.make_video()
        self.assertEqual(self.video["filename"], "Video 4.mp4")
        self.assertEqual(self.video["size"], len(MOVIE))
        url = self.media + ".mp4"
        Client(self.store).request("GET", url, status=403)
        self.assertEqual(self.client.request("HEAD", url), b"")
        self.assertEqual(int(self.client.headers["Content-Length"]), len(MOVIE))
        self.assertEqual(self.client.request("GET", url), MOVIE)
        for span, part in [("0-1", MOVIE[:2]), ("24-", MOVIE[24:]), ("-9", MOVIE[-9:]),
                           ("100-19000000", MOVIE[100:]), ("-9999999", MOVIE)]:
            data = self.client.request("GET", url, headers={"Range": "bytes=" + span}, status=206)
            self.assertEqual(part, data)
            self.assertEqual(self.client.headers["Accept-Ranges"], "bytes")
            self.assertEqual(int(self.client.headers["Content-Length"]), len(part))
        for span in ["-0", "99999999-", "4-2", "-", "0-2,4-5"]:
            self.client.request("GET", url, headers={"Range": "bytes=" + span}, status=416)
            self.assertEqual(self.client.headers["Content-Range"], f"bytes */{len(MOVIE)}")
        self.client.request("HEAD", url, headers={"Range": "bytes=0-1"}, status=206)
        self.assertEqual(self.client.headers["Content-Length"], "2")
        self.assertEqual(self.client.headers["Content-Range"], f"bytes 0-1/{len(MOVIE)}")
        post = self.url + "/videos/" + self.video["id"] + "/poster"
        self.client.request("GET", self.media + ".jpg", status=404)
        self.client.request("POST", post, PHOTO, {"Content-Type": "image/jpeg"}, 403)
        self.owner.request("POST", post, PHOTO, {"Content-Type": "image/jpeg"})
        self.assertEqual(self.client.request("GET", self.media + ".jpg"), PHOTO)
        self.owner.request("POST", self.url + "/rotate", {})
        self.client.request("GET", self.media + ".jpg", status=403)
        self.client.request("GET", url, status=403)

    def test_input_limits(self):
        self.owner.request("POST", self.upload_path, b"not a movie at all", self.video_type, 415)
        self.owner.request("POST", self.upload_path, MOVIE[:256], self.video_type, 415)
        self.owner.request("POST", self.upload_path + "&fps=nan", b"x" * 24, self.video_type, 400)
        self.owner.request("POST", self.upload_path, b"", {"Content-Length": str(5 * 1024**3)}, 413)
        with mock.patch.object(server.shutil, "disk_usage", return_value=types.SimpleNamespace(free=1000)):
            self.owner.request("POST", self.upload_path, b"x" * 64, self.video_type, 507)
        self.assertEqual(list(self.store.media.iterdir()), [])
        self.client.request("POST", self.upload_path, b"x" * 24, self.video_type, 403)
        self.owner.request("POST", "/api/projects", {"title": "  "}, status=400)
        self.owner.request("POST", "/api/projects", {"title": "X"}, {"Origin": "https://other.invalid"}, 403)
        self.owner.request("POST", "/api/projects", {"title": "X"}, {"Sec-Fetch-Site": "cross-site"}, 403)
        self.owner.request("POST", "/api/projects", {"title": "X"}, {"Content-Type": "text/plain"}, 415)

    def test_comment_auth_audio_and_delete(self):
        self.make_video()
        a = self.client
        b = Client(self.store, self.token)
        r = a.request("POST", self.comments, self.note, status=201)
        self.assertEqual(r["voice"], {"mime": "audio/webm", "duration": 3.2})
        self.assertTrue(r["mine"])
        self.assertFalse(r["resolved"])
        self.assertEqual(r, a.request("POST", self.comments, self.note))
        b.request("POST", self.comments, self.note, status=409)
        self.assertFalse(b.request("GET", self.url)["comments"][0]["mine"])
        url = self.comments + "/" + r["id"]
        voice = f"/voice/{self.pid}/{r['id']}"
        self.assertEqual(a.request("GET", voice), SOUND)
        self.assertEqual(a.request("GET", voice, headers={"Range": "bytes=0-9"}, status=206), SOUND[:10])
        self.assertEqual(a.headers["Content-Type"], "audio/webm")
        Client(self.store).request("GET", voice, status=403)
        b.request("PATCH", url, {"text": "No"}, status=403)
        b.request("DELETE", url, status=403)
        a.request("PATCH", url, {"resolved": True}, status=403)
        self.assertTrue(self.owner.request("PATCH", url, {"resolved": True})["resolved"])
        self.assertEqual(a.request("PATCH", url, {"text": "Fixed"})["text"], "Fixed")
        reply = dict(self.note, id=uid(), text="Reply", parentId=r["id"], voice=None)
        b.request("POST", self.comments, reply, status=201)
        self.assertTrue(a.request("DELETE", url)["ok"])
        b.request("GET", voice, status=404)
        remaining = b.request("GET", self.url)["comments"]
        self.assertEqual(len(remaining), 1)
        self.assertEqual(remaining[0]["id"], reply["id"])
        self.assertIsNone(remaining[0]["parentId"])
        self.owner.request("DELETE", self.comments + "/" + reply["id"])

    def test_comment_validation(self):
        self.make_video()
        for change in [
            {"frame": True}, {"frame": 1001}, {"endFrame": 11},
            {"text": "", "strokes": [], "voice": None},
            {"voice": {"mime": "audio/webm", "duration": 1, "data": "%%%"}},
            {"voice": {"mime": "audio/webm", "duration": float("inf"), "data": ""}},
            {"strokes": [dict(self.note["strokes"][0], width=1.1)]},
            {"strokes": [dict(self.note["strokes"][0], points=[[0, -0.5]])]},
            {"strokes": [dict(self.note["strokes"][0], color="black")]},
            {"strokes": [dict(self.note["strokes"][0], points=[[float("nan"), 0]])]},
            {"id": "../escape"},
        ]:
            self.client.request("POST", self.comments, dict(self.note, **change), status=400)
        self.client.request("POST", self.comments, dict(self.note, videoId=uid()), status=404)
        self.client.request("POST", self.comments, dict(self.note, parentId=uid()), status=404)
        self.assertEqual(self.client.request("GET", self.url)["comments"], [])

    def test_signed_device_fallback_and_concurrent_retry(self):
        self.make_video()
        a = Client(self.store, device=False)
        b = Client(self.store, device=False)
        a.login(self.token)
        b.login(self.token)
        a.request("POST", self.comments, self.note, status=201)
        self.assertTrue(a.request("GET", self.url)["comments"][0]["mine"])
        self.assertFalse(b.request("GET", self.url)["comments"][0]["mine"])
        b.cookies["kadr_device"] = a.cookies["kadr_device"][:-3] + "abc"
        self.assertFalse(b.request("GET", self.url)["comments"][0]["mine"])

        def send(_):
            c = Client(self.store, self.token)
            c.device = self.client.device
            c.request("POST", self.comments, dict(self.note, id="retry"), status=(201, 200))

        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            list(pool.map(send, range(4)))
        self.assertEqual(len(a.request("GET", self.url)["comments"]), 2)

    def test_resume_and_session_expiry(self):
        c = self.client
        c.store = server.Store(self.root)
        c.request("GET", self.url)
        c.request("GET", "/api/projects", status=403)
        with mock.patch.object(server.time, "time", return_value=server.time.time() + server.TTL + 180):
            c.request("GET", self.url, status=403)
            c.login(self.token)
            c.request("GET", self.url)
        replacement = server.new_secret()
        (self.root / "owner.key").write_text(replacement)
        c.store = server.Store(self.root)
        c.request("GET", self.url, status=403)
        c.login(self.token, status=403)
        c.login(self.key, status=403)
        c.login(replacement)
        new_project = c.request("GET", self.url)["project"]
        self.assertNotEqual(new_project["token"], self.token)
        Client(c.store, new_project["token"]).request("GET", self.url)

    def test_media_and_replies_cannot_cross_projects_or_versions(self):
        self.make_video()
        a = self.client
        a.request("POST", self.comments, self.note, status=201)
        second = self.owner.request("POST", "/api/projects", {"title": "Another project"}, status=201)
        pid = second["id"]
        b = Client(self.store, second["token"])
        vid = self.video["id"]
        cid = self.note["id"]
        b.request("GET", self.media + ".mp4", status=403)
        b.request("GET", f"/media/{pid}/{vid}.mp4", status=404)
        b.request("GET", f"/voice/{pid}/{cid}", status=404)
        b.request("POST", f"/api/projects/{pid}/comments", self.note, status=404)
        self.owner.request("POST", f"/api/projects/{pid}/videos/{vid}/poster", PHOTO,
                           {"Content-Type": "image/jpeg"}, 404)
        self.assertEqual(self.video["version"], "v7")
        another = self.owner.request("POST", self.upload_path.replace("version=v7", "version=v8"),
                                     MOVIE, self.video_type, 201)
        self.assertEqual(another["version"], "v8")
        reply = dict(self.note, videoId=another["id"], parentId=cid, id=uid())
        a.request("POST", self.comments, reply, status=404)
        self.assertEqual(self.owner.request("GET", self.url)["project"]["videos"][0]["id"], another["id"])
        self.owner.request("POST", self.url + "/rotate", {})
        a.request("GET", f"/voice/{self.pid}/{cid}", status=403)
        a.request("DELETE", self.comments + "/" + cid, status=403)

    def test_recording_formats_and_limits(self):
        signatures = {"audio/webm": SOUND, "audio/mp4": MOVIE[:24], "audio/ogg": b"OggS",
                      "audio/wav": b"RIFF1234WAVE", "audio/mpeg": b"ID3"}
        for mime, blob in signatures.items():
            voice = {"mime": mime, "data": base64.b64encode(blob).decode(), "duration": 12}
            self.assertEqual(server.audio(voice), (mime, 12, blob))
        with mock.patch.object(server, "MAX_VOICE", 4):
            with self.assertRaises(server.Error) as cm:
                server.audio({"mime": "audio/webm", "data": base64.b64encode(SOUND).decode(), "duration": 3.2})
            self.assertEqual(cm.exception.status, 413)
        self.assertIsNone(server.audio(None))

    def test_prefix_static_and_privacy(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        public = Path(temp.name)
        (public / "index.html").write_bytes(b"home")
        (public / "foo.js").write_bytes(b"/*test*/")
        (public / "private.css").symlink_to(self.root / "owner.key")
        store = server.Store(self.root, "/kadr/")
        c = Client(store)
        with mock.patch.object(server, "PUBLIC", public):
            self.assertEqual(c.request("GET", "/kadr/"), b"home")
            self.assertEqual(c.request("HEAD", "/foo.js"), b"")
            self.assertEqual(c.headers["Content-Length"], "8")
            self.assertNotIn("Access-Control-Allow-Origin", c.headers)
            for path in ["/kadr/private.css", "/owner.key", "/%2E%2E/foo.js", "/../server.py"]:
                c.request("GET", path, status=404)
            c.login(self.token)
            self.assertTrue(all("Path=/kadr/" in x for x in c.set_cookies))
            c.request("GET", "/kadr" + self.url)


if __name__ == "__main__":
    unittest.main()
