//! The build-time recipe compiler (build/recipes.rs): the instruction tree for each supported
//! construct, and a build error for constructs the interpreter does not run.
#[path = "../build/recipes.rs"]
#[allow(dead_code)]
mod recipes;

use serde_json::{json, Value};

fn compile(src: &str) -> Result<Value, String> {
    recipes::compile(&[("test.recipe".into(), src.into())]).map(|text| serde_json::from_str(&text).unwrap())
}

#[test]
fn lowers_statements_and_expressions() {
    let src = r#"
# A comment line.
def f(ctx, a, b):
    x = -a ** 2 + b * 3 // 2 % 5
    if 0 < a <= b and not b == 1 or a != 2:
        ctx.move("rapid", a, b, 1.5e-3)
    elif a >= b:
        return None
    else:
        y = [1, "s" "t", {"k": True}]
    for i in ctx.steps(3):
        y.append(i if i > 1 else 0.5)
    while x > 0: x = x - 1
    require(
        x == 0,
        "long message",
    )
    return y[0]
"#;
    let program = compile(src).unwrap();
    let lit = |v: Value| json!(["literal", v]);
    let var = |n: &str| json!(["var", n]);
    assert_eq!(program["f"][0], json!(["a", "b"]));
    let body = &program["f"][1];
    assert_eq!(
        body[0],
        json!(["set", "x", ["+", ["neg", ["**", var("a"), lit(json!(2))]], ["%", ["//", ["*", var("b"), lit(json!(3))], lit(json!(2))], lit(json!(5))]]])
    );
    assert_eq!(
        body[1][1],
        json!(["or", ["and", ["and", ["<", lit(json!(0)), var("a")], ["<=", var("a"), var("b")]], ["not", ["==", var("b"), lit(json!(1))]]], ["!=", var("a"), lit(json!(2))]])
    );
    assert_eq!(body[1][2][0], json!(["do", ["call", "move", lit(json!("rapid")), var("a"), var("b"), lit(json!(0.0015))]]));
    assert_eq!(body[1][3][0][0], "if", "elif nests in the else branch");
    assert_eq!(body[1][3][0][2][0], json!(["return", lit(Value::Null)]));
    assert_eq!(body[1][3][0][3][0], json!(["set", "y", ["list", lit(json!(1)), lit(json!("st")), ["object", ["k", lit(json!(true))]]]]));
    assert_eq!(body[2], json!(["for", "i", lit(json!(3)), [["append", "y", ["choose", [">", var("i"), lit(json!(1))], var("i"), lit(json!(0.5))]]]]));
    assert_eq!(body[3], json!(["while", [">", var("x"), lit(json!(0))], [["set", "x", ["-", var("x"), lit(json!(1))]]]]));
    assert_eq!(body[4], json!(["do", ["call", "require", ["==", var("x"), lit(json!(0))], lit(json!("long message"))]]));
    assert_eq!(body[5], json!(["return", ["index", var("y"), lit(json!(0))]]));
    assert!(program["f"][1][0][2][1][1][2][1].is_i64(), "integer literals stay integers");
}

#[test]
fn later_definitions_replace_earlier_ones_and_require_is_built_in() {
    let program = compile("def require(test, message):\n    return 0\n\ndef g(ctx):\n    return 1\n\ndef g(ctx):\n    return 2\n").unwrap();
    assert!(program.get("require").is_none());
    assert_eq!(program["g"][1][0], json!(["return", ["literal", 2]]));
}

#[test]
fn refuses_constructs_the_interpreter_does_not_run() {
    for (src, why) in [
        ("def f(ctx):\n    return g(a=1)\n", "keyword arguments"),
        ("def f(ctx):\n    return [i for i in x]\n", "comprehensions"),
        ("def f(ctx):\n    return (1, 2)\n", "tuples"),
        ("def f(ctx):\n    return a in b\n", "comparisons"),
        ("def f(ctx):\n    for i in range(3):\n        g(i)\n", "ctx.steps"),
        ("def f(ctx):\n    x.y = 1\n", "ctx.name"),
        ("def f(ctx):\n    x\n", "a statement must be"),
        ("import math\n", "expected def"),
        ("def f(ctx):\n\treturn 1\n", "tab"),
    ] {
        let err = compile(src).unwrap_err();
        assert!(err.contains(why), "{src:?}: {err}");
        assert!(err.starts_with("test.recipe: line"), "{err}");
    }
}
