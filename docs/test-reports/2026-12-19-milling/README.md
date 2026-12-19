[回測試索引](../README.md)

# 銑床 · 2026-12-19

**60 種離線工法通過試算，另測試 2 種原生工法。** 核心回歸共 94 項通過，A12 另有 8 個驗收案例。瀏覽器跨批次有 32 支不同腳本通過，最終離線包重跑其中 3 支。

| 項目 | 測試範圍 | 直接證據 |
| --- | --- | --- |
| 工作區 | 空白工件、方料尺寸、裝夾、工序編輯與 CAD 綁定 | [整合回歸](logs/mill-delivery.log) |
| 工法與選刀 | 孔位、排屑鑽、直槽、面銑、定徑刀及四組 CAD 選刀案例 | [60 種試算](logs/mill-check2.log) · [最終包](logs/mill-bundle.log) |
| 數位雙生 | 三至五軸機台座標、去料、旋轉軸遙測、全景與模擬精度 | [銑床回放](logs/mill-bundle.log) · [精度](logs/mill-finish.log) |
| 後處理與回讀 | 行程越界、刀號與補正號、TCP、外部 G-code 行號定位與匯出阻擋 | [後處理](logs/milling-post-rust.log) · [NC 回放](logs/mill-nc.log) |

一般後處理按三種機型 XYZ、XYZA、XYZAC 搭配 LinuxCNC、FANUC、Siemens、三菱計 12 組，另加 GRBL 的 XYZ 單刀計 13 組。另有 4 組同動刀尖控制測試。這是虛擬設定組合數，未驗收實際刀長表、轉台中心或控制器巨集。

## 首次失敗與修正後結果

| 發現 | 初次證據 | 重測 |
| --- | --- | --- |
| 60 種工法中 10 種失敗。V 型刀 3 種、定徑孔刀 4 種、沉頭孔 1 種、自適應刀路 1 種、陡淺分區 1 種。 | [50/60](logs/mill-check.log) | [60/60](logs/mill-check2.log) |
| `planning` 的進度斷言未包含新增的回讀與第二輪檢查，更新預期進度。 | [整批 74 通過、1 失敗](logs/mill-engine.log) | [planning 9/9，該批 27/27](logs/mill-engine2.log) |
| 桌面版陡淺分區 `mesh_steep_shallow` 誤走離線引擎。 | [工法腳本失敗](logs/mill-methods.log) | [修正後 8/8](logs/mill-finish.log)，[最終 3/3](logs/mill-bundle.log) |

## 工法清單

[重測明細](logs/mill-check2.log) 每列保留工法識別碼、機型、刀號及試算數值。按機型分組如下。

| 機型代碼 | 種數 | 工法識別碼 |
| --- | ---: | --- |
| xyz | 49 | face、rect_profile、pocket、open_pocket、slot、engrave、chamfer、deburr、t_slot、dovetail、spot、drill、ream、bore、counterbore、enlarge、peck、chip_break、countersink、helix_bore、thread_mill、tap、zrough、rest_rough、semi、rest_flat、adaptive_ring、trochoid、plunge_mill、waterline、scallop、radial、spiral、steep_shallow、flow、pencil、poly_profile、poly_pocket、pencil_rest、thread_external、mesh_rough、surface_equidistant、mesh_scallop、adaptive_pocket、mesh_radial、mesh_spiral、mesh_steep_shallow、mesh_rest_corner、xy_arc |
| xyz_a | 3 | index4、index4_pocket、index4_face |
| xyz_ac | 3 | index5、index5_pocket、index5_face |
| sim_a | 2 | wrap_a、rotary_a |
| sim_ac | 3 | swarf、trim5、undercut_ball |

原生引擎另測 [精確曲面 `native_ball_uv`](logs/mill-native.log) 和 [三維自適應開粗 `mesh_adaptive`](logs/mill-bundle.log)。陡淺分區已列入離線 60 種，也在桌面重測，未重複計入 62 種。CAD 選刀檢查包含鉸孔、螺旋搪孔、點鑽與鑽孔。

## 核心與驗收

- [第一批](logs/mill-engine.log) 與 [第二批](logs/mill-engine2.log) 依測試套件和名稱去重有 93 項通過。加上 [真實用戶端的 stdio 測試](logs/mill-job.log) 1 項，合計 94 項。範圍包含車床與車銑回歸。
- [後處理與方言 15 項](logs/milling-post-rust.log) 及 [進給、效率、主軸 9 項](logs/milling-post-guard.log) 已在上述範圍內。
- [A12 早期摘要](logs/milling-acceptance-a12.log) 顯示驗收入口通過。[A12 明細](logs/mill-acceptance.log) 顯示 8 通過、0 跳過、0 失敗。驗收入口與內部案例不重複相加。

## 瀏覽器批次

