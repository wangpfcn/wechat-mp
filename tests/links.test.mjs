import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sandbox, WORLD } from "./helpers.mjs";
import { articleLinks } from "../scripts/lib/links.mjs";

const id = "MP_WXS_1002_ab~def-gh~klmnopqrstuv";
const shortUrl = "https://mp.weixin.qq.com/s/ab_def-gh_klmnopqrstuv";
const longUrl = "https://mp.weixin.qq.com/s?__biz=MTAwMg==&mid=1001&idx=1&sn=abcd&scene=58&subscene=0";

test("links preserve signed queries, hyphens and each underscore", () => {
  assert.deepEqual(articleLinks(id, shortUrl, longUrl), { shortUrl, longUrl });
  assert.deepEqual(articleLinks(id, longUrl), { shortUrl, longUrl });
  assert.deepEqual(articleLinks(id), { shortUrl, longUrl: "" });
  assert.deepEqual(articleLinks("invalid", "https://example.org/s/ab_def-gh_klmnopqrstuv"), { shortUrl: "", longUrl: "" });
  assert.equal(articleLinks(id, longUrl.split("&sn")[0]).longUrl, "");
  assert.equal(articleLinks("legacy", shortUrl + "?scene=1").shortUrl, shortUrl);
});

function setup(t) {
  const S = sandbox();
  t.after(() => S.cleanup());
  const world = JSON.parse(readFileSync(WORLD, "utf8"));
  const art = world.articles.find(a => a.reviewId === "MP_WXS_1002_ok0001");
  mkdirSync(join(S.dir, "html"));
  copyFileSync(join(dirname(WORLD), "html", art.html), join(S.dir, "html", art.html));
  S.env.WXMP_MOCK_WORLD = join(S.dir, "world.json");
  writeFileSync(S.env.WXMP_MOCK_WORLD, JSON.stringify({ accounts: world.accounts, articles: [{ ...art, reviewId: id }] }));
  return S;
}

test("old rows export offline, resolve once and reuse both links", async t => {
  const S = setup(t);
  const sync = await S.run(["sync", "--account", "MP_WXS_1002", "--page-delay", "0"]);
  assert.equal(sync.code, 0, sync.all);
  const file = join(S.dir, "urls.csv");
  const count = S.calls().length;
  const exp = await S.run(["export", "--out", file]);
  assert.equal(exp.code, 0, exp.all);
  assert.ok(readFileSync(file, "utf8").includes(shortUrl));
  assert.equal(S.calls().length, count);
  const res = await S.run(["export", "--resolve-links", "--out", file]);
  assert.equal(res.code, 0, res.all);
  const url = S.q("select doc_url from articles")[0].doc_url;
  assert.ok(url?.includes("&sn="));
  const csv = readFileSync(file, "utf8");
  assert.ok(csv.includes(url) && csv.includes(shortUrl));
  const list = await S.run(["list", "--resolve-links"]);
  assert.ok(list.out.includes(url) && list.out.includes(shortUrl), list.all);
  assert.equal(S.calls().length, count + 1);
});

test("fetch, refix and download retain the same pair in Markdown", async t => {
  const S = setup(t);
  const url = (await S.mock(["review", "single", id])).review.mpInfo.doc_url;
  for (const args of [["fetch", url, "--delay", "0"], ["refix", id], ["download", id, "--force", "--delay", "0"]]) {
    const res = await S.run(args);
    assert.equal(res.code, 0, res.all);
    assert.ok(res.out.includes(url) && res.out.includes(shortUrl), res.all);
    const file = S.q("select md_path from articles")[0].md_path;
    const md = readFileSync(join(S.env.WXMP_HOME, file), "utf8");
    assert.ok(md.includes("source: " + url) && md.includes("source_short: " + shortUrl));
  }
});

test("article search stays untracked, sync fills missing links", async t => {
  const S = setup(t);
  const res = await S.run(["search", "article", "快讯", "--resolve-links"]);
  assert.ok(res.out.includes(shortUrl) && res.out.includes("&sn="), res.all);
  assert.equal(S.q("select doc_url from articles")[0].doc_url, null);
  const sync = await S.run(["sync", "--account", "MP_WXS_1002", "--resolve-links", "--page-delay", "0"]);
  assert.equal(sync.code, 0, sync.all);
  assert.ok(S.q("select doc_url from articles")[0].doc_url.includes("&sn="));
});

test("imported raw article produces both URLs without a network lookup", async t => {
  const S = setup(t);
  const file = join(S.dir, "article.json");
  writeFileSync(file, JSON.stringify({ reviewId: id, sourceUrl: longUrl, sourceSha256: "f".repeat(64),
    title: "导入测试", markdown: "## 导入测试\\n\\n" + "正文测试".repeat(100) }));
  const res = await S.run(["import", file]);
  assert.equal(res.code, 0, res.all);
  const md = readFileSync(join(S.env.WXMP_HOME, S.q("select md_path from articles")[0].md_path), "utf8");
  assert.ok(md.includes(longUrl) && md.includes(shortUrl));
  assert.equal(S.calls().length, 0);
});
