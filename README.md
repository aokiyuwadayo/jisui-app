# jisui-app

自炊専念アプリ。食材と消費期限を管理し、手持ちの食材からおすすめの料理を提案する。

## 構成

| パス | 内容 |
|---|---|
| `apps/web` | Next.js（スマホ優先の Web / PWA） |
| `apps/native` | Expo（iOS / Android アプリ） |
| `packages/backend` | Convex（DB・認証・API） |
| `packages/core` | Web / Mobile 共通の純粋ロジック（期限判定など） |

## 開発

```bash
pnpm install
pnpm --filter @jisui/backend dev   # Convex（初回はログインとプロジェクト作成）
pnpm --filter @jisui/web dev       # http://localhost:3000
```

`apps/web/.env.local` に `NEXT_PUBLIC_CONVEX_URL` を書く（`.env.example` 参照）。

### ネイティブアプリ

```bash
pnpm --filter @jisui/native dev    # Expo（QR コードを Expo Go で読む）
```

`apps/native/.env.local` に `EXPO_PUBLIC_CONVEX_URL` と `EXPO_PUBLIC_APP_URL`（Web 版の URL）を書く。
Google ログインは Web 版の `/native-callback` を経由してアプリ（`jisui://auth`）に戻る。
Convex Auth がまだアプリ独自の戻り先に対応していないための中継で、Web 版が公開されている必要がある。

## 本番環境

| 役割 | 置き場所 | 出し方 |
|---|---|---|
| Web 版 | Vercel（Root Directory `apps/web`、環境変数 `NEXT_PUBLIC_CONVEX_URL`） | main にマージすると自動で公開 |
| バックエンド | Convex の production | 下のとおりデプロイキーで手元から |

Convex はデプロイキーで操作し、`npx convex login` は使わない（パソコン全体のログインを切り替えないため）。
キーはリポジトリの外（例: `~/.config/jisui/convex-deploy-key`、権限 600）に置く。

```bash
cd packages/backend
export CONVEX_DEPLOY_KEY="$(cat ~/.config/jisui/convex-deploy-key)"
npx convex deploy
```

## 認証のセットアップ（Google ログイン）

1. Google Cloud で OAuth クライアント（ウェブアプリケーション）を作る
   - 承認済みリダイレクト URI: `<CONVEX_SITE_URL>/oauth/google/callback`
2. Convex に環境変数を設定する

```bash
cd packages/backend
npx convex env set AUTH_GOOGLE_CLIENT_ID <クライアントID>
npx convex env set AUTH_GOOGLE_CLIENT_SECRET <クライアントシークレット>
npx convex env set ALLOWED_EMAILS <ログインを許可するメール（カンマ区切り）>
npx convex env set ALLOWED_REDIRECT_ORIGINS <本番URL>   # 開発用の環境では http://localhost:3000
npx convex env set APP_URL <本番URL>                    # OAuth の同意画面の場所（未設定なら OAuth は止まる）
```

`ALLOWED_EMAILS` にないアカウントはログインできない。外すと、ログイン済みのセッション・トークン・OAuth の接続もその場で使えなくなる。

## AI 提案

「提案」画面の AI 提案は Claude API を使う。個人の Anthropic アカウントで API キーを作り、Convex に設定する。
「冷蔵庫 → レシートで追加」の読み取りも同じキーを使う。
未設定でもレシピブックからの提案と手入力は使える。

```bash
npx convex env set ANTHROPIC_API_KEY <APIキー>
```

## BigQuery への日次バッチ

毎日 日本時間4時に、操作ログ（`events`）と在庫の写し（`inventory_snapshots`）を BigQuery に書き出す。
データセットとテーブルは初回に自動で作る。未設定なら何もしない。

1. 個人の Google Cloud でサービスアカウントを作り、「BigQuery データ編集者」と「BigQuery ジョブユーザー」を付ける
2. JSON の鍵を作り、Convex に設定する

```bash
npx convex env set GCP_SERVICE_ACCOUNT_JSON "$(cat key.json)"
# 任意（既定: jisui / asia-northeast1 / 鍵のプロジェクト）
npx convex env set BIGQUERY_DATASET jisui
npx convex env set BIGQUERY_LOCATION asia-northeast1
# すぐに試す
npx convex run bigquery:run
```

初回の書き出しでデータセットができたら、サービスアカウントの権限はプロジェクト全体から外し、データセット `jisui` だけの「BigQuery データ編集者」と、プロジェクトの「BigQuery ジョブユーザー」に絞る。

## セキュリティ

- 外部連携の入口（MCP・REST・OAuth）には回数制限と本文サイズの上限がある
- レシピ URL の読み込みは https・標準ポートのみ。内部向けの IP・ホスト名には接続しない（接続時に名前解決した IP も確認）
- AI（提案・レシート）は1人1日40回まで。Anthropic 側でも月の利用上限を設定しておく
- Web 版は CSP などのセキュリティヘッダーを返し、他サイトへの埋め込みを禁止
- main ブランチは保護（CI 必須・force push 禁止）。Action はコミットで固定し、Dependabot で更新

## 外部連携（Muse・Claude・ChatGPT）

アプリの「設定 → 外部連携」でトークンを発行し、表示される URL と一緒に連携先へ登録する。
トークンは発行時に一度だけ表示される。漏れたら同じ画面で削除する。

| 連携先 | 登録するもの |
| --- | --- |
| OAuth 対応の MCP クライアント（claude.ai のカスタムコネクタ・ChatGPT のコネクタなど） | MCP の URL だけ。ブラウザで jisui の同意画面が開くので「許可する」 |
| ヘッダーを設定できる MCP クライアント（Claude Code など） | MCP の URL と `Authorization: Bearer <トークン>` ヘッダー |
| ChatGPT の GPT Actions | OpenAPI の URL を読み込み、認証は「API キー / Bearer」でトークン |
| HTTP で呼べるもの（Muse の自作ツールなど） | `POST <REST API の URL>/<ツール名>` に JSON。一覧は `GET /api/v1/tools` |

```bash
# 例: Claude Code
claude mcp add --transport http jisui https://<deployment>.convex.site/mcp \
  --header "Authorization: Bearer <トークン>"
```

OAuth の同意画面はアプリ側にあるので、Convex に アプリの URL を設定しておく（未設定なら `ALLOWED_REDIRECT_ORIGINS` の先頭）。

```bash
npx convex env set APP_URL https://<アプリのURL>
```

トークンは「見るだけ / 見る・変更する」と有効期限（30日・90日・1年・無期限）を選べる。必要な権限だけにする。

OAuth の戻り先は claude.ai・ChatGPT・自分のパソコン（localhost）だけを認める。
ほかの連携先（Muse など）を足すときは、その戻り先 URL を明示的に追加する（登録を拒否したときは Convex のログに戻り先が出る）。

```bash
npx convex env set OAUTH_EXTRA_REDIRECT_URIS 'https://example.com/oauth/callback'
```

使えるツール: 在庫を見る・追加・量や期限を変える・外す、レシピを見る・URL から保存・保存、今日の料理の提案。

## チェック

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
```
