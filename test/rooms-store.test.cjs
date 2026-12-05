const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { openStore } = require('../electron/store.cjs');

const root = path.join(__dirname, '..');
const temporary = path.join(root, '.cache', 'tmp');
mkdirSync(temporary, { recursive: true });

function fixture() {
  return path.join(mkdtempSync(path.join(temporary, 'rooms-store-')), 'fixture.sqlite3');
}

function connection(name, baseUrl) {
  return { id: null, name, baseUrl, apiKey: 'fixture-key', clearKey: false, model: 'fixture/default',
    temperature: null, maxTokens: null };
}

function setup(store) {
  const first = connection('First API', 'https://first.example/v1');
  const firstId = store.saveProvider(first);
  const secondId = store.saveProvider(connection('Second API', 'https://second.example/api'));
  const config = {
    title: 'Planning', userName: 'Надя',
    participants: [
      { name: 'Анна', connectionId: firstId, model: 'fixture/a', instructions: 'Be brief.', temperature: 0, maxTokens: 1024 },
      { name: 'Блум', connectionId: secondId, model: 'fixture/b', instructions: 'Ask a question.', temperature: null, maxTokens: null },
    ],
  };
  return { config, first, roomId: store.createRoom(config) };
}

test('room settings, neutral authors, partial history and per-participant usage survive reopening', () => {
  const filename = fixture();
  let store = openStore(filename);
  let roomId;
  try {
    assert.deepEqual(store.roomSnapshot().selected, { providerId: null, roomId: null });
    const setupResult = setup(store);
    roomId = setupResult.roomId;
    const { config } = setupResult;
    const room = store.room(roomId);
    const [first, second] = room.participants;
    assert.deepEqual({ ...first }, { ...config.participants[0], id: 1, approvedOrigin: 'https://first.example' });
    assert.deepEqual({ ...second }, { ...config.participants[1], id: 2, approvedOrigin: 'https://second.example' });
    assert.equal(store.roomTailId(roomId), null);
    assert.equal('apiKey' in store.roomSnapshot().providers[0], false);

    const firstTurn = store.beginRoomTurn(roomId, first, 'first.example', 'Let us plan');
    assert.equal(firstTurn.userMessage.authorId, 0);
    store.finishRoomTurn({ ...firstTurn, text: '**First reply**', usage: {
      inputTokens: 10, outputTokens: 5, totalTokens: 15, cost: 0.02, currency: 'USD',
    } }, 'done', null);
    const secondTurn = store.beginRoomTurn(roomId, second, 'second.example');
    assert.equal(secondTurn.userMessage, null);
    store.saveRoomProgress(secondTurn.messageId, 'Second reply');
    store.finishRoomTurn({ ...secondTurn, text: 'Second reply', usage: { cost: 0.03 } }, 'stopped', null);

    store.updateRoom(roomId, { ...config, userName: 'Надежда', participants: [{ ...first, name: 'Аня' }, second] });
    store.renameRoom(roomId, 'Workshop');
    store.pinRoom(roomId, true);
    const pending = store.beginRoomTurn(roomId, store.room(roomId).participants[0], 'first.example');
    store.saveRoomProgress(pending.messageId, 'Recovered checkpoint');
    assert.equal(store.roomTailId(roomId), pending.messageId);
  } finally {
    store.close();
  }

  store = openStore(filename);
  try {
    const snapshot = store.roomSnapshot();
    assert.equal(snapshot.selected.roomId, roomId);
    assert.deepEqual({ ...snapshot.rooms[0] }, { id: roomId, title: 'Workshop', pinned: 1 });
    assert.equal(snapshot.room.userName, 'Надежда');
    assert.equal(snapshot.room.participants[0].name, 'Аня');
    assert.deepEqual(snapshot.room.messages.map(({ authorId, authorName, text, status }) => [authorId, authorName, text, status]), [
      [0, 'Надя', 'Let us plan', 'done'],
      [1, 'Анна', '**First reply**', 'done'],
      [2, 'Блум', 'Second reply', 'stopped'],
      [1, 'Аня', 'Recovered checkpoint', 'interrupted'],
    ]);
    const { usage } = snapshot.room;
    assert.equal(usage.requests, 3);
    assert.equal(usage.inputKnown, 1);
    assert.equal(usage.inputTokens, 10);
    assert.equal(usage.outputKnown, 1);
    assert.equal(usage.outputTokens, 5);
    assert.equal(usage.totalKnown, 1);
    assert.equal(usage.totalTokens, 15);
    assert.equal(usage.costKnown, 2);
    assert.deepEqual(usage.costs.map((row) => ({ ...row })), [
      { currency: null, host: 'second.example', amount: 0.03 },
      { currency: 'USD', host: null, amount: 0.02 },
    ]);
    assert.deepEqual(usage.participants.map(({ id, requests, totalTokens }) => [id, requests, totalTokens]), [
      [1, 2, 15], [2, 1, null],
    ]);
  } finally {
    store.close();
  }
});

