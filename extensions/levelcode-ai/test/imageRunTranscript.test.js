/*---------------------------------------------------------------------------------------------
 *  A run on a chat that holds an image keeps what it did — EXECUTED.
 *  run: node test/imageRunTranscript.test.js
 *
 *  What shipped (to v1.4.1): agentFlow handed runAgent `withImages(agentMessages)`, and withImages
 *  answers with a COPY as soon as one message holds a stored image. runAgent appended its turns to the
 *  copy, the copy was dropped when the run ended, and `agentMessages` — and the session file written
 *  from it — kept the person's goals and nothing else. From the first screenshot on, every later goal,
 *  Continue, Retry and reply button started a model that had no record of its own reads, edits and
 *  results, and a resumed session showed one side of the conversation.
 *
 *  imageAttach.test.js pinned that call site by matching the source text, which is how it stayed green.
 *  Nothing RAN agentFlow. So this does, the way the other host suites run their halves: agentFlow,
 *  handleSend, resumeSession and the image helpers are sliced out of the shipped extension.js, and
 *  behind them are the real agent loop (agent.js), the real provider adapters, the real image store
 *  and a real sessions store on disk. Only `fetch` is stood in: it answers from a script, in each
 *  provider's own streaming shape, and keeps every request body — which is what "the model received"
 *  means here. No request leaves the process.
 *--------------------------------------------------------------------------------------------*/
// @ts-check
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-image-run-')));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* temp */ } });
const ws = path.join(tmp, 'app'); fs.mkdirSync(ws);
const CSS = '.card { margin: 0 auto; }\n';
fs.writeFileSync(path.join(ws, 'layout.css'), CSS);

/** @type {string[]} */ const warnings = [];
const vscodeMock = {
	workspace: { workspaceFolders: [{ uri: { fsPath: ws }, name: 'app' }] },
	Uri: { file: (p) => ({ fsPath: p }) },
	window: { showWarningMessage: (m) => { warnings.push(String(m)); } }
};
const origLoad = Module._load;
// @ts-ignore — test-only loader shim
Module._load = function (request, parent, isMain) { if (request === 'vscode') { return vscodeMock; } return origLoad.call(this, request, parent, isMain); };

