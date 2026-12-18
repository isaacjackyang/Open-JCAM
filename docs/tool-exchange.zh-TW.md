# 銑床刀庫交換

在「刀具」頁選「刀庫交換」。匯入只會新增勾選的刀具。系統先保留現有刀號及多刀位占用，再驗證合併後的刀庫與工件。有衝突時預設略過該筆，可改選「改用空刀位」。預覽會列出轉換後的毫米尺寸與刀位。檢查所有提示後再按「合併刀具」。

交換尺寸前請先「匯出專案刀庫」。Open-JCAM 專案刀庫 `.tools.json` 可保留刀具的切削配方、壽命、姊妹刀、安裝資料、補正號及自訂切削剖面。廠商交換介面只轉換下列型錄與幾何資料，特殊剖面或無法對應的刀具會在預覽中標示。

## Fusion 刀庫 JSON

在 Fusion 的刀具庫匯出時選擇未壓縮的 `.json`，檔案須包含 `data` 陣列。Fusion 的 `.tools` 為壓縮格式，請在原軟體改選 JSON。參閱 [Autodesk 刀庫匯出與匯入](https://help.autodesk.com/cloudhelp/ENU/Fusion-CAM/files/MFG-REF-LIBRARY-EXP-IMP.htm)。

支援平底立銑刀、球頭銑刀、圓鼻銑刀、面銑刀、鑽頭、點鑽及鉸刀。使用 `geometry` 的 DC、LCF、LB、OAL、SFDM、NOF、RE 及 SIG，另讀取 `vendor`、`product-id`、BMC、`post-process.number`。刀具與刀柄各依自己的 `unit` 將英吋換算成毫米。刀柄可保留兩段直筒肩部，其餘多段形狀按最大直徑與總長建模並提示。左旋、手動換刀及自訂分段刀桿不自動轉換。配方、運算式與外部連結不會執行或匯入。欄位結構參考 [Autodesk CAM API 刀具 JSON 範例](https://help.autodesk.com/cloudhelp/ENU/Fusion-360-API/files/CAMParameters_UM.htm)。

匯出為毫米，刀具總長不明時會省略 OAL。請先補齊刃數、刀具材質、刀桿直徑及總長，再於接收端核對尺寸、補正與切削條件。此介面已測試 Open-JCAM 雙向轉換，未在 Autodesk Fusion 內驗證全部版本。

## 廠商 CSV

採 UTF-8，可含 BOM，逗號、分號或 Tab 分隔，數字以小數點表示。每個檔案最多 5 MB、4096 筆刀具及 128 欄。單位須標示 mm 或 in。若沒有單位或刀型欄，請在預覽中選擇共用值。伸出量、刀柄外徑與刀柄長度未提供時，須補填實測值，補填欄固定為毫米。

範例只展示欄位結構與單位換算。

```csv
TYPE,UNIT,T,DC,LCF,STICKOUT,HOLDER_D,HOLDER_L,OAL,DCONMS,NOF,RE,BMC,VENDOR,PRODUCT-ID
bull_mill,mm,5,8,16,26,30,40,60,8,4,0.8,carbide,Demo,R08
ball_mill,in,6,0.25,0.5,1.25,1.25,2,2,0.25,2,,hss,Demo,B25
```

- TYPE 可用工具代碼、中文刀型名稱或英文名稱。下載「匯出刀具 CSV」可取得欄位範本。
- 自動辨識部分常見 ISO 13399 縮寫，包含 DC 刀徑、LCF 刃長、DCONMS 刀桿直徑、NOF 刃數、RE 刀尖圓角與 OAL 總長。廠商欄位定義有差異，請參考[廠商 ISO 13399 對照表](https://www.maford.com/SiteContent/Documents/2024_catalog/FORDMAX%20Reamers%20vol105interactive.pdf)。最大切深 APMX 與可用長度 LU 不會自動當成刃長或伸出量。
- 展開「CSV 欄位對應」即可指定廠商自訂欄名。預覽列出未使用的欄位。資料缺漏、刀型與尺寸不相容的列無法合併。
- CSV 可交換廠牌、型號、塗層、刀片型號與刃位、筒夾型號及特殊刀型尺寸。一般鑽刀匯出為麻花鑽。可能被試算表當成公式的欄位會在 CSV 前加單引號。
- CSV 僅支援欄名與數值對應，未實作完整 ISO 13399 產品模型或 GTC / P21 檔案。
