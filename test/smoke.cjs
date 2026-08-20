// Smoke test for dsh-context-compressor:
// 1. node --check on lib/index.js + lib/client.js
// 2. Host half: apply() registers the POST /api/dsh-context-compressor/compress
//    route; the handler reads settings, guards (disabled / bad-request /
//    session-not-found / busy-open-turn / active-compaction / empty), and on
//    success replays the session surface through a mocked llm.stream, creates a
//    NEW session in the same cwd with parentSession lineage, injects the framed
//    summary as the first user message, flushes, and responds with the new id.
// 3. Client bundle: the additive header.actions registration, SSR renders of
//    the action button (idle / blank / confirm states), and compressRequest
//    against a mocked fetch (ok + failure paths).
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const pkg = path.resolve(__dirname, '..');
const bundle = path.join(pkg, 'lib/client.js');
const hostFile = path.join(pkg, 'lib/index.js');

// The host half imports harness packages. When this checkout has no
// node_modules (fresh clone), junction the harness install's node_modules
// from $DSH_HARNESS_NODE_MODULES so the smoke test still runs against a real
// install.
const localNodeModules = path.join(pkg, 'node_modules');
const harnessModules = process.env.DSH_HARNESS_NODE_MODULES ?? 'C:/Users/cbn/.dsh/profiles/node_modules';
if (!fs.existsSync(localNodeModules) && fs.existsSync(harnessModules)) {
  fs.symlinkSync(harnessModules, localNodeModules, 'junction');
}

