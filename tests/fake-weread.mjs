// A local stand-in for the WeRead API and for mp.weixin.qq.com article pages, used by the tests of
// the embedded client. It speaks just enough of the protocol: the token mint, the business-code
// envelope (HTTP 200 with a negative errCode), search, the article list paged by push (with a push
// that keeps its place but has no article), article details, link lookup and the pages themselves.
// Everything in it is made up; it never leaves 127.0.0.1.
import http from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HTML = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "html");

export const ACCOUNT = "MP_WXS_7001";
export const ACCOUNT_NAME = "内置测试号";
const BIZ = Buffer.from("7001").toString("base64");
const four = (i) => String(i).padStart(4, "0");
export const CAPTCHA = "https://mp.weixin.qq.com/mp/wappoc_appmsgcaptcha?poc_token=x&target_url=y";
/** WeRead's ID of the i-th article: the account and the 22-character token of its short link, "~" for "_". */
export const idOf = (i) => `${ACCOUNT}_e${four(i)}~fake-article-abc`;
export const pathOf = (i) => `/s/e${four(i)}_fake-article-abc`;
export const shortOf = (i) => `https://mp.weixin.qq.com${pathOf(i)}`;

/** Save a WeRead login the way `wxmp login` does. */
export function writeLogin(configDir, credentials = {}) {
  const dir = join(configDir, "accounts", "default");
  mkdirSync(join(dir, "clients"), { recursive: true });
  writeFileSync(join(dir, "account.json"), `${JSON.stringify({ version: 1, client: "eink" }, null, 2)}\n`);
  const eink = { vid: "10001", refreshToken: "RT-1", deviceId: "eink3346912250000000000000000001", accessToken: "AT-1", ...credentials };
  writeFileSync(join(dir, "clients", "eink.json"), `${JSON.stringify({ version: 1, eink }, null, 2)}\n`);
  return join(dir, "clients", "eink.json");
}

/**
 * Start the stand-in. `state` can be changed by a test while it runs:
 *   accessToken / refreshToken  what the server currently accepts
 *   rotate                      a mint also issues a new refresh token
 *   fail                        { path, errCode, errMsg } answers that route with a business error;
 *                               with when: (query) => boolean, only the requests it is true for
 *   refuse                      () => boolean: send every article request to the verification
 *   drop                        (path) => boolean: break the connection instead of answering
 *   paid                        the body /mp/getpaidinfo answers with (default: HTTP 401 whatever the token,
 *                               like the real route for an article that was not bought)
 *   pages                       per article ("sn" of its link): { html: fixture file } | { body: HTML of the
 *                               body container } (both with the page's own scripts, and as data for f=json) |
 *                               { ret: the code of the data form } | { text: the whole answer } | { redirect };
 *                               with only: ({ json, short, ua }) => boolean, any other request gets the verification
 */
