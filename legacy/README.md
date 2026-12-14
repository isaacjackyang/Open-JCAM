# 封存的舊 Python 檔（不再使用）

這個資料夾保存已被取代的 Python 檔，只供查閱與比對，CI、`START_UI.cmd`、`INSTALL_HERMES_MCP.cmd`、打包、建置與測試都不會執行或引用它們。SDD §12 G4 起，儲存庫在 `legacy/` 以外沒有 Python 檔，CI 會檢查。

| 資料夾 | 內容 | 取代者 |
| --- | --- | --- |
| `browser-tests/` | 23 支 `browser_*.py` 工作台瀏覽器測試與只供其中一支使用的 `feature_fixture.py`；原本以 Python Playwright 對 `scripts/open_workbench.py` 執行 | `tests/browser/*.test.cjs`（Node Playwright，對 `open-jcam serve` 執行），`node tests/browser/run.cjs` |
| `scripts/` | `make_bench_stl.py`（產生基準地形 STL）與 `bench_large_stl.py`（大型 STL 效能基準） | `scripts/bench-large-stl.cjs`（`--make` 產生逐位元組相同的 STL） |
| `axiscam/` | 凍結的 Python 核心（規劃、模擬、後處理、Python CLI、Python MCP、FreeCAD 工作程式）；工法配方模組已移成 `rust/recipes/*.recipe` | 原生引擎 `open-jcam`（`rust/`）；MCP 為 `open-jcam mcp` 或以 `open-jcam-mcp` 名稱執行，工具清單與契約錄於 `acceptance/golden/contract/mcp-tools.json` |
| `open_jcam/` | `open-jcam` 名稱的 Python 進入點 | `open-jcam` 原生執行檔 |
| `pyproject.toml` | Python 套件設定（`pip install .`） | 發行壓縮檔或 `cargo build --release --features occt` |
| `python-tests/` | 以 `unittest` 執行的 Python 對照測試 | `acceptance/` 驗收檔與 `rust/tests/*.rs`（`cargo test`） |
| `scripts/compile_recipes.py` | 把配方模組編譯成 `rust/src/recipes.json` | `rust/build/recipes.rs`，由 `build.rs` 在建置時編譯 `rust/recipes/*.recipe` |
| `scripts/open_workbench.py` | Python 版本機工作台主機 | `open-jcam serve`（`START_UI.cmd`） |
| `scripts/install_hermes_mcp.py` | Python 版 Hermes 註冊程式 | `INSTALL_HERMES_MCP.cmd`、`scripts/install-hermes-mcp.sh` |
| `scripts/import_topology.py` | 以 FreeCAD 輸出 STEP 拓樸 JSON | `open-jcam import-step` |
| `scripts/gen_codepages.py` | 產生 DWG 讀取用的 `data/codepages.bin` | 產物已入庫，不需重產 |
| `scripts/prepare_adaptive.py` | 以 FreeCAD Adaptive2d 預先準備自適應口袋刀路 | `open-jcam prepare-adaptive`、MCP `prepare_adaptive_pocket`（`rust/src/adaptive.rs`）；舊範例刀路在 `examples/adaptive-pocket.adaptive2d.method.json` |
| `scripts/import_surface.py` | 以 FreeCAD 把 STEP／STL 轉成獨立曲面專案 | `open-jcam import-surface`、MCP `import_surface_project`（`rust/src/surface_import.rs`）；STL、STEP、IGES 皆可，STEP／IGES 由內建 Open CASCADE 讀取 |

檔案保留移出前的原樣。它們以自身位置推算儲存庫根目錄並引用舊的 Python 主機，移到這裡後不能直接執行；需要時請從 git 歷史中原位置的版本取用。

---

Archived Python files that have been replaced: the frozen `axiscam` core, the Python CLI and MCP, the FreeCAD workers, the Python tests and the old scripts. Nothing in CI, the start scripts, packaging, the build or the test suites runs or imports them; they are kept unchanged for reference. Since SDD §12 G4 there is no Python file outside `legacy/`, and CI checks this. The FreeCAD adaptive pocket preparation is replaced by `open-jcam prepare-adaptive` and the STEP/STL surface project conversion by `open-jcam import-surface`.
