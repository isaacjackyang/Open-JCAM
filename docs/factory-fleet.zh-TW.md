# P3-8　全廠看板與背景採集

**班長只需開看板。** 採集電腦先啟動一次背景採集器，之後關閉瀏覽器、工作台或單機監看視窗，已設定的機台仍持續記錄。重新打開原生工作台，選「全廠看板」即可查看。離線 HTML 可看「看板範例」。範例資料與工廠紀錄分開。

![模擬全廠看板與異常清單](demos/factory/fleet.png)

## 第一次部署

1. 選一台保持開機且能連到各台 CNC 的電腦。確認 Agent 支援 `/current` 和 `/sample`。只有快照時可用 P3-7 的「機台監看」，兩次快照之間的短停、換刀則無法還原。解壓縮完整套件到固定位置，使用同一帳號執行採集器和原生工作台。Windows 不需為此安裝系統服務。
2. 在「全廠看板」的「首次設定」貼上機台網址，每行一台，可從試算表整欄複製。有現成代號時，直接貼上代號及網址兩欄。MES 網址可留白。需要關閉工作台後仍收到 Windows 通知時勾選「Windows 背景桌面通知」。按「下載機台設定檔」，將 `factory-fleet.json` 存在 `open-jcam.exe` 旁。這一步只在瀏覽器裡產生檔案，不測試連線或啟動採集。
3. 開啟原生工作台，選「全廠看板」→「啟動背景採集」。Windows 也可以直接按 `START_FLEET.cmd`，需要看板時再開 `START_UI.cmd`。核對機台、刀號、程式及最近資料時間。若現場已有 MES，對照[派工欄位與機台訊號](factory-connections.zh-TW.md)。
4. 先與一個實際班次的控制器及 MES 紀錄比對，再加入其他機台。變更設定後停止並重新啟動採集器。更改顯示名稱時保留原 `id`，更換機台或通道時改用新 `id`。
5. 要暫停整廠採集時，在看板選「停止背景採集」→「確認停止採集」，或在 Windows 按 `STOP_FLEET.cmd`。停止採集只影響紀錄，無法停止 CNC 動作。採集器不會寫入 NC、修改刀補、控制設備或替代量產放行。

首次設定省略代號時依行序自動產生 MC-01、MC-02。後續新增機器時請保留既有代號，避免重排順序。若多台 CNC 共用同一 Agent、有多通道、或 `/sample` 另有網址，請使用[進階範本](../examples/factory-fleet.json)手動填入 `device`、`path` 或 `sample`，存成 UTF-8 JSON。範本的 `.invalid` 網址只供示意，請換成現場實際位置。單機只需以下兩個欄位。

```json
{
  "machines": [
    { "id": "MC-01", "current": "https://cnc01.example.invalid/current" }
  ]
}
```

### 哪些設定只要填一次

| 欄位 | 用途 |
|---|---|
| `machines` | 1～32 台。每台的 `id` 必須唯一，限 1～48 個英文字母、數字、連字號或底線 |
| `machines[].current` | 必填。回傳當前機台資料的 MTConnectStreams XML 網址，通常以 `/current` 結尾 |
| `machines[].sample` | 歷史事件網址。若 `current` 結尾為 `/current`，可省略並自動換成 `/sample`。路徑不同時請明填 |
| `machines[].name` | 選填。看板上顯示的現場名稱，例如「一廠 1 號銑床」 |
| `machines[].device`、`machines[].path` | 多機或多通道時，填入 `DeviceStream` 的名稱或 UUID 及 Path 的 `componentId`。只回傳一台機、一個通道時可留白。相同來源、裝置與通道組合只能設定一次 |
| `mes` | 選填。整廠共用的唯讀派工 JSON 網址，欄位沿用 P3-7 的[MES 範例](demos/factory/mes-orders.json) |
| `interval_ms` | 讀取間隔，500～30,000 毫秒。範本採 2,000 毫秒 |
| `offline_s` | 離線提醒門檻，3～3,600 秒。範本採 15 秒。首次讀取失敗即顯示離線，持續失敗達門檻才提醒 |
| `stopped_s` | 長停機提醒門檻，1～86,400 秒。範本採 300 秒。短停紀錄獨立統計 |
| `retention_days` | 事件與已結案通知的保留期，1～365 天。範本採 30 天。機台累計、未結案通知及續讀進度繼續保留 |
| `notify` | 範本為 `false`。在 Windows 要接收桌面異常通知時改成 `true`，重新啟動採集器並核對通知設定 |

使用不含帳號、密碼、查詢參數或片段的 HTTP／HTTPS 網址。需要登入的 MES 可由廠內管理工具在啟動採集器時注入 `OPEN_JCAM_MES_TOKEN`，只用於 HTTPS 的 MES 端點。勿將密碼或權杖存入 JSON、捷徑或指令檔。採集器使用系統 curl，請確認電腦符合[唯讀轉接需求](factory-connections.zh-TW.md)。

## 交接與斷線補讀

