import hashlib
import io
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

import start_public


class PublicLauncherTests(unittest.TestCase):
    def test_redirected_ansi_console_can_display_chinese(self):
        output = io.BytesIO()
        console = io.TextIOWrapper(output, encoding="cp1252")
        with patch.object(start_public.sys, "stdout", console):
            start_public.configure_console()
            print("文件传输", flush=True)
        self.assertEqual(output.getvalue().decode("utf-8").splitlines(), ["文件传输"])
        console.detach()

    def test_download_is_verified_before_executing(self):
        with tempfile.TemporaryDirectory() as folder:
            payload = b"verified executable"
            assets = {("Windows", "amd64"): ("cloudflared.exe", hashlib.sha256(payload).hexdigest())}
            with patch.object(start_public, "ROOT", Path(folder)), patch.object(start_public, "ASSETS", assets), patch.object(start_public, "asset_key", return_value=("Windows", "amd64")), patch.object(start_public.urllib.request, "urlopen", return_value=io.BytesIO(payload)) as download:
                result = start_public.install_cloudflared()
                self.assertEqual(result.read_bytes(), payload)
                self.assertEqual(start_public.install_cloudflared(), result)
                self.assertEqual(download.call_count, 1)

    def test_checksum_failure_never_installs_binary(self):
        with tempfile.TemporaryDirectory() as folder:
            assets = {("Windows", "amd64"): ("cloudflared.exe", "0" * 64)}
            with patch.object(start_public, "ROOT", Path(folder)), patch.object(start_public, "ASSETS", assets), patch.object(start_public, "asset_key", return_value=("Windows", "amd64")), patch.object(start_public.urllib.request, "urlopen", return_value=io.BytesIO(b"tampered")):
                with self.assertRaisesRegex(RuntimeError, "SHA-256"):
                    start_public.install_cloudflared()
                self.assertFalse(any(Path(folder).rglob("*.exe")))
                self.assertFalse(any(Path(folder).rglob("*.part")))

    def test_failed_server_never_gets_public_tunnel(self):
        process = Mock()
        process.poll.return_value = 1
        with self.assertRaises(RuntimeError):
            start_public.wait_for_server(process, 8765)

    def test_forced_stop_reaps_unresponsive_child(self):
        process = Mock()
        process.poll.return_value = None
        process.wait.side_effect = [subprocess.TimeoutExpired("cloudflared", 8), 0]
        start_public.stop(process)
        process.terminate.assert_called_once()
        process.kill.assert_called_once()
        self.assertEqual(process.wait.call_count, 2)

    def test_tunnel_url_has_expected_https_host(self):
        self.assertEqual(start_public.URL_PATTERN.search("INF https://sample-sharing.trycloudflare.com connected").group(), "https://sample-sharing.trycloudflare.com")
        for invalid in (
            "http://sample-sharing.trycloudflare.com",
            "https://share.trycloudflare.com.example.org",
            "https://share.trycloudflare.com@evil.example",
            "https://-foo.trycloudflare.com",
            "https://foo-.trycloudflare.com",
            "https://share.trycloudflare.com/path",
            "https://share.trycloudflare.com?test=1",
        ):
            with self.subTest(invalid=invalid):
                self.assertIsNone(start_public.URL_PATTERN.search(invalid))

    def test_unauthenticated_backend_is_never_exposed(self):
        server = Mock()
        server.poll.return_value = None
        opener = Mock()
        response = io.BytesIO(b'{"auth_required":false,"authenticated":false}')
        response.status = 200
        opener.open.return_value = response
        with patch.object(start_public.urllib.request, "build_opener", return_value=opener):
            with self.assertRaisesRegex(RuntimeError, "访问码"):
                start_public.wait_for_server(server, 8765)

    def test_registered_tunnel_publishes_private_address_until_shutdown(self):
        address = "https://my-file-hub.trycloudflare.com"
        access_code = "for-unit-testing-only"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            env = {"FILE_HUB_ACCESS_CODE": access_code, "FILE_HUB_PUBLIC_URL": "https://stale.example"}
            published = []
            runs = []
            for register in (True, False, None):
                server = Mock()
                server.poll.return_value = None
                tunnel = Mock()
                tunnel.poll.return_value = None
                messages = f"INF |  {address}   |\n"
                if register:
                    messages += "INF Registered tunnel connection connIndex=0\n"
                elif register is None:
                    messages = "quick tunnel provisioning failed with status 429: rate limited\n"
                tunnel.stdout = io.StringIO(messages)

                def fake_start(command, **kwargs):
                    child_env = kwargs["env"]
                    if "tunnel" in command:
                        self.assertNotIn("FILE_HUB_ACCESS_CODE", child_env)
                        self.assertFalse(runs[-1].exists())
                        return tunnel
                    self.assertEqual(child_env["FILE_HUB_ACCESS_CODE"], access_code)
                    self.assertNotIn("FILE_HUB_PUBLIC_URL", child_env)
                    path = Path(child_env["FILE_HUB_PUBLIC_URL_FILE"])
                    self.assertEqual(path.parent.parent, root / ".filehub")
                    runs.append(path)
                    return server

                def on_shutdown():
                    if runs[-1].exists():
                        published.append(runs[-1].read_text(encoding="ascii").strip())

                tunnel.terminate.side_effect = on_shutdown
                with (patch.object(start_public, "ROOT", root),
                      patch.dict(os.environ, env),
                      patch.object(start_public, "install_cloudflared", return_value=root / "fake-tunnel"),
                      patch.object(start_public, "wait_for_server"),
                      patch.object(start_public.subprocess, "Popen", side_effect=fake_start),
                      patch.object(start_public.socket, "socket"),
                      patch.object(start_public.sys, "stdout", io.StringIO()) as output,
                      patch.object(start_public.sys, "stderr", io.StringIO()) as errors):
                    # EOF from the fake process simulates disconnection.
                    self.assertEqual(start_public.main(["--port", "8765"]), 1)
                    self.assertEqual(address in output.getvalue(), bool(register))
                    if register is None:
                        self.assertIn("429", errors.getvalue())
                    self.assertNotIn(access_code, output.getvalue())
                server.terminate.assert_called_once()
                tunnel.terminate.assert_called_once()
                self.assertFalse(runs[-1].parent.exists())
                log = (root / ".filehub" / "tunnel-8765.log").read_text(encoding="utf-8")
                self.assertNotIn(address, log)
                self.assertNotIn(access_code, log)
            self.assertEqual(len(set(runs)), len(runs))
            self.assertEqual(published, [address])

    def test_mac_installer_only_extracts_the_executable(self):
        payload = io.BytesIO()
        with tarfile.open(mode="w:gz", fileobj=payload) as archive:
            for name in ("../outside", "./cloudflared"):
                entry = tarfile.TarInfo(name)
                entry.size = 3
                archive.addfile(entry, io.BytesIO(b"exe"))
        digest = hashlib.sha256(payload.getvalue()).hexdigest()
        key = ("Darwin", "arm64")
        payload.seek(0)
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(start_public, "ROOT", Path(folder)),
              patch.object(start_public, "ASSETS", {key: ("mac-arm.tgz", digest)}),
              patch.object(start_public, "asset_key", return_value=key),
              patch.object(start_public.urllib.request, "urlopen", return_value=payload)):
            self.assertEqual(start_public.install_cloudflared().read_bytes(), b"exe")
            self.assertFalse(any(Path(folder).rglob("outside")))

    @unittest.skipUnless(os.name == "nt", "Windows Job Objects")
    def test_windows_abrupt_exit_terminates_children(self):
        # The disposable child inherits the pipe. communicate() only sees EOF
        # if Windows closes that child when its parent exits abruptly.
        command = (
            "import os, start_public, subprocess, sys\n"
            "start_public.bind_windows_process_tree()\n"
            "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(12)'], stdout=sys.stdout)\n"
            "os._exit(23)\n"
        )
        result = subprocess.run(
            [sys.executable, "-B", "-c", command], cwd=start_public.ROOT,
            stdout=subprocess.PIPE, timeout=6,
        )
        self.assertEqual(result.returncode, 23)


if __name__ == "__main__":
    unittest.main()