腳本欄省略 `.test.cjs`。同一支腳本可能出現在不同批次。

| 日誌 | 通過／執行 | 腳本 |
| --- | ---: | --- |
| [mill-regression.log](logs/mill-regression.log) | 14/14 | cad-bindings、export-gate、feature-tree、language、lathe-live、lathe、machine-profiles、method-browser、mill-turn、milling-twin、stock-precision、telemetry、twin-workspace、workpiece |
| [mill-more.log](logs/mill-more.log) | 8/8 | auto、cad-rebind、draft-batch、exact-iges、methods、parts、project-revision、simulation-precision |
| [mill-last.log](logs/mill-last.log) | 8/8 | cad-bindings、machine-profiles、method-browser、milling-twin、milling、profile-cutters、smart-cutters、workpiece |
| [mill-native.log](logs/mill-native.log) | 1/1 | native-face |
| [mill-methods.log](logs/mill-methods.log) | 0/1 | 失敗項目 milling-methods |
| [mill-finish.log](logs/mill-finish.log) | 8/8 | auto-corner、auto-review、auto、draft-batch、language、milling-methods、parts、simulation-precision |
| [mill-final.log](logs/mill-final.log) | 12/12 | cad-bindings、export-gate、feature-tree、lathe、method-browser、methods、mill-turn、milling-methods、milling-twin、milling、profile-cutters、workpiece |
| [mill-nc.log](logs/mill-nc.log) | 3/3 | gcode-replay、inspection-events、progress |
| [mill-delivery.log](logs/mill-delivery.log) | 7/7 | cad-bindings、feature-tree、language、milling-methods、milling-twin、milling、workpiece |
| [mill-bundle.log](logs/mill-bundle.log) | 3/3 | milling-methods、milling-twin、milling |

## UI 畫面

[五軸空白工件](screenshots/mill-empty.png) · [XYZ 斜面板工序](screenshots/mill-main.png) · [窄版 3+1 分度](screenshots/mill-narrow.png) · [五軸 RTCP 與毛坯設定](screenshots/mill-setup.png) · [直槽與鍵槽草稿](screenshots/mill-slot.png)

斜面板畫面右下的切削方向標籤曾擠成直排。直槽畫面顯示 OP1 尚未計算，儲存與模擬只包含已套用工序。

## 版本及重跑方式

- 開發基準為 `main` 的 `8ba821aa407c298547c3ab8b52c3e5aa573ba25e`，測試含本輪工作目錄修改。[原生建置輸出](logs/mill-occt.log) 記載 open-jcam 0.10.0，交接摘要記載 OCCT 7.8.1。
- 當時兩次建置離線頁的 SHA-256 據交接摘要均為 `202FF33B94E94579881D2ADC489DE859A40D8EDFBC34FD5BE805D38EB1C94D38`。後續車銑輪已更新離線頁。

使用 Windows、帶 Open CASCADE 的原生引擎及 WebAssembly。建置前需備妥相應版本的依賴，`CHROMIUM` 指向本機 Playwright 的 `chromium_headless_shell-1234` 執行檔。以下命令從專案根目錄執行。各批次曾分開執行，這裡按測試範圍合併列出。

```powershell
cargo rustc --crate-type=cdylib --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
npm run build
cargo test --locked --manifest-path rust/Cargo.toml --test ac_nc --test corner_feed --test dialects --test efficiency --test gcode --test inspection --test lathe --test mill_turn --test milling_posts --test oem_actions --test planning --test profile_cutters --test spindle --test strategies
cargo test --locked --manifest-path rust/Cargo.toml --test engine stdio_server_with_a_real_client
$oldFilter = $env:ACCEPTANCE
try {
  $env:ACCEPTANCE = 'a12'
  cargo test --locked --manifest-path rust/Cargo.toml --test acceptance -- --nocapture
} finally { $env:ACCEPTANCE = $oldFilter }
node tests/browser/run.cjs auto.test.cjs auto-corner.test.cjs auto-review.test.cjs cad-bindings.test.cjs cad-rebind.test.cjs draft-batch.test.cjs exact-iges.test.cjs export-gate.test.cjs feature-tree.test.cjs gcode-replay.test.cjs inspection-events.test.cjs language.test.cjs lathe.test.cjs lathe-live.test.cjs machine-profiles.test.cjs method-browser.test.cjs methods.test.cjs mill-turn.test.cjs milling.test.cjs milling-methods.test.cjs milling-twin.test.cjs native-face.test.cjs parts.test.cjs profile-cutters.test.cjs progress.test.cjs project-revision.test.cjs simulation-precision.test.cjs smart-cutters.test.cjs stock-precision.test.cjs telemetry.test.cjs twin-workspace.test.cjs workpiece.test.cjs
node tests/browser/run.cjs milling
```
