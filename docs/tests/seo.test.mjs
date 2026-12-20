import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const docs = path.join(root, 'docs');
const read = (name) => fs.readFileSync(path.join(docs, name), 'utf8');

const SITE = 'https://romanlyavin.github.io/TrackFix/';

function jsonLd(html, file) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  assert.ok(blocks.length > 0, `${file}: no JSON-LD`);
  return blocks.map((match) => {
    try {
      return JSON.parse(match[1]);
    } catch (error) {
      throw new Error(`${file}: invalid JSON-LD: ${error.message}`);
    }
  });
}

function graphTypes(blocks) {
  const types = [];
  for (const block of blocks) {
    const graph = Array.isArray(block['@graph']) ? block['@graph'] : [block];
    for (const item of graph) {
      if (item && item['@type']) types.push(item['@type']);
    }
  }
  return types;
}

function plainText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&laquo;/g, '«')
    .replace(/&raquo;/g, '»')
    .replace(/&mdash;/g, '—')
    .replace(/&amp;/g, '&')
    .replace(/&#10;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function assertFaqVisible(html, blocks, file) {
  const text = plainText(html);
  const faqs = [];
  for (const block of blocks) {
    const graph = Array.isArray(block['@graph']) ? block['@graph'] : [block];
    for (const item of graph) {
      if (item && item['@type'] === 'FAQPage') faqs.push(item);
    }
  }
  assert.ok(faqs.length >= 1, `${file}: FAQPage missing`);
  let count = 0;
  for (const faq of faqs) {
    for (const question of faq.mainEntity || []) {
      const q = String(question.name || '').replace(/\s+/g, ' ').trim();
      const a = String(question.acceptedAnswer?.text || '').replace(/\s+/g, ' ').trim();
      assert.ok(q && text.includes(q), `${file}: FAQ question is not visible: ${q}`);
      assert.ok(a && text.includes(a), `${file}: FAQ answer is not visible: ${a}`);
      count++;
    }
  }
  return count;
}

const indexHtml = read('index.html');
const indexBlocks = jsonLd(indexHtml, 'index.html');
const indexTypes = graphTypes(indexBlocks);
for (const type of ['WebSite', 'Person', 'WebApplication', 'MobileApplication', 'HowTo', 'FAQPage']) {
  assert.ok(indexTypes.includes(type), `index.html: missing JSON-LD type ${type}`);
}

