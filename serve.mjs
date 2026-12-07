import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8787);
const routes = new Map([
  ['/aheadsubs.user.js', new URL('./dist/aheadsubs.user.js', import.meta.url)],
  ['/aheadsubs.meta.js', new URL('./dist/aheadsubs.meta.js', import.meta.url)],
]);
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  res.setHeader('Cache-Control', 'no-store');
  if (path === '/') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AheadSubs</title><h1>AheadSubs · Beta</h1><p>停用其它版本后安装，再刷新视频页面。</p><a href="/aheadsubs.user.js">安装 AheadSubs</a><p><a href="https://github.com/Diverbee774/AheadSubs">项目说明</a></p>');
    return;
  }
  const file = routes.get(path);
  if (!file) { res.writeHead(404); res.end('Not found'); return; }
  try { const data = await readFile(file); res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(data); }
  catch { res.writeHead(404); res.end('Run npm run build first'); }
});
server.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
server.listen(port, host, () => console.log('AheadSubs installer: http://' + host + ':' + port + '/aheadsubs.user.js'));
