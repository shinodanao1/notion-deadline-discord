# notion-deadline-discord

Notion のタスク DB から「期限切れ」と「期限が近い」タスクを拾い、毎朝 Discord に送る。GitHub Actions の定期実行だけで動き、サーバーは要らない。

```
📅 期限のチェック（2026-12-01）

⚠️ 期限切れ 1件
- 請求書を送る — 11/25（6日超過） ・優先度 高

⏳ 7日以内 2件
- 歯医者の予約 — 12/2（明日） ・優先度 低
- ブログの下書き — 12/8（あと7日）
```

- 対象は、ステータスが「未着手」「進行中」で、期限が今日より前か、今日から 7 日以内のもの
- 期限切れと期限が近いものに分けて、タスク名（Notion へのリンク）・期限・優先度を送る
- 対象がない日は送らない
- 依存パッケージなし（Node.js 20 以上）

## 使い方

---

### ■ 1. Notion の接続を作る

1. Notion の「開発者ツール」→「開発者向けの接続」→「新規コネクト」で、認証方法「API トークン」の接続を作る（<https://www.notion.so/profile/integrations>）
2. 機能は「コンテンツを読み取る」だけにする
3. 表示されたトークンを控える（後で GitHub の Secrets に入れる）
4. タスク DB のページを開き、右上の「…」→「接続」から、作った接続を追加する（読ませたい DB だけでよい）

### ■ 2. データソース ID を調べる

タスク DB を開き、「…」→「データソースを管理」→ データソースの「…」→「データソース ID をコピー」。

### ■ 3. Discord の Webhook を作る

送りたいチャンネルの歯車 →「連携サービス」→「ウェブフック」→「新しいウェブフック」→「URL をコピー」。

### ■ 4. このリポジトリを自分のアカウントに作る

「Use this template」かフォークで作る。フォークでは定期実行が初めは止まっているので、Actions タブで有効にする。

### ■ 5. 秘密を入れる

Settings → Secrets and variables → Actions の「Secrets」に入れる。

| 名前 | 中身 |
| --- | --- |
| `NOTION_TOKEN` | 1 のトークン |
| `NOTION_DATA_SOURCE_ID` | 2 の ID |
| `DISCORD_WEBHOOK_URL` | 3 の URL |

`gh` を使うなら、値を画面に出さずに入れられる。

```bash
gh secret set NOTION_TOKEN
```

### ■ 6. 試しに動かす

Actions タブ →「remind」→「Run workflow」。

## 設定

---

DB の項目名が違うときは、Settings → Secrets and variables → Actions の「Variables」で変える。どれも省略できる。公開リポジトリでは Variables の値は Actions のログに出るので、見せたくない値は同じ名前で「Secrets」に入れる（Secrets が優先）。

| 名前 | 既定 | 意味 |
| --- | --- | --- |
| `STATUS_PROPERTY` | `ステータス` | ステータスの項目名（種類は「ステータス」） |
| `ACTIVE_STATUSES` | `未着手,進行中` | 対象にするステータス（カンマ区切り） |
| `DUE_PROPERTY` | `期限` | 期限の項目名（種類は「日付」） |
| `PRIORITY_PROPERTY` | `優先度` | 優先度の項目名（種類は「セレクト」。無ければ表示しない） |
| `DAYS_AHEAD` | `7` | 何日先までを「期限が近い」とするか |
| `TIME_ZONE` | `Asia/Tokyo` | 「今日」を決めるタイムゾーン |

送る時刻は `.github/workflows/remind.yml` の `cron` で変える（UTC で書く）。既定は日本時間 7:50。GitHub の定期実行は数分〜数十分遅れることがある。

## セキュリティ

---

- トークン・データソース ID・Webhook の URL は GitHub の秘密に入れ、コードには書かない
- Actions のログには件数だけを出し、タスク名は出さない（公開リポジトリではログを誰でも読めるため）。Notion のエラーも本文は出さず、HTTP の番号とエラーの種類だけを出す
- Discord には、メンションが効かないように送る（`allowed_mentions` を空にし、記号を全角にする）

手元で中身を確かめたいときは `DRY_RUN=1` を付けると、送らずに画面に出す。Actions では使わない（ログにタスク名が出る）。

```bash
NOTION_TOKEN=... NOTION_DATA_SOURCE_ID=... DRY_RUN=1 node remind.mjs
```

## 止め方

---

- 一時的に止める: Actions タブ →「remind」→「…」→「Disable workflow」
- やめる: リポジトリを消し、Notion の接続と Discord の Webhook も消す

## ライセンス

---

MIT
