import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const source = fs.readFileSync('deepseek-stream-capture.user.js', 'utf8');
const context = {
  console,
  URL,
  TextDecoder,
  TextEncoder,
  setTimeout,
  clearTimeout,
  Blob,
  Date,
  Math,
  Response,
  ReadableStream,
};
context.window = context;
context.unsafeWindow = context;
context.__DS_STREAM_CAPTURE_TEST__ = { noInit: true };
context.location = { href: 'https://chat.deepseek.com/a/chat/s/test-session' };
context.document = { title: '' };
vm.createContext(context);
vm.runInContext(source, context, { filename: 'deepseek-stream-capture.user.js' });
const api = context.__DS_STREAM_CAPTURE_TEST__.exports;
assert.ok(api, 'test exports missing');
console.log('exports ok:', Object.keys(api).join(', '));

function bytesOf(text) {
  return Buffer.from(text, 'utf8');
}

function runSession(text, options = {}) {
  const session = new api.CaptureSession(
    { kind: options.kind || 'completion', label: '测试' },
    options.title || '测试标题',
    1700000000000
  );
  const bytes = bytesOf(text);
  const pattern = options.pattern || [1, 2, 5, 13, 29, 101, 4093];
  let index = 0;
  let patternIndex = 0;
  while (index < bytes.length) {
    const size = Math.max(1, pattern[patternIndex % pattern.length]);
    patternIndex++;
    const end = Math.min(bytes.length, index + size);
    session.feed(new Uint8Array(bytes.buffer, bytes.byteOffset + index, end - index));
    index = end;
  }
  return session.finish();
}

function event(name, data) {
  return (name ? `event: ${name}\n` : '') + `data: ${data}\n\n`;
}

// ---------------------------------------------------------------------------
// 1. URL matching
// ---------------------------------------------------------------------------
assert.equal(api.matchEndpoint('https://chat.deepseek.com/api/v0/chat/completion')?.kind, 'completion');
assert.equal(api.matchEndpoint('/api/v0/chat/edit_message?x=1')?.kind, 'edit_message');
assert.equal(api.matchEndpoint('https://chat.deepseek.com/api/v0/chat/completion/extra'), null);
assert.equal(api.matchEndpoint('https://example.com/chat/completion'), null);
assert.equal(api.matchEndpoint('not a url'), null);
console.log('url matching ok');

// ---------------------------------------------------------------------------
// 2. SSE parser: BOM, comments, multi-line data, CRLF split across chunks
// ---------------------------------------------------------------------------
{
  const events = [];
  const parser = new api.SSEParser((name, data) => events.push([name, data]));
  const raw = '\uFEFF: comment\r\nevent: message\r\ndata: line1\r\ndata: line2\r\n\r\ndata: tail';
  for (const char of raw) parser.feed(char);
  parser.finish();
  assert.deepEqual(events, [['message', 'line1\nline2'], ['', 'tail']]);
  console.log('sse parser ok');
}

