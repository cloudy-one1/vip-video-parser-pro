# -*- coding: utf-8 -*-
"""构建小白版发布包：只包含站点运行所需的静态文件，文件名使用 UTF-8。

文件清单直接取自 sw.js 的离线缓存列表（与线上离线壳同一份清单），另附第三方许可证；
站点新增运行文件时只要更新了 sw.js，这里不需要再改。在仓库根目录运行：

    python tools/package_noob.py
"""

import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "VIP视频解析Pro"
OUT = ROOT / "VIP视频解析Pro-小白版.zip"
TMP = OUT.with_suffix(".zip.tmp")
# 不在离线清单里、但随包分发时应当附上的文件
EXTRA = ["js/vendor/qr.LICENSE.txt"]


def runtime_files() -> list:
    text = (SITE / "sw.js").read_text(encoding="utf-8")
    block = text[text.index("const assets = [") :]
    block = block[: block.index("];")]
    # 清单里的 '' 与 'index.html' 指向同一个文件,去重并保持顺序
    names = [name or "index.html" for name in re.findall(r"'([^']*)'", block)]
    return list(dict.fromkeys(names + EXTRA))


def main() -> None:
    names = runtime_files()
    missing = [name for name in names if not (SITE / name).is_file()]
    if missing:
        raise SystemExit("缺少发布文件: " + ", ".join(missing))

    with ZipFile(TMP, "w", compression=ZIP_DEFLATED, compresslevel=9) as archive:
        for name in names:
            info = ZipInfo((Path(SITE.name) / name).as_posix(), date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(
                info, (SITE / name).read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9
            )

    TMP.replace(OUT)
    print(f"written: {OUT} | files: {len(names)} | bytes: {OUT.stat().st_size}")


if __name__ == "__main__":
    main()
