[回測試索引](../README.md)

# 車銑複合 · 2026-12-19

**XZC 14 種、XYZC 16 種工法**均產生刀路、回讀結果和去料。32 項 Rust 測試與去重後 348 項驗收通過。瀏覽器回歸 17/17，最終頁重跑車銑相關的 5 支均通過。

| 項目 | 驗證範圍 | 證據 |
| --- | --- | --- |
| 工作區 | XZC 新工件、圓棒尺寸、夾持長度、卡爪、切頁及保存 | [離線工作區](logs/mt-ui.log) · [本機服務](logs/mt-desktop.log) |
| 工法 | 預設刀具、首孔 C 角度、鍵入及點選、行程限制、交接互鎖 | [工法](logs/mt-methods.log) · [獨立交接](logs/mt-interlocks.log) |
| 數位雙生 | 動力刀朝向、逐刀去料、倒帶、雙通道排程、干涉定位 | [最終車銑批次](logs/mt-delivery.log) |
| 後處理與回讀 | 控制器格式、改動動力刀轉速或對側程式、回讀座標進位進入夾持區時拒絕輸出 | [原生測試](logs/mt-native.log) · [瀏覽器回歸](logs/mt-final.log) |

## 工法與後處理組合

[初始 30 組試算](logs/mt-initial.log) 的六欄依序為機型、工法識別碼、刀號、軌跡點數、移除格數及模擬問題數。每組均有移除格數，問題數為 0。條件是新建虛擬工件、標準刀庫、徑向 24 格及軸向 32 格。

| 機型 | 類別 | 工法識別碼 |
| --- | --- | --- |
| 兩者共用 | 車削 8 種 | turn_face、turn_od、turn_id、groove_od、groove_id、groove_face、part、turn_thread |
| 兩者共用 | 動力刀 6 種 | live_axial、live_radial、wrap_c、polar、live_face_slot、live_radial_slot |
| XYZC 專有 | 動力刀 2 種 | live_face_pocket、live_radial_flat |

| 配置 | 組合數 | 測試邊界 |
| --- | ---: | --- |
| 單通道 | 8 | 2 種機型 × LinuxCNC、FANUC、三菱、Siemens。比對刀具、軌跡與程式回讀。 |
| 車銑同切 | 8 | 2 種機型 × 4 種控制器輸入。工件連續旋轉，CH2 以整圈包絡估算去料，不保留分度孔位。 |
| 雙銑同切 | 8 | 2 種機型 × 4 種控制器輸入。共用 C 軸，對向刀座的孔位基準相差 180°。 |

雙通道 16 組都輸出 Open-JCAM 的虛擬 `.dual.jsonl`，可用於回放及核對兩通道行號。此處沒有驗證任何實機雙通道程式或現場 PLC。

## 核心和驗收

[交接互鎖](logs/mt-interlocks.log) 1 項，另有 [原生整合測試](logs/mt-native.log) 31 項，含 dialects 7、mill_turn 11、mill_turn_posts 5、milling_posts 5、oem_actions 3。32 項均通過。

| ACCEPTANCE 篩選條件 | 通過 | 跳過 | 失敗 | 來源 |
| --- | ---: | ---: | ---: | --- |
| `millturn_interlocks` | 8 | 0 | 0 | [第一組](logs/mt-acceptance.log) |
| `test_chuck` | 10 | 0 | 0 | [第二組](logs/mt-acceptance.log) |
| `test_xyzc_replay` | 3 | 0 | 0 | [第三組](logs/mt-acceptance.log) |
| `test_catalog_and_default_jobs` | 291 | 0 | 0 | [目錄重測](logs/mt-catalog-ok.log) |
| `live_` | 40 | 0 | 0 | [動力刀等相關案例](logs/mt-catalog-ok.log) |

[348 項驗收清單 CSV](acceptance-cases.csv) 依當時的案例定義與篩選條件重建，供查找案例，逐項名稱並非從日誌擷取。執行器以「檔案路徑#案例 ID」包含指定文字來選取案例。上表共 352 次，其中 `test_fixture_routing.json` 的 `test_chuck_rotation_rejoins_in_clearance_and_preserves_live_shutdown` 第 10 至 13 號同時符合 `test_chuck` 和 `live_`。去除 4 次重複後有 348 項，包含共用工法目錄及其他機型案例。

## 首次失敗與重測