const indexTitle = (indexHtml.match(/<title>([^<]+)<\/title>/) || [])[1] || '';
assert.ok(indexTitle.includes('исправление GPS-трека'), 'title has main keyword');
assert.ok(indexTitle.includes('объединение треков'), 'title has merge keyword');
const description = (indexHtml.match(/<meta name="description" content="([^"]+)"/) || [])[1] || '';
for (const phrase of ['Бесплатное', 'исправление GPS-треков', 'дорожкам OpenStreetMap', 'объединение треков', 'координат тренировок', 'Android']) {
  assert.ok(description.includes(phrase), `description missing "${phrase}"`);
}
assert.ok(description.length >= 80 && description.length <= 160, `description length ${description.length}`);
assert.ok(indexHtml.includes('alt="TrackFix" class="brand-logo"'), 'index: brand logo alt');
const keywords = ((indexHtml.match(/<meta name="keywords" content="([^"]+)"/) || [])[1] || '').toLowerCase();
for (const term of ['исправление трека', 'объединение треков', 'корректировка координат тренировок', 'привязка к дорожкам', 'привязка к тропинкам', 'бесплатно', 'android', 'веб-версия']) {
  assert.ok(keywords.includes(term), `keywords missing "${term}"`);
}
assert.ok(indexHtml.includes(`<link rel="canonical" href="${SITE}">`), 'canonical');
assert.ok(/<meta name="robots" content="index, follow/.test(indexHtml), 'robots meta');
assert.ok(indexHtml.includes('property="og:title"'), 'og:title');
assert.ok(indexHtml.includes('name="twitter:card"'), 'twitter card');
assert.ok(indexHtml.includes('href="site.webmanifest"'), 'manifest link');
assert.ok(/<link rel="sitemap" type="application\/xml" href="[^"]*sitemap\.xml">/.test(indexHtml), 'sitemap link');
assert.equal((indexHtml.match(/<h1[\s>]/g) || []).length, 1, 'one h1 on index');
assert.ok(indexHtml.includes('href="ispravlenie-gps-treka.html"'), 'link to fix landing');
assert.ok(indexHtml.includes('href="obedinenie-trekov.html"'), 'link to merge landing');
assert.ok(indexHtml.includes('href="privyazka-treka-k-dorogam.html"'), 'link to OSM landing');
assert.ok(indexHtml.includes('href="android.html"'), 'link to Android landing');
assert.ok(indexHtml.includes('<noscript>'), 'noscript fallback');
const indexFaqCount = assertFaqVisible(indexHtml, indexBlocks, 'index.html');
assert.ok(indexFaqCount >= 8, 'index FAQ count');

const graphItems = indexBlocks.flatMap((b) => Array.isArray(b['@graph']) ? b['@graph'] : [b]);
const webApp = graphItems.find((item) => item['@type'] === 'WebApplication');
const mobileApp = graphItems.find((item) => item['@type'] === 'MobileApplication');
assert.equal(webApp?.offers?.price, '0');
assert.equal(webApp?.offers?.priceCurrency, 'RUB');
assert.equal(mobileApp?.offers?.price, '0');
assert.ok(String(mobileApp?.operatingSystem).includes('Android 8.0'));
assert.ok(String(mobileApp?.downloadUrl).includes('github.com/RomanLyavin/TrackFix/releases'));

const landingPages = [
  {
    file: 'ispravlenie-gps-treka.html',
    title: 'Исправление GPS-трека онлайн бесплатно — TrackFix',
    h1: 'Исправление GPS-трека и корректировка координат тренировок онлайн',
    types: ['WebPage', 'BreadcrumbList', 'HowTo', 'FAQPage']
  },
  {
    file: 'obedinenie-trekov.html',
    title: 'Объединение треков GPX и FIT онлайн — TrackFix',
    h1: 'Объединение треков GPX и FIT онлайн бесплатно',
    types: ['WebPage', 'BreadcrumbList', 'HowTo', 'FAQPage']
  },
  {
    file: 'privyazka-treka-k-dorogam.html',
    title: 'Привязка трека к дорожкам и тропинкам OpenStreetMap — TrackFix',
    h1: 'Привязка GPS-трека к дорожкам и тропинкам OpenStreetMap',
    types: ['WebPage', 'BreadcrumbList', 'HowTo', 'FAQPage']
  },
  {
    file: 'android.html',
    title: 'TrackFix для Android — скачать бесплатно APK исправления GPS-треков',
    h1: 'TrackFix для Android — исправление GPS-треков бесплатно',
    types: ['WebPage', 'BreadcrumbList', 'MobileApplication', 'FAQPage']
  }
];
for (const page of landingPages) {
  const html = read(page.file);
  const blocks = jsonLd(html, page.file);
  const types = graphTypes(blocks);
  for (const type of page.types) assert.ok(types.includes(type), `${page.file}: missing ${type}`);
  assert.ok(html.includes(`<title>${page.title}</title>`), `${page.file}: title`);
  assert.ok(html.includes(`<h1>${page.h1}</h1>`), `${page.file}: h1`);
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, `${page.file}: one h1`);
  assert.ok(html.includes(`<link rel="canonical" href="${SITE}${page.file}">`), `${page.file}: canonical`);
  const desc = (html.match(/<meta name="description" content="([^"]+)"/) || [])[1] || '';
  assert.ok(desc.length >= 80 && desc.length <= 160, `${page.file}: description length ${desc.length}`);
  assert.ok(html.includes('alt="TrackFix" class="brand-logo"'), `${page.file}: brand logo alt`);
  assert.ok(/<meta name="robots" content="index, follow/.test(html), `${page.file}: robots`);
  assert.ok(html.includes('property="og:image"'), `${page.file}: og:image`);
  assert.ok(/href="styles\.css(?:\?[^"]*)?"/.test(html), `${page.file}: stylesheet`);
  assert.ok(html.includes('href="./"'), `${page.file}: link to app`);
  assert.ok(html.includes('href="android.html"') || page.file === 'android.html', `${page.file}: Android link`);
  assertFaqVisible(html, blocks, page.file);
}

const androidHtml = read('android.html');
assert.ok(androidHtml.includes('TrackFix-1.10.0.apk'), 'Android page mentions APK file');
assert.ok(androidHtml.includes('screenshots/1_1.jpg'), 'Android page screenshot');
assert.ok(/loading="lazy"/.test(androidHtml), 'Android screenshots lazy loading');
assert.ok(/alt="[^"]+"/.test(androidHtml), 'Android screenshots alt text');

const sitemap = read('sitemap.xml');
assert.ok(sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
for (const url of [
  SITE,
  `${SITE}ispravlenie-gps-treka.html`,
  `${SITE}obedinenie-trekov.html`,
  `${SITE}privyazka-treka-k-dorogam.html`,
  `${SITE}android.html`
]) {
  assert.ok(sitemap.includes(`<loc>${url}</loc>`), `sitemap missing ${url}`);
}
assert.ok(!sitemap.includes('404.html'), '404 must not be in sitemap');
const robots = read('robots.txt');
assert.ok(robots.includes('User-agent: *'));
assert.ok(robots.includes('Allow: /'));
assert.ok(robots.includes(`Sitemap: ${SITE}sitemap.xml`));
const manifest = JSON.parse(read('site.webmanifest'));
assert.ok(manifest.name.includes('TrackFix'));
assert.ok(manifest.start_url.startsWith(SITE));
assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
const notFound = read('404.html');
assert.ok(/<meta name="robots" content="noindex, follow">/.test(notFound), '404 noindex');
assert.ok(notFound.includes('href="/TrackFix/"'), '404 link home');

// Search engine verification, Yandex Metrika, goal handlers and IndexNow.
assert.ok(indexHtml.includes('<meta name="google-site-verification" content="NdyEgH0EFD4G1HKgN42lfDpdTW_Sca3asFWHRiQXUho">'), 'Google verification meta');
assert.ok(indexHtml.includes('<meta name="msvalidate.01" content="46D9EA718AB0059DC655E316B3AF8E3E">'), 'Bing verification meta');
assert.ok(indexHtml.includes('mc.yandex.ru/metrika/tag.js?id=115212076'), 'index: Metrika counter');
assert.ok(indexHtml.includes('js/trackfix-analytics.js'), 'index: analytics script');
for (const page of landingPages) {
  const html = read(page.file);
  assert.ok(html.includes('mc.yandex.ru/metrika/tag.js?id=115212076'), `${page.file}: Metrika counter`);
  assert.ok(html.includes('js/trackfix-analytics.js'), `${page.file}: analytics script`);
}
const analytics = read('js/trackfix-analytics.js');
for (const goal of ['apk_click', 'android_click', 'fix_start', 'merge_start', 'fix_download', 'osm_enable']) {
  assert.ok(analytics.includes(`'${goal}'`), `analytics missing goal ${goal}`);
}
assert.ok(analytics.includes('115212076'), 'analytics counter id');
const indexNowKey = 'e31c058f88d9bbef50aff881edb09d10';
assert.equal(read(`${indexNowKey}.txt`).trim(), indexNowKey, 'IndexNow key file');

console.log(`SEO PASS: index FAQ=${indexFaqCount}, landing pages=${landingPages.length}, sitemap=5 URLs`);
