// The embedded WeRead client (scripts/lib/embedded), run the way wxmp runs it: as a child process,
// against a local stand-in for the WeRead API and the article pages (tests/fake-weread.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sandbox } from "./helpers.mjs";
import { fakeWeread, writeLogin, idOf, pathOf, shortOf, ACCOUNT, ACCOUNT_NAME, CAPTCHA } from "./fake-weread.mjs";

const FAST = ["--delay", "0", "--page-delay", "0"];
const one = (S, sql, ...p) => S.q(sql, ...p)[0];
const paths = (calls) => calls.map((c) => c.path);

/** A sandbox whose wxmp runs the embedded client against the stand-in, logged in unless told otherwise. */
async function setup({ login = {} } = {}) {
  const api = await fakeWeread();
  const S = sandbox({ WXMP_WEREAD_CLI: "", WXMP_WEREAD_API: api.url, WXMP_WEREAD_ARTICLE_ORIGIN: api.url });
  const loginFile = login === null ? undefined : writeLogin(S.env.WEREAD_CONFIG_DIR, login);
  const done = async () => {
    await api.close();
    S.cleanup();
  };
  return { api, S, loginFile, done };
}

test("doctor: one authenticated read, sent as the e-ink device", async () => {
  const { api, S, done } = await setup();
  try {
    const r = await S.run(["doctor"]);
    assert.match(r.out, /\[ OK \] 微信读书连接\s+已登录，连接正常/, r.all);
    const calls = api.seen();
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /shelf/sync"]);
    assert.match(calls[0].headers["user-agent"], /wr_eink/);
    assert.equal(calls[0].headers.vid, "10001");
    assert.equal(calls[0].headers.accesstoken, "AT-1");
  } finally {
    await done();
  }
});

test("an expired access token is renewed once and the new tokens are saved to the login file", async () => {
  const { api, S, loginFile, done } = await setup({ login: { accessToken: "STALE" } });
  try {
    api.state.rotate = true;
    const r = await S.run(["doctor"]);
    assert.match(r.out, /已登录，连接正常/, r.all);
    assert.deepEqual(api.seen().map((c) => c.path), ["/shelf/sync", "/login", "/shelf/sync"], "rejected, renewed, sent again");
    const mint = api.seen("/login")[0].body;
    assert.equal(mint.refreshToken, "RT-1");
    assert.equal(mint.deviceType, 3);
    assert.match(mint.signature, /^[0-9a-f]{64}$/);
    const saved = JSON.parse(readFileSync(loginFile, "utf8"));
    assert.deepEqual(saved, { version: 1, eink: { vid: "10001", refreshToken: "RT-2", deviceId: "eink3346912250000000000000000001", accessToken: "AT-2" } });
    // the next command uses the saved token: no second renewal
    assert.match((await S.run(["doctor"])).out, /已登录，连接正常/);
    assert.equal(api.state.mints, 1);
  } finally {
    await done();
  }
});

test("a login WeRead no longer accepts stops the run and asks for wxmp login", async () => {
  const { api, S, loginFile, done } = await setup({ login: { accessToken: "STALE", refreshToken: "REVOKED" } });
  try {
    const before = readFileSync(loginFile, "utf8");
    const d = await S.run(["doctor"]);
    assert.match(d.out, /\[FAIL\] 微信读书连接\s+未登录或登录已失效/, d.all);
    const r = await S.run(["sync", "--account", ACCOUNT, ...FAST]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.err, /已停止.*没有登录微信读书，或登录已失效/s);
    assert.match(r.err, /wxmp login/);
    assert.equal(readFileSync(loginFile, "utf8"), before, "a failed renewal leaves the login file alone");
    assert.equal(r.all.includes("REVOKED"), false, "no token in the output");
  } finally {
    await done();
  }
});

test("without a login nothing is sent anywhere", async () => {
  const { api, S, done } = await setup({ login: null });
  try {
    const r = await S.run(["search", "account", "内置"]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.err, /没有登录微信读书，或登录已失效/);
    assert.equal(api.seen().length, 0);
  } finally {
    await done();
  }
});

test("search, sync and download through the embedded client", async () => {
  const { api, S, done } = await setup();
  try {
    const s = await S.run(["search", "account", "内置"]);
    assert.equal(s.code, 0, s.all);
    assert.match(s.out, new RegExp(`${ACCOUNT}\\s+${ACCOUNT_NAME}`));
    assert.deepEqual(api.seen("/store/search")[0].query, { keyword: "内置", scope: "2", count: "20", maxIdx: "0" });

    await S.run(["watch", "add", ACCOUNT]);
    const sync = await S.run(["sync", "--since", "2012-01-01", ...FAST]);
    assert.equal(sync.code, 0, sync.all);
    // The first page is asked for with a synckey and no offset, later pages with an offset and no synckey.
    const pages = api.seen("/mp/chapters").map((c) => c.query);
    assert.deepEqual(pages[0], { bookId: ACCOUNT, count: "50", synckey: "0" });
    assert.ok(pages.length >= 3, `the 49-article first page is not the end: ${JSON.stringify(pages)}`);
    for (const q of pages.slice(1)) assert.ok(q.offset !== undefined && q.synckey === undefined, JSON.stringify(q));
    assert.equal(one(S, "select count(*) n from articles where account_id=?", ACCOUNT).n, 59, "60 pushes, one without an article");
    assert.equal(one(S, "select pending_cutoff p from accounts where account_id=?", ACCOUNT).p, null);

    // One article is one request, the page by its short link: WeRead is not asked about it.
    const id = idOf(0);
    const before = api.seen().length;
    const d = await S.run(["download", id, "--delay", "0"]);
    assert.equal(d.code, 0, d.all);
    const sent = api.seen().slice(before);
    assert.deepEqual(paths(sent), [pathOf(0)]);
    const page = sent[0];
    assert.match(page.headers["user-agent"], /wr_eink/);
    assert.equal("accesstoken" in page.headers || "vid" in page.headers || "cookie" in page.headers, false, "no token or cookie goes to the article host");
    const row = one(S, "select status, md_path, raw_path, pub_time, doc_url, body_chars from articles where review_id=?", id);
    assert.equal(row.status, "ok");
    assert.ok(row.body_chars > 100);
    assert.equal(row.pub_time, api.pushes[0].createTime, "the time shown on the page");
    assert.equal(row.doc_url, api.urlOf(api.pushes[0]), "the long link is put together from the page");
    assert.ok(existsSync(S.file(row.md_path)) && existsSync(S.file(row.raw_path)));
    const md = readFileSync(S.file(row.md_path), "utf8");
    assert.match(md, new RegExp(`account: "${ACCOUNT_NAME}"`));
    assert.ok(md.includes(`source: ${shortOf(0)}\nsource_short: ${shortOf(0)}\n`), "the link put together does not open in a browser, the short one does");
    assert.equal(existsSync(join(S.env.WEREAD_LIBRARY_DIR)), false, "nothing is written to a weread content library");
  } finally {
    await done();
  }
});

