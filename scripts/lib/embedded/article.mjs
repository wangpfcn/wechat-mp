// Download of one article page from mp.weixin.qq.com. The link checks, the manual redirect handling
// and the limits follow weread-omni 0.1.2 (dist/public-accounts.js, MIT, Teng Lin). Unlike weread-omni
// nothing is extracted or judged here: the caller gets the page as it came, and decides from the body
// container (#js_content) whether it is an article, a verification page or something else.
import { createHash } from "node:crypto";
import { einkDevice } from "../../vendor/weread-omni/device-ua.js";
import { AuthError, TransportError } from "../../vendor/weread-omni/errors.js";
import { dataInfo, metaContent, pageInfo } from "../page.mjs";

// The page is close to a megabyte on the wire, which takes a while on a poor connection.
const TIMEOUT_MS = { json: 20_000, page: 50_000 };
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
/**
 * Who the page is asked as. The e-ink reader is the first choice: in tests on real articles (December
 * 2026) it got the page by any link, while WeChat's own browser and desktop Chrome were sent to the
 * verification page for a long link without its signature (chksm). The other two are for a short link
 * the e-ink reader was refused.
 */
export const IDENTITIES = {
  eink: { accept: "text/html,application/xhtml+xml", "user-agent": einkDevice().userAgent },
  wechat: {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "zh-CN,zh-Hans;q=0.9",
    referer: "https://mp.weixin.qq.com/",
    "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.40(0x18002823) NetType/WIFI Language/zh_CN",
  },
  chrome: {
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "accept-language": "zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7",
    "upgrade-insecure-requests": "1",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
  },
};
// For pages that do not say whether they are paid; "试试看" (give it a try) is not "试看" (preview).
const PAYWALL_CONTENT = /(?:付费后阅读|购买后阅读|付费内容|(?<!试)试看)/;
// Pages WeChat serves in place of an article that is gone.
const REMOVED_CONTENT = /该内容已被发布者删除|此内容因违规无法查看|此内容被投诉且经审核涉嫌侵权|此帐号已被屏蔽|该公众号已迁移|内容已被删除/;
// The page of an article its author no longer shows to the public is an empty shell running this script.
const PRIVATE_PAGE = /\/js\/assets\/private(?:-legacy)?\./;
// WeChat's own notice that something cannot be viewed, reached by a redirect to NOTICE_PATH. Its wording is
// put in by a script, so the page does not tell why: seen for an article that was taken down.
const NOTICE_PATH = "/mp/secitptpagepub";
const NOTICE_PAGE = /secitptpage\/(?:template\/)?wording/;
// A verification or "too many requests" page: what it loads, or what it says to the reader.
const CHALLENGE_PAGE = /secitptpage\/(?:template\/)?verify|appmsgcaptcha/;
const CHALLENGE_TEXT = /环境异常|(?:访问|操作)(?:过于)?频繁/;
// A refusal that passes: the same request goes through a few seconds later.
const BUSY_TEXT = /未知错误，请稍后再试|系统繁忙|系统错误/;
const HAS_BODY = /\sid\s*=\s*["']?js_content["'\s>]/i;
/** `payType` 2 marks protected content: the entitlement endpoint is asked before the public page. */
const PAID_ARTICLE_PAY_TYPE = 2;
/** What WeRead answers when the user has to do something first: a human verification, a pause. */
const WANTS_USER = new Set([-2041, -2010]);

/** A failure of the page download, with a code wxmp knows (SOURCE_...). */
export class SourceFailure extends Error {
  constructor(code, message, status, options) {
    super(message, options);
    this.code = code;
    this.status = status;
  }
}

/** Only HTTPS mp.weixin.qq.com/s links without credentials or a port; the #fragment is dropped. */
export function sourceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new SourceFailure("SOURCE_URL_INVALID", "article source URL is invalid", undefined, { cause });
  }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1] ?? "";
  if (
    value !== value.trim() ||
    authority.includes("@") ||
    url.protocol !== "https:" ||
    url.hostname !== "mp.weixin.qq.com" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    (url.pathname !== "/s" && !url.pathname.startsWith("/s/"))
  ) {
    throw new SourceFailure("SOURCE_URL_INVALID", "article source must be an HTTPS mp.weixin.qq.com/s URL without credentials or a custom port");
  }
  url.hash = "";
  return url;
}

