#!/usr/bin/env python3
"""SPLACES Review. Private review service behind a same-origin TLS proxy."""
import argparse
import base64
import binascii
from collections import namedtuple
import contextlib
import datetime
import errno
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import uuid
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

PUBLIC = Path(__file__).resolve().parent / "public"
MIB = 1024 * 1024
MAX_VIDEO = 4096 * MIB
MAX_VOICE = 10 * MIB
MAX_IMAGES = 4
MAX_IMAGE = 2304 * 1024
MAX_ATTACHMENTS = 10 * MIB
MAX_POSTER = 5 * MIB
MAX_PREVIEW = 16 * MIB
MAX_JSON = 15 * MIB
MAX_DRAWING = 384 * 1024
UNDO_SECONDS = 12
UNDO_BYTES = 64 * MIB
UNDO_ITEMS = 256
MAX_COPY_THREADS = 500
MAX_COPY_COMMENTS = 1500
MAX_COPY_TEXT = 8 * MIB
MAX_COPY_AUDIO = 128 * MIB
RESERVE = 128 * MIB
TTL = 30 * 86400
TYPES = {
    "html": "text/html; charset=utf-8", "css": "text/css; charset=utf-8",
    "js": "text/javascript; charset=utf-8", "svg": "image/svg+xml",
    "woff2": "font/woff2",
}
IDENT = r"[a-zA-Z0-9_-]{1,80}"
CLIENT_MODES = ("client", "view")
# Same ordering as the team version switcher, including tied upload times.
LATEST = """SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY title ORDER BY created DESC,id) AS position
    FROM videos WHERE project=?
) WHERE position=1"""
SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, created TEXT NOT NULL,
  nonce TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS client_links (
  project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('client','view')),
  nonce TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL, PRIMARY KEY(project,mode)
);
CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL, version TEXT NOT NULL, filename TEXT NOT NULL,
  fps REAL NOT NULL, duration REAL NOT NULL, created TEXT NOT NULL, size INTEGER NOT NULL,
  UNIQUE(project,id)
);
CREATE INDEX IF NOT EXISTS by_project ON videos(project,created);
CREATE INDEX IF NOT EXISTS by_film ON videos(project,title,created DESC,id);
CREATE TABLE IF NOT EXISTS posters (
  video TEXT PRIMARY KEY REFERENCES videos(id) ON DELETE CASCADE, data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
  project TEXT NOT NULL, id TEXT NOT NULL, video TEXT NOT NULL, parent TEXT,
  frame INTEGER NOT NULL, end_frame INTEGER, author TEXT NOT NULL, text TEXT NOT NULL,
  strokes TEXT NOT NULL, created TEXT NOT NULL, device TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0, request_hash TEXT NOT NULL,
  PRIMARY KEY(project,id),
  FOREIGN KEY(project,video) REFERENCES videos(project,id) ON DELETE CASCADE,
  FOREIGN KEY(project,parent) REFERENCES comments(project,id)
);
CREATE INDEX IF NOT EXISTS by_thread ON comments(project,parent);
CREATE TABLE IF NOT EXISTS voices (
  project TEXT NOT NULL, comment TEXT NOT NULL, mime TEXT NOT NULL,
  duration REAL NOT NULL, data BLOB NOT NULL,
  PRIMARY KEY(project,comment),
  FOREIGN KEY(project,comment) REFERENCES comments(project,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS comment_images (
  project TEXT NOT NULL, comment TEXT NOT NULL, position INTEGER NOT NULL,
  mime TEXT NOT NULL, data BLOB NOT NULL, thumb BLOB,
  PRIMARY KEY(project,comment,position),
  FOREIGN KEY(project,comment) REFERENCES comments(project,id) ON DELETE CASCADE
);
"""
COMMENT_QUERY = """
SELECT c.*,v.mime,v.duration,
 (SELECT group_concat(mime, ',') FROM
  (SELECT mime FROM comment_images i WHERE i.project=c.project AND i.comment=c.id
   ORDER BY i.position)) AS image_types FROM comments c
LEFT JOIN voices v ON v.project=c.project AND v.comment=c.id
WHERE c.project=?
"""


class Error(Exception):
    def __init__(self, status, message, headers=None):
        super().__init__(message)
        self.status = status
        self.headers = headers or {}


def check(condition, message="Check the request data.", status=400):
    if not condition:
        raise Error(status, message)


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def uid():
    return str(uuid.uuid4())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def new_secret():
    return secrets.token_urlsafe(32)


def owner_key(folder):
    """Publish a complete mode-0600 file atomically, even with competing starts."""
    key = folder / "owner.key"
    if not key.exists():
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as handle:
            handle.write((new_secret() + "\n").encode())
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(handle.name, key)
        except FileExistsError:
            pass
        finally:
            os.unlink(handle.name)
    if key.is_symlink() or not key.is_file():
        raise RuntimeError("Unsafe owner key path.")
    key.chmod(0o600)
    value = key.read_text("ascii").strip()
    if not re.fullmatch(r"[a-zA-Z0-9_-]{43}", value):
        raise RuntimeError("Invalid owner key.")
    return value


class DeletedComments:
    """Short-lived, process-local undo. Never persist deleted media or undo tokens."""
    Entry = namedtuple("Entry", "expires actor metadata sound images links")

    def __init__(self):
        self.lock = threading.Lock()
        self.items = {}
        self.cleaning = False

    def _expire(self):
        # A single worker for a burst of deletes. Purge even when the server is idle.
        while True:
            with self.lock:
                if not self.items:
                    self.cleaning = False
                    return
                key = next(iter(self.items))
                delay = self.items[key].expires - time.monotonic()
                if delay <= 0:
                    del self.items[key]
                    continue
            time.sleep(delay)

    def remember(self, row, actor, parent, replies, sound, images):
        project, cid = row["project"], row["id"]
        token = new_secret()
        with self.lock:
            # If both ends of a thread link are deleted in quick succession, the
            # second DELETE sees it detached. Keep that link on both snapshots
            # so either undo order works. Compare timestamps as IDs can be reused.
            stamp = [cid, row["created"]]
            for (pid, other, _), entry in self.items.items():
                if project != pid or entry.expires <= time.monotonic():
                    continue
                created, ancestor, children = json.loads(entry.links)
                if not parent and stamp in children:
                    parent = [other, created]
                if stamp == ancestor:
                    replies.append([other, created])
            key = (project, cid, digest(token.encode()))
            self.items[key] = self.Entry(time.monotonic() + UNDO_SECONDS, actor, encode(dict(row)),
                                         sound, images, encode([row["created"], parent, replies]))
            while (len(self.items) > UNDO_ITEMS or
                   sum(len(v.metadata) + len(v.sound) + image_size(v.images) + len(v.links)
                       for v in self.items.values()) > UNDO_BYTES):
                del self.items[next(iter(self.items))]
            if not self.cleaning:
                threading.Thread(target=self._expire, daemon=True).start()
                self.cleaning = True
        return token

    @contextlib.contextmanager
    def claim(self, project, cid, token, device, owner):
        # Consume only after a successful commit. A conflicting copy or failed
        # write leaves the token usable for the remainder of its original window.
        key = (project, cid, digest(token.encode()))
        with self.lock:
            item = self.items.get(key)
            check(item and item.expires > time.monotonic(), "The undo window has expired.", 410)
            check(owner or device and device == item.actor, "This comment belongs to someone else.", 403)
            yield item
            del self.items[key]


class Previews:
    """Optional small, silent, short-GOP MP4s, built at most one at a time."""
    def __init__(self, store):
        self.store = store
        bundled = Path(__file__).resolve().parent / "bin" / "ffmpeg"
        self.encoder = str(bundled) if bundled.is_file() else shutil.which("ffmpeg")
        self.lock = threading.Lock()
        self.building = False
        self.failures = {}

    def get(self, video):
        vid = video["id"]
        path = self.store.media / (vid + ".preview.mp4")
        if path.is_file():
            return path
        if (not self.encoder or video["duration"] > 1200 or video["duration"] * video["fps"] > 50000):
            return False
        with self.lock:
            if self.failures.get(vid, 0) > time.monotonic():
                return False
            if not self.building and not path.is_file():
                self.building = True
                threading.Thread(target=self._build, args=(vid, path), daemon=True).start()
        return None

    def _build(self, vid, path):
        try:
            with self.store.capacity(MAX_PREVIEW), tempfile.TemporaryDirectory(dir=self.store.media) as tmp:
                target = Path(tmp) / "preview.mp4"
                # Only open an owner-uploaded local MP4. Preserve frame timestamps, including
                # repeated frames. A seek decodes no more than six small frames.
                args = [self.encoder, "-nostdin", "-v", "error", "-threads", "1",
                        "-filter_threads", "1", "-protocol_whitelist", "file", "-max_pixels", "9437184",
                        "-f", "mov", "-enable_drefs", "0", "-i", str(self.store.media / (vid + ".mp4")),
                        "-map", "0:v:0", "-map_metadata", "-1", "-map_chapters", "-1", "-an", "-sn", "-dn",
                        "-vf", "scale=208:128:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bilinear",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-tune", "fastdecode",
                        "-crf", "24", "-g", "6", "-bf", "0", "-threads", "1", "-fps_mode", "passthrough",
                        "-fs", str(MAX_PREVIEW), "-movflags", "+faststart", str(target)]
                subprocess.run(args, timeout=220, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                size = target.stat().st_size
                if size < 256 or size >= MAX_PREVIEW:
                    raise ValueError("Invalid preview size")
                os.replace(target, path)
        except (Error, OSError, subprocess.SubprocessError, ValueError):
            with self.lock:
                self.failures[vid] = time.monotonic() + 1800
        finally:
            with self.lock:
                self.building = False


class Store:
    def __init__(self, data, prefix=""):
        self.data = Path(data).resolve()
        self.data.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.media = self.data / "media"
        self.media.mkdir(mode=0o700, exist_ok=True)
        self.key = owner_key(self.data).encode()
        self.db = self.data / "kadr.sqlite3"
        self.prefix = "/" + prefix.strip("/") if prefix.strip("/") else ""
        if self.prefix and not re.fullmatch(r"(?:/[\w-]+)+", self.prefix, re.ASCII):
            raise ValueError("Invalid KADR_PREFIX.")
        self.uploads = threading.BoundedSemaphore(2)
        self.posts = threading.BoundedSemaphore(4)
        self.large_posts = threading.BoundedSemaphore(1)
        self.deleted = DeletedComments()
        self.previews = Previews(self)
        self.lock = threading.Lock()
        self.reserved = 0
        self.buckets = {}
        with self.connect() as db:
            db.executescript(SCHEMA)
        self.db.chmod(0o600)
        # Replacing owner.key also revokes all old shares and browser sessions.
        with self.connect(write=True) as db:
            columns = {r["name"] for r in db.execute("PRAGMA table_info(comments)")}
            if "copied_from" not in columns:
                db.execute("ALTER TABLE comments ADD COLUMN copied_from TEXT")
            if "client_visible" not in columns:
                db.execute("ALTER TABLE comments ADD COLUMN client_visible INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS by_source "
                       "ON comments(project,video,copied_from) WHERE copied_from IS NOT NULL")
            rows = db.execute("SELECT id,nonce,token_hash FROM projects").fetchall()
            for row in rows:
                expected = digest(self.share(row["id"], row["nonce"]).encode())
                if expected != row["token_hash"]:
                    db.execute("UPDATE projects SET token_hash=? WHERE id=?", (expected, row["id"]))
                self.client_links(db, row["id"])

    @contextlib.contextmanager
    def connect(self, write=False):
        with contextlib.closing(sqlite3.connect(self.db, timeout=12, isolation_level=None)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            if write:
                db.execute("BEGIN IMMEDIATE")
            try:
                yield db
                if db.in_transaction:
                    db.commit()
            except BaseException:
                if db.in_transaction:
                    db.rollback()
                raise

    def sign(self, subject):
        raw = hmac.digest(self.key, subject.encode(), "sha256")
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    def share(self, project, nonce):
        return self.sign("share/" + project + "/" + nonce)

    def client_token(self, project, mode, nonce):
        return self.sign("client-link/" + project + "/" + mode + "/" + nonce)

    def client_links(self, db, project, rotate=None):
        existing = {r["mode"]: r for r in db.execute(
            "SELECT * FROM client_links WHERE project=?", (project,))}
        for mode in CLIENT_MODES:
            row = existing.get(mode)
            nonce = new_secret() if not row or rotate in ("all", mode) else row["nonce"]
            token_hash = digest(self.client_token(project, mode, nonce).encode())
            if not row or token_hash != row["token_hash"]:
                db.execute("INSERT INTO client_links(project,mode,nonce,token_hash) VALUES(?,?,?,?) "
                           "ON CONFLICT(project,mode) DO UPDATE SET nonce=excluded.nonce, "
                           "token_hash=excluded.token_hash", (project, mode, nonce, token_hash))

    def ticket(self, subject):
        expiry = str(int(time.time()) + TTL)
        return expiry + "." + self.sign("cookie/" + subject + "/" + expiry)

    def accepts(self, subject, value):
        if not re.fullmatch(r"[0-9]{1,12}\.[a-zA-Z0-9_-]{43}", value):
            return False
        expiry, sig = value.split(".")
        return int(expiry) > time.time() and hmac.compare_digest(
            sig, self.sign("cookie/" + subject + "/" + expiry))

    def limit(self, name, maximum):
        with self.lock:
            minute = int(time.monotonic() // 60)
            if minute not in self.buckets:
                self.buckets = {minute: {}}
            counts = self.buckets[minute]
            counts[name] = counts.get(name, 0) + 1
            if counts[name] > maximum or len(counts) > 20000:
                raise Error(429, "Too many requests. Try again in one minute.", {"Retry-After": "60"})

    @contextlib.contextmanager
    def capacity(self, size):
        with self.lock:
            check(shutil.disk_usage(self.data).free >= size + self.reserved + RESERVE,
                  "Insufficient space on the server.", 507)
            self.reserved += size
        try:
            yield
        finally:
            with self.lock:
                self.reserved -= size


@contextlib.contextmanager
def available(pool):
    check(pool.acquire(blocking=False), "The server is busy. Please try again later.", 429)
    try:
        yield
    finally:
        pool.release()


def text(value, limit, required=True):
    check(isinstance(value, str) and len(value) <= limit and not re.search(
        r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", value), "Check the text length and format.")
    value = value.strip()
    check(value or not required, "Fill in all required fields.")
    return value


def number(value, lower, upper):
    check(type(value) in (float, int) and lower <= value <= upper and math.isfinite(value),
          "Number out of range.")
    return value


def ident(value):
    check(isinstance(value, str) and re.fullmatch(IDENT, value), "Invalid ID.")
    return value


def video_meta(q):
    try:
        fps = float(q.get("fps", "25"))
        duration = float(q.get("duration", ""))
    except (ValueError, OverflowError):
        raise Error(400, "Check the frame rate and duration.")
    filename = text(q.get("filename", "video.mp4"), 255)
    check("/" not in filename and "\\" not in filename, "Invalid filename.")
    return {
        "title": text(q.get("title", Path(filename).stem), 250),
        "version": text(q.get("version", "v1"), 80),
        "filename": filename, "fps": number(fps, .01, 1000),
        "duration": number(duration, .001, 86400),
    }


def check_version(db, project, video, source):
    # Older databases can already contain repeated labels. Keep those playable,
    # but serialize new uploads under the same write lock as the INSERT.
    versions = db.execute("SELECT id,version FROM videos WHERE project=? AND title=? "
                          "ORDER BY created DESC,id", (project, video["title"])).fetchall()
    if source is not None:
        check(versions and versions[0]["id"] == source,
              "Select the latest version of this video and upload again.", 409)
    check(all(v["version"].casefold() != video["version"].casefold() for v in versions),
          "This version name is taken. Enter a different one.", 409)


def mp4_ok(file, size):
    """Check ISO BMFF box boundaries; skip the media bytes without buffering."""
    offset = 0
    boxes = set()
    for _ in range(50000):
        if offset == size:
            return {b"ftyp", b"moov", b"mdat"} <= boxes
        if size - offset < 8:
            return False
        file.seek(offset)
        length, kind = struct.unpack(">I4s", file.read(8))
        header = 8
        if length == 1:
            if size - offset < 16:
                return False
            length, = struct.unpack(">Q", file.read(8))
            header = 16
        elif length == 0:
            length = size - offset
        if length < header or offset + length > size:
            return False
        if kind == b"ftyp" and (length < header + 8 or offset > 4096):
            return False
        if length > header:
            boxes.add(kind)
        offset += length
    return False


def drawing(strokes):
    check(isinstance(strokes, list) and len(strokes) <= 512, "Too many strokes.")
    result = []
    total = 0
    for s in strokes:
        check(isinstance(s, dict) and s.get("tool") in ("pen", "arrow", "rect", "ellipse"),
              "Unknown drawing tool.")
        color = s.get("color")
        check(isinstance(color, str) and re.fullmatch("#[0-9a-fA-F]{6}", color), "Check the color.")
        points = s.get("points")
        check(isinstance(points, list) and points, "Empty stroke.")
        total += len(points)
        check(total <= 16000, "The drawing is too complex.")
        for p in points:
            check(isinstance(p, list) and len(p) == 2, "Check the coordinates.")
            number(p[0], 0, 1)
            number(p[1], 0, 1)
        result.append(dict(tool=s["tool"], color=color, points=points,
                           width=number(s.get("width"), 0, 1)))
    data = encode(result)
    check(len(data) <= MAX_DRAWING, "The drawing is too large.", 413)
    return data.decode()


def audio(voice):
    if voice is None:
        return None
    check(isinstance(voice, dict), "Check the voice note.")
    mime = text(voice.get("mime"), 128).lower().split(";", 1)[0].strip()
    duration = number(voice.get("duration"), 0, 3600)
    encoded = voice.get("data")
    check(isinstance(encoded, str), "Audio data is missing.")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise Error(400, "The audio recording is corrupt.")
    check(len(data) <= MAX_VOICE, "The voice note exceeds 10 MB.", 413)
    signatures = {
        "audio/webm": data.startswith(b"\x1aE\xdf\xa3"),
        "audio/mp4": data[4:8] == b"ftyp",
        "audio/ogg": data.startswith(b"OggS"),
        "audio/wav": data.startswith(b"RIFF") and data[8:12] == b"WAVE",
        "audio/mpeg": data.startswith(b"ID3") or (len(data) >= 2 and data[0] == 255 and data[1] >= 224),
    }
    check(signatures.get(mime), "Unsupported audio format.", 415)
    return mime, duration, data


def image_bytes(encoded, mime, limit, edge):
    check(isinstance(encoded, str), "Image data is missing.")
    check(len(encoded) <= 4 * ((limit + 2) // 3), "The image is too large.", 413)
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise Error(400, "The image data is corrupt.")
    check(len(data) <= limit, "The image is too large.", 413)
    w = h = 0
    if (mime == "image/png" and data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
            and data.endswith(b"\0\0\0\0IEND\xae\x42\x60\x82") and b"IDAT" in data[33:-12]
            and binascii.crc32(data[12:29]) == int.from_bytes(data[29:33], "big")):
        w, h = struct.unpack_from(">II", data, 16)
    elif mime == "image/jpeg" and data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
        # Inspect the frame header, skipping variable-size EXIF/ICC and quantization tables.
        pos = 2
        while pos + 9 < len(data) and data[pos] == 255:
            marker, size = struct.unpack_from(">BH", data, pos + 1)
            if size < 2 or pos + 2 + size > len(data):
                break
            if marker in (0xc0, 0xc1, 0xc2) and size >= 8 and b"\xff\xda" in data[pos + 2 + size:]:
                h, w = struct.unpack_from(">HH", data, pos + 5)
                break
            pos += 2 + size
    check(0 < w <= edge and 0 < h <= edge, "Choose a PNG or JPEG with valid dimensions.", 415)
    return data


def parse_images(items):
    check(isinstance(items, list) and len(items) <= MAX_IMAGES, "Up to four images per comment.")
    images = []
    for item in items:
        check(isinstance(item, dict), "Check the image.")
        mime = item.get("mime")
        data = image_bytes(item.get("data"), mime, MAX_IMAGE, 3840)
        thumb = image_bytes(item["thumb"], "image/jpeg", 96 * 1024, 420) if "thumb" in item else None
        images.append((mime, data, thumb))
    return images


def image_size(images):
    return sum(len(data) + len(thumb or b"") for _, data, thumb in images)


def save_images(db, project, cid, images):
    db.executemany("INSERT INTO comment_images(project,comment,position,mime,data,thumb) VALUES(?,?,?,?,?,?)",
                   ((project, cid, position, *image) for position, image in enumerate(images)))


def comment_obj(row, device):
    return {
        "id": row["id"], "videoId": row["video"], "parentId": row["parent"],
        "copiedFrom": row["copied_from"],
        "clientVisible": bool(row["client_visible"]),
        "author": row["author"], "text": row["text"], "frame": row["frame"],
        "endFrame": row["end_frame"], "strokes": json.loads(row["strokes"]),
        "created": row["created"], "resolved": bool(row["resolved"]),
        "mine": bool(device and row["device"] == device),
        "voice": {"mime": row["mime"], "duration": row["duration"]} if row["mime"] else None,
        "images": [{"mime": m} for m in row["image_types"].split(",")] if row["image_types"] else [],
    }


def copy_plan(db, project, old, new, roots):
    """Validate all descendants and timings before writing the first copy."""
    last = max(0, math.floor(new["duration"] * new["fps"] + .5) - 1)

    def convert(frame):
        if frame is None:
            return None
        seconds = frame / old["fps"]
        # Match the player's Math.round for nonnegative frame numbers.
        index = math.floor(frame * new["fps"] / old["fps"] + .5)
        check(seconds < new["duration"] and index <= last,
              "A marker falls outside the new version. Select other threads.", 409)
        return index

    # Fetch metadata only. The project limit bounds this graph at 15,000 nodes.
    notes, replies = {}, {}
    for row in db.execute(
        "SELECT c.id,c.parent,c.frame,c.end_frame,d.id AS duplicate,"
        "length(c.strokes)+length(c.text) AS chars,"
        "length(c.strokes)+length(CAST(c.text AS BLOB)) AS bytes,"
        "coalesce(length(v.data),0) AS audio_bytes,"
        "(SELECT coalesce(sum(length(i.data)+coalesce(length(i.thumb),0)),0) FROM comment_images i "
        "WHERE i.project=c.project AND i.comment=c.id) AS image_bytes "
        "FROM comments c LEFT JOIN voices v ON v.project=c.project AND v.comment=c.id "
        "LEFT JOIN comments d ON d.project=c.project AND d.video=? AND d.copied_from=c.id "
        "WHERE c.project=? AND c.video=? ORDER BY c.created,c.id",
        (new["id"], project, old["id"]),
    ):
        notes[row["id"]] = row
        if row["parent"]:
            replies.setdefault(row["parent"], []).append(row["id"])
    planned = []
    skipped = size = media_size = 0
    for root in roots:
        check(root in notes, "The source thread was not found in this version.", 404)
        check(notes[root]["parent"] is None, "Select the first comment in a thread instead of a reply.")
        if notes[root]["duplicate"]:
            skipped += 1
            continue
        pending = [(root, None)]
        while pending:
            original, parent = pending.pop()
            row = notes[original]
            check(not row["duplicate"], "A reply from this thread already exists in the new version.", 409)
            size += row["bytes"]
            media_size += row["audio_bytes"] + row["image_bytes"]
            check(len(planned) < MAX_COPY_COMMENTS and size <= MAX_COPY_TEXT and
                  media_size <= MAX_COPY_AUDIO, "Too much data. Copy fewer threads at a time.", 413)
            cid = uid()
            planned.append((row, cid, parent, convert(row["frame"]), convert(row["end_frame"])))
            pending.extend((child, cid) for child in reversed(replies.get(original, ())))
    if planned:
        count, total = db.execute(
            "SELECT count(*),coalesce(sum(length(strokes)+length(text)),0) FROM comments WHERE project=?",
            (project,)).fetchone()
        check(count + len(planned) <= 15000 and
              total + sum(row["chars"] for row, *_ in planned) <= 24 * MIB,
              "This project has reached its comment limit.", 413)
    return planned, skipped


def project_obj(store, db, row, owner, mode="team"):
    project = {k: row[k] for k in ("id", "title", "created")}
    if owner:
        project["token"] = store.share(row["id"], row["nonce"])
        project["clientTokens"] = {
            r["mode"]: store.client_token(row["id"], r["mode"], r["nonce"])
            for r in db.execute("SELECT mode,nonce FROM client_links WHERE project=?", (row["id"],))}
    fields = "id,title,version,fps,duration,filename,created,size"
    where, params = "project=?", (row["id"],)
    if mode in CLIENT_MODES:
        # A client link selects a film, never an old video or a comparison.
        fields = "id,title,fps,duration"
        where = f"id IN ({LATEST})"
    project["videos"] = [
        dict(v, filmKey=digest(v["title"].encode())[:20])
        for v in db.execute(f"SELECT {fields} FROM videos WHERE {where} ORDER BY created DESC,id", params)]
    return project


def change_points(store, project):
    """Optional edit log for a team. These are cue points, never discussion rows."""
    path = store.data / "changes" / (project["id"] + ".json")
    try:
        if path.is_symlink() or path.stat().st_size > MIB:
            return {}
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, RecursionError):
        return {}
    if not isinstance(data, dict):
        return {}
    result = {}
    for video in project["videos"]:
        rows = data.get(video["id"])
        if not isinstance(rows, list):
            continue
        count = max(1, math.floor(video["fps"] * video["duration"] + .5))
        valid = [{"frame": item["frame"], "text": item["text"].strip()} for item in rows
                 if isinstance(item, dict) and type(item.get("frame")) is int
                 and 0 <= item["frame"] < count and isinstance(item.get("text"), str)
                 and 0 < len(item["text"].strip()) <= 2000]
        if valid:
            result[video["id"]] = valid
    return result


def byte_range(header, size):
    if not header:
        return 0, size
    bad = Error(416, "The requested file range is unavailable.", {
        "Accept-Ranges": "bytes", "Content-Range": f"bytes */{size}"})
    m = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", header.strip(), re.I)
    if not m or not size:
        raise bad
    a, b = m.groups()
    if not a:
        if not b or int(b) == 0:
            raise bad
        return max(size - int(b), 0), size
    start, stop = int(a), min(int(b) + 1, size) if b else size
    if start >= stop:
        raise bad
    return start, stop


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Kadr"
    sys_version = ""

    def log_message(self, fmt, *args):
        # Never log headers, bodies, media names or the request line.
        pass

    def send_error(self, code, message=None, explain=None):
        self.close_connection = True
        self.json({"error": "Invalid request."}, code)

    def start(self, code, mime, size, headers=None):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if self.close_connection:
            self.send_header("Connection", "close")
        for cookie in getattr(self, "pending", ()):
            self.send_header("Set-Cookie", cookie)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.sent = True
        self.end_headers()

    def json(self, obj, code=200, headers=None):
        body = encode(obj)
        self.start(code, "application/json; charset=utf-8", len(body), headers)
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_file(self, stream, mime, size):
        header = self.headers.get("Range") if not self.headers.get("If-Range") else None
        start, stop = byte_range(header, size)
        headers = {"Accept-Ranges": "bytes"}
        if header:
            headers["Content-Range"] = f"bytes {start}-{stop - 1}/{size}"
        self.start(206 if header else 200, mime, stop - start, headers)
        if self.command == "HEAD":
            return
        stream.seek(start)
        left = stop - start
        while left > 0:
            chunk = stream.read(min(left, 256 * 1024))
            if not chunk:
                self.close_connection = True
                break
            self.wfile.write(chunk)
            left -= len(chunk)

    def length(self, maximum):
        check("Transfer-Encoding" not in self.headers, "Provide a file with a known size.", 411)
        headers = self.headers.get_all("Content-Length") or []
        check(len(headers) == 1 and re.fullmatch(r"[0-9]{1,14}", headers[0]),
              "Specify the data length.", 411)
        size = int(headers[0])
        check(size <= maximum, "The request exceeds the size limit.", 413)
        return size

    def body(self, maximum):
        size = self.length(maximum)
        raw = self.rfile.read(size)
        check(size == len(raw), "Upload incomplete.")
        return raw

    def payload(self, maximum=65536):
        check(self.headers.get_content_type() == "application/json", "Expected JSON.", 415)
        try:
            obj = json.loads(self.body(maximum).decode("utf-8"))
            check(isinstance(obj, dict), "Expected a JSON object.")
            encode(obj)  # rejects NaN, infinity, overflow and lone surrogates
            return obj
        except (ValueError, RecursionError, OverflowError):
            raise Error(400, "Check the JSON format.")

    def set_cookie(self, name, value):
        secure = self.headers.get("X-Forwarded-Proto", "").split(",")[0].strip().lower() == "https"
        self.pending.append(
            f"{name}={value}; Path={self.store.prefix}/; Max-Age={TTL}; HttpOnly; SameSite=Lax"
            + ("; Secure" if secure else ""))

    def cookie(self, name):
        return self.cookies[name].value if name in self.cookies else ""

    def device(self, issue=False):
        if self.device_id:
            return self.device_id
        raw = self.headers.get("X-Device")
        if raw:
            check(re.fullmatch(r"[a-zA-Z0-9_-]{20,128}", raw), "Check the device ID.")
            self.device_id = self.store.sign("device/" + raw)
        else:
            raw = self.cookie("kadr_device")
            tag, _, ticket = raw.partition(".")
            valid = re.fullmatch(r"[a-zA-Z0-9_-]{43}", tag) and self.store.accepts("device/" + tag, ticket)
            if not valid:
                if not issue:
                    return ""
                # A cookie device must be unique even for two logins in the same second.
                raw = new_secret()
                raw += "." + self.store.ticket("device/" + raw)
                self.set_cookie("kadr_device", raw)
            self.device_id = self.store.sign("browser/" + raw)
        return self.device_id

    def share_scope(self, db, token):
        hashed = digest(token.encode())
        return db.execute("SELECT id,'team',token_hash FROM projects WHERE token_hash=? "
                          "UNION ALL SELECT project,mode,token_hash FROM client_links WHERE token_hash=?",
                          (hashed, hashed)).fetchone()

    def reviewer(self, db, project):
        if not project or not re.fullmatch(IDENT, project):
            return None
        if self.bearer is not None:
            link = self.share_scope(db, self.bearer)
            return link[1] if link and link[0] == project and self.scope in ("", link[1]) else None
        # A team, client and view-only tab can coexist in the same browser.
        # A scope only selects the credential to check, never grants access.
        mode = self.scope or self.cookie("kadr_mode_" + project) or "team"
        # Original team player URLs have no scope parameter. Keep playing
        # them when a client link is opened in another tab of the same browser.
        if self.media_request and not self.scope and self.cookie("kadr_r_" + project):
            mode = "team"
        if mode == "team":
            row = db.execute("SELECT token_hash FROM projects WHERE id=?", (project,)).fetchone()
            cookie = self.cookie("kadr_r_" + project)
        elif mode in CLIENT_MODES:
            row = db.execute("SELECT token_hash FROM client_links WHERE project=? AND mode=?",
                             (project, mode)).fetchone()
            cookie = self.cookie("kadr_" + mode + "_" + project)
        else:
            return None
        if row and self.store.accepts("review/" + row[0], cookie):
            return mode
        return None

    def authorize(self, db, project=None, *, write=False):
        mode = "team" if self.owner else project and self.reviewer(db, project)
        check(mode, "Access denied. Check the link or ask for a new one.", 403)
        check(not write or mode != "view", "This is a view-only link.", 403)
        return mode

    @staticmethod
    def require_latest(db, mode, project, video):
        if mode in CLIENT_MODES:
            check(db.execute(f"SELECT 1 WHERE ? IN ({LATEST})", (video, project)).fetchone(),
                  "The video has changed or is unavailable. Refresh the page.", 404)

    def require_comment(self, db, mode, project, row):
        check(row and (mode == "team" or mode == "client" and row["client_visible"]),
              "Comment not found.", 404)
        self.require_latest(db, mode, project, row["video"])

    def session(self):
        login = self.command == "POST"
        owner = self.owner
        project = None
        mode = None
        with self.store.connect() as db:
            if login or self.bearer is not None:
                if login:
                    self.store.limit(("login", self.ip), 90)
                    raw = text(self.payload(4096).get("token"), 256)
                    owner = hmac.compare_digest(self.store.key, raw.encode()) and not self.review_only
                else:
                    raw = self.bearer
                if not owner:
                    row = self.share_scope(db, raw)
                    check(row, "Invalid or revoked link.", 403)
                    project, mode, token_hash = row
                    if login:
                        name = "r" if mode == "team" else mode
                        self.set_cookie("kadr_" + name + "_" + project, self.store.ticket("review/" + token_hash))
                        self.set_cookie("kadr_mode_" + project, mode)
                        self.set_cookie("kadr_current", project)
                elif login:
                    self.set_cookie("kadr_admin", self.store.ticket("owner"))
                if login:
                    self.device(issue=True)
            elif not owner:
                hint = self.headers.get("X-Project") or self.query.get("projectId") or self.cookie("kadr_current")
                mode = self.reviewer(db, hint)
                if mode:
                    project = hint
        result = {"owner": bool(owner), "projectId": project}
        if mode in CLIENT_MODES:
            result["access"] = mode
        self.json(result)

    def projects(self):
        self.authorize(None)
        if self.get:
            with self.store.connect() as db:
                db.execute("BEGIN")
                result = [project_obj(self.store, db, p, True)
                          for p in db.execute("SELECT * FROM projects ORDER BY created DESC,id")]
            return self.json({"projects": result})
        title = text(self.payload().get("title"), 250)
        project = uid()
        nonce = new_secret()
        hashed = digest(self.store.share(project, nonce).encode())
        with self.store.connect(write=True) as db:
            db.execute("INSERT INTO projects VALUES(?,?,?,?,?)", (project, title, now(), nonce, hashed))
            self.store.client_links(db, project)
            row = db.execute("SELECT * FROM projects WHERE id=?", (project,)).fetchone()
            result = project_obj(self.store, db, row, True)
        self.json(result, 201)

    def project(self, project, rotate=False):
        mode = "team"
        if rotate:
            self.authorize(None)
            scope = self.payload(4096).get("scope", "all")
            check(scope in ("all", "team", *CLIENT_MODES), "Select a link type.")
        with self.store.connect(write=rotate) as db:
            if not rotate:
                db.execute("BEGIN")
                mode = self.authorize(db, project)
            else:
                if scope in ("all", "team"):
                    nonce = new_secret()
                    token_hash = digest(self.store.share(project, nonce).encode())
                    db.execute("UPDATE projects SET nonce=?,token_hash=? WHERE id=?", (nonce, token_hash, project))
                if scope != "team":
                    check(db.execute("SELECT 1 FROM projects WHERE id=?", (project,)).fetchone(),
                          "Project not found.", 404)
                    self.store.client_links(db, project, scope)
            row = db.execute("SELECT * FROM projects WHERE id=?", (project,)).fetchone()
            check(row, "Project not found.", 404)
            result = project_obj(self.store, db, row, self.owner, mode)
            if not rotate:
                device = self.device()
                query, params = COMMENT_QUERY, (project,)
                if mode == "client":
                    query += f" AND c.client_visible=1 AND c.video IN ({LATEST})"
                    params = (project, project)
                comments = [] if mode == "view" else db.execute(query + " ORDER BY c.created,c.id", params)
                result = {"project": result, "comments": [comment_obj(c, device) for c in comments]}
        if not rotate and mode == "team":
            result["project"]["changes"] = change_points(self.store, result["project"])
        self.json(result)

    def upload(self, project):
        self.authorize(None)
        size = self.length(MAX_VIDEO)
        check(size >= 16, "File too short.")
        check(self.headers.get_content_type() in ("video/mp4", "application/octet-stream"),
              "Choose an MP4 video.", 415)
        try:
            video = video_meta(self.query)
            source = ident(self.query["sourceId"]) if "sourceId" in self.query else None
            with self.store.connect() as db:
                check(db.execute("SELECT 1 FROM projects WHERE id=?", (project,)).fetchone(),
                      "Project not found.", 404)
                check_version(db, project, video, source)
        except Error as exc:
            # Reply immediately, then allow bytes already in flight to drain.
            # Closing the socket mid-write can hide a useful 409 behind a reset.
            self.close_connection = True
            self.json({"error": str(exc)}, exc.status)
            self.connection.settimeout(.2)
            deadline = time.monotonic() + .5
            remaining = min(size, 8 * MIB)
            while remaining and time.monotonic() < deadline:
                block = self.rfile.read1(min(65536, remaining))
                if not block:
                    break
                remaining -= len(block)
            return
        video_id = uid()
        target = self.store.media / (video_id + ".mp4")
        with available(self.store.uploads), self.store.capacity(size):
            complete = False
            with tempfile.NamedTemporaryFile(dir=self.store.media, delete=False, suffix=".part") as tmp:
                temp = Path(tmp.name)
            try:
                with temp.open("r+b") as f:
                    left = size
                    while left:
                        block = self.rfile.read(min(MIB, left))
                        check(block, "Upload interrupted.")
                        f.write(block)
                        left -= len(block)
                    f.flush()
                    check(mp4_ok(f, size), "Invalid or corrupt MP4.", 415)
                    os.fsync(f.fileno())
                with self.store.connect(write=True) as db:
                    check_version(db, project, video, source)
                    video.update(id=video_id, size=size, created=now())
                    db.execute("INSERT INTO videos VALUES(:id,:project,:title,:version,:filename,"
                               ":fps,:duration,:created,:size)", dict(video, project=project))
                    os.replace(temp, target)
                complete = True
            finally:
                temp.unlink(missing_ok=True)
                if not complete:
                    target.unlink(missing_ok=True)
        self.json(video, 201)

    def copy_comments(self, project, target):
        self.authorize(None)
        self.store.limit(("copy", self.ip), 60)
        payload = self.payload()
        source = ident(payload.get("sourceId"))
        roots = payload.get("ids")
        check(isinstance(roots, list) and roots, "Select at least one thread.")
        check(len(roots) <= MAX_COPY_THREADS, "Copy up to 500 threads at a time.", 413)
        check(len({ident(cid) for cid in roots}) == len(roots), "The list contains duplicate threads.")
        check(source != target, "Choose a different version.", 409)
        device = self.device()
        result = []
        with available(self.store.posts), self.store.connect(write=True) as db:
            versions = {v["id"]: v for v in db.execute(
                "SELECT * FROM videos WHERE project=? AND id IN (?,?)", (project, source, target))}
            check(len(versions) == 2, "One of these versions is missing from this project.", 404)
            old, new = versions[source], versions[target]
            check(old["title"] == new["title"] and old["created"] < new["created"],
                  "Comments can only be copied to a newer version of the same video.", 409)
            rows, skipped = copy_plan(db, project, old, new, roots)
            size = sum(row["bytes"] + row["audio_bytes"] + row["image_bytes"] for row, *_ in rows)
            # Keep media inside SQLite. No attachment bytes in the API response.
            with self.store.capacity(2 * size) if rows else contextlib.nullcontext():
                for row, cid, parent, frame, end in rows:
                    db.execute(
                        "INSERT INTO comments(project,id,video,parent,frame,end_frame,author,text,"
                        "strokes,created,device,resolved,request_hash,copied_from) "
                        "SELECT project,?,?,?,?,?,author,text,strokes,created,device,resolved,?,id "
                        "FROM comments WHERE project=? AND id=?",
                        (cid, target, parent, frame, end, digest(encode([target, cid])), project, row["id"]))
                    if row["audio_bytes"]:
                        db.execute("INSERT INTO voices(project,comment,mime,duration,data) "
                                   "SELECT project,?,mime,duration,data FROM voices "
                                   "WHERE project=? AND comment=?", (cid, project, row["id"]))
                    if row["image_bytes"]:
                        db.execute("INSERT INTO comment_images(project,comment,position,mime,data,thumb) "
                                   "SELECT project,?,position,mime,data,thumb FROM comment_images "
                                   "WHERE project=? AND comment=?", (cid, project, row["id"]))
                    saved = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
                    result.append(comment_obj(saved, device))
        self.json({"copied": len(roots) - skipped, "skipped": skipped, "comments": result})

    def poster(self, project, video):
        self.authorize(None)
        check(self.headers.get_content_type() in ("image/jpeg", "application/octet-stream"),
              "The poster must be a JPEG.", 415)
        with available(self.store.posts):
            data = self.body(MAX_POSTER)
            check(data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"),
                  "Invalid or corrupt JPEG poster.", 415)
            with self.store.capacity(len(data) * 2), self.store.connect(write=True) as db:
                check(db.execute("SELECT 1 FROM videos WHERE id=? AND project=?", (video, project)).fetchone(),
                      "Video not found.", 404)
                db.execute("INSERT OR REPLACE INTO posters VALUES(?,?)", (video, data))
        self.json({"ok": True})

    def preview(self, project, item):
        with self.store.connect() as db:
            db.execute("BEGIN")
            mode = self.authorize(db, project)
            self.require_latest(db, mode, project, item)
            row = db.execute("SELECT id,duration,fps FROM videos WHERE project=? AND id=?",
                             (project, item)).fetchone()
            check(row, "Video unavailable.", 404)
        path = self.store.previews.get(row)
        if path is False:
            return self.start(204, "video/mp4", 0)
        if path is None:
            return self.start(202, "video/mp4", 0, {"Retry-After": "2"})
        with path.open("rb") as stream:
            self.send_file(stream, "video/mp4", os.fstat(stream.fileno()).st_size)

    def media(self, project, item, kind, position=None):
        with self.store.connect() as db:
            db.execute("BEGIN")
            mode = self.authorize(db, project)
            if kind in ("image", "voice"):
                if mode != "team":
                    note = db.execute("SELECT video,client_visible FROM comments WHERE project=? AND id=?",
                                      (project, item)).fetchone()
                    self.require_comment(db, mode, project, note)
            else:
                self.require_latest(db, mode, project, item)
            if kind == "mp4":
                row = db.execute("SELECT size FROM videos WHERE project=? AND id=?",
                                 (project, item)).fetchone()
                check(row, "File not found.", 404)
                size = row["size"]
            else:
                column = "data"
                if kind == "image":
                    table = "comment_images"
                    row = db.execute("SELECT rowid,mime,thumb IS NOT NULL FROM comment_images "
                                     "WHERE project=? AND comment=? AND position=?",
                                     (project, item, position)).fetchone()
                    if row and row[2] and self.query.get("thumb") == "1":
                        column = "thumb"
                elif kind == "voice":
                    table = "voices"
                    row = db.execute("SELECT rowid, mime FROM voices WHERE project=? AND comment=?",
                                     (project, item)).fetchone()
                else:
                    table = "posters"
                    row = db.execute("SELECT p.rowid,'image/jpeg' FROM posters p "
                                     "JOIN videos v ON v.id=p.video WHERE v.project=? AND p.video=?",
                                     (project, item)).fetchone()
                check(row, "File not found.", 404)
                with db.blobopen(table, column, row[0], readonly=True) as blob:
                    return self.send_file(blob, "image/jpeg" if column == "thumb" else row[1], len(blob))
        # Never hold a SQLite snapshot during long video transfers.
        with (self.store.media / (item + ".mp4")).open("rb") as stream:
            self.send_file(stream, "video/mp4", size)

    def add_comment(self, project):
        with self.store.connect() as db:
            self.authorize(db, project, write=True)
        self.store.limit(("comments", self.ip), 180)
        # Bound peak memory while parsing large base64 bodies alongside a preview encode.
        large = self.length(MAX_JSON) > 3 * MIB
        with available(self.store.posts), self.store.large_posts if large else contextlib.nullcontext():
            data = self.payload(MAX_JSON)
            cid = ident(data.get("id"))
            vid = ident(data.get("videoId"))
            parent = data.get("parentId")
            if parent is not None:
                ident(parent)
                check(parent != cid, "A comment cannot reply to itself.")
            author = text(data.get("author"), 120)
            message = text(data.get("text", ""), 12000, False)
            frame, end = data.get("frame"), data.get("endFrame")
            strokes = drawing(data.get("strokes", []))
            voice = audio(data.pop("voice", None))
            images = parse_images(data.pop("images", []))
            media_size = (len(voice[2]) if voice else 0) + image_size(images)
            check(media_size <= MAX_ATTACHMENTS, "Images and audio exceed 10 MB in total.", 413)
            check(message or strokes != "[]" or voice or images, "Add text, a drawing, an image or a voice note.")
            device = self.device(issue=True)
            parts = [vid, parent, frame, end, author, message, strokes,
                     [*voice[:2], digest(voice[2])] if voice else None]
            if images:
                parts.append([[mime, digest(img), digest(thumb or b"")] for mime, img, thumb in images])
            fingerprint = digest(encode(parts))
            with self.store.connect(write=True) as db:
                # A rotated link cannot commit an in-flight write.
                mode = self.authorize(db, project, write=True)
                self.require_latest(db, mode, project, vid)
                row = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
                if row:
                    self.require_comment(db, mode, project, row)
                    check(row["request_hash"] == fingerprint and (row["device"] == device or self.owner),
                          "This ID is already in use.", 409)
                    result = comment_obj(row, device)
                    status = 200
                else:
                    movie = db.execute("SELECT duration,fps FROM videos WHERE id=? AND project=?",
                                       (vid, project)).fetchone()
                    check(movie, "Video not found.", 404)
                    last = math.ceil(movie["duration"] * movie["fps"])
                    check(type(frame) is int and 0 <= frame <= last, "Check the frame number.")
                    check(end is None or type(end) is int and frame <= end <= last, "Check the frame range.")
                    visible = mode == "client"
                    if parent:
                        row = db.execute("SELECT video,client_visible FROM comments WHERE project=? AND id=? AND video=?",
                                         (project, parent, vid)).fetchone()
                        self.require_comment(db, mode, project, row)
                        visible = bool(row["client_visible"])
                        # Older team tabs have no disclosure about public replies.
                        check(mode == "client" or not visible or data.get("clientReply") is True,
                              "The client will see this reply. Refresh the page before sending.", 409)
                    count, total = db.execute(
                        "SELECT COUNT(*),coalesce(SUM(length(strokes)+length(text)),0) "
                        "FROM comments WHERE project=?", (project,)).fetchone()
                    check(count < 15000 and total + len(strokes) + len(message) <= 24 * MIB,
                          "This project has reached its comment limit.", 413)
                    db.execute("INSERT INTO comments(project,id,video,parent,frame,end_frame,author,text,"
                               "strokes,created,device,request_hash,client_visible) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                               (project, cid, vid, parent, frame, end, author, message, strokes,
                                now(), device, fingerprint, int(visible)))
                    if media_size:
                        with self.store.capacity(media_size * 2):
                            save_images(db, project, cid, images)
                            if voice:
                                db.execute("INSERT INTO voices VALUES(?,?,?,?,?)", (project, cid, *voice))
                    row = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
                    result = comment_obj(row, device)
                    status = 201
        self.json(result, status)

    def change_comment(self, project, cid):
        delete = self.command == "DELETE"
        with self.store.connect() as check_db:
            self.authorize(check_db, project, write=True)
        self.store.limit(("edits", self.ip), 240)
        if not delete:
            data = self.payload()
            check(data and data.keys() <= {"resolved", "text"}, "Unknown fields.")
        with self.store.connect(write=True) as db:
            mode = self.authorize(db, project, write=True)
            row = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
            self.require_comment(db, mode, project, row)
            device = self.device()
            check(self.owner or device and device == row["device"], "This comment belongs to someone else.", 403)
            if delete:
                # IDs are client-selected. Remember creation stamps as well, so
                # reusing an ID cannot graft unrelated messages into the thread.
                parent = db.execute("SELECT id,created FROM comments WHERE project=? AND id=?",
                                    (project, row["parent"])).fetchone()
                replies = db.execute("SELECT id,created FROM comments WHERE project=? AND parent=?",
                                     (project, cid))
                replies = [list(r) for r in replies]
                sound = db.execute("SELECT data FROM voices WHERE project=? AND comment=?",
                                   (project, cid)).fetchone() if row["mime"] else None
                images = db.execute("SELECT mime,data,thumb FROM comment_images WHERE project=? AND comment=? "
                                    "ORDER BY position", (project, cid)).fetchall()
                # Keep other authors' replies as independent notes at their own frames.
                db.execute("UPDATE comments SET parent=NULL WHERE project=? AND parent=?", (project, cid))
                db.execute("DELETE FROM comments WHERE project=? AND id=?", (project, cid))
            else:
                if "resolved" in data:
                    self.authorize(None)
                    check(type(data["resolved"]) is bool, "Set a comment status.")
                    db.execute("UPDATE comments SET resolved=? WHERE project=? AND id=?",
                               (data["resolved"], project, cid))
                if "text" in data:
                    message = text(data["text"], 12000, False)
                    check(message or row["mime"] or row["image_types"] or row["strokes"] != "[]",
                          "The comment cannot be empty.")
                    db.execute("UPDATE comments SET text=? WHERE project=? AND id=?", (message, project, cid))
                row = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
                result = comment_obj(row, device)
        if delete:
            token = self.store.deleted.remember(row, "" if self.owner else device,
                                                list(parent) if parent else None, replies,
                                                sound[0] if sound else b"", images)
            result = {"ok": True, "undo": token}
        self.json(result)

    def restore_comment(self, project, cid):
        with self.store.connect() as db:
            self.authorize(db, project, write=True)
        self.store.limit(("edits", self.ip), 240)
        token = text(self.payload(4096).get("undo"), 128)
        device = self.device()
        with self.store.connect(write=True) as db:
            mode = self.authorize(db, project, write=True)
            with self.store.deleted.claim(project, cid, token, device, self.owner) as item:
                row, sound = json.loads(item.metadata), item.sound
                self.require_comment(db, mode, project, row)
                _, parent, replies = json.loads(item.links)
                row["parent"] = None
                if parent and db.execute(
                        "SELECT 1 FROM comments WHERE project=? AND id=? AND video=? AND created=?",
                        (project, parent[0], row["video"], parent[1])).fetchone():
                    row["parent"] = parent[0]
                count, total = db.execute(
                    "SELECT COUNT(*),coalesce(SUM(length(strokes)+length(text)),0) "
                    "FROM comments WHERE project=?", (project,)).fetchone()
                check(count < 15000 and total + len(row["strokes"]) + len(row["text"]) <= 24 * MIB,
                      "This project has reached its comment limit.", 413)
                try:
                    db.execute("INSERT INTO comments(project,id,video,parent,frame,end_frame,author,text,"
                               "strokes,created,device,resolved,request_hash,copied_from,client_visible) VALUES("
                               ":project,:id,:video,:parent,:frame,:end_frame,:author,:text,:strokes,"
                               ":created,:device,:resolved,:request_hash,:copied_from,:client_visible)", row)
                except sqlite3.IntegrityError:
                    raise Error(409, "The comment already exists or the video is unavailable.")
                if sound or item.images:
                    with self.store.capacity((len(sound) + image_size(item.images)) * 2):
                        save_images(db, project, cid, item.images)
                        if sound:
                            db.execute("INSERT INTO voices VALUES(?,?,?,?,?)",
                                       (project, cid, row["mime"], row["duration"], sound))
                db.executemany("UPDATE comments SET parent=? WHERE project=? AND video=? AND id=? "
                               "AND created=? AND parent IS NULL",
                               ((cid, project, row["video"], child, created) for child, created in replies))
                record = db.execute(COMMENT_QUERY + " AND c.id=?", (project, cid)).fetchone()
                result = comment_obj(record, device)
                db.commit()
        self.json(result)

    def static(self, path):
        name = "index.html" if path == "/" else path[1:]
        check(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", name), "Page not found.", 404)
        mime = TYPES.get(name.rsplit(".", 1)[-1].lower()) if "." in name else None
        file = PUBLIC / name
        check(mime and not file.is_symlink() and file.is_file(), "Page not found.", 404)
        with file.open("rb") as stream:
            self.send_file(stream, mime, os.fstat(stream.fileno()).st_size)

    def dispatch(self):
        self.store = self.server.store
        self.device_id = None
        self.get = self.command in ("GET", "HEAD")
        post = self.command == "POST"
        if self.get or self.command == "DELETE":
            check("Transfer-Encoding" not in self.headers and
                  self.headers.get_all("Content-Length", []) in ([], ["0"]), "Unexpected request data.")
        try:
            url = urlsplit(self.path)
            self.query = {key: items[-1] for key, items in parse_qs(
                url.query, keep_blank_values=True, max_num_fields=20, errors="strict").items()}
        except ValueError:
            raise Error(400, "Check the address.")
        path = url.path
        prefix = self.store.prefix
        if prefix and path.startswith(prefix + "/"):
            path = path[len(prefix):]
        check(not url.netloc and not url.scheme and path.startswith("/"), "Check the address.")
        if self.get and not path.startswith(("/api/", "/media/", "/voice/", "/image/")):
            return self.static(path)
        # Cookie-bearing cross-origin requests must not mutate private data.
        if not self.get:
            check(self.headers.get("Sec-Fetch-Site", "same-origin") not in ("cross-site", "same-site"),
                  "Open the link in this window.", 403)
            if self.headers.get("Origin"):
                try:
                    origin = urlsplit(self.headers["Origin"])
                except ValueError:
                    raise Error(403, "Request origin rejected.")
                check(origin.scheme in ("https", "http") and
                      origin.netloc.lower() == self.headers.get("Host", "").lower(),
                      "Request origin rejected.", 403)
        self.cookies = SimpleCookie()
        try:
            self.cookies.load(self.headers.get("Cookie", ""))
        except (CookieError, ValueError, KeyError):
            self.cookies.clear()
        self.ip = self.headers.get("X-Forwarded-For", self.client_address[0]).split(",")[-1].strip()[:80]
        self.scope = self.headers.get("X-Access") or self.query.get("access", "")
        self.media_request = path.startswith(("/media/", "/image/", "/voice/"))
        check(self.scope in ("", "team", *CLIENT_MODES), "Access denied.", 403)
        self.review_only = bool(self.scope) or self.headers.get("X-Role", "").lower() == "review"
        self.bearer = None
        if "Authorization" in self.headers:
            match = re.fullmatch(r"Bearer +([a-zA-Z0-9_-]{1,256})", self.headers["Authorization"], re.I)
            check(match, "Invalid access key.", 403)
            self.bearer = match[1]
            is_owner = hmac.compare_digest(self.bearer.encode(), self.store.key)
        else:
            is_owner = self.store.accepts("owner", self.cookie("kadr_admin"))
        self.owner = is_owner and not self.review_only
        if path == "/api/session" and (self.get or post):
            return self.session()
        if path == "/api/projects" and (self.get or post):
            return self.projects()
        match = re.fullmatch(rf"/media/({IDENT})/({IDENT})\.(mp4|jpg)", path)
        if match and self.get:
            return self.media(*match.groups())
        match = re.fullmatch(rf"/media/({IDENT})/({IDENT})\.preview\.mp4", path)
        if match and self.get:
            return self.preview(*match.groups())
        match = re.fullmatch(rf"/image/({IDENT})/({IDENT})/([0-3])", path)
        if match and self.get:
            return self.media(match[1], match[2], "image", int(match[3]))
        match = re.fullmatch(rf"/voice/({IDENT})/({IDENT})", path)
        if match and self.get:
            return self.media(*match.groups(), "voice")
        match = re.fullmatch(rf"/api/projects/({IDENT})(/.*)?", path)
        if match:
            project, suffix = match.groups()
            if self.get and not suffix:
                return self.project(project)
            if post and suffix == "/rotate":
                return self.project(project, True)
            if post and suffix == "/videos":
                return self.upload(project)
            if post and suffix == "/comments":
                return self.add_comment(project)
            match = re.fullmatch(rf"/videos/({IDENT})/copy-comments", suffix or "")
            if post and match:
                return self.copy_comments(project, match[1])
            match = re.fullmatch(rf"/videos/({IDENT})/poster", suffix or "")
            if post and match:
                return self.poster(project, match[1])
            match = re.fullmatch(rf"/comments/({IDENT})/restore", suffix or "")
            if post and match:
                return self.restore_comment(project, match[1])
            match = re.fullmatch(rf"/comments/({IDENT})", suffix or "")
            if match and self.command in ("PATCH", "DELETE"):
                return self.change_comment(project, match[1])
        raise Error(404, "Page not found.")

    def serve(self):
        self.sent = False
        self.pending = []
        try:
            self.dispatch()
            return
        except Error as exc:
            code, msg, extra = exc.status, str(exc), exc.headers
        except (ConnectionError, TimeoutError):
            self.close_connection = True
            return
        except FileNotFoundError:
            code, msg, extra = 404, "File not found.", {}
        except (OSError, sqlite3.Error) as exc:
            full = getattr(exc, "errno", None) == errno.ENOSPC or getattr(exc, "sqlite_errorcode", None) == sqlite3.SQLITE_FULL
            code, msg, extra = (507, "Insufficient space.", {}) if full else (503, "Storage unavailable.", {})
        except Exception as exc:
            print("Error handling request", type(exc).__name__, flush=True)
            code, msg, extra = 500, "Server error.", {}
        self.close_connection = True
        if not self.sent:
            with contextlib.suppress(ConnectionError, TimeoutError):
                self.json({"error": msg}, code, extra)

    do_GET = do_HEAD = do_POST = do_DELETE = do_PATCH = serve


class KadrServer(ThreadingHTTPServer):
    request_queue_size = 48
    allow_reuse_address = True

    def __init__(self, address, store):
        self.store = store
        self.slots = threading.BoundedSemaphore(32)
        super().__init__(address, Handler)

    def process_request(self, request, client_address):
        request.settimeout(90)
        self.slots.acquire()
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def main():
    parser = argparse.ArgumentParser(description="SPLACES Review video server")
    parser.add_argument("--data", type=Path, default=PUBLIC.parent / ".private/local",
                        help="Directory for private data (default: .private/local)")
    parser.add_argument("--open", action="store_true", help="Open the owner view in your local browser")
    parser.add_argument("--port", type=int, default=18652)
    args = parser.parse_args()
    os.umask(0o077)
    if args.data.resolve().is_relative_to(PUBLIC.resolve()):
        parser.error("Choose a data directory outside public/.")
    store = Store(args.data, os.environ.get("KADR_PREFIX", ""))
    with KadrServer(("127.0.0.1", args.port), store) as server:
        print(f"SPLACES Review listening on 127.0.0.1:{server.server_port}", flush=True)
        if args.open:
            import webbrowser
            url = f"http://127.0.0.1:{server.server_port}{store.prefix}/#a=" + store.key.decode("ascii")
            if not webbrowser.open(url):
                print("Could not open a browser. See the manual sign-in steps in README.md.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
