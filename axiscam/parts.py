"""Part-level orchestration for the portable workflows."""

import json
from .nc import POSTS
from importlib.resources import files
from jsonschema import Draft202012Validator
from . import (
    live_stock,
    milling_stock,
    access,
    ac_nc,
    feature_nc,
    feature_stock,
    fixture_recovery,
    flow_recipes as flow,
    methods,
    native_rest,
    rotary_fixtures,
)

SCHEMA = json.loads(files("axiscam").joinpath("part.schema.json").read_text(encoding="utf-8"))
SIEMENS_TRANSFORMATION_WORDS = {"TRAORI", "TRAFOOF", "ORIWKS", "ORIAXESFR", "DIAMOF"}


MATERIALS = json.loads(files("axiscam").joinpath("materials.json").read_text(encoding="utf-8"))


def cutting_report(part):
    from .cutting_data import part_cutting
    validate(SCHEMA,part)
    for op in part["operations"]:
        validate(methods.contract(op["job"].get("method")),op["job"])
    return part_cutting(Context(),part)


class Context(methods.Context):
    @staticmethod
    def speed_profile(key):
        return MATERIALS["speed_levels"][key]

    @staticmethod
    def material_profile(key):
        grade=MATERIALS["grades"][key]
        return MATERIALS["profiles"][grade["family"]] | grade

    getv = staticmethod(
        lambda obj, key, default: (
            obj.get(key, default) if isinstance(obj, dict) else default
        )
    )
    overlay = staticmethod(lambda obj, changes: obj | changes)
    unique = staticmethod(lambda rows, key: len({r[key] for r in rows}) == len(rows))
    clear_access = staticmethod(
        lambda part, reports, trace: not access.check(part, reports, trace)
    )

    @staticmethod
    def trial_finish(job):
        try:
            return methods.plan(job)
        except ValueError:
            return None

    can_clip=staticmethod(lambda method:methods.CATALOG["methods"][method].get("machining_region",False))

    @staticmethod
    def projected_outline(tris):
        # Opposite directed edges have material on both sides of a tessellation seam.
        sides={}
        for tri in tris:
            for a,b in zip(tri,tri[1:]+tri[:1]):
                a,b=tuple(a[:2]),tuple(b[:2])
                key=tuple(sorted((a,b)))
                sides[key]=sides.get(key,0)|(1 if a<b else 2)
        return [[list(a),list(b)] for (a,b),mask in sides.items() if mask!=3]

    child_stock = staticmethod(feature_stock.simulate)
    voxel_rest_plan = staticmethod(milling_stock.clip_rest)
    native_rest_plan = native_rest.native_rest_plan
    verify_native_link_stock = native_rest.verify_native_link_stock
    rotary_voxel_vertical_clear = native_rest.rotary_voxel_vertical_clear
    recover_rotary_cuts = fixture_recovery.recover_rotary_cuts

    @staticmethod
    def milling_stock_before(project, reports, conservative):
        ctx = Context()
        plan = plan_trace(ctx, project, reports)
        _, trace = read_motion(ctx, project, plan, None, verify_access=False)
        return milling_stock.replay(project, plan["operations"], trace, conservative=conservative)["remaining"]

    @staticmethod
    def child_plan(job):
        result = methods.plan(job)
        if result["coordinates"] == "tool_pose":
            blocks, _, _ = ac_nc.prepare(job,part_kinematics=True)
            result["samples"] = [
                {"pose": sample["pose"], "xyzac": q} for sample, q, _ in blocks
            ]
        return result

    @staticmethod
    def lookup(rows, key):
        for record in rows:
            if record["id"] == key:
                return record
        raise ValueError("missing reference " + str(key))

    @staticmethod
    def method_machine(method):
        return methods.CATALOG["methods"][method]["machine"]

    @staticmethod
    def tool_class(method):
        if not isinstance(method, str) or method not in methods.CATALOG["methods"]:
            raise ValueError("unknown method")
        return methods.CATALOG["methods"][method]["tool_role"]


def validate(schema, project):
    json.dumps(project, allow_nan=False)
    error = next(Draft202012Validator(schema).iter_errors(project), None)
    if error:
        raise ValueError(f"{error.json_path}: {error.message}")


def plan(project, progress=None):
    validate(SCHEMA, project)
    milling_stock.validate_snapshot(project)
    for op in project["operations"]:
        job = op["job"]
        if not isinstance(job, dict):
            raise ValueError("invalid operation job")
        validate(methods.contract(job.get("method")), job)
    ctx = Context()
    ctx.on_progress = progress
    reports = flow.prepare_part(ctx, project)
    return plan_trace(ctx, project, reports)


def plan_trace(ctx, project, reports):
    trace = flow.build_trace(ctx, reports, project["setups"], project["machine"])
    routed = rotary_fixtures.route_fixture_chain(ctx,project,reports,trace)
    reports, trace = routed["operations"], routed["trace"]
    flow.check_lathe_axes(ctx, project["machine"], trace)
    flow.verify_fixture_trace(ctx,project,reports,trace)
    return dict(operations=reports, trace=trace, verification="part_operation_chain")


