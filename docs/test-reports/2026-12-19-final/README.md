[回測試索引](../README.md) · [上輪報告](../2026-12-19-full-retest/README.md)

# 三機型最終版重測與請求中止調查 · 2026-12-19

**上輪 10 筆 `ERR_ABORTED` 都出現在讀取桌面服務的串流回應時。** 在同版重現中，頁面讀到完整資料且沒有收到取消訊號，但 Chromium 對部分已讀完的請求回報中止。最終版改用 `XMLHttpRequest`，分開處理進度、載入完成、網路錯誤和使用者取消。[治具場景連跑 8 輪](logs/network-final.log)，56 個 STEP 與原生運算請求均完成，0 筆中止、0 筆重設。另有一次批次草稿測試在瀏覽器啟動後停滯，獨立重跑和完成狀態複查均通過。

| 最終版測試 | 結果 | 查詢明細 |
| --- | --- | --- |
| 瀏覽器操作 | 72 支不同腳本，72 通過 | [每支結果、秒數與日誌](browser-tests.csv) |
| 桌面版驗收 | 2,227 通過，0 跳過，0 失敗 | [驗收清單](acceptance-cases.csv) · [桌面引擎](logs/rust-occt.log) |
| 一般版驗收 | 2,145 通過，82 項需桌面幾何引擎，0 失敗 | [一般引擎](logs/rust-standard.log) |
| Rust | 桌面 251 項通過，一般版 247 項通過 | [兩種建置分列](rust-suites.csv) |
| 工法 | 100 組試算與前輪相同，另驗證原生曲面 | [試算明細](methods.csv) · [原生曲面](logs/final-native.log) |
| 桌面幾何 | 9 個子測試通過 | [STEP、IGES、球冠與精確去料](logs/kernel.log) |
| 獨立解譯 | 1,021 個動作均與 NC 符合 | [LinuxCNC RS274](logs/rs274.log) |
| 效能工具與發行檢查 | 11 項通過，確認離線頁雜湊 | [工具測試](logs/tools.log) |

## 10 筆中止的來源

[上輪事件](../2026-12-19-full-retest/logs/http-network.log) 只記下請求種類、時間和瀏覽器回報。以下保留當時的順序。STEP 第一次用於讀取組合件，第二次用於分出加工工件。時間從各輪追蹤起點算起。

| 輪次 | 原始中止事件及發生時間（ms） | 筆數 |
| --- | --- | ---: |
| 1 | 第二次 STEP 2,589 | 1 |
| 2 | 規劃 `plan` 4,948、輸出 `post` 5,955 | 2 |
| 3 | 第一次 STEP 3,495、第二次 STEP 4,210、去料 `stock-history` 6,150 | 3 |
| 4 | 第一次 STEP 1,903、規劃 `plan` 4,317、檢查 `inspect-summary` 4,965、輸出 `post` 5,205 | 4 |

[請求對照表](requests.csv) 逐筆列出上輪 `previous`、本次修正前 `before` 和最終版 `final`。原始日誌沒有 HTTP 狀態、位元組數或取消訊號的欄位，留白。兩批修正前紀錄各有 10 筆中止，落在不同操作。`browser_result` 是瀏覽器網路層狀態，`application_abort` 是頁面端收到的取消訊號或 XHR 中止。重現時網路層的 `canceled=true` 與頁面端的 `aborted=false` 可同時出現。以下根因判斷來自相同建置重現和對照實驗，無法事後還原歷史請求未記錄的瀏覽器內部狀態。

### 如何區分中止與真正取消

