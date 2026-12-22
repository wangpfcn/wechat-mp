// What an article page says about itself. Besides the body, the page carries everything a download
// needs (title, account, publish time, the parts of the long link, whether it is a paid article), so
// one request, the page, is enough: WeRead does not have to be asked about each article.

const decode = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function signedLongUrl(raw) {
  const s = decode(String(raw ?? "")).trim();
  if (!/^https?:\/\/mp\.weixin\.qq\.com\/s\?/i.test(s)) return undefined;
  let u;
  try {
    u = new URL(s);
  } catch {
    return undefined;
  }
  if (u.pathname !== "/s" || !["__biz", "mid", "idx", "sn", "chksm"].every((k) => u.searchParams.get(k))) return undefined;
  return s
    .replace(/#.*$/, "")
    .replace(/^http:/i, "https:")
    .replace(/([?&])f=json(?:&|$)/i, (m, p) => (p === "?" && m.endsWith("&") ? "?" : m.endsWith("&") ? "&" : ""))
    .replace(/[?&]$/, "");
}
export const metaContent = (html, name) => {
  const tag = html.match(new RegExp(`<meta\\b[^>]*(?:property|name)\\s*=\\s*["']${name}["'][^>]*>`, "i"))?.[0];
  const value = tag?.match(/\scontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  return decode(value?.[1] ?? value?.[2] ?? "").replace(/\\x0a|\\n/g, "\n").trim();
};

/**
 * { title, accountName, publishedAt, longUrl, unpaid }; what the page does not say is undefined.
 * publishedAt is the time readers see on the page (epoch seconds). `unpaid` is true for a paid article
 * the reader has not bought and false for any other.
 */
export function pageInfo(html) {
  const src = String(html ?? "");
  // Only the page's own scripts: an article may well quote code such as `var biz = "…"` in its body.
  const scripts = [...src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  // Values are written with fallbacks, and which place is filled depends on the link the page was opened
  // by: `var biz = "X" || ""` by a short link, `var biz = "" || "X"` by a long one.
  const js = (name) => {
    const list = new RegExp(`\\bvar\\s+${name}\\s*=\\s*((?:(["'])[^"'\\n]*\\2\\s*(?:\\|\\|\\s*)?)+)`).exec(scripts)?.[1] ?? "";
    return [...list.matchAll(/(["'])(.*?)\1/g)].map((m) => m[2]).find(Boolean);
  };
  const [biz, mid, idx, sn] = ["biz", "mid", "idx", "sn"].map(js);
  // Other accounts named on the page (cards, recommendations) come after the article's own.
  const name = /\bid\s*=\s*["']js_name["'][^>]*>([^<]*)</.exec(src)?.[1]?.trim() || /\bnick_name\s*:\s*'([^'\n]*)'/.exec(scripts)?.[1];
  const time = Number(js("ct"));
  const paid = js("isPaySubscribe");
  return {
    title: metaContent(src, "og:title") || undefined,
    accountName: name ? decode(name) : undefined,
    publishedAt: time > 0 ? time : undefined,
    longUrl: biz && mid && idx && sn ? `https://mp.weixin.qq.com/s?__biz=${biz}&mid=${mid}&idx=${idx}&sn=${sn}` : undefined,
    unpaid: paid === undefined ? undefined : paid === "1" && js("isPaid") !== "1",
  };
}

/**
 * The same, from the data form of an article (its link with f=json): { ret, info, html }. `ret` is
 * 0 for an article, 1 for one that was deleted, 9 for one its author no longer shows, -2 for a link that
 * belongs to none. `html` is the body container as the page would have it. A picture post has plain text
 * for a body, one paragraph per line, and its pictures in a list of their own. Asked for by a long link,
 * the data also holds that link with its signature.
 */
export function dataInfo(data) {
  const ret = data?.base_resp?.ret ?? data?.ret;
  if (ret !== 0) return { ret };
  const text = (v) => (typeof v === "string" && v.trim() ? decode(v).trim() : undefined);
  const time = Number(data.ori_create_time || data.create_timestamp || data.ori_send_time);
  let body = typeof data.content_noencode === "string" ? data.content_noencode : "";
  if (body.trim() && !/<(?:p|div|section|br|table|h\d|ul|ol|blockquote|img|pre)\b/i.test(body)) {
    body = body.split(/\r?\n/).filter((l) => l.trim()).map((l) => `<p>${escapeHtml(l.trim())}</p>`).join("");
  }
  // Their addresses are escaped twice; one level is right inside an attribute.
  const pictures = (Array.isArray(data.picture_page_info_list) ? data.picture_page_info_list : []).map((p) => p?.cdn_url).filter((u) => typeof u === "string" && /^https?:/.test(u));
  if (pictures.length && !/<img\b/i.test(body)) body += pictures.map((u) => `<p><img data-src="${u.replaceAll("&amp;amp;", "&amp;").replaceAll('"', "&quot;")}"></p>`).join("");
  const { bizuin, mid, idx, sn } = data;
  const signed = signedLongUrl(data.link);
  return {
    ret,
    info: {
      title: text(data.title),
      accountName: text(data.nick_name),
      publishedAt: time > 0 ? time : undefined,
      longUrl: signed ?? (bizuin && mid && idx && sn ? `https://mp.weixin.qq.com/s?__biz=${bizuin}&mid=${mid}&idx=${idx}&sn=${sn}` : undefined),
      unpaid: data.is_pay_subscribe === undefined ? undefined : Number(data.is_pay_subscribe) === 1 && Number(data.user_info?.is_paid) !== 1,
    },
    html: body.trim() ? `<div id="js_content">${body}</div>` : "",
  };
}
