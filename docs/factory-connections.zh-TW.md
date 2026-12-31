# P3-7｜連接 CNC 與 MES

工作台從 CNC 的 MTConnect Agent 讀取當前狀態，從生產管理系統（MES）讀取派工清單。兩邊都有資料時，先核對機台、控制器程式名稱及工單號。已在工作台登記的批號，再以 MES 的完整識別碼核對本機工單及各支程式。這條連線只做監看與報工，不會傳送 NC、修改刀補、啟停機台或解除量產鎖定。

## 先用一台機、一批工單核對

1. 設備人員確認 Agent 可回傳 `/current` 的 MTConnectStreams XML。若控制器未提供 MTConnect，需先由廠內轉接服務提供該格式。
2. 生管人員讓 MES 提供下方的派工 JSON。原系統若使用其他欄名，可以在廠內服務做一次對應，保留控制器上顯示的程式名稱與工單號。
3. 在工作台選擇下方其中一種連線方式。只回傳一台機和一個加工通道時，可讓工作台自動選取。多機或多通道時，指定機台名稱或 UUID 以及加工通道的 `componentId`。
4. 啟動監看，核對畫面上的機台、工單、批號、程式及刀號。監看視窗開啟期間約每 3 秒讀取一次，停止監看或關閉視窗後不再讀取。此模式需要工作台持續開啟。

### 兩份配對範例

[機台快照 XML](demos/factory/cnc-current.xml) 與 [MES 派工 JSON](demos/factory/mes-orders.json) 使用以下對應。範例的時間與識別碼為示意值。正式串接時應使用即時快照，並將示意識別碼換成該版工單與程式的完整值。

| 核對項目 | CNC | MES |
|---|---|---|
| 機台 | 名稱 `VMC-01`，UUID `mill-01` | `machine` 填 `VMC-01` 或 `mill-01` |
| 加工通道 | `Path` 的 `componentId` 為 `path1` | 由工作台指定通道，MES 用機台、程式和工單做配對 |
| 工單號 | 廠內擴充欄位 `shop:WorkOrder` 為 `WO-2401` | `workOrder` 為 `WO-2401` |
| 程式 | 主程式 `O1001` | `programs[0].program` 為 `O1001` |
| 批號 | 由派工資料指定 | `id` 為 `LOT-2401-01` |

XML 第一筆讀數中，刀號為 `T1`，累計數為 100、良品累計數為 98。這兩個計數器可能包含前幾批的產量。不能直接把它們填成這批的投入數和合格件數。範例因此保留 `actual: {}`。

### 何時會自動報工

先在工作台以本機工單登記批號，核對機台名稱或 UUID、工單號和每支程式在控制器上的名稱。將該批派工範本交給 MES，保留原有的批號、機台欄位、工單與程式識別碼。機台名稱及 UUID 都可供查找，但已登記的同一批須沿用原先選定的值。未登記的派工可供監看，不能自動寫入工單實績。

當 MES 回傳 `finished: true`，且本批占機分鐘、投入與良品數齊全，通過配對的正式批次才會自動結批。若已有同一工單或批號的報工草稿，工作台保留草稿供現場核對。演練資料不會寫入正式庫。CNC 的執行時間可能未包含架機、裝卸及等待，因此不能用它代替 MES 的整批占機分鐘。

## 連線方式

兩種方式都使用 HTTP GET 讀取 UTF-8，機台與 MES 每份回應各限 2 MiB（2,097,152 位元組）。請提供直接回傳資料的網址，勿填登入頁、重新導向網址、帳號、密碼或權杖。

### 瀏覽器直連

在監看視窗輸入機台的 `/current` 網址及 MES 派工網址。跨來源時，兩個服務都需透過 CORS 允許工作台來源讀取。瀏覽器可能限制 HTTPS 頁面連至 HTTP 或內網來源。此方式不需 curl。服務無法提供 CORS 或 MES 要求 Bearer 權杖時，可使用本機轉接。

