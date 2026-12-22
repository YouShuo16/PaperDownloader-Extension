"""End-to-end test for the unpacked extension in Microsoft Edge (Chromium).

The test starts a local HTTP fixture that mimics a CNKI result page and detail
pages, patches a temporary copy of the manifest so content scripts also match
localhost, then drives a real headless browser through:

  select 5 rows (1 malformed) -> start -> manual verification -> PDF download
  -> CAJ fallback -> permission failure -> completion summary -> history
  -> second run where previously downloaded titles are skipped.

Run from the extension directory with Python 3.10+ and Selenium installed:
    python tests\\e2e_edge.py

This test is for Windows + Microsoft Edge. It needs a local msedgedriver (Selenium
Manager usually downloads a matching one). Set PD_MSEDGEDRIVER to an absolute
msedgedriver.exe path if automatic driver lookup is unavailable.

This exercises the extension plumbing, not the live CNKI website. Live site DOM
changes and account entitlements still need a manual check with a real account.
"""

from __future__ import annotations

import html
import json
import os
import shutil
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from selenium import webdriver
from selenium.webdriver.edge.options import Options
from selenium.webdriver.edge.service import Service


ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "tests" / "_artifacts"
ARTIFACTS.mkdir(exist_ok=True)


DOCUMENTS = {
    "DOC001": {
        "title": "人工智能视野下的图书馆知识服务研究",
        "formats": ["pdf", "caj"],
    },
    "DOC002": {
        "title": "面向数字人文的档案资源知识组织研究",
        "formats": ["caj"],
    },
    "DOC003": {
        "title": "北京大学机构知识库建设进展研究",
        "permission": True,
    },
    "DOC004": {
        "title": "基于大语言模型的学术文献计量分析",
        "formats": ["pdf", "caj"],
        "verification": True,
    },
    "DOC005": {
        "title": "开放科学环境下的学术图书馆服务创新研究",
        "formats": ["pdf", "caj"],
        "slow": True,
    },
    "DOC006": {
        "title": "高校图书馆数据治理能力评价研究",
        "formats": ["pdf", "caj"],
        "slow": True,
    },
    "DOC007": {
        "title": "生成式人工智能辅助学术写作的边界研究",
        "formats": ["pdf", "caj"],
        "slow": True,
    },
    "DOC008": {
        "title": "公共数字文化服务可及性测度研究",
        "formats": ["pdf", "caj"],
        "slow": True,
    },
}

# Record real overlap of browser download requests. This makes the parallel
# assertion independent of reading transient UI text at exactly the right ms.
DOWNLOAD_TRACK = {"active": 0, "max": 0, "total": 0, "events": []}
DOWNLOAD_LOCK = threading.Lock()


def document_bytes(filename: str, fmt: str) -> bytes:
    if fmt == "pdf":
        header = ("%PDF-1.4\n% PaperDownloader E2E fixture " + filename + "\n").encode("utf-8")
        tail = b"\n%%EOF\n"
    else:
        header = ("CAJFILE-E2E " + filename + "\n").encode("utf-8")
        tail = b"\nEND-CAJ\n"
    payload = (b"0123456789abcdef" * 128 + b"\n") * 4
    return header + payload + tail


class FixtureHandler(BaseHTTPRequestHandler):
    server_version = "PaperDownloaderFixture/1.0"

    def log_message(self, *_args) -> None:
        return

    def send_html(self, body: str, status: int = 200) -> None:
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        base = self.server.base_url  # type: ignore[attr-defined]
        if parsed.path == "/kns8s/defaultresult/index":
            query = parse_qs(parsed.query)
            self.send_html(results_page(
                base,
                extra=query.get("extra") == ["1"],
                rounds=query.get("rounds") == ["1"],
            ))
            return
        if parsed.path == "/kcms/detail/detail.aspx":
            filename = parse_qs(parsed.query).get("filename", [""])[0]
            doc = DOCUMENTS.get(filename)
            if not doc:
                self.send_html(page_shell("未找到文献", "<p>未找到文献。</p>"), 404)
                return
            self.send_html(detail_page(base, filename, doc))
            return
        if parsed.path == "/download":
            query = parse_qs(parsed.query)
            filename = query.get("filename", [""])[0]
            fmt = query.get("format", [""])[0]
            doc = DOCUMENTS.get(filename)
            if not doc or fmt not in doc.get("formats", []):
                self.send_html(page_shell("无效下载", "<p>无效的下载请求。</p>"), 404)
                return
            data = document_bytes(filename, fmt)
            with DOWNLOAD_LOCK:
                DOWNLOAD_TRACK["active"] += 1
                DOWNLOAD_TRACK["total"] += 1
                DOWNLOAD_TRACK["max"] = max(DOWNLOAD_TRACK["max"], DOWNLOAD_TRACK["active"])
                DOWNLOAD_TRACK["events"].append(("start", filename, time.monotonic()))
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf" if fmt == "pdf" else "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{filename}.{fmt}"')
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                # 2048-byte chunks with a short pause make overlap deterministic
                # for the two workers while keeping the whole E2E quick.
                # DOC005 is deliberately slow so a custom 3-way run can prove
                # that three requests are in flight at the same moment.
                chunk_size = 1024 if doc.get("slow") else 2048
                pause = 0.09 if doc.get("slow") else 0.06
                for offset in range(0, len(data), chunk_size):
                    self.wfile.write(data[offset:offset + chunk_size])
                    self.wfile.flush()
                    time.sleep(pause)
            finally:
                with DOWNLOAD_LOCK:
                    DOWNLOAD_TRACK["active"] -= 1
                    DOWNLOAD_TRACK["events"].append(("end", filename, time.monotonic()))
            return
        if parsed.path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        self.send_html(page_shell("404", "<p>页面不存在。</p>"), 404)


