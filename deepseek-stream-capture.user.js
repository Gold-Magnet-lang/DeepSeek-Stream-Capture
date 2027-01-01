// ==UserScript==
// @name         DeepSeek 流式捕获 · Markdown 导出
// @namespace    https://chat.deepseek.com/
// @version      1.0.0
// @description  实时捕获 DeepSeek 网页端 completion / edit_message 响应流，保留被内容过滤撤回的思考与回答，并导出为可读的 Markdown。
// @match        https://chat.deepseek.com/*
// @run-at       document-start
// @grant        unsafeWindow
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const pageWindow =
    (typeof unsafeWindow !== 'undefined' && unsafeWindow) ||
    (typeof window !== 'undefined' ? window : globalThis);
  const testSink = pageWindow.__DS_STREAM_CAPTURE_TEST__;
  const noInit = Boolean(testSink && testSink.noInit);
  const SCRIPT_MARK = '__dsStreamCaptureInstalled__';

  if (!noInit) {
    if (pageWindow[SCRIPT_MARK]) return;
    try {
      pageWindow[SCRIPT_MARK] = true;
    } catch (err) {
      // 页面禁止扩展属性时，脚本依然继续工作。
    }
  }

  const ROUTE_RE = /\/chat\/(completion|edit_message)\/?$/i;
  const KIND_LABEL = {
    completion: '新对话',
    edit_message: '修改消息',
  };
  const KNOWN_TYPES = new Set(['THINK', 'RESPONSE', 'TEMPLATE_RESPONSE', 'TIP']);
  // 抓包中，结束时的内容过滤批次会直接把 response 的字段放在根级补丁里：
  // {"v":[{"p":"status","v":"CONTENT_FILTER"},{"p":"fragments","v":[...]}]}。
  // 这些字段属于 response，需要并回 response 路径，否则最终模板不会覆盖旧回答。
  const RESPONSE_ROOT_FIELDS = new Set([
    'message_id',
    'parent_id',
    'model',
    'role',
    'thinking_enabled',
    'ban_edit',
    'ban_regenerate',
    'status',
    'quasi_status',
    'incomplete_message',
    'accumulated_token_usage',
    'usage_breakdown',
    'feedback',
    'inserted_at',
    'search_enabled',
    'fragments',
    'conversation_mode',
    'has_pending_fragment',
    'auto_continue',
    'search_triggered',
    'extra_search_providers',
  ]);
  const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
  const STORAGE_KEY = 'ds_stream_capture_v1';
  const MAX_RECORDS = 20;
  const MAX_STORED_CHARS = 700000;
  const UI_HOST_ID = 'ds-stream-capture-root';
  const XHR_META = Symbol('dsStreamCaptureMeta');

  // ---------------------------------------------------------------------------
  // 通用工具
  // ---------------------------------------------------------------------------

  function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function hasOwn(object, key) {
    return Object.prototype.hasOwnProperty.call(object, key);
  }

  function pad2(number) {
    return String(number).padStart(2, '0');
  }

  function formatNumber(number) {
    const value = Number(number) || 0;
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function formatDateTime(milliseconds) {
    const date = new Date(milliseconds);
    return (
      date.getFullYear() +
      '-' +
      pad2(date.getMonth() + 1) +
      '-' +
      pad2(date.getDate()) +
      ' ' +
      pad2(date.getHours()) +
      ':' +
      pad2(date.getMinutes()) +
      ':' +
      pad2(date.getSeconds())
    );
  }

  function formatShortDateTime(milliseconds) {
    const date = new Date(milliseconds);
    return (
      date.getFullYear() +
      '-' +
      pad2(date.getMonth() + 1) +
      '-' +
      pad2(date.getDate()) +
      ' ' +
      pad2(date.getHours()) +
      ':' +
      pad2(date.getMinutes())
    );
  }

  function cleanTitle(value) {
    return String(value == null ? '' : value)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  function trimEnd(value) {
    return String(value == null ? '' : value).replace(/\s+$/, '');
  }

  function makeId(timestamp) {
    return timestamp.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function currentPageTitle() {
    try {
      return cleanTitle(pageWindow.document && pageWindow.document.title);
    } catch (err) {
      return '';
    }
  }

  // ---------------------------------------------------------------------------
  // URL 匹配
  // ---------------------------------------------------------------------------

  function matchEndpoint(rawUrl) {
    try {
      const base = (pageWindow.location && pageWindow.location.href) || 'https://chat.deepseek.com/';
      const url = new URL(String(rawUrl || ''), base);
      if (url.hostname !== 'chat.deepseek.com') return null;
      const matched = ROUTE_RE.exec(url.pathname);
      if (!matched) return null;
      const kind = matched[1].toLowerCase();
      return {
        kind,
        label: KIND_LABEL[kind] || kind,
        path: url.pathname,
      };
    } catch (err) {
      return null;
    }
  }

  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    try {
      return String(input);
    } catch (err) {
      return '';
    }
  }

  // ---------------------------------------------------------------------------
  // SSE 分帧：正确保留跨 chunk 的行和 CRLF
  // ---------------------------------------------------------------------------

  class SSEParser {
    constructor(onEvent) {
      this.onEvent = onEvent;
      this.buffer = '';
      this.eventName = '';
      this.dataLines = [];
      this.bomChecked = false;
    }

    feed(text) {
      if (!text) return;
      if (!this.bomChecked) {
        this.bomChecked = true;
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      }
      this.buffer += text;

      let start = 0;
      const buffer = this.buffer;
      for (let index = 0; index < buffer.length; index++) {
        const code = buffer.charCodeAt(index);
        if (code !== 10 && code !== 13) continue;

        const lineEnd = index;
        if (code === 13) {
          // 末尾的孤立 CR 可能是被 chunk 拆开的 CRLF，先等下一块。
          if (index === buffer.length - 1) break;
          if (buffer.charCodeAt(index + 1) === 10) index++;
        }

        const line = buffer.slice(start, lineEnd);
        start = index + 1;
        this.handleLine(line);
      }

      if (start > 0) this.buffer = buffer.slice(start);
    }

    handleLine(line) {
      if (line === '') {
        this.dispatch();
        return;
      }
      if (line.charCodeAt(0) === 58) return; // 以冒号开头的是注释

      const colon = line.indexOf(':');
      let field;
      let value;
      if (colon === -1) {
        field = line;
        value = '';
      } else {
        field = line.slice(0, colon);
        value = line.slice(colon + 1);
        if (value.charCodeAt(0) === 32) value = value.slice(1);
      }

      if (field === 'event') {
        this.eventName = value.trim();
      } else if (field === 'data') {
        this.dataLines.push(value);
      }
    }

    dispatch() {
      const event = this.eventName;
      const lines = this.dataLines;
      this.eventName = '';
      this.dataLines = [];
      if (!lines.length) return;
      try {
        this.onEvent(event, lines.join('\n'));
      } catch (err) {
        // 单个坏事件不能中断整个流。
      }
    }

    finish() {
      if (this.buffer) {
        let line = this.buffer;
        if (line.endsWith('\r')) line = line.slice(0, -1);
        this.buffer = '';
        this.handleLine(line);
      }
      this.dispatch();
    }
  }

  // ---------------------------------------------------------------------------
  // 协议重放：普通增量、路径补丁、根级批量补丁
  // ---------------------------------------------------------------------------

  function normalizeFragments(fragments) {
    if (!Array.isArray(fragments)) return [];
    const result = [];
    for (const fragment of fragments) {
      if (!isObject(fragment)) continue;
      const copy = {
        type: typeof fragment.type === 'string' ? fragment.type : 'UNKNOWN',
        content: typeof fragment.content === 'string' ? fragment.content : '',
      };
      if (fragment.id !== undefined) copy.id = fragment.id;
      if (fragment.stage_id !== undefined) copy.stage_id = fragment.stage_id;
      if (fragment.elapsed_secs !== undefined) copy.elapsed_secs = fragment.elapsed_secs;
      result.push(copy);
    }
    return result;
  }

  function cloneFragments(fragments) {
    return normalizeFragments(fragments);
  }

  function fragmentsHaveSubstantiveContent(fragments) {
    for (const fragment of fragments) {
      if (
        isObject(fragment) &&
        typeof fragment.content === 'string' &&
        fragment.content.length > 0 &&
        fragment.type !== 'TEMPLATE_RESPONSE'
      ) {
        return true;
      }
    }
    return false;
  }

  function contentOfType(fragments, type) {
    return fragments
      .filter(
        (fragment) =>
          isObject(fragment) &&
          fragment.type === type &&
          typeof fragment.content === 'string' &&
          fragment.content.length > 0
      )
      .map((fragment) => fragment.content)
      .join('\n\n');
  }

  function uniqueNonEmpty(values) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
      if (typeof value !== 'string' || !value) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
    return result.join('\n\n');
  }

  function collectOtherFragments(fragments) {
    const result = [];
    for (const fragment of fragments) {
      if (!isObject(fragment)) continue;
      if (KNOWN_TYPES.has(fragment.type)) continue;
      if (typeof fragment.content !== 'string' || !fragment.content.length) continue;
      result.push({ type: fragment.type || 'UNKNOWN', content: fragment.content });
    }
    return result;
  }

  function clonePlain(value) {
    if (Array.isArray(value)) return value.map(clonePlain);
    if (isObject(value)) {
      const result = {};
      for (const key of Object.keys(value)) {
        if (DANGEROUS_KEYS.has(key)) continue;
        result[key] = clonePlain(value[key]);
      }
      return result;
    }
    return value;
  }

  function mergeObjects(target, source) {
    for (const key of Object.keys(source)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      const value = source[key];
      if (Array.isArray(value)) {
        target[key] = value.slice();
      } else if (isObject(value)) {
        if (!isObject(target[key])) target[key] = {};
        mergeObjects(target[key], value);
      } else {
        target[key] = value;
      }
    }
    return target;
  }

  function decodePointerSegment(segment) {
    return segment.replace(/~1/g, '/').replace(/~0/g, '~');
  }

  function parsePath(path) {
    return String(path || '')
      .replace(/^\/+/, '')
      .split('/')
      .filter((part) => part.length > 0)
      .map(decodePointerSegment);
  }

  function looksLikeIndex(segment) {
    return segment === '-1' || /^\d+$/.test(segment);
  }

  function arrayIndex(array, segment) {
    if (segment === '-1') return array.length - 1;
    if (!/^\d+$/.test(segment)) return -1;
    return Number(segment);
  }

  function isFragmentsPath(parts) {
    return (
      parts.length >= 2 &&
      parts[parts.length - 2] === 'response' &&
      parts[parts.length - 1] === 'fragments'
    );
  }

  class Reconstructor {
    constructor() {
      this.state = {};
      this.ready = null;
      this.lastRich = null;
      this.filtered = false;
      this.frames = 0;
      this.badFrames = 0;
      this.unknownFrames = 0;
      this.closed = false;
      this.done = false;
    }

    consume(eventName, data) {
      this.frames++;
      const name = eventName || '';
      if (data === '[DONE]' || data === 'DONE') {
        this.done = true;
        return;
      }

      let payload;
      try {
        payload = JSON.parse(data);
      } catch (err) {
        this.badFrames++;
        return;
      }

      if (name === 'ready') {
        if (isObject(payload)) this.ready = payload;
        return;
      }
      if (name === 'close') {
        this.closed = true;
        return;
      }
      if (name === 'update_session' || name === 'update_chat_status') return;

      if (Array.isArray(payload)) {
        this.applyRootBatch(payload);
      } else if (isObject(payload) && typeof payload.p === 'string') {
        this.applyPath(payload.p, payload.o || 'SET', payload.v);
      } else if (isObject(payload) && hasOwn(payload, 'v')) {
        this.applyRootValue(payload.v);
      } else {
        this.unknownFrames++;
      }
    }

    getResponse() {
      if (!isObject(this.state.response)) this.state.response = {};
      return this.state.response;
    }

    getFragments() {
      const response = this.getResponse();
      if (!Array.isArray(response.fragments)) response.fragments = [];
      return response.fragments;
    }

    applyRootValue(value) {
      if (typeof value === 'string') {
        this.appendPlainText(value);
      } else if (Array.isArray(value)) {
        this.applyRootBatch(value);
      } else if (isObject(value)) {
        if (typeof value.p === 'string') {
          this.applyPath(value.p, value.o || 'SET', value.v);
        } else {
          this.applyRootObject(value);
        }
      } else {
        this.unknownFrames++;
      }
    }

    applyRootObject(object) {
      if (
        isObject(object.response) &&
        Array.isArray(object.response.fragments)
      ) {
        this.beforeFragmentsReplace();
      }
      mergeObjects(this.state, object);
      this.refreshFilterFlags();
    }

    applyRootBatch(items) {
      for (const item of items) {
        if (isObject(item) && typeof item.p === 'string') {
          const field = item.p.split('/')[0];
          const path = RESPONSE_ROOT_FIELDS.has(field)
            ? 'response/' + item.p
            : item.p;
          this.applyPath(path, item.o || 'SET', item.v);
        } else {
          this.unknownFrames++;
        }
      }
    }

    beforeFragmentsReplace() {
      const current = this.getFragments();
      if (current.length && fragmentsHaveSubstantiveContent(current)) {
        this.lastRich = cloneFragments(current);
      }
    }

    appendPlainText(text) {
      const fragments = this.getFragments();
      if (!fragments.length) {
        fragments.push({ type: 'RESPONSE', content: '' });
      }
      let last = fragments[fragments.length - 1];
      if (!isObject(last)) {
        last = { type: 'RESPONSE', content: '' };
        fragments[fragments.length - 1] = last;
      }
      last.content = (typeof last.content === 'string' ? last.content : '') + text;
      this.refreshFilterFlags();
    }

    applyPath(rawPath, rawOperation, value) {
      const parts = parsePath(rawPath);
      if (!parts.length) {
        this.unknownFrames++;
        return;
      }
      if (parts.some((part) => DANGEROUS_KEYS.has(part))) {
        this.unknownFrames++;
        return;
      }

      const operation = String(rawOperation || 'SET').toUpperCase();

      if (operation === 'BATCH') {
        if (!Array.isArray(value)) {
          this.unknownFrames++;
          return;
        }
        for (const item of value) {
          if (!isObject(item) || typeof item.p !== 'string') {
            this.unknownFrames++;
            continue;
          }
          this.applyPath(parts.join('/') + '/' + item.p, item.o || 'SET', item.v);
        }
        return;
      }

      if (operation !== 'SET' && operation !== 'APPEND') {
        this.unknownFrames++;
        return;
      }

      if (operation === 'SET') {
        const replacesFragments =
          (isFragmentsPath(parts) && Array.isArray(value)) ||
          (parts.length === 1 &&
            parts[0] === 'response' &&
            isObject(value) &&
            Array.isArray(value.fragments));
        if (replacesFragments) this.beforeFragmentsReplace();
      }

      if (!this.writePath(parts, operation, value)) {
        this.unknownFrames++;
        return;
      }
      this.refreshFilterFlags();
    }

    writePath(parts, operation, value) {
      let parent = this.state;
      for (let index = 0; index < parts.length - 1; index++) {
        const segment = parts[index];
        if (Array.isArray(parent)) {
          const position = arrayIndex(parent, segment);
          if (position < 0 || position >= parent.length) return false;
          parent = parent[position];
        } else if (isObject(parent)) {
          if (!hasOwn(parent, segment)) {
            parent[segment] = looksLikeIndex(parts[index + 1]) ? [] : {};
          }
          parent = parent[segment];
        } else {
          return false;
        }
      }

      const last = parts[parts.length - 1];
      if (Array.isArray(parent)) {
        const position = arrayIndex(parent, last);
        if (position < 0 || position >= parent.length) return false;
        if (operation === 'APPEND') {
          const oldValue = parent[position];
          if (typeof oldValue === 'string' && typeof value === 'string') {
            parent[position] = oldValue + value;
          } else if (Array.isArray(oldValue) && Array.isArray(value)) {
            parent[position] = oldValue.concat(value);
          } else {
            parent[position] = clonePlain(value);
          }
        } else {
          parent[position] = clonePlain(value);
        }
        return true;
      }

      if (!isObject(parent)) return false;
      if (operation === 'APPEND') {
        const oldValue = hasOwn(parent, last) ? parent[last] : undefined;
        if (typeof oldValue === 'string' && typeof value === 'string') {
          parent[last] = oldValue + value;
        } else if (Array.isArray(oldValue) && Array.isArray(value)) {
          parent[last] = oldValue.concat(value);
        } else {
          parent[last] = clonePlain(value);
        }
      } else {
        parent[last] = clonePlain(value);
      }
      return true;
    }

    refreshFilterFlags() {
      const response = this.getResponse();
      if (response.status === 'CONTENT_FILTER' || response.quasi_status === 'CONTENT_FILTER') {
        this.filtered = true;
      }
      const fragments = this.getFragments();
      for (const fragment of fragments) {
        if (isObject(fragment) && fragment.type === 'TEMPLATE_RESPONSE') {
          this.filtered = true;
          break;
        }
      }
    }

    finalize() {
      const response = this.getResponse();
      const current = normalizeFragments(this.getFragments());
      const rich = this.lastRich ? normalizeFragments(this.lastRich) : [];
      const currentAnswer = contentOfType(current, 'RESPONSE');
      const richAnswer = contentOfType(rich, 'RESPONSE');
      const status = typeof response.status === 'string' ? response.status : '';
      const quasiStatus =
        typeof response.quasi_status === 'string' ? response.quasi_status : '';
      const filtered =
        this.filtered || status === 'CONTENT_FILTER' || quasiStatus === 'CONTENT_FILTER';

      let primary;
      let recovered = false;
      if (filtered && !currentAnswer && richAnswer) {
        primary = rich;
        recovered = true;
      } else {
        primary = current;
        recovered = filtered && Boolean(currentAnswer);
      }

      let think = contentOfType(primary, 'THINK');
      if (!think && filtered) think = contentOfType(rich, 'THINK');

      let answer = contentOfType(primary, 'RESPONSE');
      if (!answer) answer = contentOfType(primary, 'TEMPLATE_RESPONSE');

      const tipsSource = primary === rich ? primary : current;
      let tips = contentOfType(tipsSource, 'TIP');
      if (primary !== rich && rich.length) {
        tips = uniqueNonEmpty([tips, contentOfType(rich, 'TIP')]);
      }

      const others = collectOtherFragments(primary);
      const finalTemplate = contentOfType(current, 'TEMPLATE_RESPONSE');
      const finalResponseText = finalTemplate || (filtered ? contentOfType(current, 'RESPONSE') : '');

      let finalStatus;
      if (status === 'CONTENT_FILTER' || quasiStatus === 'CONTENT_FILTER') {
        finalStatus = 'CONTENT_FILTER';
      } else {
        finalStatus = quasiStatus && quasiStatus !== 'WIP' ? quasiStatus : status || quasiStatus;
      }

      const finished =
        this.closed ||
        this.done ||
        status === 'FINISHED' ||
        status === 'CONTENT_FILTER' ||
        quasiStatus === 'FINISHED' ||
        quasiStatus === 'CONTENT_FILTER';

      const ready = isObject(this.ready) ? this.ready : {};
      const requestMessageId = Number.isFinite(ready.request_message_id)
        ? ready.request_message_id
        : null;
      const responseMessageId = Number.isFinite(ready.response_message_id)
        ? ready.response_message_id
        : Number.isFinite(response.message_id)
          ? response.message_id
          : null;

      return {
        requestMessageId,
        responseMessageId,
        modelType: typeof ready.model_type === 'string' ? ready.model_type : '',
        think,
        answer,
        tips,
        others,
        filtered,
        recovered,
        finalDisplay: finalResponseText,
        finalTemplate,
        finalStatus,
        incomplete: !finished,
        frames: this.frames,
        badFrames: this.badFrames,
        unknownFrames: this.unknownFrames,
      };
    }
  }

  // ---------------------------------------------------------------------------
  // 单次响应流的生命周期
  // ---------------------------------------------------------------------------

  class CaptureSession {
    constructor(meta, title, startedAt) {
      const timestamp = startedAt || Date.now();
      this.meta = meta || { kind: 'completion', label: '新对话' };
      this.startedAt = timestamp;
      this.id = makeId(timestamp);
      this.titleAtStart = cleanTitle(title);
      this.reconstructor = new Reconstructor();
      this.parser = new SSEParser((event, data) => this.reconstructor.consume(event, data));
      this.decoder = null;
      this.finished = false;
      this.record = null;
    }

    feed(chunk) {
      if (this.finished || !chunk) return;
      if (!this.decoder) this.decoder = new TextDecoder('utf-8');
      const text = this.decoder.decode(chunk, { stream: true });
      if (text) this.parser.feed(text);
    }

    feedText(text) {
      if (!this.finished && text) this.parser.feed(text);
    }

    finish() {
      if (this.finished) return this.record;
      this.finished = true;

      if (this.decoder) {
        try {
          const tail = this.decoder.decode();
          if (tail) this.parser.feed(tail);
        } catch (err) {
          // 解码尾部失败时，仍使用已捕获的内容。
        }
      }
      try {
        this.parser.finish();
      } catch (err) {
        // 最后一个不完整事件不应导致整次捕获失败。
      }

      let result;
      try {
        result = this.reconstructor.finalize();
      } catch (err) {
        return null;
      }

      const hasContent =
        result.think ||
        result.answer ||
        result.tips ||
        result.finalTemplate ||
        result.others.length > 0;
      if (!hasContent) return null;

      const title = currentPageTitle() || this.titleAtStart || 'DeepSeek 对话';
      this.record = {
        version: 1,
        id: this.id,
        at: this.startedAt,
        kind: this.meta.kind,
        title,
        requestMessageId: result.requestMessageId,
        responseMessageId: result.responseMessageId,
        modelType: result.modelType,
        think: result.think,
        answer: result.answer,
        tips: result.tips,
        others: result.others,
        filtered: result.filtered,
        recovered: result.recovered,
        finalDisplay: result.finalDisplay,
        finalTemplate: result.finalTemplate,
        finalStatus: result.finalStatus,
        incomplete: result.incomplete,
        chars: {
          think: result.think.length,
          answer: result.answer.length,
        },
      };
      return this.record;
    }
  }

  // ---------------------------------------------------------------------------
  // Markdown 输出
  // ---------------------------------------------------------------------------

  function inlineText(value) {
    return String(value == null ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/\s*\n\s*/g, ' ')
      .trim();
  }

  function statusLabel(status) {
    switch (status) {
      case 'CONTENT_FILTER':
        return '内容过滤';
      case 'FINISHED':
        return '已完成';
      case 'WIP':
        return '生成中';
      case 'INCOMPLETE':
        return '未完成';
      default:
        return status || '未知';
    }
  }

  function finalStatusOf(record) {
    if (record.filtered) return record.finalStatus || 'CONTENT_FILTER';
    if (record.incomplete) return 'INCOMPLETE';
    if (record.finalStatus && record.finalStatus !== 'WIP') return record.finalStatus;
    return 'FINISHED';
  }

  function buildMetadata(record) {
    const lines = [];
    lines.push('- **捕获时间**：' + formatDateTime(record.at));
    if (record.title) lines.push('- **页面标题**：' + inlineText(record.title));
    lines.push('- **接口**：' + KIND_LABEL[record.kind] + '（`' + record.kind + '`）');
    if (record.requestMessageId != null || record.responseMessageId != null) {
      const requestId = record.requestMessageId == null ? '?' : record.requestMessageId;
      const responseId = record.responseMessageId == null ? '?' : record.responseMessageId;
      lines.push('- **消息 ID**：request ' + requestId + ' → response ' + responseId);
    }

    const status = finalStatusOf(record);
    const isKnown = status === 'CONTENT_FILTER' || status === 'FINISHED';
    lines.push(
      '- **网页最终状态**：' +
        statusLabel(status) +
        (isKnown ? '（`' + status + '`）' : '')
    );
    if (record.finalTemplate) {
      lines.push('- **网页最终显示**：' + inlineText(record.finalTemplate));
    }
    if (record.incomplete) {
      lines.push('- **捕获完整性**：未收到结束信号，内容可能不完整');
    }
    return lines.join('\n');
  }

  function buildWarnings(record) {
    const warnings = [];
    if (record.filtered) {
      if (record.recovered) {
        warnings.push(
          '> **网页端已触发内容过滤。** 下面的“回答”是过滤前从响应流中捕获的原文；它已被网页界面撤下或替换。'
        );
      } else {
        warnings.push(
          '> **网页端触发了内容过滤。** 本次流中没有捕获到过滤前的回答正文；下面的“回答”是过滤后网页最终显示的内容。'
        );
      }
    }
    if (record.incomplete) {
      warnings.push('> **捕获未完成。** 响应流在结束信号到达前中断，以下内容可能不完整。');
    }
    return warnings.join('\n\n');
  }

  function buildRecordSections(record, level) {
    const heading = '#'.repeat(level);
    const sections = [];

    if (record.think) {
      sections.push(heading + ' 思考过程\n\n' + trimEnd(record.think));
    }

    const answerTitle = record.filtered
      ? record.recovered
        ? '回答（过滤前原文）'
        : '回答（网页最终显示）'
      : '回答';
    if (record.answer) {
      sections.push(heading + ' ' + answerTitle + '\n\n' + trimEnd(record.answer));
    } else {
      sections.push(heading + ' ' + answerTitle + '\n\n（没有捕获到回答正文）');
    }

    if (record.tips) {
      sections.push(heading + ' 网页提示\n\n' + trimEnd(record.tips));
    }

    if (record.others && record.others.length) {
      const subheading = '#'.repeat(Math.min(level + 1, 6));
      const extra = record.others
        .map((fragment) => subheading + ' ' + fragment.type + '\n\n' + trimEnd(fragment.content))
        .join('\n\n');
      sections.push(heading + ' 其他片段\n\n' + extra);
    }

    return sections;
  }

  function buildMarkdownForRecord(record) {
    const chunks = ['# DeepSeek 对话记录', buildMetadata(record)];
    const warnings = buildWarnings(record);
    if (warnings) chunks.push(warnings);
    const sections = buildRecordSections(record, 2);
    if (sections.length) {
      chunks.push('---');
      chunks.push(sections.join('\n\n'));
    }
    return chunks.filter(Boolean).join('\n\n') + '\n';
  }

  function buildMarkdownForRecords(records) {
    const list = Array.isArray(records) ? records : [];
    const chunks = ['# DeepSeek 对话记录'];
    chunks.push(
      [
        '- **导出时间**：' + formatDateTime(Date.now()),
        '- **记录数**：' + list.length,
        '- **说明**：以下内容由浏览器端从响应流捕获，按原样整理为 Markdown。',
      ].join('\n')
    );

    list.forEach((record, index) => {
      chunks.push('---');
      chunks.push(
        '## ' +
          (index + 1) +
          '. ' +
          formatDateTime(record.at) +
          ' · ' +
          (KIND_LABEL[record.kind] || record.kind)
      );
      chunks.push(buildMetadata(record));
      const warnings = buildWarnings(record);
      if (warnings) chunks.push(warnings);
      const sections = buildRecordSections(record, 3);
      if (sections.length) chunks.push(sections.join('\n\n'));
    });

    return chunks.filter(Boolean).join('\n\n') + '\n';
  }

  function fileStamp(milliseconds) {
    const date = new Date(milliseconds);
    return (
      date.getFullYear() +
      pad2(date.getMonth() + 1) +
      pad2(date.getDate()) +
      '_' +
      pad2(date.getHours()) +
      pad2(date.getMinutes()) +
      pad2(date.getSeconds())
    );
  }

  function safeFilePart(value, maxLength) {
    return String(value == null ? '' : value)
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/, '')
      .slice(0, maxLength);
  }

  function fileNameForRecord(record) {
    const kind = record.kind === 'edit_message' ? '修改消息' : '新对话';
    const title = safeFilePart(record.title, 24);
    return (
      'DeepSeek_' +
      kind +
      '_' +
      fileStamp(record.at) +
      (title ? '_' + title : '') +
      '.md'
    );
  }

  function fileNameForAll() {
    return 'DeepSeek_对话记录_' + fileStamp(Date.now()) + '.md';
  }

  // ---------------------------------------------------------------------------
  // 本地持久化与记录管理
  // ---------------------------------------------------------------------------

  const app = {
    records: [],
    autoDownload: false,
  };

  function storageArea() {
    try {
      return pageWindow.localStorage || null;
    } catch (err) {
      return null;
    }
  }

  function estimateRecordChars(record) {
    let total =
      (record.think ? record.think.length : 0) +
      (record.answer ? record.answer.length : 0) +
      (record.tips ? record.tips.length : 0) +
      (record.finalDisplay ? record.finalDisplay.length : 0) +
      (record.finalTemplate ? record.finalTemplate.length : 0) +
      500;
    if (Array.isArray(record.others)) {
      for (const fragment of record.others) {
        total += fragment && typeof fragment.content === 'string' ? fragment.content.length : 0;
      }
    }
    return total;
  }

  function normalizeStoredRecord(record) {
    if (!isObject(record)) return null;
    const timestamp = Number.isFinite(record.at) ? record.at : Date.now();
    const kind = record.kind === 'edit_message' ? 'edit_message' : 'completion';
    const think = typeof record.think === 'string' ? record.think : '';
    const answer = typeof record.answer === 'string' ? record.answer : '';
    const others = Array.isArray(record.others)
      ? record.others
          .filter((fragment) => isObject(fragment) && typeof fragment.content === 'string')
          .map((fragment) => ({
            type: typeof fragment.type === 'string' ? fragment.type : 'UNKNOWN',
            content: fragment.content,
          }))
      : [];
    return {
      version: 1,
      id: typeof record.id === 'string' ? record.id : makeId(timestamp),
      at: timestamp,
      kind,
      title: cleanTitle(record.title),
      requestMessageId: Number.isFinite(record.requestMessageId)
        ? record.requestMessageId
        : null,
      responseMessageId: Number.isFinite(record.responseMessageId)
        ? record.responseMessageId
        : null,
      modelType: typeof record.modelType === 'string' ? record.modelType : '',
      think,
      answer,
      tips: typeof record.tips === 'string' ? record.tips : '',
      others,
      filtered: Boolean(record.filtered),
      recovered: Boolean(record.recovered),
      finalDisplay: typeof record.finalDisplay === 'string' ? record.finalDisplay : '',
      finalTemplate: typeof record.finalTemplate === 'string' ? record.finalTemplate : '',
      finalStatus: typeof record.finalStatus === 'string' ? record.finalStatus : '',
      incomplete: Boolean(record.incomplete),
      chars: {
        think: think.length,
        answer: answer.length,
      },
    };
  }

  function pruneRecords(records) {
    if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;
    let total = 0;
    for (const record of records) total += estimateRecordChars(record);
    while (records.length > 1 && total > MAX_STORED_CHARS) {
      const removed = records.pop();
      total -= estimateRecordChars(removed);
    }
  }

  function loadStore() {
    const storage = storageArea();
    if (!storage) return;
    let payload;
    try {
      payload = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    } catch (err) {
      payload = null;
    }
    if (!isObject(payload)) return;

    app.autoDownload = payload.autoDownload === true;
    if (Array.isArray(payload.records)) {
      app.records = payload.records
        .map(normalizeStoredRecord)
        .filter(Boolean)
        .sort((left, right) => right.at - left.at);
    }
    pruneRecords(app.records);
  }

  function saveStore() {
    pruneRecords(app.records);
    const storage = storageArea();
    if (!storage) return;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        storage.setItem(
          STORAGE_KEY,
          JSON.stringify({
            version: 1,
            autoDownload: app.autoDownload,
            records: app.records,
          })
        );
        return;
      } catch (err) {
        if (app.records.length <= 1) return;
        app.records.pop();
      }
    }
  }

  function addRecord(record) {
    app.records.unshift(record);
    pruneRecords(app.records);
    saveStore();
    renderUI();
    if (app.autoDownload) maybeAutoDownload(record);
  }

  function downloadMarkdown(markdown, filename) {
    const doc = pageWindow.document;
    if (!doc) return;
    const BlobCtor = pageWindow.Blob || Blob;
    const urlApi = pageWindow.URL || URL;
    const blob = new BlobCtor([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = urlApi.createObjectURL(blob);
    const anchor = doc.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    (doc.body || doc.documentElement).appendChild(anchor);
    anchor.click();
    anchor.remove();
    const later = pageWindow.setTimeout || setTimeout;
    later(() => {
      try {
        urlApi.revokeObjectURL(url);
      } catch (err) {
        // 忽略回收失败。
      }
    }, 10000);
  }

  function maybeAutoDownload(record) {
    if (!app.autoDownload) return;
    try {
      downloadMarkdown(buildMarkdownForRecord(record), fileNameForRecord(record));
    } catch (err) {
      console.warn('[DS 流式捕获] 自动下载失败：', err);
    }
  }

  // ---------------------------------------------------------------------------
  // 捕获钩子：fetch 与 XHR
  // ---------------------------------------------------------------------------

  function beginCapture(meta) {
    return new CaptureSession(meta, currentPageTitle(), Date.now());
  }

  function completeCapture(session) {
    if (!session) return;
    let record = null;
    try {
      record = session.finish();
    } catch (err) {
      console.warn('[DS 流式捕获] 整理响应流失败：', err);
      return;
    }
    if (!record) return;
    try {
      addRecord(record);
    } catch (err) {
      console.warn('[DS 流式捕获] 保存记录失败：', err);
    }
  }

  function startFetchCapture(response, meta) {
    if (!response || !response.ok || !response.body || typeof response.clone !== 'function') {
      return;
    }
    let clone;
    let reader;
    try {
      clone = response.clone();
      if (!clone.body || typeof clone.body.getReader !== 'function') return;
      reader = clone.body.getReader();
    } catch (err) {
      return;
    }

    const session = beginCapture(meta);
    (async function readClone() {
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          if (step.value) session.feed(step.value);
        }
      } catch (err) {
        // 页面主动停止生成、标签页关闭或网络断开都会走到这里。
      }
      completeCapture(session);
    })();
  }

  function installFetchHook() {
    const target = pageWindow;
    const originalFetch = target.fetch;
    if (typeof originalFetch !== 'function') return false;
    if (originalFetch.__dsStreamCaptureWrapped) return true;

    const wrappedFetch = function (input) {
      let meta = null;
      try {
        meta = matchEndpoint(requestUrl(input));
      } catch (err) {
        meta = null;
      }

      const promise = originalFetch.apply(this || target, arguments);
      if (!meta) return promise;

      return promise.then(
        (response) => {
          try {
            startFetchCapture(response, meta);
          } catch (err) {
            // 捕获失败绝不能影响网页自身的请求。
          }
          return response;
        },
        (error) => {
          throw error;
        }
      );
    };

    try {
      wrappedFetch.__dsStreamCaptureWrapped = true;
    } catch (err) {
      // 无法标记时，下面的安装幂等性仍由原型标记兜底。
    }

    try {
      target.fetch = wrappedFetch;
      return true;
    } catch (err) {
      return false;
    }
  }

  function attachXhrCapture(xhr, meta) {
    let session = null;
    let offset = 0;
    let finished = false;

    function read() {
      if (finished) return;
      try {
        const responseType = xhr.responseType;
        if (responseType && responseType !== 'text') return;
        const text = xhr.responseText || '';
        if (text.length > offset) {
          if (!session) session = beginCapture(meta);
          session.feedText(text.slice(offset));
          offset = text.length;
        }
      } catch (err) {
        // 非文本响应或尚未可读时，交给后续事件再试。
      }
    }

    function finish() {
      if (finished) return;
      read();
      finished = true;
      if (session) completeCapture(session);
    }

    xhr.addEventListener('progress', read);
    xhr.addEventListener('load', read);
    xhr.addEventListener('loadend', finish);
  }

  function installXhrHook() {
    const XHR = pageWindow.XMLHttpRequest;
    if (!XHR || !XHR.prototype) return false;
    const prototype = XHR.prototype;
    const originalOpen = prototype.open;
    const originalSend = prototype.send;
    if (typeof originalOpen !== 'function' || typeof originalSend !== 'function') return false;
    if (originalOpen.__dsStreamCaptureWrapped) return true;

    const wrappedOpen = function (method, url) {
      let meta = null;
      try {
        meta = matchEndpoint(typeof url === 'string' ? url : String(url));
      } catch (err) {
        meta = null;
      }
      try {
        this[XHR_META] = meta;
      } catch (err) {
        // 个别 XHR 实例不可扩展时忽略。
      }
      return originalOpen.apply(this, arguments);
    };

    const wrappedSend = function () {
      let meta = null;
      try {
        meta = this[XHR_META];
      } catch (err) {
        meta = null;
      }
      if (meta) {
        try {
          attachXhrCapture(this, meta);
        } catch (err) {
          // 捕获失败不影响页面。
        }
      }
      return originalSend.apply(this, arguments);
    };

    try {
      wrappedOpen.__dsStreamCaptureWrapped = true;
      prototype.open = wrappedOpen;
      prototype.send = wrappedSend;
      return true;
    } catch (err) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 悬浮面板
  // ---------------------------------------------------------------------------

  let ui = null;

  function kindLabel(kind) {
    return KIND_LABEL[kind] || kind;
  }

  function badgeFor(record) {
    if (record.filtered && record.recovered) {
      return { text: '过滤前原文', className: 'badge badge-warn' };
    }
    if (record.filtered) {
      return { text: '已过滤', className: 'badge badge-warn' };
    }
    if (record.incomplete) {
      return { text: '未完成', className: 'badge badge-muted' };
    }
    return { text: '已完成', className: 'badge badge-ok' };
  }

  function createElement(tag, className, text) {
    const element = ui.doc.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }

  function createRecordItem(record) {
    const item = createElement('article', 'item');

    const top = createElement('div', 'item-top');
    top.appendChild(createElement('span', 'kind', kindLabel(record.kind)));
    const time = createElement('span', 'time', formatShortDateTime(record.at));
    time.title = formatDateTime(record.at);
    top.appendChild(time);
    const badgeInfo = badgeFor(record);
    top.appendChild(createElement('span', badgeInfo.className, badgeInfo.text));
    item.appendChild(top);

    const title = createElement('div', 'item-title', record.title || 'DeepSeek 对话');
    title.title = record.title || 'DeepSeek 对话';
    item.appendChild(title);

    const meta = createElement('div', 'item-meta');
    const thinkChars = record.chars ? record.chars.think : record.think.length;
    const answerChars = record.chars ? record.chars.answer : record.answer.length;
    meta.appendChild(createElement('span', '', '思考 ' + formatNumber(thinkChars) + ' 字'));
    meta.appendChild(createElement('span', '', '回答 ' + formatNumber(answerChars) + ' 字'));
    item.appendChild(meta);

    const actions = createElement('div', 'item-actions');
    const exportButton = createElement('button', 'mini', '导出 .md');
    exportButton.type = 'button';
    exportButton.addEventListener('click', () => {
      try {
        downloadMarkdown(buildMarkdownForRecord(record), fileNameForRecord(record));
      } catch (err) {
        console.warn('[DS 流式捕获] 导出失败：', err);
      }
    });
    actions.appendChild(exportButton);
    item.appendChild(actions);

    return item;
  }

  function renderUI() {
    if (!ui) return;
    const count = app.records.length;
    ui.count.textContent = String(count);
    ui.count.hidden = count === 0;
    ui.fab.title = count ? 'DeepSeek 流捕获：已保存 ' + count + ' 条' : 'DeepSeek 流捕获';
    ui.exportAll.disabled = count === 0;
    ui.clear.disabled = count === 0;
    ui.list.replaceChildren();

    if (!count) {
      const empty = createElement('div', 'empty');
      empty.appendChild(createElement('strong', '', '还没有捕获到回答'));
      empty.appendChild(
        createElement(
          'span',
          '',
          '在对话页正常提问即可。脚本只读取 completion / edit_message 的响应副本，不会改动页面显示。'
        )
      );
      ui.list.appendChild(empty);
      return;
    }

    const fragment = ui.doc.createDocumentFragment();
    for (const record of app.records) fragment.appendChild(createRecordItem(record));
    ui.list.appendChild(fragment);
  }

  function setPanelOpen(open) {
    if (!ui) return;
    ui.panel.hidden = !open;
    ui.fab.setAttribute('aria-expanded', String(open));
    if (open) renderUI();
  }

  function initUI() {
    if (ui) return;
    const doc = pageWindow.document;
    if (!doc || !doc.documentElement) return;
    if (doc.getElementById(UI_HOST_ID)) return;

    const host = doc.createElement('div');
    host.id = UI_HOST_ID;
    host.setAttribute(
      'style',
      'all: initial !important; position: fixed !important; right: 16px !important; bottom: 16px !important; z-index: 2147483647 !important;'
    );
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .wrap {
          --bg: #ffffff;
          --fg: #1f2329;
          --muted: #6b7280;
          --line: rgba(31, 35, 41, 0.12);
          --accent: #4d6bfe;
          --accent-strong: #3f5ae8;
          --chip: rgba(255, 255, 255, 0.2);
          --ok-bg: #e7f6ec;
          --ok-fg: #1d6b3a;
          --warn-bg: #fff2d8;
          --warn-fg: #8a5200;
          --muted-bg: #eef0f3;
          --shadow: 0 14px 40px rgba(15, 23, 42, 0.20);
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 10px;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
            "Microsoft YaHei", sans-serif;
          font-size: 13px;
          line-height: 1.45;
          color: var(--fg);
          text-align: left;
        }
        @media (prefers-color-scheme: dark) {
          .wrap {
            --bg: #202124;
            --fg: #e8eaed;
            --muted: #9aa0a6;
            --line: rgba(255, 255, 255, 0.14);
            --ok-bg: #1d3b29;
            --ok-fg: #9be3b5;
            --warn-bg: #473716;
            --warn-fg: #ffd58a;
            --muted-bg: #303134;
            --shadow: 0 14px 40px rgba(0, 0, 0, 0.50);
          }
        }
        button { font: inherit; }
        button:focus-visible, input:focus-visible {
          outline: 2px solid var(--accent);
          outline-offset: 2px;
        }
        .fab {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          min-height: 36px;
          padding: 0 12px;
          border: 0;
          border-radius: 999px;
          background: var(--accent);
          color: #ffffff;
          font-weight: 600;
          font-size: 13px;
          letter-spacing: 0.01em;
          cursor: pointer;
          box-shadow: 0 6px 20px rgba(77, 107, 254, 0.40);
          white-space: nowrap;
        }
        .fab:hover { background: var(--accent-strong); }
        .fab-mark {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 20px;
          height: 20px;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.20);
          font-size: 10px;
          font-weight: 700;
          letter-spacing: 0;
        }
        .count {
          min-width: 19px;
          height: 19px;
          padding: 0 5px;
          border-radius: 999px;
          background: var(--chip);
          color: #ffffff;
          font-size: 11px;
          line-height: 19px;
          text-align: center;
        }
        .panel {
          width: 364px;
          max-width: calc(100vw - 24px);
          overflow: hidden;
          border: 1px solid var(--line);
          border-radius: 14px;
          background: var(--bg);
          box-shadow: var(--shadow);
        }
        .panel[hidden] { display: none !important; }
        .head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 12px 14px 6px;
        }
        .brand {
          font-size: 14px;
          font-weight: 700;
          letter-spacing: 0.01em;
        }
        .icon-btn {
          width: 26px;
          height: 26px;
          padding: 0;
          border: 0;
          border-radius: 7px;
          background: transparent;
          color: var(--muted);
          font-size: 20px;
          line-height: 24px;
          cursor: pointer;
        }
        .icon-btn:hover { background: var(--muted-bg); color: var(--fg); }
        .hint {
          padding: 0 14px 9px;
          color: var(--muted);
          font-size: 12px;
          line-height: 1.5;
        }
        .toolbar {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px 12px;
          padding: 0 14px 10px;
        }
        .primary {
          min-height: 32px;
          padding: 0 11px;
          border: 1px solid var(--accent);
          border-radius: 8px;
          background: var(--accent);
          color: #ffffff;
          font-weight: 600;
          cursor: pointer;
        }
        .primary:hover { background: var(--accent-strong); }
        .primary:disabled { opacity: 0.42; cursor: not-allowed; }
        .check {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          color: var(--muted);
          font-size: 12px;
          cursor: pointer;
          user-select: none;
        }
        .check input { margin: 0; accent-color: var(--accent); }
        .list {
          max-height: min(48vh, 430px);
          overflow-y: auto;
          padding: 0 14px 4px;
          border-top: 1px solid var(--line);
          scrollbar-width: thin;
        }
        .empty {
          display: flex;
          flex-direction: column;
          gap: 5px;
          padding: 16px 0 14px;
          color: var(--muted);
          font-size: 12px;
          line-height: 1.55;
        }
        .empty strong { color: var(--fg); font-size: 13px; }
        .item { padding: 11px 0 10px; }
        .item + .item { border-top: 1px solid var(--line); }
        .item-top {
          display: flex;
          align-items: center;
          gap: 7px;
          min-height: 20px;
        }
        .kind { font-weight: 600; }
        .time { color: var(--muted); font-size: 12px; }
        .badge {
          margin-left: auto;
          padding: 1px 6px;
          border-radius: 999px;
          font-size: 11px;
          font-weight: 600;
          white-space: nowrap;
        }
        .badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
        .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
        .badge-muted { background: var(--muted-bg); color: var(--muted); }
        .item-title {
          margin-top: 3px;
          overflow: hidden;
          color: var(--fg);
          font-size: 12px;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .item-meta {
          display: flex;
          gap: 12px;
          margin-top: 5px;
          color: var(--muted);
          font-size: 12px;
        }
        .item-actions { margin-top: 7px; }
        .mini {
          min-height: 28px;
          padding: 0 9px;
          border: 1px solid var(--line);
          border-radius: 7px;
          background: transparent;
          color: var(--fg);
          font-size: 12px;
          cursor: pointer;
        }
        .mini:hover { border-color: var(--accent); color: var(--accent); }
        .foot {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 8px 14px 9px;
          border-top: 1px solid var(--line);
          color: var(--muted);
          font-size: 11px;
        }
        .link {
          padding: 0;
          border: 0;
          background: transparent;
          color: var(--accent);
          font-size: 11px;
          cursor: pointer;
        }
        .link:hover { text-decoration: underline; }
        .link:disabled { opacity: 0.4; cursor: not-allowed; text-decoration: none; }
      </style>
      <div class="wrap">
        <section class="panel" id="panel" hidden aria-label="DeepSeek 流捕获面板">
          <header class="head">
            <div class="brand">DeepSeek 流捕获</div>
            <button class="icon-btn" id="close" type="button" aria-label="收起面板" title="收起">×</button>
          </header>
          <div class="hint">实时保存 completion / edit_message 的思考与回答；触发内容过滤时，保留过滤前原文。</div>
          <div class="toolbar">
            <button class="primary" id="export-all" type="button">导出全部 .md</button>
            <label class="check">
              <input id="auto-dl" type="checkbox">
              <span>完成后自动下载</span>
            </label>
          </div>
          <div class="list" id="list"></div>
          <footer class="foot">
            <span>仅保存在本机 · 最多 20 条</span>
            <button class="link" id="clear" type="button">清空</button>
          </footer>
        </section>
        <button class="fab" id="fab" type="button" aria-label="打开 DeepSeek 流捕获面板" aria-expanded="false" title="DeepSeek 流捕获">
          <span class="fab-mark" aria-hidden="true">DS</span>
          <span>捕获</span>
          <span class="count" id="fab-count" hidden>0</span>
        </button>
      </div>
    `;

    ui = {
      doc,
      host,
      shadow,
      panel: shadow.getElementById('panel'),
      fab: shadow.getElementById('fab'),
      count: shadow.getElementById('fab-count'),
      exportAll: shadow.getElementById('export-all'),
      autoDownload: shadow.getElementById('auto-dl'),
      list: shadow.getElementById('list'),
      clear: shadow.getElementById('clear'),
      close: shadow.getElementById('close'),
    };

    ui.autoDownload.checked = app.autoDownload;
    doc.documentElement.appendChild(host);

    ui.fab.addEventListener('click', () => {
      setPanelOpen(ui.panel.hidden);
    });
    ui.close.addEventListener('click', () => {
      setPanelOpen(false);
      try {
        ui.fab.focus();
      } catch (err) {
        // 忽略聚焦失败。
      }
    });
    ui.exportAll.addEventListener('click', () => {
      if (!app.records.length) return;
      try {
        downloadMarkdown(buildMarkdownForRecords(app.records), fileNameForAll());
      } catch (err) {
        console.warn('[DS 流式捕获] 导出全部失败：', err);
      }
    });
    ui.autoDownload.addEventListener('change', () => {
      app.autoDownload = ui.autoDownload.checked;
      saveStore();
    });
    ui.clear.addEventListener('click', () => {
      if (!app.records.length) return;
      let confirmed = false;
      try {
        confirmed = pageWindow.confirm('确定清空全部捕获记录？此操作不可恢复。');
      } catch (err) {
        confirmed = false;
      }
      if (!confirmed) return;
      app.records.length = 0;
      saveStore();
      renderUI();
    });
    shadow.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !ui.panel.hidden) {
        setPanelOpen(false);
        try {
          ui.fab.focus();
        } catch (err) {
          // 忽略聚焦失败。
        }
      }
    });

    renderUI();
  }

  // ---------------------------------------------------------------------------
  // 启动与测试导出
  // ---------------------------------------------------------------------------

  function bootstrap() {
    try {
      loadStore();
    } catch (err) {
      // 本地存储不可用时继续纯内存运行。
    }
    try {
      installFetchHook();
    } catch (err) {
      // 页面可能冻结了 fetch。
    }
    try {
      installXhrHook();
    } catch (err) {
      // 页面可能冻结了 XMLHttpRequest。
    }

    const doc = pageWindow.document;
    if (!doc) return;
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', initUI, { once: true });
    } else {
      initUI();
    }
  }

  const publicApi = {
    SSEParser,
    Reconstructor,
    CaptureSession,
    matchEndpoint,
    buildMarkdownForRecord,
    buildMarkdownForRecords,
    fileNameForRecord,
    fileNameForAll,
    finalStatusOf,
    cleanTitle,
    kindLabel,
    installFetchHook,
    installXhrHook,
    app,
  };

  if (testSink) {
    testSink.exports = publicApi;
    if (noInit) return;
  }

  bootstrap();
})();
