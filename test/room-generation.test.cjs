const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createRoomGeneration } = require('../electron/room-generation.cjs');
const { openStore } = require('../electron/store.cjs');
const { MAX_CONTEXT, MAX_TEXT } = require('../electron/input.cjs');

const participants = [
  { id: 1, name: 'Anna', connectionId: 10, model: 'first-model', instructions: 'Give concise replies.',
    temperature: 0.3, maxTokens: null, approvedOrigin: 'https://api.openai.com' },
  { id: 2, name: 'Boris', connectionId: 20, model: 'second-model', instructions: 'Check the reasoning.',
    temperature: null, maxTokens: 512, approvedOrigin: 'https://other.invalid' },
];
const room = { id: 1, userName: 'Lina', participants };
const providers = {
  10: { apiKey: 'fixture-first-key', baseUrl: 'https://api.openai.com/v1', temperature: null, maxTokens: 50_000 },
  20: { apiKey: 'fixture-second-key', baseUrl: 'https://other.invalid/v1', temperature: 0.4, maxTokens: null },
};

function fixture() {
  const messages = [];
  const usage = new Map();
  const store = {
    room: (id) => id === room.id ? room : null,
    provider: (id) => providers[id],
    roomTailId: () => messages.at(-1)?.id ?? null,
    roomMessages: () => [...messages],
    beginRoomTurn(roomId, participant, endpoint, userText = null) {
      let userMessage = null;
      if (userText !== null) {
        userMessage = { id: messages.length + 1, roomId, authorId: 0, authorName: room.userName,
          text: userText, status: 'done', error: null };
        messages.push(userMessage);
      }
      const messageId = messages.length + 1;
      messages.push({ id: messageId, roomId, authorId: participant.id, authorName: participant.name,
        text: '', status: 'streaming', error: null });
      usage.set(messageId, { endpoint });
      return { userMessage, messageId, requestId: messageId };
    },
    saveRoomProgress(messageId, text) {
      messages[messageId - 1].text = text;
    },
    finishRoomTurn(job, status, error) {
      Object.assign(messages[job.messageId - 1], { text: job.text, status, error });
      Object.assign(usage.get(job.requestId), job.usage);
    },
  };
  return { ...observeGeneration(store), messages, usage, store };
}

function observeGeneration(store) {
  const events = [];
  const listeners = new Set();
  const generation = createRoomGeneration(store, (event) => {
    events.push(event);
    for (const listener of listeners) listener(event);
  }, () => assert.fail('Unexpected storage failure'));
  function waitFor(match) {
    return new Promise((resolve) => {
      const listener = (event) => {
        if (!match(event)) return;
        listeners.delete(listener);
        resolve(event);
      };
      listeners.add(listener);
    });
  }
  return { generation, events, waitFor };
}

function storedRoom(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const config = {
    title: 'Test Room', userName: 'Lina',
    participants: participants.map((participant) => ({
      ...participant,
      connectionId: store.saveProvider({
        ...providers[participant.connectionId], id: null, name: participant.name, model: 'provider-default', clearKey: false,
      }),
    })),
  };
  const roomId = store.createRoom(config);
  return { store, roomId, config, ...observeGeneration(store) };
}

const terminal = (event) => event.running === null;
const packet = (text, reason = 'stop', usage) => ({
  choices: [{ index: 0, message: { content: text }, finish_reason: reason }], usage,
});
const streamPacket = (text, reason = null) => ({
  choices: [{ index: 0, delta: { content: text }, finish_reason: reason }],
});
const encoder = new TextEncoder();
const frame = (value) => encoder.encode('data: ' + JSON.stringify(value) + '\n\n');

