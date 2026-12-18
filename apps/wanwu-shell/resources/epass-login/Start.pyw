# -*- coding: utf-8 -*-
"""ePass Azure 自动登录控制台 — 双击直接无黑框启动（由 pythonw.exe 运行）。"""

import ctypes
import sys
import traceback

try:
    from epass.cli import main

    sys.exit(main(["ui", "--foreground"] + sys.argv[1:]))
except SystemExit:
    raise
except Exception:
    err = f"Python: {sys.executable}\n\n{traceback.format_exc()}"
    try:
        ctypes.windll.user32.MessageBoxW(0, err, "ePass 启动失败", 0x10)
    except Exception:
        pass
    sys.exit(1)
