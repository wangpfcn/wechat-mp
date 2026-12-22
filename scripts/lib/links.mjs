/**
 * The links of an article, from its ID and whatever links are known: { shortUrl, longUrl, rawLong }.
 *
 * `longUrl` is a long link with its signature (chksm), which opens in any browser. One without (put
 * together from its parts, or as WeRead gives some) sends a browser to the verification page and only
 * serves wxmp's own reader, so it is kept apart as `rawLong` and never handed out.
 */
export function articleLinks(id, ...sources) {
  const token = /^MP_WXS_\d+_([A-Za-z0-9~-]{22})$/.exec(id)?.[1];
  let shortUrl = token ? "https://mp.weixin.qq.com/s/" + token.replaceAll("~", "_") : "";
  let longUrl = "";
  let rawLong = "";
  for (const source of sources) {
    if (typeof source !== "string" || !/^https?:\/\/mp\.weixin\.qq\.com\/s[/?]/i.test(source)) continue;
    const url = new URL(source);
    if (/^\/s\/[\w-]{22}$/.test(url.pathname)) shortUrl = "https://mp.weixin.qq.com" + url.pathname;
    if (url.pathname !== "/s" || !["__biz", "mid", "idx", "sn"].every((k) => url.searchParams.get(k))) continue;
    rawLong ||= source;
    if (url.searchParams.get("chksm")) longUrl ||= source;
  }
  return { longUrl, shortUrl, rawLong: longUrl || rawLong };
}

/** The review ID behind a short link, given the account it belongs to: the inverse of the above. */
export function reviewIdOf(accountId, shortUrl) {
  const token = /\/s\/([\w-]{22})$/.exec(shortUrl)?.[1];
  return accountId && token ? `${accountId}_${token.replaceAll("_", "~")}` : undefined;
}
