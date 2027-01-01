// 可选的浏览器冒烟测试：用无头 Chrome 运行 browser-harness.html。
// 用法：node verify-browser.mjs
// 如 Chrome 不在默认位置，可用环境变量 CHROME_PATH 指定。
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const chrome =
  process.env.CHROME_PATH ||
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

if (!existsSync(chrome)) {
  console.error(`找不到 Chrome：${chrome}`);
  process.exit(2);
}

const harness = path.resolve('browser-harness.html');
 if (!existsSync(harness)) {
  console.error(`找不到测试页：${harness}`);
  process.exit(2);
}

const profile = path.join(os.tmpdir(), `ds-capture-smoke-${process.pid}`);
const result = spawnSync(
  chrome,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-crashpad-for-testing',
    '--disable-crash-reporter',
    '--disable-breakpad',
    `--user-data-dir=${profile}`,
    '--virtual-time-budget=4000',
    '--dump-dom',
    pathToFileURL(harness).href,
  ],
  { encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
);

try {
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`Chrome 退出码：${result.status}`);
  }
  const match = result.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/);
  if (!match) {
    console.error('没有在页面输出中找到测试结果。');
    console.error('stderr:', result.stderr.slice(0, 2000));
    console.error('stdout:', result.stdout.slice(0, 1000));
    process.exitCode = 1;
  } else {
    const report = JSON.parse(match[1]);
    console.log(JSON.stringify(report, null, 2));
    const checks = {
      '捕获到 1 条记录': report.records === 1,
      '保留思考内容': String(report.think).includes('浏览器里的思考'),
      '保留过滤前回答': String(report.answer).includes('**加粗**'),
      '识别内容过滤': report.filtered === true,
      '已恢复为过滤前版本': report.recovered === true,
      '最终状态为 CONTENT_FILTER': report.finalStatus === 'CONTENT_FILTER',
      '页面响应体未被修改': report.pageBodyUnchanged === true,
      'Markdown 含思考章节': report.markdownHasThink === true,
      'Markdown 含过滤前回答': report.markdownHasAnswer === true,
      'Markdown 含过滤提示': report.markdownHasWarning === true,
      'Markdown 含最终模板说明': report.markdownHasTemplateNote === true,
      '面板可以打开': report.panelOpen === true,
      '列表显示 1 条': report.listItems === 1,
      '悬浮按钮计数正确': report.fabCount === '1',
    };
    const failed = Object.entries(checks).filter(([, ok]) => !ok);
    if (failed.length) {
      console.error('失败项：', failed.map(([name]) => name).join('、'));
      process.exitCode = 1;
    } else {
      console.log(`浏览器冒烟测试通过（${Object.keys(checks).length} 项断言）。`);
    }
  }
} finally {
  const expectedPrefix = path.join(os.tmpdir(), 'ds-capture-smoke-');
  if (path.resolve(profile).startsWith(path.resolve(expectedPrefix))) {
    rmSync(profile, { recursive: true, force: true });
  }
}