// ── the scripted model ────────────────────────────────────────────────────────────────────────────
// A turn is what the loop reads back: some text, some tool calls. It is served in the streaming shape
// of whichever API the request went to, so the real adapter parses it.
const eventStream = (lines) => new Response(lines.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
function anthropicStream(turn) {
	const calls = turn.calls || [];
	/** @type {any[]} */ const ev = [{ type: 'message_start', message: { usage: { input_tokens: 10 } } }];
	let i = 0;
	if (turn.text) {
		ev.push({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } },
			{ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: turn.text } }, { type: 'content_block_stop', index: i });
		i++;
	}
	for (const c of calls) {
		ev.push({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: c.id, name: c.name } },
			{ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } }, { type: 'content_block_stop', index: i });
		i++;
	}
	ev.push({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } }, { type: 'message_stop' });
	return eventStream(ev.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n'));
}
function openaiStream(turn) {
	const calls = turn.calls || [];
	/** @type {any[]} */ const ev = [];
	if (turn.text) { ev.push({ choices: [{ delta: { content: turn.text } }] }); }
	calls.forEach((c, i) => ev.push({ choices: [{ delta: { tool_calls: [{ index: i, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } }] } }] }));
	ev.push({ choices: [{ delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
	return eventStream(ev.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').concat(['data: [DONE]\n\n']));
}
/** @type {{ script: any[], requests: {url:string, body:any}[], strays: number }} */
const net = { script: [], requests: [], strays: 0 };
/** @type {any} */ (globalThis).fetch = async (url, init) => {
	const turn = net.script.shift();
	// The run would report this as its own error and carry on; `strays` is what fails the test (see test()).
	if (!turn) { net.strays++; throw new Error('the loop asked the model for a turn the script does not have'); }
	net.requests.push({ url: String(url), body: JSON.parse(String(init && init.body)) });
	return /api\.anthropic\.com/.test(String(url)) ? anthropicStream(turn) : openaiStream(turn);
};

// How often an attached image is read off the disk — by anyone, however the request comes to be built.
let imageReads = 0;
const realReadFileSync = fs.readFileSync;
// @ts-ignore — counting wrapper
fs.readFileSync = function (file, ...rest) {
	if (typeof file === 'string' && path.basename(path.dirname(file)) === 'media') { imageReads++; }
	return realReadFileSync.call(fs, file, ...rest);
};
/** The suite's own reads, which are not the editor's and are not counted. @returns {Buffer} */
const readUncounted = (file) => /** @type {Buffer} */ (realReadFileSync.call(fs, file));

const providers = require('../providers/index');
const catalog = require('../providers/catalog');
const session = require('../providers/session');
const hostModule = require('../host');
const imageStore = require('../imageStore');
const { runAgent } = require('../agent');
const { createSessions } = require('../sessions');
const { createDiagrams } = require('../diagram/service');

// ── extension.js, sliced (the brace matcher the other host suites use) ────────────────────────────
const src = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
function extract(name) {
	let start = src.indexOf('function ' + name + '(');
	assert.ok(start >= 0, 'extension.js no longer defines ' + name + '()');
	const open = src.indexOf('{', start);
	if (src.slice(start - 6, start) === 'async ') { start -= 6; }
	let depth = 0, str = '', comment = '';
	for (let i = open; i < src.length; i++) {
		const ch = src[i], next = src[i + 1];
		if (comment === 'line') { if (ch === '\n') { comment = ''; } continue; }
		if (comment === 'block') { if (ch === '*' && next === '/') { comment = ''; i++; } continue; }
		if (str) { if (ch === '\\') { i++; } else if (ch === str) { str = ''; } continue; }
		if (ch === '/' && next === '/') { comment = 'line'; i++; continue; }
		if (ch === '/' && next === '*') { comment = 'block'; i++; continue; }
		if (ch === '"' || ch === "'" || ch === '`') { str = ch; continue; }
		if (ch === '{') { depth++; }
		else if (ch === '}' && --depth === 0) { return src.slice(start, i + 1); }
	}
	assert.fail('no matching closing brace found for ' + name + '()');
}

// Everything between a message from the chat and the session file: the real functions, in the order a send
// runs them. What they reach for besides each other is handed in (env), and is either the real module or a
// stand-in for a part of the editor this is not about (settings, the account, diagnostics, approvals).
const FUNCTIONS = ['handleSend', 'storeImages', 'imageRoot', 'labelImages', 'withImages', 'imageWire', 'agentFlow', 'repairAgentMemory', 'trimAgentMemory',
	'rememberTypedGoal', 'typedGoalText', 'resumeSession'];
// eslint-disable-next-line no-new-func
const makeHost = new Function('env', [
	"'use strict';",
	'const { vscode, host, imageStore, catalog, providers, session, runAgent, diagrams, aiConfig, dbg, post, ctx, prepProviderRequest, providerErrorMessage,',
	'  currentProviderId, activeModel, snapshotDiagnostics, collectNewDiagnostics, requestApproval, requestQuestions, refreshGatewayToken, isEndedSessionError,',
	'  projectMemoryMarkdown, clientRender, capsModel, userScopedSetting, mcpLaunchTrust, saveMcpLaunchTrust, contextLimitFor, openPreview, commandStops, bgRuns,',
	'  review, clearApprovals, clearQuestions, sessionsManager, sessionsRoot, currentContextLimit, replaySessionExpired, postContextFiles, refreshSessions, focusChatView } = env;',
	"const ACCOUNT_TOKEN_KEY = 'levelcode.account.token';",
	'let agentMessages = [], conversation = [], conversationEpoch = 0, abort = null, agentMode = true, lastAgentGoal = null;',
	"let currentCheckpoint = null, checkpointSeq = 0, activeAgentRun = null, diagramsStubbed = false, approvalMode = 'ask';",
	'let agentPlan = { steps: null }, steerInbox = [], humanGoals = [], humanAnswers = [];',
	'const checkpoints = [];',
	...FUNCTIONS.map(extract),
	'return { handleSend, agentFlow, resumeSession, messages: () => agentMessages, running: () => !!abort };'
].join('\n'));

// A small real PNG. The store does not look inside it; the bytes only have to come back unchanged.
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 37 + 11) % 251))]);
const PNG_B64 = PNG.toString('base64');
const pasted = () => [{ base64: PNG_B64, media_type: 'image/png', w: 640, h: 480 }];   // what the webview sends after normalizing