test('room creation, room edits, and recording of user input and API usage are atomic', () => {
  const filename = fixture();
  const store = openStore(filename);
  const probe = new DatabaseSync(filename);
  try {
    const { config, roomId } = setup(store);
    assert.throws(() => store.createRoom({ ...config, participants: config.participants.slice(0, 1) }), /requires two/);
    const invalid = { ...config, title: 'Invalid room', participants: [config.participants[0], {
      ...config.participants[1], connectionId: 99,
    }] };
    assert.throws(() => store.createRoom(invalid), /Connection not found/);
    assert.throws(() => store.updateRoom(roomId, invalid), /Connection not found/);
    assert.equal(store.roomSnapshot().rooms.length, 1);
    assert.equal(store.room(roomId).title, config.title);

    const first = store.room(roomId).participants[0];
    probe.exec(`CREATE TRIGGER reject_request BEFORE INSERT ON room_requests
      BEGIN SELECT RAISE(ABORT, 'Failed to record request'); END;`);
    assert.throws(() => store.beginRoomTurn(roomId, first, 'first.example', 'Do not persist half a turn'),
      /Failed to record request/);
    assert.deepEqual(store.roomMessages(roomId), []);
    probe.exec('DROP TRIGGER reject_request');

    const turn = store.beginRoomTurn(roomId, first, 'first.example', 'Persist this question');
    store.saveRoomProgress(turn.messageId, 'Persist this checkpoint');
    const checkpoint = store.roomDetails(roomId);
    probe.exec(`CREATE TRIGGER reject_usage BEFORE UPDATE ON room_requests
      BEGIN SELECT RAISE(ABORT, 'Failed to record usage'); END;`);
    assert.throws(() => store.finishRoomTurn({ ...turn, text: 'Final answer', usage: { totalTokens: 10 } }, 'done', null),
      /Failed to record usage/);
    assert.deepEqual(store.roomDetails(roomId), checkpoint);
    probe.exec('DROP TRIGGER reject_usage');
    const insertMessage = probe.prepare('INSERT INTO room_messages (roomId, authorId, authorName, text, status) VALUES (?, ?, ?, ?, ?)');
    assert.throws(() => insertMessage.run(roomId, 3, 'Unexpected speaker', 'Invalid author', 'done'), /CHECK constraint failed/);
    assert.throws(() => insertMessage.run(roomId, 1, 'First', 'Invalid status', 'unknown'), /CHECK constraint failed/);
    assert.throws(() => insertMessage.run(roomId + 10_000, 1, 'First', 'Invalid room', 'done'), /FOREIGN KEY constraint failed/);
    assert.deepEqual(probe.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    probe.close();
    store.close();
  }
});

test('a provider origin is approved per room and deletion selects another room without losing its history', () => {
  const filename = fixture();
  const store = openStore(filename);
  const probe = new DatabaseSync(filename);
  try {
    const { config, first, roomId } = setup(store);
    const next = store.createRoom({ ...config, title: 'Another room' });
    const [participant] = store.room(roomId).participants;
    const turn = store.beginRoomTurn(roomId, participant, 'first.example', 'Keep this conversation');
    store.finishRoomTurn({ ...turn, text: 'Keep this reply', usage: {} }, 'done', null);
    store.saveProvider({ ...first, id: participant.connectionId, baseUrl: 'https://changed.example/v2' });
    assert.equal(store.room(roomId).participants[0].approvedOrigin, 'https://first.example');
    store.updateRoom(next, { ...config, title: 'Another room' });
    assert.equal(store.room(next).participants[0].approvedOrigin, 'https://changed.example');

    assert.equal(store.roomSnapshot().selected.roomId, next);
    assert.deepEqual(store.roomMessages(next), []);
    const nextTurn = store.beginRoomTurn(next, participant, 'changed.example', 'Only in this room');
    store.finishRoomTurn({ ...nextTurn, text: 'Separate reply', usage: {
      inputTokens: 6, outputTokens: 0, cost: 0, currency: 'USD',
    } }, 'done', null);
    const otherUsage = store.roomDetails(next).usage;
    assert.equal(otherUsage.inputTokens, 6);
    assert.equal(otherUsage.outputTokens, 0);
    assert.equal(otherUsage.outputKnown, 1);
    assert.equal(otherUsage.totalTokens, null);
    assert.equal(otherUsage.costs[0].amount, 0);
    assert.equal(otherUsage.costKnown, 1);
    const beforeDelete = store.roomDetails(roomId);
    assert.equal(beforeDelete.usage.inputTokens, null);
    assert.equal(beforeDelete.usage.costKnown, 0);
    store.deleteRoom(next);
    assert.deepEqual(store.roomDetails(roomId), beforeDelete);
    assert.equal(probe.prepare('SELECT COUNT(*) AS count FROM room_messages WHERE roomId = ?').get(next).count, 0);
    assert.equal(probe.prepare('SELECT COUNT(*) AS count FROM room_participants WHERE roomId = ?').get(next).count, 0);
    assert.equal(probe.prepare('SELECT COUNT(*) AS count FROM room_requests WHERE id = ?').get(nextTurn.requestId).count, 0);
    assert.deepEqual(probe.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(store.roomSnapshot().selected.roomId, roomId);
    assert.equal(store.roomSnapshot().room.messages.length, 2);
    assert.equal(store.roomSnapshot().room.usage.requests, 1);
    assert.equal(store.room(next), null);
    const userMessage = store.appendUserMessage(roomId, 'Add a message without generating');
    assert.equal(userMessage.authorId, 0);
    assert.equal(userMessage.authorName, config.userName);
    assert.equal(store.roomTailId(roomId), userMessage.id);
    assert.equal(store.roomSnapshot().room.usage.requests, 1);
  } finally {
    probe.close();
    store.close();
  }
});

test('an abrupt shutdown restores a Rooms WAL checkpoint and discards an uncommitted overwrite', () => {
  const filename = fixture();
  const seeded = openStore(filename);
  let roomId;
  try {
    ({ roomId } = setup(seeded));
  } finally {
    seeded.close();
  }

  const source = String.raw`
    const { openStore } = require('./electron/store.cjs');
    const { DatabaseSync } = require('node:sqlite');
    const [filename, roomId] = process.argv.slice(1);
    const store = openStore(filename);
    const job = store.beginRoomTurn(Number(roomId), { id: 1 }, 'first.example', 'Committed question');
    store.saveRoomProgress(job.messageId, 'Committed partial reply');
    const uncommitted = new DatabaseSync(filename);
    uncommitted.exec('BEGIN IMMEDIATE');
    uncommitted.prepare('UPDATE room_messages SET text = ? WHERE id = ?').run('Uncommitted overwrite', job.messageId);
    require('node:fs').writeSync(1, 'Ready for abrupt termination');
    process.kill(process.pid, 'SIGKILL');
  `;
  const directory = path.dirname(filename);
  const result = spawnSync(process.execPath, ['-e', source, filename, String(roomId)], {
    cwd: root, env: { ...process.env, TEMP: directory, TMP: directory },
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.stdout, 'Ready for abrupt termination', result.stderr);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(filename + '-wal'), true);

  const reopened = openStore(filename);
  const probe = new DatabaseSync(filename);
  try {
    const { messages, usage } = reopened.roomDetails(roomId);
    assert.deepEqual(messages.map(({ authorId, text, status }) => [authorId, text, status]), [
      [0, 'Committed question', 'done'],
      [1, 'Committed partial reply', 'interrupted'],
    ]);
    assert.equal(usage.requests, 1);
    assert.equal(usage.inputTokens, null);
    assert.equal(usage.outputTokens, null);
    assert.equal(usage.totalTokens, null);
    assert.deepEqual(usage.costs, []);
    assert.equal(probe.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(probe.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    probe.close();
    reopened.close();
  }
});

test('room accounting sums known fields and keeps separate currency and unknown-currency host totals', () => {
  const store = openStore(fixture());
  try {
    const { roomId } = setup(store);
    const turns = [
      [1, 'first.example', { inputTokens: 7, outputTokens: 3, totalTokens: 10, cost: 0.5, currency: 'USD' }],
      [2, 'second.example', { inputTokens: 11, outputTokens: 0, totalTokens: 11, cost: 0.125, currency: 'USD' }],
      [1, 'first.example', { cost: 0.25, currency: 'EUR' }],
      [1, 'first.example', { cost: 0.125 }],
      [2, 'second.example', { cost: 0.25 }],
      [2, 'second.example', {}],
    ];
    for (const [id, host, usage] of turns) {
      const job = store.beginRoomTurn(roomId, { id }, host);
      store.finishRoomTurn({ ...job, text: 'Recorded reply', usage }, id === 1 ? 'done' : 'stopped', null);
    }
    const { usage } = store.roomDetails(roomId);
    assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.totalTokens], [18, 3, 21]);
    assert.deepEqual([usage.inputKnown, usage.outputKnown, usage.totalKnown, usage.costKnown, usage.requests], [2, 2, 2, 5, 6]);
    assert.deepEqual(usage.costs.map(({ currency, host, amount }) => [currency, host, amount]), [
      [null, 'first.example', 0.125], [null, 'second.example', 0.25], ['EUR', null, 0.25], ['USD', null, 0.625],
    ]);
    assert.deepEqual(usage.participants.map(({ id, totalTokens, costKnown, requests }) => [id, totalTokens, costKnown, requests]), [
      [1, 10, 3, 3], [2, 11, 2, 3],
    ]);
  } finally {
    store.close();
  }
});

test('version 4 keeps past room requests when the app can remove a response', () => {
  const filename = fixture();
  const original = openStore(filename);
  let roomId;
  let replyId;
  try {
    ({ roomId } = setup(original));
    const turn = original.beginRoomTurn(roomId, { id: 2 }, 'second.example', 'Preserve this question');
    replyId = turn.messageId;
    original.finishRoomTurn({ ...turn, text: 'Preserve this reply', usage: {
      inputTokens: 7, outputTokens: 5, totalTokens: 12, cost: 0.125, currency: 'USD',
    } }, 'done', null);
  } finally {
    original.close();
  }

  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec(`
      ALTER TABLE room_requests RENAME TO room_requests_v5;
      CREATE TABLE room_requests (
        id INTEGER PRIMARY KEY REFERENCES room_messages(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL,
        inputTokens INTEGER,
        outputTokens INTEGER,
        totalTokens INTEGER,
        cost REAL,
        currency TEXT
      ) STRICT;
      INSERT INTO room_requests SELECT id, endpoint, inputTokens, outputTokens, totalTokens, cost, currency FROM room_requests_v5;
      DROP TABLE room_requests_v5;
      PRAGMA user_version = 4;
    `);
  } finally {
    legacy.close();
  }

  const store = openStore(filename);
  const probe = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(probe.prepare('PRAGMA user_version').get().user_version, 5);
    assert.deepEqual({ ...probe.prepare('SELECT * FROM room_requests').get() }, {
      id: replyId, roomId, authorId: 2, endpoint: 'second.example',
      inputTokens: 7, outputTokens: 5, totalTokens: 12, cost: 0.125, currency: 'USD',
    });
    const details = store.roomDetails(roomId);
    assert.deepEqual(details.messages.map(({ text }) => text), ['Preserve this question', 'Preserve this reply']);
    assert.equal(details.usage.participants[1].totalTokens, 12);
    store.deleteLastRoomMessage(roomId, replyId);
    assert.deepEqual(store.roomMessages(roomId).map(({ text }) => text), ['Preserve this question']);
    assert.deepEqual(store.roomDetails(roomId).usage, details.usage);
    assert.deepEqual(probe.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    probe.close();
    store.close();
  }
});

test('editing and deleting are limited to the last eligible message and retry replaces it atomically', () => {
  const filename = fixture();
  const store = openStore(filename);
  const probe = new DatabaseSync(filename);
  try {
    const { roomId } = setup(store);
    const user = store.appendUserMessage(roomId, 'Before edit');
    store.editLastRoomMessage(roomId, user.id, 'After edit');
    assert.deepEqual({ ...store.roomMessage(roomId, user.id) }, { ...user, text: 'After edit' }, 'the user retains their original author');

    const turn = store.beginRoomTurn(roomId, { id: 1 }, 'first.example');
    assert.throws(() => store.editLastRoomMessage(roomId, user.id, 'Earlier text'), /Only the last/);
    assert.throws(() => store.deleteLastRoomMessage(roomId, user.id), /Only the last/);
    assert.throws(() => store.deleteLastRoomMessage(roomId, turn.messageId), /Stop the current/);
    assert.throws(() => store.beginRoomTurn(roomId, { id: 1 }, 'first.example', null, turn.messageId), /Stop the current/);
    store.finishRoomTurn({ ...turn, text: 'Original reply', usage: { totalTokens: 8, cost: 0.25, currency: 'USD' } }, 'done', null);
    assert.throws(() => store.editLastRoomMessage(roomId, turn.messageId, 'Edited model reply'), /Only your messages/);
    assert.throws(() => store.beginRoomTurn(roomId, { id: 2 }, 'second.example', null, turn.messageId), /response to retry/);

    const before = store.roomDetails(roomId);
    probe.exec(`CREATE TRIGGER reject_retry BEFORE INSERT ON room_requests
      BEGIN SELECT RAISE(ABORT, 'Failed to record retry'); END;`);
    assert.throws(() => store.beginRoomTurn(roomId, { id: 1 }, 'first.example', null, turn.messageId), /Failed to record retry/);
    assert.deepEqual(store.roomDetails(roomId), before);
    probe.exec('DROP TRIGGER reject_retry');

    const retry = store.beginRoomTurn(roomId, { id: 1 }, 'first.example', null, turn.messageId);
    assert.equal(store.roomMessage(roomId, turn.messageId), undefined);
    assert.equal(store.roomMessage(roomId, retry.messageId).authorId, 1);
    store.finishRoomTurn({ ...retry, text: 'New reply', usage: { totalTokens: 4, cost: 0.125, currency: 'USD' } }, 'done', null);
    const details = store.roomDetails(roomId);
    assert.deepEqual(details.messages.map(({ text }) => text), ['After edit', 'New reply']);
    assert.equal(details.usage.requests, 2);
    assert.equal(details.usage.participants[0].totalTokens, 12);
    assert.equal(details.usage.costs[0].amount, 0.375);
    store.deleteLastRoomMessage(roomId, retry.messageId);
    store.deleteLastRoomMessage(roomId, user.id);
    assert.deepEqual(store.roomMessages(roomId), []);
    assert.deepEqual(store.roomDetails(roomId).usage, details.usage);
  } finally {
    probe.close();
    store.close();
  }
});

test('a branch copies authored history through its anchor with no duplicate costs or origin approval', () => {
  const store = openStore(':memory:');
  try {
    const { first, roomId } = setup(store);
    const turn = store.beginRoomTurn(roomId, { id: 1 }, 'first.example', 'Shared question');
    store.finishRoomTurn({ ...turn, text: 'Shared reply', usage: { totalTokens: 20 } }, 'stopped', null);
    const omitted = store.appendUserMessage(roomId, 'Only in the original');
    store.pinRoom(roomId, true);
    const [{ connectionId }] = store.room(roomId).participants;
    store.saveProvider({ ...first, id: connectionId, baseUrl: 'https://changed.example/v2' });
    const before = store.roomDetails(roomId);
    assert.throws(() => store.branchRoom(roomId, omitted.id + 100), /Message not found/);

    const branchId = store.branchRoom(roomId, turn.messageId);
    assert.equal(store.roomSnapshot().selected.roomId, branchId);
    const branch = store.roomDetails(branchId);
    assert.equal(branch.title, before.title + ' \u2014 Branch');
    assert.equal(branch.userName, before.userName);
    assert.deepEqual(branch.participants, before.participants);
    assert.equal(branch.participants[0].approvedOrigin, 'https://first.example');
    assert.equal(branch.pinned, 0);
    assert.deepEqual(branch.messages.map(({ authorId, authorName, text, status, error }) => [authorId, authorName, text, status, error]),
      before.messages.slice(0, 2).map(({ authorId, authorName, text, status, error }) => [authorId, authorName, text, status, error]));
    assert.ok(branch.messages.every(({ id, roomId }) => roomId === branchId && id > omitted.id));
    assert.equal(branch.usage.requests, 0);
    assert.deepEqual(branch.usage.costs, []);
    assert.deepEqual(branch.usage.participants.map(({ requests }) => requests), [0, 0]);

    store.deleteLastRoomMessage(branchId, branch.messages.at(-1).id);
    store.appendUserMessage(branchId, 'Only in the branch');
    assert.deepEqual(store.roomDetails(roomId), before);
    assert.equal(store.roomDetails(branchId).usage.requests, 0);
    const secondBranch = store.branchRoom(roomId, turn.messageId);
    assert.equal(store.room(secondBranch).title, before.title + ' \u2014 Branch 2');

    store.renameRoom(roomId, 'x'.repeat(110) + '\u{1F600}'.repeat(5));
    const longTitleBranch = store.branchRoom(roomId, turn.messageId);
    const longTitle = store.room(longTitleBranch).title;
    assert.ok(longTitle.length <= 120 && longTitle.isWellFormed());
    assert.match(longTitle, / \u2014 Branch$/);
  } finally {
    store.close();
  }
});