- **先看異常，再看單機。** 選「需處理」或點通知中的機台名稱，核對工單、程式、最後讀值及近期事件。按「知悉」後仍須追蹤機台警報、離線、長停機或派工問題，確認是否已恢復。資料缺口按「知悉」後會結案，缺失的時間仍保留。
- **選擇通知方式。** 在看板按「開啟桌面通知」並允許瀏覽器通知，僅在原生看板保持開啟時有效。在 Windows 若關閉看板後仍需收到異常通知，請改用背景採集器的 `notify` 設定。
- **辨認狀態未知。** 當 CNC 回報 `UNAVAILABLE`，採集器停止沿用舊的運轉、產量和刀號。恢復通訊後須再收到執行狀態，才會累計對應時間。第一筆新計數和刀號作為起點。已知警報不會因訊號失聯而解除，仍須等到對應的 `Normal` 或急停 `ARMED`。
- **先核對統計期間。** 看板約每 3 秒更新。各機台的運轉、停機、短停、換刀和產量在重啟採集器後接續累計，跨班也不會歸零。首筆機台累計數只當起點。不能把各道工序的機台增量直接當成交貨良品。背景採集不會自動結批。工時與成本校正仍以 P3-7 已登錄且完工資料完整的報工為準。
- **斷線期間不必重按啟動。** 採集器會逐台重新連線，依上次保存的事件序號要求 `/sample?from=…&count=500`。Agent 在兩次讀取間保留的換刀、停機、恢復可逐筆還原。從運轉轉為停機再恢復，時間大於零且未滿 60 秒才列為短停。開始採集或缺口結束時若已在停機，只累計實際觀察的時長，不推算短停次數。[MTConnect 的 Sample 請求](https://model.mtconnect.org/Version2.4/Glossary/ProtocolTerms/samplerequest/)提供帶時間戳的事件資料。
- **核對未補回的空檔。** 同一 Agent 的緩衝區若只覆寫了較早的資料，採集器仍會補讀保留下來的事件。Agent 重啟、舊序號已被覆寫或來源沒有記錄的變化，請另比對控制器原始紀錄和 MES。若讀取時持續顯示離線，先確認 `/sample` 可用，再核對機台與採集電腦的時鐘。回應建立時間落後逾 30 秒或超前逾 10 秒會被拒收。
- **排查來源不符。** 採集器會核對裝置、通道、資料項目與[事件序號](https://model.mtconnect.org/Version2.6/Fundamentals/MTConnectProtocol/MTConnectStreamsResponseDocument/Header/)。如果[事件請求](https://model.mtconnect.org/Version2.9/Fundamentals/MTConnectProtocol/RESTProtocol/Agent/)持續失敗，確認兩個網址指向同一 Agent。若換了控制器或資料項目代號，請確認機台身分後採用新代號。
- **關閉工作台後仍須維持採集電腦運作。** 登出、關機、睡眠或強制結束採集器會中斷即時讀取與桌面通知。Windows 通知也受登入工作階段和系統通知設定影響。未啟用桌面通知時可在看板核對異常。

### 維護指令

在解壓縮目錄開啟 PowerShell，依需要選用一行。

```powershell
.\open-jcam.exe fleet start
.\open-jcam.exe fleet status
.\open-jcam.exe fleet stop
```

Linux 和 macOS 使用 `./open-jcam` 取代 `.\open-jcam.exe`，其餘參數相同。管理員可用 `fleet start "D:\Factory\factory-fleet.json"` 指定本次的設定檔，或在啟動採集器和工作台前設定 `OPEN_JCAM_FLEET_CONFIG` 指向同一份檔案。預設資料庫位於使用者家目錄的 `.open-jcam/fleet.sqlite3`。若指定 `OPEN_JCAM_DATA_DIR`，所有相關程序須使用同一個資料目錄。資料夾含內部生產紀錄，請限制存取。需備份時先停止採集器，再依廠內 SQLite 備份流程處理。

### Windows 選用的登入啟動

單次啟動足以在工作台關閉後持續採集。若希望指定帳號下次登入後自動啟動，先手動試跑成功，再從解壓縮目錄執行下列命令。這項設定只影響目前使用者。

```powershell
.\scripts\factory-fleet-login.ps1 -Action Enable
```

工具在目前帳號的[Windows 啟動資料夾](https://support.microsoft.com/en-us/windows/experience/startup-boot/configure-startup-applications-in-windows)建立 `Open-JCAM CNC Fleet.lnk`，目標是本套件的 `open-jcam.exe`，參數包含 `fleet start` 及所選設定檔的完整路徑。執行「Win + R」後輸入 `shell:startup` 可檢查該捷徑。搬移套件或變更設定檔位置後，從新目錄重新執行啟用命令。只存在於某個終端機的環境變數不會自動傳到下一次登入。

取消未來的登入啟動時，執行下列命令。若要同時結束目前的採集，再執行 `STOP_FLEET.cmd`。兩個登入命令都可加 `-WhatIf` 預覽。

```powershell
.\scripts\factory-fleet-login.ps1 -Action Disable
```

若廠內原則不允許執行 PowerShell 指令檔，請沿用手動啟動或由資訊人員依廠規部署。

## 試點驗收

| 實際核對項目 | 建議檢查方式 |
|---|---|
| 工作台關閉後能否記錄 | 關閉工作台，在相同帳號執行 `fleet status`。隔一段時間再開看板，核對關閉期間的事件 |
| 是否漏掉短停和換刀 | 利用測試 Agent 已知的事件序列，核對兩次讀取間發生的短停、恢復和刀號變更 |
| 斷線是否重複計數 | 由測試服務模擬暫時失聯與重送，再比對事件序號、件數和換刀次數。另測緩衝覆寫後的缺口 |
| 一台失聯是否影響其他機台 | 測試其中一個 Agent 暫停回應，確認其他機台照常更新，再核對離線提醒和恢復 |
| 停止是否生效 | 按停止後執行 `fleet status`，確認背景採集已結束。關閉看板本身不會停止採集 |

[工廠操作指南](factory-workbench.zh-TW.md) · [現場串接資料格式](factory-connections.zh-TW.md) · [規劃與驗收](factory-planning.zh-TW.md)
