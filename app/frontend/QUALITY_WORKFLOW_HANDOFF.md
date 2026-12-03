# 品質檢驗／委外流程交接

## 2026-12-03 Codex 本機修正（最新狀態）
- 本輪由 Codex 修復與驗證，未使用 Atoms 點數。GitHub／Atoms 的實際同步狀態另記於本機 work/night-20261203-progress.md；本文件不代表部署完成。
- 明確拒絕改以資料庫子交易回滾並保存拒絕收據；只有匹配 request_id 的拒絕收據才可解除前端 pending。網路錯誤、舊伺服器錯誤、清理失敗仍保留原請求，不誤判成功。
- 造模新增／修改及工單縮量／刪品項增加委外製造合計檢查；SQL 草案增加鎖定父工單及雙向約束觸發器。加工／熱處理不重複扣除製造安排量。雲端委外量讀取失敗時禁止新數量變更；確認舊環境沒有委外表時相容原功能。
- 入庫新增來源工單／品項、品質工作、品名、材質及單重快照；前端及雲端映射保留資料，無批次委外可編輯庫位與數量，不虛構或改綁造模批次。舊無來源資料仍顯示未知，不猜測重量。
- 實際 PostgreSQL 測試另找出 release 的變數引用錯誤，已改為無歧義變數，入庫、直接出貨與委外加工均完成交易驗證。
- 獨立驗證：原 tsc 與 lint 通過；重試38項、分次澆注39項、相容性與資料服務入口31項、PGlite PostgreSQL實際交易35項、既有品質流程回歸通過。PGlite使用既有schema_v2表及work_order_items觸發器，原樣執行本SQL草案；不是正式schema、RLS角色或多連線並發驗收。
- 原Vite build仍因祖先目錄 Access denied 無法載入設定，不宣稱完整建置通過。未修改正式Supabase或發布網站。下面舊版Atoms驗證紀錄僅為歷史。
- 此SQL仍是初始化草案，不能直接對既有環境重跑。正式使用前須審核升級步驟、來源資料與角色完整可見性，確保數量合計不受RLS隱藏列影響。

## 交付狀態
前端與待審核 SQL 已完成程式接線；**尚未啟用正式業務流程**。僅執行本機隔離測試SQL，沒有執行正式資料庫 SQL、migration、授權、部署。

未取得資料庫變更授權，因此沒有自動新增 RLS 政策或給予存取權限。新的流程在缺少 RPC／權限時會提示尚未啟用，並停用提交；不使用假資料、不降級為本機成功或背景同步。

## 功能與契約
- 品質檢驗預設顯示「待檢驗／檢驗中／檢驗完成（待核可）／已核可」四份清單。
- 已澆注來源為已保存的 melt_pourings，依造模批次彙總選取數量；不要求逐件澆注重量大於零。
- 待檢驗分為「已澆注」與「委外回廠」，清楚分開顯示來源。
- 開始檢驗建立 IN_PROGRESS 工作；save_draft 保存照片、檢驗員、合格數、量測項目／標準值／備註等，不要求檢驗員已填完、不計算最終結果、不建立檢驗明細。儲存成功關閉表單，重新開啟回填草稿；完成前仍留在「檢驗中」。
- complete 才建立 quality_inspections 明細並移入 COMPLETED「檢驗完成（待核可）」。沿用既有合格／條件放行／不合格計算規則。
- approve 是獨立命令，只將合格／條件放行且有合格數量的工作移入 APPROVED「已核可」，記錄 approved_at，不建立任何去向單據。
- 「已核可」清單同時包含 APPROVED（待選去向）與 RELEASED（已處置）。只有 APPROVED 可以 release，整筆合格數量選擇委外加工／熱處理、入庫或直接出貨；取消去向選擇不影響已核可狀態，已處置不提供重複產單按鈕。
- read_quality_workflow 必須回傳 contract_version=3；缺少或舊版本會阻擋操作。待檢來源 quantity 已是剩餘量，另含 total_quantity、allocated_quantity、blocked_reason；start 攜帶 expected_allocated_quantity 與 expected_quantity，鎖內重算後比對，防止舊畫面消耗新澆注數量。
- 委外製造直接選取工單品項，無需造模批次；目前回廠採整筆登記。所有委外回廠都需再次進入待檢驗。
- 舊檢驗紀錄保留；歷史來源分配量明確時扣除，不明時阻擋該批並提示核對。新流程明細使用 QWF- 前綴並禁止透過舊入口編輯／刪除／重複放行。
- 新頁面路由 /outsourcing，導覽位於品質檢驗後。明確設定頁面權限的既有帳號不自動擴權；由管理員依既有權限流程配置。

