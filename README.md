# Open-JCAM 0.10

[English](README.en.md) · 繁體中文

Open-JCAM 是開源多軸 CAD/CAM 工作台，計算核心是單一的 Rust 原生引擎，內建 Open CASCADE 與 **Model Context Protocol（MCP）**，目標是可在工廠使用的完整 CAM。你可以在 CAD 畫面上選面、選刀、編排工序，也可以把同一份工件專案交給 Hermes 等支援 MCP 的 AI Agent，請它呼叫本機 CAM 核心計算刀路、執行模擬、估算工時，並產生與回讀 G-code。

## 用 AI Agent 做 CAM

原生引擎的 MCP 服務（`open-jcam mcp`）提供 47 個工具。Agent 可先查詢支援的工法，依材料牌號與刀徑取得切削參數建議，再把工件的機台、刀具與工序設定傳給加工工具。每一步都會傳回結構化結果，因此你可以追問「哪一道工序最花時間？」或請它指出 NC 回讀報告對應的工序。

**試跑一個圓弧工件。** 連接 MCP 後，把[圓弧範例專案](examples/arc.part.json)附給 Agent，輸入以下要求。

> 請用 open-jcam 處理附件中的工件。先規劃刀路並執行模擬，再列出切削時間、程式運動總時間，以及還缺哪些機台節拍。最後產生 G-code，把產生的 NC 送回 Open-JCAM 驗證，並告訴我圓弧用了哪個指令。

Agent 可依序呼叫 `plan_toolpath`、`simulate`、`estimate_machining_time`、`postprocess` 與 `verify_nc`。用範例原始設定，切削約 **28.27 秒**，含進退刀與定位的程式運動共 **41.95 秒**，圓弧輸出為 `G3`。換刀、主軸啟動及停止時間尚未設定，因此整件節拍仍待補齊。

