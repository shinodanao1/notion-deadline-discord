import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./remind.mjs";

const webhook = "https://discord.com/api/webhooks/1/test-fixture";
const env = { NOTION_TOKEN: "fixture", NOTION_DATA_SOURCE_ID: "fixture", DISCORD_WEBHOOK_URL: webhook };
const now = new Date("2026-12-06T15:00:00Z");
const pagePath = "f".repeat(32);
const link = "https://www.notion.so/" + pagePath;

function task(title, start, { url = link, zone = null, end = null } = {}) {
  return {
    object: "page", url,
    properties: {
      title: { type: "title", title: [{ plain_text: title }] },
      期限: { type: "date", date: { start, end, time_zone: zone } },
    },
  };
}

function list(results, cursor = null, extras = {}) {
  return Response.json({ results, has_more: cursor !== null, next_cursor: cursor, ...extras });
}

function harness(responses, options = {}) {
  const calls = [];
  const waits = [];
  const logs = [];
  const execute = () => run({
    now, env,
    ...options,
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), body: JSON.parse(init.body), init });
      assert.ok(responses.length, "unexpected request");
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return typeof response === "function" ? response(calls.at(-1)) : response;
    },
    wait: async (ms) => waits.push(ms),
    log: (line) => logs.push(line),
  });
  return { execute, calls, waits, logs };
}

test("JST の日付変更と終端日、日付のみ、期間の開始日を扱う", async () => {
  const results = [
    task("前日", "2026-12-06T14:59:59Z"),
    task("当日", "2026-12-06T15:00:00Z"),
    task("期間", "2026-12-07", { end: "2026-12-30" }),
    task("終端", "2026-12-14T14:59:59Z"),
    task("対象外", "2026-12-14T15:00:00Z"),
  ];
  const { execute, logs, calls } = harness([list(results)], { env: { ...env, DRY_RUN: "1" } });
  await execute();
  assert.match(logs[0], /期限切れ 1件・7日以内 3件（2026-12-07, Asia\/Tokyo）/);
  assert.match(logs[1], /\[当日\].*（今日）/);
  assert.match(logs[1], /\[期間\].*（今日）/);
  assert.match(logs[1], /\[終端\].*（あと7日）/);
  assert.doesNotMatch(logs[1], /対象外/);
  assert.equal(calls[0].body.filter.and[1].date.before, "2026-12-16T00:00:00Z");
  assert.equal(calls.length, 1);
});

test("DST の重複時刻は早い方、欠落時刻は先に寄せる", async () => {
  const { execute, logs } = harness([list([
    task("重複", "2026-11-01T01:30", { zone: "America/New_York" }),
  ])], {
    env: { ...env, TIME_ZONE: "America/Edmonton", DRY_RUN: "1" },
    now: new Date("2026-11-01T06:00:00Z"),
  });
  await execute();
  assert.match(logs[1], /\[重複\].*10\/31/);
  const gap = harness([list([
    task("欠落", "2026-03-08T02:30", { zone: "America/New_York" }),
  ])], {
    env: { ...env, TIME_ZONE: "America/Phoenix", DRY_RUN: "1" },
    now: new Date("2026-03-08T07:00:00Z"),
  });
  await gap.execute();
  assert.match(gap.logs[1], /\[欠落\].*3\/8（今日）/);
});

test("カーソルをたどり、集計を完了してから通知する", async () => {
  const { execute, calls } = harness([
    list(Array.from({ length: 100 }, () => task("古い", "2026-12-06")), "next"),
    list([task("新しい", "2026-12-07")]),
    ...Array.from({ length: 5 }, () => Response.json({ id: "1" })),
  ]);
  await execute();
  assert.equal(calls[0].body.page_size, 100);
  assert.equal(calls[0].body.start_cursor, undefined);
  assert.equal(calls[1].body.start_cursor, "next");
  assert.equal(calls[1].body.sorts[0].direction, "descending");
  assert.match(calls[2].body.content, /今日 1件 .* 期限切れ 100件/);
});

test("取得上限直前のリクエストを縮め、上限で打ち切る", async () => {
  const item = task("古い", "2026-12-06");
  const responses = [list([item], "start")];
  for (let index = 0; index < 49; index++) responses.push(list(Array(100).fill(item), "cursor-" + index));
  responses.push(list(Array(99).fill(item), "more"));
  const { execute, calls, logs } = harness(responses, { env: { ...env, DRY_RUN: "1" } });
  await execute();
  assert.equal(calls.length, 51);
  assert.equal(calls.at(-1).body.page_size, 99);
  assert.match(logs[0], /期限切れ 5000件.*一部未取得/);
});

