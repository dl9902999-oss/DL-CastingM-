# 夜間第2批：同批分次澆注待檢遺漏

## 範圍與保全
只修第1項，不接續其他批次。備份位置：/workspace/backups/night-20261203/batch2/before-change.tar.gz。
218個app程式／設定檔已實際解壓至restore-check並逐檔SHA256比對；排除node_modules、dist、快取。環境原樣封存、不輸出密鑰，備份不得推入Git。沒有操作正式DB、SQL/migration、權限、部署、發布、remote或push。

## 修改與契約
- CASTING剩餘待檢量＝melt_pourings累計quantity－所有階段CASTING job.quantity－未關聯job且已審核的歷史來源分配量。
- 舊job不需新欄位即可按原quantity扣量；不能按合格數扣量，不因完成或出貨而釋放。
- 移除全來源唯一約束；OUTSOURCE保留部分唯一索引與整張回廠單一次開檢。
- 來源回應新增total_quantity、allocated_quantity、blocked_reason，quantity代表剩餘；TS分離待檢來源與job型別。前端不再按CASTING來源ID去重，不二次扣量。
- start沿用原advisory transaction lock及request帳本，鎖內重算來源，比對expected_allocated_quantity與expected_quantity，拒絕過期畫面／第二個並發start；同request_id先回原結果，不再消耗新澆注。
- contract_version=3阻擋舊RPC契約；第1批持久請求IDhook與Shipment未改，直接出貨規則未改。

## 歷史資料策略
quality_inspections新增quality_source_allocated_quantity（可為0以上整數，預設NULL）。未關聯job且非OUTSOURCE的歷史紀錄，只能使用經審核的來源消耗量，不能把抽檢數／合格數猜成分配量；任何NULL使該來源明確阻擋。已關聯job的檢驗明細不重複扣量；已確認純重檢可由審核者另行記0。
本批不回填任何歷史數據、不新增管理頁或授權。舊表若已存在，須由Codex另審保留資料的ALTER、唯一約束移除、部分索引與函式替換；本檔仍是未部署初始化草案，不是可重跑migration。

## 測試證據
reproduction.txt：修改前原始TS被執行，5件開檢完成後累計澆10件，清單仍0筆；SQL全來源唯一約束及start已存在拒絕經靜態確認。
regression.txt：39項斷言通過，涵蓋5+5、零剩餘、同ID重試、不同ID重複、並發、過期畫面、舊job、歷史明確量、不明legacy阻擋、明細不双扣、OUTSOURCE整單一次。
來源CTE直接擷取交付SQL，仅轉換public限定名／型別轉換及最終JSON聚合，在SQLite記憶體執行；交易是序列化mock＋鎖／冪等靜態檢查，不是PostgreSQL執行證明。
validation.txt：上述39項、既有品質回歸、第1批31項重試回歸、角色權限回歸、原ES2020 tsc、lint、build皆通過。保留既有Browserslist與bundle大小警告。可見登入頁渲染正常；未登入，來源列表、分配阻擋提示及5+5操作未經瀏覽器驗證。

## 限制與審核門檻
- 正式流程仍未啟用，無PostgreSQL執行器，需隔離PostgreSQL驗證交易隔離、權限、回滾及真正並發。
- advisory lock僅約束本RPC。其他澆注刪改、job刪改、歷史分配回填及舊同步入口未在本批擴改，上線審核須協調相同鎖／資料約束；分配超過已澆數會明確阻擋，不自動回收。
- 既有SECURITY INVOKER需由審核者確保能讀到完整分配資料，不可讓RLS隱藏部分jobs／歷史紀錄後誤算剩餘。
- 已保存的舊start請求若伺服器已確認，帳本可回原結果；未提交且缺少新expected欄位則拒絕，不自動换ID。第1批保守未確認策略原樣保留；需人工核對的請求不新增清除捷徑。
- 兩個新增隔離測試腳本的修改前模式依賴本次備份；測試輸出保存在本批目錄。第1批回歸腳本保留原樣，其既有輸出路徑仍為第1批目錄，本輪完整輸出另外收錄本批validation.txt。

## 交付
changes.patch完整差異；changes.json列全部變更檔SHA256／bytes；before-manifest.json列備份檔；preservation.txt記錄第1批hook、Shipment與未改檔保全。
本批交付後停止，不自主下一批、不推送。
