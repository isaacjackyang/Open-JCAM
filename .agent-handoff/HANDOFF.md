# 實作交接（Codex）
狀態：尚未送審

- 任務為審視專案、修正流程與程式錯誤，改善 UI。依 Jack 後續指示自行判斷調整。
- 基準為 local-wip 分支 ff1706d39285bab15a1ad52ccddabff2b99d583a。沒有暫存、提交或推送。
- 未暫存的工作台改動包含 ui/index.html、editor.js、workpiece-project.js、parts.js、cad-project.js、feature-tree.js、hypermill-import.js、twin-view.js、locales/en.json 與重建的 dist/Open-JCAM-Setup.html。另需檢查未追蹤的 ui/twin-stage.js。
- 測試與 CI 包含 .github/workflows/verify.yml、tests/browser_{cutting,fixture_scene,language,parts,step,visual_guides}.py、tests/native_spline_fixture.py、tests/test_cad_rebind.py，另新增未追蹤的 tests/browser_workspace.py。
- 開始前即有 ui/cad-project.js、feature-tree.js、twin-view.js、viewport.js 及未追蹤的 twin-stage.js。保留其 3D 視圖工作，viewport.js 沒有追加變更。完整 diff 包含這些既有修改。排除 .agent-handoff/、.venv/、dist 下的測試資料與預覽圖。
- 重點為匯入和新建時確認未儲存內容、隔離不同工件修訂與草稿、避免非同步計算覆蓋後續編輯、修復建置缺字與導覽、調整數位雙生圖層、座標和時間軸。
- Windows 測試使用專案 .venv、PYTHONUTF8=1、PYTHONPATH 為專案根目錄，CHROMIUM 指向本機 Playwright Chromium。cargo build --release --locked --manifest-path rust/Cargo.toml 及 cargo test --locked --manifest-path rust/Cargo.toml 通過 8 項。python -m unittest discover -s tests -v 共 194 項，152 通過、42 跳過。python tests/platform_kernel.py 通過 Python 與 Rust 的 STEP、IGES 和精確去料。npm run build 重建兩次一致，git diff --check 通過。
- 優先檢查旋轉裝夾的 3D 顯示、同名工件分離與尚未套用的刀路。僅以虛擬工件和本機服務測試，未操作實機，未執行 LinuxCNC 參考解譯器、其他作業系統或遠端 CI。
- 測試期間逐一執行 python tests/browser_*.py（各自啟動）共 20 組，修正後均通過。最終版重跑 workspace、parts、language、project_revision、visual_guides、feature_tree、telemetry、workpiece、flow。畫面見 dist/start.png、dist/twin.png 及 dist/small.png。

## 2026-12-12 車床四項增補

- 仍在 local-wip，基準 ff1706d39285bab15a1ad52ccddabff2b99d583a，未暫存、提交或推送。保留上段的既有修改，排除 .agent-handoff/、.venv/ 及 dist 中的本機測試紀錄和預覽。沒有呼叫其他模型，未連線加工機。
- 本輪核心變更含 axiscam/{capabilities.json,part.schema.json,flow_recipes.py,rotary_fixtures.py,parts.py}、rust/src/{parts.rs,recipes.json}、schemas/setup.schema.json。XZ 和 XZC 有獨立機型，會檢查停機及繞行後的缺軸運動，圓棒可留夾持段。Python 和 Rust 會依整件虛擬後處理重建回讀軌跡。驗收請留意直徑與半徑、進給與同步導程、PLC 等待、刀位換刀次數、旋轉治具。
- 本輪工作台修改含 ui/{axes,cad-project,editor,feature-tree,fixture-scene,machine-profiles,part-forms,parts,twin-view,workpiece-project}.js、ui/index.html、ui/locales/en.json、scripts/build-editor.cjs、dist/Open-JCAM-Setup.html。未追蹤的 ui/twin-stage.js 新增車床預設視角和刀位顯示。本輪新增未追蹤 ui/lathe.js、examples/{xz,xzc}-sleeve.part.json、tests/{test_lathe,browser_lathe}.py。更新 README.md 和 .github/workflows/verify.yml。
- 操作範圍為離線整件專案。機台的可視外觀僅示意，碰撞只依已配置配對。車削母線轉為尺寸點列，改版後需重新選取。非 LinuxCNC 的 JCAM_WAIT 是虛擬 PLC 等待，沒有實機 PLC、控制器或刀補驗收。獨立交接事件檔仍限 XYZC。
- 以上段 Windows 環境執行 python scripts/compile_recipes.py、cargo build --release --locked --manifest-path rust/Cargo.toml --bins、cargo build --release --locked --lib --target wasm32-unknown-unknown --manifest-path rust/Cargo.toml 和 npm run build，重建 HTML 與 recipes.json 雜湊一致。執行 cargo test --locked --manifest-path rust/Cargo.toml 通過 8 項，git diff --check 通過。Cargo 有既有 Windows PDB 同名和 unused_mut 警告。一次原生檔案被測試鎖定，舊執行檔造成換刀計數比對失敗，待釋放及重建後重跑通過。
- python -m unittest discover -s tests 在新增車床測試前共 194 項，152 通過、42 跳過。最終分別以 -p test_lathe.py、-p test_cutting_conditions.py 重跑 4 項及 9 項通過。python tests/browser_lathe.py 在最後建置通過，含 38 組工法配置、兩種螢幕寬度、直徑編輯、越界、材料截面、慢轉切換、NC 匯出。測試證據在 dist/{unittest-lathe,verify-lathe,verify-cutting,tests-rust-lathe}.log。
- 測試期間另執行 20 支原有 tests/browser_*.py，全部通過。結果在 dist/browser-lathe-suite.txt。最後再驗證車床與 CAD 改版流程，含車床共 21 支瀏覽器腳本通過。離線 HTML SHA-256 為 A3D161EE4002451E95F8484DEBB8CD19EAAC5CD1E5DB570FAC12E28529D103AA。
