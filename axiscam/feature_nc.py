"""Encode and check the explicit virtual turning, tapping and rotary NC subset."""

import math
import re
from . import methods, recipes

WORD = re.compile(r"([A-Z])([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))")


def expected(job):
    result = methods.plan(job)
    if job["post"] != "linuxcnc":
        raise ValueError("this machine post requires LinuxCNC")
    return recipes.machine_program(
        methods.Context(),
        job["parameters"],
        job["method"],
        result["coordinates"],
        result["moves"],
        job["spindle_rpm"],
        job["feed_mm_min"],
        job["entry_feed_mm_min"],
        job.get("linear_mm_min", 3000),
        job.get("rotary_deg_min", 900),
    )


def verify_row(row, line, i, *, values=None):
    # Only explicit words from this subset are accepted. Keep group order
    # and reject additional axes, phase, spindle, feed or mode changes.
    raw = "".join(line.upper().split())
    words = list(WORD.finditer(raw))
    if "".join(m.group() for m in words) != raw or len(words) != len(row):
        raise ValueError(f"line {i}: invalid NC words")
    for m, (key, n) in zip(words, row):
        value = float(m[2])
        diff = abs(value - n)
        if (
            m[1] != key
            or not math.isfinite(diff)
            or diff > (0 if key in ("G", "M", "S") else 5.01e-8)
        ):
            raise ValueError(f"line {i}: incorrect machine word")
        if values is not None:
            values.append([key, value])


def verify_words(rows, nc):
    lines = [
        (i, s.strip().upper()) for i, s in enumerate(nc.splitlines(), 1) if s.strip()
    ]
    if len(lines) != len(rows):
        raise ValueError("incorrect machine program length")
    for (i, line), row in zip(lines, rows):
        verify_row(row, line, i)
    return dict(verification="explicit_machine_word_readback", blocks_checked=len(rows))


def post(job):
    rows = expected(job)
    text = (
        "\n".join(
            " ".join(
                k + (f"{v:g}" if k in ("G", "M", "S") else f"{v:.7f}") for k, v in row
            )
            for row in rows
        )
        + "\n"
    )
    return dict(
        extension="ngc",
        post="linuxcnc",
        nc=text,
        verification="virtual_machine_draft",
        readback=verify_words(rows, text),
    )
