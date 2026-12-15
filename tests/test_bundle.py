import http.client
import io
import json
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

import lan_file_hub as hub
from file_bundle import MAX_FILES


class BundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = hub.Store(Path(temp.name))
        server = hub.make_server("127.0.0.1", 0, self.store, "test-bundle-code-1234")
        self.port = server.server_port
        self.addCleanup(server.server_close)
        self.enter_patch = patch.object(hub.Handler, "log_message", lambda *args: None)
        self.enter_patch.start()
        self.addCleanup(self.enter_patch.stop)
        threading.Thread(target=server.serve_forever, args=(.02,), daemon=True).start()
        self.addCleanup(server.shutdown)
        login = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        login.request("POST", "/api/login", json.dumps({"code": server.access_code}),
                      {"Content-Type": "application/json"})
        response = login.getresponse()
        self.cookie = response.getheader("Set-Cookie").split(";")[0]
        response.read()
        login.close()

    def add_file(self, name, data):
        key = self.store.new_upload(name, len(data), "测试")["id"]
        if data:
            self.store.write_chunk(key, 0, len(data), io.BytesIO(data))
        self.store.complete_upload(key)
        return key

    def download(self, ids, *, authenticated=True):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            connection.request("GET", "/api/bundle?ids=" + ",".join(ids),
                               headers={"Cookie": self.cookie} if authenticated else {})
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def test_archive_streams_unicode_duplicates_and_empty_files(self):
        data = bytes(range(256)) * 5000
        keys = [self.add_file("照片.png", data), self.add_file("照片.PNG", b""),
                self.add_file("CON.txt", b"message"), self.add_file("../test", b"safe")]
        status, body = self.download(keys)
        self.assertEqual(status, 200)
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.namelist(), ["照片.png", "照片 (2).PNG", "_CON.txt", "_test"])
            self.assertEqual(archive.read("照片.png"), data)
            self.assertEqual(archive.read("照片 (2).PNG"), b"")
            self.assertEqual(archive.read("_test"), b"safe")
        self.assertFalse(self.store.downloads)

    def test_rejected_selections_dont_leak_data_or_pin_files(self):
        key = self.add_file("test.txt", b"private")
        self.assertEqual(self.download([key], authenticated=False)[0], 401)
        for selection in ([], [key, key], ["..%2Fsecret"], list(map(str, range(MAX_FILES + 1)))):
            self.assertEqual(self.download(selection)[0], 400)
        status, body = self.download([key, "missing"])
        self.assertEqual(status, 404)
        self.assertNotIn(b"private", body)
        self.assertFalse(self.store.downloads)

    def test_source_failure_does_not_finalize_a_partial_archive(self):
        first = self.add_file("first.txt", b"first file")
        second = self.add_file("second.txt", b"second file")
        original = self.store.open_download

        def faulty_source(key):
            source, meta = original(key)
            if key == second:
                broken = Mock(wraps=source)
                broken.read.side_effect = [b"sec", b""]
                return broken, meta
            return source, meta

        with patch.object(self.store, "open_download", side_effect=faulty_source):
            status, body = self.download([first, second])
        self.assertEqual(status, 200)  # Headers have already been sent.
        self.assertIn(b"first file", body)
        self.assertFalse(zipfile.is_zipfile(io.BytesIO(body)))
        self.assertFalse(self.store.downloads)

    def test_changed_source_size_rejected_before_streaming(self):
        key = self.add_file("file.txt", b"content")
        (self.store.files_dir / key).write_bytes(b"short")
        self.assertEqual(self.download([key])[0], 409)
        self.assertFalse(self.store.downloads)
