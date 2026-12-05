// Notion のタスク DB から「期限切れ」と「期限が近い」タスクを拾い、Discord の Webhook に送る。
// 依存なし（Node.js 20 以上の fetch を使う）。設定はすべて環境変数。README を参照。
//
// ログにはタスク名を出さない（公開リポジトリの Actions ではログを誰でも読めるため）。件数だけ出す。

const env = (name, fallback) => {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
};

const NOTION_TOKEN = env("NOTION_TOKEN");
const DATA_SOURCE_ID = env("NOTION_DATA_SOURCE_ID");
const WEBHOOK = env("DISCORD_WEBHOOK_URL");
const STATUS_PROP = env("STATUS_PROPERTY", "ステータス");
const ACTIVE_STATUSES = env("ACTIVE_STATUSES", "未着手,進行中").split(",").map((s) => s.trim()).filter(Boolean);
const DUE_PROP = env("DUE_PROPERTY", "期限");
const PRIORITY_PROP = env("PRIORITY_PROPERTY", "優先度");
const DAYS_AHEAD = Number(env("DAYS_AHEAD", "7"));
const TIME_ZONE = env("TIME_ZONE", "Asia/Tokyo");
const DRY_RUN = env("DRY_RUN", "") === "1";

const NOTION_VERSION = "2025-09-03";
const MAX_MESSAGES = 5; // 1 回の実行で送る通数の上限（Webhook の 429 を避ける）
const MAX_CHARS = 1900; // Discord の 1 通は 2000 文字まで
const MAX_PAGES = 5000; // Notion から読む件数の上限（超えたら通知に書く）

function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

if (!NOTION_TOKEN) fail("NOTION_TOKEN がない");
if (!DATA_SOURCE_ID) fail("NOTION_DATA_SOURCE_ID がない");
if (!DRY_RUN && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\//.test(WEBHOOK || "")) {
  fail("DISCORD_WEBHOOK_URL がない、または形が違う");
}
if (!Number.isInteger(DAYS_AHEAD) || DAYS_AHEAD < 0 || DAYS_AHEAD > 365) fail("DAYS_AHEAD は 0〜365 の整数");