// ---------------------------------------------------------------------------
// 3. Synthetic normal completion (no filter)
// ---------------------------------------------------------------------------
{
  const sse =
    '\uFEFF' +
    event('ready', '{"request_message_id":10,"response_message_id":11,"model_type":"default"}').replace(/\n/g, '\r\n') +
    event('', '{"v":{"response":{"status":"WIP","quasi_status":"WIP","fragments":[{"type":"THINK","content":"思"},{"type":"RESPONSE","content":"答"}]}}}').replace(/\n/g, '\r\n') +
    event('', '{"p":"response/fragments/0/content","o":"APPEND","v":"考"}').replace(/\n/g, '\r\n') +
    event('', '{"v":"案"}').replace(/\n/g, '\r\n') +
    event('', '{"p":"response/fragments","o":"APPEND","v":[{"type":"TIP","content":"提示"}]}').replace(/\n/g, '\r\n') +
    event('', '{"p":"response","o":"BATCH","v":[{"p":"status","v":"FINISHED"},{"p":"quasi_status","v":"FINISHED"}]}').replace(/\n/g, '\r\n') +
    event('close', '{}').replace(/\n/g, '\r\n');
  const record = runSession(sse, { title: '普通对话' });
  assert.ok(record);
  assert.equal(record.think, '思考');
  assert.equal(record.answer, '答案');
  assert.equal(record.tips, '提示');
  assert.equal(record.filtered, false);
  assert.equal(record.recovered, false);
  assert.equal(record.incomplete, false);
  assert.equal(record.requestMessageId, 10);
  assert.equal(record.responseMessageId, 11);
  assert.equal(record.finalStatus, 'FINISHED');
  assert.equal(record.title, '普通对话');
  const md = api.buildMarkdownForRecord(record);
  assert.match(md, /^# DeepSeek 对话记录\n/);
  assert.match(md, /## 思考过程/);
  assert.match(md, /## 回答\n\n答案/);
  assert.match(md, /## 网页提示\n\n提示/);
  assert.doesNotMatch(md, /过滤/);
  console.log('synthetic normal ok');
}

// ---------------------------------------------------------------------------
// 4. Synthetic filtered completion: snapshot then TEMPLATE_RESPONSE
// ---------------------------------------------------------------------------
{
  const rich = [
    { type: 'THINK', content: '先想一想。' },
    { type: 'RESPONSE', content: '# 标题\n\n正文 **加粗**。' },
    { type: 'TIP', content: '这是提示' },
  ];
  const template = [{ type: 'TEMPLATE_RESPONSE', content: '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。' }];
  const sse =
    event('ready', '{"request_message_id":20,"response_message_id":21}') +
    event('', JSON.stringify({ v: { response: { status: 'WIP', quasi_status: 'WIP', fragments: [{ type: 'THINK', content: '先' }, { type: 'RESPONSE', content: '#' }] } } })) +
    event('', JSON.stringify({ p: 'response/fragments', o: 'SET', v: rich })) +
    event('', JSON.stringify({ p: 'response', o: 'BATCH', v: [{ p: 'quasi_status', v: 'FINISHED' }, { p: 'status', v: 'CONTENT_FILTER' }, { p: 'quasi_status', v: 'CONTENT_FILTER' }] })) +
    event('', JSON.stringify({ v: [{ p: 'response/fragments', o: 'SET', v: template }, { p: 'response/status', o: 'SET', v: 'CONTENT_FILTER' }, { p: 'response/quasi_status', o: 'SET', v: 'CONTENT_FILTER' }] }));
  const record = runSession(sse, { title: '被过滤的对话' });
  assert.ok(record);
  assert.equal(record.filtered, true);
  assert.equal(record.recovered, true);
  assert.equal(record.think, '先想一想。');
  assert.equal(record.answer, '# 标题\n\n正文 **加粗**。');
  assert.equal(record.tips, '这是提示');
  assert.equal(record.incomplete, false);
  assert.equal(record.finalStatus, 'CONTENT_FILTER');
  assert.match(record.finalTemplate, /这个问题我暂时无法回答/);
  const md = api.buildMarkdownForRecord(record);
  assert.match(md, /> \*\*网页端已触发内容过滤。\*\*/);
  assert.match(md, /## 回答（过滤前原文）\n\n# 标题/);
  assert.match(md, /- \*\*网页最终状态\*\*：内容过滤（`CONTENT_FILTER`）/);
  assert.match(md, /- \*\*网页最终显示\*\*：你好，这个问题我暂时无法回答/);
  console.log('synthetic filtered ok');
}

// ---------------------------------------------------------------------------
// 5. Direct refusal (no pre-filter answer in the stream)
// ---------------------------------------------------------------------------
{
  const template = '你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。';
  const sse =
    event('ready', '{"request_message_id":30,"response_message_id":31}') +
    event('', JSON.stringify({ v: { response: { status: 'WIP', fragments: [{ type: 'THINK', content: '无法回答。' }] } } })) +
    event('', JSON.stringify({ v: [{ p: 'response/fragments', o: 'SET', v: [{ type: 'THINK', content: '无法回答。' }, { type: 'TEMPLATE_RESPONSE', content: template }] }, { p: 'response/status', o: 'SET', v: 'CONTENT_FILTER' }, { p: 'response/quasi_status', o: 'SET', v: 'CONTENT_FILTER' }] })) +
    event('close', '{}');
  const record = runSession(sse, { title: '直接拒绝' });
  assert.ok(record);
  assert.equal(record.filtered, true);
  assert.equal(record.recovered, false);
  assert.equal(record.think, '无法回答。');
  assert.equal(record.answer, template);
  assert.equal(record.finalDisplay, template);
  assert.equal(record.finalTemplate, template);
  const md = api.buildMarkdownForRecord(record);
  assert.match(md, /没有捕获到过滤前的回答正文/);
  assert.match(md, /## 回答（网页最终显示）/);
  assert.match(md, /暂时无法回答/);
  console.log('direct refusal ok');
}

// ---------------------------------------------------------------------------
// 6. Incomplete stream, content filter without template, and empty stream
// ---------------------------------------------------------------------------
{
  const partial = event('ready', '{"request_message_id":40,"response_message_id":41}') +
    event('', JSON.stringify({ v: { response: { status: 'WIP', fragments: [{ type: 'THINK', content: '还没写完' }, { type: 'RESPONSE', content: '半截' }] } } }));
  const record = runSession(partial);
  assert.ok(record);
  assert.equal(record.incomplete, true);
  assert.equal(api.finalStatusOf(record), 'INCOMPLETE');
  assert.match(api.buildMarkdownForRecord(record), /捕获未完成/);
  assert.equal(record.think, '还没写完');
  assert.equal(record.answer, '半截');
  console.log('incomplete ok');

  const filteredNoTemplate = event('', JSON.stringify({ v: { response: { status: 'CONTENT_FILTER', quasi_status: 'CONTENT_FILTER', fragments: [{ type: 'THINK', content: '想' }, { type: 'RESPONSE', content: '原文' }] } } })) + event('close', '{}');
  const noTemplateRecord = runSession(filteredNoTemplate);
  assert.ok(noTemplateRecord);
  assert.equal(noTemplateRecord.filtered, true);
  assert.equal(noTemplateRecord.recovered, true);
  assert.equal(noTemplateRecord.answer, '原文');
  assert.equal(noTemplateRecord.finalTemplate, '');
  console.log('filter without template ok');

  // 即使 quasi_status 仍是 FINISHED，只要 status 是 CONTENT_FILTER，最终状态也必须以过滤为准。
  const mixedStatus = event('', JSON.stringify({ v: { response: { status: 'CONTENT_FILTER', quasi_status: 'FINISHED', fragments: [{ type: 'THINK', content: '想' }, { type: 'RESPONSE', content: '原文' }] } } })) + event('close', '{}');
  const mixedRecord = runSession(mixedStatus);
  assert.ok(mixedRecord);
  assert.equal(mixedRecord.filtered, true);
  assert.equal(mixedRecord.finalStatus, 'CONTENT_FILTER');
  console.log('mixed filter status ok');

  const empty = runSession(event('ready', '{"request_message_id":1,"response_message_id":2}') + event('close', '{}'));
  assert.equal(empty, null);
  console.log('empty stream ok');
}

// ---------------------------------------------------------------------------
// 7. Real captures
// ---------------------------------------------------------------------------
const realCases = [
  { file: 'Response.txt', think: 418, answer: 7672, start: '## 第一章：体检日' },
  { file: 'Response_2.txt', think: 224, answer: 2133, start: null },
  { file: 'Response_3.txt', think: 669, answer: 5540, start: null },
];

for (const testCase of realCases) {
  if (!fs.existsSync(testCase.file)) {
    console.log(`${testCase.file}: 文件不存在，跳过真实抓包用例`);
    continue;
  }
  const raw = fs.readFileSync(testCase.file, 'utf8');
  const record = runSession(raw, { title: testCase.file, kind: testCase.file === 'Response.txt' ? 'completion' : 'edit_message' });
  assert.ok(record, `${testCase.file}: no record`);
  console.log(
    `${testCase.file}: think=${record.think.length}, answer=${record.answer.length}, tip=${record.tips.length}, filtered=${record.filtered}, recovered=${record.recovered}, incomplete=${record.incomplete}, finalStatus=${record.finalStatus}`
  );
  assert.equal(record.think.length, testCase.think, `${testCase.file}: think length`);
  assert.equal(record.answer.length, testCase.answer, `${testCase.file}: answer length`);
  assert.equal(record.filtered, true);
  assert.equal(record.recovered, true);
  assert.equal(record.incomplete, false);
  assert.equal(record.finalStatus, 'CONTENT_FILTER');
  assert.match(record.finalTemplate, /这个问题我暂时无法回答/);
  assert.equal(record.tips.length > 0, true);
  if (testCase.start) assert.ok(record.answer.startsWith(testCase.start), `${testCase.file}: answer start`);
  const md = api.buildMarkdownForRecord(record);
  assert.match(md, /## 思考过程/);
  assert.match(md, /## 回答（过滤前原文）/);
  assert.match(md, /网页端已触发内容过滤/);
  assert.ok(md.endsWith('\n'));
  // 原文里的 Markdown 应原样保留，而不是被转义或压成纯文本。
  assert.ok(md.includes(record.answer.slice(0, 80)));
  assert.ok(!md.includes('data: {'), 'raw SSE leaked into markdown');
  // Markdown 不应把模板当成本次回答。
  assert.ok(md.indexOf('## 回答（过滤前原文）') < md.lastIndexOf(record.answer));
  console.log(`${testCase.file}: markdown ${md.length} chars, fields ok`);
}

// ---------------------------------------------------------------------------
// 8. Group export
// ---------------------------------------------------------------------------
{
  const a = runSession(fs.readFileSync('Response_2.txt', 'utf8'), { title: '第二份' });
  const b = runSession(fs.readFileSync('Response_3.txt', 'utf8'), { title: '第三份' });
  const md = api.buildMarkdownForRecords([a, b]);
  assert.match(md, /- \*\*记录数\*\*：2/);
  assert.match(md, /## 1\. /);
  assert.match(md, /## 2\. /);
  assert.match(md, /### 思考过程/);
  assert.match(md, /### 回答（过滤前原文）/);
  assert.ok(md.includes('第二份'));
  console.log('group export ok');
}

// ---------------------------------------------------------------------------
// 9. Filename safety
// ---------------------------------------------------------------------------
{
  const record = { at: 1700000000000, kind: 'edit_message', title: 'a/b\\c:d*e?f"g<h>i|j\nk' };
  const name = api.fileNameForRecord(record);
  assert.match(name, /^DeepSeek_修改消息_\d{8}_\d{6}_/);
  assert.ok(name.endsWith('.md'));
  assert.doesNotMatch(name, /[\\/:*?"<>|\n]/);
  console.log('filename ok:', name);
}

// ---------------------------------------------------------------------------
// 10. fetch / XHR hooks: end-to-end capture without changing page responses
// ---------------------------------------------------------------------------
function waitFor(predicate, label, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      let ok = false;
      try {
        ok = predicate();
      } catch (err) {
        clearInterval(timer);
        reject(err);
        return;
      }
      if (ok) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timeout waiting for ' + label));
      }
    }, 5);
  });
}

function streamingResponse(text, chunkSize = 23) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let index = 0; index < bytes.length; index += chunkSize) {
        controller.enqueue(bytes.subarray(index, index + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

{
  const fetchSse =
    event('ready', '{"request_message_id":70,"response_message_id":71}') +
    event('', JSON.stringify({ v: { response: { status: 'WIP', fragments: [{ type: 'THINK', content: '抓取' }, { type: 'RESPONSE', content: '正文' }] } } })) +
    event('', JSON.stringify({ v: [{ p: 'status', v: 'CONTENT_FILTER' }, { p: 'quasi_status', v: 'CONTENT_FILTER' }, { p: 'fragments', v: [{ type: 'TEMPLATE_RESPONSE', content: '无法回答' }] }] })) +
    event('close', '{}');

  context.fetch = async () => streamingResponse(fetchSse);
  context.document.title = 'Hook 测试标题';
  assert.equal(api.installFetchHook(), true);
  assert.equal(api.installFetchHook(), true, 'fetch hook should be idempotent');
  api.app.records.length = 0;
  const response = await context.fetch('https://chat.deepseek.com/api/v0/chat/completion', {
    method: 'POST',
  });
  assert.equal(response.ok, true, 'page must still receive a usable response');
  assert.equal(await response.text(), fetchSse, 'page response body must stay untouched');
  await waitFor(() => api.app.records.length === 1, 'fetch capture');
  const record = api.app.records[0];
  assert.equal(record.kind, 'completion');
  assert.equal(record.think, '抓取');
  assert.equal(record.answer, '正文');
  assert.equal(record.filtered, true);
  assert.equal(record.recovered, true);
  assert.equal(record.finalStatus, 'CONTENT_FILTER');
  assert.equal(record.title, 'Hook 测试标题');
  console.log('fetch hook ok');
}

{
  class FakeXHR extends EventTarget {
    constructor() {
      super();
      this.responseType = '';
      this.responseText = '';
      this._sse = '';
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    send() {
      const text = this._sse;
      const chunks = text.match(/[\s\S]{1,31}/g) || [];
      let offset = 0;
      for (const chunk of chunks) {
        offset += chunk.length;
        this.responseText = text.slice(0, offset);
        this.dispatchEvent(new Event('progress'));
      }
      this.responseText = text;
      this.dispatchEvent(new Event('load'));
      this.dispatchEvent(new Event('loadend'));
    }
  }

  const xhrSse =
    event('ready', '{"request_message_id":80,"response_message_id":81}') +
    event('', JSON.stringify({ v: { response: { status: 'WIP', fragments: [{ type: 'RESPONSE', content: 'XHR 答案' }] } } })) +
    event('', JSON.stringify({ p: 'response/status', v: 'FINISHED' })) +
    event('close', '{}');

  context.XMLHttpRequest = FakeXHR;
  assert.equal(api.installXhrHook(), true);
  assert.equal(api.installXhrHook(), true, 'XHR hook should be idempotent');
  api.app.records.length = 0;
  const xhr = new context.XMLHttpRequest();
  xhr._sse = xhrSse;
  xhr.open('POST', 'https://chat.deepseek.com/api/v0/chat/edit_message');
  xhr.send('{}');
  await waitFor(() => api.app.records.length === 1, 'XHR capture');
  const record = api.app.records[0];
  assert.equal(record.kind, 'edit_message');
  assert.equal(record.answer, 'XHR 答案');
  assert.equal(record.filtered, false);
  assert.equal(record.finalStatus, 'FINISHED');
  assert.equal(xhr.responseText, xhrSse, 'XHR responseText must stay untouched');
  console.log('xhr hook ok');
}

console.log('ALL TESTS PASSED');