function openStream(signal, initialText) {
  let stream;
  const response = new Response(new ReadableStream({
    start(controller) {
      stream = controller;
      controller.enqueue(frame(streamPacket(initialText)));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
  return { response, stream };
}

test('default cycle sends two sequential requests with private roles and committed shared history', async (t) => {
  const { generation, messages, usage, events, waitFor } = fixture();
  const calls = [];
  let firstStream;
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ host: url.host, options, body: JSON.parse(options.body), previous: messages.at(-2)?.status });
    if (calls.length === 1) {
      const { stream, response } = openStream(options.signal, 'First');
      firstStream = stream;
      return response;
    }
    return Response.json(packet('Second answer', 'stop', { cost: 0, currency: 'USD' }));
  });
  const streamed = waitFor((event) => event.message?.text === 'First');
  const completed = waitFor(terminal);
  generation.start(1, { lastId: null, content: 'Hello' });
  await streamed;
  assert.equal(calls.length, 1);
  assert.equal(messages[0].authorName, 'Lina');
  assert.equal(events[0].userMessage.text, 'Hello');
  assert.throws(() => generation.start(1, { lastId: 2 }), /current conversation/);
  firstStream.enqueue(frame(streamPacket(' answer', 'stop')));
  firstStream.enqueue(frame({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } }));
  firstStream.close();
  const event = await completed;

  assert.equal(event.message.authorName, 'Boris');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].previous, 'done');
  assert.deepEqual(messages.map(({ authorId, text }) => [authorId, text]), [
    [0, 'Hello'], [1, 'First answer'], [2, 'Second answer'],
  ]);
  assert.deepEqual([...usage.values()], [
    { endpoint: 'api.openai.com', inputTokens: 9, outputTokens: 2, totalTokens: 11 },
    { endpoint: 'other.invalid', cost: 0, currency: 'USD' },
  ]);
  assert.deepEqual(calls.map(({ host, options }) => [host, options.headers.Authorization]), [
    ['api.openai.com', 'Bearer fixture-first-key'], ['other.invalid', 'Bearer fixture-second-key'],
  ]);
  assert.equal(calls[0].body.temperature, 0.3);
  assert.equal(calls[0].body.max_completion_tokens, 32768);
  assert.deepEqual(calls[0].body.stream_options, { include_usage: true });
  assert.equal(calls[1].body.temperature, 0.4);
  assert.equal(calls[1].body.max_tokens, 512);
  assert.equal(calls[1].body.stream_options, undefined);
  for (const [index, call] of calls.entries()) {
    const system = call.body.messages[0].content;
    assert.match(system, /Lina/);
    assert.match(system, /Anna/);
    assert.match(system, /Boris/);
    assert.ok(system.includes(participants[index].instructions));
    assert.ok(!system.includes(participants[1 - index].instructions));
    assert.doesNotMatch(JSON.stringify(call.body), /fixture-.*-key|other\.invalid|api\.openai\.com/);
  }
  const peerEntry = calls[1].body.messages.at(-1);
  assert.equal(peerEntry.role, 'user');
  assert.deepEqual(JSON.parse(peerEntry.content), {
    speaker: 'otherParticipant', author: 'Anna', text: 'First answer',
  });

  const resumed = waitFor(terminal);
  generation.start(1, { lastId: 3, turns: 1 });
  await resumed;
  const history = calls[2].body.messages.slice(1);
  assert.deepEqual(history.map(({ role }) => role), ['user', 'assistant', 'user']);
  assert.deepEqual(history.map(({ content }) => JSON.parse(content).author), ['Lina', 'Anna', 'Boris']);
});

test('empty room starts with an opening, Stop persists pending text and prevents the automatic second request', async (t) => {
  const { generation, messages, usage, waitFor } = fixture();
  const calls = [];
  let source;
  t.mock.method(global, 'fetch', async (_url, options) => {
    calls.push(options);
    if (calls.length > 1) return Response.json(packet('Continued'));
    source = openStream(options.signal, 'Opening');
    return source.response;
  });
  const streamed = waitFor((event) => event.message?.text === 'Opening');
  const ended = waitFor(terminal);
  generation.start(1, { lastId: null, turns: 3 });
  const first = await streamed;
  assert.match(JSON.parse(calls[0].body).messages.at(-1).content, /natural opening remark/);
  source.stream.enqueue(frame(streamPacket(' remark')));
  await new Promise((resolve) => setImmediate(resolve));
  generation.stop(1, first.running.cycleId);
  generation.stop(1, first.running.cycleId);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(messages[0].status, 'stopped');
  assert.equal(messages[0].text, 'Opening remark');
  assert.deepEqual(usage.get(1), { endpoint: 'api.openai.com' });
  assert.throws(() => generation.start(1, { lastId: 1 }), /current conversation/);
  await ended;
  assert.equal(calls.length, 1);

  const resumed = waitFor(terminal);
  generation.start(1, { lastId: 1, turns: 1 });
  generation.stop(1, first.running.cycleId);
  const next = await resumed;
  assert.equal(next.message.authorName, 'Boris');
  assert.equal(calls[1].signal.aborted, false);
  assert.match(calls[1].body, /Opening remark/);
});

