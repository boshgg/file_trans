# /// script
# dependencies = ["pillow", "resvg-py", "zxing-cpp"]
# ///
"""Optional independent decoder check. Run with `uv run tests/verify_qr.py` and Node.js."""

import io
import json
import re
import subprocess
from pathlib import Path

import resvg_py
import zxingcpp
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
GENERATE = """
const fs = require('node:fs');
const vm = require('node:vm');
const document = {createElementNS: () => ({
  setAttribute(key, value) { this[key] = value; },
  remove() { box.svg = null; },
})};
const box = {querySelector() { return this.svg; }, insertBefore(svg) { this.svg = svg; }};
const context = {document, TextEncoder};
vm.runInNewContext(fs.readFileSync('web/qr.js', 'utf8'), context);
const results = JSON.parse(fs.readFileSync(0, 'utf8')).map(url => {
  const ok = context.drawShareCode(box, url);
  if (ok !== Boolean(box.svg)) throw Error('Unexpected stale or missing QR image');
  return ok ? [box.svg.viewBox, box.svg.innerHTML] : null;
});
console.log(JSON.stringify(results));
"""


def generate(urls):
    return json.loads(subprocess.check_output(
        ["node", "-e", GENERATE], input=json.dumps(urls).encode(), cwd=ROOT,
    ))


def render(result, width):
    view_box, elements = result
    css = (ROOT / "web/app.css").read_text(encoding="utf-8")
    colors = re.findall(r"\.u478-q\s+(\.[mfe]\s*\{[^}]+\})", css)
    assert len(colors) == 3, "Review the QR module styles"
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view_box}">'
           f'<style>{"".join(colors)}</style>{elements}</svg>')
    png = resvg_py.svg_to_bytes(svg_string=svg, background="#fff", width=width,
                               height=width, skip_system_fonts=True)
    return Image.open(io.BytesIO(png)).convert("RGB")


def main():
    urls = [
        "http://192.168.1.21:8080/",
        "https://misty-forest-sample-lake.trycloudflare.com/",
        "https://files.example.org:8443/",
        "https://example.org/文件/",
    ]
    for length in [14, 15, 26, 27, 42, 43, 62, 63, 84, 85, 106, 107]:
        urls.append("https://a.b/".ljust(length, "x"))
    urls.append("https://example.org/" + "界" * 29)
    for url, result in zip(urls, generate(urls), strict=True):
        if len(url.encode()) > 106:
            assert result is None, "Oversize addresses should use plain links"
            continue
        assert result is not None, url
        for width in (160, 320):
            code = zxingcpp.read_barcode(render(result, width))
            assert code and code.bytes == url.encode(), (url, width)
    print(f"Verified {len(urls)} addresses including oversized fallbacks")


if __name__ == "__main__":
    main()