### 本機轉接

由系統管理員在啟動原生工作台前設定環境變數。以下 PowerShell 範例使用不可連線的示意網域。請在已解壓的 Windows 套件目錄執行，先換成廠內核准的唯讀端點。

```powershell
$env:OPEN_JCAM_CNC_URL = 'https://cnc.example.invalid/current'
$env:OPEN_JCAM_MES_URL = 'https://mes.example.invalid/dispatch'
.\open-jcam.exe serve
```

- `OPEN_JCAM_CNC_URL` 指向機台快照，`OPEN_JCAM_MES_URL` 指向 MES 派工。設定變更後需重啟原生工作台。
- 若 MES 需要驗證，請由廠內管理工具將唯讀權杖注入 `OPEN_JCAM_MES_TOKEN`。只填權杖本身。轉接器僅會向 HTTPS 的 MES 網址加入 Bearer 標頭，不會把權杖送給 CNC。請勿把權杖寫入範本、網址或共用啟動檔。
- 工作台透過本機 `/factory-feed/cnc`、`/factory-feed/mes` 讀取兩個固定來源。瀏覽器不能用這兩個路徑指定其他轉送網址。轉接器僅接受狀態碼 200 的有效回應，不跟隨重新導向。
- 只有本機轉接需要系統提供 curl 7.61.0 以上版本。Windows 使用系統目錄的 `System32\curl.exe`，其他平台使用 `/usr/bin/curl`。可查閱 [curl 官方選項版本表](https://curl.se/docs/optionsall.html) 的 `--disallow-username-in-url`。

## 機台端資料

使用 [MTConnect 官方資訊模型](https://model.mtconnect.org/) 的 Streams 文件。工作台讀取 `/current` 快照。以下列出本版會使用的主要訊號，實際能取得哪些資料取決於機台及轉接器。

| 節點 | 用途 |
|---|---|
| `Header` | 使用 `creationTime`、`instanceId` 和 `nextSequence` 判讀快照。時間須有時區。個別訊號的時間可能較早，例如上一把刀剛換上時的時間 |
| `DeviceStream`、`ComponentStream` | 裝置用 `name` 或 `uuid`，加工通道用 `component="Path"` 的 `componentId`。多通道時需在選中通道提供可歸屬的加工訊號 |
| `Availability`、`Execution`、`ControllerMode` | 分別提供設備可用性、執行狀態與控制模式。沒有執行訊號時，不能只靠軸移動推定正在生產 |
| `Program` | 優先讀 `MAIN`，其次是未指定子類別的程式，再其次為 `ACTIVE`。主程式明確回報 `UNAVAILABLE` 時不拿副程式代替 |
| `ToolNumber`、`ToolId` | 目前刀號，優先用 `ToolNumber`。兩次快照間可能發生多次換刀，監看只能辨識有讀到的變化 |
| `PartCount` | 總數依序選 `COMPLETE`、`ALL`、未指定子類別的計數。良品讀 `GOOD`。缺少良品計數時，須另由品管或 MES 提供 |
| `Condition`、`EmergencyStop` | 讀取 `Fault` 的原廠代碼與訊息，並辨識 `TRIGGERED`。一般警告或正常訊號本身不構成停機原因 |

可選的廠內擴充欄位包括工單號 `WorkOrder`、`WorkOrderId`、`JobId`、`JobOrderId`，以及停機原因 `StopReason`、`DowntimeReason`。每種用途擇一回傳。識別碼、序號或同一用途的值重複而無法判定時，請先修正來源。快照輪詢可能漏掉兩次讀取間的短暫事件，驗收時應用機台事件紀錄交叉核對。

### 判讀時間和稼動率

相鄰兩筆有效快照之間，按前一筆的執行狀態分類。`ACTIVE` 計入運轉時間，待機、暫停、程式停止等已知狀態計入停機。停機原因優先採用 CNC 警報，再看已配對的 MES 原因及機台提供的原因。無訊號、狀態不明、Agent 重啟、讀取中斷或取樣間隔超過 15 秒的區間列為缺口。

稼動率 ＝ 運轉時間 ÷（運轉時間 ＋ 停機時間）。資料覆蓋率 ＝ 有效時間 ÷（有效時間 ＋ 缺口）。例如監看期間運轉 40 分、停機 10 分、缺口 10 分，稼動率為 80%，資料覆蓋率為 83.3%。未監看的班次不能據此推算。

## MES 派工資料

回傳單筆派工物件，或使用 `{"orders":[...]}` 一次回傳最多 512 筆。沒有派工時可送 `{"orders":[]}`。每次提供完整現況，沿用同一批號。欄位請按下表命名，勿加入程式本文、圖檔、覆核或放行資料。

| 欄位 | 規則 |
|---|---|
| `machine` | 必填，與 CNC 的機台名稱或 UUID 完整相同 |
| `workOrder` | 廠內工單號，省略時沿用 `id`。CNC 若提供工單號，兩邊須相符 |
| `id` | 必填，唯一批號。同一批號只能出現一次，換批要換號 |
| `job` | 必填，Open-JCAM 工單的 `snapshot_sha256`，64 位小寫十六進位字元 |
| `programs` | 必填，1 到 64 筆。雙面加工可在同一批列出正、背面程式 |
| `programs[].program` | 必填，控制器實際顯示的程式名稱或 O 號，同批不可重複。保留大小寫與前導零 |
| `programs[].sha256` | 必填，該支程式的 `nc_sha256`，64 位小寫十六進位字元。不得使用作業單上的短碼 |
| `reason` | 選填，當前停機原因。無資料時留 `null` 或省略，恢復生產後清除舊原因 |
| `finished` | 選填，布林值，預設 `false`。MES 回報完工時設為 `true`，且 `actual` 至少提供一項有效量測 |
| `actual` | 選填，預設空物件。依[工廠實績格式](factory-observations.zh-TW.md)提供本批累計的 `minutes`、`qty`、`good`、`tools`、`material`、`machine`、`wear`、`fixture`、`extra`。其中 `actual.machine` 是加工金額 |

機台、工單、批號、程式名稱與停機原因均使用 1 到 128 字元的字串，不含首尾空白或控制字元。CNC 沒有提供工單號時，僅在機台和程式唯一對應一批時配對。若 `O1001` 同時對應兩批，應提供可唯一辨識的 CNC 工單號，或讓 MES 只回傳當前派工。不能用最近一張工單猜測。

### 完工時的回應示例

以下為單筆派工的完整回應，與前述 JSON 使用相同批號。占機為整批 48 分鐘，投入 12 件、合格 11 件。若有分刀資料可再提供 `actual.tools`。此例的每件合格成本為 110 元。

```json
{
  "machine": "VMC-01",
  "workOrder": "WO-2401",
  "id": "LOT-2401-01",
  "job": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "programs": [
    {
      "program": "O1001",
      "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  ],
  "finished": true,
  "actual": {
    "minutes": 48,
    "qty": 12,
    "good": 11,
    "material": 300,
    "machine": 800,
    "wear": 60,
    "fixture": 50,
    "extra": 0
  },
  "reason": null
}
```

## 現場交接檢查

- **配對錯誤**　先看機台與通道，再比對工單號、程式名稱及兩個完整識別碼。MES 的程式對應是派工資料，無法證明控制器內的程式本文未被修改。
- **未取得資料**　分別確認兩個端點回傳的格式、回應大小與時間。直連先檢查 CORS，本機轉接則核對環境變數、curl 和 MES 權杖。
- **產量或換刀數不同**　核對機台計數器是否曾重置、是否按工序計數，以及一件工件是否經過多個程式。請勿把同一件的正面與背面各算成一件成品。

[回到工廠操作指南](factory-workbench.zh-TW.md) · [查看規劃與驗收](factory-planning.zh-TW.md)