test('Stop between turns prevents starting the next API request', async (t) => {
  const { generation, waitFor, messages } = fixture();
  let requests = 0;
  t.mock.method(global, 'fetch', async () => {
    requests++;
    return Response.json(packet('Final'));
  });
  const ended = waitFor(terminal);
  const firstFinished = waitFor((event) => event.message?.status === 'done');
  generation.start(1, { lastId: null, turns: 8 });
  const first = await firstFinished;
  generation.stop(1, first.running.cycleId);
  await ended;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.length, 1);
  assert.equal(requests, 1);
});

test('API context errors stop the cycle, surface the reason, and do not echo keys', async (t) => {
  const { generation, waitFor, messages } = fixture();
  let requests = 0;
  t.mock.method(global, 'fetch', async () => {
    requests++;
    return Response.json({ error: {
      code: 'context_length_exceeded',
      message: providers[10].apiKey + ' is the echoed key',
    } }, { status: 400 });
  });
  const failed = waitFor(terminal);
  generation.start(1, { lastId: null, content: 'Keep this', turns: 4 });
  const event = await failed;
  assert.equal(event.message.status, 'failed');
  assert.match(event.error, /context limit/);
  assert.doesNotMatch(event.error, /fixture-first-key/);
  assert.equal(requests, 1);
  assert.equal(messages[0].text, 'Keep this');
  assert.equal(messages[1].authorId, 1);
});

test('turn bounds, stale history, and changed connection origins stop before saving or requesting', (t) => {
  const { generation, messages, store } = fixture();
  const fetch = t.mock.method(global, 'fetch', async () => assert.fail('No request expected'));
  assert.throws(() => generation.start(1, { lastId: null, turns: 9 }), /1 and 8/);
  assert.throws(() => generation.start(1, { lastId: 2 }), /history has changed/);
  store.provider = () => ({ ...providers[10], baseUrl: 'https://surprise.invalid/v1' });
  assert.throws(() => generation.start(1, { lastId: null, content: 'Keep draft' }), /host for Anna has changed/);
  assert.equal(messages.length, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('a provider-reported token limit with no response text retains confirmed usage and pauses the cycle', async (t) => {
  const { generation, waitFor, messages, usage } = fixture();
  const fetch = t.mock.method(global, 'fetch', async () =>
    Response.json(packet('', 'length', { prompt_tokens: 14, completion_tokens: 7, total_tokens: 21 })));
  const failed = waitFor(terminal);
  generation.start(1, { lastId: null });
  const event = await failed;
  assert.equal(event.message.status, 'failed');
  assert.match(event.error, /token limit/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(messages[0].text, '');
  assert.deepEqual(usage.get(1), { endpoint: 'api.openai.com', inputTokens: 14, outputTokens: 7, totalTokens: 21 });
});

test('shutdown aborts the request and saves its partial response before returning', async (t) => {
  const { generation, waitFor, messages } = fixture();
  let signal;
  const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
    signal = options.signal;
    return openStream(signal, 'Saving before shutdown').response;
  });
  const streamed = waitFor((event) => event.message?.text === 'Saving before shutdown');
  generation.start(1, { lastId: null });
  await streamed;
  generation.close();
  assert.equal(signal.aborted, true);
  assert.equal(generation.state().running, null);
  assert.equal(messages[0].status, 'stopped');
  assert.equal(messages[0].text, 'Saving before shutdown');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 1);
});

test('eight automatic turns alternate and the final turn never schedules another request', async (t) => {
  const { generation, waitFor, messages, events } = fixture();
  const requests = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    requests.push({
      body: JSON.parse(options.body),
      previous: messages.slice(0, -1).map(({ text, status }) => ({ text, status })),
      streaming: messages.filter(({ status }) => status === 'streaming').length,
    });
    return Response.json(packet('Reply ' + requests.length));
  });
  const finished = waitFor(terminal);
  generation.start(1, { lastId: null, turns: 8, content: 'Start here' });
  await finished;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests.map(({ body }) => body.model),
    Array.from({ length: 8 }, (_, i) => participants[i % 2].model));
  for (const [index, { body, previous, streaming }] of requests.entries()) {
    assert.equal(body.messages.length, index + 2);
    assert.equal(streaming, 1);
    assert.ok(previous.every(({ status }) => status === 'done'));
    assert.deepEqual(body.messages.slice(1).map(({ content }) => JSON.parse(content).text),
      previous.map(({ text }) => text));
  }
  assert.deepEqual(messages.map(({ authorId }) => authorId), [0, 1, 2, 1, 2, 1, 2, 1, 2]);
  assert.deepEqual(events.filter(({ message }) => message?.status === 'done').map(({ running }) => running?.turn),
    [1, 2, 3, 4, 5, 6, 7, undefined]);
  assert.throws(() => generation.start(1, { lastId: null, turns: 8, content: 'Start here' }), /history has changed/);
  assert.equal(messages.length, 9);
});