export async function fakeWeread() {
  const state = { vid: "10001", refreshToken: "RT-1", accessToken: "AT-1", mints: 0, rotate: false, fail: null, paid: null, pages: {}, requests: [] };
  const now = Math.floor(Date.now() / 1000);
  // 60 pushes of one article, a day apart. Push 10 lost its article but keeps its place in the list.
  const pushes = Array.from({ length: 60 }, (_, i) => ({
    reviewId: idOf(i),
    title: `内置文章第${60 - i}期`,
    createTime: now - 3600 - i * 86400,
    hole: i === 10,
    sn: `sn${i}`,
    payType: 0,
  }));
  const urlOf = (p) => `https://mp.weixin.qq.com/s?__biz=${BIZ}&mid=${3000 + Number(p.sn.slice(2))}&idx=1&sn=${p.sn}`;
  // What a real page says about itself, written the way real pages write it: the values stand in the first
  // place when the page is opened by its short link and in the second when it is opened by the long one.
  const about = (p, short) => {
    const v = (x) => (short ? `"${x}" || "" || ""` : `"" || "${x}" || ""`);
    return `<meta property="og:title" content="${p.title}" /><script>var biz = ${v(BIZ)}; var sn = ${v(p.sn)}; var mid = ${v(3000 + Number(p.sn.slice(2)))}; var idx = ${v(1)}; var ct = "${p.createTime}"; var isPaySubscribe = '${p.payType === 2 ? 1 : 0}' * 1; var isPaid = '0' * 1;</script><a href="javascript:void(0);" id="js_name"> ${ACCOUNT_NAME} </a>`;
  };
  // The data form of the same article (its link with f=json), with the fields wxmp reads.
  const dataOf = (p, page) => {
    if (page.ret !== undefined) return { base_resp: { ret: page.ret, errmsg: "" }, nick_name: ACCOUNT_NAME };
    const body = page.noBody ? "" : page.body ?? /<div[^>]*id="js_content"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/.exec(readFileSync(join(HTML, page.html), "utf8"))?.[1] ?? "";
    return { base_resp: { ret: 0, errmsg: "ok" }, title: p.title, nick_name: ACCOUNT_NAME, content_noencode: body, ori_create_time: p.createTime, bizuin: BIZ, mid: 3000 + Number(p.sn.slice(2)), idx: 1, sn: p.sn, item_show_type: 0, is_pay_subscribe: p.payType === 2 ? 1 : 0, user_info: { is_paid: 0 }, picture_page_info_list: page.pictures ?? [], desc: page.desc ?? "" };
  };
  const send = (res, status, body, headers = {}) => {
    const html = typeof body === "string";
    res.writeHead(status, { "content-type": html ? "text/html; charset=utf-8" : "application/json", ...headers });
    res.end(html ? body : JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://local");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const q = Object.fromEntries(url.searchParams);
    if (state.drop?.(url.pathname)) return req.socket.destroy(); // the connection breaks
    state.requests.push({ method: req.method, path: url.pathname, query: q, headers: req.headers, body });
    if (url.pathname === "/mp/secitptpagepub") return send(res, 200, `<html><head><link rel="stylesheet" href="//res.wx.qq.com/secitptpage/msg.css"></head><body><button>我知道了</button><script src="//res.wx.qq.com/secitptpage/template/${q.scene === "41" ? "wording" : "verify"}.js"></script></body></html>`);
    if (state.refuse?.() && /^\/s(\/|$)/.test(url.pathname)) return send(res, 302, "", { location: CAPTCHA });
    if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
      const short = url.pathname !== "/s";
      const p = pushes.find((x, i) => (short ? url.pathname === pathOf(i) : x.sn === q.sn));
      if (!p) return send(res, 200, q.f === "json" ? { ret: -2, errmsg: "input check failed!", base_resp: { ret: -2 } } : '<html><body><div class="weui-msg">参数错误</div></body></html>');
      const page = state.pages[p.sn] ?? { html: "ok.html" };
      if (page.only && !page.only({ json: q.f === "json", short, ua: req.headers["user-agent"] })) return send(res, 302, "", { location: CAPTCHA });
      if (page.redirect) return send(res, 302, "", { location: page.redirect });
      if (page.text) return send(res, 200, page.text);
      if (q.f === "json") return send(res, 200, { ...dataOf(p, page), link: short ? `${shortOf(pushes.indexOf(p))}?f=json` : `${urlOf(p).replaceAll("&", "&amp;")}&amp;chksm=ab12#rd` });
      const html = page.body ? `<html><head></head><body><div id="js_content">${page.body}</div></body></html>` : readFileSync(join(HTML, page.html ?? "ok.html"), "utf8");
      return send(res, 200, html.replace("<head>", `<head>${about(p, short)}`));
    }
    if (url.pathname === "/login" && req.method === "POST") {
      if (body?.refreshToken !== state.refreshToken) return send(res, 200, { errCode: -2012, errMsg: "登录超时" });
      state.mints += 1;
      state.accessToken = `AT-${state.mints + 1}`;
      if (state.rotate) state.refreshToken = `RT-${state.mints + 1}`;
      return send(res, 200, { vid: Number(state.vid), accessToken: state.accessToken, refreshToken: state.refreshToken });
    }
    const valid = req.headers.accesstoken === state.accessToken && req.headers.vid === state.vid;
    if (url.pathname === "/mp/getpaidinfo" && !(valid && (state.paid || state.fail?.path === url.pathname))) return send(res, 401, { errcode: -2012, errlog: "", errmsg: "登录超时" });
    if (!valid) return send(res, 200, { errCode: -2012, errMsg: "登录超时" });
    if (state.fail?.path === url.pathname && (!state.fail.when || state.fail.when(q))) return send(res, 200, { errCode: state.fail.errCode, errMsg: state.fail.errMsg ?? "simulated" });
    if (url.pathname === "/shelf/sync") return send(res, 200, { books: [] });
    if (url.pathname === "/store/search") {
      const books = [];
      if (q.scope === "2" && ACCOUNT_NAME.includes(q.keyword)) books.push({ bookInfo: { bookId: ACCOUNT, title: ACCOUNT_NAME, author: "公众号", intro: "虚构账号", cover: "" } });
      if (q.scope === "4") {
        for (const p of pushes) {
          if (!p.hole && p.title.includes(q.keyword)) books.push({ bookInfo: { bookId: ACCOUNT, title: ACCOUNT_NAME, author: "公众号", intro: "" }, mpContentInfo: { reviewId: p.reviewId, title: p.title, abstract: `${p.title}的摘要` } });
        }
      }
      const start = Number(q.maxIdx ?? 0);
      const page = books.slice(start, start + Number(q.count ?? 20)).map((b, i) => ({ ...b, searchIdx: start + i + 1 }));
      return send(res, 200, { parts: [q.keyword], books: page, hasMore: start + page.length < books.length ? 1 : 0, totalCount: books.length });
    }
    if (url.pathname === "/mp/chapters") {
      const offset = Number(q.offset ?? 0);
      const data = (q.bookId === ACCOUNT ? pushes : []) // any other account is one without articles
        .slice(offset, offset + Number(q.count))
        .filter((p) => !p.hole)
        .map((p) => ({ reviewId: p.reviewId, createTime: p.createTime, mpInfo: { title: p.title, pic_url: "", payType: p.payType } }));
      return send(res, 200, { synckey: pushes[0].createTime, clearAll: q.offset === undefined ? 1 : 0, data });
    }
    if (url.pathname === "/review/single") {
      const p = pushes.find((x) => x.reviewId === q.reviewId && !x.hole);
      if (!p) return send(res, 200, { errCode: -2003, errMsg: "review not found" });
      return send(res, 200, { reviewId: p.reviewId, review: { reviewId: p.reviewId, belongBookId: ACCOUNT, mpInfo: { doc_url: urlOf(p), title: p.title, mp_name: ACCOUNT_NAME, time: p.createTime - 600, payType: p.payType } } });
    }
    if (url.pathname === "/mp/getreviewid") {
      const link = body?.urls?.[0] ?? "";
      const p = pushes.find((x, i) => !x.hole && (link === shortOf(i) || (link.includes(`sn=${x.sn}`) && new URL(link).searchParams.get("sn") === x.sn)));
      return send(res, 200, { reviewIds: p ? [{ url: link, reviewId: p.reviewId }] : [] });
    }
    if (url.pathname === "/mp/getpaidinfo") return send(res, 200, state.paid);
    return send(res, 404, { errCode: -1, errMsg: "no such route" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    pushes,
    urlOf,
    /** Requests seen so far, optionally only those to one path. */
    seen: (path) => (path ? state.requests.filter((r) => r.path === path) : state.requests),
    close: () => new Promise((resolve) => server.close(resolve)),
    /** The network goes down: nothing answers at this address any more until `up()`. */
    down() {
      server.close();
      server.closeAllConnections();
    },
    up: () => new Promise((resolve) => server.listen(port, "127.0.0.1", resolve)),
  };
}