1. [原版重現](logs/before-fixture.log) 同時記錄 Chromium 的網路事件、HTTP 狀態、頁面讀完回應時的位元組數及取消訊號。28 個請求均為 200，頁面均讀到結尾，沒有觸發取消。10 筆被回報中止的回應，其網路層已交付的長度和頁面實讀長度也一致。
2. [直接檢查 HTTP](logs/raw-http.log) 對相同桌面引擎發送 42 個請求，檢查區塊長度、換行、唯一最終結果、零長度結尾和連線關閉，42 個都完整。[傳輸方式對照](logs/transport-probe.log) 在獨立本機服務切換分塊、固定長度、保持連線及延遲關閉，8 組各 48 次，讀到的 75,028 位元組均完整，8 組都可重現誤報。
3. [取消對照](logs/abort-control.log) 在獨立服務和桌面引擎交錯執行。558 個未取消請求的內容皆完整，其中 68 個中止標記全出現在即時使用 Fetch 串流讀取器的組別。含無訊號、單訊號及合併訊號。主動取消的 62 個請求則全部出現 `AbortError`，資源計時的 HTTP 狀態與已解碼長度均為 0。兩種行為可以區分。
4. [讀取方式](logs/reader-probe.log) 與 [第二輪對照](logs/client-probe.log) 改變接收端。直接持續呼叫 `getReader().read()`，部分請求在頁面讀完時被 Chromium 標成 `ERR_ABORTED`。同樣資料改用 `XMLHttpRequest` 的文字載入完成事件分別為 48/48 和 72/72。這將問題定位到串流讀完與瀏覽器回報請求完成之間的時序，沒有發現資料缺漏或使用者誤按取消。

### 修正與防止再發

- `ui/progress.js` 和 `ui/machining.js` 的匯入與運算共用同一個接收流程。進度事件只處理已完整送達的資料列，遇到大型結果後等到載入完成再處理，避免反覆複製。失敗與取消分開回報，保留原有的桌面取消指令。
- `fixture-scene.test.cjs` 同時檢查兩次 STEP、規劃、去料、回放、輸出檢查和 NC 匯出。任一非預期中止、未完成或缺少必要請求都會使測試失敗。下載的程式仍需繞過壓板，另驗證旋轉治具和卡盤避讓。
- `preview-reuse.test.cjs` 改用本機服務分次寫出 UTF-8 資料，測試中文、空行、最後一行無換行、缺少結果、格式錯誤、服務忙碌及串流錯誤。佇列測試保留使用者取消及子程序回收檢查。
- [預覽追蹤](logs/preview.log) 和 [四支預檢](logs/preflight.log) 只用於開發驗證。正式結果只取最後一次建置後的執行。主動取消的測試獨立計算，治具場景沒有過濾中止事件、延遲重試或刪除失敗紀錄。


### 回應長度為什麼會改變

主要追蹤的 8 輪共 56 筆，7 種操作各 8 次。逐輪核對瀏覽器網路事件與頁面接收事件，狀態、解碼長度及次數一致，全部收到 HTTP 200。兩次 STEP 分別是 25,887 和 28,124 位元組，規劃 10,059、去料 6,906、輸出 6,049，各輪固定。回放為 20,071 至 20,139，輸出檢查為 12,135 至 12,138。

為了確認差異，另以同一最終版本[重跑 5 輪](logs/payload.log)，35 個請求全部完成，並擷取其中 10 個回放與檢查回應。[逐列比對](logs/payload-check.log) 顯示 `stock` 進度回報的列數、完成數和小數位會變。回放的結果列固定為 18,710 位元組，檢查為 11,391 位元組，均不含換行。每輪重新拆出 STEP 工件，回放結果中的兩處 CAD 雜湊、檢查結果中的兩個專案雜湊會變。其餘結果欄位逐項相同。這 5 輪另計，未混入主追蹤的 56 筆。

## 各機型重測內容

| 機型 | 建件與編輯 | 選刀與工法 | 模擬與去料 | 輸出與回讀 |
| --- | --- | --- | --- | --- |
| 銑床 | 方料、夾持、CAD 綁定、孔與直槽 | 60 種離線，另測原生自適應開粗與球刀曲面 | 三至五軸、旋轉軸、精確去料與殘料 | 13 組一般後處理、4 組刀尖控制、越界與竄改 |
| 車床 XZ | 390 和 1440 px 編輯，夾持 25 mm 被擋、8 mm 可建工序 | 8 種車削、切削條件、螺紋與換刀 | 慢轉回讀 19 個位置、移除 200,100 格、0 個模擬問題 | 4 種控制器、直徑與半徑、同步導程、夾爪限制 |
| 車銑複合 | 離線和桌面版建圓棒、設夾爪、編輯 C 軸孔位 | XZC 14 種、XYZC 16 種，含動力刀與交接 | 雙通道同步、碰撞檢視、回退與去料 | 8 組單通道、16 組虛擬雙通道，另從瀏覽器下載並驗證 8 份 NC |