async function readBytes(response) {
  const declared = response.headers.get("content-length");
  const tooLarge = () => new SourceFailure("SOURCE_TOO_LARGE", `article source exceeds ${MAX_SOURCE_BYTES} bytes`);
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_SOURCE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.byteLength > MAX_SOURCE_BYTES - total) {
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(next.value);
      total += next.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * GET the page, following at most three redirects by hand so every hop is checked. `as` names one of
 * the IDENTITIES; whichever it is, no cookie and no WeRead token ever goes to mp.weixin.qq.com.
 * `origin` (tests only) sends the request to another host; the link itself is still checked as given.
 */
export async function fetchPage(initial, { fetchImpl = fetch, signal, origin, as = "eink" } = {}) {
  let current = initial;
  for (let redirects = 0; ; redirects++) {
    const target = origin ? new URL(current.pathname + current.search, origin) : current;
    let response;
    try {
      response = await fetchImpl(target, { redirect: "manual", signal, headers: IDENTITIES[as] });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new SourceFailure("SOURCE_FETCH_FAILED", "article source fetch failed", undefined, { cause });
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (redirects >= 3) throw new SourceFailure("SOURCE_REDIRECT_LIMIT", "article source exceeded three redirects");
      if (!location) throw new SourceFailure("SOURCE_REDIRECT_INVALID", "article redirect has no location");
      let next;
      try {
        const authority = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)/i.exec(location)?.[1] ?? "";
        if (location !== location.trim() || authority.includes("@")) throw new TypeError("redirect contains credentials or whitespace");
        next = new URL(location, current);
      } catch (cause) {
        throw new SourceFailure("SOURCE_REDIRECT_INVALID", "article redirect target is not allowed", undefined, { cause });
      }
      if (next.hostname === "mp.weixin.qq.com" && next.pathname === "/mp/wappoc_appmsgcaptcha") {
        throw new SourceFailure("SOURCE_WECHAT_CHALLENGE", "WeChat asked for verification instead of serving the article; open the article URL in a browser to complete it", response.status);
      }
      try {
        // The notice page is read to see which one it is; any other place but an article is refused.
        current = next.origin === current.origin && next.pathname === NOTICE_PATH ? next : sourceUrl(next.href);
      } catch (cause) {
        throw new SourceFailure("SOURCE_REDIRECT_INVALID", "article redirect target is not allowed", undefined, { cause });
      }
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 403 || response.status === 429) throw new SourceFailure("SOURCE_WECHAT_CHALLENGE", `WeChat refused the request (HTTP ${response.status})`, response.status);
      throw new SourceFailure("SOURCE_HTTP_ERROR", `article source returned HTTP ${response.status}`, response.status);
    }
    return { bytes: await readBytes(response), url: current };
  }
}

/**
 * Read one article.
 *
 * `form` is "json" (default) or "page". The same link with f=json answers with the article as data: the
 * body and everything the page would show about it, about 15 KB instead of 900 KB, with the same text
 * (checked against stored pages from 2018 to 2026). The page itself is for what the data form does not
 * answer.
 *
 * Returns { sourceUrl, sourceHtml, sourceSha256, status ("readable" | "partial"), markdown, info, diagnostics }.
 * `markdown` is only a stand-in for pages without the standard body container: the page's own summary
 * (og:description), or null. `info` is what the page says about itself (pageInfo). A page that says the
 * article was removed, asks for verification or is an error message is a failure with its own code.
 */
