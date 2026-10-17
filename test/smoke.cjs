// Smoke test for dsh-context-compressor (harness 0.2.0 config + client contract):
// 1. node --check on lib/index.js + lib/client.js
// 2. Host half: exports name / inject / Config / DEFAULTS (the 0.2.0 config
//    channel that replaced the removed settings.register()) and never injects
//    the removed `settings` service; apply(ctx, config) registers the
//    POST /api/dsh-context-compressor/compress route; the route reads the
//    apply() config with per-field fallback to the composition defaults; the
//    handler guards (bad-request / session-not-found / busy-open-turn /
//    active-compaction / empty / disabled), and on success replays the session
//    surface — through session.snapshotEvents(), the 0.2.0 replacement for the
//    removed synchronous session.events accessor — through a mocked llm.stream,
//    creates a NEW session in the same cwd with parentSession lineage, injects
//    the framed summary as the first user message, flushes, and responds.
// 3. Client bundle: loads with only react + react/jsx-runtime (the removed
//    @deepseek-ai/dsh-client-web-react must no longer be required), injects
//    slots+sessions, registers the additive header.actions entry, and covers
//    the 0.2.0 pieces: evaluateSnapshot() over the new SessionSnapshot fields,
//    the non-reactive title read (ObservableSnapshot.getSnapshot), the
//    retain/ready/rename/release continuation path (sessions.open() is gone),
//    compressRequest against a mocked fetch, and the SSR renders.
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

const ROUTE_PATH = '/api/dsh-context-compressor/compress';

