// What a page says about itself (scripts/lib/page.mjs). The pages here are made up; the way the values are
// written copies real pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dataInfo, pageInfo } from "../scripts/lib/page.mjs";

const page = ({ vars, name = "示例研究所", title = "示例标题", body = "<p>正文</p>", tail = "" }) => `<!DOCTYPE html><html><head>
<meta name="author" content="另一个号" /><meta property="og:title" content="${title}" />
<script>window.cgiDataNew = { user_name: 'gh_0000000000', nick_name: '脚本里的号名', title: 'x' }; var opt = {}; ${vars}</script></head>
<body><h1 id="activity-name">${title}</h1><a href="javascript:void(0);" class="wx_tap_link" id="js_name"> ${name} </a>
<div id="js_content">${body}</div>
<script>var biz = opt.biz || window.biz; var sn = opt.sn || window.sn; nickname = '卡片里的号'; ${tail}</script></body></html>`;

const SHORT = `var biz = "MTAwMQ==" || ""; var sn = "abcd" || "" || ""; var mid = "1001" || "" || ""; var idx = "2" || "" || ""; var ct = "1793900000"; var isPaySubscribe = '0' * 1; var isPaid = '0' * 1;`;
const LONG = `var biz = "" || "MTAwMQ=="; var sn = "" || "abcd" || ""; var mid = "" || "1001" || ""; var idx = "" || "2" || ""; var ct = "1793900000"; var isPaySubscribe = '0' * 1; var isPaid = '0' * 1;`;
const EXPECTED = { title: "示例标题", accountName: "示例研究所", publishedAt: 1793900000, longUrl: "https://mp.weixin.qq.com/s?__biz=MTAwMQ==&mid=1001&idx=2&sn=abcd", unpaid: false };

test("a page opened by its short link and by its long link says the same", () => {
  assert.deepEqual(pageInfo(page({ vars: SHORT })), EXPECTED);
  assert.deepEqual(pageInfo(page({ vars: LONG })), EXPECTED);
});

test("code quoted in the article and accounts on cards are not taken for the page's own", () => {
  const body = `<pre><code>var biz = "OTk5OQ=="; var mid = "1"; var idx = "1"; var sn = "x"; var ct = "1"; var isPaySubscribe = '1';</code></pre><a id="js_name_2">别的号</a>`;
  assert.deepEqual(pageInfo(page({ vars: "", body })), { title: "示例标题", accountName: "示例研究所", publishedAt: undefined, longUrl: undefined, unpaid: undefined });
  assert.deepEqual(pageInfo(page({ vars: SHORT, body })), EXPECTED);
});

test("titles and names are decoded once; the name falls back to the page's data", () => {
  const info = pageInfo(page({ vars: SHORT, title: "A&amp;B：&quot;示例&quot; &amp;lt;b&amp;gt;", name: "甲&amp;乙" }));
  assert.equal(info.title, 'A&B："示例" &lt;b&gt;');
  assert.equal(info.accountName, "甲&乙");
  assert.equal(pageInfo(page({ vars: SHORT, name: "" })).accountName, "脚本里的号名");
});

test("paid: true only for a paid article that was not bought", () => {
  const flags = (sub, bought) => SHORT.replace("isPaySubscribe = '0'", `isPaySubscribe = '${sub}'`).replace("isPaid = '0'", `isPaid = '${bought}'`);
  assert.equal(pageInfo(page({ vars: flags("1", "0") })).unpaid, true);
  assert.equal(pageInfo(page({ vars: flags("1", "1") })).unpaid, false);
  assert.equal(pageInfo(page({ vars: flags("", "") })).unpaid, undefined, "a page that does not say");
});

test("a page that says nothing gives nothing, and never throws", () => {
  const nothing = { title: undefined, accountName: undefined, publishedAt: undefined, longUrl: undefined, unpaid: undefined };
  for (const html of ["", undefined, null, "<html>参数错误</html>", '<script>var ct = ""; var biz = "" || "";</script>']) assert.deepEqual(pageInfo(html), nothing);
  assert.equal(pageInfo(page({ vars: SHORT.replace('var sn = "abcd"', 'var sn = ""') })).longUrl, undefined, "no long link without sn");
});

test("the data form says the same, with a signed link where it was asked for by a long one", () => {
  const data = { base_resp: { ret: 0 }, title: "A&amp;B", nick_name: "示例研究所", content_noencode: "<p>正文</p>", ori_create_time: 1793900000, bizuin: "MTAwMQ==", mid: 1001, idx: 2, sn: "abcd", is_pay_subscribe: 0, user_info: { is_paid: 0 }, link: "https://mp.weixin.qq.com/s/ab_def-gh_klmnopqrstuv?f=json" };
  assert.deepEqual(dataInfo(data).info, { ...EXPECTED, title: "A&B" });
  assert.equal(dataInfo(data).html, '<div id="js_content"><p>正文</p></div>');
  const signed = "http://mp.weixin.qq.com/s?__biz=MTAwMQ==&amp;mid=1001&amp;idx=2&amp;sn=abcd&amp;chksm=ab12#rd";
  assert.equal(dataInfo({ ...data, link: signed }).info.longUrl, "https://mp.weixin.qq.com/s?__biz=MTAwMQ==&mid=1001&idx=2&sn=abcd&chksm=ab12");
  assert.equal(dataInfo({ ...data, is_pay_subscribe: 1 }).info.unpaid, true);
  assert.equal(dataInfo({ ...data, is_pay_subscribe: 1, user_info: { is_paid: 1 } }).info.unpaid, false);
  assert.deepEqual(dataInfo({ ret: -2, base_resp: { ret: -2 } }), { ret: -2 });
  assert.deepEqual(dataInfo({ base_resp: { ret: 9 }, nick_name: "x" }), { ret: 9 });
  assert.deepEqual(dataInfo(null), { ret: undefined });
  // Plain-text picture post escapes angle brackets and rejects empty chksm
  const pic = dataInfo({ ...data, content_noencode: "a < b > c\n</div>保留后面", link: "http://mp.weixin.qq.com/s?f=json&__biz=MTAwMQ==&mid=1001&idx=2&sn=abcd&chksm=" });
  assert.equal(pic.html, '<div id="js_content"><p>a &lt; b &gt; c</p><p>&lt;/div&gt;保留后面</p></div>');
  assert.equal(pic.info.longUrl, "https://mp.weixin.qq.com/s?__biz=MTAwMQ==&mid=1001&idx=2&sn=abcd");
});