def estimate_time(project, progress=None):
    report=plan(project, progress)
    ctx=Context()
    ctx.on_progress = progress
    groups=flow.part_blocks(ctx,project,report["operations"],report["trace"])
    return flow.estimate_cycle(ctx,project,groups)


def simulate(project, progress=None):
    report = motion_plan(project, progress)
    return audit(project, report, progress)


def controller_tcp(project):
    machine = project.get("machine") if isinstance(project, dict) else None
    return isinstance(machine, dict) and machine.get("tcp", "cam_axes") != "cam_axes"


def motion_plan(project, progress=None):
    report = plan(project, progress)
    if controller_tcp(project):
        ctx = Context()
        ctx.on_progress = progress
        _, trace = read_motion(ctx, project, report, None)
        return report | {"trace": trace}
    return report


def audit(project, report, progress=None):
    ctx = Context()
    ctx.on_progress = progress
    ctx.progress("audit", 0, 1)
    twin = flow.check_twin(ctx, project, report["operations"], report["trace"])
    stock = live_stock.simulate(
        project, report["operations"], twin["turning"], ctx
    )
    if stock:
        twin["chuck_stock"] = stock
    twin["issues"].extend(access.check(project, report["operations"], report["trace"]))
    ctx.progress("audit", 1, 1)
    return twin


def blocks(project, progress=None):
    report = plan(project, progress)
    ctx = Context()
    ctx.on_progress = progress
    reconstruct = controller_tcp(project) or flow.turning_model(project["machine"]["model"])
    if not reconstruct:
        check_enclosure(project, report, progress)
    groups = flow.part_blocks(ctx, project, report["operations"], report["trace"])
    if reconstruct:
        _, trace = read_motion(ctx, project, report, None, groups=groups)
        check_enclosure(project, report | {"trace": trace}, progress)
    return groups


def check_enclosure(project, report, progress=None):
    twin = audit(project, report, progress)
    if twin["issues"]:
        raise ValueError("machine enclosure collision: " + str(twin["issues"][0]))
    return twin


def guard(n):
    return [f"o{n} if [#5399 LT 0]", "(abort,Open-JCAM input timeout)", f"o{n} endif"]


def program(groups):
    lines = []
    mapping = []
    checks = []
    serial = 100
    for group in groups:
        start = len(lines) + 1
        for row in group["rows"]:
            if row[0][0] == "percent":
                lines.append("%")
                checks.append(None)
            elif row[0][0] == "O":
                lines.append(f"O{int(row[0][1]):04d}")
                checks.append(row)
            elif row[0][0] == "guard":
                lines.extend(guard(serial))
                checks.extend([None] * 3)
                serial += 1
            elif row[0][0] == "JCAM_WAIT":
                lines.append(f"JCAM_WAIT P{int(row[1][1])} L{int(row[2][1])} Q{row[3][1]:.7f}")
                checks.append(row)
            elif row[0][0] in SIEMENS_TRANSFORMATION_WORDS:
                lines.append(row[0][0])
                checks.append(row)
            else:
                words = []
                for key, value in row:
                    if key == "G" and value == 43.4:
                        words.append("G43.4")
                    elif key in "GMSHTPLD" and float(value).is_integer():
                        words.append(f"{key}{int(value)}")
                    else:
                        words.append(f"{key}{value:.7f}")
                lines.append(" ".join(words))
                checks.append(row)
        mapping.append(
            dict(
                op=group["op"],
                source=group["source"],
                first_line=start,
                last_line=len(lines),
            )
        )
    return lines, mapping, checks


def readback(groups, text, *, rotary_groups=None):
    lines, mapping, checks = program(groups)
    physical = text.splitlines()
    positions = [i for i, line in enumerate(physical, 1) if line.strip()]
    actual = [physical[n - 1].strip() for n in positions]
    if len(actual) != len(lines):
        raise ValueError("part NC length mismatch")
    words_by_line = {} if rotary_groups is not None else None
    for i, (line, expected, row) in enumerate(zip(actual, lines, checks)):
        try:
            if row is not None and row[0][0] == "JCAM_WAIT":
                if line.upper() != expected:
                    raise ValueError(f"line {positions[i]}: invalid virtual PLC wait")
                if words_by_line is not None:
                    words_by_line[i] = row
            elif row is not None and row[0][0] in SIEMENS_TRANSFORMATION_WORDS:
                keyword = line.upper()
                if keyword != expected:
                    raise ValueError(f"line {positions[i]}: invalid Siemens transformation command")
                if words_by_line is not None:
                    words_by_line[i] = [[keyword, 0]]
            elif row is not None:
                words = [] if words_by_line is not None else None
                feature_nc.verify_row(row, line, positions[i], values=words)
                if words_by_line is not None:
                    words_by_line[i] = words
            elif line.lower() != expected.lower() and not (
                expected == "(abort,Open-JCAM input timeout)"
                and line.lower() == "(abort,axiscam input timeout)"
            ):
                raise ValueError(f"line {positions[i]}: invalid control block")
        except ValueError as exc:
            group = next(g for g in mapping if g["last_line"] >= i + 1)
            raise ValueError(
                f"{exc} (operation {group['op'] or 'program'}, source {group['source']})"
            ) from exc
    for group, item in zip(groups, mapping):
        if rotary_groups is not None and "trace_index" in group:
            indices = [
                n for n in range(item["first_line"] - 1, item["last_line"])
                if n in words_by_line
            ]
            rotary_groups.append(dict(
                trace_index=group["trace_index"],
                rows=[words_by_line[n] for n in indices],
                line_numbers=[positions[n] for n in indices],
            ))
        item["first_line"] = positions[item["first_line"] - 1]
        item["last_line"] = positions[item["last_line"] - 1]
    return dict(
        verification="part_machine_word_readback",
        lines=len(physical),
        source_map=mapping,
    )


