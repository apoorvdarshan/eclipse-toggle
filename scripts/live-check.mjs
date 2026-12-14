#!/usr/bin/env node
/**
 * Loads a deployed URL in headless Chrome (temporary profile; never the user's browser), waits for the app,
 * reports console errors and saves a screenshot.
 * Usage: node scripts/live-check.mjs https://eclipse.apoorvdarshan.com [out.png]
 * Set RESOLVE_IP=<ip> to pin the host to an IP (useful while local DNS still caches a fresh record as missing).
 */
import { chromium } from 'playwright-core';

const url = process.argv[2];
const out = process.argv[3] ?? 'live-check.png';
if (!url) {
  console.log('usage: node scripts/live-check.mjs <url> [out.png]');
  process.exit(2);
}
const args = ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio'];
if (process.env.RESOLVE_IP) args.push(`--host-resolver-rules=MAP ${new URL(url).hostname} ${process.env.RESOLVE_IP}`);
const browser = await chromium.launch({ channel: 'chrome', headless: true, args });
const errors = [];
let status = null;
let info = null;
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  const res = await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  status = res?.status() ?? null;
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  info = await page.evaluate(() => window.__app.info());
  await page.screenshot({ path: out });
} catch (err) {
  errors.push(String(err));
} finally {
  await browser.close();
}
console.log(JSON.stringify({ url, status, info, errors, screenshot: out }, null, 2));
process.exit(errors.length ? 1 : 0);