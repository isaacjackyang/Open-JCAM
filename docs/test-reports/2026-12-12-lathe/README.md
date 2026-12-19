[回測試索引](../README.md) · [共用工作台測試](../2026-12-12-workbench/README.md)

# 車床 · 2026-12-12

本輪以 XZ 車床為主，另測試 XZC 與 XYZC 的機型相容性。**車床測試重跑 4/4，切削條件 9/9，Rust 8/8。** 瀏覽器依腳本名稱去重後有 21 支的結束碼為 0。

| 項目 | 當時的檢查範圍 | 依據 |
| --- | --- | --- |
| 工作區 | 建立 XZ 工件、直徑編輯、兩種視窗寬度 | [車床與工作台結束碼](logs/lathe-checks.txt)、[毛坯與夾持畫面](screenshots/xz.png) |
| 工法 | 車削輪廓、軸行程與夾持段限制、進給與同步導程 | [車床重測](logs/verify-lathe.log)、[切削條件](logs/verify-cutting.log) |
| 數位雙生 | 材料截面、主軸慢轉、刀位顯示 | [回放畫面](screenshots/lathe.png) 顯示 25 個位置和 0 干涉，停在第一刀位 |
| 後處理 | 換刀計數、直徑與半徑、整件程式匯出與回讀 | [首次換刀計數失敗](logs/check-lathe.log)、[重測摘要](logs/verify-lathe.log) |

交接摘要記載車床瀏覽器腳本檢查 38 組工法配置與兩種視窗寬度。留存的輸出只能核對腳本結束碼，無法逐一核對這 38 組的參數。同期保留了跨 XZ、XZC、XYZC 的 [規劃試算腳本](reference/ltest.py.txt) 與 [後處理試算腳本](reference/testpost.py.txt)。

## 初次失敗與重測

[首次 4 項中 1 項失敗](logs/check-lathe.log)。`test_tool_change_count` 比對到 3 與 4 的差異。交接摘要將原因歸於原生執行檔被鎖定，當時仍使用舊檔。重建後 [4 項全部通過](logs/verify-lathe.log)，這份輸出只有總數。

| 批次 | 結果與證據 |
| --- | --- |
| 共用 Python 測試 | [194 項中 152 通過、42 跳過](logs/unittest-lathe.log)，在新增車床測試前執行。跳過原因見 [同日逐項報告](../2026-12-12-workbench/README.md)。 |
| Rust | [8 項通過](logs/tests-rust-lathe.log)，有 `unused_mut` 編譯警告。 |
| 既有瀏覽器回歸 | [20 支結束碼皆為 0](logs/browser-lathe-suite.txt)，[逐支日誌對照](../2026-12-12-workbench/README.md)。 |
| 車床及工作台重測 | [4 支結束碼皆為 0](logs/lathe-checks.txt)，保留 [語系輸出](logs/final-language.log)。`final-lathe.log`、`final-workspace.log`、`final-feature_tree.log` 為空。 |
| CAD 修訂與車床 | [2 支結束碼皆為 0](logs/cad-lathe-checks.txt)，[CAD 請求記錄](logs/cad-cad_rebind.log) 保留，`cad-lathe.log` 為空。 |

以上三批瀏覽器紀錄重複執行了部分腳本。21 支的算法是原有 20 支加上新增的車床腳本。

## 歷史版本與重跑方式

- 開發基準為 `local-wip` 的 `ff1706d39285bab15a1ad52ccddabff2b99d583a`，包含當時工作台修改。
- 離線頁 SHA-256 據當時交接摘要為 `A3D161EE4002451E95F8484DEBB8CD19EAAC5CD1E5DB570FAC12E28529D103AA`。早期頁面未隨本報告保存。
- 使用同日工作台所述的 Windows、Python 與 Playwright 環境。下列為舊版指令，後續版本的瀏覽器測試已改用 Node.js。

```powershell
python scripts/compile_recipes.py
cargo build --release --locked --manifest-path rust/Cargo.toml --bins
cargo build --release --locked --lib --target wasm32-unknown-unknown --manifest-path rust/Cargo.toml
npm run build
cargo test --locked --manifest-path rust/Cargo.toml
python -m unittest discover -s tests -p test_lathe.py
python -m unittest discover -s tests -p test_cutting_conditions.py
python tests/browser_lathe.py
```

當時獨立交接事件只支援 XYZC，後續 [車銑複合輪](../2026-12-19-mill-turn/README.md) 已補 XZC。機台示意外觀不列入干涉驗證。虛擬等待指令、實際刀補與控制器尚未在實機驗收。
