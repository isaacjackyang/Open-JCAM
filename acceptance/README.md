# Acceptance files

Language-neutral acceptance cases for the native engine. `cargo test --test acceptance`
(in `rust/`) runs every `*.json` here against the built `open-jcam` executable; folders named
`inputs` and `golden` hold shared inputs and recorded outputs and are not cases themselves.
`migrations/` holds documents in an earlier project format, each `{"basis", "commands", "document"}`:
`cargo test --test migrate` migrates each with `open-jcam migrate --out`, checks that the original
file is unchanged, and runs every listed command on both, which must print the same bytes.
Set `ACCEPTANCE=<text>` to run only cases whose `file#id` contains the text.

A file is one case, or `{"basis": "...", "cases": [...]}` whose cases share the basis.

| Field | Meaning |
|---|---|
| `id` | Name within the file. |
| `basis` | Required. Where the expected values come from: an analytic solution, the LinuxCNC reference interpreter, a measurement, or a recording made when two independent implementations agreed. |
| `command` | Engine command; it receives `input` as a JSON file (`open-jcam <command> <file>`). |
| `args` | Instead of `command`: the full argument list. `$input` is the input file, `$root/…` a repository path, `$scratch/…` the case's temporary folder. |
| `input` | The JSON input. See placeholders below. |
| `patch` | Changes applied to `input`: `{"op": "set" \| "merge" \| "remove" \| "append" \| "extend", "path": "/json/pointer", "value": …}`. |
| `env` | Extra environment variables. Each case has its own `OPEN_JCAM_DATA_DIR`. |
| `before` | Commands (same shape as a case) run first in the same data directory, e.g. to store an asset. |
| `requires` | `["occt"]`: skipped when the engine was built without Open CASCADE. |
| `error` | The command must fail and its error must contain this text (`""` for any error). |
| `expect` | Checks on the JSON result. |
| `note` | Free text, e.g. why a check is looser than a full golden. |

Placeholders inside `input` (an object whose first key starts with `$`):

- `{"$file": "path.json", "patch": [...]}` the parsed file, optionally patched;
- `{"$text": "path"}` the file's text; `{"$base64": "path"}` its bytes as base64; `{"$path": "path"}` its absolute path;
- `{"$run": {"command": …, "input": …, "pointer": "/nc"}}` the value at `pointer` in another command's result, e.g. posted NC handed to `verify`;
- `{"$replace": [text, from, to, count?]}` text with a substitution, e.g. a tampered NC program.

A check selects values with `path`, a JSON pointer in which `*` matches every element and
`-1` the last one, and tests each selected value:

| Key | Test |
|---|---|
| `equals` | Exactly this JSON value. |
| `near` | Numbers within `tol` (default 1e-7) or `rel` × expected; objects and arrays element by element. |
| `golden` | `near` against a recorded file in `golden/`; `ignore` lists object members (JSON pointers) left out. `ACCEPTANCE_RECORD=1` rewrites the file from the current output instead; review such changes like code. |
| `fingerprint` | For outputs too large to keep: a recorded file in `golden/` that summarises every array longer than 8 elements (length, count, sum, absolute sum and index-weighted mean of its numbers, minimum, maximum, a SHA-256 of its strings and keys, and its first and last elements), recursively. Compared with `near` at `tol` 1e-6 and `rel` 1e-8 unless the check gives others; `ignore` leaves members out as for `golden` (the recorded exact stock cases leave out `/faces`, `/residual_triangles` and `/missing_triangles`, whose triangles follow each platform's compiler and floating point through the Boolean and the mesher, and keep the volumes, bounds, passes and sweep bounds; the recorded STEP and IGES imports likewise leave out the face triangles and the mesh cache key and counts derived from them). `ACCEPTANCE_RECORD=1` rewrites it. |
| `min`, `max` | Numeric bounds (with `tol`). |
| `len`, `len_min`, `len_max` | Length of an array, string or object. |
| `contains`, `excludes` | Substring, array element or object key. |
| `type` | `null`, `boolean`, `integer`, `number`, `string`, `array` or `object`. |
| `exists` | Whether `path` selects anything. |
| `count` | How many values `path` selects. |

`recorded/` holds the calls the native engine answered while the former Python test suite
passed, one file per test module. Every case was checked there against the Python reference core
or the property the test stated; its `basis` says so. Large inputs live in `inputs/recorded/`
and outputs in `golden/recorded/`, named by content hash. Calls that depended on a local asset
store or mesh cache were left out; `rust/tests/*.rs` cover those flows.

`methods/` has one file per machining method of the catalog: the plan and method schema
against goldens, and posted NC read back by the engine's verifier for every controller the
method supports.
