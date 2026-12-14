# -*- coding: utf-8 -*-
"""Python 基准（测试辅助）：输出每个备份文件的 帧1字节数|尾帧字节数。

用法：python test/pybench.py <备份根目录>
与 test/_real_corpus.mjs 配合，验证 JS 帧解析器的分帧边界与
python-zstandard 完全一致。目录不存在时静默退出。
"""
import os
import sys

sys.path.insert(0, r"C:\Users\15213\lobsterai\project\_pylibs")
try:
    import zstandard
except ImportError:
    sys.exit(0)

root = sys.argv[1] if len(sys.argv) > 1 else ""
if not root or not os.path.isdir(root):
    sys.exit(0)

d = zstandard.ZstdDecompressor()
for r, _dirs, fs in os.walk(root):
    for f in fs:
        if f == "session.v4.jsonl.zstd":
            p = os.path.join(r, f)
            data = open(p, "rb").read()
            o = d.decompressobj()
            t = o.decompress(data)
            rest = o.unused_data
            t1 = len(t.encode("utf-8")) if isinstance(t, str) else len(t)
            print(f"{p}|{t1}|{len(rest)}")
