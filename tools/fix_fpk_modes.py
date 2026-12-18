"""修复 Windows 上 fnpack 生成的 fpk 中 cmd/* 缺少可执行位的问题。
只改外层 tar 条目的 mode，不改动任何文件内容（app.tgz 与 manifest.checksum 保持不变）。
"""
import copy
import os
import sys
import tarfile

src = sys.argv[1]
tmp = src + '.tmp'
with tarfile.open(src, 'r:gz') as tin:
    with tarfile.open(tmp, 'w:gz') as tout:
        for m in tin.getmembers():
            info = copy.copy(m)
            if m.name.startswith('cmd/') and m.isfile():
                info.mode = 0o755
            data = tin.extractfile(m) if m.isfile() else None
            tout.addfile(info, data)
os.replace(tmp, src)
print('fixed cmd modes in', src)
