// Keep the signed query intact. A review ID alone does not contain mid, idx or sn.
export function articleLinks(id, ...sources) {
  const token = /^MP_WXS_\d+_([A-Za-z0-9~-]{22})$/.exec(id)?.[1];
  let shortUrl = token ? "https://mp.weixin.qq.com/s/" + token.replaceAll("~", "_") : "";
  let longUrl = "";
  for (const source of sources) {
    if (typeof source !== "string" || !/^https?:\/\/mp\.weixin\.qq\.com\/s[/?]/i.test(source)) continue;
    const url = new URL(source);
    if (/^\/s\/[\w-]{22}$/.test(url.pathname)) shortUrl = "https://mp.weixin.qq.com" + url.pathname;
    if (!longUrl && url.pathname === "/s" && ["__biz", "mid", "idx", "sn"].every(k => url.searchParams.get(k))) {
      longUrl = source;
    }
  }
  return { longUrl, shortUrl };
}
