# 2026-12-03 夜間第1批：品質流程未知結果重試

## 範圍與保全
僅處理已授權第3項，不接續其他批次。沒有正式Supabase寫入、SQL、migration、權限修改、部署、發布或push，沒有讀出密鑰。
備份：before-change.tar.gz；266個程式／設定檔實際解壓至restore-check並逐檔SHA256驗證。排除node_modules、dist、快取與Git物件；設定及環境原樣封存，不輸出內容。還原檔可能含環境設定，僅供本機保全，不得上傳GitHub。

## Git核對
現有github remote：https://github.com/dl9902999-oss/castingM.git，與指定目標不符，未修改remote、未push。
唯讀ls-remote核對唯一目標https://github.com/dl9902999-oss/DL-CastingM-.git 的main為b96932f5829983f141463d4ff10a4863fbf633e7。
本機HEAD：7b95c426d8889e056cec58b7fe751ee26acd9841。未reset或以遠端舊版覆蓋今天功能。

## 修改前證據
reproduction.txt：原始hook隔離mock，伺服器已提交manufacture但回覆遺失，reload成功後重試及卸載重開後重試都換ID，均產生2張單；8項重現斷言通過。

## 最小業務修正
- reconcile只讀snapshot，不以讀取成功清除未知請求。
- 送RPC前以現有登入user.id隔離、持久保存原command與request_id；保存失敗或紀錄損壞就拒絕送出，沒有假成功或背景同步。
- 同命令重試使用原ID；排序物件鍵以避免相同JSON內容因屬性順序不同而被視為不同命令。不同內容不得冒充重試。
- 重整／卸載重開後讀回原請求；共用狀態列提供明確的待確認提示與原內容重試，使用者不必重建表單。
- 僅在該RPC明確回傳確認後清除；先保存confirmed標記，清理失敗時保留保護。成功後snapshot刷新失敗仍回報操作已完成、清單未更新。
- 未變更角色、頁面授權或伺服器契約；沒有增加套件，ES2020設定未變。

## 驗證
validation.txt：新重試回歸31項斷言、既有verify-quality-workflow、verify-page-auth、原設定tsc、lint、build皆通過。
regression.txt：回覆遺失、reload、卸載重開均保留原ID且只建1張單；異命令／跨帳號拒絕、原內容恢復重試、成功後刷新失敗、儲存失敗／損壞、已確認清理失敗與連點互斥均通過。
保留既有Browserslist與bundle大小警告。mock不代表正式資料庫交易已驗證；沒有登入後的端到端操作測試。可見登入頁渲染檢查通過；未登入，待確認提示與重試互動未經瀏覽器驗證。

## 交付
changes.patch：本批完整差異（包含新增測試腳本）。
changes.json：每個變更檔的SHA256及bytes。
preservation.txt：未變更檔比對與Shipment保全證據。
before-manifest.json：全部備份檔SHA256及bytes。

## 邊界與Codex審核注意
- 本機待確認紀錄依瀏覽器origin及帳號保存；不得清除瀏覽器資料後把原操作當新單重建。不同裝置／跨origin無法共用本機紀錄。
- 此修正不宣稱跨分頁同時首次送出具有分散式互斥；正式跨裝置重複防護仍需伺服器冪等契約與資料約束審核。
- 舊版本已遺失的request_id不能由snapshot可靠重建，需人工核對既有單據；本批不新增歷史資料修復或資料庫操作。
- 目前仍採保守保留策略：任何未取得明確確認的錯誤都不自動丟棄ID；確定拒絕但需改內容的操作需管理員核對，不新增無條件清除按鈕。

本批完成後停止，等待Codex審查；不自主接續或推送。
