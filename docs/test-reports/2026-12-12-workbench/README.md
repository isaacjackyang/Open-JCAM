[回測試索引](../README.md)

# 共用工作台 · 2026-12-12

此輪以 Windows 本機工作台檢查 CAD、工件修訂、不同視窗寬度、工序與模擬切換，供後續三種機型共用。與 [同日車床增補](../2026-12-12-lathe/README.md) 的測試範圍重疊。

## 核心與執行環境

| 紀錄 | 可確認的結果 |
| --- | --- |
| [Python 逐項結果](logs/engine.log) | 194 項中 152 通過、42 跳過。37 項缺 FreeCAD 或 OCCT，5 項缺 LinuxCNC 參考解譯器。 |
| [未完成的 Python 輸出](logs/unittest.log) | 開頭有 Python 路徑警告，`test_direction.CutDirection.test_rust_parity` 記為 ERROR，末尾無彙總。完整紀錄中的同名測試為 ok。無法從這兩份輸出確定先後和根因。 |
| [車床輪共用測試摘要](../2026-12-12-lathe/logs/unittest-lathe.log) | 另一次相同計數，沒有逐項名稱。 |

交接摘要另記載 Rust 8 項通過、`python tests/platform_kernel.py` 檢查 STEP、IGES 和精確去料、兩次前端建置一致。這一輪未留各自的原始輸出，不能用車床輪的 Rust 日誌替代。當時未執行遠端 CI 或跨平台驗收。

- 開發基準為 `local-wip` 的 `ff1706d39285bab15a1ad52ccddabff2b99d583a`，工作目錄已有修改。
- 當時使用專案 Python 虛擬環境，`PYTHONUTF8=1`、`PYTHONPATH` 指向專案根目錄、`CHROMIUM` 指向 Playwright Chromium。
- 歷史指令為 `python -m unittest discover -s tests -v`、`cargo test --locked --manifest-path rust/Cargo.toml`，以及逐支執行 `python tests/browser_<名稱>.py`。

## 瀏覽器兩輪對照

第一輪的 20 支中，13 份明示通過、4 份只記錄 HTTP、3 份空白。交接摘要寫明 20 支修正後通過。同日車床輪有 [20 支結束碼清單](../2026-12-12-lathe/logs/browser-lathe-suite.txt)，最右欄依該清單填寫。HTTP 409 或 422 只表示某次請求的回應，整支腳本的結果以結束碼為準。

| 項目 | 工作台輪 | 工作台日誌 | 車床輪 | 車床輪結束碼 |
| --- | --- | --- | --- | --- |
| 資產引用 | [asset_ref.log](logs/asset_ref.log) | 僅服務請求 | [browser_asset_ref.log](../2026-12-12-lathe/logs/browser_asset_ref.log) | 0 |
| CAD 重新綁定 | [cad_rebind.log](logs/cad_rebind.log) | 僅服務請求 | [browser_cad_rebind.log](../2026-12-12-lathe/logs/browser_cad_rebind.log) | 0 |
| 材料與進給 | [cutting.log](logs/cutting.log) | 明示通過 | [browser_cutting.log](../2026-12-12-lathe/logs/browser_cutting.log) | 0 |
| IGES 與實體去料 | [exact_iges.log](logs/exact_iges.log) | 明示通過 | [browser_exact_iges.log](../2026-12-12-lathe/logs/browser_exact_iges.log) | 0 |
| 工序樹 | 空檔 | 無輸出 | 空檔 | 0 |
| 治具與組件 | [fixture_scene.log](logs/fixture_scene.log) | 明示通過 | [browser_fixture_scene.log](../2026-12-12-lathe/logs/browser_fixture_scene.log) | 0 |
| 整體流程 | [flow.log](logs/flow.log) | 明示通過 | [browser_flow.log](../2026-12-12-lathe/logs/browser_flow.log) | 0 |
| 沿面等距 | [geodesic.log](logs/geodesic.log) | 明示通過 | [browser_geodesic.log](../2026-12-12-lathe/logs/browser_geodesic.log) | 0 |
| 語系切換 | [language.log](logs/language.log) | 明示通過 | [browser_language.log](../2026-12-12-lathe/logs/browser_language.log) | 0 |
| 機台設定檔 | [machine_profiles.log](logs/machine_profiles.log) | 明示通過 | [browser_machine_profiles.log](../2026-12-12-lathe/logs/browser_machine_profiles.log) | 0 |
| 工法 | [methods.log](logs/methods.log) | 明示通過 | [browser_methods.log](../2026-12-12-lathe/logs/browser_methods.log) | 0 |
| 原生曲面 | [native_face.log](logs/native_face.log) | 僅服務請求 | [browser_native_face.log](../2026-12-12-lathe/logs/browser_native_face.log) | 0 |
| 整件專案 | [parts.log](logs/parts.log) | 明示通過 | [browser_parts.log](../2026-12-12-lathe/logs/browser_parts.log) | 0 |
| 工件修訂 | [project_revision.log](logs/project_revision.log) | 僅服務請求 | [browser_project_revision.log](../2026-12-12-lathe/logs/browser_project_revision.log) | 0 |
| 場景擺放 | [scene_placement.log](logs/scene_placement.log) | 明示通過 | [browser_scene_placement.log](../2026-12-12-lathe/logs/browser_scene_placement.log) | 0 |
| STEP 匯入 | [step.log](logs/step.log) | 明示通過 | [browser_step.log](../2026-12-12-lathe/logs/browser_step.log) | 0 |
| 主軸遙測 | 空檔 | 無輸出 | 空檔 | 0 |
| 圖解與視角 | [visual_guides.log](logs/visual_guides.log) | 明示通過 | [browser_visual_guides.log](../2026-12-12-lathe/logs/browser_visual_guides.log) | 0 |
| 工件流程 | [workpiece.log](logs/workpiece.log) | 明示通過 | [browser_workpiece.log](../2026-12-12-lathe/logs/browser_workpiece.log) | 0 |
| 工作台 | 空檔 | 無輸出 | 空檔 | 0 |

## 當時的畫面

| 檢查點 | 截圖 |
| --- | --- |
| CAD 排版 | [1440 × 900](screenshots/start.png)、[1366 × 768](screenshots/laptop.png)、[1100 × 740](screenshots/mid.png)、[390 × 844](screenshots/small.png) |
| 工序與操作 | [Face3 與 G54](screenshots/ops.png)、[快速網格初始毛坯](screenshots/sim.png)、[NC 計算中，匯出停用](screenshots/nc.png) |
| 雙生回放 | [899 個位置](screenshots/twin.png)，畫面顯示 0 干涉，已列配對只有 holder / vise |

[歷史截圖腳本](reference/shot.py.txt) 記載當時的視窗設定。截圖中的 Python 啟動提示屬當時版本。
