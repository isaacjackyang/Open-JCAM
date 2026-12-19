[回測試索引](../README.md)

# 銑床、車床、車銑複合全套重測 · 2026-12-19

本輪修正三個問題。工作台的資源選單現在能用 Esc 關閉。STEP 球冠含重複頂點時，匯入器會排除塌縮的三角形，等距與殘脊精加工可再次產生刀路。桌面服務也改用分塊傳輸，治具避讓回放與輸出的連線重設未再重現。

| 驗證層級 | 初測 | 修正版與補測 | 證據 |
| --- | --- | --- | --- |
| 瀏覽器 | 原有 70 支通過，新增情境另計 | 72 支不同腳本最終均通過，其中治具避讓曾逾時及中斷，修正後連跑 6/6 | [逐支結果與秒數](browser-tests.csv) |
| 工法試算 | 100 組量測 | 100 組與本輪初測逐欄一致，另測原生曲面 | [工法明細](methods.csv) · [原生曲面](logs/final-native.log) |
| 驗收案例 | 一般版 2,145 通過，82 項需要 Open CASCADE | 桌面版 2,227 通過，0 跳過，0 失敗 | [清單](acceptance-cases.csv) · [桌面驗收](logs/final-acceptance.log) |
| Rust 測試 | Cargo 一般版 241 通過，桌面版 245 通過 | 桌面完整重測 249 項通過，最後另測桌面服務的兩個入口 | [套件明細](rust-suites.csv) · [例外說明](#計數與限制) |
| 桌面幾何 | 9 個子測試有 2 個失敗 | 9 個子測試通過 | [初測](logs/platform-kernel.log) · [重測](logs/final-kernel.log) |
| 工具與發行檢查 | 11 項通過 | 正式頁雜湊吻合，11 項重測通過 | [初測](logs/node-tests.log) · [重測](logs/final-node.log) |

## 三種機型的檢查範圍

| 機型 | 工作區 | 工法與選刀 | 模擬與去料 | 後處理與回讀 |
| --- | --- | --- | --- | --- |
| 銑床 | 方料、裝夾、直槽、孔位、CAD 綁定 | 60 種離線試算、原生自適應開粗和原生球刀精加工 | 三至五軸座標、旋轉軸遙測、網格及精確去料 | 13 組一般後處理、4 組刀尖控制，檢查越界與竄改 |
| 車床 XZ | 390、1440 px，夾持 25 mm 擋下、8 mm 可建工序，Ø20 編輯後存 R10 | 8 種車削、切削條件、左旋雙線螺紋、換刀計時 | 主軸慢轉、剖面及回放。新工件 19 個位置、移除 200,100 格、0 個模擬問題 | 核對 4 種控制器、半徑與直徑、同步導程與夾持區限制 |
| 車銑複合 | 離線及本機服務測試圓棒、卡爪、C 軸孔位和保存 | XZC 14 種、XYZC 16 種，含動力刀及交接互鎖 | 兩通道同步、刀座位置、碰撞檢視、回退和去料 | 8 組單通道和 16 組虛擬雙通道，另從瀏覽器下載及核對 8 份單通道 NC |

- [銑床、車床與車銑操作](logs/final-machines.log) 涵蓋建件、刀具、模擬、後處理及工作區切換。[車床工件](logs/final-lathe.log) 在 XZC 及 XYZC 各測 Siemens、FANUC、三菱及 LinuxCNC。每種機型依序為 149、143、143、224 行，下載後由原生引擎驗證。
- [工法輸出](logs/final-methods-detail.log) 前 60 列是離線銑床，桌面另跑 `mesh_adaptive` 和 `mesh_steep_shallow`。後者與離線重複。加上獨立測試的 `native_ball_uv`，銑床有 62 種不同工法。
- 另有 XZ、XZC、XYZC 共 38 組。每組從新建虛擬工件和標準刀庫開始，徑向 24 格、軸向 32 格。逐組產生 NC 並以實際輸出回讀，檢查刀位與移除格數大於零、缺軸移動與模擬問題均為零。移除格數取決於取樣設定。
- 可與上輪核對的 [60 組銑床](../2026-12-19-milling/logs/mill-check2.log) 刀號、軌跡點、行數，以及 [30 組車銑](../2026-12-19-mill-turn/logs/mt-initial.log) 刀號、軌跡點、去料格數均一致。`matched_prior_columns` 空白表示缺少同格式舊資料。雙通道輸出為虛擬 `.dual.jsonl`。

## 三項修正與重測

### 工作台選單

開啟「機台資源與工具」後按 Esc，選單仍停在畫面上。[原頁重現紀錄](logs/workspace-before.log) 保存了第一個失敗位置。`ui/editor.js` 現在會收合選單並把焦點移回開關。新測試在 390、768、1100、1366、1440 px 各執行兩次，分別從開關和按 Tab 到第一個項目後關閉。另測未完成的計算、未儲存草稿、換檔、模擬圖層對位與材料回放。

[預覽建置](logs/preview-01.log) 和 [預覽重測](logs/workspace.log) 保留了測試調整過程。完成模擬時進度條依設計收合，腳本改查仍可見的完成文字及進度值 100。最終以正式離線頁重跑，見 [工作台批次](logs/final-workflow.log)。

### STEP 球冠

`examples/TEST.step` 在預設弦差 0.05 mm 下，球冠 Face7 的索引 668 有兩個頂點座標完全相同，等距與殘脊加工都被判為退化加工面。檢查全模型時，在凹面 Face8 的索引 4270 也找到一個。索引從 0 開始。

`rust/occt/bridge.cpp` 讓直接傳送與快取的網格採用相同的有效三角形序列，只移除邊的兩端三維座標完全相同的三角形，重新計算數量並移除未引用的快取頂點。若某一面無有效三角形，匯入會回報錯誤。加工規劃器原有的垂直面檢查維持生效。若舊專案仍引用含退化面的網格，須重新匯入原始模型並重新產生刀路。

| 比對項目 | 修正前 | 修正後 |
| --- | --- | --- |
| 0.05 mm，全模型／球冠／凹面三角形 | 6,536／1,947／4,304 | 6,534／1,946／4,303，全部有效三角形的座標與順序一致 |
| 等距精加工 | 規劃遭拒 | 直接傳送 2,210 個移動、快取 2,218 個。由快取切削點到最近直接傳送切削線段的最大距離約 0.00000982 mm，低於測試門檻 0.01 mm |
| 殘脊精加工 | 規劃遭拒 | 快取路徑 5,009 個移動，回報殘脊上限 0.3 mm |
| 0.001 mm，全模型／徑向驅動三角形 | 213,378／52,970 | 213,376／52,969 |
| 徑向切削／最高 Z／第 40 步精確去料 | 3,733 段／0.014512 mm／17.678188 mm³ | 三項一致 |

[初次幾何比對](logs/geometry-comparison.log) 只預計球冠有一個頂點重複的三角形，因凹面也有一個而停止。[全模型核對](logs/geometry-all-faces.log) 逐面確認各減一個，保留模型邊界、邊、面編號及所有有效三角形，另確認垂直三角面仍遭拒絕。[桌面幾何重測](logs/final-kernel.log) 同時涵蓋含中文路徑的 STEP、IGES、直槽精確體積、跨程序重讀與徑向精加工。Node.js 將父測試也列入總數，表中只計 9 個子測試。

### 治具避讓後切換輸出

在 [CAD 回歸](logs/final-cad.log) 中，`fixture-scene` 的去料畫布未在預設 5 秒內出現。測試改用與非同步運算相符的 60 秒上限，仍要求畫布可見、避讓有效且下載的 NC 繞過壓板。接著 [三次重跑](logs/final-fixture.log) 都出現畫布，其中兩次在切到輸出時收到 `network error`。[連線追蹤](logs/fixture-network.log) 顯示回放與輸出檢查曾發生 `ERR_CONNECTION_RESET`。

1. 先將桌面服務每 150 ms 的斷線探測改為非阻塞讀取，探測後恢復阻塞模式。[第一版仍有 2/6 失敗](logs/host-fixture.log)，無法單靠這項修改解決。
2. 在 `rust/src/serve.rs` 對原生運算與匯入的串流回應加上 HTTP 分塊長度及結束標記，完成後關閉寫入端。另測多次探測後能回傳內容及偵測斷線，並檢查排隊中的每個請求都只收到一份完整結果。
3. [治具避讓連跑 6/6](logs/http-fixture.log)，畫布就緒耗時 132 至 298 ms。[另追蹤 4/4](logs/http-network.log) 沒有再發生連線重設或輸出失敗。瀏覽器仍記錄 10 筆 `ERR_ABORTED` 事件，四次操作都完成匯入、模擬、NC 下載與避讓檢查，尚未確定這些事件的成因。[佇列與取消](logs/http-queue.log) 連跑三次通過。

完整重測使用選單與 STEP 修正後的版本，72 支不同腳本中 71 支通過。最後的桌面服務修正只針對受影響流程補測，含 [兩個 CLI 入口](logs/http-rust.log) 共 10 項通過、[8 支瀏覽器腳本與車銑桌面服務](logs/http-retest.log) 和上述治具、佇列測試。72/72 採每支腳本最後一次結果，沒有在最後一次服務變更後重跑整套。

## 計數與限制

- **瀏覽器**完整重測時共用同一份離線頁和桌面執行檔，後續只更換桌面服務，針對受影響流程重測。初測、補測和修正後的執行次數分開，分母按腳本檔名去重。`browser-tests.csv` 的每列是一支腳本，重複執行的欄位以 `|` 分隔，同位置的結果、秒數及日誌對應同一次執行，空白表示該批未執行。初測欄只列原有 70 支。篩選器按檔名片段比對，工作台群組另選到 `compound-workspace`、`twin-workspace` 和 `lathe-workpiece` 三支重複腳本。秒數取自各腳本的計時，批次並行，日誌起訖可能包含等候建置的時間。
- **驗收**的 2,227 個案例共用一個 Rust 測試入口。CSV 取自同批案例定義，`case_id` 按檔案相對路徑和測試 ID 組合，執行日誌提供整批結果。包含上次去重後的 348 個車銑篩選案例、8 個銑床 A12 案例，以及車床早期 9 項切削條件對應的 142 個命令案例。共用工法目錄涉及多種機型。各組計數不可相加。
- **Rust** 依 Cargo 回報彙總。一般版遇到需 Open CASCADE 的測試可能提早返回，另由桌面版執行這些情境。桌面版兩個 CLI 入口各忽略一次寫入 `examples/lathe-shaft.step` 的同一個範例產生器。修正版將驗收入口拆到另一批，`final-rust.log` 的 1 個 filtered out 可在 `final-acceptance.log` 查到。一般版後補的 4 項 XZ 測試另見 [一般版補測](logs/final-standard-xz.log)。
- **獨立解譯** [環境檢查](logs/rs274.log) 顯示沒有設定 `RS274`，故 Cargo 對 `linuxcnc_canonical_motion` 回報的 ok 只代表提早返回。隨後在暫存環境使用獨立 LinuxCNC RS274 解譯器，重新執行同一個五軸加工案例。[補測 1/1](logs/rs274-extra.log) 確認 1,020 次進給、1 次快速移動、B 軸為零、精確停止和程式結束。XYZAC 各軸終點在測試容差內，直線軸為 0.00005001 mm，旋轉軸為 0.00005001°。這次補測不另加一項。重跑時可先設定環境變數 `RS274`，指向可執行的獨立解譯器。
- **測試邊界** 早期 Python 已封存。本輪使用現行 Rust、Node.js 和 Chromium 測試，補回舊版工件、工作台及幾何案例。只檢查已設定幾何和碰撞配對，未連接機台，未驗收實際控制器、PLC、對刀、夾具及切削結果。回放量測為本次主機結果，沒有量測程式碼覆蓋率。

## 版本與重跑

Windows，時間為 UTC+8。測試基準為 `main` 的 `b197785b9089098a6b46c438625a9635f698872f`，含當時尚未提交的工作目錄修改。[受測檔案指紋](tested-files.csv) 記下相對基準有變動的 53 個程式、測試、資料及離線頁檔案，包含本輪開始前已有的變更。僅憑基準版無法重現本輪版本。Open-JCAM 0.10.0、Open CASCADE 7.8.1、Cargo 與 Rust 1.94.1、Node.js 24.14.0、npm 11.9.0。Playwright 由本機 `CHROMIUM` 指定 `chromium_headless_shell-1234`。各輪執行檔分別複製到獨立路徑，瀏覽器和幾何測試以 `OPEN_JCAM_ENGINE` 指向相應副本。

| SHA-256 | 初測 | 選單及 STEP 修正後 |
| --- | --- | --- |
| 離線頁 | `9DFE905D6CAEF9C5B043E434CDADD7638E80A758DC339A1BAB778639ABCA2DE2` | `63E349CC1FB1E16E5A83268E770BC73D6B2AFF9D71EAE535FE889AC5032D3523` |
| 桌面引擎 | `39309E7B6194836A31CBF4D842DFF6B3AB5E47D5DA80C5FBC798BE78C64F9CC4` | `26508372B8308BAAB11D4FA25E4B85F8FF3786CA5B7DB355DCEA6D543AE4E3B0` |

桌面服務兩次另行建置，離線頁不變。第一版的桌面執行檔 SHA-256 為 `B72779C1F6E24BBBF322D39DA6919170A9FC90F64997BCED8E57F5CF5B0E00FC`，第二版為 `D09B3808F58CC26B94BA666F969AC7B25E6A441FE54B2683E1531F22107DACE9`。

以下從專案根目錄重跑。需備妥依賴、WASM 編譯目標與瀏覽器。為方便重跑，將分組的瀏覽器腳本合併成一次執行。一般版使用另一個編譯目錄，避免覆蓋桌面版。

```powershell
$env:ACCEPTANCE = ''
$env:ACCEPTANCE_RECORD = ''
cargo test --release --locked --manifest-path rust/Cargo.toml --target-dir dist/standard-target --no-fail-fast -- --nocapture
cargo rustc --crate-type=cdylib --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
npm run build
$env:OPEN_JCAM_ENGINE = (Resolve-Path rust/target/release/open-jcam.exe).Path
cargo test --release --locked --features occt --manifest-path rust/Cargo.toml --no-fail-fast -- --skip acceptance_files
cargo test --release --locked --features occt --manifest-path rust/Cargo.toml --test acceptance -- --nocapture
node --test tests/bench.test.cjs tests/release.test.cjs
node --test --test-concurrency=1 tests/platform-kernel.test.cjs
node tests/browser/run.cjs
node tests/browser/milling-methods.test.cjs --details
node tests/browser/compound-methods.test.cjs --details
node tests/browser/compound-workspace.test.cjs --desktop
foreach ($i in 1..6) { node tests/browser/run.cjs fixture-scene.test.cjs }
node docs/test-reports/verify.cjs
```

## 完整日誌

同一份日誌可能包含多次嘗試，請以各次的結束狀態與本文的修正說明判讀。

| 日誌 | 範圍與結果 |
| --- | --- |
| [build.log](logs/build.log) | 初次命令拆錯參數，查詢版本中斷，尚未執行建置 |
| [build-01.log](logs/build-01.log) | 修正指令後重建離線頁與桌面引擎 |
| [browser-machines.log](logs/browser-machines.log) | 初測機型與回放 21 支 |
| [browser-native.log](logs/browser-native.log) | 初測原生曲面 1 支 |
| [browser-cad.log](logs/browser-cad.log) | 初測 CAD 及共用流程 25 支 |
| [browser-workflow.log](logs/browser-workflow.log) | 初測工作台及工具 23 支 |
| [node-tests.log](logs/node-tests.log) | 初測工具與發行檢查 11 項 |
| [rust-occt.log](logs/rust-occt.log) | 初測桌面完整 Rust，含驗收入口 |
| [rust-standard.log](logs/rust-standard.log) | 一般版完整 Rust，列出需桌面核心的 82 個跳過案例總數 |
| [xz-workpiece.log](logs/xz-workpiece.log) | 另補 4 項車床工件測試 |
| [lathe-methods.log](logs/lathe-methods.log) | 補測 XZ 後的 38 組車床與車銑工法 |
| [lathe-ui.log](logs/lathe-ui.log) | 補測車床工件。首次因標籤定位失敗，限制在建立工件對話框後通過 |
| [methods-detail.log](logs/methods-detail.log) | 初測 100 組及兩種車銑工作區 |
| [workspace-before.log](logs/workspace-before.log) | 選單按 Esc 無法關閉 |
| [preview-01.log](logs/preview-01.log) | 工作台修正版預覽頁 |
| [workspace.log](logs/workspace.log) | 修正預覽測試的進度條定位後通過 |
| [platform-kernel.log](logs/platform-kernel.log) | 球冠等距與殘脊精加工初測失敗 |
| [geometry-comparison.log](logs/geometry-comparison.log) | 首輪全模型比較預估僅一個退化三角形，實際有兩個 |
| [geometry-all-faces.log](logs/geometry-all-faces.log) | 全模型逐面比對與垂直面拒絕測試 |
| [rs274.log](logs/rs274.log) | 獨立 LinuxCNC 解譯器前置檢查 |
| [rs274-extra.log](logs/rs274-extra.log) | 獨立解譯器實測 1,021 個五軸移動 |
| [final-build.log](logs/final-build.log) | 修正兩處程式後重建並記錄 SHA-256 |
| [final-rust.log](logs/final-rust.log) | 桌面完整 Rust，驗收入口另跑 |
| [final-acceptance.log](logs/final-acceptance.log) | 桌面版完整驗收，未使用篩選字串 |
| [final-standard-xz.log](logs/final-standard-xz.log) | 一般版補測新加入的 4 個車床工件情境 |
| [final-node.log](logs/final-node.log) | 正式離線頁雜湊與 11 項工具及發行檢查 |
| [final-kernel.log](logs/final-kernel.log) | 桌面幾何 9 個子測試 |
| [final-cad.log](logs/final-cad.log) | CAD 與去料重跑，治具測試曾等候畫布逾時 |
| [final-workflow.log](logs/final-workflow.log) | 草稿、刀庫、語系、工具、工作台與回放效能，22.0 fps、p95 117 ms |
| [final-machines.log](logs/final-machines.log) | 三機型操作、雙通道、主軸及機台限制 |
| [final-native.log](logs/final-native.log) | 原生曲面加工與驗證 |
| [final-lathe.log](logs/final-lathe.log) | XZ 工作區、慢轉、輪廓與 8 份下載 |
| [final-methods-detail.log](logs/final-methods-detail.log) | 100 組工法數據，另測離線及桌面車銑工件流程 |
| [final-fixture.log](logs/final-fixture.log) | 調整等待條件後的 3 次治具回歸，1 次通過、2 次輸出檢查連線中斷 |
| [fixture-network.log](logs/fixture-network.log) | 初次追蹤 4 輪，有 1 輪出現連線重設 |
| [host-build.log](logs/host-build.log) | 桌面服務第一版修正，只調整斷線探測 |
| [host-fixture.log](logs/host-fixture.log) | 第一版治具重測，4/6 通過 |
| [host-network.log](logs/host-network.log) | 第一版連線追蹤，仍有連線重設 |
| [host-rust.log](logs/host-rust.log) | 第一版桌面程式兩個入口，含新加入的斷線探測測試 |
| [host-retest.log](logs/host-retest.log) | 第一版相關瀏覽器測試及車銑桌面流程 |
| [http-build.log](logs/http-build.log) | 桌面服務第二版，串流使用 HTTP 分塊傳輸 |
| [http-fixture.log](logs/http-fixture.log) | 第二版治具重複驗證 |
| [http-network.log](logs/http-network.log) | 第二版連線追蹤 |
| [http-rust.log](logs/http-rust.log) | 第二版桌面程式兩個入口及斷線探測 |
| [http-retest.log](logs/http-retest.log) | 第二版工作台、匯入、回讀、取消及復原 |
| [http-queue.log](logs/http-queue.log) | 原生運算佇列，確認 6 份完整結果、串流邊界及取消 |