test('Stop before response headers preserves the user text and holds the lock until the request settles', async (t) => {
  const { generation, waitFor, messages } = fixture();
  let rejectFetch;
  const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
    if (rejectFetch) return Response.json(packet('Next cycle'));
    return new Promise((_resolve, reject) => {
      rejectFetch = () => reject(options.signal.reason);
    });
  });
  const stopped = waitFor(terminal);
  generation.start(1, { lastId: null, content: 'Please answer', turns: 8 });
  const running = generation.state().running;
  generation.stop(1, running.cycleId);
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  assert.equal(generation.state().running.stopping, true);
  assert.throws(() => generation.start(1, { lastId: 2 }), /current conversation/);
  assert.deepEqual(messages.map(({ authorId, text, status }) => [authorId, text, status]),
    [[0, 'Please answer', 'done'], [1, '', 'stopped']]);
  rejectFetch();
  await stopped;
  assert.equal(fetch.mock.callCount(), 1);

  const resumed = waitFor(terminal);
  generation.start(1, { lastId: 2, turns: 1 });
  assert.equal((await resumed).message.authorId, 1);
  assert.equal(fetch.mock.callCount(), 2);
});

test('a broken stream preserves its visible prefix and Continue passes it to the next participant', async (t) => {
  const { generation, waitFor, messages } = fixture();
  let source;
  const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
    if (source) return Response.json(packet('Continue'));
    source = openStream(options.signal, 'Saved before the break');
    return source.response;
  });
  const streamed = waitFor((event) => event.message?.text === 'Saved before the break');
  const failed = waitFor(terminal);
  generation.start(1, { lastId: null, turns: 3 });
  await streamed;
  source.stream.error(new Error('Fixture connection broke'));
  const failure = await failed;
  assert.equal(failure.message.status, 'failed');
  assert.match(failure.error, /interrupted during the response/);
  assert.equal(messages[0].text, 'Saved before the break');
  assert.equal(fetch.mock.callCount(), 1);

  const resumed = waitFor(terminal);
  generation.start(1, { lastId: 1, turns: 1 });
  assert.equal((await resumed).message.authorId, 2);
  const sent = JSON.parse(fetch.mock.calls[1].arguments[1].body);
  assert.equal(sent.messages.at(-1).role, 'user');
  assert.deepEqual(JSON.parse(sent.messages.at(-1).content), {
    speaker: 'otherParticipant', author: 'Anna', text: 'Saved before the break',
  });
});