def page_shell(title: str, body: str, extra_css: str = "") -> str:
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<style>
*{{box-sizing:border-box}}
body{{margin:0;background:#f6f8fb;color:#1f2937;font:14px/1.6 "Microsoft YaHei","Segoe UI",sans-serif}}
.topbar{{background:#fff;border-bottom:1px solid #e5e9f0}}
.topbar-inner{{max-width:1120px;margin:0 auto;padding:16px 24px;display:flex;align-items:center;justify-content:space-between;gap:24px}}
.brand{{font-size:21px;font-weight:700;color:#1557b0;letter-spacing:1px}}
.brand small{{font-size:12px;font-weight:400;color:#8b98a8;margin-left:10px;letter-spacing:0}}
.search{{flex:1;max-width:520px;display:flex;border:2px solid #2f6fc3;border-radius:6px;overflow:hidden;background:#fff}}
.search input{{flex:1;border:0;outline:0;padding:9px 12px;font-size:14px;background:transparent}}
.search button{{border:0;background:#2f6fc3;color:#fff;padding:0 22px;font-weight:600;cursor:default}}
.wrap{{max-width:1120px;margin:22px auto;padding:0 24px}}
.breadcrumbs{{color:#8b98a8;font-size:12px;margin-bottom:14px}}
.result-summary{{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:10px;color:#4b5563}}
.result-summary strong{{color:#1f2937;font-size:15px}}
.result-table-list{{width:100%;background:#fff;border-collapse:collapse;border:1px solid #e3e8f0;border-radius:8px;overflow:hidden}}
.result-table-list th{{background:#f1f6fc;color:#4b647f;font-size:13px;text-align:left;font-weight:600;padding:11px 12px}}
.result-table-list td{{padding:13px 12px;border-top:1px solid #edf1f6;vertical-align:middle}}
.result-table-list td.name a{{color:#1a5fb4;font-size:15px;font-weight:600;text-decoration:none}}
.result-table-list td.name a:hover{{text-decoration:underline}}
.result-table-list td.author,.result-table-list td.source,.result-table-list td.date{{color:#536273;font-size:13px}}
.result-table-list .cb{{width:48px;text-align:center}}
.result-table-list .cb input{{width:16px;height:16px;accent-color:#2f6fc3}}
.demo-badge{{display:inline-block;margin-left:8px;color:#8b98a8;font-size:11px;border:1px solid #dce3ed;border-radius:999px;padding:0 8px;letter-spacing:0}}
.footer{{max-width:1120px;margin:28px auto 80px;padding:0 24px;color:#94a3b8;font-size:12px}}
{extra_css}
</style>
</head>
<body>{body}</body>
</html>"""


def results_page(base: str, extra: bool = False, rounds: bool = False) -> str:
    rows = []
    # DOC005 is opt-in so the baseline scenario keeps its four downloadable
    # records plus one malformed row and its original failure assertions.
    entries = list(DOCUMENTS.items())
    if rounds:
        pass
    elif extra:
        entries = entries[:5]
    else:
        entries = entries[:4]
    for index, (filename, doc) in enumerate(entries):
        url = f"{base}/kcms/detail/detail.aspx?filename={filename}"
        rows.append(f"""
<tr>
  <td class="cb"><input type="checkbox" class="cbItem" aria-label="选择文献"></td>
  <td class="name"><a class="fz14" href="{html.escape(url)}">{html.escape(doc['title'])}</a></td>
  <td class="author">测试作者</td>
  <td class="source">图书情报工作</td>
  <td class="date">2026-01-0{index + 1}</td>
</tr>""")
    rows.append("""
<tr>
  <td class="cb"><input type="checkbox" class="cbItem" aria-label="选择无法识别的行"></td>
  <td class="name"></td>
  <td class="author"></td>
  <td class="source"></td>
  <td class="date"></td>
</tr>""")
    body = f"""
<header class="topbar"><div class="topbar-inner">
  <div class="brand">中国知网 <small>CNKI · 本地测试页</small></div>
  <div class="search"><input value="图书馆知识服务" readonly aria-label="检索词"><button type="button">检索</button></div>
</div></header>
<main class="wrap">
  <div class="breadcrumbs">首页 &gt; 检索结果 <span class="demo-badge">本地模拟数据，不是真实知网</span></div>
  <div class="result-summary"><strong>检索结果：共找到 {len(entries) + 1} 条文献</strong><span>已选文献请点击页面右下角面板开始下载</span></div>
  <table class="result-table-list">
    <thead><tr><th class="cb"></th><th>篇名</th><th>作者</th><th>来源</th><th>发表时间</th></tr></thead>
    <tbody>{''.join(rows)}</tbody>
  </table>
</main>
<div class="footer">此页面由扩展的端到端测试启动，仅用于验证批量下载流程。</div>
"""
    return page_shell("检索结果 - 本地知网测试页", body)


def detail_buttons(base: str, filename: str, doc: dict) -> str:
    buttons = []
    formats = doc.get("formats", [])
    if "pdf" in formats:
        buttons.append(
            f'<li class="btn-dlpdf"><a id="pdfDown" name="pdfDown" target="_blank" href="{base}/download?filename={filename}&amp;format=pdf">PDF下载</a></li>'
        )
    if "caj" in formats:
        buttons.append(
            f'<li class="btn-dlcaj"><a id="cajDown" name="cajDown" target="_blank" href="{base}/download?filename={filename}&amp;format=caj">CAJ下载</a></li>'
        )
    return "".join(buttons)


def detail_css() -> str:
    return """
.paper-card{background:#fff;border:1px solid #e3e8f0;border-radius:10px;padding:26px 30px;box-shadow:0 2px 10px rgba(15,23,42,.04)}
.paper-title{font-size:24px;line-height:1.5;margin:0 0 12px;color:#172033}
.meta{color:#6b7c93;font-size:13px;margin-bottom:20px}
.abstract{color:#475569;line-height:1.9;border-top:1px solid #eef2f7;padding-top:16px}
.download-bar{display:flex;align-items:center;gap:20px;margin-top:22px;padding-top:18px;border-top:1px solid #eef2f7}
.download-bar ul{display:flex;gap:12px;margin:0;padding:0;list-style:none}
.btn-dlpdf a,.btn-dlcaj a{display:inline-block;padding:9px 22px;border-radius:7px;text-decoration:none;font-weight:600}
.btn-dlpdf a{background:#2563eb;color:#fff}
.btn-dlcaj a{background:#fff;color:#1d4ed8;border:1px solid #93b4e8}
.hint{color:#94a3b8;font-size:12px;margin-left:auto}
.notice{max-width:520px;margin-top:20px;padding:14px 16px;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;color:#9a3412}
.notice button{margin-top:8px;padding:6px 16px;border:0;border-radius:6px;background:#2563eb;color:#fff;cursor:pointer}
"""


def detail_page(base: str, filename: str, doc: dict) -> str:
    title = html.escape(doc["title"])
    buttons = detail_buttons(base, filename, doc)
    if doc.get("permission"):
        body = f"""
<div class="wrap"><div class="paper-card">
  <h1 class="paper-title">{title}</h1>
  <div class="meta">测试作者 · 图书情报工作 · 2026</div>
  <div class="notice">您没有权限下载该文献，请通过机构登录或联系图书馆获取授权。</div>
</div></div>"""
    elif doc.get("verification"):
        body = f"""
<div class="wrap"><div class="paper-card">
  <h1 class="paper-title">{title}</h1>
  <div class="meta">测试作者 · 图书情报工作 · 2026</div>
  <div class="abstract">为验证“手动验证后自动继续”的流程，本页先显示安全验证提示，点击“我已完成验证”后才会显示下载按钮。</div>
  <div class="notice" id="verify-box">
    <div>请完成安全验证</div>
    <button id="finish-verify" type="button">我已完成验证</button>
  </div>
  <div class="download-bar" id="downloads" hidden><ul>{buttons}</ul></div>
</div></div>
<script>
document.getElementById('finish-verify').addEventListener('click', function () {{
  document.getElementById('verify-box').style.display = 'none';
  document.getElementById('downloads').hidden = false;
}});
</script>"""
    else:
        body = f"""
<div class="wrap"><div class="paper-card">
  <h1 class="paper-title">{title}</h1>
  <div class="meta">测试作者 · 图书情报工作 · 2026</div>
  <div class="abstract">这是一条本地模拟的知网文献记录，用于测试扩展的下载按钮识别、浏览器下载监听和文件重命名。</div>
  <div class="download-bar"><ul>{buttons}</ul><span class="hint">本地模拟详情页</span></div>
</div></div>"""
    return page_shell(title + " - 本地知网测试页", body, detail_css())


def find_edge() -> str:
    candidates = [
        os.environ.get("PD_EDGE_BINARY", ""),
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    raise RuntimeError("没有找到 Microsoft Edge，可设置 PD_EDGE_BINARY 指定。")


def find_driver() -> str:
    override = os.environ.get("PD_MSEDGEDRIVER")
    if override and Path(override).is_file():
        return override
    local = Path(os.environ.get("LOCALAPPDATA", str(Path.home())))
    matches = sorted((local / "PaperDownloader" / "drivers" / "edge").glob("*/msedgedriver.exe"))
    if matches:
        return str(matches[-1])
    raise RuntimeError("没有找到 msedgedriver，可设置 PD_MSEDGEDRIVER 指定。")


def wait_until(predicate, timeout: float, description: str, interval: float = 0.1):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = predicate()
            if value:
                return value
        except Exception as error:  # noqa: BLE001
            last_error = error
        time.sleep(interval)
    raise AssertionError(f"等待超时（{timeout:g}s）：{description}; last_error={last_error}")


def patch_extension_copy(profile: Path) -> Path:
    target = profile / "extension-under-test"
    shutil.copytree(
        ROOT,
        target,
        ignore=shutil.ignore_patterns("tests", "__pycache__", "*.zip", "*.md", "docs"),
    )
    manifest_path = target / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    local_matches = ["http://127.0.0.1/*", "http://localhost/*"]
    manifest["host_permissions"] = list(dict.fromkeys(manifest.get("host_permissions", []) + local_matches))
    for script in manifest["content_scripts"]:
        script["matches"] = list(dict.fromkeys(script["matches"] + local_matches))
    for resource in manifest.get("web_accessible_resources", []):
        resource["matches"] = list(dict.fromkeys(resource["matches"] + local_matches))
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return target


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler)
    port = server.server_address[1]
    server.base_url = f"http://127.0.0.1:{port}"  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    run_dir = Path(tempfile.mkdtemp(prefix="pd-extension-e2e-"))
    profile = run_dir / "profile"
    download_dir = run_dir / "downloads"
    profile.mkdir(parents=True)
    download_dir.mkdir(parents=True)
    extension_copy = patch_extension_copy(run_dir)
    print("临时测试目录:", run_dir)
    print("模拟知网:", server.base_url)

    options = Options()
    options.binary_location = find_edge()
    options.add_argument("--headless=new")
    options.add_argument("--no-first-run")
    options.add_argument("--no-default-browser-check")
    options.add_argument("--disable-gpu")
    options.add_argument("--window-size=1180,820")
    options.add_argument(f"--user-data-dir={profile}")
    options.add_argument(f"--disable-extensions-except={extension_copy}")
    options.add_argument(f"--load-extension={extension_copy}")
    options.add_argument("--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2")
    options.add_experimental_option(
        "prefs",
        {
            "download.default_directory": str(download_dir),
            "download.prompt_for_download": False,
            "download.directory_upgrade": True,
            "safebrowsing.enabled": False,
            "profile.default_content_setting_values.automatic_downloads": 1,
        },
    )
    service = Service(find_driver(), log_output=os.devnull)
    driver = webdriver.Edge(service=service, options=options)
    print("浏览器:", driver.capabilities.get("browserVersion"))

    try:
        targets = driver.execute_cdp_cmd("Target.getTargets", {})
        workers = [
            target["url"]
            for target in targets.get("targetInfos", [])
            if target.get("type") == "service_worker" and target.get("url", "").startswith("chrome-extension://")
        ]
        if not workers:
            raise AssertionError("扩展 service worker 未启动；请确认 Edge 允许 --load-extension")
        extension_id = urlparse(workers[0]).hostname
        print("扩展 ID:", extension_id)

        results_url = server.base_url + "/kns8s/defaultresult/index"
        driver.get(results_url)
        results_handle = driver.current_window_handle

        shadow = "document.querySelector('#paper-downloader-root')?.shadowRoot"

        def text_of(selector: str) -> str:
            return driver.execute_script(
                f"const s={shadow}; const e=s?.querySelector(arguments[0]); return e ? (e.textContent || '') : '';",
                selector,
            )

        def is_hidden(selector: str) -> bool:
            return driver.execute_script(
                f"const s={shadow}; const e=s?.querySelector(arguments[0]); return !e || e.hidden;",
                selector,
            )

        def click_in_panel(selector: str) -> None:
            driver.execute_script(
                f"const e={shadow}?.querySelector(arguments[0]); if (!e) throw new Error('missing panel element'); e.click();",
                selector,
            )

        wait_until(
            lambda: driver.execute_script(f"return Boolean({shadow}?.querySelector('#pd-start'));"),
            20,
            "结果页面板挂载",
        )
        print("✓ 结果页面板已自动挂载")
        assert text_of("#pd-head-meta").strip() == "0 篇", text_of("#pd-head-meta")
        assert "只处理当前页已勾选的文献" in text_of("#pd-hint")

        # Select every row, including one malformed row that should be ignored.
        driver.execute_script(
            "document.querySelectorAll('.result-table-list tbody input.cbItem').forEach(cb => cb.click());"
        )
        wait_until(
            lambda: text_of("#pd-selected").strip() == "已勾选 4 篇",
            8,
            "面板统计 4 篇有效已选文献",
        )
        assert "有 1 行虽然已勾选" in text_of("#pd-hint"), text_of("#pd-hint")
        assert text_of("#pd-head-meta").strip() == "4 篇", text_of("#pd-head-meta")
        print("✓ 勾选扫描正确：4 篇有效，1 行无效已忽略")
        driver.save_screenshot(str(ARTIFACTS / "results-before.png"))

        click_in_panel("#pd-start")
        wait_until(lambda: not is_hidden("#pd-progress"), 8, "下载任务开始")
        wait_until(
            lambda: "安全验证" in text_of("#pd-message") and "完成" in text_of("#pd-message"),
            40,
            "到达 DOC004 并要求手动验证",
        )
        assert text_of("#pd-head-meta").strip() == "待验证", text_of("#pd-head-meta")
        assert "降为单篇" in text_of("#pd-hint"), text_of("#pd-hint")
        driver.save_screenshot(str(ARTIFACTS / "parallel-manual.png"))
        print("✓ 进入安全验证等待状态，面板显示待验证")

        def find_handle_by_url(fragment: str):
            for handle in driver.window_handles:
                driver.switch_to.window(handle)
                if fragment in driver.current_url:
                    return handle
            return None

        verify_handle = wait_until(
            lambda: find_handle_by_url("filename=DOC004"),
            10,
            "自动打开 DOC004 详情标签页",
        )
        driver.switch_to.window(verify_handle)
        wait_until(
            lambda: driver.find_elements("id", "finish-verify"),
            8,
            "验证按钮出现",
        )
        driver.find_element("id", "finish-verify").click()
        print("✓ 已模拟用户手动完成安全验证")
        driver.switch_to.window(results_handle)

        wait_until(
            lambda: not is_hidden("#pd-summary"),
            90,
            "下载任务结束并显示汇总",
        )
        summary_title = text_of("#pd-summary-title").strip()
        summary_line = text_of("#pd-summary-line").strip()
        print("汇总:", summary_title, "|", summary_line)
        driver.save_screenshot(str(ARTIFACTS / "results-after.png"))
        if summary_title != "任务完成":
            failure_text = driver.execute_script(
                f"return Array.from({shadow}.querySelectorAll('.pd-failure')).map(e => e.innerText).join(' | ');"
            )
            raise AssertionError(f"任务未正常完成: {summary_title} / {summary_line} / {failure_text}")
        assert summary_line == "成功 3 · 跳过 0 · 失败 1", summary_line
        with DOWNLOAD_LOCK:
            max_active = DOWNLOAD_TRACK["max"]
            finished_requests = DOWNLOAD_TRACK["total"]
        print(f"✓ 实测并发下载峰值 {max_active} 路，共完成 {finished_requests} 个文件响应")
        assert max_active == 2, f"默认设置应产生 2 路并发，实际峰值 {max_active}: {DOWNLOAD_TRACK['events']}"
        assert "下载权限" in driver.execute_script(
            f"return Array.from({shadow}.querySelectorAll('.pd-failure-reason')).map(e => e.textContent).join(' ');"
        )
        print("✓ 任务汇总正确：成功 3，失败 1（无权限）")
        assert len(driver.window_handles) == 1, f"下载后遗留了额外标签页: {driver.window_handles}"
        print("✓ target=_blank 下载链接已在详情标签页内处理，没有遗留额外标签页")

        expected_files = {
            "人工智能视野下的图书馆知识服务研究.pdf": b"%PDF-1.4",
            "面向数字人文的档案资源知识组织研究.caj": b"CAJFILE-E2E",
            "基于大语言模型的学术文献计量分析.pdf": b"%PDF-1.4",
        }
        # Folder defaults to an empty string, which means the browser Downloads root.
        save_folder = download_dir

        def files_ready():
            if not save_folder.is_dir():
                return False
            for name, prefix in expected_files.items():
                path = save_folder / name
                if not path.is_file() or path.stat().st_size < 256:
                    return False
                with path.open("rb") as stream:
                    if not stream.read(len(prefix)) == prefix:
                        return False
            return not list(download_dir.rglob("*.crdownload"))

        wait_until(files_ready, 30, "浏览器将 PDF/CAJ 直接保存到默认下载目录")
        assert not (save_folder / "北京大学机构知识库建设进展研究.pdf").exists()
        print("✓ 文件按中文标题重命名，PDF 与 CAJ 回退均保存成功")
        for path in sorted(save_folder.iterdir()):
            print("   ", path.name, path.stat().st_size, "bytes")

        # Inspect extension storage from the real popup page opened as a tab.
        driver.switch_to.new_window("tab")
        popup_url = f"chrome-extension://{extension_id}/popup/popup.html"
        driver.get(popup_url)
        wait_until(lambda: driver.execute_script("return Boolean(document.querySelector('#state-title'));"), 10, "弹出页加载")
        def read_storage():
            return driver.execute_async_script(
                "const done=arguments[arguments.length-1]; chrome.storage.local.get(null).then(done).catch(e=>done({__error:e.message}));"
            )

        stored = read_storage()
        if not stored or "__error" in stored:
            raise AssertionError(f"读取扩展存储失败: {stored}")
        history = stored.get("pdHistory", {})
        assert len(history) == 3, history
        titles = {value.get("title") for value in history.values()}
        assert "人工智能视野下的图书馆知识服务研究" in titles
        assert "面向数字人文的档案资源知识组织研究" in titles
        assert "基于大语言模型的学术文献计量分析" in titles
        assert all(value.get("fileSize", 0) > 256 for value in history.values())
        print("✓ 扩展历史记录包含 3 篇成功文献，权限失败未记为已下载")
        wait_until(
            lambda: "知网检索结果页" in driver.find_element("id", "state-title").text
            or "知网检索结果页" in driver.find_element("id", "state-title").get_attribute("textContent"),
            8,
            "弹出页在非知网标签时显示引导",
        )
        driver.save_screenshot(str(ARTIFACTS / "popup-offcnki.png"))
        print("✓ 弹出页在非知网标签下正常显示引导状态")

        # In production the popup queries the active tab. A normal tab cannot be
        # a real action popup, so make its test-only query resolve to the fixture
        # result tab (with a CNKI-shaped URL for the popup's URL allow-list).
        # tabs.sendMessage still goes to the real fixture tab by its original id.
        driver.execute_script(
            """
            const originalQuery = chrome.tabs.query.bind(chrome.tabs);
            chrome.tabs.query = async () => {
              const tabs = await originalQuery({});
              const target = tabs.find(t => (t.url || '').includes('/kns8s/defaultresult/index'));
              return target ? [{
                id: target.id,
                url: 'https://kns.cnki.net/kns8s/defaultresult/index',
                active: true,
                windowId: target.windowId
              }] : [];
            };
            """
        )
        wait_until(
            lambda: "下载完成" in driver.execute_script("return document.querySelector('#state-title').textContent"),
            10,
            "弹出页显示已连接的结果页与上次任务结果",
        )
        desc = driver.execute_script("return document.querySelector('#state-desc').textContent")
        assert "成功 3 篇" in desc and "失败 1 篇" in desc, desc
        assert driver.execute_script("return !document.getElementById('start-button').disabled")
        assert driver.execute_script("return document.getElementById('concurrency').value") == "2"
        assert driver.execute_script("return document.getElementById('download-interval').value") == "0"
        assert "每轮最多 2 篇" in driver.execute_script("return document.getElementById('concurrency-hint').textContent")
        assert "立即开始下一轮" in driver.execute_script(
            "return document.getElementById('download-interval-hint').textContent"
        )
        assert "北京大学机构知识库建设进展研究" in driver.execute_script(
            "return document.getElementById('failure-preview').textContent"
        )
        driver.save_screenshot(str(ARTIFACTS / "popup-connected.png"))
        print("✓ 弹出页正确渲染结果页连接状态、成功/失败统计与失败摘要")

        # The popup links to a full settings page for values the compact popup
        # intentionally leaves at their defaults (timeouts, etc.).
        popup_handle = driver.current_window_handle
        handles_before_options = set(driver.window_handles)
        # Tabs created by chrome.tabs.create are not exposed by this ChromeDriver
        # session, so capture the URL requested by the real button handler and
        # then open that URL in a WebDriver-owned tab for the page interaction test.
        driver.execute_script(
            """
            window.__openedSettingsUrl = null;
            chrome.tabs.create = (info) => {
              window.__openedSettingsUrl = info && info.url;
              return Promise.resolve({ id: 1 });
            };
            document.getElementById('open-settings').click();
            """
        )
        wait_until(
            lambda: driver.execute_script("return window.__openedSettingsUrl || '';")
            == f"chrome-extension://{extension_id}/options/options.html",
            10,
            "弹出页的完整设置按钮请求打开扩展设置页",
        )
        driver.switch_to.new_window("tab")
        options_handle = driver.current_window_handle
        driver.get(f"chrome-extension://{extension_id}/options/options.html")
        driver.switch_to.window(options_handle)
        wait_until(
            lambda: driver.execute_script("return Boolean(document.getElementById('settings-fieldset'));"),
            10,
            "完整设置页加载",
        )
        assert driver.current_url.endswith("/options/options.html"), driver.current_url
        option_values = driver.execute_script(
            "return {"
            "format:document.querySelector('input[name=format]:checked')?.value,"
            "concurrency:document.getElementById('concurrency').value,"
            "interval:document.getElementById('download-interval').value,"
            "folder:document.getElementById('folder').value,"
            "skip:document.getElementById('skip-completed').checked,"
            "wait:document.getElementById('wait-seconds').value,"
            "download:document.getElementById('download-timeout-seconds').value};"
        )
        assert option_values == {
            "format": "pdf-first", "concurrency": "2", "interval": "0", "folder": "", "skip": True,
            "wait": "90", "download": "180",
        }, option_values
        print("✓ 完整设置页可从弹出页打开，初始值来自扩展设置")

        driver.execute_script(
            """
            document.querySelector('input[name=format][value=caj]').click();
            document.getElementById('skip-completed').click();
            const concurrency = document.getElementById('concurrency');
            concurrency.value = '5';
            concurrency.dispatchEvent(new Event('input', {bubbles:true}));
            concurrency.dispatchEvent(new Event('change', {bubbles:true}));
            concurrency.blur();
            const interval = document.getElementById('download-interval');
            interval.value = '7';
            interval.dispatchEvent(new Event('input', {bubbles:true}));
            interval.dispatchEvent(new Event('change', {bubbles:true}));
            interval.blur();
            const folder = document.getElementById('folder');
            folder.value = ' 测试目录 / 选项 ';
            folder.dispatchEvent(new Event('input', {bubbles:true}));
            folder.dispatchEvent(new Event('change', {bubbles:true}));
            folder.blur();
            const wait = document.getElementById('wait-seconds');
            wait.value = '75';
            wait.dispatchEvent(new Event('input', {bubbles:true}));
            wait.dispatchEvent(new Event('blur', {bubbles:true}));
            const download = document.getElementById('download-timeout-seconds');
            download.value = '240';
            download.dispatchEvent(new Event('input', {bubbles:true}));
            download.dispatchEvent(new Event('blur', {bubbles:true}));
            """
        )
        wait_until(
            lambda: read_storage().get("pdSettings", {}) == {
                "folder": "测试目录/选项", "format": "caj", "concurrency": 5,
                "downloadIntervalSeconds": 7, "skipCompleted": False, "waitSeconds": 75,
                "downloadTimeoutSeconds": 240,
            },
            8,
            "完整设置页自动保存格式、自定义并发/间隔、目录、跳过开关和两项超时",
        )
        assert driver.execute_script("return document.getElementById('folder').value") == "测试目录/选项"
        assert driver.execute_script("return document.getElementById('summary-concurrency').textContent") == "5 路并行"
        assert driver.execute_script("return document.getElementById('summary-interval').textContent") == "7 秒"
        assert "下载 240 秒" in driver.execute_script("return document.getElementById('summary-timeouts').textContent")
        original_rect = driver.get_window_rect()
        driver.set_window_size(original_rect["width"], 1500)
        time.sleep(0.4)
        driver.save_screenshot(str(ARTIFACTS / "options.png"))
        driver.set_window_size(original_rect["width"], original_rect["height"])
        time.sleep(0.3)
        print("✓ 完整设置页自动保存全部选项，摘要同步更新")

        driver.execute_script(
            "const wait=document.getElementById('wait-seconds'); wait.value='5';"
            "wait.dispatchEvent(new Event('input',{bubbles:true}));"
        )
        wait_until(
            lambda: driver.execute_script("return document.getElementById('wait-error').hidden") is False
            and driver.execute_script("return document.getElementById('wait-wrap').classList.contains('is-invalid')"),
            3,
            "非法等待秒数显示范围错误",
        )
        assert driver.execute_script("return getComputedStyle(document.getElementById('wait-error')).display") != "none"
        driver.execute_script(
            "document.getElementById('wait-seconds').dispatchEvent(new Event('blur',{bubbles:true}));"
        )
        wait_until(
            lambda: driver.execute_script("return document.getElementById('wait-seconds').value") == "75"
            and driver.execute_script("return document.getElementById('wait-error').hidden") is True,
            5,
            "非法等待秒数被拒绝并回退为已保存值",
        )
        assert read_storage().get("pdSettings", {}).get("waitSeconds") == 75
        print("✓ 完整设置页校验输入范围，非法值不会写入设置")

        for field, invalid in (("concurrency", "9"), ("download-interval", "61"), ("concurrency", "2.5")):
            wrap = "concurrency" if field == "concurrency" else "download-interval"
            driver.execute_script(
                "const e=document.getElementById(arguments[0]); e.value=arguments[1];"
                "e.dispatchEvent(new Event('input',{bubbles:true}));",
                field, invalid,
            )
            wait_until(
                lambda: driver.execute_script(
                    "return !document.getElementById(arguments[0]+'-error').hidden"
                    " && document.getElementById(arguments[0]+'-wrap').classList.contains('is-invalid');",
                    wrap,
                ),
                3,
                f"{field} 非法值显示范围错误",
            )
            driver.execute_script(
                "document.getElementById(arguments[0]).dispatchEvent(new Event('blur',{bubbles:true}));",
                field,
            )
        wait_until(
            lambda: driver.execute_script(
                "return document.getElementById('concurrency').value==='5'"
                " && document.getElementById('download-interval').value==='7';"
            ),
            5,
            "非法并发数和间隔回退为已保存值",
        )
        saved_after_invalid = read_storage().get("pdSettings", {})
        assert saved_after_invalid.get("concurrency") == 5, saved_after_invalid
        assert saved_after_invalid.get("downloadIntervalSeconds") == 7, saved_after_invalid
        print("✓ 自定义并发（1–8）与下载间隔（0–60 秒）拒绝越界和小数，保留上次有效值")

        driver.execute_script("document.getElementById('reset-settings').click()")
        assert "再点一次确认" in driver.execute_script("return document.getElementById('reset-settings').textContent")
        assert read_storage().get("pdSettings", {}).get("concurrency") == 5
        driver.execute_script("document.getElementById('reset-settings').click()")
        wait_until(
            lambda: read_storage().get("pdSettings", {}) == {
                "folder": "", "format": "pdf-first", "concurrency": 2,
                "downloadIntervalSeconds": 0, "skipCompleted": True, "waitSeconds": 90,
                "downloadTimeoutSeconds": 180,
            },
            8,
            "二次确认后恢复默认设置",
        )
        assert driver.execute_script("return document.getElementById('folder').value") == ""
        driver.execute_script("document.getElementById('close-options').click()")
        wait_until(
            lambda: options_handle not in driver.window_handles,
            6,
            "设置页关闭按钮返回原标签页",
        )
        driver.switch_to.window(popup_handle)
        print("✓ 完整设置页二次确认可恢复默认，并可直接关闭返回")

        # Settings should save automatically and normalize the folder on commit.
        driver.execute_script("document.querySelector('input[name=format][value=caj]').click()")
        wait_until(
            lambda: read_storage().get("pdSettings", {}).get("format") == "caj",
            5,
            "格式设置自动保存为仅 CAJ",
        )
        assert "只下载 CAJ" in driver.execute_script("return document.getElementById('format-hint').textContent")
        driver.execute_script(
            "const c=document.getElementById('concurrency'); c.value='3';"
            "c.dispatchEvent(new Event('input',{bubbles:true}));"
            "const it=document.getElementById('download-interval'); it.value='4';"
            "it.dispatchEvent(new Event('input',{bubbles:true}));"
        )
        wait_until(
            lambda: read_storage().get("pdSettings", {}).get("concurrency") == 3
            and read_storage().get("pdSettings", {}).get("downloadIntervalSeconds") == 4,
            5,
            "并行度与下载间隔自动保存为 3 路、4 秒",
        )
        assert "每轮最多 3 篇" in driver.execute_script("return document.getElementById('concurrency-hint').textContent")
        assert "等待 4 秒再开始下一轮" in driver.execute_script(
            "return document.getElementById('download-interval-hint').textContent"
        )
        driver.execute_script(
            "const c=document.getElementById('concurrency'); c.value='9';"
            "c.dispatchEvent(new Event('input',{bubbles:true}));"
        )
        wait_until(
            lambda: driver.execute_script("return document.getElementById('concurrency-error').hidden") is False
            and "请检查数值" in driver.execute_script("return document.getElementById('save-state').textContent"),
            3,
            "弹出页自定义并发越界被标红且不保存",
        )
        assert read_storage().get("pdSettings", {}).get("concurrency") == 3
        driver.execute_script(
            "document.getElementById('concurrency').dispatchEvent(new Event('blur',{bubbles:true}));"
        )
        wait_until(
            lambda: driver.execute_script("return document.getElementById('concurrency').value") == "3"
            and driver.execute_script("return document.getElementById('concurrency-error').hidden") is True,
            5,
            "弹出页非法并发数回退",
        )
        driver.execute_script(
            "const f=document.getElementById('folder'); f.value=' 我的文献 / 测试 ';"
            "f.dispatchEvent(new Event('input',{bubbles:true}));"
            "f.dispatchEvent(new Event('change',{bubbles:true})); f.blur();"
        )
        wait_until(
            lambda: read_storage().get("pdSettings", {}).get("folder") == "我的文献/测试",
            5,
            "保存目录在提交时归一化为 我的文献/测试",
        )
        assert driver.execute_script("return document.getElementById('folder').value") == "我的文献/测试"
        print("✓ 弹出页设置自动保存，格式提示更新，非法空格被清理")

        # Restore defaults in the temporary profile, then start the second run
        # from the popup itself (not from the floating panel).
        driver.execute_script(
            "const f=document.getElementById('folder'); f.value='';"
            "f.dispatchEvent(new Event('change',{bubbles:true})); f.blur();"
            "document.querySelector('input[name=format][value=pdf-first]').click();"
            "const c=document.getElementById('concurrency'); c.value='2';"
            "c.dispatchEvent(new Event('input',{bubbles:true})); c.blur();"
            "const it=document.getElementById('download-interval'); it.value='0';"
            "it.dispatchEvent(new Event('input',{bubbles:true})); it.blur();"
        )
        wait_until(
            lambda: read_storage().get("pdSettings", {}).get("folder") == ""
            and read_storage().get("pdSettings", {}).get("format") == "pdf-first"
            and read_storage().get("pdSettings", {}).get("concurrency") == 2
            and read_storage().get("pdSettings", {}).get("downloadIntervalSeconds") == 0,
            5,
            "恢复测试设置",
        )
        driver.execute_script("document.getElementById('start-button').click()")
        driver.switch_to.window(results_handle)
        wait_until(lambda: not is_hidden("#pd-summary"), 8, "第二轮任务结束")
        wait_until(
            lambda: text_of("#pd-summary-line").strip() == "成功 0 · 跳过 3 · 失败 1",
            90,
            "第二轮跳过 3 篇已下载文献",
        )
        assert len(list(save_folder.iterdir())) == 3
        print("✓ 从弹出页启动第二轮，按标题跳过已下载的 3 篇，没有生成重复文件")

        # Regression: reloading an extension leaves the old content script in
        # already-open pages without extension storage. Clicking download there
        # must explain that the page needs a refresh instead of surfacing a raw
        # "Cannot read properties of undefined (reading 'local')".
        popup_handle = next(h for h in driver.window_handles if h != results_handle)
        driver.switch_to.window(popup_handle)
        driver.execute_script("setTimeout(() => chrome.runtime.reload(), 50); return true;")
        time.sleep(1.8)
        driver.switch_to.window(results_handle)
        assert driver.execute_script(
            "return Boolean(document.querySelector('#paper-downloader-root')?.shadowRoot?.querySelector('#pd-start'));"
        ), "扩展重载后旧页面的面板应仍然可见"
        driver.execute_script(
            "document.querySelector('#paper-downloader-root').shadowRoot.querySelector('#pd-start').click();"
        )
        wait_until(
            lambda: "刷新" in driver.execute_script(
                "return document.querySelector('#paper-downloader-root').shadowRoot.querySelector('#pd-notice').textContent;"
            ),
            6,
            "扩展重载后旧页面提示刷新",
        )
        stale_notice = driver.execute_script(
            "return document.querySelector('#paper-downloader-root').shadowRoot.querySelector('#pd-notice').textContent;"
        )
        assert "reading 'local'" not in stale_notice, stale_notice
        driver.save_screenshot(str(ARTIFACTS / "stale-context.png"))
        print("✓ 扩展重载后的旧页面给出可执行的刷新提示，不再显示 chrome.storage 原始报错")

        # After one refresh the new panel uses the background storage bridge and
        # the same page can run again without re-entering settings.
        driver.refresh()
        wait_until(
            lambda: driver.execute_script(
                "return Boolean(document.querySelector('#paper-downloader-root')?.shadowRoot?.querySelector('#pd-start'));"
            ),
            15,
            "刷新知网页面后扩展重新注入并挂载",
        )
        wait_until(lambda: is_hidden("#pd-summary"), 5, "刷新后面板恢复为可开始状态")
        # The fixture, like a fresh page, starts with unchecked rows after F5.
        driver.execute_script(
            "document.querySelectorAll('input.cbItem').forEach((box, index) => { if (index < 4) box.click(); });"
        )
        wait_until(lambda: text_of("#pd-selected").strip() == "已勾选 4 篇", 8, "刷新后重新勾选 4 篇")
        driver.execute_script(
            "document.querySelector('#paper-downloader-root').shadowRoot.querySelector('#pd-start').click();"
        )
        wait_until(
            lambda: text_of("#pd-summary-line").strip() == "成功 0 · 跳过 3 · 失败 1",
            90,
            "刷新后旧标签页重新读取记录并跳过 3 篇",
        )
        assert len(list(save_folder.iterdir())) == 3
        print("✓ 刷新旧标签页后从后台读取设置与历史记录，下载流程恢复正常")

        # Custom runtime values: 3-way concurrency with 3 slow-enough files,
        # then a 2-second launch spacing. These assertions use real browser
        # requests rather than only checking that the inputs were saved.
        driver.switch_to.new_window("tab")
        settings_handle = driver.current_window_handle
        driver.get(popup_url)
        wait_until(
            lambda: driver.execute_script("return Boolean(document.getElementById('concurrency'));"),
            10,
            "打开新标签页以写入自定义下载设置",
        )

        def write_settings(folder: str, concurrency: int, interval: int) -> None:
            driver.switch_to.window(settings_handle)
            result = driver.execute_async_script(
                """
                const done = arguments[arguments.length - 1];
                chrome.storage.local.set({pdSettings: {
                  folder: arguments[0], format: 'pdf-first', skipCompleted: false,
                  waitSeconds: 90, downloadTimeoutSeconds: 180,
                  concurrency: arguments[1], downloadIntervalSeconds: arguments[2]
                }}).then(() => done(true)).catch((e) => done(String(e)));
                """,
                folder,
                concurrency,
                interval,
            )
            assert result is True, f"写入测试设置失败: {result}"
            wait_until(
                lambda: read_storage().get("pdSettings", {}).get("concurrency") == concurrency
                and read_storage().get("pdSettings", {}).get("folder") == folder
                and read_storage().get("pdSettings", {}).get("downloadIntervalSeconds") == interval,
                5,
                "自定义设置写入扩展存储",
            )

        def prepare_candidates(indices: list[int], query: str = "extra=1") -> None:
            driver.switch_to.window(results_handle)
            driver.get(server.base_url + "/kns8s/defaultresult/index?" + query)
            wait_until(
                lambda: driver.execute_script(
                    "return Boolean(document.querySelector('#paper-downloader-root')?.shadowRoot?.querySelector('#pd-start'));"
                ),
                15,
                "扩展加载扩展候选列表",
            )
            driver.execute_script(
                "const wanted = arguments[0];"
                "document.querySelectorAll('input.cbItem').forEach((box, index) => {"
                "  if (wanted.includes(index)) box.click();"
                "});",
                indices,
            )
            wait_until(
                lambda: text_of("#pd-selected").strip() == f"已勾选 {len(indices)} 篇",
                8,
                f"自定义任务已勾选 {len(indices)} 篇可下载文献",
            )
            with DOWNLOAD_LOCK:
                DOWNLOAD_TRACK["max"] = 0
                DOWNLOAD_TRACK["total"] = 0
                DOWNLOAD_TRACK["events"].clear()

        write_settings("自定义/目录", 3, 0)
        prepare_candidates([0, 1, 4])
        click_in_panel("#pd-start")
        wait_until(
            lambda: text_of("#pd-summary-line").strip() == "成功 3 · 跳过 0 · 失败 0",
            90,
            "自定义 3 路并发任务完成",
        )
        custom_folder = download_dir / "自定义" / "目录"
        wait_until(
            lambda: custom_folder.is_dir()
            and {p.name for p in custom_folder.iterdir() if p.is_file()}
            == {
                "人工智能视野下的图书馆知识服务研究.pdf",
                "面向数字人文的档案资源知识组织研究.caj",
                "开放科学环境下的学术图书馆服务创新研究.pdf",
            },
            30,
            "三篇文献保存到自定义的两级目录",
        )
        with DOWNLOAD_LOCK:
            concurrency_peak = DOWNLOAD_TRACK["max"]
            concurrency_events = list(DOWNLOAD_TRACK["events"])
        assert concurrency_peak == 3, (
            f"自定义设置并发 3 应产生 3 路并发，实际峰值 {concurrency_peak}: {concurrency_events}"
        )
        print("✓ 自定义 3 路并发实测峰值 3 路，三篇文献均保存到自定义的两级目录")

        # Round-based pacing: four slow-enough documents, 2 per round and a
        # 2-second pause AFTER both members of each round have finished.
        write_settings("轮次间隔", 2, 2)
        prepare_candidates([4, 5, 6, 7], "extra=1&rounds=1")
        click_in_panel("#pd-start")
        wait_until(
            lambda: "本轮已完成" in text_of("#pd-message"),
            30,
            "第一轮结束后，面板提示正在等待下一轮",
        )
        driver.save_screenshot(str(ARTIFACTS / "round-wait.png"))
        wait_until(
            lambda: text_of("#pd-summary-line").strip() == "成功 4 · 跳过 0 · 失败 0",
            90,
            "两轮并发任务完成",
        )
        completed_at = time.monotonic()
        interval_folder = download_dir / "轮次间隔"
        expected_round_files = {
            "开放科学环境下的学术图书馆服务创新研究.pdf",
            "高校图书馆数据治理能力评价研究.pdf",
            "生成式人工智能辅助学术写作的边界研究.pdf",
            "公共数字文化服务可及性测度研究.pdf",
        }
        wait_until(
            lambda: interval_folder.is_dir()
            and {p.name for p in interval_folder.iterdir() if p.is_file()} == expected_round_files,
            30,
            "两轮的四篇文献保存到自定义目录",
        )
        with DOWNLOAD_LOCK:
            round_events = list(DOWNLOAD_TRACK["events"])
            round_peak = DOWNLOAD_TRACK["max"]
        starts = {}
        ends = {}
        for kind, filename, at in round_events:
            if filename not in {"DOC005", "DOC006", "DOC007", "DOC008"}:
                continue
            (starts if kind == "start" else ends)[filename] = at
        assert set(starts) == {"DOC005", "DOC006", "DOC007", "DOC008"}, round_events
        assert set(ends) == set(starts), round_events
        round1 = ("DOC005", "DOC006")
        round2 = ("DOC007", "DOC008")
        round1_starts = sorted(starts[name] for name in round1)
        round2_starts = sorted(starts[name] for name in round2)
        round1_start_gap = round1_starts[1] - round1_starts[0]
        round2_start_gap = round2_starts[1] - round2_starts[0]
        round1_end = max(ends[name] for name in round1)
        round_gap = round2_starts[0] - round1_end
        final_round_end = max(ends.values())
        print(f"ROUND EVENTS: {round_events}")
        assert round_peak == 2, f"每轮应同时下载 2 篇，实际峰值 {round_peak}: {round_events}"
        assert round1_start_gap < 0.8 and round2_start_gap < 0.8, (
            f"同一轮的两篇没有一起开始：第一轮间隔 {round1_start_gap:.2f}s，"
            f"第二轮间隔 {round2_start_gap:.2f}s"
        )
        assert round_gap >= 1.8, (
            f"整轮结束后的 2 秒间隔未生效；最后一篇结束到下一轮首篇开始为 {round_gap:.2f}s"
        )
        assert completed_at - final_round_end < 1.8, (
            "最后一轮结束后不应再等待一个轮次间隔；"
            f"末篇响应结束到任务汇总出现为 {completed_at - final_round_end:.2f}s"
        )
        print(
            f"✓ 分轮并发实测生效：每轮 2 篇同轮启动间隔 {round1_start_gap:.2f}s / "
            f"{round2_start_gap:.2f}s，整轮结束到下一轮开始 {round_gap:.2f}s"
        )

        print("\nE2E PASSED")
        return 0
    except Exception:
        try:
            driver.save_screenshot(str(ARTIFACTS / "failure.png"))
            page = driver.execute_script(
                "const s=document.querySelector('#paper-downloader-root')?.shadowRoot; return s ? s.querySelector('#pd-panel')?.innerText : document.body.innerText.slice(0,2000);"
            )
            print("DEBUG PANEL:\n", page)
        except Exception:
            pass
        raise
    finally:
        driver.quit()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