- [機型與刀具](logs/final-machines.log)、[工作台與檔案](logs/final-workflow.log)、[CAD、治具與輸出](logs/final-cad.log) 和 [原生曲面及大型 STL](logs/final-native.log) 合計涵蓋測試目錄下的 72 支瀏覽器腳本。XZC 和 XYZC 各測 Siemens、FANUC、三菱及 LinuxCNC。兩種機型各自的下載結果依序為 149、143、143、224 行。
- [100 組工法試算](logs/methods.log) 含 60 組離線銑床、2 組桌面銑床、8 組 XZ 和 30 組車銑。桌面 `mesh_steep_shallow` 也有離線組，`mesh_adaptive` 為桌面工法。再計入原生曲面專測的 `native_ball_uv`，共驗證 62 種不同銑床工法。38 組車床與車銑均產生 NC 後回讀，核對刀位、去料、缺軸和模擬問題。
- 逐組比對[上輪輸出](../2026-12-19-full-retest/logs/final-methods-detail.log)的機型、執行環境、工法、刀號、刀位數、NC 行數和有紀錄的去料格數，100 組均一致。表中 `matched_prior_columns` 另指早期[銑床](../2026-12-19-milling/logs/mill-check2.log)及[車銑](../2026-12-19-mill-turn/logs/mt-initial.log)分機型報告中可比對的欄位，空白表示早期沒有同格式資料。

## 執行異常與計數方式

- 首次啟動四組瀏覽器測試時，臨時啟動指令誤拼為 `undefinednode`。這四份失敗紀錄為 [機型](logs/browser-machines.log)、[操作](logs/browser-workflow.log)、[CAD](logs/browser-cad.log) 和 [原生](logs/browser-native.log)。當時沒啟動任何測試。更正啟動指令後，以同一份建置執行所有腳本。
- `draft-batch` 的第一個瀏覽器程序逾 4 分鐘仍未完成，檢查時沒有頁面渲染程序。[關閉該次測試瀏覽器](logs/cad-launch.log)後，外層執行器雖印出 PASS，卻沒有腳本的完成文字。此筆以中斷列入明細，排除於通過數。另起瀏覽器使用相同版本及原有逾時設定，[約 30 秒完成](logs/draft-check.log) OP5、OP6 試算和套用、取消、復原及保留 OP7、OP8 的檢查。
- [完成狀態複查](logs/completion.log) 在執行時等候測試函式確實返回，才輸出 `BODY COMPLETE`。包含上述草稿測試及結尾未固定回傳完成文字的 `auto`、`profile-cutters`、`playback-budget`、`progress`。這 5 支都完整執行。其餘腳本也已核對完成輸出。原執行器只判斷子程序結束碼，瀏覽器異常退出時仍可能誤判，此次報表另行交叉檢查。
- 一般版及桌面版分別依 Cargo 結果計數，各自的驗收入口算 1 項。驗收清單依本次案例檔展開，與上輪名稱、命令及引擎需求核對，`prior_suite` 沿用歷史分類。驗收日誌提供整批結果。一般版缺少 Open CASCADE 時，部分測試會提早返回。桌面版測完所有驗收案例，另有兩個執行入口依設定各忽略一次會覆寫 `examples/lathe-shaft.step` 的同一範例產生器。
- Cargo 預設未提供 `RS274` 時會略過外部解譯，因此另以獨立 LinuxCNC 解譯器驗證 `freeform.orientation.json`。第一次因 WSL 重啟後暫存路徑失效，測試結束碼為 101。重新建立並核驗相依套件後，同一測試 1/1 通過。1,020 次進給、1 次快速移動、B 軸為零、精確停止及程式結束均符合預期。XYZ 軸終點容差 0.00005001 mm，AC 軸 0.00005001°。補測不重複計數。
- 本輪限現行 Rust、Node.js、瀏覽器和本機桌面服務，舊 Python 測試已封存。雙通道輸出為虛擬 `.dual.jsonl`，僅檢查已設定的幾何和碰撞配對。未連接實機、控制器或 PLC，未驗收實體對刀、夾持及切削。各表測試範圍重疊，請勿跨表累加。