// --- 1. syntax ---
execFileSync(process.execPath, ['--check', bundle], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', hostFile], { stdio: 'inherit' });
console.log('OK: node --check passed (client.js + index.js)');

// --- 2. host half: Config export, route, handler guards ---
async function hostTests() {
  const host = await import('file:///' + hostFile.replace(/\\/g, '/'));
  if (host.name !== 'dsh-context-compressor-host') throw new Error('bad host name: ' + host.name);
  for (const service of ['webServer', 'sessions', 'llm']) {
    if (!host.inject.includes(service)) throw new Error('host missing inject: ' + service);
  }
  if (host.inject.includes('settings')) throw new Error('host must not inject the removed settings service');
  if (typeof host.Config?.['~standard']?.validate !== 'function') throw new Error('Config is not a Standard Schema');
  const composed = host.Config({});
  if (JSON.stringify(composed) !== JSON.stringify(host.DEFAULTS)) {
    throw new Error('Config defaults drifted from DEFAULTS: ' + JSON.stringify(composed));
  }
  console.log('OK: host exports name/inject/Config/DEFAULTS (loader config channel, no settings)');

  // Source session fixture: two surface nodes, a routed header, a cwd.
  const sourceEvents = [
    { type: 'user/message', seq: 0, time: 1, data: { role: 'user', content: '帮我写一个脚本' } },
    { type: 'assistant/message', seq: 1, time: 2, data: { role: 'assistant', content: '好的，脚本如下：' } },
  ];
  const makeSource = (events) => ({
    id: 'session-1',
    header: { id: 'session-1', cwd: 'C:/work' },
    // 0.2.0 removed the synchronous `session.events` accessor; snapshotEvents()
    // is its frozen replacement (see sessionEvents() in lib/index.js).
    snapshotEvents: () => events,
    surface: { nodes: events.map((event) => event.seq) },
    requestHeader: () => ({ system: '你是一个助手', tools: [{ type: 'function' }], config: { provider: 'asdf', model: 'qwen38' } }),
    deriveEventMessage: () => ({ role: 'user', content: 'replayed' }),
  });

  /** A stream that emits one text block and a normal finish. */
  function textStream(...parts) {
    return async function* stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      for (const part of parts) yield { type: 'text-delta', index: 0, text: part };
      yield { type: 'finish', reason: { kind: 'stop' } };
    };
  }

  /** One host context plus the observations its mocks record. */
  function makeHarness() {
    const state = {
      source: makeSource(sourceEvents),
      stream: textStream('写了一个脚本。'),
      routes: [],
      llmCalls: [],
      created: [],
      appended: [],
      flushed: [],
    };
    const freshSession = {
      id: 'session-2',
      append(type, message, opts) { state.appended.push({ type, message, opts }); },
    };
    const ctx = {
      effect(fn) { fn(); },
      webServer: { register(route) { state.routes.push(route); return () => {}; } },
      sessions: {
        get: (id) => (id === 'session-1' ? state.source : undefined),
        create: (id, options) => {
          state.created.push({ id, options });
          return freshSession;
        },
        flush: async (session) => { state.flushed.push(session.id); },
      },
      llm: {
        stream(options) {
          state.llmCalls.push(options);
          return state.stream();
        },
      },
    };
    const route = () => {
      const found = state.routes.find((candidate) => candidate.path === ROUTE_PATH);
      if (found === undefined) throw new Error('compress route not registered');
      return found;
    };
    return { ctx, state, route };
  }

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
  /** POST one body through the route and parse the JSON response. */
  async function call(route, payload) {
    const f = fakeRes();
    await route.handler(bodyStream(typeof payload === 'string' ? payload : JSON.stringify(payload)), f.res);
    let json;
    try {
      json = JSON.parse(f.body());
    } catch {
      throw new Error('route answered non-JSON: ' + f.status() + ' ' + f.body());
    }
    return { status: f.status(), body: f.body(), json };
  }

  // --- bare mount: composition defaults ---
  const bare = makeHarness();
  host.apply(bare.ctx);
  const bareRoute = bare.route();
  if (bareRoute.kind !== 'exact') throw new Error('wrong route kind: ' + JSON.stringify(bareRoute));
  console.log('OK: host registers the compress route (apply without config)');

  let response = await call(bareRoute, 'not json');
  if (response.status !== 400 || response.json.error.code !== 'bad-request') {
    throw new Error('bad-request path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route bad-request path');

  response = await call(bareRoute, {});
  if (response.status !== 400 || response.json.error.code !== 'bad-request') {
    throw new Error('missing-sessionId path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route missing-sessionId path');

  response = await call(bareRoute, { sessionId: '   ' });
  if (response.status !== 400 || response.json.error.code !== 'bad-request') {
    throw new Error('blank-sessionId path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route blank-sessionId path');

  response = await call(bareRoute, { sessionId: 'nope' });
  if (response.status !== 404 || response.json.error.code !== 'session-not-found') {
    throw new Error('session-not-found path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route session-not-found path');

  bare.state.source = makeSource([...sourceEvents, { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } }]);
  response = await call(bareRoute, { sessionId: 'session-1' });
  if (response.status !== 409 || response.json.error.code !== 'busy') {
    throw new Error('open-turn path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route busy (open turn) path');

  bare.state.source = makeSource([...sourceEvents, { type: 'compaction/start', seq: 2, time: 3, data: { compactionId: 'c-1' } }]);
  response = await call(bareRoute, { sessionId: 'session-1' });
  if (response.status !== 409 || response.json.error.code !== 'busy') {
    throw new Error('active-compaction path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route active-compaction path');

  // A settled log must not read as busy: turn/start closed by turn/end, and a
  // closed compaction pair, both end on their terminator.
  bare.state.source = makeSource([
    ...sourceEvents,
    { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'compaction/start', seq: 4, time: 5, data: { compactionId: 'c-1' } },
    { type: 'compaction/end', seq: 5, time: 6, data: { compactionId: 'c-1' } },
  ]);
  response = await call(bareRoute, { sessionId: 'session-1' });
  if (response.status !== 200 || response.json.ok !== true) {
    throw new Error('settled-log path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route treats a settled log as idle');

  bare.state.source = makeSource([]);
  response = await call(bareRoute, { sessionId: 'session-1' });
  if (response.status !== 422 || response.json.error.code !== 'empty') {
    throw new Error('empty path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route empty path');

  // --- success: replay -> summarize -> new session -> checkpoint -> flush ---
  const ok = makeHarness();
  host.apply(ok.ctx);
  const okRoute = ok.route();
  response = await call(okRoute, { sessionId: 'session-1' });
  if (response.status !== 200 || response.json.ok !== true) {
    throw new Error('success path wrong: ' + response.status + ' ' + response.body);
  }
  if (response.json.newSessionId !== 'session-2') throw new Error('wrong new session id: ' + response.json.newSessionId);
  if (response.json.sourceSessionId !== 'session-1') throw new Error('wrong source session id');
  if (!response.json.summary.includes('写了一个脚本')) throw new Error('summary missing model output: ' + response.json.summary);
  if (response.json.provider !== 'asdf' || response.json.model !== 'qwen38') {
    throw new Error('wrong summarization route: ' + response.json.provider + '/' + response.json.model);
  }
  if (ok.state.llmCalls.length !== 1) throw new Error('expected one summarization call, got ' + ok.state.llmCalls.length);
  const envelope = ok.state.llmCalls[0];
  if (envelope.maxTokens !== 2048) {
    throw new Error('default token budget wrong: ' + JSON.stringify(envelope.maxTokens));
  }
  if (envelope.sessionId !== 'session-1' || envelope.purpose !== 'compaction') {
    throw new Error('wrong summarization envelope: ' + JSON.stringify({ sessionId: envelope.sessionId, purpose: envelope.purpose }));
  }
  if (envelope.system !== '你是一个助手') throw new Error('replay must carry the session system prompt');
  if (!Array.isArray(envelope.tools) || envelope.tools.length !== 1) throw new Error('replay must carry the session tools');
  if (envelope.messages.length !== 3) throw new Error('replay envelope must be surface + instruction, got ' + envelope.messages.length);
  if (envelope.messages[0].content !== 'replayed') throw new Error('replay must keep the derived messages in front');
  const instruction = envelope.messages[envelope.messages.length - 1];
  if (!String(instruction.content?.[0]?.text ?? '').includes('压缩成一段精简的中文上下文摘要')) {
    throw new Error('the condensation directive must be the final user message');
  }
  const created = ok.state.created[0];
  if (created === undefined) throw new Error('fresh session not created');
  if (created.options?.meta?.cwd !== 'C:/work' || created.options?.meta?.parentSession !== 'session-1') {
    throw new Error('new session meta wrong: ' + JSON.stringify(created.options));
  }
  if (ok.state.appended.length !== 1 || ok.state.appended[0].type !== 'user/message') {
    throw new Error('checkpoint not appended as user/message');
  }
  if (ok.state.appended[0].opts?.surfaceOp !== 'append') {
    throw new Error('checkpoint append missing surfaceOp marker: ' + JSON.stringify(ok.state.appended[0].opts));
  }
  const checkpointText = ok.state.appended[0].message.content.map((part) => part.text ?? '').join('');
  if (!checkpointText.includes('自动生成的上下文压缩摘要')) throw new Error('checkpoint preamble missing: ' + checkpointText);
  if (!checkpointText.includes('<compacted-summary>')) throw new Error('checkpoint open tag missing: ' + checkpointText);
  if (!checkpointText.includes('</compacted-summary>')) throw new Error('checkpoint close tag missing: ' + checkpointText);
  if (!checkpointText.includes('写了一个脚本')) throw new Error('checkpoint missing the summary: ' + checkpointText);
  if (ok.state.flushed.length !== 1 || ok.state.flushed[0] !== 'session-2') {
    throw new Error('new session not flushed: ' + JSON.stringify(ok.state.flushed));
  }
  console.log('OK: host route success (replay -> summarize -> new session -> checkpoint -> flush)');

  // --- summarization failure -> 502 provider-error ---
  const failing = makeHarness();
  host.apply(failing.ctx);
  failing.state.stream = async function* stream() {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UPSTREAM', message: 'boom' } } };
  };
  response = await call(failing.route(), { sessionId: 'session-1' });
  if (response.status !== 502 || response.json.error.code !== 'provider-error' || !response.json.error.message.includes('boom')) {
    throw new Error('provider-error path wrong: ' + response.status + ' ' + response.body);
  }
  if (failing.state.created.length !== 0) throw new Error('a failed summarization must not create a session');
  console.log('OK: host route provider-error path');

  // --- truncated summarization -> 502 (fail closed) ---
  const truncated = makeHarness();
  host.apply(truncated.ctx);
  truncated.state.stream = async function* stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: '半截' };
    yield { type: 'finish', reason: { kind: 'max-tokens' } };
  };
  response = await call(truncated.route(), { sessionId: 'session-1' });
  if (response.status !== 502 || response.json.error.code !== 'provider-error') {
    throw new Error('max-tokens path wrong: ' + response.status + ' ' + response.body);
  }
  console.log('OK: host route rejects a truncated summary');

  // --- disabled: the apply() config switch ---
  const off = makeHarness();
  host.apply(off.ctx, { enabled: false });
  response = await call(off.route(), { sessionId: 'session-1' });
  if (response.status !== 200 || response.json.ok !== false || response.json.error.code !== 'disabled') {
    throw new Error('disabled path wrong: ' + response.status + ' ' + response.body);
  }
  if (off.state.llmCalls.length !== 0) throw new Error('a disabled plugin must not call the model');
  console.log('OK: host route honors the apply() disabled switch');

  // --- partial config: overrides apply, missing fields fall back to defaults ---
  const partial = makeHarness();
  host.apply(partial.ctx, { maxTokens: 512 });
  response = await call(partial.route(), { sessionId: 'session-1' });
  if (response.status !== 200 || response.json.ok !== true) {
    throw new Error('partial-config path wrong: ' + response.status + ' ' + response.body);
  }
  if (partial.state.llmCalls[0].maxTokens !== 512) {
    throw new Error('maxTokens override not applied: ' + partial.state.llmCalls[0].maxTokens);
  }
  if (partial.state.llmCalls[0].provider !== 'asdf' || partial.state.llmCalls[0].model !== 'qwen38') {
    throw new Error('an unset override must keep following the session route');
  }
  console.log('OK: host route applies a partial apply() config over the defaults');

  // --- explicit provider/model override wins over the session route ---
  const override = makeHarness();
  host.apply(override.ctx, { summarizationProvider: 'prov-x', summarizationModel: 'model-y', maxInputChars: 1 });
  response = await call(override.route(), { sessionId: 'session-1' });
  if (response.status !== 200 || response.json.ok !== true) {
    throw new Error('override path wrong: ' + response.status + ' ' + response.body);
  }
  if (response.json.provider !== 'prov-x' || response.json.model !== 'model-y') {
    throw new Error('configured summarization route not used: ' + response.json.provider + '/' + response.json.model);
  }
  // maxInputChars=1: the newest-first replay keeps only the first (newest) node.
  if (override.state.llmCalls[0].messages.length !== 2) {
    throw new Error('replay character cap not applied: ' + override.state.llmCalls[0].messages.length);
  }
  console.log('OK: host route honors the configured summarization route + replay cap');
}

// --- 3. client bundle tests ---
async function clientTests() {
  const react = require(path.join(harnessModules, 'react'));
  const jsxRuntime = require(path.join(harnessModules, 'react/jsx-runtime'));

  const loader = {};
  const requested = [];
  global.window = {
    __ModuleLoader__: {
      load(entry) {
        loader.id = entry.id;
        loader.exports = entry.factory((spec) => {
          requested.push(spec);
          if (spec === 'react') return react;
          if (spec === 'react/jsx-runtime') return jsxRuntime;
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
  for (const removed of ['@deepseek-ai/dsh-client-web-react', '@deepseek-ai/dsh-client-runtime']) {
    if (requested.includes(removed)) throw new Error('bundle still requires the removed package: ' + removed);
  }
  const client = loader.exports;
  if (client.inject.length !== 2 || client.inject[0] !== 'slots' || client.inject[1] !== 'sessions') {
    throw new Error('wrong client inject: ' + JSON.stringify(client.inject));
  }
  console.log('OK: client bundle loads with react only (no removed web-react), inject slots+sessions');

  // --- registration: one additive header.actions entry ---
  const entries = [];
  const seats = [];
  /** Sessions runtime double: list snapshot + navigation-free binding/retain. */
  function makeSessions(overrides = {}) {
    const calls = { refresh: 0, retain: [], release: 0, rename: [] };
    const sessions = {
      list: {
        getSnapshot: () => ({ ids: ['session-1'], byId: { 'session-1': { id: 'session-1', title: '写脚本', displayTitle: 'dshtest' } }, phase: 'ready', projectionsBySession: {} }),
      },
      refresh: async () => { calls.refresh += 1; },
      binding: () => undefined,
      retain: (target, options) => {
        calls.retain.push({ target, options });
        return {
          sessionId: target,
          get binding() {
            return {
              sessionId: target,
              session: {
                rename: async (title) => {
                  calls.rename.push(title);
                  return { ok: true, title, seq: 1 };
                },
              },
            };
          },
          ready: Promise.resolve(),
          release: () => { calls.release += 1; },
        };
      },
      ...overrides,
    };
    return { sessions, calls };
  }
  const navigation = { opened: [] };
  const sessionsMock = makeSessions().sessions;
  const ctx = {
    get: (name) => {
      if (name === 'sessions') return sessionsMock;
      if (name === 'uiWorkspace') return { openSession: (target) => { navigation.opened.push(target); } };
      return undefined;
    },
    slots: {
      inject(key, factory) {
        seats.push(key);
        factory();
        return () => {};
      },
      register(opts, component) {
        entries.push({ opts, component });
        return () => {};
      },
    },
  };
  client.apply(ctx);
  if (seats.length !== 1 || seats[0] !== 'conversation.session.header.actions') {
    throw new Error('wrong injected seats: ' + JSON.stringify(seats));
  }
  const actionEntries = entries.filter((entry) => entry.opts.name === 'conversation.session.header.actions');
  if (actionEntries.length !== 1) throw new Error('expected one header.actions entry, got ' + actionEntries.length);
  const action = actionEntries[0];
  if (action.opts.id !== 'context-compressor') throw new Error('wrong header action id: ' + action.opts.id);
  if (action.opts.priority !== 10) throw new Error('wrong header action priority: ' + action.opts.priority);
  console.log('OK: client registers the header.actions chain entry');

  // --- evaluateSnapshot() over the 0.2.0 SessionSnapshot fields ---
  const openSnapshot = {
    sessionId: 'session-1',
    pendingSubmissions: [],
    running: false,
    removed: false,
    openState: 'open',
    blank: false,
  };
  let verdict = client.evaluateSnapshot(openSnapshot);
  if (verdict.visible !== true || verdict.busy !== false) throw new Error('idle snapshot wrong: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot(undefined);
  if (verdict.visible !== false) throw new Error('missing snapshot must hide the action: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot({ ...openSnapshot, blank: true });
  if (verdict.visible !== false) throw new Error('blank session must hide the action: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot({ ...openSnapshot, removed: true });
  if (verdict.visible !== false) throw new Error('removed session must hide the action: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot({ ...openSnapshot, running: true });
  if (verdict.visible !== true || verdict.busy !== true) throw new Error('running snapshot wrong: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot({ ...openSnapshot, pendingSubmissions: [{ requestId: 'req-1' }] });
  if (verdict.busy !== true) throw new Error('pendingSubmissions must read as busy: ' + JSON.stringify(verdict));
  verdict = client.evaluateSnapshot({ ...openSnapshot, openState: 'loading' });
  if (verdict.busy !== true) throw new Error('a half-open history window must read as busy: ' + JSON.stringify(verdict));
  // The removed 0.1.x arrays must play no part any more.
  verdict = client.evaluateSnapshot({ ...openSnapshot, queue: [{ id: 'q-1' }], pending: ['p-1'] });
  if (verdict.busy !== false) throw new Error('removed queue/pending fields must be ignored: ' + JSON.stringify(verdict));
  console.log('OK: evaluateSnapshot() covers the 0.2.0 SessionSnapshot branches');

  // --- currentTitle(): non-reactive read through ObservableSnapshot.getSnapshot ---
  const titled = makeSessions();
  if (client.currentTitle(titled.sessions, 'session-1') !== '写脚本') {
    throw new Error('currentTitle must read byId title through getSnapshot');
  }
  if (client.currentTitle(titled.sessions, 'session-404') !== '') throw new Error('unknown session must yield an empty title');
  const untitled = makeSessions({
    list: { getSnapshot: () => ({ ids: ['session-1'], byId: { 'session-1': { id: 'session-1', displayTitle: 'dshtest' } }, phase: 'ready', projectionsBySession: {} }) },
  });
  if (client.currentTitle(untitled.sessions, 'session-1') !== '') {
    throw new Error('displayTitle fallback must not be used as a title');
  }
  const broken = makeSessions({ list: { getSnapshot: () => { throw new Error('store down'); } } });
  if (client.currentTitle(broken.sessions, 'session-1') !== '') throw new Error('a broken store must yield an empty title');
  console.log('OK: currentTitle() reads the snapshot non-reactively and tolerates absences');

  // --- renameSession(): binding path and retain/ready/release path ---
  const boundRenames = [];
  const boundSessions = makeSessions({
    binding: (id) => ({ sessionId: id, session: { rename: async (title) => { boundRenames.push(title); return { ok: true, title, seq: 9 }; } } }),
  });
  let renamed = await client.renameSession(boundSessions.sessions, 'session-2', '标题 · 续');
  if (renamed?.ok !== true || boundRenames[0] !== '标题 · 续') throw new Error('binding rename path wrong: ' + JSON.stringify(renamed));
  if (boundSessions.calls.retain.length !== 0) throw new Error('a bound session must not be retained again');

  const retainedSessions = makeSessions();
  renamed = await client.renameSession(retainedSessions.sessions, 'session-2', '标题 · 续');
  if (renamed?.ok !== true) throw new Error('retained rename path wrong: ' + JSON.stringify(renamed));
  if (retainedSessions.calls.retain.length !== 1) throw new Error('an unbound session must be retained once');
  if (retainedSessions.calls.retain[0].target !== 'session-2') throw new Error('retain target wrong');
  if (retainedSessions.calls.retain[0].options?.source !== 'contextCompressor') {
    throw new Error('retain source label wrong: ' + JSON.stringify(retainedSessions.calls.retain[0].options));
  }
  if (retainedSessions.calls.release !== 1) throw new Error('the reference must be released');
  if (retainedSessions.calls.rename[0] !== '标题 · 续') throw new Error('retained rename title wrong');
  console.log('OK: renameSession() covers the bound and retain/ready/release paths');

  // --- continueInFreshSession(): refresh -> uiWorkspace.openSession -> "· 续" ---
  const flow = makeSessions();
  const opened = [];
  await client.continueInFreshSession({
    sessions: flow.sessions,
    openSession: (target) => opened.push(target),
    sourceSessionId: 'session-1',
    newSessionId: 'session-2',
  });
  if (flow.calls.refresh !== 1) throw new Error('the catalog must be refreshed before navigating');
  if (opened.length !== 1 || opened[0] !== 'session-2') throw new Error('the fresh session must be opened: ' + JSON.stringify(opened));
  if (flow.calls.rename[0] !== '写脚本 · 续') throw new Error('title carry-forward wrong: ' + JSON.stringify(flow.calls.rename));
  if (flow.calls.release !== 1) throw new Error('the retain reference must be released after the rename');
  console.log('OK: continueInFreshSession() refreshes, opens and retitles');

  // A source without a durable title: navigate, never rename.
  const noTitle = makeSessions({
    list: { getSnapshot: () => ({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }) },
  });
  await client.continueInFreshSession({
    sessions: noTitle.sessions,
    openSession: () => {},
    sourceSessionId: 'session-1',
    newSessionId: 'session-2',
  });
  if (noTitle.calls.retain.length !== 0) throw new Error('an untitled source must not trigger a rename');
  console.log('OK: continueInFreshSession() skips the rename without a source title');

  // A failing rename is best-effort: it must not fail the compression flow.
  const failingRename = makeSessions({
    retain: () => ({
      sessionId: 'session-2',
      get binding() { return { session: { rename: async () => { throw new Error('rename exploded'); } } }; },
      ready: Promise.resolve(),
      release: () => {},
    }),
  });
  await client.continueInFreshSession({
    sessions: failingRename.sessions,
    openSession: () => {},
    sourceSessionId: 'session-1',
    newSessionId: 'session-2',
  });
  console.log('OK: continueInFreshSession() contains a rename failure');

  // A rejected rename result is contained the same way.
  const rejectedRename = makeSessions({
    retain: () => ({
      sessionId: 'session-2',
      get binding() { return { session: { rename: async () => ({ ok: false, error: { code: 'title-too-long' } }) } }; },
      ready: Promise.resolve(),
      release: () => {},
    }),
  });
  await client.continueInFreshSession({
    sessions: rejectedRename.sessions,
    openSession: () => {},
    sourceSessionId: 'session-1',
    newSessionId: 'session-2',
  });

  // A failing catalog refresh is NOT contained: the action shows an error.
  const failingRefresh = makeSessions({ refresh: async () => { throw new Error('refresh exploded'); } });
  let propagated = false;
  try {
    await client.continueInFreshSession({
      sessions: failingRefresh.sessions,
      openSession: () => {},
      sourceSessionId: 'session-1',
      newSessionId: 'session-2',
    });
  } catch (error) {
    propagated = String(error.message).includes('refresh exploded');
  }
  if (!propagated) throw new Error('a failed catalog refresh must reach the action');
  console.log('OK: continueInFreshSession() propagates a catalog refresh failure');

  // --- compressRequest(): ok + failure against a mocked fetch ---
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => ({
      json: async () => ({ ok: true, newSessionId: 'session-2', summary: '要点', sourceSessionId: 'session-1' }),
    });
    const okResult = await client.compressRequest('session-1');
    if (okResult.newSessionId !== 'session-2' || !okResult.summary.includes('要点')) {
      throw new Error('compressRequest ok wrong: ' + JSON.stringify(okResult));
    }
    console.log('OK: compressRequest success path');

    global.fetch = async () => ({ json: async () => ({ ok: false, error: { code: 'busy', message: 'busy' } }) });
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

  // --- SSR: the registered entry renders the additive action ---
  const renderer = require(path.join(harnessModules, 'react-dom/server'));
  const useSessionIdle = (selector) => selector(openSnapshot);
  const idleHtml = renderer.renderToString(react.createElement(action.component, {
    useSession: useSessionIdle,
    sessionId: 'session-1',
  }));
  if (!idleHtml.includes('压缩')) throw new Error('idle button missing: ' + idleHtml);
  if (idleHtml.includes('disabled')) throw new Error('an idle session must leave the button enabled: ' + idleHtml);
  console.log('OK: client SSR renders the idle compress button through the registered entry');

  const busyHtml = renderer.renderToString(react.createElement(action.component, {
    useSession: (selector) => selector({ ...openSnapshot, running: true }),
    sessionId: 'session-1',
  }));
  if (!busyHtml.includes('压缩') || !busyHtml.includes('disabled')) {
    throw new Error('a running session must render a disabled button: ' + busyHtml);
  }
  console.log('OK: client SSR disables the button while the session runs');

  const blankHtml = renderer.renderToString(react.createElement(action.component, {
    useSession: (selector) => selector({ ...openSnapshot, blank: true }),
    sessionId: 'session-1',
  }));
  if (blankHtml !== '') throw new Error('a blank session must render nothing: ' + blankHtml);
  console.log('OK: client SSR hides the button on a blank session');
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