test('edited names, instructions and model IDs affect future prompts while SQLite keeps old author names', async (t) => {
  const { store, roomId, config, generation, waitFor } = storedRoom(t);
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ host: url.host, body: JSON.parse(options.body) });
    return Response.json(packet('Reply ' + calls.length));
  });
  const first = waitFor(terminal);
  generation.start(roomId, { lastId: null, content: 'Old user message' });
  await first;
  const oldHistory = store.roomMessages(roomId);

  const renamedParticipants = config.participants.map((participant, index) => ({
    ...participant, name: ['Аня', 'Bobby'][index], instructions: ['New first role only.', 'New second role only.'][index],
    model: ['modified-first-model', 'modified-second-model'][index],
  }));
  store.updateRoom(roomId, { ...config, userName: 'Lina (new)', participants: renamedParticipants });
  const second = waitFor(terminal);
  generation.start(roomId, { lastId: oldHistory.at(-1).id, content: 'New user message' });
  await second;

  const stored = store.roomMessages(roomId);
  assert.deepEqual(stored.slice(0, 3), oldHistory);
  assert.deepEqual(stored.map(({ authorName }) => authorName), ['Lina', 'Anna', 'Boris', 'Lina (new)', 'Аня', 'Bobby']);
  assert.deepEqual(calls.slice(2).map(({ host, body }) => [host, body.model]),
    [['api.openai.com', 'modified-first-model'], ['other.invalid', 'modified-second-model']]);
  for (const [index, call] of calls.slice(2).entries()) {
    const [system, ...history] = call.body.messages;
    assert.equal(system.role, 'system');
    for (const name of ['Аня', 'Bobby', 'Lina (new)']) assert.ok(system.content.includes(name));
    assert.ok(system.content.includes(renamedParticipants[index].instructions));
    assert.ok(!system.content.includes(renamedParticipants[1 - index].instructions));
    assert.ok(!system.content.includes(participants[index].instructions));
    assert.deepEqual(history.map(({ role }) => role), index === 0
      ? ['user', 'assistant', 'user', 'user']
      : ['user', 'user', 'assistant', 'user', 'user']);
    assert.deepEqual(history.map(({ content }) => JSON.parse(content).author),
      index === 0 ? ['Lina', 'Anna', 'Boris', 'Lina (new)'] : ['Lina', 'Anna', 'Boris', 'Lina (new)', 'Аня']);
  }
});

test('whitespace-only provider output pauses the cycle without sending another request', async (t) => {
  const { generation, waitFor } = fixture();
  const fetch = t.mock.method(global, 'fetch', async () => Response.json(packet(' \n\t ')));
  const paused = waitFor(terminal);
  generation.start(1, { lastId: null, turns: 3 });
  assert.equal((await paused).message.status, 'failed');
  assert.equal(fetch.mock.callCount(), 1);
});

test('Retry replaces only the last AI reply with one request using current settings for the same participant', async (t) => {
  const { store, roomId, config, generation, events, waitFor } = storedRoom(t);
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push({ host: url.host, body: JSON.parse(options.body) });
    return Response.json(packet('Reply ' + calls.length, 'stop', { completion_tokens: calls.length }));
  });
  const first = waitFor(terminal);
  generation.start(roomId, { lastId: null, content: 'Keep this question' });
  await first;
  const [user, firstReply, target] = store.roomMessages(roomId);
  const updated = { ...config.participants[1], name: 'Bobby', model: 'retry-model',
    instructions: 'Use the new role.', temperature: 0.9, maxTokens: 100 };
  store.updateRoom(roomId, { ...config, participants: [config.participants[0], updated] });

  assert.throws(() => generation.retry(roomId, firstReply.id, true), /last AI reply/);
  assert.throws(() => generation.retry(roomId, target.id, false), /Confirm replacing/);
  assert.equal(calls.length, 2);
  assert.deepEqual(store.roomMessages(roomId), [user, firstReply, target]);

  const retried = waitFor(terminal);
  generation.retry(roomId, target.id, true);
  assert.throws(() => generation.retry(roomId, target.id, true), /current conversation/);
  const { message } = await retried;
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => generation.retry(roomId, target.id, true), /last AI reply/);
  assert.deepEqual(store.roomMessages(roomId).slice(0, -1), [user, firstReply]);
  assert.equal(store.roomMessages(roomId).at(-1).id, message.id);
  assert.ok(message.id > target.id);
  assert.equal(message.authorId, 2);
  assert.equal(message.authorName, updated.name);
  assert.equal(message.text, 'Reply 3');
  const replacementEvents = events.filter((event) => Object.hasOwn(event, 'replacedMessageId'));
  assert.deepEqual(replacementEvents.map((event) => [event.replacedMessageId, event.message.id, event.message.status]),
    [[target.id, message.id, 'streaming']]);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].host, 'other.invalid');
  const { body } = calls[2];
  assert.equal(body.model, updated.model);
  assert.equal(body.temperature, updated.temperature);
  assert.equal(body.max_tokens, updated.maxTokens);
  assert.match(body.messages[0].content, /Use the new role/);
  assert.deepEqual(body.messages.slice(1).map(({ content }) => JSON.parse(content).text),
    ['Keep this question', 'Reply 1']);
  const usage = store.roomDetails(roomId).usage;
  assert.equal(usage.requests, 3);
  assert.equal(usage.participants[1].requests, 2);
  assert.equal(usage.participants[1].outputTokens, 5);
});