- [工法目錄首次驗收](logs/mt-catalog.log) 288 通過、3 失敗。第 0、196、199 號預期資料未包含選填的首孔角度。只在 5 個目錄及結構比對檔加入 `start_c_deg` 和對應選項，保留原有刀路及去料預期值。[重測 291/291](logs/mt-catalog-ok.log)。
- [對向孔位點選批次](logs/mt-peer.log) 2/3。模擬點擊落在視窗外，角度差為 90°。腳本調整為先捲動至孔位圖再點選，[單獨重測 1/1](logs/mt-offset.log)，[最終頁重測 5/5](logs/mt-delivery.log)。

## 瀏覽器批次

腳本欄省略 `.test.cjs`。不同批次有重疊，另以獨立資料夾啟動 [桌面服務測試](logs/mt-desktop.log)，核對離線與原生後處理輸出。

| 日誌 | 通過／執行 | 腳本 |
| --- | ---: | --- |
| [mt-regression.log](logs/mt-regression.log) | 12/12 | dual-channel、flow、language、lathe、mill-turn-dual、mill-turn-twin、mill-turn、milling、profile-cutters、turning-presets、turning-rates、turning-review |
| [mt-methods.log](logs/mt-methods.log) | 1/1 | compound-methods |
| [mt-ui.log](logs/mt-ui.log) | 1/1 | compound-workspace |
| [mt-final.log](logs/mt-final.log) | 17/17 | compound-methods、compound-workspace、dual-channel、export-gate、flow、language、lathe、mill-turn-dual、mill-turn-twin、mill-turn、milling、profile-cutters、simulation-precision、turning-presets、turning-rates、turning-review、twin-workspace |
| [mt-peer.log](logs/mt-peer.log) | 2/3 | 失敗項目 compound-methods、compound-workspace、mill-turn-dual |
| [mt-offset.log](logs/mt-offset.log) | 1/1 | compound-methods |
| [mt-delivery.log](logs/mt-delivery.log) | 5/5 | compound-methods、compound-workspace、mill-turn-dual、mill-turn-twin、mill-turn |

## UI 畫面

[XYZC 原始工作區](screenshots/mt-before.png) · [自動車銑與孔位圖](screenshots/mt-auto.png) · [雙通道程式與行號](screenshots/mt-nc.png)

程式畫面後方可見復原草稿警告。該畫面是以瀏覽器直接載入網頁內容的測試環境，不能據此認定復原草稿已成功保存。

## 版本及重跑方式

- 開發基準為 `main` 的 `8ba821aa407c298547c3ab8b52c3e5aa573ba25e`，受測工作目錄含同日銑床與車銑變更。[建置紀錄](logs/mt-build.log) 顯示 open-jcam 0.10.0。
- 離線頁 SHA-256 為 `9DFE905D6CAEF9C5B043E434CDADD7638E80A758DC339A1BAB778639ABCA2DE2`。本次歸檔時核對本機頁面，與測試時的兩次建置一致。

使用 Windows、帶 Open CASCADE 的原生引擎及 WebAssembly。建置前需備妥相應版本的依賴，`CHROMIUM` 指向本機 Playwright 的 `chromium_headless_shell-1234` 執行檔。以下命令從專案根目錄執行。各批次曾分開執行，這裡按測試範圍合併列出。

```powershell
cargo rustc --crate-type=cdylib --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
npm run build
cargo test --locked --manifest-path rust/Cargo.toml --test engine millturn_interlocks
cargo test --locked --manifest-path rust/Cargo.toml --no-fail-fast --test mill_turn_posts --test mill_turn --test dialects --test oem_actions --test milling_posts
$oldFilter = $env:ACCEPTANCE
try {
  foreach ($suite in 'millturn_interlocks','test_chuck','test_xyzc_replay','test_catalog_and_default_jobs','live_') {
    $env:ACCEPTANCE = $suite
    cargo test --locked --manifest-path rust/Cargo.toml --test acceptance -- --nocapture
  }
} finally { $env:ACCEPTANCE = $oldFilter }
node tests/browser/run.cjs compound-methods.test.cjs compound-workspace.test.cjs dual-channel.test.cjs export-gate.test.cjs flow.test.cjs language.test.cjs lathe.test.cjs mill-turn.test.cjs mill-turn-dual.test.cjs mill-turn-twin.test.cjs milling.test.cjs profile-cutters.test.cjs simulation-precision.test.cjs turning-presets.test.cjs turning-rates.test.cjs turning-review.test.cjs twin-workspace.test.cjs
node tests/browser/run.cjs compound mill-turn
```