export async function readArticlePage(api, link, { payType, env = process.env, fetchImpl = fetch, as, form = "json" } = {}) {
  let page = sourceUrl(link);
  const diagnostics = [];
  let html;
  let bytes;
  let paidInFull = false;
  if (payType === PAID_ARTICLE_PAY_TYPE) {
    try {
      const entry = await api.paidContent(page.href);
      if (entry.ispaid === true && typeof entry.content === "string" && entry.content.length > 0) {
        // The authorized body. It is wrapped in the standard container when it comes without one.
        html = HAS_BODY.test(entry.content) ? entry.content : `<div id="js_content">${entry.content}</div>`;
        bytes = Buffer.from(html, "utf8");
        paidInFull = true;
      } else if (typeof entry.url === "string" && entry.url.length > 0) {
        try {
          page = sourceUrl(entry.url);
        } catch {
          /* a substitute link that fails the checks is ignored; the original link still stands */
        }
      }
    } catch (cause) {
      // A broken connection is no answer, nor is a verification, a pause or a login that WeRead wants
      // first: the article may well have been bought, so it is not passed off as a preview.
      if (cause instanceof AuthError || cause instanceof TransportError || WANTS_USER.has(cause?.errCode)) throw cause;
      // Otherwise the public page is still worth reading: it is what a reader without the purchase sees.
      diagnostics.push({ code: "PAID_LOOKUP_FAILED", message: `paid article lookup failed: ${cause?.message ?? cause}` });
    }
  }
  const open = async (url) => {
    const signal = AbortSignal.timeout(TIMEOUT_MS[form] ?? 30_000);
    try {
      return await fetchPage(url, { fetchImpl, signal, origin: env.WXMP_WEREAD_ARTICLE_ORIGIN || undefined, as });
    } catch (cause) {
      if (cause instanceof SourceFailure) throw cause;
      throw new SourceFailure(signal.aborted ? "SOURCE_TIMEOUT" : "SOURCE_FETCH_FAILED", signal.aborted ? "article source timed out" : `article source fetch failed: ${cause?.message ?? cause}`, undefined, { cause });
    }
  };
  if (html === undefined && form === "json") {
    const url = new URL(page);
    url.searchParams.set("f", "json");
    const got = await open(url);
    const text = got.bytes.toString("utf8");
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // An HTML answer: a verification page is recognised below, like any other page.
      bytes = got.bytes;
      html = text;
    }
    if (data !== undefined) {
      const { ret, info, html: body } = dataInfo(data);
      if (ret === 1) throw new SourceFailure("SOURCE_REMOVED", "the article was deleted by its author");
      if (ret === 9) throw new SourceFailure("SOURCE_PRIVATE", "the author no longer shows the article to the public");
      if (ret === -2) throw new SourceFailure("SOURCE_NOT_FOUND", "no article has this link");
      if (ret !== 0) throw new SourceFailure("SOURCE_NO_DATA", `WeChat answered ret=${ret} for the article`);
      // An article without a body: a kind whose content is elsewhere, or fields that were renamed. Either
      // way the page has to be looked at, or a whole batch might be stored as nothing but summaries.
      if (!body) throw new SourceFailure("SOURCE_NO_DATA", "the data of the article holds no body");
      const paywall = (payType ?? 0) > 0 || info.unpaid === true;
      if (paywall) diagnostics.push({ code: "SOURCE_PAYWALL_PREVIEW", message: "article source exposes a paywall preview" });
      return {
        sourceUrl: page.href,
        sourceHtml: body,
        sourceSha256: createHash("sha256").update(got.bytes).digest("hex"),
        status: paywall ? "partial" : "readable",
        markdown: null,
        info,
        diagnostics,
      };
    }
  }
  if (html === undefined) {
    const got = await open(page);
    page = got.url;
    bytes = got.bytes;
    html = bytes.toString("utf8");
  }
  const hasBody = HAS_BODY.test(html);
  const summary = hasBody ? null : metaContent(html, "og:description") || metaContent(html, "description") || null;
  if (!hasBody) {
    // The notice comes first: its scripts hold every wording there is, whichever one is shown.
    if (NOTICE_PAGE.test(html)) throw new SourceFailure("SOURCE_NOTICE", "WeChat says the article cannot be viewed");
    const removed = html.match(REMOVED_CONTENT)?.[0];
    if (removed) throw new SourceFailure("SOURCE_REMOVED", `the article is no longer available (${removed})`);
    if (PRIVATE_PAGE.test(html)) throw new SourceFailure("SOURCE_PRIVATE", "the author no longer shows the article to the public");
    // Page scripts may hold such messages for later use; only what the page shows counts.
    const shown = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
    if (CHALLENGE_PAGE.test(html) || CHALLENGE_TEXT.test(shown)) throw new SourceFailure("SOURCE_WECHAT_CHALLENGE", "WeChat asked for verification instead of serving the article");
    if (BUSY_TEXT.test(shown)) throw new SourceFailure("SOURCE_BUSY", "WeChat answered with a temporary error");
    // Nothing of an article and nothing known: a new kind of refusal for all we can tell, so it must not
    // pass for an empty article.
    if (!summary) throw new SourceFailure("SOURCE_UNEXPECTED", "WeChat answered with a page that is not an article");
  }
  const info = pageInfo(html);
  const paywall = !paidInFull && ((payType ?? 0) > 0 || (info.unpaid ?? PAYWALL_CONTENT.test(html)));
  if (paywall) diagnostics.push({ code: "SOURCE_PAYWALL_PREVIEW", message: "article source exposes a paywall preview" });
  return {
    sourceUrl: page.href,
    sourceHtml: html,
    sourceSha256: createHash("sha256").update(bytes).digest("hex"),
    status: paywall ? "partial" : "readable",
    markdown: summary,
    info,
    diagnostics,
  };
}