test('Retry preflights the connection, parameters and history before replacing a stored reply', (t) => {
  const { store, roomId, config, generation } = storedRoom(t);
  const fetch = t.mock.method(global, 'fetch', async () => assert.fail('No request expected'));
  const longMessage = 'x'.repeat(MAX_TEXT);
  for (let index = 0; index < MAX_CONTEXT / MAX_TEXT; index++) store.appendUserMessage(roomId, longMessage);
  const participant = store.room(roomId).participants[0];
  const job = store.beginRoomTurn(roomId, participant, 'api.openai.com');
  store.finishRoomTurn({ ...job, text: 'Preserve this reply', usage: { outputTokens: 4 } }, 'done', null);

  const provider = store.provider(participant.connectionId);
  store.saveProvider({ ...provider, baseUrl: 'https://changed.invalid/v1', clearKey: false });
  assert.throws(() => generation.retry(roomId, job.messageId, true), /connection host for Anna has changed/);
  store.saveProvider({ ...provider, clearKey: false });
  store.updateRoom(roomId, { ...config, participants: [{ ...participant, maxTokens: -1 }, config.participants[1]] });
  assert.throws(() => generation.retry(roomId, job.messageId, true), /token limit must be a positive integer/);
  store.updateRoom(roomId, config);
  assert.throws(() => generation.retry(roomId, job.messageId, true), /full room history exceeds/);

  const details = store.roomDetails(roomId);
  assert.equal(details.messages.at(-1).id, job.messageId);
  assert.equal(details.messages.at(-1).text, 'Preserve this reply');
  assert.equal(details.usage.requests, 1);
  assert.equal(details.usage.outputTokens, 4);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Retry of an empty failure starts without confirmation and Stop preserves the new partial text', async (t) => {
  const { store, roomId, generation, waitFor } = storedRoom(t);
  let signal;
  const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
    signal = options.signal;
    return openStream(signal, 'Retry prefix').response;
  });
  const participant = store.room(roomId).participants[0];
  const job = store.beginRoomTurn(roomId, participant, 'api.openai.com');
  store.finishRoomTurn({ ...job, text: '', usage: {} }, 'failed', 'Fixture error');
  const streamed = waitFor((event) => event.message?.text.startsWith('Retry pre'));
  const stopped = waitFor(terminal);
  generation.retry(roomId, job.messageId, false);
  const { running } = await streamed;
  const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.match(body.messages.at(-1).content, /natural opening remark/);
  assert.equal(running.totalTurns, 1);
  generation.stop(roomId, running.cycleId);
  assert.equal(signal.aborted, true);
  await stopped;
  const messages = store.roomMessages(roomId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].authorId, 1);
  assert.equal(messages[0].status, 'stopped');
  assert.equal(messages[0].text, 'Retry prefix');
  assert.equal(fetch.mock.callCount(), 1);
});