test("Notion が不完全と示した結果を通知に記す", async () => {
  const { execute, calls } = harness([
    list([], null, { request_status: { type: "incomplete" } }),
    Response.json({ id: "1" }),
  ]);
  await execute();
  assert.match(calls[1].body.content, /未取得分/);
  assert.doesNotMatch(calls[1].body.content, /対象タスクはありません/);
});

test("カーソル反復と継続フラグの不整合を拒否する", async () => {
  const repeated = harness([list([], "repeat"), list([], "repeat")]);
  await assert.rejects(repeated.execute, /カーソルが反復/);
  const inconsistent = harness([list([], null, { has_more: true })]);
  await assert.rejects(inconsistent.execute, /ページ応答が不正/);
  assert.equal(repeated.calls.length, 2);
  assert.equal(inconsistent.calls.length, 1);
});

test("Notion の壊れた JSON、項目、存在しない日付を拒否する", async () => {
  for (const [response, error] of [
    [new Response("invalid JSON"), /ページ応答が不正/],
    [list([{ object: "page", properties: {} }]), /タスク項目が不正/],
    [list([task("不正", "2026-02-30")]), /期限の日付が不正/],
  ]) {
    const { execute, calls } = harness([response]);
    await assert.rejects(execute, error);
    assert.equal(calls.length, 1);
  }
});

function interruptedBody(status = 200) {
  return new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError("connection reset")); },
  }), { status });
}

test("Notion の 200 応答の本文が途切れたら同じページだけ再取得し、Discord には一度送る", async () => {
  const { execute, calls, waits } = harness([
    list([task("前半", "2026-12-07")], "next"),
    interruptedBody(),
    list([task("後半", "2026-12-07")]),
    Response.json({ id: "1" }),
  ]);
  await execute();
  assert.deepEqual(waits, [2000]);
  assert.equal(calls.length, 4);
  assert.equal(calls[1].body.start_cursor, "next");
  assert.deepEqual(calls[2].body, calls[1].body);
  assert.match(calls[3].body.content, /今日 2件/);
});

test("Notion の本文受信失敗でも上限と HTTP エラーの扱いを守る", async () => {
  const exhausted = harness(Array.from({ length: 3 }, () => interruptedBody()));
  await assert.rejects(exhausted.execute, /Notion API の通信に失敗/);
  assert.equal(exhausted.calls.length, 3);
  assert.deepEqual(exhausted.waits, [2000, 4000]);
  const unauthorized = harness([interruptedBody(401)]);
  await assert.rejects(unauthorized.execute, /Notion API 401/);
  assert.equal(unauthorized.calls.length, 1);
});

test("Notion は通信障害と 429 を再試行し Retry-After を守る", async () => {
  const { execute, calls, waits } = harness([
    new Error("network fixture"),
    new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    list([]),
    Response.json({ id: "1" }),
  ]);
  await execute();
  assert.deepEqual(waits, [2000, 30000]);
  assert.ok(calls.every(({ init }) => init.signal instanceof AbortSignal && init.redirect === "error"));
  assert.match(calls[3].body.content, /対象タスクはありません/);
});

test("再試行上限の後は待機せず、長すぎる Retry-After は待機前に中止する", async () => {
  const exhausted = harness(Array.from({ length: 3 }, () => new Response(null, { status: 503 })));
  await assert.rejects(exhausted.execute, /503（再試行上限）/);
  assert.deepEqual(exhausted.waits, [2000, 4000]);
  const long = harness([new Response(null, { status: 429, headers: { "Retry-After": "31" } })]);
  await assert.rejects(long.execute, /待機上限/);
  assert.deepEqual(long.waits, []);
});

test("Discord は wait=true とメンション無効化を付け、429 では長い方の待機時間を採用する", async () => {
  const { execute, calls, waits, logs } = harness([
    list([task("@everyone @here <@&123>", "2026-12-07")]),
    Response.json({ retry_after: 0.125 }, { status: 429, headers: { "Retry-After": "0.25" } }),
    Response.json({ id: "1" }),
  ], { env: { ...env, DISCORD_WEBHOOK_URL: webhook + "?thread_id=2&wait=false" } });
  await execute();
  assert.deepEqual(waits, [250]);
  for (const { url, body } of calls.slice(1)) {
    assert.equal(url.searchParams.get("wait"), "true");
    assert.equal(url.searchParams.get("thread_id"), "2");
    assert.deepEqual(body.allowed_mentions, { parse: [] });
    assert.doesNotMatch(body.content, /@/);
    assert.match(body.content, /＠everyone ＠here ＜＠&123＞/);
  }
  assert.equal(logs.at(-1), "Discord 保存確認 1/1通");
});

