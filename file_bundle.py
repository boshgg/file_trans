"""Authenticated, diskless ZIP downloads for a selection of shared files."""
from __future__ import annotations

import os
import re
import threading
import unicodedata
import urllib.parse
import zipfile
from contextlib import ExitStack
from datetime import datetime
from pathlib import PurePath
from typing import TYPE_CHECKING, BinaryIO

if TYPE_CHECKING:
    from lan_file_hub import Handler

MAX_FILES = 50
# Each active response can hold up to MAX_FILES open handles.
_slots = threading.BoundedSemaphore(4)
_reserved = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", re.I)


class ArchiveStream:
    """Drop ZipFile's automatic final directory if streaming ever failed."""

    def __init__(self, output: BinaryIO) -> None:
        self.output = output
        self.aborted = False

    def write(self, data: bytes) -> int:
        if not self.aborted:
            self.output.write(data)
        return len(data)

    def flush(self) -> None:
        if not self.aborted:
            self.output.flush()


def member_name(name: str, used: set[str]) -> str:
    """Flatten names for extraction and avoid collisions on case-insensitive disks."""
    name = unicodedata.normalize("NFC", name)
    name = re.sub(r'[\x00-\x1f\x7f<>:"/\\|?*]', "_", name).strip(" .") or "file"
    if _reserved.match(name):
        name = "_" + name
    suffix = PurePath(name).suffix
    if len(suffix.encode()) > 32:
        suffix = ""
    stem = name.removesuffix(suffix)
    limit = 240 - len(suffix.encode())
    stem = stem.encode()[:limit].decode(errors="ignore").rstrip(" .") or "file"
    number = 1
    while True:
        candidate = stem + (f" ({number})" if number > 1 else "") + suffix
        if candidate.casefold() not in used:
            used.add(candidate.casefold())
            return candidate
        number += 1


def send_bundle(handler: Handler, query: str) -> None:
    values = urllib.parse.parse_qs(query).get("ids", [])
    ids = values[0].split(",") if len(values) == 1 else []
    if (not 1 <= len(ids) <= MAX_FILES or len(ids) != len(set(ids))
            or not all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", key) for key in ids)):
        handler.send_json({"error": f"请选取 1 到 {MAX_FILES} 个不同的文件。"}, 400)
        return
    if not _slots.acquire(blocking=False):
        handler.send_json({"error": "打包任务较多，请稍后再试。"}, 503, {"Retry-After": "5"})
        return
    with ExitStack() as stack:
        stack.callback(_slots.release)
        # Pin every file before sending headers. Cleanup can then run during the
        # download, without cutting it short or returning an incomplete set.
        members = []
        used: set[str] = set()
        for key in ids:
            source, meta = handler.store.open_download(key)
            stack.callback(handler.store.close_download, key, source)
            info = zipfile.ZipInfo(member_name(meta["original_name"], used), datetime.now().timetuple()[:6])
            info.file_size = os.fstat(source.fileno()).st_size
            if info.file_size != meta["size"]:
                stack.close()
                handler.send_json({"error": "文件大小已变化，请检查原文件并重新上传。"}, 409)
                return
            members.append((info, source))
        handler.send_response(200)
        handler.send_header("Content-Type", "application/zip")
        handler.send_header("Content-Disposition", 'attachment; filename="File-Hub.zip"')
        handler.end_headers()
        stream = ArchiveStream(handler.wfile)
        try:
            # A non-seekable stream makes ZipFile use data descriptors. Store
            # bytes directly, including ZIP64 for files beyond the classic limit.
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_STORED) as bundle:
                try:
                    for info, source in members:
                        remaining = info.file_size
                        with bundle.open(info, "w") as target:
                            while remaining:
                                chunk = source.read(min(1024 * 1024, remaining))
                                if not chunk:
                                    raise OSError("file changed during download")
                                target.write(chunk)
                                remaining -= len(chunk)
                except Exception:
                    stream.aborted = True
                    raise
        except (OSError, ValueError):
            # Never append a second HTTP response to a partial archive.
            handler.close_connection = True
