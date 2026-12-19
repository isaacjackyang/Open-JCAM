[回測試索引](../README.md) · [上次三機型全套重測](../2026-12-19-final/README.md)

# 銑床孔位編號與英文關閉按鈕補測 · 2026-12-19

**14 支不同的瀏覽器測試均通過。** 車銑程式視窗另在桌面版驗證，發行測試 6/6 通過。本輪僅重跑與介面修正相關的測試，未操作實機。

## 修正前後

銑床俯視圖原先將上一個編號的字色沿用為下一個孔的底色。新版先畫完所有孔，再依編號寬度與孔徑決定位置。量測取自畫布上數字周圍 10 × 10 像素區域的最高與最低相對亮度，測試門檻為 4.5:1。下表列出第 1 至 3 號孔的結果。

| 標號位置 | [修正前](logs/before-milling.log) | [修正後](logs/browser-contrast.log) |
| --- | --- | --- |
| 大孔中央，白字 | 3.38:1、1.00:1、1.01:1 | 三孔皆為 6.75:1 |
| 小孔上方，深色字 | 三孔皆為 4.41:1 | 三孔皆為 11.80:1 |

另用相同取樣方式抽查雙位數孔號 10 至 12，顯示比例為 100%、125%、150%、200%。孔內最低約 6.75:1，孔外最低約 11.68:1。

舊版在[車銑程式視窗](logs/before-compound.log)顯示 `Off`，[圖解視窗](logs/before-language.log)也找不到 `Close`。新版實際點擊 `Close` 後，視窗消失且逐項縮圖仍開啟。切換圖解為 `Off`，改用繁體中文會選中「關閉圖解」，切回英文後仍選中 `Off`。

## 測試範圍

| 測試與日誌 | 通過 | 驗證內容 |
| --- | ---: | --- |
| [銑床、語言與圖解](logs/browser-contrast.log) | 4/4 | 孔號、鑽孔、車銑 NC、切換語言與參數圖解 |
| [共用工作台](logs/browser-other.log) | 8/8 | 刀路編輯、工件修訂、雙通道及工作台操作 |
| [銑床工法與模擬](logs/browser-guides.log) | 3/3 | 60 種離線工法、2 種原生工法、特徵樹及模擬 |
| [桌面版車銑程式](logs/compound-desktop.log) | 1/1 | 英文視窗關閉、切回中文、回讀與檔案比對 |
| [發行檢查](logs/release.log) | 6/6 | 另核對本輪離線頁面 SHA-256 |

前兩組都執行了 `compound-workspace.test.cjs`，因此三組共 15 次、去重後為 14 支。桌面版另計一次。中英文 README 共檢查 235 個本機連結，42 個不同圖檔均可解碼，含 4 個 GIF 共 714 格。

## 受測版本與重跑方式

Windows 本機，Chromium 151。基準為 `e78aa487828382cbf411a3816040d283a0ab6482` 加上當時工作目錄的修改。可由[本輪檔案雜湊](tested-files.csv)與[上輪檔案清單](../2026-12-19-final/tested-files.csv)辨識版本。先對上輪離線頁面執行新增的三項檢查，保留失敗日誌，再重建工作台執行下列測試。執行前將 `CHROMIUM` 與 `OPEN_JCAM_ENGINE` 分別設為瀏覽器和本機發行版引擎的路徑。

```powershell
npm run build
node tests/browser/run.cjs milling.test.cjs language.test.cjs compound-workspace.test.cjs visual-guides.test.cjs
node tests/browser/run.cjs edit-review.test.cjs corner-feed.test.cjs link-editor.test.cjs project-revision.test.cjs mill-turn-dual.test.cjs workspace.test.cjs
node tests/browser/run.cjs milling-methods.test.cjs feature-tree.test.cjs milling-twin.test.cjs
node tests/browser/compound-workspace.test.cjs --desktop
$env:OPEN_JCAM_WORKBENCH_SHA256 = '3b5a03dc92231ecc1d049360e52ab8fcd41df25c548e327b1b9d47a7f7294728'
node scripts/release-files.cjs
node --test tests/release.test.cjs
```
