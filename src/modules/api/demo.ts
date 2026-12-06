import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';

const extensionDirectory = new URL(
  import.meta.url.endsWith('.ts') ? '../../../extension/' : '../../../../extension/',
  import.meta.url,
);

const assets = new Map([
  ['/demo-assets/content-script.js', ['content/content-script.js', 'text/javascript']],
  ['/demo-assets/styles.css', ['content/styles.css', 'text/css']],
] as const);

function html(extension: boolean): string {
  const title = extension ? 'FreshLens 扩展验收' : '时效镜 FreshLens · 网页信息核验';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  ${extension ? '' : '<link rel="stylesheet" href="/demo-assets/styles.css">'}
  <style>
    body{margin:0;background:#f5f6f8;color:#182335;font:16px/1.7 system-ui,"Microsoft YaHei",sans-serif}
    main{width:min(760px,calc(100% - 40px));margin:clamp(24px,8vh,84px) auto}
    h1{font-size:clamp(28px,5vw,44px);line-height:1.15;margin:0 0 16px;letter-spacing:-.035em}
    .intro,#demo-status{color:#46566e}
    .controls{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin:22px 0}
    .run{border:0;border-radius:8px;background:#184bba;color:white;padding:10px 18px;font:inherit;font-weight:650;cursor:pointer}
    .run:disabled{cursor:progress;opacity:.7}
    .nav{color:#1746a3;font-weight:600}
    article{background:white;border:1px solid #dfe4eb;border-radius:14px;padding:8px 24px}
    article p{margin:0;padding:18px 0}article p+p{border-top:1px solid #edf0f4}
  </style>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <div class="intro">${extension
      ? '打开 FreshLens 扩展后刷新本页，点击划线查看来源。'
      : '用公开网页核对原句。点击划线，查看对应数字、统计口径和来源。'}</div>
    <div class="controls">
      ${extension
        ? '<a class="nav" href="/demo">返回浏览器演示</a>'
        : '<button class="run" id="run-demo" type="button">重新核验</button><a class="nav" href="/demo/extension">扩展验收页</a>'}
    </div>
    ${extension ? '' : '<div id="demo-status" role="status" aria-live="polite"></div>'}
    <article id="sample" aria-label="公开信息核验样本">
      <p>2024年中国新能源汽车产量为1288.8万辆。</p>
      <p>据国家统计局年度统计公报，2024年我国新能源汽车产量为1288.8万辆。</p>
      <p>天问一号于2020年7月23日发射升空。</p>
    </article>
  </main>
  ${extension ? '' : `<script src="/demo-assets/content-script.js"></script>
  <script>
    const button = document.getElementById('run-demo');
    const status = document.getElementById('demo-status');
    const text = Array.from(document.querySelectorAll('#sample p'), p => p.textContent.trim()).join('\\n');
    async function run() {
      button.disabled = true;
      status.textContent = '正在检索公开来源…';
      try {
        const response = await fetch('/api/annotate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: location.href, title: '公开信息核验样本', text }),
        });
        if (!response.ok) throw new Error('核验请求失败');
        const data = await response.json();
        const marks = window.FreshLens.applyAnnotations(data.items, { showGreen: true });
        const sourced = data.items.filter(item => item.evidence.some(source => source.sourceUrl)).length;
        status.textContent = '已标注 ' + marks + ' 处，' + sourced + ' 条事实附有来源。';
      } catch {
        status.textContent = '暂未完成核验。检查服务或网络后，点击重新核验。';
      } finally {
        button.disabled = false;
      }
    }
    button.addEventListener('click', run);
    run();
  </script>`}
</body>
</html>`;
}

export async function serveDemo(path: string, response: ServerResponse): Promise<boolean> {
  if (path === '/') {
    response.writeHead(302, { location: '/demo' }).end();
    return true;
  }
  if (path === '/demo' || path === '/demo/extension') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html(path === '/demo/extension'));
    return true;
  }
  const asset = assets.get(path as '/demo-assets/content-script.js' | '/demo-assets/styles.css');
  if (!asset) return false;
  const content = await readFile(new URL(asset[0], extensionDirectory));
  response.writeHead(200, { 'content-type': asset[1] + '; charset=utf-8' }).end(content);
  return true;
}
