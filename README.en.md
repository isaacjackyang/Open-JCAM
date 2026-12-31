# Open-JCAM 0.10

English · [繁體中文](README.md)

> **[Progress License](PROGRESS.md#progress-license)**　Open-JCAM is free and open source. Before the owner buys another house, let the people who made the shop profitable see that progress in their paychecks.

Open-JCAM is an open-source CAD/CAM workbench for machine shops. Start with a part model, compare setups and tool changes, then replay each NC program to check clearance against the stock and fixtures. The same job can feed a batch estimate that includes machine time, tooling and fixture costs.

[Try the offline workbench](dist/Open-JCAM-Setup.html) · [Import STEP](#open-the-workbench) · [Cutting simulation](#cutting-simulation) · [Shop floor rehearsal](#shop-floor-rehearsal) · [Quoting and scheduling](#quoting-and-scheduling) · [Test reports](docs/test-reports/README.md)

## Whole-part CAM

**Try the two-sided plate.** Open [Open-JCAM-Setup.html](dist/Open-JCAM-Setup.html) on GitHub, select **Download raw file**, then open the saved file in a browser. Choose **English**, then **Part planning → Whole-part CAM demo**. The model and virtual tools are included.

[![The vise rotates to show setups A and B. The review flags tool T2 at NC line 77.](docs/demos/whole-part-cam.en.gif)](docs/demos/whole-part-cam.en.png)

The plate measures 100 × 64 × 12 mm with 1.5 mm of stock per side. The demo plans **11 operations in two programs** and suggests two 100 × 5 × 37 mm parallels. Switch to side B to inspect the locating face and hole positions after the flip.

**Why does the job stop at 10/10 coverage?** All ten checks have corresponding operations. On side A, the cutting edge of T2 sweeps across a remaining-stock cell boundary at NC line 77. The simulation cannot rule out contact. The shop floor guide stops and the review kit contains diagnostics only. The simulation cannot authorize machining.

[Full-size screenshot](docs/demos/whole-part-cam.en.png) · [Plate STEP file](docs/demos/factory/two-side.step) · [Workflow guide](docs/factory-auto.zh-TW.md) · [Quality checks](docs/factory-quality.zh-TW.md)

### Try a pocket with an island and a side bore

In the [desktop workbench](#open-the-workbench), open **Part planning → Whole-part CAM** and drop in the [pocket STEP file](docs/demos/factory/pocket.step). Include a PDF or DXF with the same file stem if available. The planner checks hole locations, sequences roughing and rest machining, and flags missing tools or additional setups.

| Workholding and operations | Route comparison |
| :---: | :---: |
| [![A rectangular blank with a pocket, central island, four through holes and a side bore](docs/demos/pocket-setup.en.png)](docs/demos/pocket-setup.en.png) | [![Four alternatives with five or six tool changes. All remain on hold.](docs/demos/pocket-routes.en.png)](docs/demos/pocket-routes.en.png) |

This example compares adaptive and conventional roughing and two drilling directions. Two routes save a tool change, but all four remain on hold. The side bore still needs a drill with sufficient reach and a verified setup. The workbench withholds a recommendation while clearance and coverage remain unresolved.

[Mill](#mill-mode) · [Lathe](#lathe-mode) · [Mill-turn](#mill-turn-mode) · [Dual channels](#dual-channels) · [Precision and interference](#precision-and-interference-checks) · [Operations and tools](#operations-and-tools) · [Automatic machining](#automatic-machining) · [AI and MCP](#cam-with-an-ai-agent) · [Downloads](#download-a-release)

## Cutting simulation

| Three-axis mill · Arc slot and five holes | XZ lathe · Stepped shaft |
| :---: | :---: |
| [![An end mill cuts a 270° slot in two depth passes, then a drill makes four corner holes and a center hole](docs/demos/milling.gif)](docs/demos/milling.gif) | [![Facing, rough turning, finish turning and parting a stepped shaft from round stock](docs/demos/turning.gif)](docs/demos/turning.gif) |
| [Arc slot and five holes · .part.json](docs/demos/arc-plate.part.json) | [Stepped shaft · .lathe.json](examples/lathe-shaft.lathe.json) |

| XYZC · Turning and face milling | XYZC · Face and radial milling |
| :---: | :---: |
| [![CH1 turns the OD as CH2 mills the face. Both tool positions appear below.](docs/demos/dual-turn-mill.gif)](docs/demos/dual-turn-mill.gif) | [![Two live tools cut a face pocket and a radial flat at the same time](docs/demos/dual-twin-mill.gif)](docs/demos/dual-twin-mill.gif) |
| [Turning and milling project](examples/xyzc-dual-turn-mill.part.json) | [Twin milling project](examples/xyzc-dual-twin-mill.part.json) |

Click a GIF to enlarge it. The mill uses one color for the slot and another for the five holes. On the lathe, select **XZ section** to compare the insert, target profile and stock. The lower pair shows CH1 and CH2 tool positions. In the overlays, 外徑車削 means OD turning, 端面銑削 means face milling and 徑向銑削 means radial milling.

### Try it on Windows

If you are working from source, [build the native engine with Open CASCADE](#rebuild-and-verify) first. If you have a Windows release archive, extract it. Double-click `START_UI.cmd` and leave the console open while you work. The examples below are in `docs/demos/` and `examples/`.

| Try | How to open it | What to look for |
| --- | --- | --- |
| [A Mill](#mill-mode) | Use **Open workpiece project** to load the [arc plate](docs/demos/arc-plate.part.json). | Select **Simulate → Play**. Drag the slider to watch T1 cut the slot and T4 drill the holes. |
| [B Lathe](#lathe-mode) | Use **Open workpiece project** to load the [XZ sleeve](examples/xz-sleeve.part.json). | In **Operation**, select OD. Adjust the grip and profile points, then check stock removal. |
| Stepped shaft animation | Use **Open model or project** at the top right to load the [lathe job](examples/lathe-shaft.lathe.json). | Press **Play** on the dedicated lathe page. At step 81 the finishing insert follows the taper. |
| [C Mill-turn](#mill-turn-mode) | Select **Automatic mill-turn** or load a dual-channel example above via **Open workpiece project**. | Set the first hole angle in the automatic workflow. For paired operations, compare tool positions and removal on CH1 and CH2 in **Simulate**. |

Switch between **A Mill** (3–5 axes), **B Lathe** (XZ) and **C Mill-turn** (XZC or XYZC) beside the project name. Each mode keeps its own project and undo history in the current tab. Save each project before refreshing or closing the tab. Mode C starts with a virtual XYZC machine. You can also choose XZC when creating a project. The [sleeve example](examples/sleeve.part.json) combines OD turning, face drilling and cylindrical C-axis interpolation.

An orange dot marks unsaved changes. The native workbench keeps one recovery draft per mode in the local `recovery.sqlite3` database. Offline HTML uses browser storage subject to its quota. Select a draft to restore it after reopening. Project files contain only applied operations. Resolve pending edits, new drafts and stale CAD references before verifying the workpiece and exporting NC.

### Dual channels

1. In **C Mill-turn**, open **Dual channels** under **Operation**, **Simulate** or **Output**. Then select two adjacent operations with different tool numbers. CH1 keeps its original station. CH2 uses a live tool on the opposing slide.
2. Set the CH2 start delay and minimum clearance. Use **Preview schedule** to check the overlap time, then **Apply and simulate** to check clearance and interference.
3. Both tools work on the same bar and retract before the next pair starts. **Run all separately** restores the original sequence.

**If pairing is unavailable**, apply or discard pending toolpath edits and check that C parks at 0°. All operations, including unpaired ones, must share one setup and have no custom machine actions.

- [XYZC turning and face milling](examples/xyzc-dual-turn-mill.part.json) runs independent paths on a rotating workpiece.
- [XYZC twin milling](examples/xyzc-dual-twin-mill.part.json) cuts a face pocket and a radial flat at fixed C.
- [Turning and ring cutting](examples/dual-turn-mill.part.json) combines OD turning and an off-center face cut on rotating stock. The simulation estimates a full annulus without resolving individual spindle revolutions. Run indexed holes separately.
- [Indexed live tools](examples/dual-twin-mill.part.json) feeds axial and radial tools independently. Both use the same C axis. Conflicting indices trigger a wait or a request to change the pairing.

The simulation reports concurrent feed time and removal per channel. It checks swept clearances between tools, holders, configured heads and slide bodies. Export one `.dual.jsonl` replay or two virtual channel files. Paired readback checks the ready and parked signals, shared C axis and timing. Machine use still requires a controller-specific post and PLC integration. [Turning and channel checks](docs/turning-extensions.zh-TW.md)

## Precision and interference checks

In Machine profiles, open Components, collisions and signals to edit envelopes, collision pairs, tool changer paths, NC macros and simulated PLC responses. Missing pairs can block export. [Machine checks](docs/machine-audit.zh-TW.md)

**Model and selection** controls how finely the CAD surface is drawn. You can refine a curved edge while keeping your face selections and toolpaths. In **Digital twin**, adjust the stock grid separately. Auto, Fast, Standard, High, Ultra and Custom are available in all three modes. For a custom pitch such as `0.01 mm`, check the actual spacing, estimated memory and workload before applying. The workbench flags grids that exceed its limits.

| Mill-turn workspace | Stock simulation and grid settings |
| :---: | :---: |
| [![Mill-turn setup, tool library and operations](docs/demos/mill-turn-en.png)](docs/demos/mill-turn-en.png) | [![Simulation accuracy, memory estimate and stock colored by method](docs/demos/simulation-precision-en.png)](docs/demos/simulation-precision-en.png) |
| Dual-channel timing and removal | Cross-section at the current step |
| [![Concurrent cutting time and stock removal by channel](docs/demos/dual-channel-en.png)](docs/demos/dual-channel-en.png) | [![Tool position timeline and stock section](docs/demos/twin-workspace-en.png)](docs/demos/twin-workspace-en.png) |

**Inspect a collision.** Open the [sleeve collision example](examples/sleeve-collision.part.json) and select a red entry under **Interference check**. Playback jumps to the collision and shows the two components. Check which parts of the machine are covered. A head without configured geometry is marked unchecked.

[![The selected collision between the holder and a chuck jaw, with the motion highlighted on the timeline](docs/demos/interference-en.png)](docs/demos/interference-en.png)

Set up **Spindle head geometry** from the measured diameters, lengths and clearances. In mill-turn mode the axial and radial milling spindles can each have their own axis, XYZ offsets and rotation. Select a screenshot to enlarge it.

| CAD display detail and face selection | Dedicated milling spindle |
| :---: | :---: |
| [![Selected face highlighted in green on the STEP shaft](docs/demos/cad-display-detail-en.png)](docs/demos/cad-display-detail-en.png) | [![Milling spindle orientation, offsets and cross-section](docs/demos/milling-spindle-en.png)](docs/demos/milling-spindle-en.png) |

[View the spindle section editor](docs/demos/spindle-profile-en.png) · [Windows benchmark and accuracy comparison (Traditional Chinese)](docs/performance-windows.zh-TW.md)

## Operations and tools

Open the [sloped plate](examples/sloped-plate.part.json), turn on **Auto-show toolpath** and select `finish` in the tree. The center view shows the equidistant passes on the selected face. The panel on the right shows the T3 ball end mill and its machining parameters.

![Sloped plate with the operation tree, equidistant finishing passes and ball end mill settings](docs/demos/workbench-en.png)

Under **Parameter diagrams**, select **Per field** and click a thumbnail to enlarge it. **Close** dismisses the dialog and keeps the thumbnails visible. Select **Off** to hide them.

In **Manual** mode, choose the tool type and diameter, then enter the tool number. The V cutter below has a 60° included angle and a 0.25 mm tip radius. Set the radius to zero for a sharp tip. **Auto match** uses a tool and its number from the project library.

| Bull nose · T12 | T-slot · T14 | V cutter · T17 |
| :---: | :---: | :---: |
| ![Bull nose with a 0.5 mm corner radius](docs/demos/bull-tool-en.png) | ![T-slot cutter with a 1.8 mm neck and 1.6 mm head thickness](docs/demos/t-slot-tool-en.png) | ![60° V cutter with a 0.25 mm tip radius](docs/demos/v-tool-en.png) |

## Draw machining regions and paths in the 3D view

In the mill workspace, open **Operation**, select a supported operation or draft and choose **Draw machining region** to mark an area to cut or avoid. Choose **Draw machining path** to guide a flat end mill along an XY centerline or project the sketch onto selected faces for a ball end mill.

Snap to vertices, edges or circle centers. Drag nodes or enter XY coordinates to refine the sketch. Choose **Preview toolpath**, then **Apply sketch**. Back in the operation editor, choose **Compute toolpath** or **Recompute toolpath** to update the part. [Instructions and examples in Traditional Chinese](docs/sketch-workbench.zh-TW.md)

## Manufacturing center and 3D operations

Edit sketches, project lettering or [modify computed toolpath segments](docs/path-editor.zh-TW.md) in Operations. Use `START_UI.cmd` for native solid editing, STEP export and reference drawings.

Open **Manufacturing center** in the project header for G54–G59 layouts, rectangular sheet nesting, hole process rules, feed analysis, profiled cutter locations, NC review and inspection reports. The [workflow guide in Traditional Chinese](docs/production-center.zh-TW.md) includes examples and validation limits.

**Part planning** supports rectangular, round, cast, forged, precut and custom stock. For rectangular plates, start with 1.5 mm of stock per side, preview the grip and parallel dimensions, compare A/B machining routes, replay per-setup NC, estimate a batch, print setup sheets and compare repeat orders. Other stock types support hole operations only in the part planner. Virtual review only. [Factory guide in Traditional Chinese](docs/factory-workbench.zh-TW.md)

**P4–P6 process engineering** is available under **Part planning → Engineering demo**. Compare [fixture orientations](docs/factory-engineering.zh-TW.md) on MC-120, [check drawing dimensions](docs/factory-drawing.zh-TW.md), review [tool selection and pocket passes](docs/factory-machining.zh-TW.md), then [locate a clamp collision](docs/factory-twin.zh-TW.md). Trial paths cannot authorize machining.

**P7 machine preflight** · Open **Part planning → Preflight demo** to find a tool offset mismatch. Follow the [preflight guide](docs/factory-prove.zh-TW.md) to compare a [station snapshot](examples/factory-station.json), [toolpaths](docs/factory-prove-paths.zh-TW.md), [fixtures](docs/factory-prove-fixture.zh-TW.md) and [collision coverage](docs/factory-prove-collision.zh-TW.md). [Step scans and first-piece measurements](docs/factory-prove-floor.zh-TW.md) and [station records](docs/factory-prove-native.zh-TW.md) support review only. They cannot start or authorize machining.

**P8 recognition and safeguards** · Start with the [shop-floor review guide](docs/factory-watch.zh-TW.md) and [version 2 station example](examples/factory-watch.json). Check [feature recognition](docs/factory-recognition.zh-TW.md), [stock boundaries and rapid motion](docs/factory-rapid.zh-TW.md) and [improvement suggestions](docs/factory-improve.zh-TW.md) to identify operations that need review. These checks cannot control a machine.

**Whole-part CAM and revisions** · Pick a hole in the 3D **CAM editor** to edit it individually or apply a rule to its group. [Compare a revised part with saved methods](docs/factory-reuse.zh-TW.md), confirm the machining requirements to carry over and recalculate the [complex operations](docs/factory-complex.zh-TW.md). Each program is replayed again. Tool offsets, measurements and approvals stay with the original order. [P9 guide](docs/factory-auto.zh-TW.md) · [Full view in Chinese](docs/demos/factory/auto.png)

Save a machine, tool library, vise, parallels and clamps as the default for new parts. Confirm straight holes in one step and inspect cutter, shank and holder clearance in 3D. A collision on the second setup blocks the entire route. [Example of holder interference on side B](docs/demos/factory/collision.png)

## Shop floor rehearsal

Choose **Part planning → 3D shop floor demo** for a separate training order. Follow the clamping, work zero, tool and program checks, then see the flip direction and inspection points. This demonstration leaves the hold on the whole-part CAM example in place.

[![The 3D guide shows clamping, tools, inspection points, the flip to side B and the next measurements](docs/demos/floor-guide.gif)](docs/demos/floor-guide.en.png)

[Clamping](docs/demos/factory/guide.png) · [Tooling](docs/demos/factory/tooling.png) · [Flip direction](docs/demos/floor-guide.en.png) · [Inspection points](docs/demos/factory/measure.png) · [Setup sheets](docs/demos/factory/guide-sheets.html)

Paste the code from a setup sheet to fill the revision and program ID. Clearance warnings, missing checks or mismatches stop the rehearsal. The guide has no machine control.

## Quoting and scheduling

Open **Profit comparison demo** to compare [two setup strategies](docs/demos/factory/strategy.png). Check clearance and operation coverage before comparing machining time, tool changes, flips and estimated gross profit. Missing shop rates or selling prices limit what can be compared.

Open **Quote example** to try the P3-4 [batch estimate](docs/demos/factory/quote.png). Set a target gross margin. The planner uses starting stock mass, occupied machine time, tool wear, fixture allocation and outside costs to calculate a pre-tax unit price for the expected good quantity. Save recurring shop rates and download a [customer draft](docs/demos/factory/quote-draft.html) without the internal breakdown. Incomplete pricing or clearance checks put the quote on hold.

Choose **Actuals demo** for P3-6. [Compare machine time, tooling, yield and cost](docs/demos/factory/feedback.png) against the original estimates. In this example, approving the correction changes the suggested price from TWD 149 to TWD 169 for each of 100 delivered parts. Real jobs can use a timer, counters or a [read-only shop feed](docs/factory-observations.zh-TW.md). Each factor requires at least three comparable reviewed batches and explicit approval before reuse. Corrections leave toolpaths and the production lock intact.

Open **Machine monitor → Monitor demo** to replay [one simulated hour](docs/demos/factory/monitor.png) in P3-7. Read-only MTConnect and MES JSON feeds identify the machine, order and program, then track running time, downtime reasons, tool transitions, output and utilization. Register a dispatch under **Actuals** to save matching, complete MES results to local history. [Connection and data guide in Traditional Chinese](docs/factory-connections.zh-TW.md)

Open **Shop dashboard → Dashboard demo** to explore [six simulated CNCs](docs/demos/factory/fleet.png) in P3-8. Paste the MTConnect URLs into **First-time setup** and save the configuration beside the executable. Start background collection once. The collector keeps recording after the workbench closes. Each of 1–32 machines reconnects independently and replays retained stops and tool changes. Lost intervals are flagged. Review alarms, outages, long stops and dispatch conflicts on the dashboard or enable Windows desktop alerts. [Deployment guide in Traditional Chinese](docs/factory-fleet.zh-TW.md)

**P3-9 production scheduling** combines registered dispatches, quotes, verified batch history and observed CNC utilization. Open the [scheduling demo](docs/demos/factory/schedule.png) to compare machine availability, delivery dates, penalties and net incremental profit for regular and rush orders. When a delay is forecast, review the proposed sequence before saving locally. Scheduling does not send commands to machines or change MES dispatches. [Scheduling guide in Traditional Chinese](docs/factory-schedule.zh-TW.md)

**P3-10 shared resources** extends the schedule to material deliveries, tools, fixtures, operators, outsourced heat treatment and inspection. Open **Production schedule → Resource demo** for [a shortage and gap-filling example](docs/demos/factory/resources.png). Use **Shop resources** to import counts, review order requirements and set shared capacity. Saving enables automatic conflict checks and shop-wide rush order comparisons. [Resource guide in Traditional Chinese](docs/factory-resources.zh-TW.md)

**P3-11 through P3-18 factory operations** are available under **Factory operations → Operations demo**. [Review today's priorities](docs/factory-business.zh-TW.md) for purchases, late supplies, tool life, maintenance, quality and customer margins. [Compare overtime, machine changes, outsourcing and split batches](docs/factory-alternatives.zh-TW.md) before committing to delivery. Purchase drafts and schedule comparisons leave orders and dispatches unchanged.

## Automatic machining

Position the workpiece, select **Automatic machining** and choose the setup and tool mode. The sloped plate preview shows Z-level roughing, projection and small-tool projection. Select each operation to inspect the cutter, allowance and toolpath before choosing **Apply 3 operations**.

![Automatic machining preview with Z-level passes, three operations and zigzag transition options](docs/demos/automatic-en.png)

Choose one tool for the entire sequence or use multiple tools. Add corner cleanup or small-tool Z-level passes where needed. Finishing can follow equidistant surface passes. Zigzag transitions can retract or stay down. The default plan covers reachable top surfaces. Add holes, pockets, sidewalls and undercut candidates or choose Selected features only. Review tools, orientations and whole-part checks before applying. [Automatic planning and five-axis access](docs/automatic-features.zh-TW.md)

The design documents linked below are in Traditional Chinese.

## CAM with an AI agent

The native engine's MCP server (`open-jcam mcp`) provides 54 tools. An agent can first ask which machining methods are supported, get cutting-data recommendations for a material grade and tool diameter, then pass the workpiece's machine, tools and operation settings to the machining tools. Every step returns structured results, so you can follow up with "Which operation takes the longest?" or ask it which operation a line in the NC readback report belongs to.

**Try both channels.** Attach the [turning and milling example](examples/xyzc-dual-turn-mill.part.json) and ask the agent to run `inspect_part`, compare simultaneous and serial motion times, then list the issues and unchecked components. The example takes **74.04 s** in parallel and **102.16 s** in sequence, with **22.90 s** of concurrent feed in the simulation.

**Try an arc workpiece.** After connecting the MCP server, attach the [arc example project](examples/arc.part.json) to the agent and enter the following request.

> Use open-jcam to process the attached workpiece. Plan the toolpath and run the simulation, then list the cutting time, the total programmed motion time, and which machine action times are still missing. Finally generate G-code, send it back to Open-JCAM for verification, and tell me which command was used for the arcs.

The agent can call `plan_toolpath`, `simulate`, `estimate_machining_time`, `postprocess` and `verify_nc` in turn. With the example's original settings, cutting takes about **28.27 s**, programmed motion including entry, retract and positioning totals **41.95 s**, and the arcs are output as `G3`. Tool change, spindle start and spindle stop times are not configured, so the full cycle time remains incomplete.

On Windows, double-click `INSTALL_HERMES_MCP.cmd` to connect Hermes. Other stdio MCP clients connect to `open-jcam mcp` directly. [Hermes installation](#install-the-hermes-agent-mcp-on-windows) · [General connection settings and tool list](#native-engine-cli-and-mcp)

## Machining capabilities

| Workspace | What you can do | Methods covered by virtual tests |
| --- | --- | --- |
| [A Mill](#mill-mode) | Choose 3-axis milling, or 4- and 5-axis milling with indexed or simultaneous motion. Lay out holes on stock, sketch paths or plan surface toolpaths on CAD faces. | 62 offline methods plus native adaptive roughing and ball-end surface finishing. |
| [B Lathe](#lathe-mode) | Set up XZ bar stock and grip, edit OD and bore profiles, and replay NC to check removal. | 8 turning methods covering facing, OD and ID turning, grooving, parting and threading. |
| [C Mill-turn](#mill-turn-mode) | Combine turning, live tools, C-axis indexing and interpolation. Locate NC blocks by operation and simulate paired channels. | 14 on XZC and 16 on XYZC. XYZC adds face pockets and radial flats. |

Some methods appear in multiple rows. See the [six method families](#six-method-families). The [December 19, 2026 test results](docs/test-reports/2026-12-19-final/methods.csv) predate the two new sketch methods.

For product goals, the user's machining intent and each verifiable test piece, see the [requirements traceability table](docs/requirements.zh-TW.md) and the [software design description](docs/SDD.zh-TW.md).

The "Language" menu at the top right switches between Traditional Chinese and English. The first launch uses Traditional Chinese. To add a translation or build offline, see the [interface language notes](docs/i18n.zh-TW.md).

## Product direction: Rust native engine only

As of 2026-12-04, feature development of the Python edition has stopped, and the product ships only the Rust native engine `open-jcam`; since 2026-12-05 the repository has no Python runtime dependency (SDD §12 G4), and the old Python package, CLI/MCP, tests and scripts are archived in `legacy/`. Previously two cores, Python and Rust, ran in parallel, so every feature was written and verified twice. With Open CASCADE linked statically into the native engine, STEP/IGES import, exact stock removal, native face sampling and CAD revision comparison no longer need Python or FreeCAD.

| Area | Now | Next |
|---|---|---|
| Computing core | Planning, simulation, post-processing, NC readback, kinematics, large meshes and B-rep all run in the native engine | New features are implemented in Rust only |
| CLI and MCP | `open-jcam` and `open-jcam mcp` provide every command and 54 tools. See `acceptance/golden/contract/mcp-tools.json` | — |
| Local workbench | Native host `open-jcam serve`; `START_UI.cmd` starts the native executable directly | — |
| CAD kernel | `--features occt` links Open CASCADE 7.8.1, the only CAD kernel | — |
| Machining recipes | `rust/recipes/*.recipe` (a Python-syntax subset) compiled by `build.rs` at build time | — |
| Release | A version tag packs the executable with Open CASCADE for Windows, Linux and macOS with licenses, SHA256SUMS, a Sigstore signature and build provenance; `open-jcam migrate` upgrades projects saved in an earlier format | Operating-system code signing (Authenticode, Apple notarization) needs certificates |
| Acceptance | `cargo test` (Rust integration tests and the language-neutral files in `acceptance/`) and Node Playwright browser tests, all against the native executable | The old Python tests and browser tests are archived in `legacy/` |
| Real machines and controllers | All five dialects are read back by an independent interpreter (A12); `open-jcam commission` checks a machine's commissioning record and stores the measured profile and tool offsets | Get the first real machine's data (X03), then align the work zero, dry run and test cut |

The criterion for "industrially usable" and the ten gates (native workbench host, acceptance port, signed releases, Python removal, method coverage, real machines and controllers, full-machine collision, revision and tool traceability, performance budgets, parser robustness) are in [SDD section 12](docs/SDD.zh-TW.md#12工業化目標與路線). Until a machine and controller combination has passed real-machine measurement, dry runs and test cuts, the compatibility table marks it as virtually verified only.

**Software verification** — The [December 19, 2026 regression report](docs/test-reports/2026-12-19-final/README.md) identifies the Windows working tree tested across all three modes. All 2,227 desktop acceptance cases and 72 browser scripts passed, including an independent rerun after a browser stalled. The report also traces aborted requests during STEP import, planning and NC export. See the [test archive](docs/test-reports/README.md) for earlier runs.

Physical commissioning still requires axis directions and travel, measured rotary centers, machine and fixture geometry, tool offsets, OEM M codes and I/O, work zero alignment, dry runs and test cuts. The [v0.10 acceptance table](docs/SDD.zh-TW.md#v010-軟體驗收) lists the software checks.

## Download a release

Check [GitHub Releases](https://github.com/isaacjackyang/Open-JCAM/releases) for published builds. If an archive is unavailable, [download the offline workbench](dist/Open-JCAM-Setup.html) to try the built-in examples, or [build from source](#rebuild-and-verify) for STEP, IGES and large STL imports.

Each platform archive includes the `open-jcam` executable linked with Open CASCADE, the offline workbench, a launcher, examples, `schemas/`, the license, third-party notices and a `manifest.json` listing each file’s SHA-256 digest. No Python, FreeCAD or network is needed at runtime.

| Archive | Platform |
|---|---|
| `open-jcam-<version>-windows-x64.zip` | Windows 10 or later, x64, Visual C++ runtime included |
| `open-jcam-<version>-linux-x64.tar.gz` | Linux x64, glibc 2.39 or later (Ubuntu 24.04, Debian 13, Fedora 40) |
| `open-jcam-<version>-macos-arm64.tar.gz` | macOS on Apple silicon |

After unpacking, double-click `START_UI.cmd` on Windows or run `./start-ui.sh` on Linux and macOS; `open-jcam mcp` starts the MCP server. Check a download with `sha256sum -c SHA256SUMS --ignore-missing`; `SHA256SUMS.sigstore.json` is a Sigstore signature made with the release workflow's identity (`cosign verify-blob`), and each archive has GitHub build provenance (`gh attestation verify <file> --repo isaacjackyang/Open-JCAM`). The full commands are in each release's notes. The executables are not yet signed with an operating-system certificate: Windows SmartScreen may ask for confirmation, and on macOS run `xattr -dr com.apple.quarantine open-jcam-*` after unpacking.

Development pushes, pull requests and nightly robustness tests run on Windows only. Releases check Windows, Linux and macOS and enforce the Linux performance budgets. To run those checks without publishing, select `all_platforms` when starting [Verify Open-JCAM](https://github.com/isaacjackyang/Open-JCAM/actions/workflows/verify.yml) manually.

The release workflow runs when a `v<version>` tag is pushed ([release.yml](.github/workflows/release.yml)). It reruns the whole verification, unpacks each archive on a fresh runner and, using only its files, with no network (Linux) and Python shadowed, completes the M1 machining chain (stock, straight slot, 3-axis path, material removal against the analytic 536.55 mm³, post-processing, NC readback, STEP import, MCP and the workbench host), then runs the workbench STEP flow in Chromium. It then creates a draft release, downloads the three archives from the release page, checks them again, and publishes only when all pass.

### Migrating older projects

`open-jcam migrate <project.json>` brings a part, project or method file saved by an earlier release to the current format and prints the changes with the new document; `--out <new file>` saves it elsewhere, never over the original. Files from a newer release are refused rather than read with fields this engine does not know. Every format version bump adds its step to `rust/src/migrate.rs` and old documents to `acceptance/migrations/`; `cargo test --test migrate` checks that every command prints the same bytes for the migrated and the original document.

## Start the workbench from source (Windows)

Double-click `START_UI.cmd` in the project folder. It looks for `open-jcam.exe` next to it, in `bin\` or in `rust\target\release\` and opens the workbench in your default browser with `open-jcam serve`; keep the Command Prompt window open while you work. From source, first build the executable with Open CASCADE linked in using `cargo build --release --features occt --manifest-path rust/Cargo.toml` (see "Linked Open CASCADE"). Without a native executable it opens the offline HTML directly and suggests downloading a release or building one.

In a Git clone, double-click `UPDATE.cmd` to update from the tracking branch of the current branch, then run `START_UI.cmd` again. If the local and remote branches have diverged, the window keeps the Git messages for you to read.

### Install the Hermes Agent MCP on Windows

First confirm that `hermes --version` runs in the terminal where you normally start Hermes, then double-click `INSTALL_HERMES_MCP.cmd` in the project root (or an unpacked release folder). The installer prefers the Windows build of Hermes: it finds `open-jcam.exe` and creates a hard link named `open-jcam-mcp.exe` in the same folder (a copy on another volume). Run under that name, the native engine is the MCP server. It then registers the stdio server with `hermes mcp add open-jcam` and tests the connection with `hermes mcp test open-jcam`. Choose the tools as Hermes prompts; when reinstalling, Hermes may ask whether to update the existing registration of the same name. Afterwards, open a new Hermes conversation and type "Use open-jcam's list_capabilities to list the machining capabilities." No Python is needed.

WSL is only needed when Hermes is installed inside WSL2. If no Windows build is found, the installer tries the default WSL distribution. You can also run `INSTALL_HERMES_MCP.cmd --wsl Ubuntu` from a Windows Command Prompt to name an installed distribution. Then the Linux-side Hermes runs `scripts/install-hermes-mcp.sh`, which registers an `open-jcam-mcp` symbolic link to the Linux executable (an unpacked Linux release, or `rust/target/release/open-jcam` built inside WSL); Linux and macOS can run that script directly. [Hermes MCP documentation](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp)

## Workpiece projects in the CAD workspace

Select **New workpiece project** to create one project per workpiece. Choose a virtual machine or saved machine profile, then a built-in library or a named `.tools.json` file. The project stores the axis configuration, travel limits, post, tool stations, tools and holder dimensions.

1. **Settings** — Check the setup and stock. Start from a block or bar and save the project even before adding operations.
2. **Tool** — Check tool numbers, dimensions and holders. Export the tool library to reuse it in other projects.
3. **Operation** — On the desktop workbench, choose **Open STEP / IGES / STL file** and select faces or edges. Use **Add by method** for parametric operations. Select operations in the feature tree to change their order or cutting conditions.
4. **Simulate** — Open **Digital twin** to inspect tool positions from NC readback, removal by pass and interference. Mill-turn projects also show a stock section.
5. **Output** — Review the post settings, then select **Verify and export part NC**. Use **Save workpiece project** to keep an editable `.part.json` file and **Open workpiece project** to resume work later.

In the CAD view, expand "Recognize holes and pockets" on the right and click "Recognize holes and pockets". From setup +Z it finds round holes with axes parallel to Z (through, blind and counterbored), closed pockets and open steps below Z0, and the islands inside them. Holes of the same diameter and depth share one drilling operation, and counterbores add a counterbore operation. Pockets and steps become polygon pockets with the largest flat end mill the planner can fit. Review the items and click "Create checked operations"; the workbench plans every toolpath before adding them to the project. Holes whose opening is at Z0 are bound to their native circular edges.

In the CAD view, check "Measure", then click a face or edge on the model or choose from the "Measure A/B" lists. One item shows the edge length, circle diameter and center, or face area and plane normal. Two items also show the point or center distance, angle, distance between parallel faces, point-to-plane distance and minimum distance. Coordinates are in the current setup's work frame. Workpiece project edits can be undone and redone with "Undo" and "Redo", or with Ctrl+Z and Ctrl+Y (Ctrl+Shift+Z) outside text fields. Opening or creating a workpiece project clears the edit history.

### Local workpiece revisions

In a workbench opened from `START_UI.cmd`, click "Local workpiece revisions". Enter a workpiece ID and use revision number 0 for the first save. Later saves use the revision you loaded as the base, and you can also open a specific historical revision. If another workbench or tool saves in the meantime, a stale base gets a conflict message.

The local workbench, the CLI's `project-revision` command and the MCP tool `project_revision` share `OPEN_JCAM_DATA_DIR/projects`. With the default settings the data lives in `.open-jcam/projects` under your home directory. Writing requires a file system with hard-link support, such as NTFS or ext4. Save a full workpiece JSON with `{"project_id":"shaft","expected_revision":0,"project":…}`. Passing only `project_id` reads the latest snapshot; add `revision_number` to read a historical revision.

### Carry rest stock across setups

In the CAD machining feature tree, choose "Rest roughing from previous height grid" or "Planar rest machining", then pick the rest-stock source operation and the target setup. Choose "Reuse aligned height grid" or "Reproject height grid into setup". When reprojecting you can set a different cell size, translation and rotation. If the setup changes the Z direction and the source operation did not record a bottom, enter the stock bottom Z in the source setup's coordinates. The target setup's XY origin must place the transformed stock in the first quadrant, and its Z0 must reach the top of the transformed stock.

Reprojection maps each material column of the original height grid into the new setup and keeps, for each cell, the highest point where material may exist. Coarse cells and tilt can make this conservative upper bound keep extra material. The CLI and MCP can set `stock_from` and `stock_transfer` on the downstream operation. An empty object works for reprojection with parallel Z or to inherit a known bottom; `stock_transfer.source_bottom_mm` sets the source bottom. Each direction allows at most 48 cells. [Acceptance and scope](docs/SDD.zh-TW.md)

### Play virtual rotary tables and mill-turn twins from NC

Open the CAD "Digital twin" for a virtual XYZ, XYZA or XYZAC milling workpiece. You can read back the current workpiece's NC, or load NC generated from the same workpiece. The view shows the read-back axis values, line numbers and G93/G94 command times, and drives the virtual table and tool. You can pick a pass, change speed, step, or jump straight to the result of that pass. Voxel stock removal for flat, bull-nose, ball and axial drills starts from the stock block or the CAD bounding box, and the view labels the sampling cell size. The workbench also keeps the planning view so you can inspect blocked operations.

`open-jcam replay-nc examples/indexed-side.part.json` reads back the automatically generated NC; add `--nc path/to/part.ngc` to load an existing program. Replay supports linear motion and XY arcs for the LinuxCNC, FANUC, Mitsubishi and Siemens virtual templates. Original GRBL supports a single-tool three-axis subset. The LinuxCNC test pieces are also checked with an independent interpreter. Acceptance against measured machine timing and OEM settings is described in the SDD. [Acceptance and to-do](docs/SDD.zh-TW.md#2026-12-02-進度與待辦)

A virtual LinuxCNC XYZC machine can use the same tab. The sleeve example shows turning and live-tool operations and the controlled C angle, and each pass's details lead to the lines with tool changes, spindle commands, M66 and other actions. Synchronized threading uses G33, and mill templates that support the cycle also replay G33.1 plunges and returns. The 3D mill-turn view and Z section show the remaining stock as the tool moves. You can change speed, play pass by pass, step one position at a time, go back or jump to a single pass's result, and cut surfaces are colored by machining method. The synchronization details show signed revolutions derived from S, K and M3/M4.

Run `open-jcam replay-nc examples/reclamp-thread.part.json` to see turning, live tooling, a flip and G33 stock removal. The MCP tool is `replay_rotary_nc`. For XYZC, `chuck_replay` stores the stock in `initial_rows` and the cut intervals for each NC position in `events`. After NC readback succeeds, axis values can still be replayed when the stock is missing or the per-segment computation exceeds its budget.

### Replay outside G-code and re-run the cutting simulation

Three-, four- and five-axis programs from an outside CAM system or edited by hand can be loaded in the "Digital twin" with "Load outside G-code" (.ngc, .nc, .mpf, .spf, .tap, .gcode, .cnc, .eia and others). A workpiece without planned toolpaths replays the program directly; a workpiece with toolpaths first compares it with a strict read-back, and offers "Replay as outside G-code" when they differ. A general interpreter executes the program block by block on the project's machine, setups (G54–G59) and tools (by pocket number): units, absolute/incremental, G17/G18/G19 arcs, drilling cycles, tool length compensation, inverse-time feed and TCP all follow the program's modal state. The replay then uses the same view to play the motion, check full-machine collisions and overtravel and re-run the voxel stock removal, and compares gouges and rest material when CAD is present. "G-code check" lists, by NC line, rapids into stock, cutting with the spindle stopped, and feeds or speeds over the machine's limits; clicking one jumps there. Replay supports G17 cutter compensation, numeric variables, expressions, WHILE, in-file M98/M99 calls and virtual A/C indexing with G68.2 or the OPEN_JCAM subset of CYCLE800. Unsupported motion stops with a line number. Unknown M codes appear in the warning list. [Supported syntax and examples](docs/external-nc.zh-TW.md) Times are estimated from the commanded feeds and rapid rates without acceleration.

From the command line use `open-jcam replay-gcode examples/arc.part.json --nc path/to/program.nc`; the MCP tool is `replay_gcode` (it accepts `nc_asset_sha256`, `dialect` and a starting `setup` and `tool`; by default it returns only the checks, and `include_trace` adds the per-sample motion). [Specification and acceptance](docs/SDD.zh-TW.md#v010-軟體驗收)

### Mill mode

1. Select **A Mill 3–5 axes** and **New workpiece project**. Choose a 3-axis mill or an indexed or simultaneous 4- or 5-axis mill. To start without CAD, leave the geometry empty and select **Create and switch workpiece**.
2. In **Operation**, click the stock or type XY coordinates to place holes. Choose drilling, peck drilling, chip breaking, face milling or slotting. The default block measures 60 × 30 × 10 mm, with minimum XY at (−10, −15) and the top at Z0 in the first operation's setup. Select **Create milling draft**, then **Compute toolpath**. Use **Add by method** for other setups and rotary operations.
3. In **Digital twin**, select **Mill overview** to check the table, tool tip and material removal. Illustrative components help with orientation. Interference checks use the configured geometry. The built-in 3+2 side milling demo leaves 1 mm of stock on the positive Y side.
4. Check the post and offsets, then select **Verify and export part NC**. The engine checks travel and interference at the read-back coordinates. GRBL requires a single tool on XYZ. FANUC RTCP requires measured gauge lengths. Virtual controller checks still require separate machine acceptance.

**Four-hole mounting plate** — Start with a new XYZ project. In **Settings**, set the block to 120 × 60 × 10 mm with minimum XY at (−60, −30) and the top at Z0. Return to **Operation** and choose **Drilling** with T4 (Ø3 mm) and a depth of 5 mm. Add (−45, −20), (45, −20), (45, 20) and (−45, 20) in order. Check the numbered holes before creating the draft.

[![Mill workspace with four numbered holes, XY coordinates, T4 drill and depth of cut](docs/demos/mill-workpiece-en.png)](docs/demos/mill-workpiece-en.png)

Small holes show dark numbers above them, as pictured here. When there’s room inside a hole, [its number appears in white at the center](docs/demos/mill-hole-numbers-en.png).

The offline page supports parallel steep/shallow zoning. Start the local workbench with `START_UI.cmd` for native five-axis surfaces, 3D adaptive roughing and constant-Z zoning.

### Lathe mode

#### B Lathe workpiece projects (.part.json)

1. Choose **B Lathe → New workpiece project → Create and switch workpiece** or use **Open workpiece project** to load the [XZ sleeve](examples/xz-sleeve.part.json).
2. In **Operation**, choose OD turning or boring. Click a point in the section to locate its dimensions below. Enter the diameter and the depth measured from the face toward negative Z. For a new profile, choose **Add profile operation**. To revise an existing one, select its ID under **Profile source** and choose **Update operation**.
3. To match the screenshot, open the sleeve, select OD, set **Grip length** to 8 mm and update the operation. The Ø28 × 40 mm bar now has 32 mm exposed. The deepest profile point is at 20 mm.
4. In **Simulate**, drag **Simulation position** or choose **Jump to finish** to inspect remaining stock. The slow spindle animation illustrates rotation without tracking actual spindle phase. Use **Save workpiece project** to keep the `.part.json` file.

[![XZ sleeve in B Lathe with four OD profile points, 32 mm exposed and 8 mm gripped](docs/demos/lathe-workpiece-en.png)](docs/demos/lathe-workpiece-en.png)

#### Dedicated lathe jobs (.lathe.json)

Open **Resources and tools** and choose **Lathe** under **Advanced tools**. Select **Load the stepped shaft example** to reproduce the animation. You can also open the [stepped shaft job](examples/lathe-shaft.lathe.json) via **Open model or project**. This page uses diameter programming with Z0 at the finished face. Select **XZ section** for chuck jaws, the target profile, the insert and markers for interference, overcut and remaining stock. Select **Solid cutting** to return to live 3D stock removal.

- **Edit the job** — Use the tabs on the right to edit facing, OD and ID roughing and finishing, grooving, parting, threading and drilling. Adjust inserts, holders, overhang, stock and jaws, then select **Compute toolpath and simulation**.
- **Build from model** — For STL, specify the unit in the page. For STEP or IGES, start the desktop workbench. The engine finds the spindle axis and front face, then extracts the OD and bore profiles. Undercuts, face grooves and non-revolved features trigger a warning or rejection.
- **NC output** — Choose LinuxCNC or FANUC 0i-TF. After opening or editing a program, use **Read back and re-simulate** to compare toolpaths, inspect stock removal and locate mismatched lines.
- **Save and reopen** — **Save lathe job** downloads a `.lathe.json` file. Select **Open lathe job** on this page to resume.

![Finishing the stepped shaft at step 81 with T2, with cycle time, removed volume, overcut and remaining stock below](docs/demos/turning-panel-en.png)

From the command line, `open-jcam import-lathe examples/lathe-shaft.step --out shaft.lathe.json` builds a job, `open-jcam plan`/`simulate`/`post` compute it and `open-jcam verify` reads a program back (input `{"project": …, "nc": "…"}`). The MCP tools are `import_lathe` and `lathe_schema`, plus the existing `plan_toolpath`, `simulate`, `postprocess` and `verify_nc`. You can model stationary tailstock and sub-spindle envelopes. The virtual FANUC post supports a subset of G71/G70 for linear OD profiles and G76 for external threads. Tailstock motion and spindle transfer remain outside the model. Use mill-turn for live tools. [Specification and acceptance](docs/SDD.zh-TW.md#車床模式)

### Mill-turn mode

1. Create a workpiece under **C Mill-turn** or open the [XZC sleeve](examples/xzc-sleeve.part.json) or [XYZC sleeve](examples/sleeve.part.json). Enter the outside diameter, bore, length and grip under **Round stock and setup**. Return to **Operation** to check the exposed length, work offset and post.
2. Use **Automatic mill-turn** to add OD turning, face holes and radial holes together. Choose a hole group and click the first hole on the diagram or enter its C angle. Viewed from +Z, positive C runs clockwise on the diagram. Holes are spaced evenly in that direction. Adjust the first angle if the pattern exceeds travel. Older projects default to C0.
3. Select **Plan and verify** to review stock removal per operation, then **Add and simulate**. Choose **Mill-turn overview** to inspect the chuck, stations and live tools. Expand **Removal by pass** and select a row to jump to its last cut. Collision coverage depends on the configured machine bodies and pairs.
4. In **Output**, select **Inspect mill-turn program**. Click an operation to highlight its program block. After an edit, select **Verify mill-turn program**. **Download verified program** becomes available when the check passes.

**Check the first hole in the NC program** — This XYZC example uses Ø28 × 40 mm stock with 32 mm exposed. Each group has four holes spaced 90° apart. The face pattern starts at C15° and the radial pattern at C30°. In the 300-line virtual LinuxCNC program shown here, selecting OP2 highlights lines 28–163. Line 48 contains the first C15° position. Line numbers depend on the project and post. Click either screenshot to enlarge it.

| Set the first angle for each group | Locate the face drilling block for OP2 |
| :---: | :---: |
| [![Face and radial hole layouts with results for three operations](docs/demos/mill-turn-holes-en.png)](docs/demos/mill-turn-holes-en.png) | [![Verified mill-turn program with the OP2 block and line numbers highlighted](docs/demos/mill-turn-nc-en.png)](docs/demos/mill-turn-nc-en.png) |

Single-channel programs use the virtual LinuxCNC, FANUC, Mitsubishi or Siemens post. [Dual channels](#dual-channels) can export a joint replay or two virtual channel files with synchronization checks. Neither output has been commissioned on a physical machine.

Under **Resources and tools**, choose **Mill-turn handoff** in the **Advanced tools** group to check a separate sequence of spindle, turret, C-axis and live-tool events. Before reopening a `.sequence.json` file, load the complete setup with matching machine, tools and M codes.

### Save and reuse 3D rest stock

Virtual XYZA/XYZAC can compute voxel stock removal in the "Digital twin" starting from an explicit stock block or the CAD bounding box. For XYZ, first set a simulation stock with thickness. After reading back the NC, move to the position you want to hand over and click "Export current 3D stock" to save a `.stock.json`. Open the same tab on the follow-up milling workpiece and click "Import 3D stock" to continue simulating with the next NC. The stock cells stay in the original material coordinates, and the target setup may rotate or flip the part. If the stock file came from CAD, the target workpiece must use the same CAD version and model placement. Imported stock is saved with the workpiece project, and "Restore original blank" switches back.

The CLI and MCP return `milling_replay.initial`, `events` and `remaining` in the same format. The CLI uses `replay-nc` and the MCP tool is `replay_rotary_nc`. Put `remaining` into the next workpiece's `milling_stock` to continue removal. Holes and cavities are kept at the voxel resolution.

In the "Stock from previous tool" panel of "Rest roughing from previous height grid" or "Planar rest machining", set "Rest machining stock source" to "Earlier toolpaths in this project" or "Imported 3D stock". The earlier-toolpath mode computes the actual removal of earlier NC from the simulation stock, the CAD bounding box or an imported starting stock. Recomputing the rest pass follows the current operation order and trims the air moves of fixed-axis flat-end cuts using the target height grid and allowance. "Five-axis ball finishing of native surfaces" can use the same stock sources. The system can skip entire air passes and also skip confirmed air sections within a pass. Retract and rejoin checks against the original CAD, rest stock, fixtures and machine travel must pass. Deep cavities and undercuts reuse the toolpaths native finishing can produce and verifiable axial exits. [Rest settings](docs/machining-methods.zh-TW.md#依三維剩料裁切清角刀路)

### Compare MTConnect telemetry

Open the "Digital twin" in the CAD workspace, read back the NC, then expand "MTConnect telemetry". You can load `Position/ACTUAL` observations from MTConnectStreams XML, or enter an MTConnect `/current` URL that the browser may read cross-origin and click "Connect in read-only mode" to fetch a position snapshot every second. For cross-origin access, allow the workbench origin in the MTConnect agent's CORS settings.

You can try it with the arc workpiece and the bundled telemetry file. Choose `virtual-mill`, map X, Y and Z to `x-act`, `y-act` and `z-act`, set the multipliers to −1, 1 and 25.4 and the offsets to 0, −4 and 0. Enter `2026-12-02T08:00:00Z` as the start time; the first position shows the derived tool tip (2.000, 0.000, 38.100) mm. Change the start time to `2026-12-02T08:00:00.600Z` to see the X signal become unavailable. [Arc workpiece](examples/arc.part.json) · [Telemetry example](examples/arc.mtconnect.xml)

Each position aligns the NC command time with the telemetry time and shows the commanded value, measured value and deviation separately. When data is stale, missing, delayed or unavailable, the item keeps its status and omits the value. The saved JSON includes the observations, source and acquisition time, axis mapping, offsets and alignment settings, so you can compare again after reopening. The workbench's cutting results still come from simulation. One-second snapshots are meant for observation and checking; on-site coordinates and cycle times still need verification on the machine.

For synchronized cutting you can also enter a "Continuous spindle angle data ID". The source can be `Position/ACTUAL` or `Angle/ACTUAL` from the XML, converted to degrees with a multiplier. When a G33 or G33.1 synchronized block is selected, the program and encoder signed angular travel are compared between the aligned start and end times. Both ends need usable observations. Relative angular travel comparison is supported; the machine's spindle index zero, controller timing and PLC waits still need on-site verification.

## Multiple objects and automatic fixture avoidance

In the workpiece's CAD workspace, click **Scene objects and fixtures**. You can add several STEP, IGES, STL or `.cad.json` files at once, select a part in the view or the list, mark it as a "Fixture" or a "Reference part", and give an XYZ offset. Newly added objects default to fixtures. If the original assembly already shares a coordinate system, keep the offset at 0. If the main model is a multi-solid STEP/IGES, select the solid to machine in the local workbench and click "Use as workpiece and convert remaining solids to fixtures". The workbench saves a separate STEP of the machined solid for face selection and exact stock removal.

Use "Move workpiece" or "Rotate workpiece" in the workpiece window to position the main model. In the scene you can also select a fixture or reference part and enter an XYZ displacement, or align a base point to a target point on another part. After choosing a rotation center you can rotate about the model's X, Y or Z axis. [Positioning and snapping](docs/workbench-ui.zh-TW.md#移動旋轉與鎖點)

- **Lift over automatically** retracts before entering a fixture's protected zone and plunges again at a machinable position after passing the fixture.
- **Detour first** tries to go around the side of the fixture at the safe height of the specified stock block. The route must stay within axis travel and avoid other fixtures; if no side route works, it falls back to lifting.
- **Preview fixture avoidance path** shows each operation's yellow avoidance segments and the number of shadowed cutting segments. Shadowed areas keep their material, and another operation can clear them after the fixture is moved. Pass-by-pass simulation, machining time, part NC and readback all share the recomputed toolpath.

Fixture shapes use conservative bounding boxes, plus the CAD chord tolerance, the envelope of the tool and both holder sections, and the fixture safety clearance (2 mm by default). Fixed XYZ operations can lift or detour; XY arcs near fixtures are output as G1 at the method's chord tolerance and then checked.

Virtual XYZA/XYZAC checks fixtures that move with the table along the actual XYZAC interpolation. On a collision it first lifts along machine +Z, then rejoins from a position confirmed to be above the stock. Specify the stock block bounds or import 3D stock so the retract height can be computed. The avoidance safe plane defaults to setup Z plus 5 mm and is raised further for rotating fixtures and stock. Blocked feed segments are listed in the twin replay.

Four- and five-axis rotary-table flat or ball operations can enable "Keep cuts with verified rejoins" under "Scene objects and fixtures". In blocked passes the planner looks for continuous collision-free original feed segments and only rejoins them when the tool assembly can safely enter and leave from above the stock. Clearance can be verified with an explicit stock block or imported 3D stock. The preview and twin show the number of rejoined and left-material segments.

Virtual XYZC treats scene fixtures as rotating with the chuck and workpiece. Live-tool positioning and C-axis simultaneous moves are checked by sweeping at the programmed angles; turning and synchronized threading check the full-revolution envelope of chuck fixtures. When an indexing move is blocked, the planner first tries machine +X or +Z according to the setup's retract direction; automatic rejoin needs a cylindrical stock. Live tooling can skip unreachable local cuts and marks them in the replay. Turning or synchronized cutting stops planning when blocked.

In the machine profile's component JSON you can set `fixture_clearance_bodies` to list the component IDs that should be swept against scene fixtures, for example `["turret"]`. The preview and twin show the number of avoidance and left-material segments. A collision at park, exceeded travel, an unsafe rejoin or fully blocked cutting all stop planning. [Avoidance acceptance](acceptance/recorded/test_fixture_routing.json)

## CAD surface accuracy and exact stock removal

Run `START_UI.cmd` or `open-jcam serve` to open the local workbench. Drag an STL into the CAD workspace or import it into a workpiece project with "Open STEP / IGES / STL file": smooth regions (adjacent triangles within 30°) become selectable faces, and open boundaries and ridges become selectable edges. The topology of small STL files is computed by the native engine (in the offline HTML, by the same code compiled to WebAssembly); large STL files always go to the native engine. STEP (.step, .stp) and IGES (.igs, .iges) can be dragged into "STEP / IGES model" to create operations directly from faces or edges, including equidistant, radial or spiral surface machining. The original CAD bytes are saved with newly imported parts for rebuilding and exact solid comparison.

**Safe plane and Z range**　Fixed-axis milling operations that support "Limit machining region" can set `safe_plane_mm` (all linking moves use this height) and `z_range` (`top_mm`, `bottom_mm`, and `bottom_mode` of `trim` or `clamp` to flatten at the lower limit), in setup coordinates. The engine trims cuts outside the range, drops plunges that no longer cut anything, and reconnects through the safe plane; a safe plane below the machining height is rejected. The workbench sets these in the feature tree's toolpath editor and draws the planes in the 3D view.

**Computation progress**　The engine reports stages while planning a part: per operation (operation i of n), assembling the machine trace, and checking fixture shadowing. Add `--progress` to the CLI or set `AXISCAM_PROGRESS=1` to print `{"progress":{"stage":…,"done":…,"total":…}}` line by line on stderr; the workbench's WebAssembly shows the same stages in its progress bar through the `env.progress` import.

"Surface tessellation chord tolerance" is in millimetres, from 0.001 to 1000 mm. The default 0.05 mm is fine for a general preview; to check finishing detail, reduce it to suit the drawing tolerance and recompute. "Retessellate with chord tolerance" rebuilds from the original STEP/IGES. Retessellating the same source file can keep the topology IDs. STL is already a triangle mesh; to improve its original chord error, re-export from CAD. Toolpath chord tolerance, stepover, position spacing and scallop height are set per method.

After importing a new version, click "Update part model to this version" in the CAD workspace. The workbench overlays faces and edges using the original STEP/IGES position, orientation and full geometry, and keeps operation selections and machining regions that have exactly one match. STL is matched by actual size and identical triangles and edge points. Operations with references that need reselecting can still be saved and reopened, but must be reselected before verification and NC output. If 3D stock exclusive to the old version was imported, you can use the original blank or import new stock. [CAD revision workflow](docs/workbench-ui.zh-TW.md#更新-cad-版本)

Without a model, click "New part without model" under "Part project" to start from a 60 × 30 × 10 mm virtual block and an editable straight-slot operation. Under the simulation stock settings, enter length, width, height, minimum X/Y and top Z, then click "Apply virtual stock" to run the selected mode. The block position uses setup coordinates; both simulation modes share these settings, and they are saved with the part project.

For a milling project, choose **Simulate → Stock removal and corner check**. Set **Cutting simulation mode** to **Exact · solid Boolean removal** and select **Pass-by-pass stock and rest inspection**. During pass-by-pass playback, local Open CASCADE computes the solid removal at the current tool position, and the finished view shows the stock, rest material outside the finished part and missing material on the finished part. This mode subtracts finite-flute-length tool sweeps from the block. It supports fixed-XYZ flat, bull-nose, ball and axial drills, and flat or bull-nose XY arcs. Bull-nose lines, ramps, plunges and arcs are subtracted as exact torus sweeps. An error is reported for an arc whose path radius nearly equals the cutter radius and for a move the kernel cannot cut; use voxel or height-grid replay for those. Every Boolean is checked against a set of points inside the stock: a point no cutter reaches must still be material, otherwise the cut is retried and no wrong volume is reported. When a sweep starts tangent to or on an earlier cut, it is first grown by less than 0.1 µm, and only then cut with a fuzzy Boolean of at most 0.1 µm; the growth and the fuzzy value are reported as `tangency_offset_mm` and `boolean_fuzzy_mm`. [Bull-nose exact solids](docs/SDD.zh-TW.md#圓鼻刀) Virtual 3+1 and 3+2 indexed machining transforms fixed-orientation tool sweeps back into the first operation's setup coordinates; all operations share the same stock, and cut faces are colored by machining method. The stock source follows the simulation stock settings or the CAD bounding box. In solid mode the display chord tolerance is only for drawing, and the grid size does not affect volume computation. Material cut during positioning moves is also counted as removal, and the number of contact segments is reported.

Fixed-axis V-bit engraving, chamfering, deburring, countersinking, T-slots and dovetails can also play back in exact mode. Tapered cutters are built from the part tool library's tip angle, diameter and effective flute length. Older tools without a tip angle use the operation's angle. T-slots and dovetails cut according to the operation's head dimensions and can follow a straight slot cut earlier in the same project. [Form-cutter exact removal acceptance](docs/SDD.zh-TW.md#固定刀軸成形刀實體去料)

For thread milling (internal and external), reaming, finish boring, flat-bottom counterbores and hole enlargement, you can enter measured cutting profiles in the part tool library. Each section is measured from the tip, with start and end distances and the diameter at both ends. Exact mode removes stock step by step along each NC toolpath and can follow a pilot hole drilled earlier. Existing tools without a profile can still be programmed and output to NC.

Closed STEP/IGES targets can compute rest material outside the finished part, gouges and missing-material volumes. Open surfaces can still produce toolpaths and check the remaining stock. Older projects with only a topology mesh can add a CAD file matching the original SHA-256 in exact mode to compare against the finished part. During indexing rotations, the clearance of the rotating stock is checked first; if it cannot be confirmed, the exact computation stops.

Virtual four- and five-axis simultaneous flat, ball and bull-nose cuts can use the "Simultaneous solid sweep tolerance" in exact mode. The default is 0.05 mm and the range is 0.001–1 mm. Inner and outer sweep solids are built from the XYZAC joint trajectory; for a bull-nose cutter they are the torus sweeps of the cutter shrunk and grown by the error bound. Dense flat-end segments are merged within tolerance, and the solid keeps only the flute height that can touch the stock. The view shows the conservative remaining stock from the inner sweep; when the outer-sweep Boolean result cannot be verified, it reports a conservative removal upper bound estimated from the sweep hull volume. With a closed finished part, the volume ranges for rest material, gouges and missing material are shown as well. Drilling must keep a fixed A/C orientation. If a long toolpath exceeds the solid computation budget, increase the sweep tolerance, inspect an earlier position, or switch to 3D voxel replay in the digital twin.

```sh
open-jcam import-iges examples/open-cylinder.igs --deflection-mm 0.01
open-jcam exact-stock examples/arc.part.json
```

The CLI's `exact-stock` and the MCP tool `exact_stock` also accept JSON of the form `{"project": PART, "step": 12.5, "display_mm": 0.05, "sweep_mm": 0.05}`. Omitting the position outputs the finished result. When cutting includes simultaneous rotary motion, `rotary_sweep` returns the tolerance, error bound, volume range, subdivision count and the upper-bound method. The native engine computes it with the linked Open CASCADE and needs no FreeCAD.

### Five-axis ball finishing of native surfaces

Open the original STEP/IGES in the local workbench, add a toolpath on a simultaneous five-axis A/C machine, and choose "Five-axis ball finishing of native surfaces" and one face. Supported faces are convex/concave cylinders, spherical patches, and planes, cones, tori (including fillets) or trimmed spline faces open toward setup +Z. Concave faces check the cutting, entry and retract clearance with the selected ball tool's assembly dimensions. For shadowing or side undercuts, enable "Search alternative tool axes" under "Strategy". Each pass first checks the normal direction, then tries fixed tilts. When a fixed direction is blocked, the orientation can change within the pass while the ball center follows verified cutting segments. Set the ball tool, stepover, normal allowance, toolpath chord tolerance and clearance, then click "Compute toolpath". Plane, cone, torus and spline faces are split into passes along setup X, and the stepover is measured in setup Y. Holes split one section line into several segments, and the tool retracts before moving to the next segment. If neighboring faces of the original CAD would collide with the ball tool, it reports that the toolpath cannot be prepared. Use the "Digital twin" to check NC line numbers, rotary axes and sampled stock removal. Near a rotary singular orientation, adjust the setup. A torus fillet tangent to a horizontal face (its normal turns vertical at the edge) can be prepared, but leaving that edge would turn C by the change of azimuth in one step, and the post refuses it by name; for now use another method for such full-ring fillets.

On the CLI, first register the source file with `asset-put`, then pass JSON with `asset_sha256`, `source_name` and `face` to `prepare-native-face`. When calling the MCP tool `prepare_native_face`, put the same data in `request`. Optional fields include `model_origin_mm`, `model_axes`, `exchange_placement`, `dia`, `step`, `allow`, `chord` and `safe`, with sizes in mm. Set `axis_search: true` to search alternative tool axes. Concave faces and operations with search enabled must also pass `tool_assembly` with `stickout_mm`, `holder_diameter_mm` and `holder_length_mm`. The local workbench fills in the selected tool and machine travel. The CLI/MCP can pass `rest_axial: true` with the same `tool_assembly` to prepare in-pass rejoins, and set `voxel_rest: true` on the part operation to enable rest machining. With search enabled, the CLI/MCP can also pass `machine_travel`, where `limits` gives five lower/upper pairs in XYZAC order, `park` gives the park position in XYZAC order, `pivot_mm` is the machine's rotation center and `origin_mm` is the selected setup's machine offset. The search reselects tool axes and A/C branches that fit within travel. Pass the resulting `job` to planning and post-processing, and verify the read-back NC with the same `job`. [Method scope](docs/machining-methods.zh-TW.md)

When a straight entry or retract is blocked by a top plate or undercut, enable both "Search alternative tool axes" and "Search for a side exit" under native finishing's "Strategy", and set the side-move limit in setup XY (20 mm by default). The planner can move sideways along a safe channel and then lift along the tool axis. If the channel has baffles or needs to turn, raise "Maximum side access turns" from the default 1 to at most 6. When a single side move is blocked, enable "Allow tool axis changes during entry and retract" to try one orientation change of at most 30° before lifting; the cutting axis stays unchanged. Before output, the original CAD, 3D rest stock, fixtures and travel are checked. Import 3D stock in which the channel has already been cleared, or choose "Earlier toolpaths in this project" to carry the rest stock. For CLI/MCP preparation, use `link_search: true` and the optional `link_side_mm`, `link_max_turns` and `link_axis_search`, provide `axis_search: true`, `machine_travel` and the tool assembly, and put the returned `job` into the part operation. [Deep-cavity entry and retract](docs/machining-methods.zh-TW.md#側移進退刀)

When scene fixtures shadow the cut, enable "Search for cutting axes clear of fixtures" on the A/C native ball operation. Planning uses the current fixture positions, the configured clearance and geometric tolerance to search for tool axes that keep the original cutting contact points. The CLI/MCP `prepare_native_face` can pass `fixture_bounds_mm` with fixture boxes expanded in setup coordinates. [Native concave and undercut finishing](docs/machining-methods.zh-TW.md#原生凹面與倒扣精修)

## Machining large STL files (hundreds of MB to several GB)

In the local workbench started with `open-jcam serve`, STL files over 20 MB or 20000 facets go to the native Rust engine. The upload streams to a temporary file; the engine hashes it with SHA-256 while reading, welds vertices, splits faces at 30°, and caches the full mesh in single precision under `meshes/` in the data directory (each file and unit is processed once). The page receives a topology whose faces carry a decimated preview, about 150,000 triangles in total. Face selection and operations work as for any STL.

Operations refer to the mesh by its cache key instead of storing triangles in the project. Mesh roughing, adaptive mesh roughing and radial, spiral and steep/shallow finishing run on all cores in the native core with an XY spatial index (box and top height per bin and per 16 x 16 bins), with the same contact and swept-lift checks as the method library. Whole-part planning, the machine trace, shank and holder interference against the full mesh, NC posting and cutting simulation all run natively. When the page sees a cache key it sends the computation to the local workbench's `/native` endpoint and the progress bar updates as usual. A part may have up to 1 million cutter locations.

Mesh operations created in the workbench set `limit_to_faces`: the unselected faces become check surfaces. Roughing stays clear of them, and finishing cuts only the selected faces and does not gouge the others. Scene placement applies to the cached mesh as well.

For a large STL, the simulation also reports `mesh_stock`: a Z-map (one height per cell) cut by the actual tool shape (flat, bull-nose, ball, drill) move by move and compared with the full mesh. It lists the volume each operation removed, the largest and mean leftover and its location, the number of gouged cells and the deepest gouge, and whether a rapid cuts stock. Each move is split into pieces no longer than a cell and only heights the tool actually reaches are used, so the simulated stock never lies below the real cut and a reported gouge is real to within the cell pitch.

The offline HTML keeps its 20 MB / 20000-facet limit and points to the local workbench when a large file is chosen. CLI:

```bash
open-jcam import-stl big.stl --stl-unit mm
```

```bash
open-jcam simulate part.json --progress
```

**Performance (cloud container, 4 cores, 15 GB memory)**

Measured with `node scripts/bench-large-stl.cjs` on a 1 GB binary STL from `node scripts/bench-large-stl.cjs --make` (a 200 x 150 mm undulating terrain with a round pocket, 20,034,444 facets in 2061 faces): mesh roughing with a 10 mm flat end mill and 1 mm radial finishing with a 6 mm ball, both with the unselected faces as check surfaces.

| Step | Time | Peak memory | Result |
|---|---|---|---|
| Import | 13 s | 0.95 GB | 441 MB cache |
| Part planning | 98 s | 2.4 GB | 664 roughing and 344,982 finishing cutter locations |
| Cutting simulation | 128 s | 3.9 GB | Z-map of 1000 x 762 cells (0.21 mm), no gouges, mean leftover 0.027 mm |
| NC output | 125 s | 3.9 GB | 297,301 lines, with interference check and read-back |

TEST.stl (250,366 facets), roughing plus a 100k-move radial finish: complete NC in about 16 s.

### Fine-chord STEP/IGES and complex parts

With the native engine built, every STEP/IGES goes through it from import. The reader (the linked Open CASCADE) streams the full triangles of every B-rep face to a temporary file, and the native engine stores them in the same `meshes/` cache, keyed by a hash of the tessellation. Within 60,000 facets (and 20,000 on one face) the faces still keep their exact triangles in the project (`mesh.exact_faces`), so the view and B-rep checks are unchanged. A finer tessellation is no longer rejected: the page receives a topology whose faces carry a decimated preview, and planar faces keep their exact triangles for face milling and pocket recognition. Edges, hole circles and surface types stay as read, so drilling, profiles, pockets, chamfers, engraving, native 5-axis surface finishing and exact stock still use the original B-rep; exact stock plans its toolpath from the cache in the native core.

Every mesh method runs natively on the cache: mesh roughing, adaptive mesh roughing, radial, spiral and steep/shallow finishing, and equidistant, scallop-limited and automatic rest-corner finishing. The last three take only the selected faces, start at their first open boundary edge, and get 50 times the size budgets of inline faces (refined triangles, cutter locations) and 1000 times their contact-test workload, so equidistant finishing works on an 80,000-facet surface. On the same cloud container, a 4 mm ball on the 80,000-facet dome takes about 37 s for equidistant finishing at a 1 mm step, about 4 minutes for a 0.05 mm scallop, and about 7 s for rest-corner finishing. Indexed (A/C) finishing turns the cached selected faces; its whole-part interference check needs every face to keep its exact triangles. Whole-part trace, holder interference, NC and the Z-map simulation work as for a large STL. One model may hold up to 100 million facets and 20,000 B-rep faces, the chord tolerance goes down to 0.001 mm, the original file stays within 32 MiB. The local workbench, the CLI's `import-step`/`import-iges` and the MCP tools `import_step`/`import_iges` share this path; without the native engine the 60,000-facet limit stays, with a message.

```bash
open-jcam import-step part.step --deflection-mm 0.002
```

On the same cloud container the FreeCAD reader (since removed) writes out 8 million facets in about 7 s and the native engine caches them with previews in about 2 s, for a 1.6 MB page topology. Open CASCADE's own tessellation time comes on top and depends on the model. With real FreeCAD (CI on Linux, macOS and Windows), TEST.step at the finest 0.001 mm gives about 500,000 facets in 25 to 36 s including tessellation and caching; finishing the cap from the cache takes 1 to 3 s, and exact stock over the first 40 cutter locations, planned from the cache, 11 to 20 s.

### Linked Open CASCADE: the default kernel for STEP, IGES and B-rep

The native engine can link Open CASCADE 7.8.1 statically:

```bash
cargo build --release --features occt --manifest-path rust/Cargo.toml
```

The first build compiles Open CASCADE from the bundled sources (about 20 minutes on 4 cores). The executable is about 35 MB. Later builds reuse the libraries installed under Cargo’s build directory. GitHub Actions caches the headers and static libraries in `rust/target/OCCT`. The workbench, CLI and MCP use the engine for STEP/IGES import, exact stock removal, native face sampling and CAD revision comparison without requiring FreeCAD.

- Import keeps FreeCAD's numbering and names: faces, edges and solids are numbered in `TopExp::MapShapes` order, surfaces and curves carry FreeCAD's type names, edges are discretized with the same chord, and faces are tessellated with the same parameters (0.1 rad angular deflection). At 0.05 mm the cylindrical-cap and sloped-plate examples match the FreeCAD reference files face for face, edge for edge and triangle for triangle. The examples import in 10 to 70 ms; TEST.step at 0.001 mm (213,000 facets) takes about 4.5 s.
- Exact stock is a Rust port of `exact_worker.py`: cutter sweep solids, inner and outer envelopes and volume ranges for simultaneous rotary motion, face colours by machining method, and residual and gouge comparison against the CAD target. All 20 analytic volume checks pass. When a cutter starts tangent to an earlier cut's wall, OCCT occasionally empties the whole stock; a result that removes more than the tools' combined volume is rejected and the blank is cut afresh.

- Face sampling for native 5-axis surfacing (`prepare-native-face`) is ported from `step_reader.py`: spheres, cylinders and surfaces of revolution are sampled in UV; planes, cones, tori and splines are traced along setup XZ sections. The concave and alternate-axis clearance checks, A/C travel branches, side entry and exit, fixtures and in-pass rejoin are computed in the engine as well.
- CAD revision comparison (`compare-cad`) is ported from `cad_rebind_worker.py`: faces and edges are matched by surface or curve type, bounds, area or length, orientation and trimmed coverage.

The FreeCAD path was removed in G4, and Open CASCADE is the only CAD kernel. Before the removal, CI on all three operating systems compared both readers face by face and triangle by triangle against FreeCAD 1.1.3, ran the exact stock acceptance with both kernels, and compared face sampling and CAD revision comparison; those results are recorded in the `acceptance/` files.

## Choose materials, set entry and exit moves, and check rest material

Under "Part project", select an operation, expand the workpiece material and cutting conditions, choose a material group, grade and supply condition, then click "Apply material and cutting conditions". The material belongs to the whole part; speed, feed, depth of cut and stepover are computed separately for each operation's actual tool. The "Part tool library" sets the tool diameter, effective flute length, number of flutes and tool material. A flat end mill with a corner radius is a bull-nose cutter: toolpaths use the flat-end contact and simulation leaves the actual corner stock. Switching an operation to manual settings keeps the values computed at that moment. The "Method library" can also compute trial values and write them into a single method file.

The material library contains 77 grades or conditions, including 7075-T6, T651 and T7351; S45C annealed, normalized and quenched and tempered; gray cast iron, ductile iron, stainless steel, commercially pure titanium and titanium alloys; unfilled POM-C and POM-H; cured epoxy composites (unidirectional and woven CFRP, GFRP, G10 and copper-free FR-4); and dried softwood, hardwood, plywood and fiberboard. See [materials.json](data/materials.json) for the full list and coefficients. New STEP parts use 6061-T6 as an editable trial material. Older projects keep their saved values.

"Machine class" provides three editable limit sets, and part projects and method trials share the same material and machine lists. The small machine defaults to 3,000 rpm and 800 mm/min, the standard machine to 6,000 rpm and 2,400 mm/min, and the high-speed machine to 12,000 rpm and 4,000 mm/min. You can change the standard machine to 7,000 rpm or the high-speed machine to 8,000 rpm. Cutting feed is also limited by the machine's linear axis speed, and positioning moves use the machine's axis speed. The part file keeps both applied limits.

On the same machine, choose low, standard or high under "Part cutting speed preset". Standard uses the material's starting values. Low takes 75% of the speed the machine can reach as its base, 85% of the standard feed per revolution, and 70% of the automatically computed milling depth of cut, stepover and peck depth. High tries 115% speed and 108% feed per revolution, suited to rigid machines and setups. Tapping and thread turning keep their original lead. A single method trial can save the preset and its trial inputs, and you can switch presets again after reopening. Setup profiles can store a default preset under "Machining options → Cutting strategy".

In supported fixed-axis milling operations, expand "Limit machining region" to draw a polygon, pick STEP faces or a closed edge chain, or keep one side of a two-point line. "Full tool diameter" includes the tool radius and an additional clearance. "Plunge, lead-in and lead-out" each have their own options. The parameters for straight, tangent arc, perpendicular, ramp and helix go into the same toolpath, time estimate and NC.

In "Pass-by-pass stock and rest inspection", click "Next pass" to cut along that pass and stop automatically at its end. You can pause, resume or choose a playback speed from 0.25× to 4×. Switch to "Fast · show completed pass" to show the accumulated stock after each pass with every click; "Previous pass" steps back. Both playback modes work for the top-surface grid and exact solids. The multiplier controls on-screen progress; the machine feed is set by the operation. Each face takes the color of the machining method that last removed material there. In "Rest material and gouges" mode, enter a tolerance and click "Locate maximum remaining stock", or click the view to see the difference. The result depends on the stock size, grid spacing and target surface resolution, which you can adjust in the inspection panel. This mode measures the XYZ top surface of a single setup.

The CLI provides `materials`, `cutting-data PART.json` and `stock-history PART.json`. The corresponding MCP tools are `machining_materials`, `recommend_cutting_data` and `stock_history`.


## Drag in a STEP file to machine it

Run the following command in the Open-JCAM project root (or `START_UI.cmd` on Windows). The workbench only reads files locally, and STEP/IGES are read by the Open CASCADE linked into the native engine. `--port` sets the port and `--no-browser` skips opening a browser.

```sh
rust/target/release/open-jcam serve
```

The desktop workbench accepts up to 24 concurrent connections. It runs two heavy requests, such as imports or native calculations, at a time and queues six more in arrival order. If the queue fills up, the host returns HTTP 503. Retry after a job finishes. Select **Cancel** in the bottom-right progress tray to remove a queued job or stop a running one. Revision saves and cancellations bypass this queue.

1. Drag [drill-plate.step](examples/drill-plate.step) into the workbench or choose **Open model or project** at the top right. Use a three-axis machine, select **Drilling** and enter a tip depth of **2.5 mm**.
2. Switch to "Top view" and click the two hole-mouth circle edges on the plate top in turn. The list selects Edge10 and Edge11 at the same time. Click "Create operation from selection". The model hole centers of the test piece are (16, 28) and (28, 28) mm; the new setup uses the lower-left corner (10, 20) as its XY origin, so the two programmed holes are at **(6, 8)** and **(18, 8)**. Hole depth and tip angle come from the operation.
3. Click "Verify part", check the result in the trace and collision report, then click "Verify and export part NC". You can save a part project containing the model, native topology IDs, setups, tools and machining parameters.
4. To machine a surface, open `examples/sloped-plate.step`, choose "Freeform radial finishing" and click the sloped top face Face3. Drag to rotate and scroll to zoom. From the part page, "Add operation from STEP" continues with the same model.

| Selected geometry | Operations you can create | Geometric conditions |
|---|---|---|
| One or more faces | Mesh roughing, adaptive mesh roughing, equidistant surface, scallop limit, radial, spiral, steep/shallow finishing | Three-axis finishing must be reachable from setup +Z. Equidistant and scallop methods need a connected patch with a boundary. Local roughing created from STEP protects neighboring faces with the full model and only opens grid cells provably inside the selected faces' projection, so more material may remain near the boundary. |
| One native edge | V-bit engraving | The curve is sampled at the import chord tolerance and must lie at setup Z0. |
| One or more horizontal faces | Rectangular face milling | The faces must be normal to setup Z and below Z0. The milled area is their XY extent and the depth reaches their height; setup Z0 must be on the stock top. |
| A closed edge set, or an outline plus islands | Contour, pocket | The edge chain must be planar and lie at setup Z0. Contours and pockets may have concave edges, and pockets may have islands. Contours turn at the reachable intersection in inside corners; a notch narrower than the cutter is rejected. |
| A connected edge chain (open or closed) | Chamfer, deburr | The chain must lie at setup Z0; the tip follows it at the operation's bevel width and point angle. |
| One or more full circular edges | Spot, drill, peck, chip-break, ream, bore, counterbore, enlarge, countersink, helical bore, thread milling, rigid tapping | The center comes from the OCCT circle; the circle axis must be parallel to setup Z and the hole mouth must be at Z0. Ream, bore, counterbore, enlarge, countersink and helical bore take the finished diameter from the picked circle, and all picked holes must share one diameter; drill, peck and chip-break need a drill matching the hole. |

New parts use a virtual three-axis C-frame machine and G54. Face machining uses the top of the model bounding box as Z0, and planar edge machining uses the start height of the first selected edge. Check the coordinates under "Part setups" and the actual assemblies under "Part tool library". Each model shows its chord tolerance; direct imports default to 0.05 mm, and a single file is limited to 32 MiB. When updating an existing part's model, operations whose source-file SHA-256 changed must be reselected. The standalone HTML can open saved parts or .cad.json files offline.

**Program and agent entry points**　The CLI supports `import-step`, `import-iges` and `--deflection-mm`. The MCP tool `import_step(step_base64, source_name)` takes the raw STEP bytes in base64 and return the same faces, edges, surface types and circle centers. An agent can bind `faces`, `edge`, `hole_edges` or `boundary_edges`/`island_edges` in an operation, set `source_sha256`, and then call `plan_toolpath`, `simulate` and `postprocess`.

```sh
open-jcam import-step examples/drill-plate.step > plate.cad.json
open-jcam import-stl examples/crown.stl --stl-unit mm > crown.cad.json
open-jcam plan examples/sloped-plate.part.json --progress > plate.plan.json
open-jcam import-hypermill drawing.dwg > drawing.jobs.json
```

## Machining time estimates

Under "Part project", click "Estimate machining time" to see cutting, entry, positioning/retract, tool change and other action times for the whole part and for each operation. The program reads the motion blocks produced by the post. Lines use distance and programmed feed, G2/G3 use the actual arc length, G93 uses the inverse-time feed, synchronized threading uses spindle speed and lead, and rigid tapping includes the return stroke.

"Machine action times (s)" accepts the expected time for each tool change, manual reclamp, spindle start and stop, synchronized engagement, tap reversal, and each OEM M action including I/O waits. Actions without a time are listed with their count and a known subtotal; the estimated full cycle appears only once all are filled in. You can enter zero seconds explicitly. The M66 timeout is only used for monitoring. Acceleration, controller look-ahead smoothing, feed override and unplanned stops affect the real cycle time.

```sh
open-jcam estimate-time examples/sloped-plate.part.json
open-jcam estimate-time examples/arc.part.json
```

The MCP tool `estimate_machining_time(project)` returns seconds. The programmed motion of the sloped locating plate's four operations totals **34 min 44.2 s**. The arc test piece has 28.27 s of cutting, 10.50 s of entry and 3.17 s of positioning/retract; with a 12 s tool change, 3 s spindle start and 1 s spindle stop, the part estimate is 57.95 s. These three settings are example values.

## Start from a part project

Open "Part project" in the offline workbench and click "Verify part". The sloped locating plate's four operations are, in order, mesh roughing, re-roughing from the previous tool's rest stock, equidistant surface finishing and peck drilling. Click any operation to see its setup, tool and STEP face selection. Next to the trace, switch to "Isometric machine assembly" to play back the positions of the holder, tool and machine components, or jump to a marked collision. After verification you can download the NC and the operation/position line map. "Load 3+1 indexed drilling" demonstrates a C-frame mill with an added A axis. "Load 3+2 sidewall" shows how faces that cannot be reached from above are machined by indexing; "Load XYZC sleeve" lets you inspect material removal pass by pass and the section after mill-turn.

| Area | Verifiable workflow | Scope |
|---|---|---|
| Machining methods | Prepare adaptive pockets for any simple polygon with islands; check a given normal scallop limit face by face for ball finishing; try positions at candidate A/C angles for sidewalls and choose the first angle that passes. | Adaptive toolpaths come from `open-jcam prepare-adaptive source.json` (MCP `prepare_adaptive_pocket`), which limits the cut area and contact angle at every step and reports the replayed maximum contact angle, plunge area, wall stock and uncleared area; `examples/adaptive-source.json` and `examples/adaptive-pocket.method.json` are an input and its output, and the old FreeCAD Adaptive2d script and its example paths are archived in `legacy/`. The scallop limit applies to the input triangles and ball tool, and is reported when it cannot be proven. Fixed indexing checks the whole selected patch. Five-axis surfacing also has a per-position search over a finite set of candidate directions, checking neighboring directions and the workpiece and fixture envelopes before handing off to A/C kinematics and travel checks. |
| CAD and part operations | Pick native STEP faces, engraving edges, closed contours and islands; set G54–G59, the model coordinate basis, tool pockets, stickout and sequential methods. A previous operation's grid rest stock can pass to the next tool. | STEP is read by Open CASCADE; toolpath and collision computation use meshes and discretized curves at the given chord tolerance. Geometric associations keep the model SHA-256, and a new version needs reselection. Rest-stock handover needs the same cell size. Fixed-axis operations can pass a full height grid across setups when both setups share the same +Z direction, differ in XY by a multiple of 90°, and the new origin aligns with a grid corner. |
| Digital twin and cutting simulation | In-segment sweeps for travel and specified component pairs, shank/holder contact, rotary table positioning, turning radius profiles, and 3D remaining stock for milling after turning; fit a shared rotation center from one set of measured points each for A and C. | Machine components use moving bounding boxes; components with convex_vertices_mm also check full-segment clearance with convex-hull support planes. Concave components can be split into several convex ones. The sleeve uses the initially clamped stock coordinates and a single spindle, removing voxels in rotating coordinates at the cutting points; reclamping maps back to the same voxel stock through the model basis. V threads are sampled by lead, hand, number of starts and included tip angle, and the resolution of the profile and removed volume depends on the cell size. |
| NC, tool library and machine actions | Three-axis parts can choose five controllers; virtual LinuxCNC can mix tool changes, rigid tapping, synchronized thread turning, indexed/simultaneous moves and eight kinds of XYZC live-tool operations, reading back axes, feeds, tool numbers, M codes and wait conditions line by line. | Siemens, FANUC, Mitsubishi and LinuxCNC have virtual mill templates for indexing and simultaneous motion, and part XY arcs support G2/G3. Original GRBL uses a single preset tool and refuses multi-tool parts. The example M101–M107 and input signals only represent the bundled virtual XYZC machine. |

You can run the following test pieces from the project root.

```sh
open-jcam plan examples/indexed-side.part.json
open-jcam simulate examples/sleeve.part.json
open-jcam post examples/sloped-plate.part.json > plate-output.json
jq -j .nc plate-output.json > plate.ngc
open-jcam verify examples/sloped-plate.part.json --nc plate.ngc
open-jcam calibrate examples/virtual-pivot.calibration.json
```

The examples use [jq](https://jqlang.org/) to take the NC text out of the JSON; any JSON tool works. STEP topology comes directly from `open-jcam import-step examples/sloped-plate.step --deflection-mm 0.05 > plate.cad.json`, and the JSON it writes can be used offline by the workbench and the CLI. The old scripts that need FreeCAD (`import_topology.py`, `prepare_adaptive.py`) are archived in `legacy/scripts/`; adaptive pockets now use `open-jcam prepare-adaptive examples/adaptive-source.json`. Level roughing and rectangular pocket methods take a ramp entry angle `ramp_deg` and a longest stay-down link `link_mm`; `open-jcam toolpath-report project.json` reports a toolpath's move counts, lengths and descent angles into stock, and for height grids and rectangular pockets replays it on a Z-map to report vertical plunges, gouges and stock left; ball finishing on inline facets is replayed with a ball to report gouge, scallop and the inside corners the ball cannot reach (the input may be `{"project": ..., "stock_mm": ...}`). Free-form steep/shallow finishing takes `zones: "contour"` for Z-level contours on steep zones and parallel rows on shallow ones, linked along the surface; rest-corner cleanup takes `multi_pencil` and `link_mm` to finish the inside corners left behind, and `toolpath-report` replays the operations listed in `previous` first. Thread milling and helical boring take `lead: "arc"` to roll in and out on arcs, and `toolpath-report` also reports the finished hole diameter, entry angle and retract position. Chamfers and deburring take a clearance side `air_side`, a tip offset `tip_offset` and `lead: "arc"`, so the flank rather than the tip touches the edge and the tool rolls in and out in the air; `toolpath-report` reports the chamfer width, how close the tip comes to the edge, and any overcut or uncut edge. Five-axis flank and trim passes take a tool side `tool_side`, arc leads, a wall allowance and radial passes over the previous operation's wall stock `wall_stock`; `toolpath-report` reports the wall stock after each pass, any overcut and the entry angle.

**Machine conventions for part post-processing.** Each setup's origin_mm is the position of the controller's work zero in machine coordinates, and model_origin_mm and model_axes transform the CAD into that setup. C-frame mills can choose c_frame_table_xy, where the table moves in negative X/Y and the spindle head moves along Z; moving_spindle machines assign the XYZ motion to the tool side. XYZAC is a concentric outer A and inner C table. Programs assume the machine starts at park, the tool change routine returns there, and the controller's tool length table, tool numbers and WCS match the project. Each operation returns to park before a tool change or reclamp, and a setup change outputs M0. Siemens uses numeric tool numbers with D offsets, FANUC/Mitsubishi use paired H length offsets, and GRBL uses a zeroed tool tip. All of these templates need acceptance against the actual controller series.

**XYZC actions and material.** Live-tool workflows need orientation, C-axis takeover, unclamp, clamp, live-tool start/stop and release configured. An operation's before/after can call other registered actions. LinuxCNC custom M100–M199 map to machine programs, and live_start passes rpm in P. When input is set, M66 waits for the given digital input level and aborts through #5399 on timeout; input −1 means the OEM routine blocks until done. The virtual test pieces use X as radius. Turning profiles are computed at ring-cell centers; after switching to live tooling, removal uses workpiece cell centers, finite flute length and a configurable point_angle_deg. 180° is a flat bottom, and the sleeve end hole example uses 118°. Volume and section accuracy depend on cell size and sampling between positions. The actual motion of a reclamp, the internals of the tool changer and PLC signal timing must come from machine data. When NC is read back or replayed, an unconfigured M code, a core code in an action's place, a missing M66 completion wait or `#5399` timeout abort, and starting the work spindle while `engage_c` holds the C axis are reported with the action name, code and line; different machines can map the same action to different codes.

**Acceptance status.** The locating plate, sidewall, sleeve and pivot points in the attachments are all virtual test pieces. Releasing a real-machine digital twin and NC needs the machine model and controller version, axis directions and travel, machine and fixture geometry, tool offset tables, M code/I/O maps and measured rotation points, followed by dry runs and test cuts on the machine. Continuous five-axis deep cavities currently search a finite set of tool-axis directions. Global reachability for arbitrary undercuts, physical tool-change mechanisms and each vendor's mill-turn programs still need separate verification.

**Virtual acceptance test pieces in this release**　`sleeve.part.json` and `sleeve-collision.part.json` differ only in the axial coordinate of one C-interpolated position. Each of the three chuck jaws forms a pair with the holder, shank and turret, nine pairs in total; the normal part outputs NC, while the colliding part lists the position and components and refuses output. `reclamp-thread.part.json` demonstrates an end hole and a two-start thread after a flip, reusing the same stock; `cavity.orientation.json` verifies tool-axis changes with two sidewalls; `arc.part.json` demonstrates segmented XY arcs. The tool library can set placeholders, capacity, tool life, sister-tool groups and individual offsets; the part assigns actual tools by estimated cutting minutes, and recomputing the project reproduces the same result.

## Equidistant surface finishing

Go to "Method library → Three-axis surface finishing → Equidistant surface finishing" to run the folded-surface example directly or import an open STL with a boundary. Click outline or hole edges to add or remove start edges, then enter the on-surface stepover, ball diameter and normal allowance. The green lines in the top view are the nominal contact lines on the workpiece, and the toolpath preview shows the compensated ball tip. With a 1 mm stepover across a slope 3 mm high and 4 mm wide horizontally, adjacent lines in the XY view are 0.8 mm apart.

    open-jcam plan examples/equidistant.method.json
    open-jcam post examples/equidistant.method.json

The MCP server can look up surface_equidistant with machining_methods and get positions and nominal contact lines with plan_toolpath. All five XYZ dialects can be read back through postprocess and verify_nc. For the algorithm, distance approximation and how to read ball lift, see the [method table](docs/machining-methods.zh-TW.md).

## Cutting direction: climb, conventional, zigzag

Three-axis milling methods can set "Cutting direction" under "Cutting parameters" in the toolpath editor or in the method library. The job field is `cut_direction`: `planned` (the method's default, also used when omitted), `climb`, `conventional` or `zigzag`. With the spindle turning clockwise (M3), climb milling keeps the material on the right of the direction of travel.

The engine adjusts the direction of each pass after the method computation without changing its shape: closed loops at the same height use the rest-clearing order (inside out or outside in), the inside or outside of a contour, or the size relationship between layers to decide whether the material is inside or outside the loop; open passes treat the side where the next pass lies (or the previous one, if there is no next) as uncut material; zigzag alternates the direction of adjacent open passes. Reversing a pass also moves its positioning and retract points. Ramping passes whose height changes (except surface finishing), arcs and passes without positioning and retract moves stay as they are.

The direction of drilling, tapping, helical hole milling and thread milling is set by the hole and thread hand, turning has no climb or conventional distinction, and circular pocket rings, trochoidal, plunge, adaptive roughing and tool-center arcs have a fixed direction from their algorithm, so these methods do not show the option. Multi-axis indexed and C-axis methods do not apply it yet either.

## Automatic rest corner machining

The method `mesh_rest_corner` (three-axis surface finishing → automatic rest corner machining) finds corners the previous ball tool could not reach and machines only those with the current tool. The engine drops the previous tool (`previous_dia`) and the current tool (`dia`) on an XY grid and compare the heights each ball can actually reach. Where the previous tool sits more than `rest_min` above the current tool, there is rest material. A grid point is added to the toolpath only if the current tool's ball surface at that point can reach that rest material.

`rest_mode` has two options: `pencil` makes one pass along each corner; `multi` covers the whole rest band with parallel passes in both X and Y spaced at `surface_step`. Position heights are where the ball actually lands at each grid point, and intermediate points are inserted where the ball needs to rise between two points. The detection grid spacing is the smaller of `surface_step` and half the current tool's radius, with at most 250,000 grid points.

Select surfaces in the feature tree to compute it; it also works with a safe plane and Z range. Deep corner columns formed by vertical sidewalls may be rest material along their whole length; for deep rest material, rough with a smaller tool first.

## Import hyperMILL jobs

hyperMILL for AutoCAD stores the tool table, jobs and coordinate systems inside the DWG. In the CAD workspace's feature tree, click "Import hyperMILL jobs" and choose a DWG:

- Tools: ball, flat, bull-nose (currently treated as flat) and drills are added to the project tool library with their original tool numbers. The DWG does not record holder dimensions, so default values are used.
- Jobs: each operation becomes a toolpath draft with its tool, spindle speed, feed, step-down, allowance, stepover, safe plane and Z range. Z-level roughing maps to layered mesh roughing, equidistant surface finishing maps to equidistant surface finishing, automatic rest pencil/multi-pass machining maps to automatic rest corner machining, and 2D pockets map to polygon pockets with islands. Operations without a matching method are marked "Choose method".
- Coordinates: the safe plane and Z range keep hyperMILL's machining coordinates, and the message bar shows the origin; check the setup coordinates.

The surfaces are not part of this data. Export them separately as IGES or STEP and import them, then select the machining faces for each draft and compute. Supported formats are DWG R14/2000 (AC1014, AC1015) and 2004 or later (AC1018, AC1024, AC1027, AC1032); save DWG 2007 (AC1021) as 2004 or 2013. Text encodings Big5 (CP950), GBK and CP1252 are supported. Reading is done by the Rust core (`import-hypermill` in the native engine and WebAssembly); `/hypermill` in the local workbench is handled by the native engine as well.

## Six method families

The method library contains 80 operations that compute toolpaths. The workbench, CLI and MCP support [custom centerlines and projected sketches](docs/sketch-workbench.zh-TW.md), pockets with islands, peck drilling, layered grid roughing, constant-scallop ball finishing, 3+2 positioned pockets and multi-start thread turning. See the [method table](docs/machining-methods.zh-TW.md) for geometric conditions and post-processing scope.

Choose a category and method, expand "Edit machining parameters and geometry", make changes and click "Calculate method toolpath". When importing an STL into "Layered mesh roughing" or "Adaptive 3D mesh roughing", the workbench sets the stock origin at the model's minimum XY and maximum Z, and stores the original vertices with the origin in the project. Adaptive roughing treats every level as a pocket in open stock and limits each step's new cut area and contact angle; it enters beside the stock in the air, closed regions by a 3° helix, and reports each level's contact angle, plunge area and uncleared area. The native engine plans it. Mesh operations can use "Calculate operation stock" and "Remove rest stock with a smaller tool". The program can be downloaded once NC readback succeeds.

    open-jcam methods
    open-jcam method-schema examples/poly_pocket.method.json
    open-jcam plan examples/poly_pocket.method.json
    open-jcam simulate examples/mesh_rough.method.json
    open-jcam post examples/turn_thread.method.json

An agent can call machining_methods to get field units, defaults, applicable machines and coordinates. Specifying a method returns that method's input schema directly. Projects use the same method and parameters, and plan_toolpath's moves contain each position's segment type, coordinates and pass. Rotary, synchronized and five-axis operations also provide rotary angles, spindle phase or tool-axis vectors. Single operations use method documents, and whole parts use part documents.

## Open the workbench

| How to start | What you can do |
| --- | --- |
| Run `START_UI.cmd` on Windows or `open-jcam serve` for the desktop workbench. | Use the native engine with Open CASCADE to import raw STEP and IGES files, process large STL models, machine native surfaces and compute exact solid removal. |
| Open `Open-JCAM-Workbench.html` from the release or `dist/Open-JCAM-Setup.html` from a local build. | Start from stock, a prepared `.cad.json` file or an STL of up to 20 MB and 20,000 triangles. Use the desktop workbench for raw STEP and IGES files. |

The top bar follows the current project through **Settings → Tool → Operation → Simulate → Output**. Under **Resources and tools → Machine profiles**, choose a post style, travel and speed limits. Save the profile and optionally make it the default for new projects. Existing projects keep their settings until you apply an updated profile from the machine library. The same menu includes **Method library** and **Machining simulation** under **Advanced tools**. Press Esc to close the menu. [Workspace and recovery guide](docs/workbench-ui.zh-TW.md)

| Workspace | What you can do in this release |
|---|---|
| Method library | Choose methods and features, adjust geometry, allowance and travel parameters, import roughing STL, inspect positions point by point, hand over height-grid rest stock, save projects and read back NC drafts |
| Surface finishing | Import ASCII or binary STL, adjust the vertical ball tool, X/Y pass direction, allowance and step-down per layer, check rectangular fixture and holder collisions, measure rest material and gouges, read back and export metric NC |
| Five-axis surfacing | Derive ball tool axes from the top surface; set lead, side tilt, tilt limit and retract mode. Drag to inspect the ball orientation and A/C angles, then send to multi-axis motion to inspect the table and 3D remaining stock |
| Machining simulation | Edit several planar center lines and depths, with overlapping cuts, different floor depths, ramp/straight plunges, retracts and material removal. DXF reads planar LINE, LWPOLYLINE without bulge, ARC and CIRCLE. Units follow the drawing or an explicit choice. Arc linearization chord tolerance is 0.01 mm |
| Multi-axis motion | On virtual C-frame three-axis, 3+1, 3+2 and simultaneous XYZA and XYZAC machines, solve each axis position from the tool tip and unit tool-axis vector and check travel. Inspect table orientation and sections, and compute the removed volume of the spherical cutting zone in 3D stock |
| Mill-turn handover | Check single-spindle XYZC retracts, tool changes, turning, spindle/C-axis takeover, indexing clamps, positioned/interpolated live tooling, M-code resource acquisition and completion confirmation. Each step shows its state and tool |
| Tool library and dedicated M codes | Use the previous release's machine tool data and machine/controller mapping; mill-turn handover checks read the currently registered tools and actions directly |
| NC output | Single-tool XYZ linear subsets for Siemens SINUMERIK, FANUC milling, Mitsubishi M series, original GRBL 1.1 and LinuxCNC. After output, the actual NC text is read back to check units, start modes, feeds, spindle speed and each position. LinuxCNC also supports virtual XYZAC G93 five-axis output |

## From surface to NC

1. Open "Surface finishing", choose the drawing units and import an STL. Import keeps the WCS origin and orientation, and the stock top starts at the model's highest Z. "Save surface project" keeps the triangle mesh converted to mm and the machining parameters.
2. Under "Ball-end and parallel finishing parameters", set the tool diameter, position spacing along the pass, stepover between passes and offset allowance. A maximum step-down per layer descends layer by layer from the stock top. Every entry and retract moves along Z; the setting must match the actual tool's plunging ability.
3. "Shank, holder and rectangular fixtures" can add named fixtures with minimum/maximum XYZ in workpiece coordinates. The shank radius uses the ball radius and the holder is a straight cylinder. The computation checks whole cutting segments, vertical entries and retracts, and traverses. The collision list gives the first colliding segment for each tool component/fixture pair. Fixtures are expanded outward by 0.0005 mm on each axis to cover metric NC coordinate rounding. NC for the project can only be generated after collisions are fixed.
4. "Calculate stock and gouges" rebuilds the material height from the actual planned toolpath and compares it with the highest target surface at each grid center. You can reduce the sampling spacing to check convergence. The stock XY uses the model bounding box, and the bottom defaults to the model's lowest Z but can be set separately. The report covers the removal over the whole block and the gouges and rest material within the target projection.
5. "Verify and export NC" uses the selected dialect and re-reads the motion, feed and spindle commands in the text. The surface subset uses metric units, a single tool, G54 and tool-tip coordinates. Tool length offset and machine setup assumptions are described in the next section.

**Geometric scope**　The ball tool approaches from +Z. Contact heights are found from faces, edges and vertices, and the ball envelope between adjacent positions is checked with swept triangles in relative motion. Before output, 0.001 mm of ball radius margin is reserved for metric NC coordinate rounding. Sharp ridges can lift a whole pass; "Maximum within-segment lift correction" and the rest-material map help decide whether to reduce the position spacing. Surface verification is based on the imported triangle mesh; STEP tessellation error, machine accuracy and collisions with the spindle head and table components must be assessed separately. Input is limited to 20,000 faces, toolpaths to 30,000 positions, and the computation also checks the regional workload.

**STEP**　Drag STEP/IGES surfaces into the workbench, where the linked Open CASCADE reads them. To turn an STL, STEP or IGES model into a standalone surface project (replacing the archived `legacy/scripts/import_surface.py`), run `open-jcam import-surface <model> [--out <file>] [--stl-unit mm|inch] [--deflection-mm 0.05] [--template <surface project>]` or call the MCP tool `import_surface_project`. STL carries no unit, so `--stl-unit` is required; STEP and IGES are tessellated at the chord tolerance, and a model past the 20000 facets a surface project holds needs a coarser one. The machining settings come from `examples/crown.surface.json` or the given template, and the stock top and bottom from the model's highest and lowest points.

```sh
open-jcam surface examples/crown.surface.json
open-jcam simulate examples/crown.surface.json
open-jcam post examples/crown.surface.json
```

## From surface to virtual five-axis cutting

Open "Five-axis surfacing" to work with the double-curvature test piece directly. With your own model, import an STL in "Surface finishing", set the ball tool and pass parameters, then click "Generate five-axis path from this surface". The new operation uses a virtual A/C dual-rotary table, and the table and stock dimensions are editable. Drag "Position" to see the tool tip trajectory, the cyan tool-axis arrow and the A/C angles together. "Save five-axis surface project" keeps the mesh, tool, orientation settings and travel. "View rotary table and 3D stock" opens the motion workspace, where you can save a motion project, compute material sections and jump to the end of a positioning-contact segment.

| Setting | Default | Behavior |
|---|---:|---|
| lead_deg | 0° | Lead angle in the local tangent plane, with the direction of travel as the positive pass axis; range −45 to 45° |
| lead_reference | scan | `scan` leans along the positive pass axis, the same both ways; `travel` makes lead and side tilt follow the direction of each cut, so both ways lead. `toolpath-report` on a five-axis surface project reports the lead, side tilt and tilt achieved, the poses held by the tilt limit, axis changes while cutting, the ball's allowance and the shank and holder clearance |
| side_deg | 0° | Side tilt about the cross product of the upward normal and the direction of travel; range −45 to 45° |
| max_tilt_deg | 60° | Limits the total tilt of the tool axis from workpiece +Z; 0° locks a vertical ball tool; maximum 75° |
| max_rotary_step_deg | 45° | Prevents A or C from jumping more than this between adjacent kinematic samples; range 0.01 to 180°. The start orientation is given at the first position, and positioning before the start must be planned separately |
| retract_mode | position | Positioning retracts list positions that sweep through rest stock. Choose feed to treat retracts as cutting feed and include them in the removal. Traverses remain positioning moves |

With `machine.near_mm` set, part simulation runs in verification mode: every collision pair reports its least clearance, each move is classed as collision, undecided or near, and moves past the machine travel are listed with their axis instead of stopping the run.

`open-jcam post-traced <project> --nc <file>` posts a project and records its revision, the NC hash, the engine version and the recipe library hash in the local revision library (`revisions.sqlite3` in the data directory). `open-jcam trace-nc <NC file> [--project <current project>]` finds the revision and settings behind an NC program and lists the operations made stale by later upstream changes; `open-jcam verify-traced <NC file>` reads the program back against that revision and lists each tool call with its pocket, offset and the physical tool's stickout. `open-jcam tool-library [update file]` keeps the measured life, offset, gauge length and stickout of physical tools; posting uses them and swaps to a sister tool when life runs short. `open-jcam record-run <NC file> --run <id>` charges tool life after the program has run, once per run identifier; planning and simulation never charge. Over MCP the same work is done by `postprocess_traced` (with optional `store_nc`), `trace_nc`, `verify_traced`, `record_run` and `tool_library` (an `update` with `set`/`remove` changes the library); NC is passed as `nc` text or `nc_asset_sha256`.

Standalone projects have no operation IDs. Changing a path, depth or setup makes `current.stale` true in `trace-nc --project` even when `stale_operations` is empty. If several revisions produced the same NC, use `open-jcam trace-nc part.ngc` to check the project and physical tools. For revision 1, run `open-jcam verify-traced part.ngc --revision 1` and, after machining, `open-jcam record-run part.ngc --run A --revision 1`. Over MCP, pass the integer `revision`. Verification and new runs require this choice when multiple revisions match. Retrying a run ID never charges twice or moves the run to a different revision.

**Machine commissioning records**　`open-jcam commission <record.json> [--save]` (MCP `commission_machine`) checks the measurements taken on a real machine; [examples/commissioning.record.json](examples/commissioning.record.json) shows the format with sample values. A record names a profile in the machine library (`profile_id`) or carries one (`profile`), with the controller family, model and version, axis direction checks (commanded and observed moves), measured travel, rotary centre probe points, work zero checks, OEM M codes and I/O, measured tool offsets, and the dry runs and test cuts. Each item is reported as pass, fail or missing: the controller family must match the profile's post; a reversed or out-of-tolerance axis, a park position outside the measured travel, probe points off one circle and a work zero out of tolerance fail. Dry runs and test cuts count only with NC from the revision library (made by `post-traced`) whose revision used the same post and the measured machine settings; a test cut also lists its measured deviations and tolerance. The machine is commissioned when every item passes. With `--save` and no failed item, the record is stored as an asset, the measured profile goes to the machine library with a `commissioning` summary, and the offsets go to the physical tool library. Save after measuring, post the dry run and test cut with that profile, then add their results to the record and check again.

Both directions of the same row use the projection on positive X or positive Y to define the direction of travel. In the local tangent plane, the tangents of the two set angles are the tilt components, and the tool axis is then normalized. The engine takes the upward normal of the highest triangle directly below each XY position; on shared edges at the same height it takes the first face in input order, and between positions the axis rotates by spherical interpolation. This strategy covers top surfaces visible from +Z; sidewalls, undercuts, exact contact normals on native B-rep faces and automatic obstacle avoidance belong to later strategies.

Using the ball center C of the original ball envelope path as reference, the tool tip after reorientation is C − r × tool axis. The engine inserts positions along the straight ball-center line to keep the ball-center deviation caused by "linear tool-tip interpolation plus spherical tool-axis interpolation" within 0.0005 mm. Each segment's upper bound is estimated as r × θ² / 8, where θ is the angle between the end tool axes in radians. This value only describes the geometric interpolation error of an ideal ball. When fixtures are specified, conservative bounding boxes of the tilted ball, shank and holder over each whole segment are checked; overlaps report the position, component and fixture name, and may include combinations that actually still have clearance. Shank-to-workpiece contact, full machine components, controller interpolation and machine accuracy still need verification; per-axis velocity and acceleration limits are handled by the LinuxCNC five-axis post (see below). A single five-axis motion document is limited to 1,024 positions.

The `orient` command accepts a surface project. The output contains motion, samples, the ball-center deviation bound and the maximum sampled rotation. An MCP client can call surface_motion_schema first, then pass the project to plan_surface_motion. Pass the returned motion to simulate_ball_stock to verify a job with stock. The equivalent command-line workflow is as follows.

```sh
open-jcam orient examples/freeform.orientation.json > result.json
jq -c .motion result.json > motion.json
open-jcam volume motion.json
```

The double-curvature test piece consists of 24 triangles and uses a Ø4 mm ball tool. With the example's 5° lead and −6° side tilt, 77 original move points are subdivided into 104 positions, the A/C solution produces 166 samples, and the in-segment ball-center deviation bound is 0.000377 mm. Simulated with 0.5 mm voxels and positioning retracts, the removal is 338.750 mm³, and three retract segments touch the remaining stock. The workbench lists positions 14, 29 and 59 counting from 1; the JSON arrays count from 0.

## Simultaneous five-axis RTCP

Simultaneous five-axis machine profiles must use a controller RTCP that matches the post. Older profiles can be re-saved and applied under "Machine profiles". When LinuxCNC is selected, the workbench fills in "Controller RTCP · LinuxCNC XYZAC". Part post-processing uses tool-tip XYZ and A/C orientation in workpiece coordinates, uses the controller's tool length table with G43 H, enables M428 for simultaneous toolpaths, and cancels it with M429 before returning to machine-axis positioning. The digital twin reads back the compensated machine-axis trajectory, checks travel and machine and fixture collisions, and computes stock removal along the same trajectory.

This reference configuration uses an A/C table with a common rotation center, LinuxCNC `xyzac-trt-kins` and the matching M428/M429 remap. Part projects for the CLI and MCP use `machine.tcp: "linuxcnc_xyzac_trt"` and choose the `linuxcnc` post. The real machine's axis directions, rotation center, setup, tool length and park position still need machine acceptance. [LinuxCNC reference configuration](docs/SDD.zh-TW.md#2026-12-03-五軸同動-rtcp-要求)

Part projects for Mitsubishi M800V/M80V can choose "Controller RTCP · Mitsubishi M800V/M80V Type 1", corresponding to `machine.tcp: "mitsubishi_m800v_type1"` and the `mitsubishi` post. Simultaneous sections select tool length compensation with G43.4 and use G94, then cancel with G49 and restore the same tool length before returning to machine-axis positioning. On the real machine, check the table coordinates, rotary interpolation and tool length switching parameters. [Mitsubishi reference configuration and acceptance](docs/SDD.zh-TW.md#三菱-m800vm80v-type-1-rtcp)

Part projects for FANUC 30i/31i/32i Model A can choose "Controller RTCP · FANUC 30i Type 1", corresponding to `machine.tcp: "fanuc_30i_type1"` and the `fanuc` post. First enter the measured tool length of every tool used in the part tool library. G43.4/G49 use different Z coordinates to keep the spindle position from before the switch, and the twin readback verifies tool length, setup and rotation. [FANUC reference configuration and acceptance](docs/SDD.zh-TW.md#fanuc-30i31i32i-model-a-type-1-rtcp)

Part projects for Siemens SINUMERIK 840D sl can choose "Controller RTCP · Siemens 840D sl TRAORI", corresponding to `machine.tcp: "siemens_840d_traori"` and the `siemens` post. Programs use TRAORI/TRAFOOF and reselect the setup zero and D offset after switching. Zero offset groups 5 and 6 map to G505/G506. Before running, check the machine's TRAORI kinematics settings and ORIAXESFR support. [Siemens reference configuration and acceptance](docs/SDD.zh-TW.md#siemens-sinumerik-840d-sl-traori-rtcp)

## LinuxCNC five-axis post and NC cutting simulation

Choose "Five-axis surfacing" with LinuxCNC and expand "Five-axis NC and readback". After "Generate LinuxCNC draft" you can see the XYZAC and G93 F value of each block, the total commanded time and the in-segment deviation bound. "Download verified NC" saves a .ngc file. "Load NC text" reopens a program already output for the same project; after editing the text, read it back again. The reader accepts this release's explicit modes and the subset in which every block has all axis words and F. If you change axis positions, feeds, spindle or modes, the system reports a mismatch. With other dialects you can still plan five-axis orientations.

Projects with stock can run "Simulate remaining stock from NC". The simulation computes forward kinematics from the machine axis values in the text, rebuilds the ball center at each segment's start, end and midpoint, and sweeps voxels according to the cutting/positioning segments marked in the project. The result gives sections, the removal and the **actual NC line numbers** of positioning contacts. Selecting a line number returns to the program text. The material model is limited to an ideal ball, and values depend on the grid resolution.

| ac_post option | Default | Effect on output |
|---|---:|---|
| linear_mm_min | 3000 mm/min | Commanded rate limit for each of X, Y and Z |
| rotary_deg_min | 900 °/min | Commanded rate limit for each of A and C |
| link_mm_min | 1200 mm/min | Tool-tip rate for positioning segments. Entry and cutting use the surface project's entry feed and cutting feed |
| min_block_s | 0.02 s | Shortest commanded time allowed for each G1 block |
| interpolation_mm | 0.00045 mm | Whole-segment deviation limit in the model, settable from 0.00001 to 0.00045 mm. Results over the limit subdivide the affected positions, with at most 20,000 axis samples per operation |
| axis_velocity | not set | Per-axis velocity limits, for example `{"X":2000,"C":3600}`. X, Y and Z in mm/min; A and C in °/min. Axes left out use linear_mm_min or rotary_deg_min |
| axis_acceleration | not set | Per-axis acceleration limits. X, Y and Z in mm/s²; A and C in °/s². When set, each block computes each axis's shortest time from the trapezoidal or triangular speed profile of an exact stop |
| singularity_cone_deg | 2° | Blocks where the angle between the tool axis and the C axis is within this range while C turns are treated as singular. Blocks where A crosses 0° also count |
| singularity_policy | axis_limited | `axis_limited` lowers that block's tool-tip feed by the C-axis velocity and acceleration limits and lists it in the report; `reject` stops generating NC at the first singular cutting block |

**Virtual machine contract.** This dialect uses independent XYZAC axes, A/C without wrap-around, a shared rotation center and a +Z spindle. The post already accounts for the table geometry; the controller uses an identity/trivkins mapping, G54 coordinates align with the virtual machine axis origin, and the default G52/G92 offsets and XY coordinate rotation are zero. The program specifies G97 constant speed, mm, absolute coordinates, tool length and radius compensation cancelled, and a single tool already loaded. The program lists the first G0 orientation and assumes the machine is already there before starting; the readback report's initial_xyzac can be used for a start-up check. The approach before the first orientation, on-machine alignment and real-machine interlocks must be planned separately for the specific machine.

**Interpolation and time.** After entering G93, linking, entry and cutting all use full G1 XYZAC F, with G61.1 exact stop on every block. F means "how many of this block can be completed per minute". Each block takes the longest time required by the tool-tip feed, the five axis velocity limits and the minimum block time. When axis_acceleration is set, each axis's shortest time assumes it starts and ends at rest: 2√(d/a) when the move is too short to reach the velocity limit, otherwise d/v + v/a. The reported seconds are the nominal time of all G93 blocks; without acceleration limits, the real cycle time is also affected by the controller's acceleration. Spindle start/stop and controller look-ahead are not included.

The readback report's `motion_limits` lists the velocity model (`average_velocity` or `rest_to_rest_exact_stop`), the number of blocks whose tool-tip feed was lowered by axis velocity or acceleration limits, the lowest actual tool-tip feed ratio among cutting blocks, the highest peak velocity of each axis, the number of singular blocks and how many of them cut, and the largest single-block C rotation inside the singular zone.

The post converts "straight tool-tip motion with spherical tool-axis interpolation" into linear machine-axis commands. For each block, it bounds the maximum deviation from the tool-tip chord using the second derivative of the forward kinematics along the straight machine-axis path, adds the tool-axis direction deviation times the ball radius (or the full axial length when a holder is set), and accounts for rounding to eight decimal places. The original fixture bounding boxes reserve another 0.00045 mm. This bound describes the additional geometric error introduced by the post; the original mesh approximation, operation allowance and the ball planning's own error are counted separately.

```sh
open-jcam post examples/freeform.orientation.json > posted.json
jq -j .nc posted.json > freeform.ngc
open-jcam verify examples/freeform.orientation.json --nc freeform.ngc
open-jcam simulate-nc examples/freeform.orientation.json --nc freeform.ngc
```

The release archive includes examples/freeform.ngc, which can be loaded directly to read back the double-curvature example. An agent can use postprocess, verify_nc and simulate_nc_stock in turn. Release acceptance reads the double-curvature example with LinuxCNC 2.9.4's independent rs274 interpreter, checking exact stop mode, the start position, the XYZAC of all 1,020 feed blocks and the program end. The total commanded time is 57.988 s and the in-segment deviation bound is 0.00044646 mm. The 0.5 mm voxel model measures 338.750 mm³, and 7 NC blocks report positioning contact, corresponding to 3 retract segments in the original operation. Set the RS274 environment variable to the independent interpreter's executable path to rerun that acceptance test. Full machine collision checking, real-machine axis direction and zero calibration, on-site cycle time and an OEM digital twin remain for later acceptance.

## Native engine, CLI and MCP

Rust uses the stable toolchain (1.89 or later) and builds from the project root. The native executable is `rust/target/release/open-jcam` (`open-jcam.exe` on Windows); `open-jcam` in this document means that executable, so add it to PATH or write the full path. `--features occt` links Open CASCADE; the first build takes about 20 minutes.

```sh
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
open-jcam plan examples/slot.project.json
open-jcam simulate examples/slot.project.json
open-jcam post examples/slot.project.json
open-jcam solve examples/five-axis.motion.json
open-jcam volume examples/five-axis.motion.json
open-jcam audit examples/xyzc.sequence.json
open-jcam verify examples/slot.project.json --nc path/to/draft.nc
open-jcam mcp
```

post's result object contains the nc text and the extension. verify's --nc parameter accepts a plain-text NC file. The MCP client configuration is below; set command to the absolute path of the native executable.

```json
{"mcpServers":{"open-jcam":{"command":"/path/to/open-jcam","args":["mcp"]}}}
```

Agents that register a command without arguments (such as Hermes) can register `open-jcam-mcp`: copy or link the executable under that name and it runs as the MCP server, with the same tools as `open-jcam mcp`. The old Python package and Python MCP are archived in `legacy/` and no longer installed.

| Machining task | MCP tools |
| --- | --- |
| Query capabilities, methods and project formats | `list_capabilities`, `machining_methods`, `project_schema`, `part_schema` |
| Import or compare CAD, get cutting conditions | `import_step`, `import_iges`, `import_stl`, `import_hypermill`, `compare_cad_geometry`, `machining_materials`, `recommend_cutting_data` |
| Plan toolpaths, estimate machining time | `plan_toolpath`, `estimate_machining_time`, `surface_schema`, `surface_motion_schema`, `plan_surface_motion`, `prepare_native_face`, `prepare_adaptive_pocket`, `toolpath_report` |
| Simulate cutting, check stock removal | `inspect_part`, `simulate`, `stock_history`, `exact_stock`, `simulate_ball_stock` |
| Check rotary table motion and mill-turn interlocks | `table_motion_schema`, `solve_table_motion`, `calibrate_pivot`, `millturn_schema`, `audit_millturn` |
| Output and read back NC, simulate removal from NC, replay outside G-code | `postprocess`, `verify_nc`, `simulate_nc_stock`, `replay_rotary_nc`, `replay_gcode` |
| Read and write local workpiece revisions, migrate old formats | `project_revision`, `migrate_project` |
| Revision tracing and physical tools | `postprocess_traced`, `trace_nc`, `verify_traced`, `record_run`, `tool_library` |
| Machine commissioning records | `commission_machine` |
| Register assets and read chunks | `store_asset`, `get_asset` |
| Submit, query and cancel long jobs | `start_job`, `get_job`, `cancel_job` |

The `request` of `compare_cad_geometry` and the CLI's `compare-cad` share `previous`, `current`, `faces` and `edges`. The first two carry `kind`, `sha256` and `exchange_base64` or `exchange_asset_sha256`, optionally with `exchange_placement`. Each selection returns `matched`, `changed` or `ambiguous`, and only a unique match includes the new version's ID.

To plan a whole part, pass the full workpiece JSON as the `project` parameter of `plan_toolpath`. For readback, give `verify_nc` the same project and the `nc` text returned by `postprocess`.

For a `kind=part` project, call `inspect_part` with the project in `project`. The default response lists operations and the trace count, preserves the full simulation including issues and coverage, and includes the schedule for paired channels. Set `include_trace` to `true` for the complete plan. Check `simulation.issues` and `simulation.coverage` before posting. For large projects use `start_job` with `command` set to `inspect-part`.

Run `open-jcam inspect-summary examples/arc.part.json` to get the workbench export summary. Supply `--nc FILE` or `--nc-asset SHA256` to check a program. In MCP, `inspect_part` with `summary_only: true` accepts a `part` or `lathe` project and an optional `nc` or `nc_asset_sha256`. Omit `include_trace` in this mode.

`completed` means the computation finished. Check `verdict`, `readback.status` and `scope.not_checked` separately. `events.count` includes all events and `events.listed` counts retained records. Without NC, `readback.status` is `not_checked`. A `passed` verdict applies only to the modeled checks performed. The summary does not authorize running a machine.

| Preview | MCP input |
| --- | --- |
| XYZ stock | `stock_history` accepts `playback` and `preview_pitch_mm`. |
| Standalone `.lathe.json` section | `simulate` accepts `preview_pitch_mm`. |
| Verified NC stock | Pass the project and NC to `replay_rotary_nc`. Set `preview_pitch_mm` for milling voxels or `preview_grid` for chuck stock, for example `[48, 64]` radial and axial bins. |

These settings apply to one request. The engine retains the project's toolpath and NC checks.

When calling `start_job`, pass `request_id`, `command`, and either the full `project` or a specific `revision`, but not both. The command can be `plan`, `inspect-part`, `simulate`, `estimate-time`, `post`, `replay-nc`, `exact-stock` or `toolpath-report`. The following parameters generate NC for revision 2 of the existing workpiece `shaft`.

```json
{"request_id":"shaft-r2-nc","command":"post","revision":{"project_id":"shaft","revision_number":2}}
```

Use the returned `job_id` to query or cancel. With a specific revision, both the status and the result carry `source_revision`. When the workpiece is saved as a new revision, the job keeps using the original revision. When the engine reports progress, `get_job` includes the latest `progress.stage`, `done` and `total`; the counts refer to the current stage, and completion is given by `state`. Each MCP service runs at most two jobs at once, and retrying with the same key and source in the same service session reuses the original job.

With a specific revision you can add `"retain":true` and note the returned `job_id`. The background job continues after the MCP service closes and keeps its completed, failed or cancelled result. After reopening the MCP server with the same `OPEN_JCAM_DATA_DIR`, you can query or cancel it by the original ID. Retrying the same workpiece with the same `request_id`, revision and command returns the same job. If the computation process exits unexpectedly, or a Windows client ends the whole process group on shutdown, the next query recomputes from the original revision. Records are stored in `jobs/` in the data directory, by default `.open-jcam/jobs/` under your home directory.

`start_job` and `get_job` can set `result_mode`. `summary` returns only the state and progress. `assets` provides `result_assets` on completion, listing the UTF-8 byte count of the full report and its SHA-256 assets in order. Read each chunk with `get_asset`, concatenate the raw bytes, then parse the JSON. The default `inline` embeds the report.

### Pass CAD and NC by SHA-256

The CLI can register a local file with `asset-put examples/sloped-plate.step`. The MCP tool `store_asset` takes `data_base64` and also returns the `sha256` and size. Within the same data directory, the CLI, MCP and the local workbench can use these assets, and identical content shares one file. A single asset is limited to 32 MiB.

- When importing STEP/IGES, pass `asset_sha256` and, if needed, `source_name`. The import result keeps the topology and `exchange_asset_sha256`, which can be saved in the workpiece JSON. The local workbench can use that reference to retessellate surfaces, and exact stock removal reads back the original solid.
- When calling `postprocess`, set `"store_nc":true` to get `nc_asset` and the readback report. Pass its `sha256` as `nc_asset_sha256` to `verify_nc`, `replay_rotary_nc` or `simulate_nc_stock`. The CLI readback commands also support `--nc-asset SHA256`.
- When you need the raw bytes, call `get_asset` with `sha256`, `offset` and `max_bytes`. It returns a base64 chunk and the next `next_offset`; `null` means the end has been reached. At most 256 KiB per call.

Asset files live in `OPEN_JCAM_DATA_DIR/assets/` or the default `.open-jcam/assets/`. To reread the original CAD from a workpiece's asset references on another computer, bring the corresponding asset files along. The existing embedded-file format still opens.

## Model and limitations

- Workpiece projects are based on setup coordinates and stock, and can configure tools, holders, machine components and fixtures. Without a model, a specified block can be used for virtual machining and pass-by-pass removal. Exact mode computes solid differences with the linked Open CASCADE, and finished-part deviation checks use closed STEP or IGES.
- The virtual architecture for simultaneous five-axis uses an outer A about X and an inner C about Z, sharing the configured rotation center. Readback for supported controller RTCP recomputes the machine-axis trajectory and checks travel, fixture collisions and remaining stock. The real machine's rotation center, controller compensation, servos and OEM interlocks are subject to machine acceptance.
- Part post-processing can arrange tool changes, offsets and M codes for the selected machine. GRBL uses the original single-tool XYZ subset, and the mill-turn example uses virtual LinuxCNC XYZC. Other controller versions, available motion modes and the corresponding acceptance entry points are listed in the specification. [SDD](docs/SDD.zh-TW.md)

## Rebuild and verify

The product only needs Rust 1.89 or later and no Python; the offline workbench and the browser tests also need Node.js. GitHub Actions checks the engine and Open CASCADE on Windows during development and adds Linux and macOS before release. [Integration acceptance](https://github.com/isaacjackyang/Open-JCAM/actions/workflows/verify.yml)

```sh
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
cargo test --release --features occt --manifest-path rust/Cargo.toml
rustup target add wasm32-unknown-unknown
cargo rustc --crate-type=cdylib --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
npm ci
npm run build
```

The workbench output is dist/Open-JCAM-Setup.html. `node scripts/package-release.cjs` packs the built executable into this platform's release archive (in `dist/release/` by default), `node scripts/check-release.cjs <archive> [SHA256SUMS]` unpacks it and runs the M1 check above, and `node scripts/third-party.cjs --check` confirms that every crate the native engine links has a license notice (`--write` regenerates `THIRD-PARTY/Rust-crates-native.txt`). `cargo test` (in `rust/`) runs the Rust integration tests and the language-neutral files in `acceptance/` against the built native executable; with `--features occt` it also runs the STEP/IGES and B-rep cases. Browser integration tests run on Node Playwright Chromium against the offline page and `open-jcam serve`, with no Python: after `npm ci` and `npx playwright install chromium`, run `node tests/browser/run.cjs`, optionally with names to run a subset; CHROMIUM selects an installed browser and OPEN_JCAM_ENGINE the executable. The machining recipes are in `rust/recipes/*.recipe`, written in a small Python-syntax subset that `build.rs` (`rust/build/recipes.rs`) compiles and embeds at build time; an unsupported construct fails the build with the file and line, and `cargo test --test recipe_compiler` checks the compiler. The old Python package, tests and scripts are only archived in `legacy/`, and CI fails if a Python file appears outside `legacy/`.

Software acceptance covers analytic straight slots, overlapping cuts, metric and inch readback for five dialects and malformed NC, A/C inverse and forward kinematics round trips, indexing motion locks, travel, ball sweeps and solid sections, mill-turn interlocks, and the MCP server. The example straight slot's analytic value is 536.548668 mm³, and the 0.1 mm grid gives 536.560 mm³.

## License

Open-JCAM's own source code is licensed under [Apache-2.0](LICENSE) and free for commercial use. We invite employers and employees to sign the separate [Progress License profit-sharing agreement](PROGRESS.md#progress-license). A company that signs must pay its employees the agreed additional share when it earns a profit in the covered year. Using the software does not require signing.

The `THIRD-PARTY/` directory in each release contains license notices for Open CASCADE, three.js and Ajv in the offline page, the Rust crates of the WebAssembly build (`Rust-crates.txt`), and the crates and SQLite that only the native executable links (`Rust-crates-native.txt`). The Windows archive adds a note on the Visual C++ runtime. CI checks on every build that the notices cover all linked crates.