## 資料庫審核門檻
待審核檔：supabase_quality_workflow.sql；不得直接套用正式環境。此為未部署的初始化草案，不是對既有表可重跑的升級檔；如果審核環境已裝舊版，須另行規劃保留資料的 ALTER／函式替換與舊 RELEASED 資料相容處理。

新增欄位 draft（JSONB）、draft_updated_at、approved_at 及 APPROVED 狀態；草稿使用既有壓縮照片 data URL，沒有新增檔案上傳服務或本機成功降級。現階段不含多人同時編輯草稿的版本衝突合併，後保存的草稿覆蓋前稿；狀態鎖可拒絕已完成後的草稿寫入。

1. 先對照實際 schema，包括 quality_inspections 的 type 約束名稱、melt_pourings.batch_id 類型、工單品項及既有觸發器。
2. SQL 新增 quality_workflow_jobs、outsource_orders、quality_workflow_requests；函式均 SECURITY INVOKER，新表開啟 RLS 並預設撤銷客戶端權限。需要審核者按真實登入架構補齊 GRANT/RLS；本專案現有前端登入不能代替資料庫授權。
3. 在隔離 PostgreSQL/Supabase 執行交易、回滾、重試、並行及權限測試。本輪環境沒有 PostgreSQL 執行器，SQL只有靜態契約檢查，**不是已通過資料庫執行測試的 migration**。
4. 確認舊路徑對新流程資料的寫入與核可限制，尤其 legacy 整表同步、檢驗明細修改、核可產單和跨裝置狀態競態；不得以頁面按鈕停用取代資料庫約束。
5. 委外製造建立時檢查既有造模與委外總量。仍須審核後續從舊造模入口新增／修改，以及工單減量／刪品項的雙向約束，避免不同入口重新占用同一數量。
6. 沒有造模批次的委外製造成品可產生 batch_id 為 null 的入庫紀錄；既有入庫頁會顯示來源單號，但舊入庫編輯表單要求造模批次。此相容限制須於上線審核確認，不應偽造造模批次。
7. 分次澆注以累計澆注減所有階段 CASTING job.quantity 及已審核歷史來源分配量計算，可同批多次開檢。關聯 job 的 inspection 不再次扣量；OUTSOURCE 保留部分唯一索引、整單一次。未關聯 job 的歷史檢驗新增 quality_source_allocated_quantity，預設 NULL 代表未知並明確阻擋該批；不得用 inspected_quantity、pass_quantity 或抽檢數猜測來源消耗量。審核者確認不重疊後才可另行設定，重檢已涵蓋量可明確記0；本批不回填、不授權、不執行SQL。已有舊表的環境須另行審核移除全來源唯一約束及建立部分索引的升級步驟，此初始化草案不可直接重跑。
8. read_quality_workflow 採整份快照，尚未做大量正式資料性能測試；本輪沒有變更既有 realtime 訂閱，可透過重新讀取取得最新狀態。

## 驗證結果
- 夜間第2批：39項分次澆注回歸、第1批31項重試回歸、既有品質／權限回歸、原設定tsc/lint/build通過；來源CTE經最小語法轉換在SQLite記憶體執行，交易僅序列化mock與靜態檢查，不等於PostgreSQL執行驗證。備份與證據：/workspace/backups/night-20261203/batch2/。
- 以下為先前四階段版本驗證紀錄：
- 本輪 node scripts/verify-quality-workflow.mjs 通過：七類服務命令、版本阻擋、四清單歸類、原始表單草稿保存／續編／照片量測保留／失敗保留輸入／完成判定、核可及三去向分離、hook同ID重試／連點保護、頁面權限；SQL僅靜態檢查。
- 本輪 npx tsc -p tsconfig.app.json --noEmit、pnpm run lint、pnpm run build 通過；測試容器重複宣告問題已修正後重新執行。
- 既有 Browserslist 過期與 bundle 大小警告不屬本輪改動。
- 不登入、不操作正式資料；資料庫交易與登入後完整流程尚未驗證。

## 備份
本輪：/workspace/backups/quality-four-stages-20261202T035327Z/before-change.tar.gz，7檔逐檔SHA256讀回一致。

前輪：/workspace/backups/quality-outsourcing-20261202T032324Z/before-change.tar.gz
206檔逐檔讀回驗證通過；原出貨頁刷新失敗修正與既有鎖檔／圖片保留。