test("a download needs neither a WeRead login nor anything known about the article", async () => {
  const { api, S, done } = await setup({ login: null });
  try {
    const r = await S.run(["download", idOf(3), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(paths(api.seen()), [pathOf(3)]);
    const row = one(S, "select a.title, a.status, a.pub_time, c.name from articles a join accounts c using (account_id) where review_id=?", idOf(3));
    assert.deepEqual({ ...row }, { title: api.pushes[3].title, status: "ok", pub_time: api.pushes[3].createTime, name: ACCOUNT_NAME });
    // an ID that belongs to no article leaves nothing behind
    const none = await S.run(["download", idOf(999), "--delay", "0"]);
    assert.equal(none.code, 1, none.all);
    assert.match(none.out, /failed\s.*没有这篇文章/);
    assert.equal(one(S, "select count(*) n from articles").n, 1);
  } finally {
    await done();
  }
});

test("fetch by link: a short link is the page alone, a long link is looked up once", async () => {
  const { api, S, done } = await setup();
  try {
    const s = await S.run(["fetch", `${shortOf(1)}?scene=1#rd`, shortOf(1), "--delay", "0"]);
    assert.equal(s.code, 0, s.all);
    assert.deepEqual(paths(api.seen()), [pathOf(1)], "one page, although the link was given twice, and nothing from WeRead");
    assert.equal(one(S, "select status from articles where review_id=?", idOf(1)).status, "ok", "stored under the ID WeRead uses");

    const before = api.seen().length;
    const link = api.urlOf(api.pushes[2]);
    const r = await S.run(["fetch", `${link}#rd`, "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(paths(api.seen().slice(before)), ["/mp/getreviewid", pathOf(2)]);
    assert.equal(api.seen("/mp/getreviewid")[0].body.urls[0], link, "the #fragment is dropped before the link is sent");
    assert.equal(one(S, "select status from articles where review_id=?", idOf(2)).status, "ok");

    // the article list finds both again instead of storing them twice
    await S.run(["sync", "--account", ACCOUNT, "--days", "5", ...FAST]);
    assert.equal(one(S, "select count(*) n, count(distinct title) t from articles").n, 5);
    assert.equal(one(S, "select count(*) n from articles where status='ok' and list_time is not null").n, 2);

    const unknown = await S.run(["fetch", "https://mp.weixin.qq.com/s?__biz=NzAwMQ==&mid=1&idx=1&sn=nothere", "--delay", "0"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.out, /微信读书没有收录这篇.*\n.*改用短链接/);
  } finally {
    await done();
  }
});

test("fetch: a page that does not say whose it is gets its ID from WeRead", async () => {
  const { api, S, done } = await setup();
  try {
    api.state.pages.sn4 = { text: `<html><body><div id="js_content"><p>${"没有脚本信息的页面。".repeat(20)}</p></div></body></html>` };
    const r = await S.run(["fetch", shortOf(4), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(paths(api.seen()), [pathOf(4), "/mp/getreviewid"]);
    assert.equal(one(S, "select status from articles where review_id=?", idOf(4)).status, "ok");
  } finally {
    await done();
  }
});

test("-2041 from WeRead stops a search at once", async () => {
  const { api, S, done } = await setup();
  try {
    api.state.fail = { path: "/store/search", errCode: -2041, errMsg: "need verify" };
    const s = await S.run(["search", "account", "内置"]);
    assert.equal(s.code, 2, s.all);
    assert.match(s.err, /已停止.*人机验证（-2041）/s);
  } finally {
    await done();
  }
});

/** Articles 0 … n-1 in the DB, and what the run after that asked for: "json", "page" or the API route. */
async function listed(n, prepare = () => {}) {
  const t = await setup();
  await t.S.run(["sync", "--account", ACCOUNT, "--days", String(n), ...FAST]);
  prepare(t.api);
  const from = t.api.seen().length;
  const asked = () => t.api.seen().slice(from).map((c) => (/^\/s(\/|$)/.test(c.path) ? `${c.path.length > 2 ? "short" : "long"} ${c.query.f ?? "page"} ${/MicroMessenger/.test(c.headers["user-agent"]) ? "wechat" : /Chrome/.test(c.headers["user-agent"]) ? "chrome" : "eink"}` : c.path));
  const count = () => Object.fromEntries(t.S.q("select status, count(*) n from articles group by 1").map((x) => [x.status, x.n]));
  const get = (...more) => t.S.run(["download", "--account", ACCOUNT, "--delay", "0", ...more]);
  return { ...t, asked, count, get };
}

test("a verification: other ways are tried, the long link last; the next article starts with the cheapest again", async () => {
  for (const [works, expected] of [
    [({ json }) => !json, ["short json eink", "short page eink"]],
    [({ ua }) => /MicroMessenger/.test(ua), ["short json eink", "short page eink", "short page wechat"]],
    [({ short }) => !short, ["short json eink", "short page eink", "short page wechat", "short page chrome", "/review/single", "long json eink"]],
  ]) {
    const t = await listed(2, (api) => [0, 1].forEach((i) => (api.state.pages[`sn${i}`] = { html: "ok.html", only: works })));
    try {
      const r = await t.get();
      assert.equal(r.code, 0, r.all);
      assert.match(r.out, /微信要求验证，改用“.+”抓到了/);
      assert.deepEqual(t.asked().slice(0, expected.length), expected);
      const second = ["short json eink", ...(works({ short: false }) && !works({ short: true, json: false, ua: "" }) && !/MicroMessenger/.test(works) ? ["/review/single"] : []), expected.at(-1)];
      assert.deepEqual(t.asked().slice(expected.length), second, "the cheapest first, then the one that worked");
      assert.deepEqual(t.count(), { ok: 2 });
    } finally {
      await t.done();
    }
  }
});

test("one article that is always refused does not hold up the others, and is taken up again by the next download", async () => {
  // the second article, and the last one, which nothing comes after
  for (const [i, issue] of [[1, 59], [4, 56]]) {
  const t = await listed(5, (api) => (api.state.pages[`sn${i}`] = { redirect: CAPTCHA }));
  try {
    const r = await t.get();
    assert.equal(r.code, 1, r.all);
    assert.match(r.out, new RegExp(`先放下\\s+内置文章第${issue}期`));
    assert.match(r.out, /回头再试先前放下的 1 篇/);
    assert.doesNotMatch(r.out, /先等 \d+ 分钟/, "the others went through, so there is nothing to wait for");
    assert.match(r.out, /下载结果：成功 4 篇、失败 1 篇/);
    assert.deepEqual(t.count(), { failed: 1, ok: 4 });
    delete t.api.state.pages[`sn${i}`];
    const next = await t.get();
    assert.equal(next.code, 0, next.all);
    assert.deepEqual(t.count(), { ok: 5 });
    assert.match((await t.get()).out, /没有符合条件的待下载文章/);
  } finally {
    await t.done();
  }
  }
});

test("refused altogether: the batch waits and goes on by itself, and nothing is lost", async () => {
  let asked = 0;
  const t = await listed(6, (api) => (api.state.refuse = () => ++asked > 1 && asked < 20)); // from the second request on, for a while
  try {
    const r = await t.get();
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /先等 5 分钟，北京时间 \d\d:\d\d 自动接着下/);
    assert.deepEqual(t.count(), { ok: 6 });
  } finally {
    await t.done();
  }
});

test("refused for good: longer and longer waits, then a stop that leaves everything for the next run; --max-wait 0 stops at once", async () => {
  let asked = 0;
  const t = await listed(6, (api) => (api.state.refuse = () => ++asked > 1));
  try {
    const at = await t.get("--max-wait", "0");
    assert.equal(at.code, 2, at.all);
    assert.match(at.err, /已停止（download）：打开原文时微信要求验证，没有等待/);
    assert.doesNotMatch(at.out, /先等/);
    assert.equal(t.count().ok, 1);
    const r = await t.get();
    assert.equal(r.code, 2, r.all);
    assert.deepEqual([...r.out.matchAll(/先等 (\d+) 分钟/g)].map((m) => m[1]), ["5", "15", "30", "60"]);
    assert.match(r.err, /等了 110 分钟后仍然不行/);
    assert.match(r.err, /再运行同一条命令，会从没下的接着下/);
    t.api.state.refuse = undefined;
    assert.equal((await t.get()).code, 0);
    assert.deepEqual(t.count(), { ok: 6 });
  } finally {
    await t.done();
  }
});

test("a page nobody has seen before is taken for a refusal, not for empty articles", async () => {
  const odd = { text: "<html><body><p>没见过的提示页</p></body></html>" };
  const t = await listed(6, (api) => [1, 2, 3, 4, 5].forEach((i) => (api.state.pages[`sn${i}`] = odd)));
  try {
    // others still go through: it is about these articles, and nobody waits
    const r = await t.get();
    assert.equal(r.code, 1, r.all);
    assert.doesNotMatch(r.out, /先等/);
    assert.match(r.out, /成功 1 篇、失败 5 篇/);
    assert.equal(one(t.S, "select count(*) n from articles where error='微信返回了认不出的页面'").n, 5);
    // now nothing goes through any more
    t.api.state.pages.sn0 = odd;
    const all = await t.get();
    assert.equal(all.code, 2, all.all);
    assert.match(all.out, /微信返回了认不出的页面，几种方式都不行：先等 5 分钟/);
    for (const i of [0, 1, 2, 3, 4, 5]) delete t.api.state.pages[`sn${i}`];
    assert.equal((await t.get()).code, 0);
    assert.deepEqual(t.count(), { ok: 6 });
  } finally {
    await t.done();
  }
});

test("a single article that is refused is waited for too", async () => {
  let n = 0;
  const t = await listed(1, (api) => (api.state.pages.sn0 = { html: "ok.html", only: () => ++n > 5 }));
  try {
    const r = await t.S.run(["fetch", shortOf(0), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /先等 5 分钟/);
    assert.deepEqual(t.count(), { ok: 1 });
    // refused for good: one try after every pause
    t.api.state.pages.sn0 = { redirect: CAPTCHA };
    const from = t.asked().length;
    const no = await t.S.run(["fetch", shortOf(0), "--force", "--delay", "0"]);
    assert.equal(no.code, 2, no.all);
    assert.deepEqual([...no.out.matchAll(/先等 (\d+) 分钟/g)].map((m) => m[1]), ["5", "15", "30", "60"]);
    assert.equal(t.asked().slice(from).filter((x) => x === "short page wechat").length, 5, "the first try and one after each pause");
    assert.deepEqual(t.count(), { ok: 1 }, "the copy it already has stays");
  } finally {
    await t.done();
  }
});

test("everything that is left is taken up in one run, however much it is", async () => {
  const t = await listed(1);
  try {
    const db = new DatabaseSync(join(t.S.env.WXMP_HOME, "wxmp.db"));
    db.exec(`with recursive n(i) as (select 1 union all select i + 1 from n where i < 500)
      insert into articles (review_id, account_id, title, list_time) select account_id || printf('_%022d', i), account_id, title, list_time - i from articles, n`);
    db.close();
    t.api.state.refuse = () => true; // so that it ends at once
    const all = await t.get("--max-wait", "0");
    assert.match(all.out, /下载结果：没有处理任何文章，还剩 501 篇没下/, all.all);
    const some = await t.get("--max-wait", "0", "--limit", "3");
    assert.match(some.out, /共 501 篇待下载，本次只下 3 篇（--limit 可调）[\s\S]*还剩 3 篇没下/);
  } finally {
    await t.done();
  }
});

test("the network goes down for a while: retried on the spot, waited out, and finished", async () => {
  const t = await listed(6);
  try {
    let left = 11; // three tries for each of three articles, and a bit
    t.api.state.drop = (path) => path.startsWith("/s/") && left-- > 0;
    const r = await t.get();
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /网络不通（打开原文失败）：先等 1 分钟/);
    assert.deepEqual(t.count(), { ok: 6 });
    // a hiccup is not even mentioned
    left = 2;
    const again = await t.S.run(["download", idOf(0), "--force", "--delay", "0"]);
    assert.equal(again.code, 0, again.all);
    assert.doesNotMatch(again.out, /先放下|先等/);
  } finally {
    await t.done();
  }
});

test("the network is down altogether: looked at every half minute, and on with it as soon as it is back", async () => {
  const t = await listed(5);
  const get = (onOut, ...more) => t.S.run(["download", "--account", ACCOUNT, "--delay", "0", ...more], { WXMP_MINUTE_MS: "1000" }, onOut);
  const pauses = (out) => [...out.matchAll(/网络断了：每半分钟看一次，通了马上接着下，最迟 (\d+) 分钟后再试/g)].map((m) => m[1]);
  try {
    t.api.down();
    const stop = await get(undefined, "--limit", "1", "--max-wait", "1");
    assert.equal(stop.code, 2, stop.all);
    assert.deepEqual(pauses(stop.out), ["1"]);
    assert.match(stop.err, /打不开原文，等了 1 分钟后仍然不行/);
    // It comes back during the second pause, goes down again after an article and comes back once more.
    const todo = [
      [(out) => pauses(out).length === 2, () => t.api.up()],
      [(out) => /\] ok /.test(out), () => t.api.down()],
      [(out) => pauses(out).length === 3, () => t.api.up()],
    ];
    const r = await get((out) => {
      if (todo.length && todo[0][0](out)) todo.shift()[1]();
    });
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(pauses(r.out), ["1", "3", "1"], "a pause ends by itself too, and what went well starts the count again");
    assert.equal(r.out.match(/网络恢复了，接着下/g).length, 2, r.out);
    assert.deepEqual(t.count(), { ok: 5 });
  } finally {
    await t.done();
  }
});

test("deleted, hidden and unknown articles are told apart at once, never waited for and never tried again", async () => {
  const t = await listed(6, (api) => {
    api.state.pages.sn0 = { ret: 1 };
    api.state.pages.sn1 = { ret: 9 };
    api.state.pages.sn2 = { ret: 9 };
    api.state.pages.sn3 = { ret: 9 };
    api.state.pages.sn4 = { text: '<html><body><div id="app"></div><script type="module" src="//res.wx.qq.com/mmbizappmsg/zh_CN/htmledition/js/assets/private.mxx7adpt7cde693d.js"></script></body></html>' };
  });
  try {
    const r = await t.get();
    assert.equal(r.code, 0, `nothing is left to do about them: ${r.all}`);
    assert.match(r.out, /原文已被删除或下架/);
    assert.equal((r.out.match(/原文已被作者设为不公开/g) || []).length, 4);
    assert.match(r.out, /下载结果：成功 1 篇、原文已删或不公开 5 篇/);
    assert.equal(t.asked().length, 6, "one request each");
    assert.match((await t.get()).out, /没有符合条件的待下载文章/);
  } finally {
    await t.done();
  }
});

test("WeChat's notice page: taken down is final, a verification is not", async () => {
  const to = (scene) => ({ redirect: `https://mp.weixin.qq.com/mp/secitptpagepub?action=getpage&scene=${scene}` });
  const t = await listed(2, (api) => (api.state.pages.sn0 = to(41)));
  try {
    const r = await t.get();
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /failed\s+内置文章第60期\s+微信提示这篇看不了/);
    assert.match(r.out, /成功 1 篇、原文已删或不公开 1 篇/);
    t.api.state.pages.sn1 = to(7);
    const v = await t.S.run(["download", idOf(1), "--force", "--max-wait", "0", "--delay", "0"]);
    assert.match(v.all, /微信要求验证/);
  } finally {
    await t.done();
  }
});

test("were WeChat to call everything gone, nothing is written off", async () => {
  // the notice page for every article, the ones that went through before included
  const all = Array.from({ length: 8 }, (_, i) => i);
  for (const page of [{ redirect: "https://mp.weixin.qq.com/mp/secitptpagepub?action=getpage&scene=41" }, { ret: 9 }]) {
    const t = await listed(8);
    try {
      assert.equal((await t.S.run(["download", idOf(7), "--delay", "0"])).code, 0);
      for (const i of all) t.api.state.pages[`sn${i}`] = page;
      const r = await t.get();
      assert.equal(r.code, 2, r.all);
      assert.match(r.out, /先等 5 分钟/);
      assert.equal(t.count().failed ?? 0, one(t.S, "select count(*) n from articles where error='微信返回了认不出的页面'").n, "every verdict stays open");
      for (const i of all) delete t.api.state.pages[`sn${i}`];
      assert.equal((await t.get()).code, 0);
      assert.deepEqual(t.count(), { ok: 8 }, "all of them after the notice is gone");
    } finally {
      await t.done();
    }
  }
});

test("an author who hides everything is believed, with and without an article to compare with", async () => {
  const t = await listed(8, (api) => [0, 1, 2, 3, 4, 5, 6].forEach((i) => (api.state.pages[`sn${i}`] = { ret: 9 })));
  try {
    const r = await t.S.run(["download", ...[0, 1, 2, 3, 4, 5].map(idOf), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /下载结果：原文已删或不公开 6 篇/);
    assert.equal(t.asked().length, 6, "nothing to compare with yet");
    assert.equal((await t.S.run(["download", idOf(7), "--delay", "0"])).code, 0);
    const again = await t.S.run(["download", ...[0, 1, 2, 3, 4, 5, 6].map(idOf), "--delay", "0"]);
    assert.equal(again.code, 0, again.all);
    assert.doesNotMatch(again.out, /先等/);
    assert.deepEqual(t.count(), { failed: 7, ok: 1 });
  } finally {
    await t.done();
  }
});

test("--resolve-links: signed links from the article host, none from WeRead; a refusal ends it", async () => {
  const t = await listed(3);
  try {
    const r = await t.S.run(["list", "--resolve-links"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(t.asked().slice(0, 2), ["short json eink", "long json eink"]);
    assert.equal(t.asked().length, 6);
    assert.deepEqual(t.S.q("select doc_url from articles order by list_time desc").map((x) => x.doc_url), [0, 1, 2].map((i) => `${t.api.urlOf(t.api.pushes[i])}&chksm=ab12`));
    const from = t.asked().length;
    t.api.state.refuse = () => true;
    const no = await t.S.run(["search", "article", "内置文章", "--resolve-links"]);
    assert.match(no.out, /长链接先不查了/);
    assert.deepEqual(t.asked().slice(from), ["/store/search", "short json eink"]);
  } finally {
    await t.done();
  }
});

test("whatever WeChat may answer to everything one day, no batch is written off or stored as summaries", async () => {
  for (const page of [{ ret: -2 }, { redirect: "https://mp.weixin.qq.com/mp/some_new_block?x=1" }]) {
    const t = await listed(8);
    try {
      await t.S.run(["download", idOf(7), "--delay", "0"]);
      for (let i = 0; i < 8; i++) t.api.state.pages[`sn${i}`] = page;
      const r = await t.get("--max-wait", "0");
      assert.equal(r.code, 2, r.all);
      for (let i = 0; i < 8; i++) delete t.api.state.pages[`sn${i}`];
      assert.equal((await t.get()).code, 0);
      assert.deepEqual(t.count(), { ok: 8 });
    } finally {
      await t.done();
    }
  }
  const t = await listed(1, (api) => (api.state.pages.sn0 = { html: "ok.html", noBody: true, desc: "只有一句摘要" }));
  try {
    assert.equal((await t.get()).code, 0);
    assert.deepEqual(t.asked(), ["short json eink", "short page eink"]);
    assert.deepEqual(t.count(), { ok: 1 }, "the text is on the page");
  } finally {
    await t.done();
  }
});

test("doubted verdicts on articles that have a copy are counted once", async () => {
  const t = await listed(6);
  try {
    await t.get();
    for (let i = 0; i < 6; i++) t.api.state.pages[`sn${i}`] = { ret: 9 };
    const r = await t.S.run(["download", ...[0, 1, 2, 3, 4, 5].map(idOf), "--force", "--delay", "0", "--max-wait", "5"]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.out, /下载结果：没有处理任何文章，还剩 6 篇没下/);
    assert.deepEqual(t.count(), { ok: 6 });
  } finally {
    await t.done();
  }
});

test("WeRead is not asked again once it refused, nor twice for the same link, and its message is not lost", async () => {
  const t = await listed(3, (api) => [0, 1, 2].forEach((i) => (api.state.pages[`sn${i}`] = { redirect: CAPTCHA })));
  try {
    t.api.state.fail = { path: "/mp/chapters", errCode: -2041, errMsg: "need verify" };
    const r = await t.S.run(["sync", "--account", ACCOUNT, "--download", "--max-wait", "0", ...FAST]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.err, /打开原文时微信要求验证[\s\S]*另外，已停止[\s\S]*人机验证（-2041）[\s\S]*微信读书 App/);
    assert.equal(t.asked().includes("/review/single"), false);
    // one article that stays refused: its long link is looked up the first time only
    t.api.state.fail = null;
    delete t.api.state.pages.sn1;
    delete t.api.state.pages.sn2;
    const from = t.asked().length;
    for (let i = 0; i < 3; i++) await t.get();
    assert.equal(t.asked().slice(from).filter((x) => x === "/review/single").length, 1);
  } finally {
    await t.done();
  }
});

test("a code the data form does not explain: the page is asked", async () => {
  const t = await listed(1, (api) => (api.state.pages.sn0 = { ret: 77 }));
  try {
    const r = await t.get();
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(t.asked(), ["short json eink", "short page eink"]);
    assert.doesNotMatch(r.out, /要求验证/);
    assert.deepEqual(t.count(), { ok: 1 });
  } finally {
    await t.done();
  }
});

test("a picture post: its lines and its pictures", async () => {
  const t = await listed(1, (api) => (api.state.pages.sn0 = { body: `第一行\n第二行${"，说明文字".repeat(20)}`, pictures: [{ cdn_url: "https://mmbiz.qpic.cn/a/640?wx_fmt=jpeg&amp;amp;from=appmsg" }, { cdn_url: "https://mmbiz.qpic.cn/b/640?wx_fmt=png" }] }));
  try {
    const r = await t.get();
    assert.equal(r.code, 0, r.all);
    const md = readFileSync(t.S.file(one(t.S, "select md_path from articles").md_path), "utf8");
    assert.match(md, /第一行\n\n第二行，说明文字/);
    assert.ok(md.includes("](https://mmbiz.qpic.cn/a/640?wx_fmt=jpeg&from=appmsg)") && md.includes("](https://mmbiz.qpic.cn/b/640?wx_fmt=png)"), md);
  } finally {
    await t.done();
  }
});

test("sync --download: when WeRead refuses the list, what is already listed is downloaded first", async () => {
  const t = await listed(4);
  try {
    t.api.state.fail = { path: "/mp/chapters", errCode: -2041, errMsg: "need verify" };
    const r = await t.S.run(["sync", "--account", ACCOUNT, "--download", ...FAST]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.out, /同步到第 1 个号停下了：微信读书要求人机验证（-2041）\n先把已经在列表里的文章下完/);
    assert.match(r.out, /下载结果：成功 4 篇/);
    assert.match(r.err, /已停止.*人机验证（-2041）/s, "said at the end, when only that is left to do");
    assert.deepEqual(t.count(), { ok: 4 });
    // without --download there is nothing else to do
    const plain = await t.S.run(["sync", "--account", ACCOUNT, ...FAST]);
    assert.equal(plain.code, 2);
  } finally {
    await t.done();
  }
});

test("a sync of all accounts that was cut short goes on with the ones it did not get to", async () => {
  const t = await setup();
  try {
    const [a, b, c, d] = [ACCOUNT, "MP_WXS_7002", "MP_WXS_7003", "MP_WXS_7004"];
    for (const [i, id] of [a, b, c, d].entries()) await t.S.run(["watch", "add", id, "--name", "ABCD"[i]]);
    /** Runs sync, with WeRead wanting a verification at one account, and says which accounts it was asked about. */
    const sync = async (args, refusedAt) => {
      t.api.state.fail = refusedAt ? { path: "/mp/chapters", errCode: -2041, errMsg: "need verify", when: (q) => q.bookId === refusedAt } : null;
      const from = t.api.seen("/mp/chapters").length;
      const r = await t.S.run(["sync", ...args, ...FAST]);
      return { ...r, ids: [...new Set(t.api.seen("/mp/chapters").slice(from).map((x) => x.query.bookId))] };
    };
    const change = (sql, ...p) => {
      const db = new DatabaseSync(join(t.S.env.WXMP_HOME, "wxmp.db"));
      db.prepare(sql).run(...p);
      db.close();
    };

    const cut = await sync([], c);
    assert.equal(cut.code, 2, cut.all);
    assert.deepEqual(cut.ids, [a, b, c]);
    assert.match(cut.out, /还有 2 个号没更新完。.*再运行同一条命令.*已经更新完的 2 个不再问/);
    // asking about one account is a matter of its own
    assert.deepEqual((await sync(["--account", a])).ids, [a]);
    // the rest, and what the finished accounts still have to download
    change("delete from articles where review_id not in (select review_id from articles order by list_time desc limit 2)");
    const rest = await sync(["--download"]);
    assert.equal(rest.code, 0, rest.all);
    assert.match(rest.out, /接着上次没更新完的来：2 个号上次已经更新完，这次不再问；还剩 2 个/);
    assert.deepEqual(rest.ids, [c, d]);
    assert.deepEqual(t.S.q("select account_id, status from articles").map((x) => ({ ...x })), Array(2).fill({ account_id: a, status: "ok" }), rest.all);
    // that round is over: the next one asks about every account again, the longest not updated first
    for (const [i, id] of [c, d, a, b].entries()) change("update accounts set last_sync=? where account_id=?", `2020-01-0${i + 1}T00:00:00+08:00`, id);
    const next = await sync([]);
    assert.deepEqual(next.ids, [c, d, a, b]);
    assert.doesNotMatch(next.out, /接着上次/);

    // an account is finished when its long links are there too, not before
    for (const [i, id] of [a, b, c, d].entries()) change("update accounts set last_sync=? where account_id=?", `2020-01-0${i + 1}T00:00:00+08:00`, id);
    let during;
    t.api.state.drop = (path) => {
      if (/^\/s(\/|$)/.test(path)) during ??= one(t.S, "select value from meta where key='sync_round'")?.value ?? "nothing";
      return false;
    };
    const links = ["--days", "2", "--resolve-links"];
    assert.deepEqual((await sync(links, b)).ids, [a, b]);
    assert.equal(during, "nothing");
    assert.deepEqual((await sync(links)).ids, [b, c, d]);

    // a long list comes last, so that a refusal there costs the others nothing
    await sync(["--account", a, "--since", "2020-01-01", "--max-pages", "1"]);
    const long = await sync([], a);
    assert.equal(long.code, 2);
    assert.equal(long.ids.at(-1), a);
    assert.equal(long.ids.length, 4);
    assert.match(long.out, /还有 1 个号没更新完。.*已经更新完的 3 个不再问/);
    // another window is another question, and after some hours there may be new articles everywhere
    assert.equal((await sync(["--days", "2"], d)).ids.length, 3);
    assert.equal((await sync(["--days", "2"])).ids.length, 2, "goes on as well");
    await sync([], a);
    change("update meta set value=json_set(value,'$.at',?)", new Date(Date.now() - 7 * 3_600_000).toISOString());
    assert.equal((await sync([])).ids.length, 4);
  } finally {
    await t.done();
  }
});

test("a paid article waits for WeRead; the others do not wait for it", async () => {
  const { api, S, done } = await setup();
  try {
    api.pushes[1].payType = 2;
    await S.run(["sync", "--account", ACCOUNT, "--days", "4", ...FAST]);
    api.state.fail = { path: "/review/single", errCode: -2041, errMsg: "need verify" };
    const r = await S.run(["download", "--account", ACCOUNT, "--delay", "0"]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.out, /以后再下\s+内置文章第59期\s+付费文章要先问微信读书/);
    assert.match(r.out, /下载结果：成功 3 篇、留到下次 1 篇/);
    assert.match(r.err, /有 1 篇要先问微信读书才能下.*人机验证/s);
    assert.equal(one(S, "select status from articles where review_id=?", idOf(1)).status, "new");
  } finally {
    await done();
  }
});

test("a paid article whose long link is known waits too, once WeRead has refused", async () => {
  const { api, S, done } = await setup();
  try {
    for (const i of [1, 2]) api.pushes[i].payType = 2;
    await S.run(["sync", "--account", ACCOUNT, "--days", "4", "--resolve-links", ...FAST]);
    assert.ok(S.q("select doc_url from articles where pay_type=2").every((r) => /__biz=/.test(r.doc_url)), "their long links are stored");
    const weread = () => paths(api.seen()).filter((p) => /^\/(mp\/getpaidinfo|review\/single)$/.test(p)).length;
    // refused by the list: nothing else is asked of WeRead in this run
    api.state.fail = { path: "/mp/chapters", errCode: -2041, errMsg: "need verify" };
    let before = weread();
    const r = await S.run(["sync", "--account", ACCOUNT, "--download", ...FAST]);
    assert.equal(r.code, 2, r.all);
    assert.equal(weread() - before, 0, r.all);
    assert.match(r.out, /留到下次 2 篇/);
    assert.deepEqual(S.q("select status from articles where pay_type=2").map((x) => x.status), ["new", "new"]);
    // refused by the purchase check itself: the second paid article does not ask again, and none is filed as a preview
    api.state.fail = { path: "/mp/getpaidinfo", errCode: -2041, errMsg: "need verify" };
    before = weread();
    const d = await S.run(["download", "--account", ACCOUNT, "--delay", "0"]);
    assert.equal(d.code, 2, d.all);
    assert.equal(weread() - before, 1, d.all);
    assert.match(d.err, /人机验证/);
    assert.deepEqual(S.q("select status from articles where pay_type=2").map((x) => x.status), ["new", "new"]);
    // a login that is really lost cannot be renewed: the same
    api.state.fail = null;
    const login = [api.state.accessToken, api.state.refreshToken];
    api.state.accessToken = api.state.refreshToken = "another";
    const lost = await S.run(["download", "--account", ACCOUNT, "--delay", "0"]);
    assert.equal(lost.code, 2, lost.all);
    assert.match(lost.err, /有 2 篇要先问微信读书才能下：没有登录微信读书，或登录已失效/);
    assert.deepEqual(S.q("select status from articles where pay_type=2").map((x) => x.status), ["new", "new"]);
    // verified and logged in: both go through by themselves
    [api.state.accessToken, api.state.refreshToken] = login;
    const ok = await S.run(["download", "--account", ACCOUNT, "--delay", "0"]);
    assert.equal(ok.code, 0, ok.all);
    assert.deepEqual(S.q("select status from articles where pay_type=2").map((x) => x.status), ["partial", "partial"]);
  } finally {
    await done();
  }
});

test("a connection that breaks while WeRead is asked about a paid article: asked again, no preview or failure for good", async () => {
  const { api, S, done } = await setup();
  try {
    api.pushes[1].payType = 2;
    api.state.paid = [{ ispaid: true, content: `<p>${"买过的全文。".repeat(50)}</p>` }];
    await S.run(["sync", "--account", ACCOUNT, "--days", "3", ...FAST]);
    const get = () => S.run(["download", "--account", ACCOUNT, "--delay", "0"]);
    const paid = () => one(S, "select status, md_path from articles where review_id=?", idOf(1));
    // its link cannot be looked up in this run
    api.state.drop = (path) => path === "/review/single";
    const no = await get();
    assert.match(no.out, /failed\s+内置文章第59期\s+连不上微信读书（网络不通或超时）/);
    assert.match(no.out, /下载结果：成功 2 篇、失败 1 篇/);
    // the next one takes it up by itself; the purchase check breaks twice and is asked a third time
    let left = 2;
    api.state.drop = (path) => path === "/mp/getpaidinfo" && left-- > 0;
    const r = await get();
    assert.equal(r.code, 0, r.all);
    assert.equal(paid().status, "ok", r.all);
    assert.match(readFileSync(S.file(paid().md_path), "utf8"), /买过的全文/);
  } finally {
    await done();
  }
});

test("an article that only talks about verification is an article, not risk control", async () => {
  const { api, S, done } = await setup();
  try {
    const body = "本文讨论登录时的安全验证：访问过于频繁、环境异常、操作频繁这些提示分别是什么意思，需要验证时该怎么办。".repeat(6);
    api.state.pages.sn4 = { text: `<html><body><div id="js_content"><p>${body}</p></div></body></html>` };
    const r = await S.run(["download", idOf(4), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    const row = one(S, "select status, md_path from articles where review_id=?", idOf(4));
    assert.equal(row.status, "ok");
    assert.match(readFileSync(S.file(row.md_path), "utf8"), /访问过于频繁、环境异常、操作频繁/);
  } finally {
    await done();
  }
});

test("pages without the body container: a removed article fails, a summary-only page is kept as short", async () => {
  const { api, S, done } = await setup();
  try {
    await S.run(["sync", "--account", ACCOUNT, "--days", "9", ...FAST]);
    api.state.pages.sn5 = { text: '<html><body><div class="weui-msg"><p>该内容已被发布者删除</p></div></body></html>' };
    const gone = await S.run(["download", idOf(5), "--delay", "0"]);
    assert.equal(gone.code, 0, gone.all);
    assert.match(gone.out, /failed\s.*原文已被删除或下架/);
    assert.equal(one(S, "select status from articles where review_id=?", idOf(5)).status, "failed");

    api.state.pages.sn6 = { text: '<html><head><meta property="og:description" content="一组图片的说明文字"></head><body><div id="js_image_content"></div></body></html>' };
    const album = await S.run(["download", idOf(6), "--delay", "0"]);
    assert.equal(album.code, 0, album.all);
    const row = one(S, "select status, md_path, error from articles where review_id=?", idOf(6));
    assert.equal(row.status, "short");
    assert.match(row.error, /页面没有标准正文区域/);
    assert.match(readFileSync(S.file(row.md_path), "utf8"), /一组图片的说明文字/);
  } finally {
    await done();
  }
});

test("a paid article: the purchase check is asked first, and its refusal leaves the preview", async () => {
  const { api, S, done } = await setup();
  try {
    api.pushes[7].payType = 2;
    await S.run(["watch", "add", ACCOUNT]);
    await S.run(["sync", "--days", "30", ...FAST]);
    const before = api.seen().length;
    const r = await S.run(["download", idOf(7), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(api.seen().slice(before).map((c) => c.path), ["/review/single", "/mp/getpaidinfo", "/login", "/mp/getpaidinfo", "/s"], "still refused with a renewed token: not bought, which does not mean a lost login");
    assert.equal(one(S, "select status from articles where review_id=?", idOf(7)).status, "partial");
    assert.match(api.seen("/mp/getpaidinfo")[0].body.urls[0], /\/s\?__biz=/, "asked with the long link");
  } finally {
    await done();
  }
});

test("a paid article nothing was known about: its page says so, then the purchase is checked", async () => {
  const { api, S, done } = await setup();
  try {
    api.pushes[8].payType = 2;
    const r = await S.run(["fetch", shortOf(8), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(paths(api.seen()), [pathOf(8), "/review/single", "/mp/getpaidinfo", "/login", "/mp/getpaidinfo", "/s"]);
    assert.equal(one(S, "select status from articles where review_id=?", idOf(8)).status, "partial");
    // bought: the full text WeRead gives is the one that is kept
    api.pushes[9].payType = 2;
    api.state.paid = [{ ispaid: true, content: `<p>${"买过的全文。".repeat(50)}</p>` }];
    const full = await S.run(["fetch", shortOf(9), "--delay", "0"]);
    assert.equal(full.code, 0, full.all);
    const row = one(S, "select status, title, md_path from articles where review_id=?", idOf(9));
    assert.equal(row.status, "ok");
    assert.equal(row.title, api.pushes[9].title);
    assert.match(readFileSync(S.file(row.md_path), "utf8"), /买过的全文/);
  } finally {
    await done();
  }
});

test("a free article that talks about paid content or says 试试看 is not a preview", async () => {
  const { api, S, done } = await setup();
  try {
    api.state.pages.sn0 = { body: `<p>${"先试看，再决定要不要买付费内容。".repeat(10)}</p>` };
    api.state.pages.sn1 = { text: `<html><body><div id="js_content"><p>${"抱着试试看的想法。".repeat(20)}</p></div></body></html>` };
    const r = await S.run(["download", idOf(0), idOf(1), "--delay", "0"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(S.q("select status from articles order by review_id").map((x) => x.status), ["ok", "ok"]);
  } finally {
    await done();
  }
});

test("no network: said in plain words, and a network failure is never taken for a lost login", async () => {
  // logged in, but the API address is a closed port (the sandbox default)
  const S = sandbox({ WXMP_WEREAD_CLI: "" });
  try {
    const loginFile = writeLogin(S.env.WEREAD_CONFIG_DIR, { accessToken: undefined });
    const before = readFileSync(loginFile, "utf8");
    const d = await S.run(["doctor"]);
    assert.match(d.out, /\[FAIL\] 微信读书连接\s+连不上微信读书（网络不通或超时）/, d.all);
    const s = await S.run(["search", "account", "测试"]);
    assert.equal(s.code, 1, s.all);
    assert.match(s.err, /出错：连不上微信读书（网络不通或超时）/);
    assert.equal(/登录/.test(s.err), false, "a failed token renewal over a dead network is not a login problem");
    assert.equal(readFileSync(loginFile, "utf8"), before);
  } finally {
    S.cleanup();
  }
});

test("the embedded client checks its arguments before it opens the login", async () => {
  const S = sandbox({ WXMP_WEREAD_CLI: "" });
  try {
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const cli = fileURLToPath(new URL("../scripts/lib/embedded/cli.mjs", import.meta.url));
    const run = (...args) => spawnSync(process.execPath, ["--no-warnings", cli, ...args, "--json"], { encoding: "utf8", env: S.env });
    const report = (r) => JSON.parse(r.stderr.trim().split("\n").at(-1));
    assert.equal(report(run("nonsense")).code, "USAGE");
    assert.equal(report(run("public-accounts", "articles", "MP_WXS_1", "--count", "abc")).code, "USAGE");
    assert.equal(report(run("public-accounts", "read-article", "http://example.com/s/x")).code, "SOURCE_URL_INVALID");
    assert.equal(report(run("search", "books", "x", "--scope", "2")).code, "AUTH", "a well-formed command without a login");
  } finally {
    S.cleanup();
  }
});

test("login: QR flow, saved in the shared layout, and a second login keeps the device ID", async () => {
  const { S, done } = await setup({ login: null });
  try {
    const { login } = await import("../scripts/lib/embedded/api.mjs");
    const { loadCredentials } = await import("../scripts/lib/embedded/account.mjs");
    const env = { WEREAD_CONFIG_DIR: S.env.WEREAD_CONFIG_DIR };
    const seen = [];
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    let n = 0;
    const fetchImpl = async (input, init = {}) => {
      const url = new URL(String(input));
      seen.push(`${init.method ?? "GET"} ${url.host}${url.pathname}`);
      if (url.pathname === "/wxticket") return json({ signature: "sig", timeStamp: 1 });
      if (url.pathname === "/connect/sdk/qrconnect") return json({ errcode: 0, uuid: "UUID1" });
      if (url.pathname === "/connect/l/qrconnect") return json({ wx_errcode: 405, wx_code: "CODE1" });
      if (url.pathname === "/login") {
        n += 1;
        const body = JSON.parse(init.body);
        assert.equal(body.code, "CODE1");
        return json({ vid: 20002, accessToken: `LOGIN-AT-${n}`, refreshToken: `LOGIN-RT-${n}` });
      }
      throw new Error(`unexpected request ${url}`);
    };
    let qr;
    const first = await login(env, { fetchImpl, onQr: (u) => (qr = u) });
    assert.equal(qr, "https://open.weixin.qq.com/connect/confirm?uuid=UUID1");
    assert.deepEqual(seen, ["GET i.weread.qq.com/wxticket", "GET open.weixin.qq.com/connect/sdk/qrconnect", "GET long.open.weixin.qq.com/connect/l/qrconnect", "POST i.weread.qq.com/login"]);
    assert.equal(first.account, "default");
    assert.equal(first.vid, "20002");
    assert.match(first.deviceId, /^eink334691225\d{19}$/);
    const saved = loadCredentials("default", env);
    assert.deepEqual(saved, { vid: "20002", refreshToken: "LOGIN-RT-1", deviceId: first.deviceId, accessToken: "LOGIN-AT-1" });
    assert.deepEqual(JSON.parse(readFileSync(join(env.WEREAD_CONFIG_DIR, "accounts", "default", "account.json"), "utf8")), { version: 1, client: "eink" });
    const second = await login(env, { fetchImpl });
    assert.equal(second.deviceId, first.deviceId, "the same device logs in again");
    assert.equal(loadCredentials("default", env).refreshToken, "LOGIN-RT-2");
  } finally {
    await done();
  }
});
