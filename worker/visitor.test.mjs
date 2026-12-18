import assert from 'node:assert/strict';
import test from 'node:test';
import { automated } from './visitor.js';

const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36';
const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
const request = agent => new Request('https://eclipse.apoorvdarshan.com/api/visits', {
  method: 'POST', headers: { 'user-agent': agent },
});

test('ordinary desktop, mobile and in-app browsers can count', () => {
  for (const agent of [chrome, safari, `${safari} [FBAN/FBIOS;FBAV/123.0]`, `${chrome} Instagram 389.0`]) {
    assert.equal(automated(request(agent)), false, agent);
  }
});

test('verified bots, crawlers and automated tests only read the counter', () => {
  const verified = request(chrome);
  verified.cf = { botManagement: { verifiedBot: true } };
  assert.equal(automated(verified), true);
  for (const agent of [
    `${chrome} (compatible; meta-webindexer/1.1)`, 'Googlebot/2.1', 'Applebot/0.1',
    'OAI-SearchBot/1.0', 'bingbot/2.0', 'facebookexternalhit/1.1', 'Mozilla/5.0 HeadlessChrome/159.0',
    `${chrome} Chrome-Lighthouse`, 'SiteOwnerVisitorCheck/1.0', 'curl/8.0', '',
  ]) {
    assert.equal(automated(request(agent)), true, agent);
  }
});
