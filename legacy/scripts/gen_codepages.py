"""Write axiscam/codepages.bin, the DWG text code pages shared by both cores.

Each table is a little-endian u32 count followed by u16 code points (0 = undefined):
cp950 (Big5, DWG code page 41) and cp936 (GBK, 39) are indexed by lead byte
0x81..0xFE times the valid trail bytes; cp1252 (30) covers bytes 0x80..0xFF.
The Python core reads the same file, so both decode DWG text identically.
"""

import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CP950_TRAILS = list(range(0x40, 0x7F)) + list(range(0xA1, 0xFF))
CP936_TRAILS = [t for t in range(0x40, 0xFF) if t != 0x7F]


def pairs(codec, trails):
    out = []
    for lead in range(0x81, 0xFF):
        for trail in trails:
            try:
                text = bytes([lead, trail]).decode(codec)
            except UnicodeDecodeError:
                text = ""
            out.append(ord(text) if len(text) == 1 and ord(text) < 0x10000 else 0)
    return out


def single(codec):
    out = []
    for b in range(0x80, 0x100):
        try:
            out.append(ord(bytes([b]).decode(codec)))
        except UnicodeDecodeError:
            out.append(0)
    return out


def main():
    blob = bytearray(b"OJCP")
    for values in (pairs("cp950", CP950_TRAILS), pairs("gbk", CP936_TRAILS), single("cp1252")):
        blob += struct.pack("<I", len(values)) + struct.pack(f"<{len(values)}H", *values)
    (ROOT / "axiscam" / "codepages.bin").write_bytes(bytes(blob))


if __name__ == "__main__":
    main()