/** @type {Record<string, any>} */
const ROUTES = {
	claude: { providerId: 'claude', model: 'claude-sonnet-4-6', label: 'Anthropic (Claude)' },
	// The LevelCode Cloud gateway, and every other OpenAI-shaped provider: one adapter, one translation.
	gateway: { providerId: 'openai', model: 'gpt-4o', label: 'LevelCode Cloud', baseURL: 'https://gateway.invalid/v1' }
};

let boots = 0;
/** One editor window: its own conversation state and sessions manager. `sessionsDir` reopens a store another window wrote. */
function boot(routeName, sessionsDir) {
	const route = ROUTES[routeName];
	sessionsDir = sessionsDir || path.join(tmp, 'sessions-' + (++boots));
	const sessions = createSessions({ root: sessionsDir, slug: 'app', projectPath: ws, memory: false });
	/** @type {any[]} */ const posted = [];
	// Skills and cross-session memory add tools and prompt text; neither is what this is about.
	/** @type {Record<string, any>} */ const settings = { 'skills.enabled': false, 'sessions.memory.enabled': false };
	const cfg = { get: (k, d) => (k in settings ? settings[k] : d), inspect: () => ({ globalValue: undefined }) };
	const env = {
		vscode: vscodeMock, host: hostModule, imageStore, catalog, providers, session, runAgent,
		diagrams: createDiagrams({ resolveLink: () => ({ ok: false, reason: 'no diagram is drawn here' }), onStat: () => { } }),
		aiConfig: () => cfg, dbg: () => { }, post: (m) => { posted.push(m); },
		ctx: { extensionPath: path.join(__dirname, '..'), globalState: { update: () => { } }, secrets: { get: async () => undefined } },
		prepProviderRequest: async () => Object.assign({ ok: true, apiKey: 'test-key-not-real', gateway: false }, route),
		providerErrorMessage: (r) => 'provider not ready: ' + r.reason,
		currentProviderId: () => route.providerId, activeModel: () => route.model,
		snapshotDiagnostics: () => new Map(), collectNewDiagnostics: async () => ({ text: '', count: 0 }),
		requestApproval: async () => true, requestQuestions: async () => null,
		refreshGatewayToken: async () => false, isEndedSessionError: () => false,
		projectMemoryMarkdown: () => '', clientRender: () => 'ascii', capsModel: (id) => id,
		userScopedSetting: (_inspected, fallback) => fallback, mcpLaunchTrust: () => ({}), saveMcpLaunchTrust: async () => { },
		contextLimitFor: () => 200000, openPreview: async () => { }, commandStops: new Map(), bgRuns: new Map(),
		review: { applyEdit: async () => true, applyDelete: async () => true },
		clearApprovals: () => { }, clearQuestions: () => { },
		sessionsManager: () => sessions, sessionsRoot: () => sessionsDir,
		currentContextLimit: () => 200000, replaySessionExpired: async () => { }, postContextFiles: () => { }, refreshSessions: () => { }, focusChatView: () => { }
	};
	net.script = []; net.requests = []; net.strays = 0; imageReads = 0;
	return { host: makeHost(env), sessions, sessionsDir, posted };
}