// 指定のタイムゾーンでの日付（YYYY-MM-DD）
function ymd(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}
function addDays(ymdStr, n) {
  const d = new Date(`${ymdStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function diffDays(a, b) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
}

const today = ymd(new Date());
const until = addDays(today, DAYS_AHEAD);

async function notion(path, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.notion.com/v1${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${NOTION_TOKEN}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    const json = await res.json().catch(() => ({}));
    // message には項目名などが入ることがあるので出さない（公開ログ対策）。status と code だけ
    if (!res.ok) fail(`Notion API ${res.status} ${/^[a-z_]+$/.test(json.code || "") ? json.code : ""}`.trim());
    return json;
  }
  fail("Notion API が混み合っていて取れなかった");
}

async function fetchTasks() {
  const filter = {
    and: [
      { or: ACTIVE_STATUSES.map((s) => ({ property: STATUS_PROP, status: { equals: s } })) },
      // 時刻付きの期限の日付境界がずれても取りこぼさないよう 1 日広く取り、下で絞る
      { property: DUE_PROP, date: { on_or_before: addDays(until, 1) } },
    ],
  };
  const pages = [];
  let cursor;
  do {
    const json = await notion(`/data_sources/${encodeURIComponent(DATA_SOURCE_ID)}/query`, {
      filter,
      sorts: [{ property: DUE_PROP, direction: "ascending" }],
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    pages.push(...json.results);
    cursor = json.has_more ? json.next_cursor : undefined;
  } while (cursor && pages.length < MAX_PAGES);
  return { pages, truncated: Boolean(cursor) };
}

function titleOf(page) {
  const prop = Object.values(page.properties || {}).find((p) => p.type === "title");
  const text = (prop?.title || []).map((t) => t.plain_text).join("").trim();
  return text || "（無題）";
}
function selectOf(page, name) {
  const p = page.properties?.[name];
  if (!p) return "";
  if (p.type === "select") return p.select?.name || "";
  if (p.type === "status") return p.status?.name || "";
  return "";
}
// あるタイムゾーンでの壁時計の時刻（オフセットなし）を、その瞬間の Date にする
function tzOffsetMs(utcMs, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(utcMs))
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}
function wallTimeToDate(wall, timeZone) {
  const guess = Date.parse(`${wall.slice(0, 19)}Z`);
  let ms = guess - tzOffsetMs(guess, timeZone);
  ms = guess - tzOffsetMs(ms, timeZone);
  return new Date(ms);
}
function dueOf(page) {
  const date = page.properties?.[DUE_PROP]?.date;
  const start = date?.start;
  if (!start) return null;
  if (start.length <= 10) return start; // 日付だけ
  // 時刻付き。オフセットが無いときは date.time_zone の時刻として読む（Notion は time_zone を指定するとオフセットを付けない）
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/.test(start);
  const instant = hasOffset ? new Date(start) : wallTimeToDate(start, date.time_zone || TIME_ZONE);
  return ymd(instant);
}

// Discord の書式とメンションを効かせないよう、記号を全角にする
function sanitize(s, max = 120) {
  const map = { "`": "｀", "*": "＊", "_": "＿", "~": "～", "|": "｜", ">": "＞", "#": "＃", "\\": "＼", "[": "［", "]": "］", "(": "（", ")": "）", "<": "＜", "@": "＠" };
  const out = s.replace(/[`*_~|>#\\[\]()<@]/g, (c) => map[c]).replace(/\s+/g, " ");
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

function line(task) {
  const d = diffDays(task.due, today);
  const when = d < 0 ? `${-d}日超過` : d === 0 ? "今日" : d === 1 ? "明日" : `あと${d}日`;
  const pri = task.priority ? ` ・優先度 ${sanitize(task.priority, 10)}` : "";
  const mmdd = `${Number(task.due.slice(5, 7))}/${Number(task.due.slice(8, 10))}`;
  return `- [${sanitize(task.title)}](<${task.url}>) — ${mmdd}（${when}）${pri}`;
}

const PRIORITY_ORDER = { 高: 0, 中: 1, 低: 2 };
function byDueThenPriority(a, b) {
  return a.due.localeCompare(b.due) || (PRIORITY_ORDER[a.priority] ?? 3) - (PRIORITY_ORDER[b.priority] ?? 3);
}

function buildMessages(overdue, upcoming, truncated) {
  const lines = [`📅 **期限のチェック**（${today}）`];
  if (truncated) lines.push(`※ 対象が ${MAX_PAGES} 件を超えたため、一部を読めていません`);
  if (overdue.length) lines.push("", `**⚠️ 期限切れ ${overdue.length}件**`, ...overdue.map(line));
  if (upcoming.length) lines.push("", `**⏳ ${DAYS_AHEAD}日以内 ${upcoming.length}件**`, ...upcoming.map(line));

  const messages = [];
  let cur = "";
  for (const l of lines) {
    if (cur && cur.length + l.length + 1 > MAX_CHARS) {
      messages.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) messages.push(cur);
  if (messages.length > MAX_MESSAGES) {
    const rest = messages.length - (MAX_MESSAGES - 1);
    messages.splice(MAX_MESSAGES - 1, messages.length, `…ほか ${rest} 通分は省略しました。Notion で確認してください。`);
  }
  return messages;
}

async function send(content) {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      });
    } catch {
      // 通信エラー（接続切れ・タイムアウト）は少し待って送り直す
      last = "通信エラー";
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      last = "429";
      await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after || 2) * 1000)));
      continue;
    }
    if (res.status >= 500) {
      last = String(res.status);
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) fail(`Discord への送信に失敗（${res.status}）`);
    return;
  }
  fail(`Discord への送信が失敗のまま（${last}）`);
}

const { pages, truncated } = await fetchTasks();
const tasks = pages
  .map((p) => ({ title: titleOf(p), url: p.url, priority: selectOf(p, PRIORITY_PROP), due: dueOf(p) }))
  .filter((t) => t.due && t.due <= until)
  .sort(byDueThenPriority);
const overdue = tasks.filter((t) => t.due < today);
const upcoming = tasks.filter((t) => t.due >= today);

console.log(`期限切れ ${overdue.length}件・${DAYS_AHEAD}日以内 ${upcoming.length}件（${today}, ${TIME_ZONE}）${truncated ? "・一部未取得" : ""}`);
// 対象がない日も1行送る。届かなければ「動いていない」とすぐ分かるように
const messages =
  !tasks.length && !truncated
    ? [`📅 **期限のチェック**（${today}）\n✅ 期限切れ・${DAYS_AHEAD}日以内のタスクはありません`]
    : buildMessages(overdue, upcoming, truncated);
if (DRY_RUN) {
  // 手元で確かめる用。公開リポジトリの Actions では使わない（ログにタスク名が出る）
  console.log(messages.join("\n\n---\n\n"));
  process.exit(0);
}
for (const m of messages) {
  await send(m);
  await new Promise((r) => setTimeout(r, 500));
}
console.log(`✓ ${messages.length}通 送信`);