def enables_rtcp(row):
    return row is not None and row[0] in (["M", 428], ["G", 43.4], ["TRAORI", 0])


def post(project, progress=None):
    groups = blocks(project, progress)
    lines, _, checks = program(groups)
    text = "\n".join(lines) + "\n"
    dialect = project["operations"][0]["job"]["post"]
    read = readback(groups, text)
    if controller_tcp(project) and any(enables_rtcp(row) for row in checks):
        read["tcp"] = project["machine"]["tcp"]
    return dict(
        post=dialect,
        extension=POSTS[dialect]["extension"],
        nc=text,
        readback=read,
        verification="virtual_part_program",
    )


def verify(project, text):
    machine = project.get("machine") if isinstance(project, dict) else None
    if controller_tcp(project) or (isinstance(machine, dict) and flow.turning_model(machine.get("model"))):
        report = plan(project)
        verification, trace = read_motion(Context(), project, report, text)
        check_enclosure(project, report | {"trace": trace})
        return verification
    return readback(blocks(project), text)


def read_motion(ctx, project, report, text, *, groups=None, verify_access=True):
    if groups is None:
        groups = flow.part_blocks(ctx, project, report["operations"], report["trace"])
    if text is None:
        text = "\n".join(program(groups)[0]) + "\n"
    rotary_groups = []
    verification = readback(groups, text, rotary_groups=rotary_groups)
    trace = flow.rotary_nc_trace(ctx, project, report["trace"], rotary_groups)
    rotary_fixtures.verify_rotary_fixture_nc(ctx,project,report["operations"],trace)
    if controller_tcp(project):
        if verify_access:
            native_rest.verify_native_rtcp_links(ctx, project, report["operations"], trace)
        if any(enables_rtcp(row) for group in rotary_groups for row in group["rows"]):
            verification["tcp"] = project["machine"]["tcp"]
    return verification, trace


def replay_nc(project, text=None, progress=None):
    report = plan(project, progress)
    model = project["machine"]["model"]
    replay_posts = ("linuxcnc", "fanuc", "mitsubishi", "siemens")
    if model == "xyz":
        replay_posts = replay_posts + ("grbl",)
    if model not in ("xyz", "xyza", "xyzac", "xz", "xzc", "xyzc") or any(
        op["job"]["post"] not in replay_posts for op in report["operations"]
    ):
        raise ValueError("NC replay requires a supported virtual XYZ, XYZA, XYZAC or XYZC post")
    ctx = Context()
    ctx.on_progress = progress
    if controller_tcp(project) or flow.turning_model(model):
        verification, trace = read_motion(ctx, project, report, text)
        simulation = check_enclosure(project, report | {"trace": trace}, progress)
    else:
        simulation = check_enclosure(project, report, progress)
        verification, trace = read_motion(ctx, project, report, text)
    result = dict(
        plan=report | {"trace": trace},
        simulation=simulation,
        readback=verification,
        elapsed_motion_s=trace[-1]["elapsed_motion_s"],
    )
    if flow.turning_model(model) and project["machine"].get("turn_blank"):
        ctx.progress("chuck-stock", 0, 1)
        try:
            result["chuck_replay"] = live_stock.simulate(project, report["operations"], [], Context(), trace)
        except ValueError as error:
            result["chuck_replay_error"] = str(error)
        ctx.progress("chuck-stock", 1, 1)
    elif model in ("xyza", "xyzac") or (model == "xyz" and
            ("milling_stock" in project or "min_mm" in project.get("inspection_stock", {}) or
             any(op.get("voxel_rest_source") == "in_process" for op in project["operations"]))):
        ctx.progress("milling-stock", 0, 1)
        try:
            result["milling_replay"] = milling_stock.inspection_replay(project, report["operations"], trace)
        except ValueError as error:
            result["milling_replay_error"] = str(error)
        ctx.progress("milling-stock", 1, 1)
    return result


def calibrate(data):
    schema = json.loads(
        files("axiscam").joinpath("calibration.schema.json").read_text(encoding="utf-8")
    )
    validate(schema, data)
    return flow.calibrate(Context(), data)
