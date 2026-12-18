# 效能量測與回歸判定

從專案根目錄執行，先準備 release 原生引擎、已建置的離線工作台及專案 Playwright 瀏覽器。可用 `OPEN_JCAM_ENGINE` 指向同版引擎副本，並以 `CHROMIUM` 指定瀏覽器。以下指令使用 PowerShell。

```powershell
node scripts/bench.cjs --runs 2 --json windows-benchmark.json
$env:OPEN_JCAM_BUDGETS='enforce'
node tests/browser/playback-budget.test.cjs --runs 2 --json playback.json
node --test tests/bench.test.cjs
```

執行 `node scripts/bench.cjs --grid 128 --step 4 --runs 2 --json small.json` 可快速檢查資料是否完整。小案例共 33,794 面，僅報告結果。標準工作量為 708 × 708 格、1,008,194 面、精加工步距 1 mm。每輪檢查動作數、過切格、NC 行數與重播刀位是否一致。

- 每次啟動基準程式，第一輪使用空白資料目錄。後續輪次使用相同地形、路徑與引擎資料目錄。每個階段均啟動獨立原生程序，作業系統檔案快取維持原狀。重新執行指令可取得另一組冷、暖資料。
- 原生基準在 Windows 預設跑兩輪，其他平台預設跑一輪。符合平台、引擎與工作量時超標會回傳非零狀態。只想記錄數據可加 `--report-only`。引擎失敗、輸出無效、過切與刀路數量不一致仍會使測試失敗。
- 回放第一輪和後續輪次共用同一頁及同一份刀路，均從刀位 0 開始。設定 `OPEN_JCAM_BUDGETS=enforce` 會對相符的瀏覽器組態檢查門檻。原生與回放報表可分別查看 `budget.matched_profile` 和 `matched_profile`，確認是否已配對。
- Linux 參考環境及預算見 [budgets.json](budgets.json)，適用於 GitHub 託管的 Linux 無 OCCT 版本。在其他 Linux 無 OCCT 環境可明確設定 `OPEN_JCAM_BUDGETS=enforce` 來套用相同預算。
- Windows 參考環境及兩組來源讀值見 [windows-1950x.json](windows-1950x.json)。硬體、Windows 版本、可用邏輯處理器、Node 主版本、OCCT 版本或標準工作量不符時，Windows 不套用這組上限。回放還會比對 Chromium 版本、SwiftShader、視窗尺寸、倍速、刀位數與測量視窗。

## Windows 參考數據

這台主機採用 Threadripper 1950X、32 個邏輯處理器、128 GiB 記憶體、Windows 10.0.26100 x64 及 OCCT 7.8.1。2026-12-17 的兩組校準資料各包含一次冷跑及一次暖跑。依專案既有預算慣例，每個上限使用兩組同項較高值的兩倍，無條件進位到整秒或整 MiB。每輪數據及判定均會寫入 JSON。當次測量不參與門檻計算。

| 階段 | 冷跑上限（秒） | 暖跑上限（秒） | 冷跑上限（MiB） | 暖跑上限（MiB） |
| --- | ---: | ---: | ---: | ---: |
| 大型 STL 匯入 | 5 | 4 | 168 | 160 |
| 刀路規劃 | 36 | 24 | 1,787 | 1,783 |
| 整件驗證 | 75 | 46 | 2,332 | 2,333 |
| 後處理與回讀 | 80 | 59 | 2,670 | 2,677 |
| NC 回放資料生成 | 95 | 117 | 3,137 | 3,120 |

回放採 TEST.stl、12,099 個刀位、64 倍速、1400 × 1000、Chromium 151.0.7922.34 SwiftShader。FPS 下限取同項較低值的一半向下取整，幀間隔第 95 百分位取同項較高值的兩倍向上取整。首輪下限為 9 FPS、再次播放為 8 FPS，兩者的 P95 上限皆為 267 ms。這組數字用來找出明顯回歸，樣本有限且量測時另有其他工作，不代表流暢度目標或硬體加速效能。若要調整基準，保留冷暖兩輪的原始報告，連同機器、引擎、工作量與變更理由一起審視。

## 欄位與限制

| 欄位 | 如何解讀 |
| --- | --- |
| `measured.*.seconds`、`peak_mb` | 各原生程序的牆鐘秒數與峰值工作集，記憶體數值單位為 MiB。Windows 在程序結束且仍持有控制代碼時讀取 PeakWorkingSetSize，排除 PowerShell 啟動。Linux 每 100 ms 讀取 VmHWM，短程序可能為空。模擬、後處理與回放各含部分規劃工作，無法直接相加推算互動等待時間。 |
| `phases.machine_audit` | 自 audit 起點到終點進度的觀測時間，涵蓋數位雙生、可達性與主軸檢查。 |
| `phases.design_height_bands`、`phases.stock_removal_bands` | 依 Z-map 的兩輪 stock 進度分別記錄設計面高度與去料分帶。只計首次至完成通知之間的時間，未涵蓋分帶前準備和完成後彙整。`first_done` 大於 0 表示第一個通知前已有部分工作完成。無法明確區分兩輪時保留空值。 |
| `max_observed_rss_mb` | 進度通知抵達時取樣的整個原生程序常駐記憶體最大值。包含之前已配置的資料，取樣之間仍可能出現尖峰。各子階段無獨立的峰值計數器，`peak_mb` 保留空值。 |
| `serialize_part_ms`、`write_part_ms`、`output_read_ms`、`output_parse_ms` | Node.js 序列化工件、寫入工件、讀取階段結果及解析 JSON 的各別時間。原生輸出序列化含在程序秒數內，現有進度未提供可獨立計時的邊界。 |
| `elapsed_ms`、`fps`、`p95_frame_ms` | 回放以動畫幀時間戳記計算，最多觀察約四秒，刀位到終點時提前停止。這是瀏覽器幀間隔，包含排程等待，無法從中拆出 GPU 繪製時間。 |
| `js_heap_mb`、`js_heap_after_mb` | DevTools 在各階段邊界取樣的 V8 已用堆積空間。瀏覽器整體和 GPU 峰值未量得，均保留空值。 |