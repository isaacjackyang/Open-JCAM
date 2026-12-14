"""Lower the numerical subset used by the trusted Python recipe library to portable instructions.

Only release source is compiled. Project files supply measured numbers and geometry.
The Rust/WASM build embeds the result, and does not accept programs from project files.
"""

import ast
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# These methods and their private helpers have typed Rust implementations in
# rust/src/methods/. Keep the Python implementations for cross-engine tests.
NATIVE_METHODS = {
    "terrain", "mesh_top", "clip_facet", "contains_xy", "inside_corners",
    "mesh_patterns", "mesh_project_line", "surface_strip", "projected_layers",
    "link_surface_rows", "mesh_intervals",
}
OPS = {
    ast.Add: "+",
    ast.Sub: "-",
    ast.Mult: "*",
    ast.FloorDiv: "//",
    ast.Div: "/",
    ast.Pow: "**",
    ast.Mod: "%",
    ast.Lt: "<",
    ast.LtE: "<=",
    ast.Gt: ">",
    ast.GtE: ">=",
    ast.Eq: "==",
    ast.NotEq: "!=",
}


def name(node):
    if isinstance(node, ast.Name):
        return node.id
    if (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id == "ctx"
    ):
        return node.attr
    raise ValueError(ast.dump(node))


def expr(node):
    if isinstance(node, ast.Constant):
        return ["literal", node.value]
    if isinstance(node, ast.Name):
        return ["var", node.id]
    if isinstance(node, ast.Dict):
        return ["object", *[[k.value, expr(v)] for k, v in zip(node.keys, node.values)]]
    if isinstance(node, ast.List):
        return ["list", *[expr(n) for n in node.elts]]
    if isinstance(node, ast.Subscript):
        return ["index", expr(node.value), expr(node.slice)]
    if isinstance(node, ast.IfExp):
        return ["choose", expr(node.test), expr(node.body), expr(node.orelse)]
    if isinstance(node, ast.UnaryOp):
        return ["neg" if isinstance(node.op, ast.USub) else "not", expr(node.operand)]
    if isinstance(node, ast.BinOp):
        return [OPS[type(node.op)], expr(node.left), expr(node.right)]
    if isinstance(node, ast.BoolOp):
        return [
            "and" if isinstance(node.op, ast.And) else "or",
            *[expr(n) for n in node.values],
        ]
    if isinstance(node, ast.Compare):
        args = [node.left, *node.comparators]
        terms = [
            [OPS[type(op)], expr(args[i]), expr(args[i + 1])]
            for i, op in enumerate(node.ops)
        ]
        return terms[0] if len(terms) == 1 else ["and", *terms]
    if isinstance(node, ast.Call):
        return [
            "call",
            name(node.func),
            *[
                expr(n)
                for n in node.args
                if not (isinstance(n, ast.Name) and n.id == "ctx")
            ],
        ]
    raise ValueError(ast.dump(node))


def block(nodes):
    out = []
    for n in nodes:
        if isinstance(n, ast.Assign):
            out.append(["set", name(n.targets[0]), expr(n.value)])
        elif isinstance(n, ast.If):
            out.append(["if", expr(n.test), block(n.body), block(n.orelse)])
        elif isinstance(n, ast.While):
            out.append(["while", expr(n.test), block(n.body)])
        elif isinstance(n, ast.For):
            assert name(n.iter.func) == "steps"
            out.append(["for", name(n.target), expr(n.iter.args[0]), block(n.body)])
        elif isinstance(n, ast.Return):
            out.append(["return", expr(n.value)])
        elif isinstance(n, ast.Expr):
            call = n.value
            if isinstance(call.func, ast.Attribute) and call.func.attr == "append":
                out.append(["append", name(call.func.value), expr(call.args[0])])
            else:
                out.append(["do", expr(call)])
        else:
            raise ValueError(ast.dump(n))
    return out


def compile_library():
    sources = [
        "recipes",
        "flow_recipes",
        "holder",
        "fixtures",
        "rotary_fixtures",
        "fixture_recovery",
        "regions",
        "links",
        "replay_geometry",
        "native_rest",
        "cutting_data",
        "stock_transfer",
    ]
    tree = ast.parse(
        "\n".join((ROOT / "axiscam" / (name + ".py")).read_text(encoding="utf-8") for name in sources)
    )
    library = {}
    for n in tree.body:
        if not isinstance(n, ast.FunctionDef) or n.name in ("require", "unique_sorted"):
            continue
        if n.name in NATIVE_METHODS:
            continue
        for call in ast.walk(n):
            if isinstance(call, ast.Name) and call.id in NATIVE_METHODS:
                raise ValueError(f"{n.name} still references native-only method {call.id}")
        library[n.name] = [[a.arg for a in n.args.args if a.arg != "ctx"], block(n.body)]
    return library


if __name__ == "__main__":
    (ROOT / "rust/src/recipes.json").write_text(
        json.dumps(compile_library(), separators=(",", ":")) + "\n"
    )
