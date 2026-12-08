# 品質檢驗／委外流程交接

## 最新部署核對（2026-12-08）

- 正式品質 RPC 原因已確認並修復：兩個部署函式曾讀取不存在的 `employee_memberships.enabled` 欄位。已在 Supabase 對 `read_quality_workflow()` 與 `quality_workflow_command()` 作窄範圍交易式定義替換，使用有效角色及頁面權限判斷；修補後確認兩函式皆沒有 `m.enabled`。未修改員工映射列、權限列或業務資料。
- 已部署 `employee-login` Edge Function，維持員工編號＋密碼登入。此函式以 service-role-only RPC 讀取既有映射，要求有效角色及 `/quality`，並交由 Supabase Auth 驗證密碼；不建立帳號、不改密碼、不回傳 Email。Function 設定的 legacy JWT 驗證已關閉，無效空請求在部署端回 `401` 通用錯誤。限流物件只存 HMAC 雜湊。
- 已用唯讀交易模擬 A001 的 `authenticated` 呼叫 `read_quality_workflow()`，只回傳統計與指定單號布林值，並以 `ROLLBACK` 結束：待檢來源 2 筆，`MB-20261204-A01-00003` 在 `CASTING` 待檢來源內。未讀取其他訂單內容。
- 尚未用真實登入工作階段驗收；沒有輸入或重設密碼。若員工原密碼與映射 Auth 帳號密碼不同，橋接會拒絕登入，不會自動變更密碼。
- 若品質頁仍沿用舊的本機登入狀態，RPC 會安全地拒絕載入清單；頁面現在清楚提示先登出，再用員工編號與原密碼重新登入，若仍失敗才請管理員核對品質權限。這不會降級成公開查詢或本機假資料。
- GitHub main 與本機均為提交 [`03365b97f90517582835b15f6a93eed4151c925f`](https://github.com/dl9902999-oss/DL-CastingM-/commit/03365b97f90517582835b15f6a93eed4151c925f)；此提交包含本次 18 個品質／登入銜接程式檔，沒有納入 `work/` 備份與紀錄。Atoms 專案預覽仍停在 v212，未拉取此提交，因此目前三方尚未一致。
- 本機驗證：品質流程、登入橋接、頁面權限 mock 回歸通過；TypeScript、相關 ESLint 與 Vite production build 通過。Vite 有既有約 3.72 MB 主 chunk 警告。未使用 Atoms 點數，未發布正式網站。實際員工登入仍待使用者以員工編號與原密碼自行驗收。

## 原始核對（部署前；以下狀態以最新部署核對為準）

- 正式 Supabase 的 `employee_memberships` 目前可見欄位為 `auth_user_id`、`employee_id`、`name`、`role`、`permissions`；A001 對照存在且含 `/quality`。資料表啟用 RLS，Table Editor 顯示僅有 `employee_read_own_active_membership` 政策，Data API 為停用。不要在用戶端直接讀取此表，也不要假設有 `enabled` 欄位。
- 當時正式 Edge Functions 清單只有 `ocr-business-card`，沒有 `employee-login`，所以舊員工登入沒有 Supabase Auth 工作階段，雲端待檢清單無法讀取。此阻礙已由上方部署修正處理；真實員工登入尚待使用者自行驗收。
- 已澆注來源讀取 `melt_pourings` 的彙總邏輯仍在品質 RPC 草案與前端；過往隔離回歸驗證 10 件澆注顯示 10 件待檢、已有 4 件已分配時剩 6 件。這不代表本機最新 SQL 已與正式部署版本一致。
- 登入橋接維持員工編號＋密碼畫面，只以現有 `employee_memberships` 五欄位對照；只接受既有 `/quality` 權限；由 Supabase Auth 驗證密碼，向登入者回傳工作階段，不回傳 Email、不改密碼、不建立或啟用映射。後端 RPC 繼續負責每次讀寫的真實權限判斷。
- `supabase_employee_login_bridge.sql` 只包含登入限流表與 service-role 專用 RPC（登入映射查詢及限流），沒有 `users_profile`、`enabled` 或映射變更；由於映射表標示 Data API 停用，函式不直接查表 REST。SQL 尚無獨立 PostgreSQL 測試，Edge Function 尚未做本機 Deno 原生型別檢查；正式部署狀態請以最上方最新核對為準。
- 若該 Supabase Auth 帳號的密碼與員工原密碼不同，這個不重設密碼的橋接會拒絕登入；不會自動同步或覆蓋密碼。此差異尚未在真實帳號上驗證。

## 部署前交付狀態（歷史紀錄）
以下段落保留部署前的核對狀態；最新部署結果請以本文件最上方為準。此前 2026-12-04 記錄曾標示品質流程已部署。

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

## 員工登入與品質權限銜接草案（2026-12-07）

> 下列為已被 2026-12-08 核對否決的舊草案紀錄，不代表目前程式或正式 schema。它依賴空的 `users_profile` 密碼資料與正式表中不存在的 `employee_memberships.enabled`，並會更改 Auth 密碼；不得部署或執行。請以本文件開頭的 2026-12-08 設計為準。

- 登入畫面仍是員工編號＋原密碼。原本帳號管理的「品質檢驗」勾選仍決定頁面入口；雲端 RPC 另外要求已啟用的 Supabase 員工映射，缺少映射時只提供舊登入，不載入或保存品質資料。
- 本機新增 `supabase/functions/employee-login/index.ts` 與 `supabase_employee_login_bridge.sql` 草案：只允許既有員工資料、預先建立且啟用的 `employee_memberships` 對照；首次驗證後把原密碼綁到該既有 Auth 帳號，不建立帳號、不寄信、不返回密碼。未預先授權的員工不會自動取得雲端身分。
- 帳號管理的角色與白名單路徑由資料庫觸發器同步到相同員工的映射。撤除 `/quality` 即撤除雲端 RPC 權限；此同步不會把停用映射重新啟用。密碼改動會要求重新綁定。版本比對避免使用過期帳號資料完成綁定。
- 登入端點需要套用 `supabase/config.toml` 中的 `verify_jwt = false`，因此端點有帳號及來源 IP 雜湊限流，成功登入會清除計數；資料庫綁定函式只給 `service_role`，匿名角色不能呼叫綁定函式。
- **以上只在本機，未推送、未部署、未套用正式 SQL。** Deno 執行環境不在此工作區，Edge Function 尚未做原生 Deno 型別檢查；函式邏輯以 Node mock 測試。PGlite 隔離交易／權限案例通過，不等於 Supabase 正式 schema/RLS 驗收。Vite build 通過，既有主 chunk 約 3.7 MB 警告仍存在。
- 正式環境啟用前必須先稽核並修正 `users_profile.password` 的現有明文儲存／讀取政策，確認正式表欄位與員工 Auth 映射，並在隔離 Supabase 測試完整登入、員工停用、撤權與密碼變更。不可直接把此初始化草案部署到正式資料庫。