// ── reading what happened ─────────────────────────────────────────────────────────────────────────
/** One message as `role: block+block`, in the transcript's own (Anthropic-block) terms. */
function shape(m) {
	const blocks = typeof m.content === 'string' ? ['text'] : m.content.map((b) => b.type);
	return m.role + ': ' + blocks.join('+');
}
/**
 * What a request body carried, in those same terms, whichever API it was written for. The OpenAI shape
 * splits a tool-result message into `tool` messages and folds tool calls into the assistant message;
 * this folds them back, so one expectation reads for both routes.
 */
function received(body) {
	if (!body.messages.some((m) => m.role === 'system' || m.role === 'tool' || m.tool_calls)) { return body.messages.map(shape); }
	const out = [];
	for (const m of body.messages) {
		if (m.role === 'system') { continue; }
		if (m.role === 'tool') {
			if (out.length && /^user: tool_result/.test(out[out.length - 1])) { out[out.length - 1] += '+tool_result'; } else { out.push('user: tool_result'); }
			continue;
		}
		const blocks = typeof m.content === 'string' ? ['text'] : (m.content || []).map((b) => (b.type === 'image_url' ? 'image' : b.type));
		out.push(m.role + ': ' + blocks.concat((m.tool_calls || []).map(() => 'tool_use')).join('+'));
	}
	return out;
}
/** The image as a request carried it, as a data: URI whichever API it was written for — or whatever went instead. */
function imageOnWire(body) {
	const first = body.messages.find((m) => m.role === 'user');
	const block = Array.isArray(first.content) ? first.content.find((b) => b.type === 'image' || b.type === 'image_url') : null;
	if (!block) { return 'no image block'; }
	if (block.type === 'image_url') { return block.image_url.url; }
	return block.source ? 'data:' + block.source.media_type + ';' + block.source.type + ',' + block.source.data : 'not bytes: ' + JSON.stringify(block);
}
const DATA_URI = 'data:image/png;base64,' + PNG_B64;
/** Every byte the sessions store wrote, except the image files themselves. */
function atRest(dir) {
	let text = '';
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, e.name);
		if (e.isDirectory()) { if (e.name !== 'media') { text += atRest(full); } } else { text += readUncounted(full).toString('utf8'); }
	}
	return text;
}
const lastRequest = () => net.requests[net.requests.length - 1].body;

let n = 0;
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('\nthe suite stopped before its last test'); process.exitCode = 1; } });
async function test(name, fn) {
	await fn();
	// The model was asked for exactly the turns the test wrote: no request beyond them, none left unasked.
	assert.strictEqual(net.strays, 0, name + ': the loop made a request the script had no turn for');
	assert.deepStrictEqual(net.script, [], name + ': the run ended before the script did');
	n++; console.log('  ok - ' + name);
}

const READ = { id: 'call_read1', name: 'read_file', input: { path: 'layout.css', explanation: 'Read the card layout rules' } };
const RUN_1 = ['user: image+text', 'assistant: text+tool_use', 'user: tool_result', 'assistant: text'];

