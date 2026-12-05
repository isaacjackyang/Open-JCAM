# 封存的舊 Python 檔（不再使用）

這個資料夾保存已被取代的 Python 檔，只供查閱與比對，CI、`START_UI.cmd`、打包與測試都不會執行或引用它們。

| 資料夾 | 內容 | 取代者 |
| --- | --- | --- |
| `browser-tests/` | 23 支 `browser_*.py` 工作台瀏覽器測試與只供其中一支使用的 `feature_fixture.py`；原本以 Python Playwright 對 `scripts/open_workbench.py` 執行 | `tests/browser/*.test.cjs`（Node Playwright，對 `open-jcam serve` 執行），`node tests/browser/run.cjs` |
| `scripts/` | `make_bench_stl.py`（產生基準地形 STL）與 `bench_large_stl.py`（大型 STL 效能基準） | `scripts/bench-large-stl.cjs`（`--make` 產生逐位元組相同的 STL） |

檔案保留移出前的原樣。它們以自身位置推算儲存庫根目錄並引用舊的 Python 主機，移到這裡後不能直接執行；需要時請從 git 歷史中原位置的版本取用。

---

Archived Python files that have been replaced. Nothing in CI, `START_UI.cmd`, packaging or the test suites runs or imports them; they are kept unchanged for reference. The Node browser tests in `tests/browser/` and `scripts/bench-large-stl.cjs` replace them.
