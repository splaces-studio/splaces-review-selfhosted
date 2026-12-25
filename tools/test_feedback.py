"""Loopback-only integration test. Generates disposable video, comments and audio."""
import json
import re
import subprocess
import sys
import tempfile
import threading
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
OWNER = "dummy-owner-012345"
REVIEW = "dummy-review-12345"
ID = "local_01"
BASE = "/prefix/"
PROJECT = BASE + "api/projects/" + ID
NOW = "2026-03-01T10:12:34Z"


def synthesize(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", *args], check=True)


def fixture(root):
    mp4 = root / "test #1.mp4"
    raw = root / "audio.webm"
    synthesize("color=color=black:size=360x200:rate=25:duration=1", "-vf",
               "drawbox=x=0:y=0:w=30:h=30:t=fill:color=white:enable=eq(n\\,5)",
               "-c:v", "libx264", "-pix_fmt", "yuv420p", str(mp4))
    synthesize("sine=frequency=550:duration=0.3", "-c:a", "libopus", str(raw))
    source = mp4.read_bytes()
    voice = raw.read_bytes()
    video = dict(id="vid-A", title="Video №1", filename="../../name.mp4", version=3, duration=1,
                 fps=25, size=len(source), created=NOW)
    project = dict(id=ID, title="Check", created=NOW, token=REVIEW, videos=[
        video, dict(video, id="B", title="Video №2"), dict(video, id="C", title="Video №3")])
    annotation = [dict(tool=tool, color="#ff0000", width=.025, points=[[.2, y], [.8, y+.1]])
                  for tool, y in (("pen", .1), ("arrow", .33), ("rect", .55), ("ellipse", .8))]
    note = dict(id="new", videoId="vid-A", frame=5, endFrame=12, strokes=annotation, voice=None, parentId=None,
                resolved=False, author="Pat <img src='unsafe'>", text="Test\n## [spoof](file:///tmp/x)\n\n" + REVIEW,
                created=NOW)
    payload = dict(project=project, comments=[
        dict(note, id="reply", parentId="new", voice=dict(mime="audio/webm", duration=.3),
             images=[dict(mime="image/png")], strokes=[]),
        note, dict(note, id="resolved", videoId="B", frame=6, endFrame=None, resolved=True)])
    routes, patches = [], []

    class Service(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, body, status=200, **headers):
            self.send_response(status)
            for k, v in headers.items():
                self.send_header(k, str(v))
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            routes.append(self.path)
            auth = self.headers.get("Authorization")
            assert auth in ("Bearer " + OWNER, "Bearer " + REVIEW)
            if self.path == PROJECT:
                result = json.loads(json.dumps(payload))
                result["comments"][0]["text"] += auth[7:]
                return self.send(json.dumps(result).encode())
            if self.path == BASE + "api/session":
                return self.send(json.dumps({"projectId": ID, "owner": False}).encode())
            if self.path == BASE + "api/projects":
                if auth == "Bearer " + REVIEW:
                    return self.send(b"", status=403)
                return self.send(json.dumps(dict(projects=[project])).encode())
            if self.path == BASE + "voice/" + ID + "/reply":
                return self.send(voice)
            if self.path == BASE + "image/" + ID + "/reply/0":
                return self.send(b"test-image")
            if self.path == PROJECT + "_redirect":
                return self.send(b"", status=302, Location="/do-not-forward")
            assert self.path in [BASE + "media/" + ID + "/%s.mp4" % vid for vid in ("vid-A", "B")]
            start = int(re.fullmatch(r"bytes=(\d+)-", self.headers["Range"])[1])
            stop = min(start + 950, len(source))
            return self.send(source[start:stop], status=206,
                             **{"Content-Range": f"bytes {start}-{stop-1}/{len(source)}"})

        def do_PATCH(self):
            assert self.headers["Authorization"] == "Bearer " + OWNER
            assert self.path == PROJECT + "/comments/new"
            assert json.loads(self.rfile.read(int(self.headers["Content-Length"]))) == {"resolved": True}
            patches.append(self.path)
            note["resolved"] = True
            return self.send(b"{}", 200)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Service)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}" + BASE
    out = root / "export"
    config = root / "test.json"
    cfg = dict(base=base, token=REVIEW, projectId=ID, localVideos={"vid-A": str(mp4)})

    def cli(*flags, code=0):
        config.write_text(json.dumps(cfg))
        cmd = [sys.executable, str(HERE / "feedback.py"), "--config", str(config), "--out", str(out), *flags]
        result = subprocess.run(cmd, check=False, capture_output=True, timeout=30)
        logs = result.stdout + result.stderr
        assert OWNER.encode() not in logs and REVIEW.encode() not in logs
        assert result.returncode == code, (result.returncode, logs.decode())
        if code == 1:
            return
        md, structured = [(out / ("feedback." + suffix)).read_text() for suffix in ("md", "json")]
        assert all(secret not in md+structured for secret in (OWNER, REVIEW, str(mp4), "Authorization"))
        assert "<img" not in md or "`Pat <img" in md
        return json.loads(structured), md

    try:
        summary, md = cli()
        assert len(summary["threads"]) == 1 and not patches
        a = summary["threads"][0]
        assert a["timecode"] == "00:00:00.200" and a["endTimecode"] == "00:00:00.480"
        assert not any("/media/" in p for p in routes)
        assert "    ## [spoof]" in md
        assert len(a["replies"]) == 1
        files = a["replies"][0]["files"]
        assert (out / files["original"]).read_bytes() == voice
        assert (out / files["images"][0]).read_bytes() == b"test-image"
        assert files["images"][0].endswith(".png") and files["images"][0] in md
        with wave.open(str(out / files["wav"])) as sound:
            assert sound.getframerate() == 16000 and sound.getnchannels() == 1 and sound.getsampwidth() == 2
        image = out / a["files"]["frame"]
        pixels = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(image), "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
        assert min(pixels[:3]) > 220, "off by one frame"
        for x,y in [(180,30),(180,76),(180,110),(180,160)]:
            p = 3 * (y*360+x)
            assert pixels[p] > 170 and pixels[p+1] < 80, (x,y,pixels[p:p+3])
        cfg.pop("projectId")
        assert len(cli()[0]["threads"]) == 1
        cfg.update(token=OWNER, localVideos={})
        issues, _ = cli("--all")
        assert len(issues["threads"]) == 2 and not patches
        downloads = [r for r in routes if "/media/" in r]
        assert len(downloads) > 2 and not any("C.mp4" in r for r in downloads)
        closed, _ = cli("--project", ID, "--resolve", "new")
        assert not closed["threads"] and len(patches) == 1
        cli("--all", "--project", ID)
        assert downloads == [r for r in routes if "/media/" in r]
        cli("--project", ID + "_redirect", code=1)
        assert "/do-not-forward" not in routes
        old = len(routes)
        cli("--project", "../X", code=1)
        assert old == len(routes)
        note["id"] = "../oops"
        cli("--project", ID, code=1)
        assert len(patches) == 1
        print("OK: offline fixture, reply, exact frame, 4 shapes, WAV, cache, ranges, resolve, redirect, IDs, secrets")
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=HERE) as tmp:
        fixture(Path(tmp))
