"""Download an authorized Bandcamp file and cache the selected track atomically."""
import json
import os
from pathlib import Path
import re
import shutil
import struct
import sys
import tempfile
import time
import unicodedata
import zipfile
from urllib.parse import urlsplit, urlunsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

MAX_BYTES = 4 * 1024**3


def trusted(url):
    parts = urlsplit(url)
    host = parts.hostname or ""
    if (parts.scheme != "https" or parts.username or parts.password or
            parts.port not in (None, 443) or not (host == "bandcamp.com" or
            host.endswith(".bandcamp.com") or host.endswith(".bcbits.com"))):
        raise ValueError("origin")
    return url


class SiteRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return super().redirect_request(req, fp, code, msg, headers, trusted(newurl))


class DownloadNotReady(Exception):
    pass


class DownloadExpired(Exception):
    pass


def parse_status(raw):
    text = raw.decode().strip()
    if text.startswith("{"):
        return json.loads(text)
    # The service also wraps its JSON in a Downloads.statResult callback.
    match = re.search(r"Downloads\.statResult\(\s*(\{.*\})\s*\)", text, re.DOTALL)
    if not match:
        raise ValueError("status")
    return json.loads(match[1])


def ready_url(opener, url):
    seen = {url}
    for attempt in range(6):
        parts = urlsplit(trusted(url))
        if not parts.path.startswith("/download/"):
            return url
        query = parts.query + "&.vrs=1&.rand=" + str(time.time_ns())
        stat = urlunsplit(parts._replace(path="/statdownload/" + parts.path[len("/download/"):], query=query))
        req = Request(stat, headers={"Accept": "application/json", "Origin": "https://bandcamp.com"})
        with opener.open(req, timeout=30) as response:
            try:
                raw = response.read(65536)
                status = parse_status(raw)
            except ValueError:
                raise DownloadNotReady()
        if status.get("result") == "ok":
            return trusted(status.get("download_url") or url)
        if status.get("errortype") == "ExpirationError":
            raise DownloadExpired()
        if status.get("errortype") == "ExpiredFreeDownloadError":
            if not status.get("retry_url"):
                raise DownloadExpired()
            retry = trusted(status["retry_url"])
            if retry in seen or not urlsplit(retry).path.startswith("/download/"):
                raise DownloadExpired()
            seen.add(retry)
            url = retry
        elif status.get("result") == "err":
            raise DownloadNotReady()
        if attempt < 5:
            time.sleep(2)
    raise DownloadNotReady()


def download(opener, url, dest):
    with opener.open(ready_url(opener, url), timeout=60) as response:
        if response.headers.get_content_type() in ("text/html", "text/plain", "application/json"):
            raise DownloadNotReady()
        total = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BYTES:
                raise ValueError("size")
            dest.write(chunk)
        if response.headers.get("Content-Length") and total != int(response.headers["Content-Length"]):
            raise ValueError("incomplete")
    dest.seek(0)


def normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def track_title(stream):
    if stream.read(4) != b"fLaC":
        return None
    consumed = 0
    while consumed < 4 * 1024**2:
        header = stream.read(4)
        if len(header) != 4:
            break
        size = int.from_bytes(header[1:], "big")
        consumed += size + 4
        if consumed > 4 * 1024**2:
            break
        block = stream.read(size)
        if header[0] & 127 == 4:
            pos = 4 + struct.unpack_from("<I", block)[0]
            count = struct.unpack_from("<I", block, pos)[0]
            pos += 4
            for _ in range(min(count, 100000)):
                length = struct.unpack_from("<I", block, pos)[0]
                pos += 4
                field = block[pos:pos + length].decode("utf-8", "replace")
                pos += length
                key, sep, value = field.partition("=")
                if sep and key.casefold() == "title":
                    return normalized(value)
        if header[0] & 128:
            break
    return None


def save(stream, target):
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as out:
        temp = Path(out.name)
    try:
        with temp.open("wb") as out:
            if stream.read(4) != b"fLaC":
                raise ValueError("format")
            out.write(b"fLaC")
            shutil.copyfileobj(stream, out, 1024 * 1024)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def extract(source, folder, tracks, single, selected):
    if not zipfile.is_zipfile(source):
        source.seek(0)
        if single == selected:
            save(source, folder / (selected + ".flac"))
        return
    titles = {}
    for track in tracks:
        titles.setdefault(normalized(track["name"]), []).append(track["id"])
    matches = {}
    with zipfile.ZipFile(source) as archive:
        files = [f for f in archive.infolist() if f.filename.lower().endswith(".flac")]
        if len(files) > 1000 or sum(f.file_size for f in files) > MAX_BYTES:
            raise ValueError("size")
        for entry in files:
            with archive.open(entry) as reader:
                title = track_title(reader)
            ids = titles.get(title, [])
            if len(ids) == 1:
                matches.setdefault(ids[0], []).append(entry)
            elif len(files) == 1 and single == selected:
                matches.setdefault(selected, []).append(entry)
        for track_id, entries in matches.items():
            if len(entries) == 1:
                with archive.open(entries[0]) as reader:
                    save(reader, folder / (track_id + ".flac"))


def main(data):
    owner, selected = data["owner"], data["selected"]
    if not re.fullmatch(r"[1-9][0-9]*", owner) or not all(
            re.fullmatch(r"t[1-9][0-9]*", t) for t in [selected] + [r["id"] for r in data["tracks"]]):
        raise ValueError("id")
    folder = Path(data["dataDir"]) / "files" / "flac" / owner
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    proxy = data.get("proxy")
    handlers = [SiteRedirects()]
    if proxy:
        if not re.fullmatch(r"http://(?:localhost|127\.0\.0\.1|\[::1\]):[0-9]{1,5}/?", proxy):
            raise ValueError("proxy")
        handlers.append(ProxyHandler({"https": proxy}))
    with tempfile.TemporaryFile(dir=folder) as src:
        download(build_opener(*handlers), data["url"], src)
        extract(src, folder, data["tracks"], data.get("single"), selected)
    return (folder / (selected + ".flac")).is_file()


if __name__ == "__main__":
    try:
        sys.exit(0 if main(json.load(sys.stdin)) else 2)
    except DownloadExpired:
        sys.exit(4)
    except DownloadNotReady:
        sys.exit(3)
    except Exception:
        sys.exit(1)
