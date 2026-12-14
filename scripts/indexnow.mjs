#!/usr/bin/env node
/**
 * Tells IndexNow search engines (Bing, Yandex, Seznam, Naver…) that the site's URLs changed.
 * Usage: node scripts/indexnow.mjs [url ...]   (defaults to every URL in the live sitemap)
 */
const SITE = 'https://eclipse.apoorvdarshan.com';
const KEY = '7573ffd2148a6562669efa19cc73ab0e';
let urls = process.argv.slice(2);
if (!urls.length) {
  const xml = await (await fetch(`${SITE}/sitemap.xml`)).text();
  urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
}
const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'content-type': 'application/json; charset=utf-8' },
  body: JSON.stringify({ host: new URL(SITE).host, key: KEY, keyLocation: `${SITE}/${KEY}.txt`, urlList: urls }),
});
console.log(res.status, res.statusText, urls.join(' '));
process.exit(res.ok || res.status === 202 ? 0 : 1);