// --- 1. syntax ---
execFileSync(process.execPath, ['--check', bundle], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', hostFile], { stdio: 'inherit' });
console.log('OK: node --check passed (client.js + index.js)');

// --- 2. host route tests ---
async function hostTests() {
  const host = await import('file:///' + hostFile.replace(/\\/g, '/'));
  if (host.name !== 'dsh-context-compressor-host') throw new Error('bad host name: ' + host.name);
  for (const service of ['webServer', 'settings', 'sessions', 'llm']) {
    if (!host.inject.includes(service)) throw new Error('host missing inject: ' + service);
  }

  const registeredRoutes = [];
  let compressConfig = {
    enabled: true,
    maxInputChars: 20000,
    maxTokens: 2048,
    summarizationProvider: '',
    summarizationModel: '',
  };
  // Source session fixture: two surface nodes, a routed header, a cwd.
  const sourceEvents = [
    { type: 'user/message', seq: 0, time: 1, data: { role: 'user', content: '帮我写一个脚本' } },
    { type: 'assistant/message', seq: 1, time: 2, data: { role: 'assistant', content: '好的，脚本如下：' } },
  ];
  const makeSource = (events) => ({
    id: 'session-1',
    header: { id: 'session-1', cwd: 'C:/work' },
    events,
    surface: { nodes: events.map((e) => e.seq) },
    requestHeader: () => ({ system: '你是一个助手', tools: [{ type: 'function' }], config: { provider: 'asdf', model: 'qwen38' } }),
    deriveEventMessage: () => ({ role: 'user', content: 'replayed' }),
  });
  // Fresh-session fixture created by ctx.sessions.create.
  let createdMeta = null;
  let appended = [];
  let flushed = [];
  const freshSession = {
    id: 'session-2',
    append(type, message, opts) { appended.push({ type, message, opts }); },
  };
  const ctx = {
    effect(fn) { fn(); },
    inject(services, cb) {
      cb({
        settings: { register: () => ({ get: () => compressConfig }) },
        effect: () => {},
      });
    },
    webServer: {
      register(route) { registeredRoutes.push(route); return () => {}; },
    },
    sessions: {
      get: (id) => (id === 'session-1' ? makeSource(sourceEvents) : undefined),
      create: (id, options) => {
        createdMeta = options?.meta ?? null;
        return freshSession;
      },
      flush: async (session) => {
        flushed.push(session.id);
      },
    },
    llm: {
      stream: async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '要点一：' };
        yield { type: 'text-delta', index: 0, text: '写了一个脚本。' };
        yield { type: 'text-delta', index: 1, blockType: 'text', text: '' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  host.apply(ctx);
  const route = registeredRoutes.find((r) => r.path === '/api/dsh-context-compressor/compress');
  if (route === undefined) throw new Error('compress route not registered');
  if (route.kind !== 'exact') throw new Error('wrong route kind: ' + JSON.stringify(route));
  console.log('OK: host registers the compress route');

  function fakeRes() {
    let status = 0;
    let body = '';
    return {
      res: {
        writeHead(s) { status = s; },
        end(b) { body = b; },
      },
      status: () => status,
      body: () => body,
    };
  }
  function bodyStream(text) {
    const chunks = Buffer.from(text, 'utf8');
    return {
      [Symbol.asyncIterator]() {
        let sent = false;
        return {
          next: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: chunks };
          },
        };
      },
    };
  }
  const json = async (f) => JSON.parse(f.body());

  // disabled -> 200 disabled
  compressConfig.enabled = false;
  let f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  let parsed = await json(f);
  if (f.status() !== 200 || parsed.ok !== false || parsed.error.code !== 'disabled') {
    throw new Error('disabled path wrong: ' + f.status() + ' ' + f.body());
  }
  compressConfig.enabled = true;
  console.log('OK: host route disabled path');

  // bad JSON -> 400 bad-request
  f = fakeRes();
  await route.handler(bodyStream('not json'), f.res);
  parsed = await json(f);
  if (f.status() !== 400 || parsed.error.code !== 'bad-request') {
    throw new Error('bad-request path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route bad-request path');

  // missing sessionId -> 400 bad-request
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({})), f.res);
  parsed = await json(f);
  if (f.status() !== 400 || parsed.error.code !== 'bad-request') {
    throw new Error('missing-sessionId path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route missing-sessionId path');

  // unknown session -> 404 session-not-found
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'nope' })), f.res);
  parsed = await json(f);
  if (f.status() !== 404 || parsed.error.code !== 'session-not-found') {
    throw new Error('session-not-found path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route session-not-found path');

  // open turn -> 409 busy
  ctx.sessions.get = (id) => makeSource([...sourceEvents, { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } }]);
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  parsed = await json(f);
  if (f.status() !== 409 || parsed.error.code !== 'busy') {
    throw new Error('busy path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route busy (open turn) path');

  // active compaction -> 409 busy
  ctx.sessions.get = (id) => makeSource([...sourceEvents, { type: 'compaction/start', seq: 2, time: 3, data: { compactionId: 'c-1' } }]);
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  parsed = await json(f);
  if (f.status() !== 409 || parsed.error.code !== 'busy') {
    throw new Error('active-compaction path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route active-compaction path');

  // empty surface -> 422 empty
  ctx.sessions.get = (id) => makeSource([]);
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  parsed = await json(f);
  if (f.status() !== 422 || parsed.error.code !== 'empty') {
    throw new Error('empty path wrong: ' + f.status() + ' ' + f.body());
  }
  console.log('OK: host route empty path');

  // success: replay + summarize + new session + framed checkpoint + flush
  appended = [];
  flushed = [];
  createdMeta = null;
  ctx.sessions.get = (id) => makeSource(sourceEvents);
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  parsed = await json(f);
  if (f.status() !== 200 || parsed.ok !== true) throw new Error('success path wrong: ' + f.status() + ' ' + f.body());
  if (parsed.newSessionId !== 'session-2') throw new Error('wrong new session id: ' + parsed.newSessionId);
  if (parsed.sourceSessionId !== 'session-1') throw new Error('wrong source session id');
  if (!parsed.summary.includes('写了一个脚本')) throw new Error('summary missing model output: ' + parsed.summary);
  if (parsed.provider !== 'asdf' || parsed.model !== 'qwen38') {
    throw new Error('wrong summarization route: ' + parsed.provider + '/' + parsed.model);
  }
  if (createdMeta === null || createdMeta.cwd !== 'C:/work' || createdMeta.parentSession !== 'session-1') {
    throw new Error('new session meta wrong: ' + JSON.stringify(createdMeta));
  }
  if (appended.length !== 1 || appended[0].type !== 'user/message') throw new Error('checkpoint not appended as user/message');
  if (appended[0].opts?.surfaceOp !== 'append') throw new Error('checkpoint append missing surfaceOp marker: ' + JSON.stringify(appended[0].opts));
  const text = appended[0].message.content.map((part) => part.text ?? '').join('');
  if (!text.includes('自动生成的上下文压缩摘要')) throw new Error('checkpoint preamble missing: ' + text);
  if (!text.includes('<compacted-summary>')) throw new Error('checkpoint open tag missing: ' + text);
  if (!text.includes('</compacted-summary>')) throw new Error('checkpoint close tag missing: ' + text);
  if (!text.includes('写了一个脚本')) throw new Error('checkpoint missing the summary: ' + text);
  if (flushed.length !== 1 || flushed[0] !== 'session-2') throw new Error('new session not flushed: ' + JSON.stringify(flushed));
  console.log('OK: host route success (replay → summarize → new session → checkpoint → flush)');

  // summarization failure -> 502 provider-error
  ctx.llm.stream = async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM', message: 'boom' } } };
  };
  f = fakeRes();
  await route.handler(bodyStream(JSON.stringify({ sessionId: 'session-1' })), f.res);
  parsed = await json(f);
  if (f.status() !== 502 || parsed.error.code !== 'provider-error') {
    throw new Error('provider-error path wrong: ' + f.status() + ' ' + f.body());
  }
  ctx.llm.stream = async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '要点一：' };
    yield { type: 'text-delta', index: 0, text: '写了一个脚本。' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  console.log('OK: host route provider-error path');
}

