#!/usr/bin/env python3
"""Start File Hub behind an authenticated, temporary Cloudflare HTTPS tunnel."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import queue
import re
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parent
VERSION = "2026.9.1"
# Official GitHub release asset SHA-256 digests; upgrades are intentional.
ASSETS = {
    ("Windows", "amd64"): ("cloudflared-windows-amd64.exe", "2837888cc0f5d58f15b6dc478376de90b4d3ba5241c7947455d1e0a0df429712"),
    ("Windows", "386"): ("cloudflared-windows-386.exe", "11b6e4b2d306950bd87e7caa4deee8e80a32d71ffee555a96237a76651eeae4c"),
    ("Darwin", "amd64"): ("cloudflared-darwin-amd64.tgz", "ff0d3b51d5ff70eceef89d6b32145fee985018a2174596a5dbe405e2766e2ac4"),
    ("Darwin", "arm64"): ("cloudflared-darwin-arm64.tgz", "c27ab8fd0aa489449e3d201eb02f957ef460a13b613662928b1b23394bf1bcfe"),
    ("Linux", "amd64"): ("cloudflared-linux-amd64", "03f1f25d1cc93b9ad6c60569d44060bc4f17ed97075760ed8cfca4b12dcd68cc"),
    ("Linux", "arm64"): ("cloudflared-linux-arm64", "3d97437c71848bd8df68041e12436b484a661d95073ea1937f01a845ce88faa3"),
}
# The CLI prints the origin in a box, padded with spaces. Never accept the
# prefix of a longer host, a URL with credentials, or a path/query string.
URL_PATTERN = re.compile(
    r"(?<!\S)https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com(?=\s|$)"
)


def configure_console() -> None:
    # Redirected Windows output otherwise inherits a legacy ANSI code page.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="backslashreplace")


def asset_key() -> tuple[str, str]:
    machine = platform.machine().lower()
    arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64", "i386": "386", "i686": "386", "x86": "386"}.get(machine, machine)
    if platform.system() == "Windows" and arch == "arm64":
        arch = "amd64"  # Windows 11 ARM runs the official x64 build.
    return platform.system(), arch


def digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def install_cloudflared(custom: str | None = None) -> Path:
    configure_console()
    if custom:
        binary = Path(custom).expanduser().resolve()
        if not binary.is_file():
            raise RuntimeError(f"找不到指定程序：{binary}")
        return binary
    key = asset_key()
    if key not in ASSETS:
        raise RuntimeError("当前平台没有内置下载配置。请安装官方 cloudflared 后使用 --cloudflared 路径。")
    name, expected = ASSETS[key]
    cache = ROOT / ".filehub" / "bin" / VERSION
    cache.mkdir(parents=True, exist_ok=True)
    asset = cache / name
    if not asset.exists() or digest(asset) != expected:
        print(f"首次准备公网组件 cloudflared {VERSION}，正在从官方 GitHub 下载…", flush=True)
        url = f"https://github.com/cloudflare/cloudflared/releases/download/{VERSION}/{name}"
        with tempfile.NamedTemporaryFile(dir=cache, suffix=".part", delete=False) as partial:
            temporary = Path(partial.name)
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "File-Hub/2"})
            with urllib.request.urlopen(request, timeout=60) as response, temporary.open("wb") as target:
                total = 0
                for block in iter(lambda: response.read(1024 * 1024), b""):
                    total += len(block)
                    if total > 150 * 1024 * 1024:
                        raise RuntimeError("下载大小超出预期，已停止。")
                    target.write(block)
            if digest(temporary) != expected:
                raise RuntimeError("cloudflared SHA-256 校验失败，已拒绝运行。")
            try:
                temporary.replace(asset)
            except PermissionError:
                # A concurrent launcher may already be running the verified
                # executable, preventing its replacement on Windows.
                if not asset.is_file() or digest(asset) != expected:
                    raise
        finally:
            temporary.unlink(missing_ok=True)
    if name.endswith(".tgz"):
        binary = cache / name.removesuffix(".tgz")
        # Extract only the expected executable, never archive-controlled paths.
        with tarfile.open(asset, "r:gz") as archive:
            member = next((m for m in archive if m.name in ("cloudflared", "./cloudflared")), None)
            if not member or not member.isfile() or not 0 < member.size <= 150 * 1024 * 1024:
                raise RuntimeError("压缩包中的 cloudflared 文件不符合预期。")
            source = archive.extractfile(member)
            if source is None:
                raise RuntimeError("无法读取 cloudflared。")
            # Never truncate a binary another launcher may already be using.
            with tempfile.NamedTemporaryFile(dir=cache, suffix=".part", delete=False) as output:
                temporary = Path(output.name)
                try:
                    with source:
                        while block := source.read(1024 * 1024):
                            output.write(block)
                    output.close()
                    temporary.chmod(0o700)
                    temporary.replace(binary)
                finally:
                    temporary.unlink(missing_ok=True)
    else:
        binary = asset
    if os.name != "nt":
        binary.chmod(0o700)
    return binary


def stop(process: subprocess.Popen | None) -> None:
    if process is not None and process.poll() is None:
        try:
            process.terminate()
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def bind_windows_process_tree() -> None:
    """Keep child lifetimes tied to this CLI even when a console is closed."""
    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [
            ("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
            ("flags", wintypes.DWORD), ("min_size", ctypes.c_size_t),
            ("max_size", ctypes.c_size_t), ("active_processes", wintypes.DWORD),
            ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
            ("scheduling", wintypes.DWORD),
        ]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [
            ("basic", BasicLimits), ("io_counters", ctypes.c_ulonglong * 6),
            ("memory_limits", ctypes.c_size_t * 4),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD,
    ]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not (kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            and kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess())):
        error = ctypes.get_last_error()
        kernel.CloseHandle(job)
        raise ctypes.WinError(error)
    # Intentionally retain this non-inheritable handle for the CLI's lifetime.
    # Windows closes it on exit, including abrupt console close and process kill.


def wait_for_server(process: subprocess.Popen, port: int) -> None:
    # Bypass system proxies for the loopback health check.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(80):
        if process.poll() is not None:
            raise RuntimeError("文件服务器启动失败，请查看上方提示。")
        try:
            with opener.open(f"http://127.0.0.1:{port}/api/status", timeout=1) as response:
                data = json.loads(response.read(16 * 1024))
                if (response.status == 200 and isinstance(data, dict)
                        and data.get("auth_required") is True and data.get("authenticated") is False
                        and process.poll() is None):
                    return
                raise RuntimeError("本地文件服务未启用访问码验证，已停止公网分享。")
        except ValueError as exc:
            raise RuntimeError("本机端口响应异常，已停止公网分享。") from exc
        except OSError:
            time.sleep(0.15)
    raise RuntimeError("文件服务器没有及时就绪。")


def run_tunnel(binary: Path, args: argparse.Namespace, server_args: list[str], runtime: Path) -> None:
    url_file = runtime / "public-url.txt"
    config = runtime / "quick-tunnel.yml"
    config.write_text("{}\n", encoding="utf-8")
    log_file = runtime.parent / f"tunnel-{args.port}.log"
    env = os.environ.copy()
    env.pop("FILE_HUB_PUBLIC_URL", None)
    env.update(PYTHONUNBUFFERED="1", PYTHONUTF8="1", FILE_HUB_PUBLIC_URL_FILE=str(url_file))
    # Forward the access code only to the backend, never the tunnel process.
    tunnel_env = {key: value for key, value in os.environ.items() if not key.startswith("FILE_HUB_")}
    server = tunnel = reader = None
    try:
        server = subprocess.Popen([
            sys.executable, "-B", str(ROOT / "lan_file_hub.py"), *server_args,
            "--host", "127.0.0.1", "--port", str(args.port), "--trust-proxy",
        ], cwd=ROOT, env=env)
        wait_for_server(server, args.port)
        command = [
            str(binary), "tunnel", "--config", str(config), "--no-autoupdate",
            "--url", f"http://127.0.0.1:{args.port}", "--protocol", args.protocol,
        ]
        tunnel = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8",
            errors="replace", env=tunnel_env,
        )
        events: queue.SimpleQueue[str | None] = queue.SimpleQueue()

        def collect() -> None:
            assert tunnel is not None and tunnel.stdout is not None
            try:
                with tunnel.stdout:
                    for line in tunnel.stdout:
                        events.put(line)
            finally:
                events.put(None)

        reader = threading.Thread(target=collect, daemon=True, name="tunnel-output")
        reader.start()
        deadline = time.monotonic() + 90
        url = None
        registered = announced = False
        print("正在建立公网连接，请稍候…", flush=True)
        with log_file.open("w", encoding="utf-8", buffering=1) as log:
            while True:
                if server.poll() is not None:
                    raise RuntimeError("文件服务器已退出，公网入口将同时关闭。")
                if not announced and time.monotonic() > deadline:
                    raise RuntimeError(f"90 秒内未能建立公网连接。请查看 {log_file}，或使用局域网启动器。")
                try:
                    line = events.get(timeout=0.5)
                except queue.Empty:
                    if tunnel.poll() is None:
                        continue
                    line = None
                if line is None:
                    raise RuntimeError(f"公网连接已退出。详情见 {log_file}。")
                # Diagnostic logs need no copy of the temporary share address.
                log.write(URL_PATTERN.sub("[分享地址]", line))
                if announced:
                    continue
                if "provisioning failed with status 429" in line:
                    raise RuntimeError(
                        "Cloudflare 暂时限制了创建公网地址的频率（429）。请稍后再试，"
                        "或先使用局域网启动器。已有的共享文件会保留。"
                    )
                match = URL_PATTERN.search(line)
                if match:
                    url = match.group(0)
                if "Registered tunnel connection" in line:
                    registered = True
                if url and registered and tunnel.poll() is None:
                    temporary = url_file.with_suffix(".tmp")
                    temporary.write_text(url + "\n", encoding="ascii")
                    temporary.replace(url_file)
                    announced = True
                    print(
                        f"\n跨网络访问地址：{url}\n登录后可在本机网页复制公网链接，请单独告知接收者访问码。\n"
                        "这是临时链接，请保持此窗口打开、电脑开机并联网。重启后链接会改变。\n"
                        "按 Ctrl+C 停止公网分享。\n", flush=True,
                    )
    finally:
        try:
            stop(tunnel)
        finally:
            stop(server)
        if reader is not None:
            reader.join(timeout=2)


def main(argv: list[str] | None = None) -> int:
    configure_console()
    parser = argparse.ArgumentParser(
        description="启动临时公网 HTTPS 文件中转站（电脑须保持开机）。其余参数传给文件服务器。",
        allow_abbrev=False,
    )
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--cloudflared", help="使用指定的可信 cloudflared 可执行文件")
    parser.add_argument("--protocol", choices=("auto", "quic", "http2"), default="auto", help="公网连接协议，默认自动选择并回退")
    parser.add_argument("--install-only", action="store_true", help="仅下载并校验公网组件")
    args, server_args = parser.parse_known_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 到 65535 之间。")
    if any(arg.partition("=")[0] in {"--host", "--ho", "--hos"} for arg in server_args):
        parser.error("公网启动器固定绑定 127.0.0.1，请不要指定 --host。")
    try:
        binary = install_cloudflared(args.cloudflared)
        if args.install_only:
            print(f"公网组件已就绪：{binary}")
            return 0
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", args.port))
            except OSError as exc:
                raise RuntimeError(f"端口 {args.port} 已被占用，请关闭旧服务或使用 --port 8888。") from exc
        state = ROOT / ".filehub"
        state.mkdir(mode=0o700, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=state, prefix="tunnel-") as directory:
            run_tunnel(binary, args, server_args, Path(directory))
    except KeyboardInterrupt:
        print("\n正在关闭文件服务与公网入口…", flush=True)
        return 0
    except (OSError, RuntimeError, tarfile.TarError) as exc:
        print(f"启动失败：{exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    # SIGTERM also closes child processes instead of leaving a public tunnel.
    def interrupted(*_: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    if hasattr(signal, "SIGHUP"):
        signal.signal(signal.SIGHUP, interrupted)
    if os.name == "nt":
        bind_windows_process_tree()
    raise SystemExit(main())
