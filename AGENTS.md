# AGENTS.md — notion-deadline-discord

Notion のタスク DB から期限切れ・期限間近のタスクを取得し、GitHub Actions 経由で Discord へ通知する公開リポジトリ（Node ESM `remind.mjs`）。

## 守ること

- 公開リポジトリのため、秘密の値（`NOTION_TOKEN`・`DISCORD_WEBHOOK_URL`・DB ID・個人情報）を書かない・コミットしない
- 外部依存を不要に増やさない（Node 標準機能優先）
- `remind.mjs` を変更したら `node --check remind.mjs` で構文確認してからコミットする
- 仕様・設定手順の詳細は [README.md](README.md) と `docs/` を参照
