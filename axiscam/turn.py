"""Virtual single-spindle XYZC sequence checker."""

import json
from importlib.resources import files
from jsonschema import Draft202012Validator


def resource(name):
    return json.loads(files("axiscam").joinpath(name).read_text(encoding="utf-8"))


SCHEMA = resource("turn.schema.json")
RULES = resource("transitions.json")
PHASE = {
    "idle": "idle",
    "turning": "turning",
    "c_index": "c_indexed",
    "c_clamped": "c_indexed",
    "live_index": "c_indexed",
    "live_interp": "c_interp",
    "c_servo": "c_interp",
}


def audit(project):
    json.dumps(project, allow_nan=False)
    error = next(Draft202012Validator(SCHEMA).iter_errors(project), None)
    if error:
        raise ValueError(f"{error.json_path}: {error.message}")
    tools = {t["id"]: t for t in project["tools"]}
    codes = {m["action"]: m for m in project["m_codes"]}
    if len(tools) != len(project["tools"]) or len(
        {t["slot"] for t in tools.values()}
    ) != len(tools):
        raise ValueError("duplicate tool id or turret slot")
    if len(codes) != len(project["m_codes"]) or len(
        {m["code"] for m in codes.values()}
    ) != len(codes):
        raise ValueError("duplicate auxiliary action or code")
    import re

    for m in codes.values():
        if not re.fullmatch(r"M(?:0|[1-9][0-9]{0,3})", m["code"]) or int(
            m["code"][1:]
        ) in (0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 30, 98, 99):
            raise ValueError("invalid auxiliary code")
        if m["completion"] == "signal" and not m["signal"].strip():
            raise ValueError("missing completion signal")
    state, clear, tool, angle = "idle", True, None, None
    pending = set()
    history = []
    for i, event in enumerate(project["events"]):
        action = event["action"]
        rule = RULES[action]
        arg = rule["arg"]
        expected = {"action"} | (
            {"ref", "ack"} if arg == "ref_ack" else {arg} if arg else set()
        )

        def fail(msg):
            raise ValueError(f"event {i + 1} {action}: {msg}")

        if set(event) != expected:
            fail("unexpected or missing argument")
        if state not in rule["states"] or (rule["clearance"] and not clear):
            fail("state or clearance interlock")
        if pending and action not in ("begin_aux", "finish_aux"):
            fail("pending auxiliary action")
        if rule["role"]:
            kind = tools[tool]["type"] if tool else ""
            if not (
                kind == rule["role"]
                or (rule["role"] == "live" and kind.startswith("live_"))
            ):
                fail("incompatible tool")
        if action == "load_tool":
            tool = event["ref"]
            if tool not in tools or tools[tool]["remaining_min"] <= 0:
                fail("tool unavailable")
        if action in ("begin_aux", "finish_aux"):
            ref = event["ref"]
            m = codes.get(ref)
            if not m or PHASE[state] != m["phase"]:
                fail("auxiliary action unavailable in this state")
            if action == "begin_aux":
                if ref in pending or any(
                    m["mutex"] and codes[p]["mutex"] == m["mutex"] for p in pending
                ):
                    fail("auxiliary resource busy")
                pending.add(ref)
            else:
                ack = m["signal"] if m["completion"] == "signal" else "controller_ack"
                if ref not in pending or event["ack"] != ack:
                    fail("missing completion acknowledgement")
                pending.remove(ref)
        if "angle_deg" in event:
            angle = event["angle_deg"]
        if action in ("release_c", "engage_c"):
            angle = None
        if action.startswith("cut_"):
            clear = False
        if action == "retract":
            clear = True
        if rule["next"] != "same":
            state = rule["next"]
        history.append(
            dict(
                event=i + 1,
                action=action,
                state=state,
                clearance=clear,
                tool=tool,
                c_deg=angle,
                pending=sorted(pending),
            )
        )
    if state != "idle" or pending or not clear:
        raise ValueError("incomplete sequence")
    return {"timeline": history, "verification": "virtual_event_sequence"}
