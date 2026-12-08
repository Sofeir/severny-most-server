/* Собирает демо-кабинет для GitHub Pages в ../../сайт/cabinet/ из pages/cabinet.html.
   Запуск: node demo/build.mjs. Пути с корня (/pages.css, /logo.svg, /) становятся относительными,
   потому что Pages живёт в подпапке /severny-most/; вызовы /api/* подменяет demo-api.js. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pages = path.join(here, '..', 'pages');
const out = path.join(here, '..', '..', 'сайт', 'cabinet');
fs.mkdirSync(out, { recursive: true });

const must = (s, from, to) => { if (!s.includes(from)) throw new Error('не нашёл в cabinet.html: ' + from); return s.split(from).join(to); };
let html = fs.readFileSync(path.join(pages, 'cabinet.html'), 'utf8');
html = must(html, 'href="/pages.css"', 'href="pages.css"');
html = must(html, 'src="/logo.svg"', 'src="logo.svg"');
html = must(html, 'href="/#zayavka"', 'href="../#zayavka"');
html = html.replaceAll('href="/"', 'href="../"');
html = must(html, '<script>\nconst $=', '<script src="demo-api.js"></script>\n<script>\nconst $=');

fs.writeFileSync(path.join(out, 'index.html'), html);
fs.copyFileSync(path.join(pages, '_base.css'), path.join(out, 'pages.css'));
fs.copyFileSync(path.join(pages, 'logo.svg'), path.join(out, 'logo.svg'));
fs.copyFileSync(path.join(here, 'demo-api.js'), path.join(out, 'demo-api.js'));
console.log('Демо-кабинет собран:', out);
