import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const NOTION_VERSION = "2025-09-03";
const MAX_MESSAGES = 5;
const MAX_CHARS = 1900;
const MAX_TASKS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_MS = 240_000;
const MAX_RETRY_MS = 30_000;

function webhookURL(value) {
  const match = /^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+(?:\?[^#\s]+)?$/.exec(value || "");
  if (!match || match[0] !== value) throw new Error("DISCORD_WEBHOOK_URL がない、または形が違う");
  const url = new URL(value);
  const seen = new Set();
  for (const [key, val] of url.searchParams) {
    const valid = (key === "wait" && /^(true|false)$/.test(val)) ||
      (key === "thread_id" && /^[0-9]+$/.test(val));
    if (!valid || seen.has(key)) throw new Error("DISCORD_WEBHOOK_URL のクエリが不正");
    seen.add(key);
  }
  url.searchParams.set("wait", "true");
  return url;
}

function configFrom(env) {
  const token = env.NOTION_TOKEN;
  const dataSourceId = env.NOTION_DATA_SOURCE_ID;
  if (!token?.trim()) throw new Error("NOTION_TOKEN がない");
  if (!dataSourceId?.trim()) throw new Error("NOTION_DATA_SOURCE_ID がない");
  const dryRun = env.DRY_RUN === "1";
  const days = env.DAYS_AHEAD || "7";
  if (!/^[0-9]+$/.test(days) || Number(days) > 365) throw new Error("DAYS_AHEAD は 0〜365 の整数");
  const statuses = (env.ACTIVE_STATUSES || "未着手,進行中").split(",").map((s) => s.trim()).filter(Boolean);
  if (!statuses.length) throw new Error("ACTIVE_STATUSES に対象ステータスがない");
  const timeZone = env.TIME_ZONE || "Asia/Tokyo";
  let dateFormat;
  try {
    dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    throw new Error("TIME_ZONE が不正");
  }
  return {
    token, dataSourceId, dryRun, timeZone, dateFormat, statuses,
    webhook: dryRun ? null : webhookURL(env.DISCORD_WEBHOOK_URL),
    statusProp: env.STATUS_PROPERTY || "ステータス",
    dueProp: env.DUE_PROPERTY || "期限",
    priorityProp: env.PRIORITY_PROPERTY || "優先度",
    daysAhead: Number(days),
  };
}

function addDays(day, count) {
  const date = new Date(day + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

function retryDelay(response, body, attempt) {
  const header = response?.headers.get("Retry-After")?.trim();
  const seconds = header && /^\d+(?:\.\d+)?$/.test(header) ? Number(header) : NaN;
  const httpDate = header && /^[A-Za-z]{3}, /.test(header) ? Date.parse(header) : NaN;
  const headerDelay = Number.isFinite(seconds) ? seconds * 1000 : Math.max(0, httpDate - Date.now());
  const jsonDelay = typeof body?.retry_after === "number" && body.retry_after >= 0 ? body.retry_after * 1000 : NaN;
  const delays = [headerDelay, jsonDelay].filter((delay) => !Number.isNaN(delay));
  return delays.length ? Math.ceil(Math.max(...delays)) : 2000 * (attempt + 1);
}

async function pauseForRetry(delay, context, service) {
  if (delay > MAX_RETRY_MS || delay + REQUEST_TIMEOUT_MS >= context.deadline - performance.now()) {
    throw new Error(service + " の再試行を待機上限により中止");
  }
  await context.wait(delay);
}

async function request(url, headers, body, context) {
  const remaining = Math.floor(context.deadline - performance.now());
  if (remaining <= 0) throw new Error("実行時間の上限に到達");
  let response;
  try {
    response = await context.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
    });
  } catch {
    return {};
  }
  // 応答本文にも同じタイムアウトが適用される。本文や通信例外はログに出さない。
  try {
    return { response, json: await response.json() };
  } catch (error) {
    // 受信済みの不正 JSON は再試行せず、本文の受信失敗だけを区別する。
    return { response, json: null, bodyReadFailed: !(error instanceof SyntaxError) };
  }
}

async function queryNotion(config, body, context) {
  const url = "https://api.notion.com/v1/data_sources/" + encodeURIComponent(config.dataSourceId) + "/query";
  for (let attempt = 0; attempt < 3; attempt++) {
    const { response, json, bodyReadFailed } = await request(url, {
      Authorization: "Bearer " + config.token,
      "Notion-Version": NOTION_VERSION,
    }, body, context);
    if (response?.ok) {
      if (!bodyReadFailed) return json;
    } else if (response && response.status !== 429 && response.status < 500) {
      throw new Error("Notion API " + response.status);
    }
    if (attempt === 2) {
      if (!response || response.ok) throw new Error("Notion API の通信に失敗");
      throw new Error("Notion API " + response.status + "（再試行上限）");
    }
    await pauseForRetry(retryDelay(response, null, attempt), context, "Notion API");
  }
}

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

async function fetchTasks(config, until, context) {
  const filter = {
    and: [
      { or: config.statuses.map((s) => ({ property: config.statusProp, status: { equals: s } })) },
      // UTC の日付が翌日になる期限も読み、通知対象はローカルの暦日で絞る。
      { property: config.dueProp, date: { before: addDays(until, 2) + "T00:00:00Z" } },
    ],
  };
  const tasks = [];
  const cursors = new Set();
  let incomplete = false;
  let cursor;
  do {
    const pageSize = Math.min(100, MAX_TASKS - tasks.length);
    const json = await queryNotion(config, {
      filter,
      sorts: [{ property: config.dueProp, direction: "descending" }],
      page_size: pageSize,
      ...(cursor ? { start_cursor: cursor } : {}),
    }, context);
    if (!Array.isArray(json?.results) || json.results.length > pageSize || typeof json.has_more !== "boolean" ||
        (json.has_more ? typeof json.next_cursor !== "string" || !json.next_cursor.trim() : json.next_cursor !== null)) {
      throw new Error("Notion API のページ応答が不正");
    }
    cursor = json.next_cursor;
    if (cursor && cursors.has(cursor)) throw new Error("Notion API のカーソルが反復");
    cursors.add(cursor);
    incomplete ||= json.request_status?.type === "incomplete";
    for (const page of json.results) tasks.push(readTask(page, config));
  } while (cursor && tasks.length < MAX_TASKS);
  return { tasks, truncated: Boolean(cursor) || incomplete };
}

function tzOffsetMs(utcMs, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const parts = Object.fromEntries(formatter.formatToParts(utcMs).map(({ type, value }) => [type, value]));
  const asUtc = Date.parse(parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":" + parts.minute + ":" + parts.second + "Z");
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

function wallTimeToInstant(wall, timeZone) {
  const guess = Date.parse(wall + "Z");
  const before = tzOffsetMs(guess - 86_400_000, timeZone);
  const after = tzOffsetMs(guess + 86_400_000, timeZone);
  // DST の重複時刻は早い方、欠落時刻は時差の変化分だけ先に寄せる。
  const early = guess - Math.max(before, after);
  return tzOffsetMs(early, timeZone) === Math.max(before, after) ? early : guess - Math.min(before, after);
}

function dueDay(date, { dateFormat, timeZone }) {
  const start = date?.start;
  const invalid = () => new Error("Notion の期限の日付が不正");
  if (typeof start !== "string") throw invalid();
  const day = start.slice(0, 10);
  const parsedDay = new Date(day + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+parsedDay) ||
      parsedDay.toISOString().slice(0, 10) !== day) throw invalid();
  if (start === day) return day;
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(start)) throw invalid();
  try {
    const instant = /(?:Z|[+-]\d{2}:?\d{2})$/.test(start)
      ? Date.parse(start)
      : wallTimeToInstant(start, date.time_zone || timeZone);
    return dateFormat.format(instant);
  } catch {
    throw invalid();
  }
}

function notionPageURL(value) {
  if (typeof value !== "string" || !/^https:\/\/[A-Za-z0-9./_%-]+$/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname;
  const validHost = host === "notion.so" || host.endsWith(".notion.so") ||
    host === "notion.site" || host.endsWith(".notion.site");
  return validHost && /[a-f0-9]{32}$/i.test(url.pathname) ? url.href : null;
}

function readTask(page, config) {
  const props = page?.properties;
  if (page?.object !== "page" || !isRecord(props) || !Object.values(props).every(isRecord)) {
    throw new Error("Notion API のタスク応答が不正");
  }
  const title = Object.values(props).find((p) => p.type === "title")?.title;
  const due = Object.hasOwn(props, config.dueProp) ? props[config.dueProp] : null;
  const priority = Object.hasOwn(props, config.priorityProp) ? props[config.priorityProp] : null;
  const priorityName = priority?.type === "select" || priority?.type === "status"
    ? priority[priority.type]?.name ?? ""
    : "";
  if (!Array.isArray(title) || !title.every((part) => typeof part?.plain_text === "string") ||
      due?.type !== "date" || typeof priorityName !== "string") {
    throw new Error("Notion API のタスク項目が不正");
  }
  return {
    title: title.map((part) => part.plain_text).join("").trim() || "（無題）",
    due: due.date === null ? null : dueDay(due.date, config),
    priority: priorityName,
    url: notionPageURL(page.url),
  };
}

const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });
function sanitize(value, max = 120) {
  const map = { "`": "｀", "*": "＊", "_": "＿", "~": "～", "|": "｜", ">": "＞", "#": "＃", "\\": "＼", "[": "［", "]": "］", "(": "（", ")": "）", "<": "＜", "@": "＠" };
  const text = value.replace(/[`*_~|>#\\[\]()<@]/g, (c) => map[c]).replace(/\s+/g, " ");
  if (text.length <= max) return text;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length >= max) break;
    end = index + segment.length;
  }
  return text.slice(0, end) + "…";
}

function taskLine(task, today) {
  const days = (Date.parse(task.due) - Date.parse(today)) / 86_400_000;
  const when = days < 0 ? (-days) + "日超過" : days === 0 ? "今日" : days === 1 ? "明日" : "あと" + days + "日";
  const priority = task.priority ? " ・優先度 " + sanitize(task.priority, 10) : "";
  const date = Number(task.due.slice(5, 7)) + "/" + Number(task.due.slice(8, 10));
  const title = sanitize(task.title);
  const suffix = " — " + date + "（" + when + "）" + priority;
  const linked = "- [" + title + "](<" + task.url + ">)" + suffix;
  return task.url && linked.length <= MAX_CHARS ? linked : "- " + title + suffix;
}

const priorityOrder = new Map([["高", 0], ["中", 1], ["低", 2]]);
function byDueThenPriority(a, b) {
  return a.due.localeCompare(b.due) || (priorityOrder.get(a.priority) ?? 3) - (priorityOrder.get(b.priority) ?? 3);
}

function buildMessages(tasks, truncated, today, daysAhead) {
  const groups = [
    ["今日", tasks.filter((t) => t.due === today)],
    [daysAhead + "日以内（明日以降）", tasks.filter((t) => t.due > today)],
    ["期限切れ", tasks.filter((t) => t.due < today)],
  ];
  const lines = ["📅 **期限のチェック**（" + today + "）"];
  if (truncated) lines.push("※ Notion の取得上限により、以下の件数には未取得分を含みません");
  lines.push(groups.map(([label, entries]) => label + " " + entries.length + "件").join(" ・ "));
  if (!tasks.length && !truncated) lines.push("✅ 対象タスクはありません");
  for (const [label, entries] of groups) {
    if (entries.length) lines.push("\n**" + label + "**");
    for (const task of entries) lines.push(taskLine(task, today));
  }

  const messages = [];
  let current = "";
  for (const line of lines) {
    if (current.length + line.length + 1 > MAX_CHARS) {
      messages.push(current);
      current = "";
    }
    current = current ? current + "\n" + line : line;
  }
  if (current) messages.push(current);
  if (messages.length > MAX_MESSAGES) {
    const omitted = messages.slice(MAX_MESSAGES - 1).reduce((sum, message) =>
      sum + message.split("\n").filter((line) => line.startsWith("- ")).length, 0);
    messages.splice(MAX_MESSAGES - 1, Infinity, "…ほか " + omitted + " 件は省略しました。Notion で確認してください。");
  }
  return messages;
}

async function send(webhook, content, context) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { response, json } = await request(webhook, {}, { content, allowed_mentions: { parse: [] } }, context);
    if (response?.ok && typeof json?.id === "string" && /^[0-9]+$/.test(json.id)) return;
    if (!response || response.ok || response.status >= 500) {
      throw new Error("Discord の送達を確認できない" + (response ? "（HTTP " + response.status + "）" : ""));
    }
    if (response.status !== 429 || attempt === 2) throw new Error("Discord HTTP " + response.status);
    await pauseForRetry(retryDelay(response, json, attempt), context, "Discord");
  }
}

export async function run({ env = process.env, now = new Date(), fetch = globalThis.fetch, wait = sleep, log = console.log } = {}) {
  const config = configFrom(env);
  const context = { fetch, wait, deadline: performance.now() + RUN_TIMEOUT_MS };
  const today = config.dateFormat.format(now);
  const until = addDays(today, config.daysAhead);
  const { tasks: fetched, truncated } = await fetchTasks(config, until, context);
  const tasks = fetched.filter((task) => task.due && task.due <= until).sort(byDueThenPriority);
  const overdue = tasks.filter((task) => task.due < today).length;
  log("期限切れ " + overdue + "件・" + config.daysAhead + "日以内 " + (tasks.length - overdue) +
    "件（" + today + ", " + config.timeZone + "）" + (truncated ? "・一部未取得" : ""));
  const messages = buildMessages(tasks, truncated, today, config.daysAhead);
  if (config.dryRun) {
    log(messages.join("\n\n---\n\n"));
    return;
  }
  const total = messages.length;
  for (const [index, message] of messages.entries()) {
    try {
      await send(config.webhook, message, context);
    } catch (error) {
      throw new Error("Discord 保存確認 " + index + "/" + total + "通、" + (index + 1) + "通目で停止。 " + error.message);
    }
    log("Discord 保存確認 " + (index + 1) + "/" + total + "通");
    if (index + 1 < total) await wait(500);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await run();
  } catch (error) {
    console.error("✗ " + error.message);
    process.exitCode = 1;
  }
}