Windows 使用者可雙擊 `INSTALL_HERMES_MCP.cmd` 連接 Hermes。其他支援 stdio 的 MCP 用戶端直接連接 `open-jcam mcp`。[Hermes 安裝方式](#windows-安裝-hermes-agent-的-mcp) · [通用連線設定與工具清單](#原生引擎cli-與-mcp)

## 加工能力

目前可執行的流程包含 STL 球刀曲面加工、從三角網格產生 A/C 同動刀路、三軸平刀加工、虛擬旋轉台運動學、球頭三維材料移除、XYZC 車銑工序互鎖，五種控制器的三軸直線 NC 草稿，以及虛擬 A/C 雙轉台的 LinuxCNC 五軸後處理與 NC 切削模擬。計算全部由 Rust 原生引擎完成；離線 HTML 使用同一個核心編譯成的 WebAssembly。

產品目標、使用者的加工意圖與每項可查核的試件，見[需求追溯表](docs/requirements.zh-TW.md)與[軟體設計說明書](docs/SDD.zh-TW.md)。

## 產品方向：只做 Rust 原生引擎

自 2026-12-04 起停止 Python 版的功能開發，產品只交付 Rust 原生引擎 `open-jcam`；2026-12-05 起儲存庫不再有 Python 執行期依賴（SDD §12 G4），舊的 Python 套件、CLI／MCP、測試與腳本封存在 `legacy/`。原本 Python 與 Rust 兩套核心並行，每項功能要寫兩次、驗兩次；Open CASCADE 靜態連結進原生引擎後，STEP／IGES 匯入、精確去料、原生曲面取樣與 CAD 版本比對都已不需要 Python 或 FreeCAD。

| 項目 | 現況 | 下一步 |
|---|---|---|
| 計算核心 | 規劃、模擬、後處理、NC 回讀、運動學、大型網格與 B-rep 全在原生引擎 | 新功能只在 Rust 實作 |
| CLI 與 MCP | `open-jcam` 與 `open-jcam mcp` 提供完整命令與 47 個工具，契約錄在 `acceptance/golden/contract/mcp-tools.json` | — |
| 本機工作台 | `open-jcam serve` 原生主機；`START_UI.cmd` 直接啟動原生執行檔 | — |
| CAD 核心 | `--features occt` 內建 Open CASCADE 7.8.1，是唯一的 CAD 核心 | — |
| 工法配方 | `rust/recipes/*.recipe`（Python 語法子集）由 `build.rs` 在建置時編譯 | — |
| 發行 | 推送版本標籤即為 Windows、Linux、macOS 打包內建 Open CASCADE 的執行檔，附授權、SHA256SUMS、Sigstore 簽章與建置來源證明；`open-jcam migrate` 遷移舊格式專案 | 作業系統程式碼簽章（Authenticode、Apple 公證）需另備憑證 |
| 驗收 | `cargo test`（Rust 整合測試與 `acceptance/` 語言無關驗收檔）及 Node Playwright 瀏覽器測試，都直接對原生執行檔 | 舊 Python 測試與瀏覽器測試封存在 `legacy/` |
| 實機與控制器 | 五種方言經獨立解譯器回讀（A12）；`open-jcam commission` 檢查實機量測紀錄並把量測後的機台設定檔與刀補入庫 | 取得第一台實機資料（X03），完成零點對位、空跑與試切 |

「工業可用」的判定與十道關卡（原生工作台主機、驗收移植、發行簽章、移除 Python、工法覆蓋、實機與控制器、整機碰撞、修訂與刀具追溯、效能預算、解析器穩健性）見 [SDD 第 12 節](docs/SDD.zh-TW.md#12工業化目標與路線)。在一個機型與控制器組合完成實機量測、空跑與試切前，相容表只標為虛擬驗收。

**目前進度（2026-12-06）**　十道關卡中 G1～G5、G7～G10 已完成。G6（實機與控制器）的軟體部分已完成：方言獨立回讀與 GRBL 拒絕（A12）、實機調機紀錄的檢查與入庫（A101）、機台專用動作的回讀報告（A13，見 A102）。外部 CAM 或手改的 G-code 可在數位雙生回放並重跑切削模擬（A103）。G6 剩下的部分需要第一台實機的資料（X03）：軸向與行程、旋轉中心量測、機件與夾具外形、刀補表、OEM M 碼與 I/O、零點對位，以及空跑與試切。

右上角的「語言」可在繁體中文與 English 間切換。首次開啟使用繁體中文。新增翻譯與離線建置方式見[介面語言說明](docs/i18n.zh-TW.md)。

## 下載發行版

[發行頁](https://github.com/isaacjackyang/Open-JCAM/releases)提供三個平台的壓縮檔，內含內建 Open CASCADE 的 `open-jcam` 執行檔、離線工作台、啟動程式、範例、`schemas/`、授權與 `THIRD-PARTY/` 第三方聲明，以及列出每個檔案 SHA-256 的 `manifest.json`。不需要 Python、FreeCAD 或網路。

| 壓縮檔 | 平台 |
|---|---|
| `open-jcam-<版本>-windows-x64.zip` | Windows 10 以上 x64，已附 Visual C++ 執行階段 |
| `open-jcam-<版本>-linux-x64.tar.gz` | Linux x64，glibc 2.39 以上（Ubuntu 24.04、Debian 13、Fedora 40） |
| `open-jcam-<版本>-macos-arm64.tar.gz` | Apple 晶片的 macOS |

解壓後，Windows 雙擊 `START_UI.cmd`，Linux／macOS 執行 `./start-ui.sh`；`open-jcam mcp` 啟動 MCP Server。下載後可用 `sha256sum -c SHA256SUMS --ignore-missing` 核對，`SHA256SUMS.sigstore.json` 是以發行工作流程身分做的 Sigstore 簽章（`cosign verify-blob`），每個壓縮檔也有 GitHub 建置來源證明（`gh attestation verify <檔名> --repo isaacjackyang/Open-JCAM`），完整指令附在各版說明。執行檔尚未以作業系統憑證簽章：Windows SmartScreen 可能要求確認，macOS 解壓後執行 `xattr -dr com.apple.quarantine open-jcam-*` 移除隔離標記。

發行流程在推送 `v<版本>` 標籤時執行（[release.yml](.github/workflows/release.yml)）：先重跑整套驗證，在全新的執行器上把每個壓縮檔解開，只用其中的檔案、在無網路（Linux）且遮蔽 Python 的環境完成 M1 加工鏈（方料、直槽、三軸刀路、去料與 536.55 mm³ 解析體積、後處理、NC 回讀、STEP 匯入、MCP 與工作台主機），再以 Chromium 跑工作台的 STEP 流程；之後建立草稿發行頁，從發行頁下載三個壓縮檔再驗一次，全部通過才公開。

### 舊專案遷移

`open-jcam migrate <專案.json>` 把舊版存的工件、專案或工法檔升到目前格式，輸出變更清單與新文件；`--out <新檔>` 另存，原檔不會被改寫，也不能覆寫原檔。較新版本產生的檔案會被拒絕，不會以不認得的欄位勉強讀取。每次升級格式版本都要在 `rust/src/migrate.rs` 加入遷移步驟，並在 `acceptance/migrations/` 放入舊格式文件；`cargo test --test migrate` 檢查遷移後各命令的輸出與原檔逐位元組相同。

## 從原始碼啟動工作台（Windows）

在專案資料夾雙擊 `START_UI.cmd`。它依序尋找同資料夾、`bin\` 或 `rust\target\release\` 的 `open-jcam.exe`，以 `open-jcam serve` 在預設瀏覽器開啟工作台；使用期間請保留命令提示字元視窗。從原始碼使用時請先以 `cargo build --release --features occt --manifest-path rust/Cargo.toml` 建置內建 Open CASCADE 的執行檔（見「內建 Open CASCADE」）。找不到原生執行檔時直接開啟離線 HTML，並提示下載發行版或自行建置。

在 Git 複製的專案資料夾雙擊 `UPDATE.cmd`，即可從目前分支的追蹤分支更新。更新完成後重新執行 `START_UI.cmd`。如果本機與遠端分支已分岔，視窗會保留 Git 訊息供查閱。

### Windows 安裝 Hermes Agent 的 MCP

先在平常啟動 Hermes 的終端機確認 `hermes --version` 能執行，再從專案根目錄（或解開的發行資料夾）雙擊 `INSTALL_HERMES_MCP.cmd`。程式優先使用 Windows 版 Hermes：找到 `open-jcam.exe` 後，在同一資料夾建立名為 `open-jcam-mcp.exe` 的硬連結（不同磁碟時改為複製）。以這個名稱執行時，原生引擎就是 MCP 服務。接著呼叫 `hermes mcp add open-jcam` 登錄 stdio 服務，再以 `hermes mcp test open-jcam` 測試連線。依 Hermes 畫面選擇工具；重新安裝時，Hermes 可能會詢問是否更新同名登錄。完成後開啟新的 Hermes 對話，輸入「請用 open-jcam 的 list_capabilities 列出加工能力」。不需要 Python。

只有 Hermes 裝在 WSL2 裡才需要 WSL。找不到 Windows 版時，安裝程式會嘗試預設的 WSL 發行版。也可在 Windows 命令提示字元執行 `INSTALL_HERMES_MCP.cmd --wsl Ubuntu` 指定已安裝的發行版。這時由 Linux 端的 Hermes 執行 `scripts/install-hermes-mcp.sh`，登錄 Linux 版執行檔（解開的 Linux 發行版，或在 WSL 內建置的 `rust/target/release/open-jcam`）的 `open-jcam-mcp` 符號連結；Linux 與 macOS 也可直接執行這支腳本。[Hermes MCP 說明](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp)

## CAD 工作區的工件專案

在「CAD 加工工作區」按 **新增工件專案**。一個專案對應一個工件，建立時指定機台與刀庫。機台的軸配置、行程及後處理，以及刀庫的刀位、刀具和刀柄尺寸，都隨工件保存。可從虛擬機台、已儲存的機台設定檔、內建刀庫或具名的 `.tools.json` 刀庫檔開始。

1. 在「工件與模型」載入 STEP／IGES，或選「設定專案毛坯」用方料開始。專案可在尚無工序時儲存。
2. 在 CAD 畫面選面或邊、裝夾、工法及刀具，或從工法庫加入參數式工序。在「加工工序」調整順序與加工條件。要重用這組刀庫，可在「整件刀庫」命名後匯出。
3. 在「切削模擬」檢查這件工件的逐刀材料移除。XYZC 工件預設顯示車銑驗證與剩料截面。
4. 在「輸出 G code」驗證整件後，按「回讀並匯出整件 NC」取得加工檔。用「開啟工件專案」讀取 `.part.json` 可回到這件工件的 CAD 畫面。

在 CAD 畫面右側展開「自動辨識孔與口袋」，按「辨識孔與口袋」可從裝夾 +Z 方向找出軸向平行 Z 的圓孔（貫穿、盲孔、沉頭孔）、Z0 以下的封閉口袋與開放台階，以及其中的島。同徑同深的孔合併為一道直鑽，沉頭孔另加沉座孔；口袋與台階轉為多邊形口袋，並選用規劃器放得進的最大平刀。逐項確認後按「建立勾選的工序」，工作台會計算全部刀路再加入專案。孔口位於 Z0 的孔會綁定原生圓邊。

CAD 畫面勾選「量測」後，點模型上的面或邊，或從「量測對象 A／B」清單選擇。單一對象顯示邊長、圓直徑與圓心、面積與平面法向；兩個對象另顯示兩點或圓心距離、夾角、平行面距離、點到平面距離與最短距離。座標以目前裝夾的工作座標表示。工件專案的修改可按「復原」「重做」，或在文字欄以外按 Ctrl+Z、Ctrl+Y（Ctrl+Shift+Z）。開啟或新增工件專案會清除修改記錄。

### 本機工件修訂

從 `START_UI.cmd` 開啟的工作台按「本機工件修訂」。輸入工件 ID，初次儲存時將修訂號碼填 0。後續儲存以讀取的修訂號碼為基準，也可開啟指定歷史版本。另一個工作台或工具接續儲存時，過期基準會收到衝突訊息。

本機工作台、CLI 的 `project-revision` 和 MCP 的 `project_revision` 共用 `OPEN_JCAM_DATA_DIR/projects`。使用預設設定時，資料位於使用者家目錄的 `.open-jcam/projects`。寫入需要支援硬連結的檔案系統，例如 NTFS 或 ext4。以 `{"project_id":"shaft","expected_revision":0,"project":…}` 儲存完整工件 JSON。只傳 `project_id` 可讀取最新快照，另加 `revision_number` 可讀歷史版本。

### 跨裝夾承接前刀剩料

在 CAD 加工特徵樹選「前工序高度格殘料開粗」或「平面殘料清除」，選擇前刀剩料工序和目的裝夾。可選「沿用已對齊高度格」或「依裝夾重建高度格」。重建時可設定不同網格邊長、平移及旋轉。若裝夾改變 Z 方向且來源工序沒有保存底部，填入來源裝夾座標的毛坯底部 Z。目的裝夾的 XY 原點須使轉換後的毛坯落於第一象限，Z0 須達到轉換後的素材頂面。

重建會把原高度格的材料柱投影到新裝夾，為每格保留可能存在材料的最高點。粗格距及傾斜可能讓保守上界多保留材料。CLI 與 MCP 可在後刀工序設定 `stock_from` 與 `stock_transfer`。空物件可用於平行 Z 的重建或繼承已知底部，`stock_transfer.source_bottom_mm` 用於指定來源底部。每一方向最多 48 格。[驗收與適用範圍](docs/SDD.zh-TW.md)

### 從 NC 播放虛擬旋轉台與車銑雙生

以虛擬 XYZ、XYZA 或 XYZAC 銑削工件開啟 CAD 的「數位雙生模擬」。可回讀目前工件的 NC，或載入由相同工件產生的 NC。畫面顯示回讀軸值、行號及 G93／G94 指令時間，並帶動虛擬轉台與刀具。可選擇刀路、調速、逐步或直接顯示該條切完的結果。平刀、圓鼻刀、球刀及軸向鑽頭的體素去料以毛坯或 CAD 外框為原料，畫面標示取樣格距。工作台亦保留規劃圖供檢查被阻擋的工序。

`open-jcam replay-nc examples/indexed-side.part.json` 可回讀自動產生的 NC，另加 `--nc path/to/part.ngc` 可載入既有程式。Rust CLI 接受相同命令。回放支援 LinuxCNC、FANUC、三菱與 Siemens 虛擬樣板的線性運動和 XY 圓弧。原版 GRBL 支援單刀三軸子集。LinuxCNC 試件另以獨立解譯器核對。實測機台時序與 OEM 設定的驗收見 SDD。[驗收與待辦](docs/SDD.zh-TW.md#2026-12-02-進度與待辦)

虛擬 LinuxCNC XYZC 也可使用同一頁籤。軸套範例可顯示車削與動力刀工序、受控 C 軸角度、並從逐條細節查到換刀、主軸及 M66 等動作所在行。同步車螺紋使用 G33，支援該循環的銑床樣板也可回放 G33.1 的下刀與返回。3D 車銑畫面和 Z 截面會隨刀位顯示剩料。可調速、逐條播放、一步一刀位、退回或直接看單條結果，切除面按刀路分色。同步細節顯示從 S、K、M3／M4 推算的帶方向轉數。

可執行 `open-jcam replay-nc examples/reclamp-thread.part.json` 試看車削、動力刀、翻面和 G33 的去料。Rust CLI 接受同一指令，MCP 使用 `replay_rotary_nc`。XYZC 的 `chuck_replay` 以 `initial_rows` 保存毛坯，以 `events` 保存 NC 刀位對應的切除區間。NC 回讀完成後，缺少毛坯或逐段計算超出預算時，仍可播放軸值。

### 回放外部 G-code 並重跑切削模擬

外部 CAM 產生或手改的三軸、四軸、五軸程式，可在「數位雙生模擬」按「載入外部 G-code」（.ngc、.nc、.mpf、.spf、.tap、.gcode、.cnc、.eia 等）。尚未規劃刀路的工件直接回放；已有刀路的工件先以逐字回讀比對，不相符時按「改以外部 G-code 回放」。通用解譯器依專案的機台、裝夾（G54～G59）與刀具（依刀位號）逐段執行：單位、絕對／增量、G17／G18／G19 圓弧、鑽孔循環、刀長補正、反時間進給與 TCP 皆依程式的模態狀態。回放後沿用同一畫面播放、檢查整機碰撞與超程、重跑體素去料，有 CAD 時另比對過切與殘料。「G-code 檢查」依 NC 行列出快速移動切入材料、主軸停止時切削、超過機台進給或轉速上限，按下即跳到該處；略過的指令（例如 G41／G42 刀補不套用、未知 M 碼）收在可展開的清單。巨集變數、副程式、傾斜面（G68.2／CYCLE800）等無法安全回放的內容會指出行號並拒絕。時間依指令進給與快速速率估計，未含加減速。

命令列使用 `open-jcam replay-gcode examples/arc.part.json --nc path/to/program.nc`，MCP 使用 `replay_gcode`（可帶 `nc_asset_sha256`、`dialect`、起始 `setup` 與 `tool`；預設只回傳檢查結果，`include_trace` 另回傳逐取樣軌跡）。[規格與驗收](docs/SDD.zh-TW.md#v010-軟體驗收)

### 保存與重用三維剩料

虛擬 XYZA／XYZAC 可在「數位雙生模擬」由明訂毛坯或 CAD 外框開始計算體素去料。XYZ 先設定有厚度的模擬毛坯。回讀 NC 後，切換到要交接的刀位，按「匯出目前三維剩料」存成 `.stock.json`。在要接續的銑削工件開啟同一頁籤，按「匯入三維剩料」，即可用後續 NC 繼續模擬。素材格留在原材料座標，目的裝夾可旋轉或翻面。若剩料檔來自 CAD，目的工件須使用相同 CAD 版本及模型擺放。匯入的剩料會隨工件專案儲存，可按「改用原始毛坯」切回。

CLI 與 MCP 以相同資料格式回傳 `milling_replay.initial`、`events` 與 `remaining`。CLI 用 `replay-nc`，MCP 用 `replay_rotary_nc`。將 `remaining` 放入下一工件的 `milling_stock` 可延續去料。孔洞與空腔依體素解析度保留。

在「前工序高度格殘料開粗」或「平面殘料清除」的「前刀剩料」面板，可將「剩料裁切來源」選成「本專案前序刀路」或「匯入的三維剩料」。前序刀路模式會從模擬毛坯、CAD 外框或已匯入的起始剩料計算前序 NC 的實際去料。重算清角時會按目前工序順序更新，沿用目標高度格與留量裁切定軸平刀的空走段。「原生曲面五軸球刀精修」也可選相同剩料來源。系統可略過整道空切，也能在同一道內略過確認無料的區段。須通過原始 CAD、剩料、治具與機台行程的退刀及重接檢查。深腔與倒扣沿用原生精修可產生的刀路和可驗證的軸向出口。[清角設定](docs/machining-methods.zh-TW.md#依三維剩料裁切清角刀路)

### MTConnect 遙測對照

在 CAD 工作區開啟「數位雙生模擬」，完成 NC 回讀後展開「MTConnect 遙測」。可從 MTConnectStreams XML 載入 `Position/ACTUAL` 觀測，也可輸入可供瀏覽器跨來源讀取的 MTConnect `/current` 網址，按「開始唯讀連線」每秒擷取位置快照。需要跨來源時，請在 MTConnect Agent 開放工作台來源的 CORS 讀取權限。

可用圓弧工件與隨附的遙測檔試用。選擇 `virtual-mill`，把 X、Y、Z 分別對應 `x-act`、`y-act`、`z-act`，倍率填 −1、1、25.4，偏置填 0、−4、0。開始時間輸入 `2026-12-02T08:00:00Z`，選到第一個刀位會顯示推算刀尖 (2.000, 0.000, 38.100) mm。把開始時間改成 `2026-12-02T08:00:00.600Z` 可看到 X 訊號不可用。[圓弧工件](examples/arc.part.json) · [遙測範例](examples/arc.mtconnect.xml)

每個刀位以 NC 指令時間對齊遙測時間，分開顯示指令值、實測值和偏差。過期、缺樣、延遲或不可用時，對應項目保留狀態並省略數值。儲存的 JSON 會包含觀測值、來源與採集時間、軸映射、偏置及對齊設定，開啟後可再比對。工作台的切削結果仍依模擬產生。每秒快照適用於觀察及核對，現場座標和週期仍待實機校驗。

同步切削另可輸入「主軸連續角度資料 ID」。來源可用 XML 的 `Position/ACTUAL` 或 `Angle/ACTUAL`，並以倍率換成度。選到 G33 或 G33.1 的同步段時，程式與編碼器在對齊後的起訖時間比較帶方向的角位移。兩端均要有可用的觀測資料。支援相對角位移比對，實機主軸索引零位、控制器時序及 PLC 等待仍需現場校驗。

## 多物件與治具自動避讓

在工件的 CAD 工作區按 **場景物件與治具**。可一次選入多個 STEP、IGES、STL 或 `.cad.json`，點選畫面上的零件或清單項目，指定「治具」或「參考零件」與 XYZ 偏移。新加入物件預設為治具。原始組立已有共同座標時，偏移保持 0。若主模型是多實體 STEP／IGES，可在本機工作台點選加工實體，按「設為加工工件，其餘實體轉為治具」。工作台會獨立保存加工實體的 STEP，供選面和精確去料使用。

在工件視窗按「移動工件」或「旋轉工件」即可定位主模型。在場景中也可選取治具或參考零件，輸入 XYZ 位移，或用基準點對齊另一件的目標點。指定旋轉中心後，可繞模型 X、Y 或 Z 軸旋轉。[定位與鎖點操作](docs/workbench-ui.zh-TW.md#移動旋轉與鎖點)

- **自動提刀越過**會在進入治具保護區前退刀，越過治具後在可加工位置重新進刀。
- **優先側繞**在已指定方料的安全高度嘗試繞過治具側面。路徑須符合軸行程並避開其他治具，無可用的側繞路線時改試提刀。
- **預覽治具避讓刀路**可檢查各工序的黃色避讓段與被遮蔽的切削段數。遮蔽區域保留材料，移開治具後可安排另一道工序清除。逐刀模擬、加工時間、整件 NC 與回讀共用重算後的刀路。

治具外形採保守包圍盒，另計入 CAD 弦差、刀具及兩段刀柄的包絡，以及治具安全間距（預設 2 mm）。固定 XYZ 工序可提刀或側繞，XY 圓弧有治具時依工法弦差輸出為 G1 後檢查。

虛擬 XYZA／XYZAC 會沿實際 XYZAC 插補檢查隨轉台移動的治具。遇到干涉時先沿機床 +Z 提刀，再從已確認高於毛坯的刀位接回。請指定方料上下界或匯入三維剩料，供計算退避高度。避讓安全平面預設相對裝夾 Z 加 5 mm，系統依轉動中的治具與毛坯再提高。受遮擋的進給段列在雙生回放中。

四／五軸旋轉台的平刀或球刀工序可在「場景物件與治具」勾選「保留可安全重接的切削段」。規劃器在受遮擋道次中尋找連續無干涉的原進給段，只有刀具組件能從毛坯上方安全進出時才接回。可用明訂方料或匯入的三維剩料驗證淨空。預覽與雙生會顯示重接及留料段數。

虛擬 XYZC 把場景治具視為隨卡盤與工件一起轉動。定位與 C 軸同動的動力刀依程式角度驗證掃掠，車削與同步螺紋則檢查卡盤治具的整圈包絡。發現轉位受阻時，依裝夾的退刀方向先試機床 +X 或 +Z，自動重接需設定圓柱毛坯。動力刀可略過無法到達的局部切削並在回放標示。車削或同步切削受阻時停止規劃。

在機台設定檔的機件 JSON 中可填入 `fixture_clearance_bodies`，指定要與場景治具做掃掠檢查的機件 ID，例如 `["turret"]`。預覽與雙生會顯示避讓和留下材料的段數。停機點碰撞、超出行程、無法安全接回或全部切削受阻均會停止規劃。[避讓驗收](acceptance/recorded/test_fixture_routing.json)

## CAD 曲面精度與精確去料

執行 `START_UI.cmd` 或 `open-jcam serve` 開啟本機工作台。STL 可直接拖入 CAD 工作區或用「開啟 STEP / IGES / STL 檔」匯入工件專案：平滑區域（相鄰三角面夾角 30° 內）成為可選的面，開放邊界與稜線成為可選的邊。小型 STL 的拓樸由原生引擎計算（離線 HTML 則由同一份程式的 WebAssembly 計算）；大型 STL 一律由原生引擎處理。STEP（.step、.stp）及 IGES（.igs、.iges）可拖入「STEP / IGES 模型」，直接選面或邊建立工序，包括沿面等距、放射或螺旋加工。原始 CAD 位元組隨新匯入的零件保存，供重建與精確實體比較使用。

**安全平面與 Z 範圍**　支援「限制加工範圍」的定軸銑削工序可設定 `safe_plane_mm`（所有連接移動走這個高度）與 `z_range`（`top_mm`、`bottom_mm`，`bottom_mode` 為 `trim` 修剪或 `clamp` 壓平到下限），高度以裝夾座標表示。引擎會裁切範圍外的切削、去掉沒有切削的空下刀，並經由安全平面重新連接；安全平面低於加工高度時拒絕計算。工作台在特徵樹的刀路編輯器設定，並在 3D 視圖畫出對應平面。

**計算進度**　引擎規劃整件時會回報階段：逐道工序（第 i／n 道）、組合機台軌跡、檢查治具遮蔽。CLI 加 `--progress` 或設定環境變數 `AXISCAM_PROGRESS=1`，會在 stderr 逐行輸出 `{"progress":{"stage":…,"done":…,"total":…}}`；工作台的 WebAssembly 透過 `env.progress` 匯入函式把同樣的階段顯示在進度列。

「曲面離散弦差」以毫米表示，範圍 0.001～1000 mm。預設 0.05 mm，可先用於一般預覽；要檢查精修細節，可依圖面公差縮小並重算。按「依弦差重新讀取曲面」可由原始 STEP／IGES 重建。相同原檔重新離散時可沿用拓樸識別。STL 已是三角網格，要改善原始弦差應從 CAD 重新輸出。刀路弦差、步距、刀位間距與殘脊高度由各工法設定。

匯入新版後，在 CAD 工作區按「以此版本更新目前零件模型」。工作台會以原始 STEP／IGES 的實際位置、方向與完整幾何重疊比對面和邊，沿用唯一相符的工序選取與限制範圍。STL 以實際尺寸和相同的三角面及邊點比對。工序有待重選的參照時仍可儲存及重開，須完成重選才可驗證及輸出 NC。若已匯入舊版專屬的三維剩料，可使用原始毛坯或匯入新版剩料。[CAD 換版操作](docs/workbench-ui.zh-TW.md#更新-cad-版本)

沒有模型時，在「零件專案」按「新建無模型零件」，即可從 60 × 30 × 10 mm 虛擬方料與一道可編輯的直槽工序開始。在「模擬毛坯」輸入長、寬、高、最小 X／Y 與頂面 Z，按「套用虛擬毛坯」即可執行選定模式。方料位置採用裝夾座標，兩種模擬共用這組設定，且會隨零件專案保存。

在「零件專案 → 切削模擬模式」選「精確 · 實體布林切除」後按「逐刀去料與清角檢查」。逐條播放時以本機 Open CASCADE 計算當前刀具位置的實體去料，完工畫面可檢查毛坯、成品外殘料與成品缺料。此模式從方料扣除有限刃長的刀具掃掠體。支援固定 XYZ 的平刀、球刀、軸向鑽頭與平刀 XY 圓弧；圓鼻刀請改用體素或高度格回放。虛擬 3+1 與 3+2 分度加工可將固定姿態的刀具掃掠轉回第一道工序的裝夾座標，各道工序共用同一份毛坯，切削面逐刀分色。毛坯來源沿用「模擬毛坯」設定或 CAD 包圍盒。實體模式的顯示弦差僅用於繪圖，方格尺寸不參與體積計算。定位時切到材料也會列入去料並回報接觸段數。

固定刀軸的 V 刀刻字、倒角、去毛邊、錐孔倒角、T 槽及燕尾槽也可在精確模式播放。錐刀依整件刀庫的刀尖角、刀徑及有效刃長建立實體。舊刀具省略刀尖角時沿用工序的角度。T 槽和燕尾槽依工序刀頭尺寸切除，並可承接同專案中前道加工的直槽。 [成形刀精確去料驗收](docs/SDD.zh-TW.md#固定刀軸成形刀實體去料)

內外螺紋銑削、鉸孔、定徑精搪、平底沉座孔與擴孔可在整件刀庫填入實測切削剖面。每段從刀尖量起，填起訖距離及兩端直徑。精確模式依各道 NC 刀路逐步去料，並可承接前一道鑽成的導孔。未填剖面的既有刀具仍可編程及輸出 NC。

封閉 STEP／IGES 目標可計算成品外殘料、過切與成品缺料體積。開放曲面仍可產生刀路並檢查剩餘毛坯。舊專案若只有拓樸網格，可在精確模式補入符合原 SHA-256 的 CAD 檔以比較成品。定位轉動時先驗算旋轉中的毛坯淨空，無法確認即停止精確計算。

虛擬四／五軸同動的平刀及球刀可在精確模式使用「同動實體掃掠公差」。預設 0.05 mm，可設 0.001～1 mm。依 XYZAC 關節軌跡建立內外掃掠實體。高密度平刀段在公差內合併，實體只保留可能接觸毛坯的刀刃高度。畫面以內掃掠結果顯示保守剩料，外掃掠的布林結果無法驗證時，回報以掃掠外殼體積估得的保守切除上界。若有封閉成品，同時顯示殘料、過切與缺料的體積範圍。鑽削時須維持固定 A／C 姿態。長刀路若超過實體計算預算，可提高掃掠公差、查看較早刀位，或在數位雙生改用三維體素回放。

```sh
open-jcam import-iges examples/open-cylinder.igs --deflection-mm 0.01
open-jcam exact-stock examples/arc.part.json
```

CLI 的 `exact-stock` 與 MCP 的 `exact_stock` 也接受 `{"project": PART, "step": 12.5, "display_mm": 0.05, "sweep_mm": 0.05}` 格式的 JSON。省略刀位時輸出完工結果。切削中有旋轉軸同動時，`rotary_sweep` 回傳公差、誤差界限、體積範圍、細分數與上界計算方式。原生引擎以內建的 Open CASCADE 計算，不需要 FreeCAD。

### 原生曲面五軸球刀精修

在本機工作台開啟原始 STEP／IGES，以連續五軸 A/C 機台新增刀路，選「原生曲面五軸球刀精修」和一個加工面。可選向裝夾 +Z 開放的凸／凹圓柱、球面裁片，以及平面、圓錐面、環面（含圓角）或修剪樣條面。凹面會用所選球刀的組件尺寸檢查切削、進刀與退刀間隙。遮擋或側向倒扣可在「加工策略」勾選「搜尋替代刀軸」。每道先檢查法線方向，再試固定傾角。固定方向受阻時，可在同一道內換姿，球心沿已驗證的切削線段前進。設定球刀、跨距、法向留量、刀路弦差、淨空，再按「計算刀路」。平面、圓錐、環面與樣條面依裝夾 X 分道，跨距以裝夾 Y 計算。內孔將一條截線拆成多段，刀具會先退刀再接到下一段。若原始 CAD 的鄰面會與球刀干涉，會回報無法準備刀路。可在「數位雙生模擬」核對 NC 行號、旋轉軸與取樣去料。遇到旋轉奇異姿態時需調整裝夾。與水平面相切的環面圓角（法線在邊界轉為垂直）可以準備刀路，但離開該邊時 C 軸須一步轉過方位角差，後處理會指名拒絕，這類整圈圓角目前請改用其他工法。

CLI 可先用 `asset-put` 登錄原檔，再將含 `asset_sha256`、`source_name`、`face` 的 JSON 交給 `prepare-native-face`。MCP 呼叫 `prepare_native_face` 時將相同資料放入 `request`。可選欄位包括 `model_origin_mm`、`model_axes`、`exchange_placement`、`dia`、`step`、`allow`、`chord` 和 `safe`，尺寸單位為 mm。可設 `axis_search: true` 以搜尋替代刀軸。凹面和啟用搜尋的工序須另傳 `tool_assembly`，含 `stickout_mm`、`holder_diameter_mm` 和 `holder_length_mm`。本機工作台會帶入所選刀具與機台行程。CLI／MCP 可傳 `rest_axial: true` 與相同的 `tool_assembly` 準備道內重接，並在整件工序設定 `voxel_rest: true` 啟用剩料清角。CLI／MCP 可在啟用搜尋時另傳 `machine_travel`，其中 `limits` 依 XYZAC 排列五組上下限，`park` 依 XYZAC 排列停機位置，`pivot_mm` 為機台旋轉中心，`origin_mm` 為所選裝夾的機台偏置。搜尋會重選符合行程的刀軸與 A／C 分支。將結果中的 `job` 傳給規劃與後處理。以同一份 `job` 驗證回讀的 NC。[工法範圍](docs/machining-methods.zh-TW.md)

直線進退刀被頂板或倒扣遮擋時，可在原生精修的「加工策略」同時啟用「搜尋替代刀軸」與「搜尋側移進退刀」，並設定裝夾 XY 的側移上限，預設 20 mm。規劃器可沿安全通道側移，再沿該刀軸抬升。通道有隔板或需要轉彎時，可將「側移轉折上限」從預設 1 調到最多 6。單段側移受阻時，可勾選「允許進退刀途中換姿」，在抬升前嘗試一次最多 30° 的換姿，切削刀軸保持原樣。輸出前會檢查原始 CAD、三維剩料、治具和行程。先匯入已清出通道的三維剩料，或選擇「本專案前序刀路」承接剩料。CLI／MCP 準備資料用 `link_search: true`、選填的 `link_side_mm`、`link_max_turns` 與 `link_axis_search`，帶入 `axis_search: true`、`machine_travel` 及刀具組件後，把回傳的 `job` 放進整件工序。[深腔進退刀](docs/machining-methods.zh-TW.md#側移進退刀)

場景治具遮擋切削時，可在 A／C 原生球刀工序勾選「搜尋避開治具的切削刀軸」。規劃時使用目前治具位置、設定間距和幾何公差，搜尋能保留原切削接觸點的刀軸。CLI／MCP 的 `prepare_native_face` 可用 `fixture_bounds_mm` 帶入依裝夾座標擴張的治具盒。[原生凹面與倒扣精修](docs/machining-methods.zh-TW.md#原生凹面與倒扣精修)

## 大型 STL 加工（數百 MB 至數 GB）

以 `open-jcam serve` 開啟本機工作台後，超過 20 MB 或 20000 面的 STL 由 Rust 原生引擎處理：上傳串流寫入暫存檔，邊讀邊算 SHA-256、焊接頂點、以 30° 分面，完整網格以單精度存進資料目錄 `meshes/` 的快取（同一檔案、同一單位只算一次），頁面只收到每面附抽稀預覽的拓樸，總計約 15 萬個三角面。選面、建立工序與一般 STL 相同。

工序以快取代號引用網格，不再把三角面放進專案。網格分層開粗與放射、螺旋、陡緩區精修在原生核心以 XY 空間索引（每格及每 16 × 16 格的包絡盒與最高點）多核心計算，接觸與掃掠抬刀的檢查與工法庫相同。整件規劃、組合機台軌跡、刀桿與刀柄對完整網格的干涉、NC 後處理與「切削模擬」都在原生引擎執行；頁面偵測到快取代號，就把計算送到本機工作台的 `/native`，進度列照常更新。每個零件最多 100 萬個刀位。

工作台建立的網格工序會設定 `limit_to_faces`：未選的面成為檢查面，開粗不越過，精修球刀只在所選面上走刀、也不會切入其他面。場景定位會一併套用到快取網格。

「切削模擬」對大型 STL 另回報 `mesh_stock`：以 Z-map（每格一個高度）依實際刀形（平刀、圓鼻、球刀、鑽頭）逐段去料，與完整網格比較，列出各工序去料體積、最大與平均殘料及位置、過切格數與最深過切、快速移動是否切入材料。每段刀位切成不超過一格的小段，只取刀具真正到達的高度，因此模擬材料不會低於實際切削，回報的過切在格距內必定真實。

離線 HTML 仍限 20 MB／20000 面，選入大檔會提示改用本機工作台。CLI：

```bash
open-jcam import-stl big.stl --stl-unit mm
```

```bash
open-jcam simulate part.json --progress
```

**效能（4 核心、15 GB 記憶體的雲端容器）**

以 `node scripts/bench-large-stl.cjs --make` 產生的 1 GB 二進位 STL（200 × 150 mm 起伏地形加圓形凹槽，20,034,444 面，分成 2061 面），以 `node scripts/bench-large-stl.cjs` 量測：Ø10 平刀網格開粗加 Ø6 球刀 1 mm 放射精修，兩道都以未選的面為檢查面。

| 步驟 | 時間 | 峰值記憶體 | 結果 |
|---|---|---|---|
| 匯入 | 13 秒 | 0.95 GB | 快取 441 MB |
| 整件規劃 | 98 秒 | 2.4 GB | 開粗 664、精修 344,982 個刀位 |
| 切削模擬 | 128 秒 | 3.9 GB | Z-map 1000 × 762 格（0.21 mm），無過切，平均殘料 0.027 mm |
| NC 輸出 | 125 秒 | 3.9 GB | 297,301 行，含干涉檢查與回讀 |

TEST.stl（250,366 面）開粗加 10 萬刀位放射精修，完整 NC 約 16 秒。

### STEP／IGES 細弦差與複雜零件

建置原生引擎後，每個 STEP／IGES 一匯入就走原生引擎：讀檔器（內建 Open CASCADE）把每個 B-rep 面的完整三角網格串流寫進暫存檔，原生引擎存入同一個 `meshes/` 快取，鍵為三角網格內容的雜湊。三角化在 60,000 面內（且單一面不超過 20,000 面）時，各面仍在專案內保留完整三角面（`mesh.exact_faces`），顯示與 B-rep 對照不變；超過時不再拒絕，頁面收到每面附抽稀預覽的拓樸，平面保留完整三角面供面銑與口袋辨識。邊、圓孔與曲面種類照原樣保留，所以鑽孔類、輪廓、口袋、倒角、刻線、原生曲面五軸與精確去料仍以原始 B-rep 計算；精確去料的刀路改由原生核心從快取規劃。

所有網格工法都在快取上以原生引擎計算：網格開粗與放射、螺旋、淺陡分區精修，以及沿面等距、殘脊上限與自動殘料清角。後三者在快取上只取所選面，從第一條開放邊界邊起算，細分與刀位等大小預算是專案內三角面的 50 倍，接觸檢查的計算量放寬到 1000 倍，所以 8 萬面的曲面也能做沿面等距精修。在同一雲端容器上，8 萬面圓頂以 4 mm 球刀做 1 mm 步距沿面等距約 37 秒、殘脊 0.05 mm 約 4 分鐘、殘料清角約 7 秒。分度（A／C）沿面精修會轉動快取上的所選面，整件干涉則需要各面都保留完整三角面。整件軌跡、刀柄干涉、NC 與 Z-map 模擬和大型 STL 相同；單一模型上限 1 億個三角面、20,000 個 B-rep 面，弦差最細 0.001 mm，原始檔仍限 32 MiB。本機工作台、CLI 的 `import-step`／`import-iges`、MCP 的 `import_step`／`import_iges` 走同一路徑；沒有原生引擎時維持 60,000 面上限並提示。

```bash
open-jcam import-step part.step --deflection-mm 0.002
```

移除前的 FreeCAD 讀檔器轉出 800 萬面（同一雲端容器）約 7 秒，原生引擎寫入快取並產生預覽約 2 秒，頁面拓樸 1.6 MB；Open CASCADE 本身的三角化時間另計，依模型而定。實際 FreeCAD（CI 的 Linux、macOS、Windows）以最細的 0.001 mm 讀 TEST.step 得到約 50 萬面，含三角化與快取共 25～36 秒；在快取上精修球冠 1～3 秒，以快取規劃的精確去料前 40 個刀位 11～20 秒。

### 內建 Open CASCADE：STEP、IGES 與 B-rep 的預設核心

原生引擎可以把 Open CASCADE 7.8.1 靜態連結進來：

```bash
cargo build --release --features occt --manifest-path rust/Cargo.toml
```

第一次建置會從隨附原始碼編譯 Open CASCADE（4 核心約 20 分鐘，之後重用 `rust/target/release/OCCT`），執行檔約 35 MB。建好後，工作台、CLI 與 MCP 的 STEP／IGES 匯入、精確去料、原生面取樣與 CAD 版本比對都在引擎內完成，不必安裝 FreeCAD：

- 匯入沿用 FreeCAD 的編號與名稱：面、邊、實體依 `TopExp::MapShapes` 的順序編號，曲面與曲線用 FreeCAD 的型別名稱，邊以相同的弦差離散，三角化也採同樣的參數（角度 0.1 rad）。範例 cylindrical-cap 與 sloped-plate 在 0.05 mm 下，面、邊與每個三角形都和 FreeCAD 產生的參考檔完全相同。範例匯入只需 10～70 ms；TEST.step 以 0.001 mm 讀成 21 萬面約 4.5 秒。
- 精確去料是 `exact_worker.py` 的 Rust 移植，包括刀具掃掠實體、同動旋轉的內外包絡與體積範圍、各面工序上色，以及與 CAD 目標的殘料、過切比較。全部 20 項解析體積驗收都通過。刀具起點和先前切面重合時，OCCT 偶爾會把整塊毛坯切空；切除量超過刀具體積總和的結果會被拒絕，改從原始毛坯重切。

- 原生五軸曲面的面取樣（`prepare-native-face`）移植自 `step_reader.py`：球面、圓柱與迴轉面依 UV 取樣，平面、圓錐、環面與樣條面以裝夾 XZ 截面追蹤，凹面與替代刀軸的間隙檢查、A／C 行程分支、側移進退刀、治具與道內重接也一併在引擎內計算。
- CAD 版本比對（`compare-cad`）移植自 `cad_rebind_worker.py`：依曲面或曲線型別、外框、面積或長度、方向與修剪後的覆蓋範圍對應新舊面、邊。

FreeCAD 路徑已在 G4 移除，Open CASCADE 是唯一的 CAD 核心。移除前，CI 在三個作業系統上用 FreeCAD 1.1.3 逐面、逐三角形比對兩種讀法，以兩種核心各跑一次精確去料驗收，並對照面取樣與 CAD 版本比對結果；這些結果錄在 `acceptance/` 的驗收檔中。

## 選材料、設定進退刀與檢查清角

在「零件專案」選一道工序，展開「工件材料與切削條件」，選擇類別、牌號及供料狀態，再按「套用材料與切削條件」。材料屬於整件，轉速、進給、切深與步距依各工序實際刀具分別計算。「整件刀庫」可設定刀徑、有效刃長、刃數及刀具材質；平刀填入刀角半徑即為圓鼻刀，刀路以平刀接觸計算，模擬依實際刀角留下殘料。切換成工序手動設定會保留當時的計算值。「工法庫」也可試算並把數值帶入單一工法檔。

材料庫收錄 77 個牌號或狀態，包括 7075-T6、T651、T7351，S45C 退火、正常化與調質，灰鑄鐵、球墨鑄鐵、不鏽鋼、純鈦、鈦合金、未填充 POM-C 與 POM-H、固化環氧複材（單向與編織 CFRP、GFRP、G10、無銅箔 FR-4）、乾燥軟木、硬木、夾板及纖維板。完整清單與係數見 [materials.json](data/materials.json)。新建 STEP 零件採 6061-T6 作為可更改的試算材料。舊專案沿用已儲存的數值。

「機台配置」可帶入三組可編輯上限，零件專案與工法試算共用同一份材料與機台清單。小機台預設 3,000 rpm、800 mm/min，一般機台預設 6,000 rpm、2,400 mm/min，高速機台預設 12,000 rpm、4,000 mm/min。一般機台可直接改填 7,000 rpm，高速機台可改填 8,000 rpm。切削進給同時受機型的直線軸速限制，定位移動沿用機台軸速。零件檔保留套用後的兩個上限。

同一機台可在「整件加工速度檔位」選擇低速、一般或高速。一般沿用材料起始值。低速從機台可達的基準轉速取 75%，一般切削每轉進給取 85%，自動計算的銑削切深、步距與分段鑽深取 70%。高速分別以 115% 轉速與 108% 每轉進給試算，適合剛性高的機台與裝夾。攻牙、車螺紋保持原導程。單一工法試算可保存檔位及其試算輸入，重開後可再次換檔。裝夾設定檔可在「加工選項 → 切削方式」存下預設檔位。

在支援的定軸銑削工序展開「限制加工範圍」，可畫多邊形、選 STEP 面或封閉邊鏈，也可用兩點直線保留單側。選「整個刀徑」會計入刀半徑與追加間距。「下刀、進刀與退刀」各有獨立選項。直線、切線圓弧、垂直、斜坡及螺旋的參數會進入同一份刀路、估時及 NC。

在「逐刀去料與清角檢查」按「下一條刀路」，會沿這條刀路切削，到終點自動停止。可暫停、繼續或選 0.25× 至 4× 的模擬播放速度。切換「快速 · 直接看單條結果」後，每按一次就顯示下一條完成後的累積毛坯；「上一條刀路」可回看。兩種播放方式皆適用於上表面網格和精確實體。倍率控制畫面進度，機台進給由工序設定。切削面依最後實際去料的走刀自動上色。在「清角與過切」模式輸入公差，點「定位最大殘料」或直接點圖查看差值。檢查結果取決於素材尺寸、網格間距及目標面的解析度，可在檢查面板調整。此模式量測單一裝夾的 XYZ 上表面。

CLI 提供 `materials`、`cutting-data PART.json` 與 `stock-history PART.json`。MCP 對應工具為 `machining_materials`、`recommend_cutting_data` 與 `stock_history`。


## 拖入 STEP 做加工

在 Open-JCAM 專案根目錄執行下列命令（或在 Windows 執行 `START_UI.cmd`）。工作台只在本機讀取檔案，STEP／IGES 由原生引擎內建的 Open CASCADE 讀取。`--port` 指定連接埠，`--no-browser` 不自動開啟瀏覽器。

```sh
rust/target/release/open-jcam serve
```

1. 將 `examples/drill-plate.step` 拖進工作台，或按「開啟 STEP 或專案」。選「新建三軸零件」與「直鑽」，輸入刀尖深度 **2.5 mm**。
2. 切換「俯視」，在板頂依次點選兩個孔口圓邊。清單會同步選到 Edge10 與 Edge11。按「從選取幾何建立工序」。試件的模型孔心為 (16, 28) 與 (28, 28) mm，新裝夾以左下角 (10, 20) 為 XY 原點，兩個程式孔位為 **(6, 8)** 與 **(18, 8)**。孔深與刀尖角由工序指定。
3. 點「驗證整件」，在軌跡與碰撞報告確認結果，再按「回讀並匯出整件 NC」。可儲存包含模型、原生拓樸識別碼、裝夾、刀具與加工參數的零件專案。
4. 要加工曲面，可開啟 `examples/sloped-plate.step`，選「自由曲面放射精加工」，直接點斜頂面 Face3。拖曳可翻轉，滾輪可縮放。從零件頁按「從 STEP 模型加入工序」可繼續使用同個模型。

| 選取幾何 | 可建立的工序 | 幾何條件 |
|---|---|---|
| 一個或多個面 | 網格開粗、沿面等距、殘脊上限、放射、螺旋、淺陡分區精加工 | 三軸精加工需可從裝夾 +Z 到達。沿面等距與殘脊工法需要連通且有邊界的加工片。從 STEP 建立的局部開粗以完整模型保護鄰面，只開放可證明落在選面投影內的網格，靠近邊界可能多留料。 |
| 一條原生邊 | V 刀刻線 | 曲線按匯入弦差取樣，須位於裝夾 Z0。 |
| 一個或多個水平面 | 矩形面銑 | 面須垂直裝夾 Z 且低於 Z0。面銑範圍取選面的 XY 外框，深度量到選面高度，裝夾 Z0 須在毛坯頂面。 |
| 一組封閉邊，或外框加島 | 輪廓、口袋 | 邊鏈須共面且位於裝夾 Z0。輪廓與口袋都可含凹邊，口袋可加島。輪廓在凹角以刀具可達的交點轉向，刀徑放不進的窄縫會拒絕。 |
| 一組相連邊（開放或封閉） | 倒角、去毛邊 | 邊鏈須位於裝夾 Z0，刀尖沿邊鏈以工序的倒角寬度與刀尖角下刀。 |
| 一個或多個完整圓邊 | 定點鑽、直鑽、排屑鑽、斷屑鑽、鉸孔、精搪、沉座孔、擴孔、沉頭孔、螺旋銑孔、螺紋銑削、同步攻牙 | 從 OCCT 圓曲線取得圓心，圓軸須平行裝夾 Z，孔口須在 Z0。鉸孔、精搪、沉座孔、擴孔、沉頭孔與螺旋銑孔的完成孔徑取自所選圓邊，多孔須同徑；直鑽、排屑鑽與斷屑鑽的鑽頭直徑須與圓孔相同。 |

新建零件使用虛擬三軸 C 型機與 G54。面加工以模型包圍盒頂面為 Z0，平面邊加工以首條選邊的起始高度為 Z0。請在「整件裝夾」核對座標，「整件刀庫」核對實際組件。每個模型顯示弦差，直接匯入預設 0.05 mm，單檔上限 32 MiB。更新現有零件的模型時，來源檔 SHA-256 有變的工序須重新選取。獨立 HTML 可離線開啟已存的零件或 .cad.json。

**程式與 Agent 入口**　CLI 支援 `import-step`、`import-iges` 與 `--deflection-mm`。MCP 的 `import_step(step_base64, source_name)` 接收原始 STEP 位元組的 base64，回傳相同的面、邊、曲面種類及圓心資料。Agent 可在工序綁定 `faces`、`edge`、`hole_edges` 或 `boundary_edges`／`island_edges`，設定 `source_sha256`，再呼叫 `plan_toolpath`、`simulate`、`postprocess`。

```sh
open-jcam import-step examples/drill-plate.step > plate.cad.json
open-jcam import-stl examples/crown.stl --stl-unit mm > crown.cad.json
open-jcam plan examples/sloped-plate.part.json --progress > plate.plan.json
open-jcam import-hypermill drawing.dwg > drawing.jobs.json
```

## 加工時間估計

在「零件專案」按「估算加工時間」可看整件及逐工序的切削、進刀、定位／退刀、換刀與其他動作時間。程式讀取後處理產生的運動段。直線取距離與程式進給，G2/G3 取實際圓弧長，G93 取逆時間進給，同步螺紋依主軸轉速與導程，剛性攻牙含退回行程。

「機台動作時間（秒）」可填每次換刀、人工換裝夾、主軸啟停、同步接合、攻牙換向，以及每項 OEM M 動作含 I/O 等待的預期時間。未填的動作列出次數並顯示已知小計，填齊才顯示預估整件週期；可明確輸入零秒。M66 逾時值只用於監控。加減速、控制器前瞻平滑、進給倍率與非計畫停機會影響實機節拍。

```sh
open-jcam estimate-time examples/sloped-plate.part.json
open-jcam estimate-time examples/arc.part.json
```

MCP 的 `estimate_machining_time(project)` 回傳秒數。斜面定位板四道工序的程式運動合計為 **34 分 44.2 秒**。圓弧試件的切削為 28.27 秒、進刀 10.50 秒、定位／退刀 3.17 秒；若填換刀 12 秒、主軸啟動 3 秒及停止 1 秒，整件估計 57.95 秒。這三個設定值是示範值。

## 從零件專案開始

開啟離線工作台的「零件專案」，按「驗證整件」。斜面定位板的四道工序依序是網格開粗、以前刀剩料再開粗、沿面等距精加工、分段鑽孔。點任一工序可查看裝夾、刀具與 STEP 選面。在軌跡旁切換「機台構件等角圖」可播放刀柄、刀具與機件的位置，或跳到被標記的干涉。驗證後可下載 NC 和工序／刀位的行號對照。「載入 3+1 分度鑽孔」示範加裝 A 軸的 C 型銑床。「載入 3+2 側壁」示範不可從上方切到的面如何分度加工；「載入 XYZC 軸套」可逐道查看材料移除和車銑後的截面。

| 開發區塊 | 可驗收的流程 | 適用範圍 |
|---|---|---|
| 加工工法 | 用任意簡單多邊形與島準備自適應口袋；對球刀精加工逐面檢驗給定的法向殘脊上限；對側壁依候選 A/C 角試算刀位，選第一個通過的角度。 | 自適應刀路由 `open-jcam prepare-adaptive source.json`（MCP `prepare_adaptive_pocket`）依外框與島產生，每一步限制新切面積與接觸角，並回報重播的最大接觸角、下刀切除面積、牆面留量與未切面積；`examples/adaptive-source.json` 與 `examples/adaptive-pocket.method.json` 是輸入與輸出範例，舊 FreeCAD Adaptive2d 腳本與其範例刀路封存在 `legacy/`。殘脊上限針對輸入三角面與球刀，無法證明時會回報。固定分度檢查整片選面。曲面五軸另有逐刀位的有限候選方向搜尋，會核對相鄰方向、工件和夾具包絡，再送交 A/C 運動學及行程檢查。 |
| CAD 與整件工序 | 選原生 STEP 面、刻字邊、封閉輪廓及島，設定 G54–G59、模型座標基底、刀位、伸出量與依序執行的工法。前一道網格剩料可傳給後刀。 | STEP 由 Open CASCADE 讀取，刀路與干涉計算依指定弦差的網格及離散曲線進行。幾何關聯保留模型 SHA-256，換版須重選。剩料交接需要相同格距。定軸工序可跨裝夾傳遞完整高度網格，條件為兩個裝夾的 +Z 同向、XY 相差 90° 的倍數，且新原點對齊網格角落。 |
| 數位雙生與切削模擬 | 行程及指定構件對的段內掃掠、刀桿／刀柄接觸、旋轉台定位、車削半徑剖面、銑削接續車削的三維餘料；可用 A 與 C 各一組量測點擬合共用旋轉中心。 | 機台構件使用隨動包圍盒；有 convex_vertices_mm 的構件會再以凸包支撐平面檢驗整段間距。凹形機件可拆成多個凸構件。軸套以初始夾持的毛坯座標與單主軸為基準，依切削點在旋轉座標內移除體素；重新裝夾透過模型基底映回同一體素毛坯。V 形螺紋依導程、旋向、頭數及刀尖夾角取樣，輪廓與移除體積的解析度由格距決定。 |
| NC、刀庫及機台動作 | 三軸整件可選五種控制器；虛擬 LinuxCNC 可混排換刀、剛性攻牙、同步車螺紋、分度／同動及八種 XYZC 動力刀工序，逐行回讀軸、進給、刀號、M 碼與等待條件。 | Siemens、FANUC、三菱及 LinuxCNC 有虛擬銑床分度與同動樣板，整件 XY 圓弧支援 G2/G3。原版 GRBL 使用單把預調刀具，多刀整件會拒絕輸出。範例 M101–M107 與輸入信號僅代表隨附的虛擬 XYZC 機。 |

在專案根目錄可執行以下試件。

```sh
open-jcam plan examples/indexed-side.part.json
open-jcam simulate examples/sleeve.part.json
open-jcam post examples/sloped-plate.part.json > plate-output.json
jq -j .nc plate-output.json > plate.ngc
open-jcam verify examples/sloped-plate.part.json --nc plate.ngc
open-jcam calibrate examples/virtual-pivot.calibration.json
```

範例以 [jq](https://jqlang.org/) 取出 JSON 中的 NC 文字，也可用任何 JSON 工具。STEP 拓樸可直接以 `open-jcam import-step examples/sloped-plate.step --deflection-mm 0.05 > plate.cad.json` 產生，輸出的 JSON 可由工作台與 CLI 離線使用。需 FreeCAD 的舊腳本（`import_topology.py`、`prepare_adaptive.py`）已封存在 `legacy/scripts/`；自適應口袋改用 `open-jcam prepare-adaptive examples/adaptive-source.json`。分層開粗與矩形口袋類工法可設斜線進刀角 `ramp_deg` 與不抬刀連接上限 `link_mm`；`open-jcam toolpath-report project.json` 回報刀路的移動數、長度、切入材料的下降角，並對高度格與矩形口袋以 Z-map 重播回報垂直下刀、過切與殘留體積；內嵌三角面的球刀精加工另以球刀 Z-map 回報過切、殘脊與刀具不可達的內角（輸入可為 `{"project": 專案, "stock_mm": 留量}`）。自由曲面淺陡分區可設 `zones: "contour"`，陡區走等高、淺區走平行並沿面連接；殘料清角可用 `multi_pencil` 與 `link_mm` 接手內角，`toolpath-report` 的 `previous` 先重播前工序再量測。螺紋銑與螺旋銑孔可設 `lead: "arc"` 圓弧切入切出，`toolpath-report` 另回報完成孔徑、切入角與退刀位置。倒角與去毛邊可設避讓側 `air_side`、刀尖偏移 `tip_offset` 與 `lead: "arc"`，由刀腹接觸稜邊並在空氣側圓弧進退，`toolpath-report` 回報倒角寬度、刀尖離稜邊距離與過切、漏切。五軸側刃與修邊可設刀具側別 `tool_side`、圓弧進退、側壁留量與依前工序餘量 `wall_stock` 的徑向分刀，`toolpath-report` 回報每刀後的側壁餘量、過切與切入角。

**整件後處理的機型約定。** 每個裝夾的 origin_mm 是控制器工件零點在機台座標系的位置，model_origin_mm 與 model_axes 將 CAD 轉到該裝夾。C 型銑床可選 c_frame_table_xy，工作台以負 X/Y 移動、主軸頭沿 Z 移動；moving_spindle 機型將 XYZ 移動分配到刀具側。XYZAC 為共心的外 A、內 C 桌台。程式假設啟動時已在 park，換刀程序返回該處，控制器刀長表、刀號、WCS 與專案一致。各工序回到 park 後才執行換刀或換裝夾，改裝夾時輸出 M0。Siemens 使用數字刀號與 D 補正，FANUC／三菱使用配對的 H 刀長號，GRBL 使用已歸零的刀尖。上述樣板皆需依實際控制器系列驗收。

**XYZC 動作與材料。** 動力刀流程需配置定向、C 軸接管、鬆夾、夾緊、動力刀啟停及釋放。可在工序 before／after 呼叫已登錄的其他動作。LinuxCNC 的自訂 M100–M199 對應機台程式，live_start 以 P 傳入 rpm。設定 input 時，M66 等待指定數位輸入電位，逾時經 #5399 中止；input 為 -1 表示該 OEM 程序自行阻塞到完成。虛擬試件採 X 半徑。車削剖面按環形格中心計算，切換至動力刀後，以工件格中心、有限刃長及可設定的 point_angle_deg 計算去料。180° 為平底，軸套端孔範例為 118°。體積與截面精度取決於格距與刀位間採樣。更換裝夾的實際移動、刀庫換刀機構內部動作與 PLC 訊號時序須由機床資料補足。回讀與回放 NC 時，未設定的 M 碼、以核心碼取代動作、缺少 M66 完成等待或 `#5399` 逾時中止，以及 `engage_c` 占用 C 軸期間啟動工件主軸，都會指出動作名稱、號碼與行號；不同機台可為同一動作設定不同號碼。

**驗收進度。** 附件中的定位板、側壁、軸套與旋轉中心點都是虛擬試件。實機數位雙生與 NC 放行需要機型和控制器版本、各軸方向與行程、機床和夾具幾何、刀補表、M 碼／I/O 對照及實測旋轉點，並經機台空跑與試切核對。連續五軸深腔目前可搜尋有限刀軸方向。任意倒扣的全域可達性、實體換刀機構與各廠牌車銑程式仍須分別驗證。

**本版虛擬驗收試件**　`sleeve.part.json` 與 `sleeve-collision.part.json` 只有一個 C 插補刀位的軸向座標不同。三個卡爪各與刀柄、刀桿、刀塔形成共九對，正常件可出 NC，干涉件會列出刀位與構件並拒絕輸出。`reclamp-thread.part.json` 演示翻面後端孔及雙頭螺紋沿用同一毛坯；`cavity.orientation.json` 以雙側壁驗證刀軸方向變換；`arc.part.json` 演示分段 XY 圓弧。刀庫可設定占位、容量、壽命、姊妹刀群組與個別補正，整件按預估切削分鐘分派實際刀具，重算專案可重現相同結果。

## 沿面等距精加工

進入「工法庫 → 三軸曲面精加工 → 沿面等距精加工」，可直接試算摺面範例，或匯入具有邊界的開放 STL。點選外框或孔邊可增減起始邊，再輸入沿面道距、球刀直徑與法向留量。俯視圖的綠線是工件上的名義接觸線，刀路預覽顯示補償後的球刀刀尖。範例的 1 mm 道距跨越高 3 mm、水平寬 4 mm 的斜坡時，XY 圖上相鄰線相距 0.8 mm。

    open-jcam plan examples/equidistant.method.json
    open-jcam post examples/equidistant.method.json

MCP 服務可用 machining_methods 查詢 surface_equidistant，再以 plan_toolpath 取得刀位和名義接觸線。五種 XYZ 方言均可經 postprocess 和 verify_nc 回讀。演算法、距離近似與球刀抬升的判讀見[工法表](docs/machining-methods.zh-TW.md)。

## 切削方向：順銑、逆銑、來回

三軸銑削工法都可在刀路編輯器的「切削參數」或工法庫設定「切削方向」，對應工單欄位 `cut_direction`：`planned`（依工法預設，省略時即此值）、`climb`（順銑）、`conventional`（逆銑）、`zigzag`（來回）。以主軸正轉 (M3) 為準，順銑時材料在刀具前進方向的右側。

引擎在工法計算後調整每一道刀路的方向，不改變刀路形狀：同一高度的封閉環依清角順序（由內往外或由外往內）、輪廓的內外側，或上下層的大小關係判斷材料在環內或環外；開放刀路以下一道（沒有時用上一道）所在的一側當作未切材料；來回則讓相鄰的開放刀路交替方向。反轉時一併移動定位與退刀點。高度會變化的坡降刀路（曲面精加工除外）、圓弧與沒有定位和退刀的刀路維持原樣。

鑽孔、攻牙、螺旋銑孔與螺紋銑削的方向由孔與螺紋旋向決定，車削沒有順逆銑之分，圓腔環切、擺線、插銑、自適應開粗與刀心圓弧的方向由演算法固定，這些工法不顯示此選項。多軸分度與 C 軸工法目前也不套用。

## 自動殘料清角

工法 `mesh_rest_corner`（三軸曲面精加工 → 自動殘料清角）找出前一把球刀清不到的角落，只在那裡用本刀加工。引擎先在 XY 網格上分別放下前刀（`previous_dia`）與本刀（`dia`），比較兩把球刀實際能切到的高度。前刀比本刀高出 `rest_min` 以上的地方就是殘料。本刀放在某點時，若球面能切到這些殘料，該點才列入刀路。

`rest_mode` 有兩種：`pencil`（一刀清角）沿每個角落走一刀；`multi`（多刀清角）在整個殘料帶內以 `surface_step` 為間距，X、Y 雙向平行走刀。刀位高度是球刀在網格點的實際落點，兩點之間若球刀需要抬高，會插入中間點。偵測網格間距取 `surface_step` 與本刀半徑一半的較小值，網格點上限 250,000。

在特徵樹選取曲面後即可計算，也可搭配安全平面與 Z 範圍。垂直側壁形成的深角柱可能整段都是殘料，殘料很深時請先用較小的刀開粗。

## 匯入 hyperMILL 工單

hyperMILL for AutoCAD 會把刀具表、工單與座標系存在 DWG 內。在 CAD 工作區的特徵樹按「匯入 hyperMILL 工單」並選擇 DWG：

- 刀具：球刀、平刀、圓鼻刀（目前當平刀）與鑽頭會加入專案刀庫，保留原刀號。刀柄尺寸 DWG 沒有記錄，先以預設值帶入。
- 工單：每個工序成為一條刀路草稿，帶入刀具、轉速、進給、下刀量、預留量、步距、安全平面與 Z 範圍。等高粗加工對應三角網格分層開粗，沿面等距精加工對應沿面等距精加工，自動殘料一刀／多刀清角對應自動殘料清角，2D 槽穴對應多邊形帶島口袋。沒有對應工法的工序標示「需選工法」。
- 座標：安全平面與 Z 範圍沿用 hyperMILL 的加工座標，訊息列會顯示原點，請核對裝夾座標。

曲面不在這份資料內，請另外把曲面輸出成 IGES 或 STEP 匯入，再為每條草稿選取加工面並計算。支援 DWG R14／2000（AC1014、AC1015）與 2004 以後的格式（AC1018、AC1024、AC1027、AC1032），DWG 2007（AC1021）請另存成 2004 或 2013。文字編碼支援 Big5（CP950）、GBK 與 CP1252。讀取由 Rust 核心完成（原生引擎與 WebAssembly 的 `import-hypermill`）；本機工作台的 `/hypermill` 也由原生引擎處理。

## 六類工法

工法庫內有 77 個可計算刀位的工序。帶島口袋、分段鑽、網格分層粗加工、球冠等殘脊精加工、3+2 定位口袋及多頭車螺紋都能從工作台、CLI 或 MCP 使用。各工法的幾何條件與後處理範圍見[工法表](docs/machining-methods.zh-TW.md)。

選擇分類與工法，展開「編輯加工參數與幾何」，修改後按「計算工法刀路」。從「三角網格分層開粗」匯入 STL 時，工作台以模型的 XY 最小點與 Z 最高點設定毛坯原點，原始頂點與原點一起存入專案。網格工序可選「計算工序剩料」和「用較小刀清除剩料」。NC 回讀成功後即可下載程式。

    open-jcam methods
    open-jcam method-schema examples/poly_pocket.method.json
    open-jcam plan examples/poly_pocket.method.json
    open-jcam simulate examples/mesh_rough.method.json
    open-jcam post examples/turn_thread.method.json

Agent 可呼叫 machining_methods 取得欄位單位、預設值、適用機型與座標。指定 method 可直接取得該工法的輸入 schema。專案使用相同的 method 和 parameters，plan_toolpath 的 moves 包含每個刀位的段型、座標與道次。旋轉、同步與五軸工序另提供旋轉角、主軸相位或刀軸向量。單工序使用 method 文件，整件加工使用 part 文件。

## 開啟工作台

雙擊 `START_UI.cmd` 後，從「機台與資源 → 機台設定檔」新增機台，選擇後處理風格、行程與轉速上限，儲存後可設為新專案預設。回到「CAD / CAM → STEP / IGES 模型」，選取加工幾何，選擇新建零件或加入目前零件，再建立工序。左側工序樹可切換至該工序的參數與整件驗證。已有的零件保有自己的機台設定，可在機台庫明確套用新版。[工作區與機台設定檔規格](docs/workbench-ui.zh-TW.md)

執行 `npm run build` 後，可直接用瀏覽器開啟 `dist/Open-JCAM-Setup.html`。初始畫面為 CAD 加工工作區，可開啟 STEP／IGES、點選面或邊建立工序，或從虛擬毛坯開始。工法庫收在左側「CAD / CAM」。「加工模擬」可開啟 60 × 30 × 10 mm 方料與 Ø6 mm 平刀直槽。拖曳旋轉視角、滾輪縮放，可播放刀位與切削進度。沒有 WebGL 的環境會以俯視圖逐條顯示剩料。用「儲存加工專案」保存毛坯、刀位、工序、刀具與設定，「匯出設定」只保存裝夾設定。

| 工作區 | 本版可以操作的內容 |
|---|---|
| 工法庫 | 選工法與特徵，調整幾何、留量與行程參數，匯入開粗 STL、逐點檢視刀位、交接高度格剩料、儲存專案與回讀 NC 草稿 |
| 曲面精加工 | 匯入 ASCII 或二進位 STL，調整垂直球刀、X／Y 走刀方向、留量、每層降深，檢查矩形夾具與刀柄干涉，量測剩料與過切，回讀並匯出公制 NC |
| 曲面五軸 | 從上表面推導球刀刀軸，設定前傾、側傾、傾角上限及退刀模式。拖曳檢視球刀姿態與 A/C 角度，再送往多軸運動檢視轉台與三維剩料 |
| 加工模擬 | 編輯多條平面中心線與切深，支援重疊切削、不同底深、斜坡／直下進刀、回退與材料移除。DXF 可讀平面 LINE、無凸度的 LWPOLYLINE、ARC、CIRCLE。單位依圖面或明確指定。圓弧線性化弦差 0.01 mm |
| 多軸運動 | 在 C 型三軸、3+1、3+2 及具同動能力的 XYZA、XYZAC 虛擬機上，依刀尖位置與單位刀軸向量求各軸位置，檢查行程。可檢視轉台姿態與剖面，計算球形切削區在三維毛坯的移除體積 |
| 車銑交接 | 檢查單主軸 XYZC 的退刀、換刀、車削、主軸／C 軸接管、分度夾緊、定位／插補動力刀、M 碼資源取得與完成確認。每一步顯示狀態與刀具 |
| 刀庫與專用 M 碼 | 使用前版的機台刀具資料與機台／控制器映射，車銑交接檢查直接讀取目前登錄的刀具及動作 |
| NC 輸出 | Siemens SINUMERIK、FANUC 銑削、三菱 M 系列、原版 GRBL 1.1、LinuxCNC 的單刀 XYZ 直線子集。輸出後讀取真正的 NC 文字，核對單位、起始模態、進給、主軸轉速及各刀位。LinuxCNC 另支援虛擬 XYZAC、G93 五軸輸出 |

## 從曲面到 NC

1. 開啟「曲面精加工」，選擇圖面單位再匯入 STL。匯入保留 WCS 原點與方向，毛坯頂面初值為模型最高 Z。可用「儲存曲面專案」保留已換算成 mm 的三角網格與加工參數。
2. 在「球刀與平行精加工參數」設定刀徑、沿走刀方向的刀位間距、相鄰道跨距及等距留量。填入每層最大降深可從毛坯頂面逐層下降。每道進退刀均沿 Z；設定值需與實際刀具的入刀能力相符。
3. 「刀桿、刀柄與矩形夾具」可加入具名夾具，指定在工件座標系的最小／最大 XYZ。刀桿半徑採球刀半徑，刀柄採直圓柱。計算會對整段切削、垂直進退及橫移檢查。碰撞清單提供每個刀具構件／夾具組合的首個干涉段。夾具各軸向外加 0.0005 mm 以涵蓋公制 NC 的座標取位。修正干涉後才能產生該專案 NC。
4. 「計算剩料與過切」從實際規劃的刀路重建材料高度，與每個網格中心的目標最高曲面比較。可縮小取樣間距檢查收斂。毛坯 XY 取模型包圍盒，底面預設模型最低 Z，可另行設定。報告涵蓋整塊方料的移除量，以及目標投影內的過切與剩料。
5. 「回讀並匯出 NC」使用所選方言，重新讀取文字中的運動、進給與主軸指令。曲面子集採公制、單刀、G54、刀尖座標。刀長補正與實機裝夾假設見下節。

**幾何範圍**　球刀由 +Z 接近。以面、邊與頂點求接觸高度，再用相對運動的掃掠三角面檢查相鄰刀位間的球頭包絡。輸出前預留 0.001 mm 的球半徑裕量供公制 NC 座標取位。尖稜可能使整段刀路上移；「最大段內抬刀修正」與剩料圖可用來判斷是否縮小刀位間距。曲面驗證以匯入的三角網格為基準，STEP 三角化誤差、實機精度、主軸頭與工作台構件的干涉仍須另行評估。輸入上限為 20,000 個面，刀路上限 30,000 個刀位，運算亦檢查區域工作量。

**STEP**　STEP／IGES 曲面請直接拖入工作台，由內建 Open CASCADE 讀取。要把 STL、STEP 或 IGES 轉成獨立曲面專案（取代封存的 `legacy/scripts/import_surface.py`），用 `open-jcam import-surface <模型> [--out <檔案>] [--stl-unit mm|inch] [--deflection-mm 0.05] [--template <曲面專案>]`，或 MCP `import_surface_project`。STL 沒有單位，必須指定 `--stl-unit`；STEP／IGES 依弦差離散，超過曲面專案的 20000 面時請放寬弦差。加工參數取自 `examples/crown.surface.json` 或指定的範本，毛坯頂面與底面取模型最高與最低點。

```sh
open-jcam surface examples/crown.surface.json
open-jcam simulate examples/crown.surface.json
open-jcam post examples/crown.surface.json
```

## 從曲面到虛擬五軸切削

開啟「曲面五軸」可直接操作雙曲率試件。使用自己的模型時，在「曲面精加工」匯入 STL、設定球刀與走刀參數，再按「用此曲面產生五軸刀路」。新的工序使用虛擬 A/C 雙轉台，轉台與毛坯尺寸都可編輯。拖動「刀位」可同步看到刀尖軌跡、青色刀軸箭頭與 A/C 角度。「儲存五軸曲面專案」保留網格、刀具、姿態設定與行程。「檢視轉台與三維剩料」會開啟運動工作區，可另存運動專案、計算材料剖面及跳到某個定位接觸段的終點。

| 設定鍵 | 預設 | 行為 |
|---|---:|---|
| lead_deg | 0° | 以前進方向為走刀軸正向，在局部切平面內前傾，範圍 −45～45° |
| lead_reference | scan | `scan` 前傾沿走刀軸正向，往返兩向共用；`travel` 前傾與側傾跟隨每一刀的切削方向，往返都是前傾。`toolpath-report` 對五軸曲面專案回報實際前傾、側傾、傾角、受傾角上限限制的刀位、切削中的刀軸變化、球刀留量與刀桿、刀柄間隙 |
| side_deg | 0° | 沿上向法線與前進方向的外積側傾，範圍 −45～45° |
| max_tilt_deg | 60° | 限制刀軸相對工件 +Z 的總傾角，0° 可鎖定垂直球刀，上限 75° |
| max_rotary_step_deg | 45° | 阻止相鄰運動學採樣點的 A 或 C 跳動超出設定，範圍 0.01～180°。起始姿態在第一個刀位給定，啟動前定位須另行規劃 |
| retract_mode | position | 定位退刀會在掃到剩料時列出刀位。選 feed 可將退刀列為切削進給並納入移除量。橫移仍為定位 |

機台設定 `machine.near_mm` 時零件模擬進入驗證模式：每對碰撞組件回報最小間隙，逐段分為碰撞、未判定與近接，超程改為逐筆列出移動與軸向。

`open-jcam post-traced <專案> --nc <檔案>` 後處理並把專案修訂、NC 雜湊、引擎與配方版本記入本機修訂庫（資料目錄下的 `revisions.sqlite3`）。`open-jcam trace-nc <NC 檔> [--project <目前專案>]` 由 NC 查回產生它的修訂與設定，並列出上游變更後過時的工序；`open-jcam verify-traced <NC 檔>` 以該修訂回讀，列出每次換刀的刀位、補正號與實體刀具的伸出量。`open-jcam tool-library [更新檔]` 管理實體刀具的實測壽命、補正、刀長與伸出量，後處理會套用這些值並在壽命不足時改用姊妹刀；`open-jcam record-run <NC 檔> --run <識別碼>` 在實際加工後扣除壽命，同一識別碼只扣一次，規劃與模擬不扣。MCP 對應的工具為 `postprocess_traced`（可設 `store_nc`）、`trace_nc`、`verify_traced`、`record_run` 與 `tool_library`（帶 `update` 的 `set`／`remove` 即更新），NC 以 `nc` 文字或 `nc_asset_sha256` 傳入。

**實機調機紀錄**　`open-jcam commission <紀錄.json> [--save]`（MCP `commission_machine`）檢查一台實機的量測紀錄，格式見 [examples/commissioning.record.json](examples/commissioning.record.json)（數值為虛擬範例）。紀錄指定機台庫中的設定檔（`profile_id`）或內嵌設定檔（`profile`），並帶控制器廠牌、型號與版本、各軸方向檢查（指令移動量與實測移動量）、實測行程、旋轉中心探測點、工件座標零點檢查、OEM M 碼與 I/O、實測刀補，以及空跑與試切。每項回報通過、失敗或缺少：控制器廠牌須與設定檔的後處理相同；軸向反向或移動量超差、停機位置落在實測行程外、旋轉中心探測點不在同一圓上、零點超差都算失敗。空跑與試切只認修訂庫中的 NC（`post-traced` 產生），且產生它的修訂必須用同一個後處理與量測後的機台設定；試切另列實測偏差與公差。全部通過才標為已調機。加 `--save` 且沒有失敗項目時，紀錄存為資產，量測後的設定檔寫入機台庫（附 `commissioning` 摘要），刀補寫入實體刀具表；量測完成後先存檔、用這份設定檔出空跑與試切程式，加工後把結果補進紀錄再檢查一次。

同一排刀路往返均以正 X 或正 Y 的投影定義前進方向。局部切平面上以兩個設定角的正切作為傾斜分量，再正規化刀軸。引擎取每個 XY 刀位正下方最高三角面的上向法線，同高共享邊依輸入面順序取第一面，刀位之間以球面插值旋轉。此策略涵蓋從 +Z 可見的上表面；側壁、倒勾、原生 B-rep 面的精確接觸法線與自動避障屬後續策略。

以原來球刀包絡路徑的球心 C 為基準，換向後刀尖為 C − r × 刀軸。引擎在球心直線上插入刀位，將「刀尖線性內插＋刀軸球面內插」造成的球心偏差限制在 0.0005 mm 內。每段用 r × θ² / 8 估算上界，θ 為兩端刀軸夾角的弧度值。此數值只描述理想球頭的幾何內插誤差。指定夾具時會檢查傾斜球頭、刀桿、刀柄的整段保守包圍盒；重疊時回報刀位、構件和夾具名稱，可能包含實際仍有間隙的組合。刀桿對工件、整機構件、控制器實際插補及機台精度仍待校驗；各軸速度與加速度上限由 LinuxCNC 五軸後處理處理（見下文）。單一五軸運動文件上限為 1,024 個刀位。

`orient` 命令接受曲面專案。輸出含 motion、samples、球心偏差上界與最大採樣轉角。MCP Client 可先呼叫 surface_motion_schema，再將專案傳入 plan_surface_motion。把回傳的 motion 傳入 simulate_ball_stock 即可驗證含毛坯的作業。命令列的等效流程如下。

```sh
open-jcam orient examples/freeform.orientation.json > result.json
jq -c .motion result.json > motion.json
open-jcam volume motion.json
```

雙曲率試件由 24 個三角面構成，使用 Ø4 mm 球刀。以範例內的前傾 5°、側傾 −6° 計算，77 個原始移動點細分為 104 個刀位，A/C 求解得到 166 個採樣點，球心段內偏差上界為 0.000377 mm。以 0.5 mm 體素和定位退刀模擬，移除量為 338.750 mm³，三個退刀段接觸剩料。工作台以 1 起算列出刀位 14、29、59，JSON 陣列以 0 起算。

## 五軸同動 RTCP

五軸同動機台設定檔必須使用與後處理相符的控制器 RTCP。舊設定檔可在「機台設定檔」重新儲存並套用。選用 LinuxCNC 時，工作台會帶入「控制器 RTCP · LinuxCNC XYZAC」。整件後處理使用工件座標的刀尖 XYZ 與 A／C 姿態，以 G43 H 使用控制器刀長表，在同動刀路啟用 M428，回到機械軸定位前以 M429 解除。數位雙生回讀補償中的機械軸軌跡，檢查行程、機件與治具干涉，並按同一軌跡計算去料。

這個參考配置使用共同旋轉中心的 A／C 轉台、LinuxCNC `xyzac-trt-kins` 及對應的 M428／M429 remap。CLI 與 MCP 的整件專案使用 `machine.tcp: "linuxcnc_xyzac_trt"` 並選擇 `linuxcnc` 後處理。實機的軸向、旋轉中心、裝夾、刀長與停機位置仍須配機驗收。 [LinuxCNC 參考配置](docs/SDD.zh-TW.md#2026-12-03-五軸同動-rtcp-要求)

三菱 M800V／M80V 的整件專案可選「控制器 RTCP · 三菱 M800V／M80V Type 1」，對應 `machine.tcp: "mitsubishi_m800v_type1"` 與 `mitsubishi` 後處理。同動區段以 G43.4 選擇刀長補償，使用 G94，回到機械軸定位前以 G49 解除並恢復同一刀長。實機須核對轉台座標、旋轉插補和刀長切換參數。[三菱參考配置與驗收](docs/SDD.zh-TW.md#三菱-m800vm80v-type-1-rtcp)

FANUC 30i／31i／32i Model A 的整件專案可選「控制器 RTCP · FANUC 30i Type 1」，對應 `machine.tcp: "fanuc_30i_type1"` 與 `fanuc` 後處理。先在整件刀庫輸入每把用刀的量測刀長。G43.4／G49 使用不同的 Z 座標維持切換前的主軸位置，雙生回讀驗證刀長、裝夾與旋轉。[FANUC 參考配置與驗收](docs/SDD.zh-TW.md#fanuc-30i31i32i-model-a-type-1-rtcp)

Siemens SINUMERIK 840D sl 的整件專案可選「控制器 RTCP · Siemens 840D sl TRAORI」，對應 `machine.tcp: "siemens_840d_traori"` 與 `siemens` 後處理。程式使用 TRAORI／TRAFOOF，切換後重選裝夾零點及 D 刀補。第 5、6 組零點對應 G505／G506。執行前須核對機台的 TRAORI 運動學設定及 ORIAXESFR 支援。 [Siemens 參考配置與驗收](docs/SDD.zh-TW.md#siemens-sinumerik-840d-sl-traori-rtcp)

## LinuxCNC 五軸後處理與 NC 切削模擬

選「曲面五軸」與 LinuxCNC，展開「五軸 NC 與回讀」。按「產生 LinuxCNC 草稿」後可看到每段 XYZAC 與 G93 的 F 值、指令總時間及段內偏差上界。「下載已回讀 NC」儲存 .ngc 檔。「載入 NC 文字」可重開同一專案已輸出的程式；編輯文字後需再次回讀。回讀器接受本版明列模態、逐段含完整軸字與 F 的子集。若修改軸位置、進給、主軸或模態，系統回報不一致。選擇其他方言時仍可規劃五軸姿態。

有毛坯的專案可執行「從 NC 模擬剩料」。模擬以文字中的機台軸值正解回算，在各段起訖與中點重建球心，依專案標示的切削／定位段掃掠體素。結果提供剖面、移除量及定位接觸的 **NC 實際行號**。選行號可回到程式文字。材料模型限理想球頭，數值受網格解析度影響。

| ac_post 選項 | 預設值 | 對輸出的影響 |
|---|---:|---|
| linear_mm_min | 3000 mm/min | X、Y、Z 各軸的指令速率上限 |
| rotary_deg_min | 900 °/min | A、C 各軸的指令速率上限 |
| link_mm_min | 1200 mm/min | 定位段的刀尖速率。入刀和切削分別使用曲面專案的入刀進給與切削進給 |
| min_block_s | 0.02 s | 每個 G1 段容許的最短指令時間 |
| interpolation_mm | 0.00045 mm | 模型中的整段偏差上限，可設 0.00001～0.00045 mm。收到超限結果時細分相應刀位，整個工序最多 20,000 個軸採樣點 |
| axis_velocity | 未設定 | 各軸個別速限，例如 `{"X":2000,"C":3600}`。X、Y、Z 單位 mm/min，A、C 單位 °/min。未填的軸沿用 linear_mm_min 或 rotary_deg_min |
| axis_acceleration | 未設定 | 各軸加速度上限。X、Y、Z 單位 mm/s²，A、C 單位 °/s²。設定後每段依精停的梯形或三角速度曲線計算各軸最短時間 |
| singularity_cone_deg | 2° | 刀軸與 C 軸夾角在此範圍內、且 C 軸轉動的段落視為奇異區段。A 軸跨過 0° 的段落也算 |
| singularity_policy | axis_limited | `axis_limited` 依 C 軸速限與加速度降低該段刀尖進給並列入報告；`reject` 遇到奇異區切削段即停止產生 NC |

**虛擬機床契約。** 本方言使用獨立 XYZAC 軸、無包角回捲的 A/C、共用旋轉中心與 +Z 主軸。後處理已計入轉台幾何，控制器採 identity／trivkins 映射，G54 座標與虛擬機軸原點對齊，預設 G52／G92 偏置及 XY 座標旋轉為零。程式指定 G97 固定轉速、mm、絕對座標、刀長與半徑補正取消、單刀已裝妥。程式列出第一個 G0 姿態並假設開工前已就位；回讀報告的 initial_xyzac 可供啟動檢查。第一姿態以前的靠近路徑、上機找正與實機互鎖須由機台配對另行規劃。

**插補與時間。** 進入 G93 後，連接、入刀與切削均使用完整 G1 XYZAC F，G61.1 逐段精停。F 是「每分鐘可完成幾個此段」。每段取刀尖進給、五個軸速限制及最短段時間所要求的最長時間。設定 axis_acceleration 時，各軸以「靜止起步、靜止停止」計算最短時間：位移不足以加速到速限時為 2√(d/a)，否則為 d/v + v/a。報告秒數是所有 G93 指令段的名目時間；未設加速度時，實際節拍還受控制器加減速影響。啟停主軸與控制器前瞻另計。

回讀報告的 `motion_limits` 列出：速度模型（`average_velocity` 或 `rest_to_rest_exact_stop`）、受軸速或加速度限制而降低刀尖進給的段數、切削段最低的實際刀尖進給比、各軸最高峰值速度、奇異區段數及其中切削段數，以及奇異區內最大的 C 軸單段轉角。

後處理將「刀尖直線與刀軸球面插補」轉換為線性機台軸指令。對每段，以機台軸直線正解軌跡的二階導數界估計相對刀尖弦線的最大偏差，再加上刀軸方向偏差乘球半徑（設定刀柄時採完整軸向長度），並計入八位小數取位。原始夾具包圍盒另保留 0.00045 mm。此界描述後處理額外引入的幾何誤差；原始網格近似、工序留量與球刀規劃自身的誤差另計。

```sh
open-jcam post examples/freeform.orientation.json > posted.json
jq -j .nc posted.json > freeform.ngc
open-jcam verify examples/freeform.orientation.json --nc freeform.ngc
open-jcam simulate-nc examples/freeform.orientation.json --nc freeform.ngc
```

發行壓縮檔附 examples/freeform.ngc，可直接載入雙曲率範例回讀。Agent 可依序使用 postprocess、verify_nc 與 simulate_nc_stock。發行驗收以 LinuxCNC 2.9.4 的獨立 rs274 解譯器讀取雙曲率範例，核對精停模式、起始定位、全部 1,020 個進給段的 XYZAC 與程式結束。指令總時間 57.988 s，段內偏差上界 0.00044646 mm。0.5 mm 體素模型量得 338.750 mm³，7 個 NC 段回報定位接觸，對應原工序 3 個退刀段。設定環境變數 RS274 為獨立解譯器的執行檔路徑，可重跑該項驗收。完整機床碰撞、實機軸向與零點校驗、現場節拍及 OEM 數位雙生仍屬後續驗收。

## 原生引擎、CLI 與 MCP

Rust 使用 stable 工具鏈（1.89 以上），從專案根目錄建置。原生執行檔為 `rust/target/release/open-jcam`（Windows 為 `open-jcam.exe`），本文的 `open-jcam` 指的就是它，可加入 PATH 或寫完整路徑。`--features occt` 內建 Open CASCADE；首次建置約 20 分鐘。

```sh
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
open-jcam plan examples/slot.project.json
open-jcam simulate examples/slot.project.json
open-jcam post examples/slot.project.json
open-jcam solve examples/five-axis.motion.json
open-jcam volume examples/five-axis.motion.json
open-jcam audit examples/xyzc.sequence.json
open-jcam verify examples/slot.project.json --nc path/to/draft.nc
open-jcam mcp
```

post 的結果物件包含 nc 文字和 extension 副檔名。verify 的 --nc 參數接受純文字 NC 檔。MCP 用戶端的設定如下，command 填原生執行檔的絕對路徑。

```json
{"mcpServers":{"open-jcam":{"command":"/path/to/open-jcam","args":["mcp"]}}}
```

不接受參數的 Agent（例如 Hermes）可登錄 `open-jcam-mcp`：把執行檔複製或連結成這個名稱，執行時就是 MCP 服務，工具清單與 `open-jcam mcp` 相同。舊的 Python 套件與 Python MCP 已封存在 `legacy/`，不再安裝。

| 加工任務 | MCP 工具 |
| --- | --- |
| 查詢能力、工法與專案格式 | `list_capabilities`、`machining_methods`、`project_schema`、`part_schema` |
| 匯入或比對 CAD、取得切削條件 | `import_step`、`import_iges`、`import_stl`、`import_hypermill`、`compare_cad_geometry`、`machining_materials`、`recommend_cutting_data` |
| 規劃刀路、估算工時 | `plan_toolpath`、`estimate_machining_time`、`surface_schema`、`surface_motion_schema`、`plan_surface_motion`、`prepare_native_face`、`prepare_adaptive_pocket`、`toolpath_report` |
| 模擬切削、檢查去料結果 | `simulate`、`stock_history`、`exact_stock`、`simulate_ball_stock` |
| 檢查旋轉台運動與車銑互鎖 | `table_motion_schema`、`solve_table_motion`、`calibrate_pivot`、`millturn_schema`、`audit_millturn` |
| 輸出與回讀 NC、從 NC 模擬去料、回放外部 G-code | `postprocess`、`verify_nc`、`simulate_nc_stock`、`replay_rotary_nc`、`replay_gcode` |
| 讀寫本機工件修訂、遷移舊格式 | `project_revision`、`migrate_project` |
| 修訂追溯與實體刀具 | `postprocess_traced`、`trace_nc`、`verify_traced`、`record_run`、`tool_library` |
| 實機調機紀錄 | `commission_machine` |
| 登錄資產與讀取片段 | `store_asset`、`get_asset` |
| 提交、查詢與取消長工作 | `start_job`、`get_job`、`cancel_job` |

`compare_cad_geometry` 的 `request` 與 CLI `compare-cad` 共用 `previous`、`current`、`faces`、`edges`。前兩項帶 `kind`、`sha256` 和 `exchange_base64` 或 `exchange_asset_sha256`，可加上 `exchange_placement`。回傳逐一選取的 `matched`、`changed` 或 `ambiguous`，只有唯一匹配附新版 ID。

規劃整件刀路時，將完整工件 JSON 傳入 `plan_toolpath` 的 `project` 參數。回讀時，將同一份專案與 `postprocess` 傳回的 `nc` 文字交給 `verify_nc`。CLI 提供完整材料網格，MCP 的模擬工具回傳統計摘要。

呼叫 `start_job` 時傳入 `request_id`、`command` 與完整的 `project` 或指定的 `revision`，兩種來源擇一。命令可選 `plan`、`simulate`、`estimate-time`、`post`、`replay-nc`、`exact-stock` 或 `toolpath-report`。以下是在既有工件 `shaft` 的第 2 修訂產生 NC 的參數。

```json
{"request_id":"shaft-r2-nc","command":"post","revision":{"project_id":"shaft","revision_number":2}}
```

使用回傳的 `job_id` 查詢或取消。若傳入指定修訂，狀態與結果都會帶 `source_revision`。工件另存新版時，該工作仍使用原本的修訂。引擎有回報時，`get_job` 會附上最新的 `progress.stage`、`done`、`total`。其中計數對應目前階段，工作完成以 `state` 為準。每個 MCP 服務同時執行最多兩個工作，同一服務工作階段以相同鍵和來源重試時沿用原工作。

使用指定修訂時，可加上 `"retain":true`，並記下回傳的 `job_id`。背景工作可在 MCP 服務關閉後繼續，並保存完成、失敗或取消結果。重新開啟 MCP 後，使用同一個 `OPEN_JCAM_DATA_DIR` 即可用原 ID 查詢或取消。同一工件以相同 `request_id`、修訂及命令重試，會取回同一筆工作。計算程序意外退出，或 Windows 用戶端在關閉時結束整個程序群組時，下次查詢會從原修訂重新計算。記錄存於資料目錄的 `jobs/`，預設位於使用者家目錄的 `.open-jcam/jobs/`。

`start_job` 和 `get_job` 可設定 `result_mode`。`summary` 只回傳狀態與進度。`assets` 在完成後提供 `result_assets`，列出完整報告的 UTF-8 位元組數與依序存放的 SHA-256 資產。用 `get_asset` 讀取各段後合併原始位元組，再解析 JSON。預設 `inline` 會內嵌報告。

### 以 SHA-256 傳遞 CAD 與 NC

CLI 可用 `asset-put examples/sloped-plate.step` 登錄本機檔案。MCP 的 `store_asset` 接收 `data_base64`，也會傳回 `sha256` 和大小。在同一個資料目錄中，CLI、MCP 和本機工作台都能使用這些資產，同內容共用同一檔。單一資產上限為 32 MiB。

- STEP／IGES 匯入時傳入 `asset_sha256` 和需要的 `source_name`。匯入結果保留拓樸和 `exchange_asset_sha256`，可存入工件 JSON。本機工作台可用該參照重新離散曲面，精確去料也會讀回原始實體。
- 呼叫 `postprocess` 時可設 `"store_nc":true`，取得 `nc_asset` 和回讀報告。將其中的 `sha256` 作為 `nc_asset_sha256` 傳給 `verify_nc`、`replay_rotary_nc` 或 `simulate_nc_stock`。CLI 的回讀命令也支援 `--nc-asset SHA256`。
- 需要原始 bytes 時，使用 `get_asset` 傳入 `sha256`、`offset` 與 `max_bytes`。回傳 base64 片段及下一個 `next_offset`，為 `null` 時已讀到結尾。單次最多 256 KiB。

資產檔位於 `OPEN_JCAM_DATA_DIR/assets/` 或預設的 `.open-jcam/assets/`。要在另一台電腦用工件的資產參照重讀原始 CAD，請將對應的資產檔也帶過去。原有內嵌檔案格式仍可開啟。

## 模型與限制

- 工件專案以裝夾座標和毛坯為基準，可配置刀具、刀柄、機件及治具。無模型時可用指定方料做虛擬加工及逐刀去料。精確模式以內建的 Open CASCADE 計算實體差集，成品偏差檢查使用封閉 STEP 或 IGES。
- 五軸同動的虛擬架構採外 A 繞 X、內 C 繞 Z，兩軸共用設定的旋轉中心。支援的控制器 RTCP 回讀可重新換算機械軸軌跡，核對行程、治具干涉及剩料。實機旋轉中心、控制器補償、伺服及 OEM 互鎖依機台驗收。
- 整件後處理可依所選機台安排換刀、補正與 M 碼。GRBL 使用原版單刀 XYZ 子集，車銑例使用虛擬 LinuxCNC XYZC。其餘控制器版本、可用的運動模式及對應的驗收入口見規格。[SDD](docs/SDD.zh-TW.md)

## 重建與驗收

產品只需要 Rust 1.89 以上，不需要 Python；離線工作台與瀏覽器測試另需 Node.js。GitHub Actions 提供 Linux、Windows、macOS 的引擎及內建 Open CASCADE 驗收。 [整合驗收](https://github.com/isaacjackyang/Open-JCAM/actions/workflows/verify.yml)

```sh
cargo build --release --locked --features occt --manifest-path rust/Cargo.toml
cargo test --release --features occt --manifest-path rust/Cargo.toml
rustup target add wasm32-unknown-unknown
cargo build --release --locked --lib --manifest-path rust/Cargo.toml --target wasm32-unknown-unknown
npm ci
npm run build
```

工作台輸出為 dist/Open-JCAM-Setup.html。`node scripts/package-release.cjs` 把建好的執行檔打成本平台的發行壓縮檔（預設放在 `dist/release/`），`node scripts/check-release.cjs <壓縮檔> [SHA256SUMS]` 解開後執行上述 M1 檢查，`node scripts/third-party.cjs --check` 確認原生引擎連結的每個 crate 都有授權聲明（`--write` 重新產生 `THIRD-PARTY/Rust-crates-native.txt`）。`cargo test`（在 `rust/`）執行 Rust 整合測試與 `acceptance/` 的語言無關驗收檔，對象是建置好的原生執行檔；加上 `--features occt` 時也跑 STEP／IGES 與 B-rep 案例。瀏覽器整合測試以 Node 的 Playwright Chromium 對離線頁面與 `open-jcam serve` 執行，不需要 Python：`npm ci`、`npx playwright install chromium` 後執行 `node tests/browser/run.cjs`，可加名稱只跑部分測試；CHROMIUM 可指定已安裝的瀏覽器，OPEN_JCAM_ENGINE 可指定執行檔。工法配方在 `rust/recipes/*.recipe`，以 Python 語法的小子集撰寫，由 `build.rs`（`rust/build/recipes.rs`）在建置時編譯並內嵌，不支援的語法會讓建置失敗並指出檔名與行號；`cargo test --test recipe_compiler` 驗證編譯器。舊 Python 套件、測試與腳本只封存在 `legacy/`，CI 會在 `legacy/` 以外出現 Python 檔時失敗。

軟體驗收涵蓋解析直槽、交疊加工、五種方言公英制回讀與錯誤 NC、A/C 逆解正解回算、分度禁動、行程、球體掃掠與實體剖面、車銑互鎖，以及 MCP Server。範例直槽解析值為 536.548668 mm³，0.1 mm 網格結果為 536.560 mm³。

## 授權

專案自有原始碼採 Apache-2.0。發行包內的第三方授權列於 THIRD-PARTY 目錄：Open CASCADE、離線頁面的 three.js 與 Ajv、WebAssembly 建置的 Rust crate（`Rust-crates.txt`），以及只有原生執行檔連結的 crate 與 SQLite（`Rust-crates-native.txt`）；Windows 壓縮檔另附 Visual C++ 執行階段的說明。CI 在每次建置檢查清單是否涵蓋所有連結的 crate。
