import { execSync } from 'node:child_process';
import { defineConfig, type Plugin } from 'vite';

const SITE = 'https://eclipse.apoorvdarshan.com/';

/** Writes sitemap.xml at build time; lastmod is the date of the latest commit (stable across rebuilds). */
function sitemap(): Plugin {
  return {
    name: 'eclipse-sitemap',
    apply: 'build',
    generateBundle() {
      let lastmod = new Date().toISOString().slice(0, 10);
      try {
        lastmod = execSync('git log -1 --format=%cs', { encoding: 'utf8' }).trim() || lastmod;
      } catch {
        /* not a git checkout */
      }
      this.emitFile({
        type: 'asset',
        fileName: 'sitemap.xml',
        source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${SITE}</loc>\n    <lastmod>${lastmod}</lastmod>\n  </url>\n</urlset>\n`,
      });
    },
  };
}

export default defineConfig({
  base: './',
  server: { host: '127.0.0.1' },
  build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 1600 },
  plugins: [sitemap()],
});