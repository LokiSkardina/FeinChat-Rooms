const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');
const { existsSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const calls = [];
let stopped = false;
const firstHost = 'https://openrouter.ai/api/v1/chat/completions';
const secondHost = 'https://second.fixture.test/v1/chat/completions';
const firstKey = 'rooms-fixture-key-one';
const secondKey = 'rooms-fixture-key-two';
const encoder = new TextEncoder();
const roomTitle = 'План на неделю';
const firstRole = 'Предлагай небольшие шаги.';
const secondRole = 'Обращай внимание на ограничения.';
const userMessage = 'Оставим вечера свободными.';
const partialText = 'Сохранённая часть.';
const updatedFirstRole = 'Предлагай только один шаг.';
const updatedSecondRole = 'Проверь, от чего зависит этот шаг.';
const updatedFirstModel = 'fixture/revised-first';
const branchRetryReply = 'A replacement reply.';
const branchRecoveryReply = 'A short reply after the token limit.';
const authorNames = ['Анна', 'Борис', 'Мира', 'Анна', 'Богдан', 'Майя', 'Алиса', 'Алиса'];

function stream(signal, { fragment, ending = '', usage, hold = false, finishReason = 'stop' }) {
  let timer;
  return new Response(new ReadableStream({
    start(controller) {
      const push = (value) => controller.enqueue(encoder.encode('data: ' + JSON.stringify(value) + '\r\n\r\n'));
      push({ choices: [{ delta: { content: fragment } }] });
      if (hold) {
        signal.addEventListener('abort', () => {
          stopped = true;
          controller.error(signal.reason);
        }, { once: true });
      } else {
        timer = setTimeout(() => {
          push({ choices: [{ delta: { content: ending }, finish_reason: finishReason }] });
          if (usage) push({ choices: [], usage });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        }, 320);
      }
    },
    cancel() { clearTimeout(timer); },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

const replies = [
  { fragment: '## Начнём', ending: '\n\nПредлагаю три шага.',
    usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12, cost: 0.004 } },
  { fragment: 'Проверю ограничения.', usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 } },
  { fragment: partialText, hold: true },
  { fragment: 'Продолжаю обсуждение.' },
  null,
  { fragment: 'Ответ после ошибки.' },
  { fragment: branchRetryReply, usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12, cost: 0.02, currency: 'EUR' } },
  { fragment: '', finishReason: 'length', usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10, cost: 0.01, currency: 'EUR' } },
  { fragment: branchRecoveryReply, usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14, cost: 0.03, currency: 'EUR' } },
];
global.fetch = async (url, options) => {
  calls.push({ url: url.href, key: options.headers.Authorization.slice(7), body: JSON.parse(options.body) });
  const reply = replies[calls.length - 1];
  if (reply) return stream(options.signal, reply);
  return Response.json({ error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded.' } }, { status: 400 });
};

require('./electron/main.cjs');

async function until(label, callback, timeout = 9_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await delay(25);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function run(phase) {
  await app.whenReady();
  const win = await until('FeinChat Rooms window', () => BrowserWindow.getAllWindows()[0]);
  const ui = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`);
  const state = () => ui(async () => (await window.feinchatRooms.read()).state);
  const click = (selector) => until(selector, () => ui((value) => {
    const target = document.querySelector(value);
    if (!target || target.disabled) return false;
    target.click();
    return true;
  }, selector));
  const switchTo = (title) => click('.chat-name[title=' + JSON.stringify(title) + ']');
  const clickText = (selector, label) => until(label, () => ui((value, title) => {
    const target = Array.from(document.querySelectorAll(value)).find((element) => element.textContent.trim() === title);
    if (!target || target.disabled) return false;
    target.click();
    return true;
  }, selector, label));
  const fill = (selector, value, index = 0) => until(selector, () => ui((pattern, next, position) => {
    const target = document.querySelectorAll(pattern)[position];
    if (!target || target.disabled) return false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), 'value').set;
    setter.call(target, next);
    target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    return true;
  }, selector, value, index));
  const visible = (text) => until(text, () => ui((value) => document.body.innerText.includes(value), text));
  const dialogClosed = () => until('dialog closes', () => ui(() => !document.querySelector('dialog[open]')));
  const messages = (count) => until(`${count} completed room messages`, async () => {
    const current = await state();
    return !current.running && current.room?.messages.length === count && current.room;
  });
  const renderedAuthors = () => ui(() => Array.from(document.querySelectorAll('.message-role'), (node) => node.textContent));
  const expectAuthors = (count) => until('stored names displayed in order', async () => {
    const actual = await renderedAuthors();
    return actual.length === count && actual.every((name, index) => name === authorNames[index]);
  });
  const cycleStatus = (expected) => until('cycle status: ' + expected, () => ui((value) =>
    document.querySelector('.cycle-status')?.textContent === value, expected));
  const capture = async (name) => {
    await delay(160);
    writeFileSync(path.join(__dirname, name + '.png'), (await win.capturePage()).toPNG());
  };

  await until('room interface', () => !win.webContents.isLoadingMainFrame() && ui(() => typeof window.feinchatRooms === 'object' &&
    document.querySelector('.new-chat')?.disabled === false));
  await until('visible window', () => win.isVisible());
  assert.equal(app.name, 'FeinChat Rooms');
  assert.equal(await ui(() => document.title), 'FeinChat Rooms');
  assert.equal(await ui(() => typeof window.require), 'undefined');
  const localData = path.join(__dirname, 'data');
  for (const name of ['userData', 'sessionData', 'crashDumps', 'logs', 'temp']) {
    assert.ok(app.getPath(name).startsWith(localData + path.sep), name);
  }
  assert.ok(existsSync(path.join(localData, 'feinchat-rooms.sqlite3')));
  if (phase === 'reopen') {
    const restored = await messages(8);
    assert.equal(restored.title, roomTitle);
    assert.equal(restored.pinned, 1);
    assert.deepEqual(restored.participants.map(({ name, instructions, temperature, maxTokens }) =>
      [name, instructions, temperature, maxTokens]), [['Алиса', updatedFirstRole, 0.3, 500], ['Богдан', updatedSecondRole, 0, 250]]);
    assert.deepEqual(restored.messages.map(({ authorName }) => authorName), authorNames);
    assert.equal(restored.participants[0].model, updatedFirstModel);
    await expectAuthors(authorNames.length);
    assert.equal(restored.messages[3].status, 'stopped');
    assert.equal(restored.messages[3].text, partialText);
    assert.equal(restored.messages[6].status, 'failed');
    assert.equal(restored.messages.at(-1).status, 'done');
    assert.equal(restored.usage.totalTokens, 27);
    const branch = (await state()).rooms.find(({ title }) => title.endsWith('Branch'));
    assert.ok(branch, 'The independent branch persists after reopening');
    const branchState = await ui(async (id) => (await window.feinchatRooms.readRoom(id)).room, branch.id);
    assert.equal(branchState.messages.at(-1).text, branchRecoveryReply);
    assert.equal(branchState.usage.requests, 3);
    assert.equal(branchState.usage.totalTokens, 36);
    assert.equal((await state()).theme, 'dark');
    await visible(partialText);
    assert.equal(calls.length, 0);
    return;
  }

  const first = await state();
  assert.equal(first.room, null);
  assert.deepEqual(first.rooms, []);
  assert.deepEqual(first.providers, []);
  await click('.new-chat');
  await clickText('dialog[open] button', 'Add connection');
  await click('[data-provider="OpenRouter"]');
  assert.equal(await ui(() => document.querySelector('input[name="apiKey"]').type), 'password');
  await fill('input[name="apiKey"]', firstKey);
  await fill('input[name="model"]', 'fixture/first');
  await click('.provider-form button[type="submit"]');
  await clickText('dialog[open] button', 'Add connection');
  await click('[data-provider="custom"]');
  await fill('input[name="name"]', 'Second provider');
  await fill('input[name="baseUrl"]', 'https://second.fixture.test/v1');
  await fill('input[name="apiKey"]', secondKey);
  await fill('input[name="model"]', 'fixture/second');
  await click('.provider-form button[type="submit"]');
  await until('two saved providers', async () => (await state()).providers.length === 2);
  await click('dialog[aria-label="Settings"] button[aria-label="Close settings"]');
  const existingRoomForm = await ui(() => Boolean(document.querySelector('dialog[aria-label="New Room"][open]')));
  if (!existingRoomForm) await click('.new-chat');
  assert.equal(calls.length, 0);
  const form = 'dialog[aria-label="New Room"]';
  assert.deepEqual(await ui((selector) => Array.from(document.querySelectorAll(selector + ' .participant-card legend'),
    (legend) => legend.textContent.trim()), form), ['Model 1', 'Model 2']);
  await fill(form + ' input[maxlength="120"]', roomTitle);
  await fill(form + ' input[maxlength="100"]', 'Мира');
  const left = '.participant-card:first-child';
  const right = '.participant-card:last-child';
  await fill(left + ' input[maxlength="100"]', 'Анна');
  await fill(right + ' input[maxlength="100"]', 'Борис');
  await fill(right + ' select', '2');
  await fill(left + ' textarea', firstRole);
  await fill(right + ' textarea', secondRole);
  await fill(left + ' input[max="2"]', '0.3');
  await fill(right + ' input[max="2"]', '0');
  await fill(left + ' input[max="32768"]', '500');
  await fill(right + ' input[max="32768"]', '250');
  await capture('room-form');
  await click(form + ' button[type="submit"]');
  await dialogClosed();
  const configured = await messages(0);
  assert.equal(configured.title, roomTitle);
  assert.deepEqual(configured.participants.map(({ name, model }) => [name, model]),
    [['Анна', 'fixture/first'], ['Борис', 'fixture/second']]);
  assert.equal(JSON.stringify(await state()).includes(firstKey), false);
  assert.equal(JSON.stringify(await state()).includes(secondKey), false);
  assert.deepEqual(await ui(() => ['openrouter.ai', 'second.fixture.test'].map((host) =>
    document.querySelector('.composer-disclosure').textContent.includes(host))), [true, true]);

  await click('.cycle-run');
  await until('first speaker streams', () => ui(() => document.querySelector('.cycle-status')?.textContent.includes('Анна')));
  const opening = await messages(2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(({ url, key, body }) => [url, key, body.model, body.max_tokens, body.temperature]),
    [[firstHost, firstKey, 'fixture/first', 500, 0.3], [secondHost, secondKey, 'fixture/second', 250, 0]]);
  assert.match(calls[0].body.messages.at(-1).content, /natural opening remark/i);
  assert.ok(calls[0].body.messages[0].content.includes(firstRole) && !calls[0].body.messages[0].content.includes(secondRole));
  assert.ok(calls[1].body.messages[0].content.includes(secondRole) && !calls[1].body.messages[0].content.includes(firstRole));
  assert.deepEqual(JSON.parse(calls[1].body.messages.at(-1).content),
    { speaker: 'otherParticipant', author: 'Анна', text: opening.messages[0].text });
  assert.equal(await ui(() => document.querySelector('.assistant .message-text h2')?.textContent), 'Начнём');
  assert.equal(opening.usage.participants[0].costs[0].amount, 0.004);
  assert.deepEqual(opening.usage.participants[1].costs, []);
  assert.equal(opening.usage.totalTokens, 27);
  await capture('room-light');
  await click('button[aria-label="Room settings"]');
  const roomUsage = 'dialog[aria-label="Room settings"][open] details.room-usage-section';
  const roomUsageSummary = roomUsage + ' > summary';
  const modelUsage = roomUsage + ' .participant-usage';
  const expectUsageOpen = (open) => until('room usage is ' + (open ? 'expanded' : 'collapsed'),
    () => ui((selector, expected) => {
      const details = document.querySelector(selector);
      return details?.open === expected && details.querySelector('.room-usage-content').checkVisibility() === expected;
    }, roomUsage, open));
  const usageValues = (selector) => ui((scope) => Array.from(document.querySelectorAll(scope + ' dd'),
    (item) => item.textContent.trim()), selector);
  const modelStates = () => ui((selector) => Array.from(document.querySelectorAll(selector), (details) => details.open), modelUsage);
  await expectUsageOpen(false);
  await clickText(roomUsageSummary, 'Room usage');
  await expectUsageOpen(true);
  assert.deepEqual(await usageValues(roomUsage + ' .room-usage-content > .room-usage'), ['18', '9', '27', '0.004 USD (partial)']);
  assert.deepEqual(await modelStates(), [false, false]);
  await click(modelUsage + ':nth-of-type(1) > summary');
  assert.deepEqual(await modelStates(), [true, false]);
  assert.deepEqual(await usageValues(modelUsage + ':nth-of-type(1)'), ['7', '5', '12', '0.004 USD']);
  await click(modelUsage + ':nth-of-type(2) > summary');
  assert.deepEqual(await modelStates(), [true, true]);
  assert.deepEqual(await usageValues(modelUsage + ':nth-of-type(2)'), ['11', '4', '15', 'Not available']);
  await click(modelUsage + ':nth-of-type(1) > summary');
  assert.deepEqual(await modelStates(), [false, true]);
  await capture('room-settings');
  await click(roomUsageSummary);
  await expectUsageOpen(false);
  await click(roomUsageSummary);
  await expectUsageOpen(true);
  await click('button[aria-label="Close settings"]');
  await dialogClosed();
  await click('button[aria-label="Room settings"]');
  await expectUsageOpen(false);
  assert.deepEqual(await modelStates(), [false, false]);
  await click('button[aria-label="Close settings"]');
  await dialogClosed();

  await click('.new-chat');
  await fill(form + ' input[maxlength="120"]', 'Temporary room');
  await click(form + ' button[type="submit"]');
  await dialogClosed();
  const temporary = await messages(0);
  assert.notEqual(temporary.id, configured.id);
  await switchTo(roomTitle);
  assert.equal((await messages(2)).id, configured.id);

  await fill('.compose-row textarea[aria-label="Message"]', userMessage);
  await click('.send');
  await visible(partialText);
  assert.equal((await state()).running.authorName, 'Анна');
  await cycleStatus('Анна · turn 1 of 2');
  await switchTo('Temporary room');
  await cycleStatus('Another room is generating');
  assert.equal((await state()).room.id, temporary.id);
  assert.deepEqual((await state()).room.messages, []);
  assert.equal(await ui((title) => Boolean(document.querySelector('.chat-name[title=' + JSON.stringify(title) + '] .running-dot')), roomTitle), true);
  await click('.cycle-stop');
  await cycleStatus('Ready');
  await switchTo(roomTitle);
  const afterStop = await messages(4);
  assert.equal(stopped, true);
  assert.equal(afterStop.messages[3].status, 'stopped');
  assert.equal(calls.length, 3);
  await cycleStatus('Paused');
  await until('stopped reply displayed', () => ui(() => document.querySelector('.assistant:last-child .message-status')?.textContent === 'Stopped'));
  await expectAuthors(4);

  await click('button[aria-label="Room settings"]');
  await fill('dialog[open] label input[maxlength="100"]', 'Майя');
  await fill(left + ' input[maxlength="100"]', 'Алиса');
  await fill(right + ' input[maxlength="100"]', 'Богдан');
  await fill(left + ' input[maxlength="256"]', updatedFirstModel);
  await fill(left + ' textarea', updatedFirstRole);
  await fill(right + ' textarea', updatedSecondRole);
  await clickText('dialog[open] button[type="submit"]', 'Save room');
  await dialogClosed();
  await expectAuthors(4);
  assert.deepEqual((await state()).room.messages, afterStop.messages);
  assert.match(await ui(() => document.querySelector('.compose-row textarea').placeholder), /Майя/);
  assert.deepEqual((await state()).room.participants.map(({ name, instructions, model }) => [name, instructions, model]),
    [['Алиса', updatedFirstRole, updatedFirstModel], ['Богдан', updatedSecondRole, 'fixture/second']]);

  await fill('.cycle-turns select', '1');
  await click('.cycle-run');
  const continued = await messages(5);
  assert.equal(continued.messages.at(-1).authorName, 'Богдан');
  assert.equal(calls.length, 4);
  const secondRequest = calls[3].body.messages;
  assert.ok(secondRequest[0].content.includes(updatedSecondRole) && !secondRequest[0].content.includes(updatedFirstRole));
  for (const name of ['Алиса', 'Майя', 'Богдан']) assert.ok(secondRequest[0].content.includes(name));
  assert.deepEqual(secondRequest.slice(1).map(({ role, content }) => [role, JSON.parse(content).author]),
    [['user', 'Анна'], ['assistant', 'Борис'], ['user', 'Мира'], ['user', 'Анна']]);
  assert.equal(JSON.parse(secondRequest.at(-1).content).text, partialText);
  await expectAuthors(5);

  await fill('.compose-row textarea[aria-label="Message"]', 'Добавлю ещё одну мысль.');
  await clickText('button', 'Post only');
  await messages(6);
  assert.equal(calls.length, 4);
  await fill('.cycle-turns select', '2');
  await click('.cycle-run');
  const failed = await messages(7);
  assert.match(failed.messages.at(-1).error, /context/i);
  assert.equal(calls.length, 5);
  await visible('HTTP 400');
  await cycleStatus('Paused');
  await expectAuthors(7);
  assert.equal(calls[4].body.model, updatedFirstModel);
  assert.ok(calls[4].body.messages[0].content.includes(updatedFirstRole) && !calls[4].body.messages[0].content.includes(updatedSecondRole));
  await fill('.cycle-turns select', '1');
  await click('.cycle-run');
  const recovered = await messages(8);
  await visible('Ответ после ошибки.');
  await cycleStatus('Paused');
  assert.equal(recovered.messages.at(-1).status, 'done');
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[5].body.messages, calls[4].body.messages);
  await click('.theme-button');
  await until('dark theme', () => ui(() => document.documentElement.dataset.theme === 'dark'));
  await expectAuthors(authorNames.length);
  await click('button[aria-label=' + JSON.stringify('Room actions for ' + roomTitle) + ']');
  await clickText('.chat-actions:popover-open button', 'Pin');
  await until('pinned original room', async () => (await state()).room?.pinned === 1);
  await switchTo('Temporary room');
  assert.equal((await messages(0)).id, temporary.id);
  await click('button[aria-label="Room actions for Temporary room"]');
  await clickText('.chat-actions:popover-open button', 'Rename');
  await fill('dialog[open] input', 'Renamed room');
  await click('dialog[open] button[type="submit"]');
  await dialogClosed();
  assert.equal((await state()).room.title, 'Renamed room');
  await click('button[aria-label="Room actions for Renamed room"]');
  await clickText('.chat-actions:popover-open button', 'Delete');
  await click('dialog[open] button[type="submit"]');
  await dialogClosed();
  assert.equal((await messages(8)).id, configured.id);
  assert.equal(calls.length, 6);
  await capture('room-dark');

  const branchAction = '.message:nth-child(2) button[aria-label="Branch into new room"]';
  const lastAction = (label) => '.message:last-child button[aria-label=' + JSON.stringify(label) + ']';
  await click(branchAction);
  const branch = await messages(2);
  assert.notEqual(branch.id, configured.id);
  assert.match(branch.title, /Branch$/);
  const content = ({ text, status, authorId, authorName }) => ({ text, status, authorId, authorName });
  assert.deepEqual(branch.messages.map(content), recovered.messages.slice(0, 2).map(content));
  assert.deepEqual(branch.participants, recovered.participants);
  assert.equal(branch.usage.requests, 0);
  assert.equal(calls.length, 6);

  await click(lastAction('Retry'));
  await clickText('dialog[open] button', 'Cancel');
  await dialogClosed();
  assert.deepEqual((await messages(2)).messages, branch.messages);
  assert.equal(calls.length, 6);
  await click(lastAction('Retry'));
  await clickText('dialog[open] button[type="submit"]', 'Retry');
  await dialogClosed();
  await visible(branchRetryReply);
  const retried = await messages(2);
  assert.equal(calls.length, 7);
  assert.equal(calls[6].body.model, branch.participants[1].model);
  assert.equal(calls[6].body.max_tokens, 250);
  assert.equal(calls[6].url, secondHost);
  assert.equal(calls[6].body.messages.length, 2);
  assert.equal(JSON.parse(calls[6].body.messages[1].content).text, branch.messages[0].text);
  assert.equal(retried.messages.at(-1).authorName, branch.participants[1].name);
  assert.notEqual(retried.messages.at(-1).id, branch.messages.at(-1).id);
  assert.equal(retried.usage.costs[0].amount, 0.02);

  await click(lastAction('Delete message'));
  await clickText('dialog[open] button[type="submit"]', 'Delete');
  await dialogClosed();
  assert.equal((await messages(1)).usage.costs[0].amount, 0.02);
  await fill('.compose-row textarea[aria-label="Message"]', 'Draft topic.');
  await clickText('button', 'Post only');
  await messages(2);
  await click(lastAction('Edit message'));
  await fill('dialog[open] textarea', 'Edited topic.\nSecond line.');
  await clickText('dialog[open] button[type="submit"]', 'Save');
  await dialogClosed();
  assert.equal((await messages(2)).messages.at(-1).text, 'Edited topic.\nSecond line.');
  await click(lastAction('Delete message'));
  await clickText('dialog[open] button[type="submit"]', 'Delete');
  await dialogClosed();
  await messages(1);
  assert.equal(calls.length, 7);

  await click('button[aria-label="Room settings"]');
  await fill(right + ' input[max="32768"]', '1');
  await clickText('dialog[open] button[type="submit"]', 'Save room');
  await dialogClosed();
  await fill('.cycle-turns select', '1');
  await click('.cycle-run');
  await visible('The API reached the token limit before returning any response text.');
  const limited = await messages(2);
  assert.equal(limited.messages.at(-1).text, '');
  assert.equal(calls[7].body.max_tokens, 1);
  assert.equal(limited.usage.requests, 2);
  await click('button[aria-label="Room settings"]');
  await fill(right + ' input[max="32768"]', '100');
  await clickText('dialog[open] button[type="submit"]', 'Save room');
  await dialogClosed();
  await fill('.cycle-turns select', '2');
  await click(lastAction('Retry'));
  await visible(branchRecoveryReply);
  const branchRecovered = await messages(2);
  assert.equal(calls.length, 9);
  assert.equal(calls[8].body.max_tokens, 100);
  assert.deepEqual(calls[8].body.messages, calls[7].body.messages);
  assert.equal(branchRecovered.usage.requests, 3);
  assert.equal(branchRecovered.usage.totalTokens, 36);
  assert.equal(branchRecovered.usage.costs[0].amount, 0.06);
  await switchTo(roomTitle);
  assert.deepEqual((await messages(8)).messages, recovered.messages);
  console.log('Rooms desktop: settings edits, historical authors, Markdown, SSE, reporting usage, Stop across rooms, and recovery after API errors passed.');
}

run(process.argv.at(-1)).then(() => {
  console.log('Rooms desktop ' + process.argv.at(-1) + ' passed.');
  BrowserWindow.getAllWindows()[0].close();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