test("Discord の送達不明時には再送せず、確認済み通数を残す", async () => {
  const results = Array.from({ length: 25 }, () => task("項".repeat(150), "2026-12-07"));
  for (const failure of [interruptedBody(), new Response(null, { status: 204 }), Response.json({}), new Response(null, { status: 503 }), new Error("network fixture")]) {
    const { execute, calls, waits, logs } = harness([list(results), Response.json({ id: "1" }), failure]);
    await assert.rejects(execute, /1\/\d通、2通目で停止。 Discord の送達を確認できない/);
    assert.equal(calls.length, 3);
    assert.deepEqual(waits, [500]);
    assert.match(logs.at(-1), /保存確認 1\//);
  }
});

test("文字数と通数を制限し、今日を先に表示して省略件数を示す", async () => {
  const results = Array.from({ length: 99 }, () => task("長".repeat(150), "2026-12-06"));
  results.push(task("今日のタスク", "2026-12-07"));
  const responses = [list(results), ...Array.from({ length: 5 }, () => Response.json({ id: "1" }))];
  const { execute, calls } = harness(responses);
  await execute();
  const messages = calls.slice(1).map(({ body }) => body.content);
  assert.equal(messages.length, 5);
  assert.ok(messages.every((message) => message.length <= 1900));
  assert.ok(messages[0].indexOf("今日のタスク") < messages[0].indexOf("長長"));
  assert.match(messages[0], /今日 1件 .* 期限切れ 99件/);
  const displayed = messages.join("\n").split("\n").filter((line) => line.startsWith("- ")).length;
  assert.match(messages[4], new RegExp("ほか " + (100 - displayed) + " 件"));
});

test("長すぎるリンクを省き、タイトルを書記素の境界で切る", async () => {
  const emoji = "👩‍💻";
  const { execute, calls } = harness([
    list([task("字".repeat(117) + emoji, "2026-12-07", {
      url: "https://www.notion.so/" + "x".repeat(2000) + "-" + pagePath,
    })]),
    Response.json({ id: "1" }),
  ]);
  await execute();
  assert.match(calls[1].body.content, /字… —/);
  assert.doesNotMatch(calls[1].body.content, /https:|👩|‍/);
});

test("不正な Notion URL は表示せず、正規の Notion URL はリンクにする", async () => {
  const { execute, calls } = harness([
    list([
      task("正規", "2026-12-07"),
      task("別ホスト", "2026-12-07", { url: "https://notion.so.example.invalid/" + pagePath }),
      task("壊れたホスト", "2026-12-07", { url: "https://%ff/" + pagePath }),
      task("リンク注入", "2026-12-07", { url: link + ">) @everyone" }),
    ]),
    Response.json({ id: "1" }),
  ]);
  await execute();
  assert.ok(calls[1].body.content.includes("[正規](<" + link + ">)"));
  assert.doesNotMatch(calls[1].body.content, /example\.invalid|%ff|@everyone|\[(別ホスト|壊れたホスト|リンク注入)\]/);
});

test("不正な Webhook URL と設定を通信前に拒否する", async () => {
  for (const url of [webhook + "/", webhook + "#fragment", webhook + "?wait=true&wait=false", webhook + "?other=1",
    webhook + "?thread_id=no", webhook + "\n", webhook.replace("discord.com", "discord.com.example.invalid")]) {
    const { execute, calls } = harness([], { env: { ...env, DISCORD_WEBHOOK_URL: url } });
    await assert.rejects(execute, /DISCORD_WEBHOOK_URL/);
    assert.equal(calls.length, 0);
  }
  for (const [key, value] of [["DAYS_AHEAD", " "], ["ACTIVE_STATUSES", " , "], ["TIME_ZONE", "invalid"]]) {
    const { execute, calls } = harness([], { env: { ...env, [key]: value } });
    await assert.rejects(execute, new RegExp(key));
    assert.equal(calls.length, 0);
  }
});
