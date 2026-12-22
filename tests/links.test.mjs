import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sandbox, MOCK, WORLD } from "./helpers.mjs";
import { articleLinks, reviewIdOf } from "../scripts/lib/links.mjs";

const id = "MP_WXS_1002_ab~def-gh~klmnopqrstuv";
const shortUrl = "https://mp.weixin.qq.com/s/ab_def-gh_klmnopqrstuv";
const unsigned = "https://mp.weixin.qq.com/s?__biz=MTAwMg==&mid=1001&idx=1&sn=abcd&scene=58&subscene=0";
const longUrl = "https://mp.weixin.qq.com/s?__biz=MTAwMg==&mid=1001&idx=1&sn=abcd&chksm=ab12#rd";

test("links preserve signed queries, hyphens and each underscore", () => {
  assert.deepEqual(articleLinks(id, shortUrl, longUrl), { shortUrl, longUrl, rawLong: longUrl });
  assert.deepEqual(articleLinks(id, unsigned, longUrl), { shortUrl, longUrl, rawLong: longUrl }, "the signed one, wherever it stands");
  assert.deepEqual(articleLinks(id, unsigned), { shortUrl, longUrl: "", rawLong: unsigned }, "a browser is sent to the verification by this one");
  assert.deepEqual(articleLinks(id), { shortUrl, longUrl: "", rawLong: "" });
  assert.deepEqual(articleLinks("invalid", "https://example.org/s/ab_def-gh_klmnopqrstuv"), { shortUrl: "", longUrl: "", rawLong: "" });
  assert.equal(articleLinks(id, longUrl.replace("&sn=abcd", "")).longUrl, "");
  assert.equal(articleLinks("legacy", shortUrl + "?scene=1").shortUrl, shortUrl);
  assert.equal(reviewIdOf("MP_WXS_1002", shortUrl), id, "and back: account + short link = article ID");
  assert.equal(reviewIdOf("MP_WXS_1002", shortUrl + "?scene=1#rd"), id);
  assert.equal(reviewIdOf("MP_WXS_1002", "https://example.org/s/ab_def-gh_klmnopqrstuv"), undefined);
  assert.equal(reviewIdOf(undefined, shortUrl), undefined);
  assert.equal(reviewIdOf("MP_WXS_1002", longUrl), undefined);
  assert.equal(articleLinks(id, " http://mp.weixin.qq.com/s?__biz=MTAwMg==&mid=1001&idx=1&sn=abcd&chksm=ab12 \n").longUrl, "https://mp.weixin.qq.com/s?__biz=MTAwMg==&mid=1001&idx=1&sn=abcd&chksm=ab12");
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

const signedUrl = async (S) => `${(await S.mock(["review", "single", id])).review.mpInfo.doc_url}&chksm=ab12`;
const cells = (file) => readFileSync(file, "utf8").split("\r\n")[1].slice(1, -1).split('","');

test("every link handed out opens in a browser; long links are found without WeRead, once", async t => {
  const S = setup(t);
  await S.run(["sync", "--account", "MP_WXS_1002", "--page-delay", "0"]);
  const file = join(S.dir, "urls.csv");
  const count = S.calls().length;
  await S.run(["export", "--out", file]);
  assert.deepEqual(cells(file).slice(9, 11), [shortUrl, shortUrl], "no long link known: the short one, and nothing asked");
  assert.equal(S.calls().length, count);
  const url = await signedUrl(S);
  const res = await S.run(["export", "--resolve-links", "--out", file]);
  assert.equal(res.code, 0, res.all);
  assert.deepEqual(S.calls().slice(count).map((c) => c.slice(0, 2).join(" ")), ["public-accounts read-article", "public-accounts read-article"]);
  assert.deepEqual(cells(file).slice(9, 11), [url, shortUrl]);
  const list = await S.run(["list", "--resolve-links"]);
  assert.ok(list.out.includes("长链接 " + url) && list.out.includes("短链接 " + shortUrl), list.all);
  assert.equal(S.calls().length, count + 2, "remembered");
  assert.ok(!(await S.run(["list"])).out.includes("长链接"), "only shown where it is asked for");
});

test("fetch, refix and download: the source in the Markdown is a link that opens", async t => {
  const S = setup(t);
  const plain = (await S.mock(["review", "single", id])).review.mpInfo.doc_url;
  const source = () => /^source: (.*)\nsource_short: (.*)$/m.exec(readFileSync(join(S.env.WXMP_HOME, S.q("select md_path from articles")[0].md_path), "utf8")).slice(1);
  for (const args of [["fetch", plain, "--delay", "0"], ["refix", id], ["download", id, "--force", "--delay", "0"], ["fetch", shortUrl, "--delay", "0"]]) {
    const res = await S.run(args);
    assert.equal(res.code, 0, res.all);
    assert.ok(res.out.includes(shortUrl) && !res.out.includes("长链接"), res.all);
    assert.deepEqual(source(), [shortUrl, shortUrl], args[0]);
  }
  assert.deepEqual(S.calls().map((c) => c[1]), ["resolve-article", "read-article", "read-article", "read-article"], "only a long link is looked up in WeRead");
  // its parts came with the article: one more request for the signature, and refix puts it in
  await S.run(["list", "--resolve-links"]);
  assert.equal(S.calls().length, 5);
  await S.run(["refix", id]);
  assert.deepEqual(source(), [await signedUrl(S), shortUrl]);
});

test("article search stays untracked with --resolve-links, sync remembers the links", async t => {
  const S = setup(t);
  const url = await signedUrl(S);
  const res = await S.run(["search", "article", "快讯", "--resolve-links"]);
  assert.ok(res.out.includes(shortUrl) && res.out.includes(url), res.all);
  assert.equal(S.q("select doc_url from articles")[0].doc_url, null);
  const sync = await S.run(["sync", "--account", "MP_WXS_1002", "--resolve-links", ...["--page-delay", "0"]]);
  assert.equal(sync.code, 0, sync.all);
  assert.equal(S.q("select doc_url from articles")[0].doc_url, url);
});

test("imported raw article: a signed long link is kept, any other gives way to the short one", async t => {
  for (const [sourceUrl, source] of [[longUrl, longUrl], [unsigned, shortUrl]]) {
    const S = setup(t);
    const file = join(S.dir, "article.json");
    writeFileSync(file, JSON.stringify({ reviewId: id, sourceUrl, sourceSha256: "f".repeat(64),
      title: "导入测试", markdown: "## 导入测试\\n\\n" + "正文测试".repeat(100) }));
    const res = await S.run(["import", file]);
    assert.equal(res.code, 0, res.all);
    const md = readFileSync(join(S.env.WXMP_HOME, S.q("select md_path from articles")[0].md_path), "utf8");
    assert.ok(md.includes(`source: ${source}\nsource_short: ${shortUrl}\n`), md.slice(0, 600));
    assert.equal(S.calls().length, 0);
  }
});

test("an external weread-omni is still given long links, looked up in WeRead", async t => {
  const S = setup(t);
  const root = join(S.dir, "ext");
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "weread-omni", version: "9.9.9", type: "module" }));
  writeFileSync(join(root, "dist", "cli.js"), `await import(${JSON.stringify(pathToFileURL(MOCK).href)});`);
  const env = { WXMP_WEREAD_CLI: "", WXMP_WEREAD_ROOT: root };
  const url = (await S.mock(["review", "single", id])).review.mpInfo.doc_url;
  const res = await S.run(["download", id, "--delay", "0"], env);
  assert.equal(res.code, 0, res.all);
  assert.deepEqual(S.calls().map((c) => c.slice(0, 3)), [["review", "single", id], ["public-accounts", "read-article", url]]);
  assert.ok(S.q("select doc_url from articles")[0].doc_url.startsWith(url));
});
