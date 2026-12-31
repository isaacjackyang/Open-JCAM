# P3-4 報價用素材密度

以公斤採購實心方料時，用**含預留量的下料尺寸**估算每件採購重量。銑掉的餘料與鑽孔移除的材料都已付費，計算時要保留這些體積。

```text
每件素材重量 (kg) = 長 (mm) × 寬 (mm) × 高 (mm) × 密度 (g/cm³) ÷ 1,000,000
每件材料費 = 每件素材重量 (kg) × 採購單價 (每 kg)
```

例如 6061-T6 成品外形為 100 × 64 × 12 mm，六面各留 1.5 mm，下料尺寸為 103 × 67 × 15 mm。以 2.70 g/cm³ 估算，每塊約 **0.2795 kg**。已含預留量的下料尺寸可直接代入，避免重複加料。若供應商按整塊計費、含鋸切費或有最低收費，請以實際採購條件核算。

## 適用範圍

- [密度表](../data/factory-densities.json) 在本機對照[材料庫](../data/materials.json)的完整牌號，含熱處理狀態。首版收錄 77 個牌號中的 46 個，沒有預設採購價格。
- 資料為一般室溫的估算值。當資料來源只列合金牌號時，同一合金的各狀態使用該牌號的名目密度。若來源分列狀態，則各自採用，例如 17-4 PH H900 與 H1150。
- 查無密度時，應以供應商資料或實際每件料價核算。木材的含水率、複材的纖維比例與鑄件的中空結構都會影響重量。鑄件或異形素材宜採實秤重量或每件採購價，外接方盒體積容易高估用料。

## 資料來源

表中數值均為 g/cm³。來源若以 kg/m³ 表示，數值除以 1,000。MISUMI 的比重按水密度約 1 g/cm³ 換算。

| 材料 | 牌號及採用值 | 參考資料 |
| --- | --- | --- |
| 鋁合金 | 1050 為 2.705，1100 為 2.71，2017 為 2.79，2024 為 2.78，5052 為 2.68，5083 為 2.66，6061、6063、6082 為 2.70，7075 為 2.81 | [Aluminum Association，Teal Sheets，Calculated Nominal Densities](https://www.aluminum.org/sites/default/files/2025-10/Teal%20Sheets%202025.pdf#page=25) |
| 碳鋼、合金鋼、工具鋼 | A36、4130、4140、4340、P20 為 7.85，1018、1020、1045 為 7.87，H13 為 7.8，D2 為 7.695 | [AmesWeb，Density of Steel](https://amesweb.info/Materials/Density_of_Steel.aspx) |
| 日規鋼材 | SS400、S45C 為 7.87，SCM440 為 7.85，SKD11 為 7.8 | [MISUMI meviy，材質の特性](https://jp.meviy.misumi-ec.com/help/ja/wp-content/uploads/2022/11/meviy_manual_tup.pdf#page=22) |
| 不鏽鋼 | 303 為 7.9，410、420、430 為 7.7 | Atlas Steels [303](https://atlassteels.com.au/wp-content/uploads/2021/06/Stainless-Steel-303-303Se-Grade-Data-Sheet-23-04-21.pdf#page=2)、[410](https://atlassteels.com.au/wp-content/uploads/2021/06/Stainless-Steel-410-Grade-Data-Sheet-28-04-21.pdf#page=2)、[420](https://atlassteels.com.au/wp-content/uploads/2021/06/Stainless-Steel-420-Grade-Data-Sheet-28-04-21.pdf#page=3)、[430](https://atlassteels.com.au/wp-content/uploads/2021/06/Stainless-Steel-430-430F-Grade-Data-Sheet-27-04-21.pdf#page=2) |
| 不鏽鋼 | 304、304L 為 7.9，316、316L 為 8.0，雙相 2205 為 7.8 | Outokumpu [Core](https://www.outokumpu.com/en/products/product-ranges/-/media/files/products/core/outokumpu-core-range-datasheet.pdf?modified=20251117111909&revision=025e9931-a1d5-4c8f-8ff5-f881d38916da#page=10)、[Supra](https://www.outokumpu.com/-/media/files/products/supra/outokumpu-supra-range-datasheet.pdf?modified=20251117111951&revision=7a909396-d1f3-4d36-9c1c-99606be41fd2#page=8)、[Forta](https://www.outokumpu.com/de-de/industries/-/media/files/products/forta/outokumpu-forta-range-datasheet.pdf#page=12) |
| 析出硬化不鏽鋼 | 17-4 PH H1150 為 7.82，H900 為 7.8 | [Carpenter，Custom 630](https://www.carpentertechnology.com/hubfs/7407324/Material%20Saftey%20Data%20Sheets/Custom%20630%20%2817-4%20PH%29.pdf#page=3) |
| 鈦、鈦合金 | Grade 2 為 4.51，Grade 5、23 為 4.43，Grade 9 為 4.48 | TIMETAL [50A](https://www.timet.com/documents/datasheets/cp-grades/timetal-50a.pdf#page=1)、[6-4](https://www.timet.com/assets/local/documents/technicalmanuals/TIMETAL_6-4_Properties.pdf#page=5)、[3-2.5](https://www.timet.com/documents/datasheets/alpha-and-beta-alloys/timetal-3-2.5.pdf#page=1)，[AZoM，Grade 23](https://www.azom.com/article.aspx?ArticleID=9365) |
| 未填充聚甲醛 | POM-C 為 1.41，POM-H 為 1.43 | Ensinger [TECAFORM AH](https://www.ensingerplastics.com/en/shapes/acetal-tecaform-ah-natural)、[TECAFORM AD](https://www.ensingerplastics.com/en-gb/shapes/acetal-tecaform-ad-natural-) |

擴充時，請核對供應商技術資料與完整牌號，新增密度值與來源，並執行 `node --test tests/factory-densities.test.cjs`。