// --- 3. client bundle tests ---
async function clientTests() {
  const react = require(path.join(harnessModules, 'react'));
  const jsxRuntime = require(path.join(harnessModules, 'react/jsx-runtime'));
  const webReactShim = {
    bindSnapshotSelector: (store) => (selector) => selector(store.getSnapshot()),
  };

  const loader = {};
  global.window = {
    __ModuleLoader__: {
      load(entry) {
        loader.id = entry.id;
        loader.exports = entry.factory((spec) => {
          if (spec === 'react') return react;
          if (spec === 'react/jsx-runtime') return jsxRuntime;
          if (spec === '@deepseek-ai/dsh-client-web-react') return webReactShim;
          throw new Error('unexpected require: ' + spec);
        });
      },
    },
  };
  try {
    const source = fs.readFileSync(bundle, 'utf8');
    (0, eval)(source);
  } finally {
    delete global.window;
  }
  if (loader.id !== 'dsh-context-compressor') throw new Error('wrong bundle id: ' + loader.id);
  const client = loader.exports;
  if (client.inject.length !== 2 || client.inject[0] !== 'slots' || client.inject[1] !== 'sessions') {
    throw new Error('wrong client inject: ' + JSON.stringify(client.inject));
  }
  console.log('OK: client bundle loads, inject slots+sessions');

  // registration: one additive entry on the header.actions list seat
  const entries = [];
  const ctx = {
    get: (name) => (name === 'sessions' ? sessionsMock : undefined),
    slots: {
      inject(key, factory) {
        if (key !== 'conversation.session.header.actions') throw new Error('wrong injected seat: ' + key);
        const registerCall = factory();
        registerCall();
        return () => {};
      },
      register(opts, component) {
        entries.push({ opts, component });
        return () => {};
      },
    },
  };
  const sessionsMock = {
    list: {
      getSnapshot: () => ({ ids: ['session-1'], byId: { 'session-1': { title: '写脚本' } }, current: 'session-1' }),
    },
    refresh: async () => {},
    open: () => {},
    binding: () => undefined,
  };
  client.apply(ctx);
  const actionEntries = entries.filter((e) => e.opts.name === 'conversation.session.header.actions');
  if (actionEntries.length !== 1) throw new Error('expected one header.actions entry, got ' + actionEntries.length);
  const action = actionEntries[0];
  if (action.opts.id !== 'context-compressor') throw new Error('wrong header action id: ' + action.opts.id);
  if (action.opts.priority !== 10) throw new Error('wrong header action priority');
  console.log('OK: client registers the header.actions chain entry');

  // SSR: idle button renders for a non-blank session
  const renderer = require(path.join(harnessModules, 'react-dom/server'));
  const idleHtml = renderer.renderToString(react.createElement(client.CompressHeaderAction, {
    useSession: (sel) => sel({ sessionId: 'session-1', blank: false, running: false }),
    sessions: sessionsMock,
    useSessions: (sel) => sel(sessionsMock.list.getSnapshot()),
  }));
  if (!idleHtml.includes('压缩')) throw new Error('idle button missing: ' + idleHtml);
  console.log('OK: client SSR renders the idle compress button');

  // SSR: a blank session renders nothing
  const blankHtml = renderer.renderToString(react.createElement(client.CompressHeaderAction, {
    useSession: (sel) => sel({ sessionId: 'session-1', blank: true, running: false }),
    sessions: sessionsMock,
    useSessions: (sel) => sel(sessionsMock.list.getSnapshot()),
  }));
  if (blankHtml !== '') throw new Error('blank session must render nothing: ' + blankHtml);
  console.log('OK: client SSR hides the button on a blank session');

  // compressRequest: ok path and failure path against a mocked fetch
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => ({
      json: async () => ({ ok: true, newSessionId: 'session-2', summary: '要点', sourceSessionId: 'session-1' }),
    });
    const ok = await client.compressRequest('session-1');
    if (ok.newSessionId !== 'session-2' || !ok.summary.includes('要点')) throw new Error('compressRequest ok wrong: ' + JSON.stringify(ok));
    console.log('OK: compressRequest success path');

    global.fetch = async () => ({
      json: async () => ({ ok: false, error: { code: 'busy', message: 'busy' } }),
    });
    let failed = false;
    try {
      await client.compressRequest('session-1');
    } catch (error) {
      failed = String(error.message).includes('busy');
    }
    if (!failed) throw new Error('compressRequest failure path did not throw');
    console.log('OK: compressRequest failure path');
  } finally {
    global.fetch = originalFetch;
  }
}

async function main() {
  await hostTests();
  await clientTests();
  console.log('all smoke tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