## 最終版本與重跑方式

Windows，時間採 UTC+8，個別對照實驗另標 UTC。以 `main` 的 `5cca5acb7a79fbe64bd7a8f9403eff8171f44eb3` 加上當時工作目錄的修改[完成建置](logs/build.log)。[受測檔案指紋](tested-files.csv) 列出與基準有差異的 55 個程式、測試、資料和離線頁檔案。單獨取出基準提交無法重現。與上輪最終版本比對，只有 `ui/progress.js`、`ui/machining.js`、兩支瀏覽器回歸腳本及建置出的離線頁不同。全套執行前後重新核對，這 55 份檔案及兩個受測產物的 SHA-256 均未變動。

| 受測產物 | SHA-256 |
| --- | --- |
| 修正前離線頁 | `63E349CC1FB1E16E5A83268E770BC73D6B2AFF9D71EAE535FE889AC5032D3523` |
| 最終離線頁 | `25103289682F776508A385172F50F1684CD178EDD354525011B43C4C7369A1A1` |
| 修正前與最終桌面引擎 | `D09B3808F58CC26B94BA666F969AC7B25E6A441FE54B2683E1531F22107DACE9` |

Open-JCAM 0.10.0，Open CASCADE 7.8.1，Rust 和 Cargo 1.94.1，Node.js 24.14.0，npm 11.9.0，Playwright 1.63.0，Chromium 151.0.7922.34。正式測試以 `OPEN_JCAM_ENGINE` 指向桌面引擎副本，使用 `dist/Open-JCAM-Setup.html`。一般版使用獨立編譯目錄，兩組 Cargo 測試均重新執行。開發預檢及歷史測試不計入本輪通過數。

下列指令從專案根目錄執行，需先備妥 Node 相依套件、WASM 目標、Open CASCADE 與 Chromium。為了便於重跑，將四組腳本合併為依序執行，指定同一份建置。若要重跑 LinuxCNC 外部比對，先將 `RS274` 指向可執行的獨立解譯器。最後的治具迴圈可重做請求生命週期檢查。逐筆時間、解碼長度及刻意取消對照來自本輪另外加入的診斷記錄。

```powershell
$env:ACCEPTANCE = ''
$env:ACCEPTANCE_RECORD = ''
$env:CHROMIUM = (Get-ChildItem "$env:LOCALAPPDATA/ms-playwright/chromium_headless_shell-1234" -Recurse -Filter chrome-headless-shell.exe).FullName
cargo rustc --crate-type=cdylib --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
npm run build
$env:OPEN_JCAM_ENGINE = (Resolve-Path rust/target/release/open-jcam.exe).Path
$env:OPEN_JCAM_WORKBENCH_SHA256 = (Get-FileHash dist/Open-JCAM-Setup.html).Hash.ToLowerInvariant()
cargo test --release --locked --manifest-path rust/Cargo.toml --target-dir dist/standard-target --no-fail-fast -- --nocapture
cargo test --release --locked --manifest-path rust/Cargo.toml --features occt --no-fail-fast -- --nocapture
node scripts/release-files.cjs
node --test tests/bench.test.cjs tests/release.test.cjs
node --test --test-concurrency=1 tests/platform-kernel.test.cjs
node tests/browser/run.cjs
node tests/browser/milling-methods.test.cjs --details
node tests/browser/compound-methods.test.cjs --details
node tests/browser/compound-workspace.test.cjs
node tests/browser/compound-workspace.test.cjs --desktop
foreach ($round in 1..8) {
    node tests/browser/fixture-scene.test.cjs
    if ($LASTEXITCODE -ne 0) { throw "Fixture round $round failed" }
}
node docs/test-reports/verify.cjs
```