(async () => {
	for (const routeName of Object.keys(ROUTES)) {
		await test(routeName + ': a goal with an image leaves its turns in the transcript and in the session, and the next goal starts from them', async () => {
			const t = boot(routeName);

			// 1. The goal, with a pasted screenshot. The model reads a file, then answers.
			net.script = [{ text: 'I will read the stylesheet first.', calls: [READ] }, { text: 'Done: the card has no width, so its auto margins have nothing to centre.' }];
			await t.host.handleSend('Why is the card off-centre?', pasted(), {});
			assert.deepStrictEqual(warnings, [], 'the image was refused');
			assert.strictEqual(net.requests.length, 2, 'the run made a request per turn');
			assert.strictEqual(t.host.running(), false);

			const live = t.host.messages();
			assert.deepStrictEqual(live.map(shape), RUN_1, 'the in-memory transcript did not grow by the run\'s turns');
			assert.strictEqual(live[2].content[0].content, CSS, 'the tool result is what the file said');
			const id = t.sessions.liveId();
			assert.deepStrictEqual(t.sessions.transcript(id).map(shape), RUN_1, 'the recorded session did not grow by the run\'s turns');
			assert.deepStrictEqual(t.sessions.transcript(id), JSON.parse(JSON.stringify(live)), 'the session holds what the transcript holds');

			// The image went to the model as bytes, on every request of the run, from ONE read of its file…
			assert.deepStrictEqual(net.requests.map((r) => imageOnWire(r.body)), [DATA_URI, DATA_URI], 'the image did not reach the model as its bytes on every request');
			assert.ok(!/"ref"/.test(JSON.stringify(net.requests)), 'a stored-image ref reached the provider');
			assert.strictEqual(imageReads, 1, 'the image file was read ' + imageReads + ' times for a run of two requests');
			// …and is a ref, never bytes, everywhere it is kept.
			const stored = live[0].content[0];
			assert.deepStrictEqual(Object.keys(stored).sort(), ['bytes', 'h', 'ref', 'type', 'w'], 'the transcript holds more than a ref to the image');
			assert.ok(imageStore.isRef(stored.ref) && stored.bytes === PNG.length);
			const chunk = PNG_B64.slice(100, 180);
			assert.ok(!JSON.stringify(live).includes(chunk), 'base64 was written into the transcript');
			assert.ok(atRest(t.sessionsDir).includes(stored.ref), 'the session log names the image by its ref');   // …so the next line read it
			assert.ok(!atRest(t.sessionsDir).includes(chunk), 'base64 was written into the session log');
			assert.ok(PNG.equals(readUncounted(imageStore.refPath(t.sessionsDir, 'app', stored.ref))), 'the stored file is not the bytes that were pasted');

			// 2. A text-only follow-up. The model must be shown its own earlier turn and the tool result.
			net.script = [{ text: 'Done: give .card a width of 600px.' }];
			await t.host.handleSend('Now make it 600px wide.', [], {});
			assert.strictEqual(net.requests.length, 3);
			assert.deepStrictEqual(received(lastRequest()), RUN_1.concat(['user: text']), 'the follow-up reached the model without the earlier assistant and tool messages');
			const sent = JSON.stringify(lastRequest());
			assert.ok(sent.includes('I will read the stylesheet first.') && sent.includes(READ.id) && sent.includes('margin: 0 auto'), 'the earlier call and its result are in the request');
			assert.strictEqual(imageOnWire(lastRequest()), DATA_URI, 'the screenshot is still in front of the model');
			assert.strictEqual(imageReads, 2, 'one read per run');
			assert.deepStrictEqual(t.host.messages().map(shape), RUN_1.concat(['user: text', 'assistant: text']));
			assert.deepStrictEqual(t.sessions.transcript(id).map(shape), RUN_1.concat(['user: text', 'assistant: text']));
			assert.ok(!atRest(t.sessionsDir).includes(chunk) && !JSON.stringify(t.host.messages()).includes(chunk), 'the second run wrote base64');

			// 3. Continue and Retry are goals nobody typed, sent the same way.
			net.script = [{ text: 'Done: nothing was left to do.' }];
			await t.host.agentFlow('Continue from where you left off and finish the task.');
			assert.deepStrictEqual(received(lastRequest()), RUN_1.concat(['user: text', 'assistant: text', 'user: text']));
		});
	}

	await test('REPLY BUTTON: after an image run that ended on a question, the click reaches a model that still has the question', async () => {
		const t = boot('gateway');
		const WRAP = { id: 'call_wrap1', name: 'wrap_up', input: { recap: 'The screenshot shows the card against the left edge. Nothing is changed yet.', ask: 'Centre it at a fixed width?',
			actions: [{ label: 'Yes, 600px', message: 'Yes: make the card 600px wide and centre it.' }, { label: 'Not now' }] } };
		net.script = [{ calls: [WRAP] }];
		await t.host.handleSend('Why is the card off-centre?', pasted(), {});
		assert.ok(t.posted.some((m) => m.type === 'wrapUp' && m.ask === 'Centre it at a fixed width?'), 'the next-step box was not shown');
		assert.strictEqual(net.requests.length, 1, 'the run ends with the question');
		const ASKED = ['user: image+text', 'assistant: tool_use', 'user: tool_result'];
		assert.deepStrictEqual(t.host.messages().map(shape), ASKED);

		net.script = [{ text: 'Done: the card is 600px wide and centred.' }];
		await t.host.handleSend('Yes: make the card 600px wide and centre it.', undefined, { reply: true });
		assert.deepStrictEqual(received(lastRequest()), ASKED.concat(['user: text']), 'the reply reached a model with no record of asking');
		assert.ok(JSON.stringify(lastRequest()).includes('Centre it at a fixed width?'));
	});

	await test('RESUME: a session that held an image comes back with both sides, and its next goal carries the image and the earlier turns', async () => {
		const t = boot('claude');
		net.script = [{ text: 'I will read the stylesheet first.', calls: [READ] }, { text: 'Done: the card has no width.' }];
		await t.host.handleSend('Why is the card off-centre?', pasted(), {});
		const id = t.sessions.liveId();
		t.sessions.seal('done');

		// Another window, later: nothing in memory, only what is on disk.
		const later = boot('claude', t.sessionsDir);
		await later.host.resumeSession(id);
		const replay = later.posted.find((m) => m.type === 'sessionResumed');
		assert.deepStrictEqual(replay.turns.map((x) => x.role), ['user', 'assistant', 'assistant'], 'the replay shows only the person\'s side');
		assert.deepStrictEqual(later.host.messages().map(shape), RUN_1);

		net.script = [{ text: 'Done: give .card a width of 600px.' }];
		await later.host.handleSend('Now make it 600px wide.', [], {});
		assert.deepStrictEqual(received(lastRequest()), RUN_1.concat(['user: text']));
		assert.strictEqual(imageOnWire(lastRequest()), DATA_URI, 'the image did not come back from the store');
		assert.strictEqual(imageReads, 1);
		assert.deepStrictEqual(later.sessions.transcript(id).map(shape), RUN_1.concat(['user: text', 'assistant: text']), 'the resumed session did not grow');
	});

	await test('MISSING FILE: an image that is gone from disk is an error in the chat, not an exception out of the message handler', async () => {
		const t = boot('claude');
		net.script = [{ text: 'Done: the card has no width.' }];
		await t.host.handleSend('Why is the card off-centre?', pasted(), {});
		fs.unlinkSync(imageStore.refPath(t.sessionsDir, 'app', t.host.messages()[0].content[0].ref));
		t.posted.length = 0;
		// The copy used to be made while agentFlow was still building the run's options: this REJECTED, after
		// `agentStart` and before anything could tell the chat the run was over — it stayed "working" for good.
		// Built per request, inside the loop, a file that cannot be read fails the way any request does.
		await t.host.handleSend('Now make it 600px wide.', [], {});
		const err = t.posted.find((m) => m.type === 'agentError');
		assert.ok(err && /attached image is missing from disk/.test(err.message), 'no error was shown: ' + JSON.stringify(t.posted.map((m) => m.type)));
		assert.deepStrictEqual(t.posted.filter((m) => m.type === 'agentDone').map((m) => m.reason), ['error'], 'the chat was not told the run is over');
		assert.strictEqual(net.requests.length, 1, 'a request went out without its image');
		assert.strictEqual(t.host.running(), false);
	});

	finished = true;
	console.log('\nimageRunTranscript: ' + n + ' tests passed.');
})().catch((e) => { console.error(e); process.exit(1); });
