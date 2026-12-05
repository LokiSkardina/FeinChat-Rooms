const { DatabaseSync } = require('node:sqlite');
const { MAX_CONTEXT, requireInput } = require('./input.cjs');

function openStore(filename) {
  const db = new DatabaseSync(filename);
  const statements = new Map();
  const query = (sql) => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql));
    return statements.get(sql);
  };

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    transaction(() => {
      const version = query('PRAGMA user_version').get().user_version;
      requireInput(version <= 5, 'The database was created by a newer version of FeinChat Rooms.');
      if (version === 0) {
        db.exec(`
          CREATE TABLE providers (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            baseUrl TEXT NOT NULL,
            apiKey TEXT NOT NULL,
            model TEXT NOT NULL,
            temperature REAL,
            maxTokens INTEGER
          ) STRICT;
          CREATE TABLE chats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
            updatedAt INTEGER NOT NULL,
            providerId INTEGER NOT NULL REFERENCES providers(id),
            baseUrl TEXT NOT NULL,
            model TEXT NOT NULL,
            temperature REAL,
            maxTokens INTEGER
          ) STRICT;
          CREATE TABLE preferences (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            providerId INTEGER NOT NULL REFERENCES providers(id),
            chatId INTEGER REFERENCES chats(id) ON DELETE SET NULL
          ) STRICT;
          CREATE TABLE messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chatId INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
            text TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('done', 'streaming', 'stopped', 'failed', 'interrupted')),
            error TEXT
          ) STRICT;
          CREATE INDEX messages_chat ON messages(chatId, id);
          CREATE TABLE requests (
            id INTEGER PRIMARY KEY,
            chatId INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
            endpoint TEXT NOT NULL,
            inputTokens INTEGER,
            outputTokens INTEGER,
            totalTokens INTEGER,
            cost REAL,
            currency TEXT
          ) STRICT;
          CREATE INDEX requests_chat ON requests(chatId);
        `);
      }
      if (version < 2) {
        db.exec(`
          CREATE TABLE appearance (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            theme TEXT NOT NULL CHECK (theme IN ('light', 'dark'))
          ) STRICT;
          INSERT INTO appearance (id, theme) VALUES (1, 'light');
          PRAGMA user_version = 2;
        `);
      }
      if (version < 3) {
        db.exec(`
          ALTER TABLE chats ADD COLUMN temperatureOverride REAL;
          ALTER TABLE chats ADD COLUMN maxTokensOverride INTEGER;
          PRAGMA user_version = 3;
        `);
      }
      if (version < 4) {
        db.exec(`
          CREATE TABLE rooms (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            userName TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
            updatedAt INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE room_selection (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            roomId INTEGER REFERENCES rooms(id) ON DELETE SET NULL
          ) STRICT;
          INSERT INTO room_selection (id, roomId) VALUES (1, NULL);
          CREATE TABLE room_participants (
            roomId INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            id INTEGER NOT NULL CHECK (id IN (1, 2)),
            name TEXT NOT NULL,
            connectionId INTEGER NOT NULL REFERENCES providers(id),
            approvedOrigin TEXT NOT NULL,
            model TEXT NOT NULL,
            instructions TEXT NOT NULL,
            temperature REAL,
            maxTokens INTEGER,
            PRIMARY KEY (roomId, id)
          ) STRICT;
          CREATE TABLE room_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            roomId INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            authorId INTEGER NOT NULL CHECK (authorId IN (0, 1, 2)),
            authorName TEXT NOT NULL,
            text TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('done', 'streaming', 'stopped', 'failed', 'interrupted')),
            error TEXT
          ) STRICT;
          CREATE INDEX room_messages_room ON room_messages(roomId, id);
          CREATE TABLE room_requests (
            id INTEGER PRIMARY KEY REFERENCES room_messages(id) ON DELETE CASCADE,
            endpoint TEXT NOT NULL,
            inputTokens INTEGER,
            outputTokens INTEGER,
            totalTokens INTEGER,
            cost REAL,
            currency TEXT
          ) STRICT;
          PRAGMA user_version = 4;
        `);
      }
      if (version < 5) {
        db.exec(`
          ALTER TABLE room_requests RENAME TO room_requests_v4;
          CREATE TABLE room_requests (
            id INTEGER PRIMARY KEY,
            roomId INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
            authorId INTEGER NOT NULL CHECK (authorId IN (1, 2)),
            endpoint TEXT NOT NULL,
            inputTokens INTEGER,
            outputTokens INTEGER,
            totalTokens INTEGER,
            cost REAL,
            currency TEXT
          ) STRICT;
          INSERT INTO room_requests (id, roomId, authorId, endpoint, inputTokens, outputTokens, totalTokens, cost, currency)
          SELECT request.id, message.roomId, message.authorId, request.endpoint, request.inputTokens,
            request.outputTokens, request.totalTokens, request.cost, request.currency
          FROM room_requests_v4 AS request LEFT JOIN room_messages AS message ON message.id = request.id;
          DROP TABLE room_requests_v4;
          CREATE INDEX room_requests_room ON room_requests(roomId, authorId);
          PRAGMA user_version = 5;
        `);
      }
      query("UPDATE messages SET status = 'interrupted' WHERE status = 'streaming'").run();
      query("UPDATE room_messages SET status = 'interrupted' WHERE status = 'streaming'").run();
    });
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  } catch (error) {
    db.close();
    throw error;
  }

  const provider = (id) => query('SELECT * FROM providers WHERE id = ?').get(id);
  const connectionSummaries = () => query(`
    SELECT id, name, baseUrl, model, temperature, maxTokens, length(apiKey) > 0 AS hasKey
    FROM providers ORDER BY id
  `).all();
  const theme = () => query('SELECT theme FROM appearance WHERE id = 1').get().theme;
  const setDefaultProvider = (id) => query(`
    INSERT INTO preferences (id, providerId) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET providerId = excluded.providerId
  `).run(id);

  function preferences() {
    const saved = query(`
      SELECT COALESCE(
        (SELECT id FROM providers WHERE id = preferences.providerId AND apiKey <> ''),
        (SELECT id FROM providers WHERE apiKey <> '' ORDER BY id LIMIT 1),
        providerId
      ) AS providerId, chatId FROM preferences WHERE id = 1
    `).get();
    return saved ?? { providerId: null, chatId: null };
  }

  const chat = (id) => query(`
    SELECT chats.*, providers.name AS providerName FROM chats
    JOIN providers ON providers.id = chats.providerId WHERE chats.id = ?
  `).get(id);
  const selectChat = (id) => query('UPDATE preferences SET chatId = ? WHERE id = 1').run(id);
  const touch = (id) => query('UPDATE chats SET updatedAt = ? WHERE id = ?').run(Date.now(), id);
  const tail = (id) => query('SELECT * FROM messages WHERE chatId = ? ORDER BY id DESC LIMIT 1').get(id);
  const message = (chatId, id) => query('SELECT * FROM messages WHERE chatId = ? AND id = ?').get(chatId, id);

  function usage(chatId) {
    const totals = query(`
      SELECT COUNT(*) AS requests, SUM(inputTokens) AS inputTokens, COUNT(inputTokens) AS inputKnown,
        SUM(outputTokens) AS outputTokens, COUNT(outputTokens) AS outputKnown,
        SUM(totalTokens) AS totalTokens, COUNT(totalTokens) AS totalKnown, COUNT(cost) AS costKnown
      FROM requests WHERE chatId = ?
    `).get(chatId);
    const costs = query(`
      SELECT currency, CASE WHEN currency IS NULL THEN endpoint END AS host, SUM(cost) AS amount
      FROM requests WHERE chatId = ? AND cost IS NOT NULL GROUP BY currency, host ORDER BY currency, host
    `).all(chatId);
    return { ...totals, costs };
  }

  function snapshot() {
    const selected = preferences();
    const chats = query('SELECT id, name, pinned FROM chats ORDER BY pinned DESC, updatedAt DESC, id DESC').all();
    const providers = connectionSummaries();
    const details = selected.chatId === null ? null : {
      ...chatDetails(selected.chatId),
      messages: query('SELECT * FROM messages WHERE chatId = ? ORDER BY id').all(selected.chatId),
    };
    return { chats, providers, selected, theme: theme(), chat: details };
  }

  function chatDetails(id) {
    const summary = chat(id);
    return summary ? { ...summary, usage: usage(id) } : null;
  }

  function saveProvider(config) {
    return transaction(() => {
      const hasConfigured = Boolean(query("SELECT 1 FROM providers WHERE apiKey <> '' LIMIT 1").get());
      if (config.id === null) {
        requireInput(config.apiKey, 'Enter an API key for the new connection.');
        const result = query(`
          INSERT INTO providers (name, baseUrl, apiKey, model, temperature, maxTokens) VALUES (?, ?, ?, ?, ?, ?)
        `).run(config.name, config.baseUrl, config.apiKey, config.model, config.temperature, config.maxTokens);
        if (!hasConfigured) setDefaultProvider(result.lastInsertRowid);
        return result.lastInsertRowid;
      }
      const previous = provider(config.id);
      requireInput(previous, 'Connection not found.');
      const sameHost = new URL(previous.baseUrl).origin === new URL(config.baseUrl).origin;
      const apiKey = config.clearKey ? '' : config.apiKey || (sameHost ? previous.apiKey : '');
      query(`
        UPDATE providers SET name = ?, baseUrl = ?, apiKey = ?, model = ?, temperature = ?, maxTokens = ?
        WHERE id = ?
      `).run(config.name, config.baseUrl, apiKey, config.model, config.temperature, config.maxTokens, config.id);
      if (apiKey && !hasConfigured) setDefaultProvider(config.id);
      return config.id;
    });
  }

  function createChat() {
    return transaction(() => {
      const { providerId } = preferences();
      requireInput(providerId !== null, 'Add an API connection first.');
      const active = provider(providerId);
      const result = query(`
        INSERT INTO chats (name, updatedAt, providerId, baseUrl, model, temperature, maxTokens)
        VALUES ('New chat', ?, ?, ?, ?, ?, ?)
      `).run(Date.now(), active.id, active.baseUrl, active.model, active.temperature, active.maxTokens);
      selectChat(result.lastInsertRowid);
    });
  }

  function deleteChat(id) {
    transaction(() => {
      const selected = preferences().chatId;
      query('DELETE FROM chats WHERE id = ?').run(id);
      if (selected === id) {
        const next = query('SELECT id FROM chats ORDER BY pinned DESC, updatedAt DESC, id DESC LIMIT 1').get();
        selectChat(next?.id ?? null);
      }
    });
  }

  function applyProvider(chatId, providerId, model, parameters) {
    const config = provider(providerId);
    requireInput(config, 'Connection not found.');
    const current = chat(chatId);
    requireInput(current, 'Chat not found.');
    const overrides = parameters ?? {
      temperature: current.temperatureOverride,
      maxTokens: current.maxTokensOverride,
    };
    query(`
      UPDATE chats SET providerId = ?, baseUrl = ?, model = ?, temperature = ?, maxTokens = ?,
        temperatureOverride = ?, maxTokensOverride = ? WHERE id = ?
    `).run(config.id, config.baseUrl, model, config.temperature, config.maxTokens,
      overrides.temperature, overrides.maxTokens, chatId);
  }

  function requireCurrentTail(chatId, tailId) {
    const last = tail(chatId);
    requireInput((last?.id ?? null) === tailId, 'The history has changed. Try again.');
    return last;
  }

  function requireTruncationConsent(last, target, confirmed) {
    requireInput(last.id === target.id || confirmed === true, 'Confirm deletion of the subsequent history.');
  }

  function changeAndTruncate(target, replacement) {
    query('DELETE FROM messages WHERE chatId = ? AND id > ?').run(target.chatId, target.id);
    if (replacement === null) {
      query('DELETE FROM messages WHERE chatId = ? AND id = ?').run(target.chatId, target.id);
    } else {
      query("UPDATE messages SET text = ?, status = 'done', error = NULL WHERE id = ?").run(replacement, target.id);
    }
  }

  function changeMessage(chatId, messageId, tailId, confirmed, replacement) {
    transaction(() => {
      const target = message(chatId, messageId);
      requireInput(target, 'Message not found.');
      requireTruncationConsent(requireCurrentTail(chatId, tailId), target, confirmed);
      if (replacement !== null && target.text === replacement) return;
      changeAndTruncate(target, replacement);
      touch(chatId);
    });
  }

  function beginGeneration(config, command) {
    return transaction(() => {
      const chatId = config.id;
      const last = requireCurrentTail(chatId, command.tailId);
      const append = query('INSERT INTO messages (chatId, role, text, status) VALUES (?, ?, ?, ?)');
      if (command.mode === 'send') {
        append.run(chatId, 'user', command.text, 'done');
      } else if (command.mode === 'edit') {
        const target = message(chatId, command.messageId);
        requireInput(target?.role === 'user', 'User message not found.');
        if (target.text === command.text) return null;
        requireTruncationConsent(last, target, command.confirmed);
        changeAndTruncate(target, command.text);
      } else if (command.mode === 'regenerate') {
        const target = message(chatId, command.messageId);
        requireInput(target?.role === 'assistant', 'The response to regenerate was not found.');
        requireTruncationConsent(last, target, command.confirmed);
        query('DELETE FROM messages WHERE chatId = ? AND id >= ?').run(chatId, target.id);
      } else {
        requireInput(last?.role === 'user', 'The chat must end with a user message.');
      }
      const context = query(`
        SELECT role, text AS content FROM messages
        WHERE chatId = ? AND length(trim(text)) > 0 ORDER BY id
      `).all(chatId);
      requireInput(context.some((item) => item.role === 'user'), 'A user message is required for the request.');
      requireInput(context.reduce((size, item) => size + item.content.length, 0) <= MAX_CONTEXT,
        'The history exceeds the local request size limit. Shorten it or open a new chat.');
      const messageId = append.run(chatId, 'assistant', '', 'streaming').lastInsertRowid;
      const requestId = query('INSERT INTO requests (chatId, endpoint) VALUES (?, ?)')
        .run(chatId, new URL(config.baseUrl).host).lastInsertRowid;
      touch(chatId);
      return { context, messageId, requestId };
    });
  }

  function saveProgress(messageId, text) {
    query("UPDATE messages SET text = ? WHERE id = ? AND status = 'streaming'").run(text, messageId);
  }

  function finishGeneration(job, status, error) {
    transaction(() => {
      const { inputTokens = null, outputTokens = null, totalTokens = null, cost = null, currency = null } = job.usage;
      query('UPDATE messages SET text = ?, status = ?, error = ? WHERE id = ?')
        .run(job.text, status, error, job.messageId);
      query(`
        UPDATE requests SET inputTokens = ?, outputTokens = ?, totalTokens = ?, cost = ?, currency = ? WHERE id = ?
      `).run(inputTokens, outputTokens, totalTokens, cost, currency, job.requestId);
    });
  }

  const selectedRoomId = () => query('SELECT roomId FROM room_selection WHERE id = 1').get().roomId;
  const selectRoom = (id) => query('UPDATE room_selection SET roomId = ? WHERE id = 1').run(id);
  const touchRoom = (id) => query('UPDATE rooms SET updatedAt = ? WHERE id = ?').run(Date.now(), id);
  const roomMessages = (id) => query('SELECT * FROM room_messages WHERE roomId = ? ORDER BY id').all(id);
  const roomMessage = (roomId, messageId) => query('SELECT * FROM room_messages WHERE roomId = ? AND id = ?').get(roomId, messageId);
  const roomTailId = (id) => query('SELECT id FROM room_messages WHERE roomId = ? ORDER BY id DESC LIMIT 1').get(id)?.id ?? null;

  function room(id) {
    const summary = query('SELECT * FROM rooms WHERE id = ?').get(id);
    if (!summary) return null;
    const participants = query(`
      SELECT id, name, connectionId, approvedOrigin, model, instructions, temperature, maxTokens
      FROM room_participants WHERE roomId = ? ORDER BY id
    `).all(id);
    return { ...summary, participants };
  }

  function roomUsage(id, authorId = null) {
    const totals = query(`
      SELECT COUNT(*) AS requests, SUM(inputTokens) AS inputTokens, COUNT(inputTokens) AS inputKnown,
        SUM(outputTokens) AS outputTokens, COUNT(outputTokens) AS outputKnown,
        SUM(totalTokens) AS totalTokens, COUNT(totalTokens) AS totalKnown, COUNT(cost) AS costKnown
      FROM room_requests
      WHERE roomId = ? AND (? IS NULL OR authorId = ?)
    `).get(id, authorId, authorId);
    const costs = query(`
      SELECT currency, CASE WHEN currency IS NULL THEN endpoint END AS host, SUM(cost) AS amount
      FROM room_requests
      WHERE roomId = ? AND (? IS NULL OR authorId = ?) AND cost IS NOT NULL
      GROUP BY currency, host ORDER BY currency, host
    `).all(id, authorId, authorId);
    return { ...totals, costs };
  }

  function roomDetails(id) {
    const summary = room(id);
    if (!summary) return null;
    const participants = summary.participants.map(({ id: authorId }) => ({ id: authorId, ...roomUsage(id, authorId) }));
    return { ...summary, messages: roomMessages(id), usage: { ...roomUsage(id), participants } };
  }

  function roomSnapshot() {
    const roomId = selectedRoomId();
    const rooms = query('SELECT id, title, pinned FROM rooms ORDER BY pinned DESC, updatedAt DESC, id DESC').all();
    return {
      rooms, providers: connectionSummaries(), selected: { providerId: preferences().providerId, roomId },
      theme: theme(), room: roomId === null ? null : roomDetails(roomId),
    };
  }

  function saveParticipants(roomId, participants) {
    requireInput(participants.length === 2, 'A room requires two AI participants.');
    const save = query(`
      INSERT INTO room_participants (roomId, id, name, connectionId, approvedOrigin, model, instructions, temperature, maxTokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (roomId, id) DO UPDATE SET name = excluded.name, connectionId = excluded.connectionId,
        approvedOrigin = excluded.approvedOrigin, model = excluded.model, instructions = excluded.instructions,
        temperature = excluded.temperature, maxTokens = excluded.maxTokens
    `);
    participants.forEach((participant, index) => {
      const connection = provider(participant.connectionId);
      requireInput(connection, 'Connection not found.');
      save.run(roomId, index + 1, participant.name, connection.id, new URL(connection.baseUrl).origin, participant.model,
        participant.instructions, participant.temperature, participant.maxTokens);
    });
  }

  function createRoom(config) {
    return transaction(() => {
      const { lastInsertRowid: id } = query('INSERT INTO rooms (title, userName, updatedAt) VALUES (?, ?, ?)')
        .run(config.title, config.userName, Date.now());
      saveParticipants(id, config.participants);
      selectRoom(id);
      return id;
    });
  }

  function updateRoom(id, config) {
    transaction(() => {
      const result = query('UPDATE rooms SET title = ?, userName = ? WHERE id = ?').run(config.title, config.userName, id);
      requireInput(result.changes, 'Room not found.');
      saveParticipants(id, config.participants);
    });
  }

  function deleteRoom(id) {
    transaction(() => {
      const selected = selectedRoomId();
      query('DELETE FROM rooms WHERE id = ?').run(id);
      if (selected === id) {
        const next = query('SELECT id FROM rooms ORDER BY pinned DESC, updatedAt DESC, id DESC LIMIT 1').get();
        selectRoom(next?.id ?? null);
      }
    });
  }

  function nextBranchTitle(originalTitle) {
    const exists = query('SELECT 1 FROM rooms WHERE title = ? LIMIT 1');
    let number = 1;
    let title;
    do {
      const suffix = ' \u2014 Branch' + (number === 1 ? '' : ' ' + number);
      const prefix = originalTitle.slice(0, 120 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
      title = prefix + suffix;
      number++;
    } while (exists.get(title));
    return title;
  }

  function branchRoom(roomId, messageId) {
    return transaction(() => {
      const original = room(roomId);
      requireInput(original, 'Room not found.');
      const anchor = roomMessage(roomId, messageId);
      requireInput(anchor, 'Message not found.');
      requireInput(anchor.status !== 'streaming', 'Stop the current response first.');
      const { lastInsertRowid: branchId } = query('INSERT INTO rooms (title, userName, updatedAt) VALUES (?, ?, ?)')
        .run(nextBranchTitle(original.title), original.userName, Date.now());
      query(`
        INSERT INTO room_participants (roomId, id, name, connectionId, approvedOrigin, model, instructions, temperature, maxTokens)
        SELECT ?, id, name, connectionId, approvedOrigin, model, instructions, temperature, maxTokens
        FROM room_participants WHERE roomId = ?
      `).run(branchId, roomId);
      query(`
        INSERT INTO room_messages (roomId, authorId, authorName, text, status, error)
        SELECT ?, authorId, authorName, text, status, error FROM room_messages
        WHERE roomId = ? AND id <= ? ORDER BY id
      `).run(branchId, roomId, messageId);
      selectRoom(branchId);
      return branchId;
    });
  }

  function appendRoomMessage(roomId, authorId, authorName, text, status) {
    return query(`
      INSERT INTO room_messages (roomId, authorId, authorName, text, status) VALUES (?, ?, ?, ?, ?) RETURNING *
    `).get(roomId, authorId, authorName, text, status);
  }

  function appendUserMessage(roomId, text) {
    return transaction(() => {
      const owner = room(roomId);
      requireInput(owner, 'Room not found.');
      const message = appendRoomMessage(roomId, 0, owner.userName, text, 'done');
      touchRoom(roomId);
      return message;
    });
  }

  function requireLastRoomMessage(roomId, messageId) {
    const target = roomMessage(roomId, messageId);
    requireInput(target, 'Message not found.');
    requireInput(roomTailId(roomId) === messageId, 'Only the last message can be changed.');
    requireInput(target.status !== 'streaming', 'Stop the current response first.');
    return target;
  }

  function editLastRoomMessage(roomId, messageId, text) {
    transaction(() => {
      const target = requireLastRoomMessage(roomId, messageId);
      requireInput(target.authorId === 0, 'Only your messages can be edited.');
      query('UPDATE room_messages SET text = ? WHERE id = ?').run(text, messageId);
      touchRoom(roomId);
    });
  }

  function removeRoomMessage(roomId, messageId) {
    query('DELETE FROM room_messages WHERE roomId = ? AND id = ?').run(roomId, messageId);
  }

  function deleteLastRoomMessage(roomId, messageId) {
    transaction(() => {
      requireLastRoomMessage(roomId, messageId);
      removeRoomMessage(roomId, messageId);
      touchRoom(roomId);
    });
  }

  function beginRoomTurn(roomId, participant, endpointHost, userText = null, replaceMessageId = null) {
    return transaction(() => {
      const owner = room(roomId);
      requireInput(owner, 'Room not found.');
      const author = owner.participants.find(({ id }) => id === participant.id);
      requireInput(author, 'Participant not found.');
      if (replaceMessageId !== null) {
        requireInput(userText === null);
        const target = requireLastRoomMessage(roomId, replaceMessageId);
        requireInput(target.authorId === author.id, 'The response to retry was not found.');
        removeRoomMessage(roomId, replaceMessageId);
      }
      const userMessage = userText === null ? null : appendRoomMessage(roomId, 0, owner.userName, userText, 'done');
      const { id: messageId } = appendRoomMessage(roomId, author.id, author.name, '', 'streaming');
      query('INSERT INTO room_requests (id, roomId, authorId, endpoint) VALUES (?, ?, ?, ?)')
        .run(messageId, roomId, author.id, endpointHost);
      touchRoom(roomId);
      return { messageId, requestId: messageId, userMessage };
    });
  }

  function saveRoomProgress(messageId, text) {
    query("UPDATE room_messages SET text = ? WHERE id = ? AND status = 'streaming'").run(text, messageId);
  }

  function finishRoomTurn(job, status, error) {
    transaction(() => {
      const { inputTokens = null, outputTokens = null, totalTokens = null, cost = null, currency = null } = job.usage;
      const result = query("UPDATE room_messages SET text = ?, status = ?, error = ? WHERE id = ? AND status = 'streaming'")
        .run(job.text, status, error, job.messageId);
      requireInput(result.changes, 'The response is no longer active.');
      const request = query(`
        UPDATE room_requests SET inputTokens = ?, outputTokens = ?, totalTokens = ?, cost = ?, currency = ? WHERE id = ?
      `).run(inputTokens, outputTokens, totalTokens, cost, currency, job.messageId);
      requireInput(request.changes, 'The API request record is missing.');
    });
  }

  return {
    snapshot, provider, chat, chatDetails, createChat, selectChat, deleteChat, saveProvider, applyProvider, message, changeMessage,
    beginGeneration, saveProgress, finishGeneration,
    roomSnapshot, room, roomDetails, roomMessages, roomMessage, roomTailId, createRoom, updateRoom, selectRoom, deleteRoom, branchRoom,
    appendUserMessage, editLastRoomMessage, deleteLastRoomMessage,
    beginRoomTurn, saveRoomProgress, finishRoomTurn,
    renameRoom: (id, title) => query('UPDATE rooms SET title = ? WHERE id = ?').run(title, id),
    pinRoom: (id, pinned) => query('UPDATE rooms SET pinned = ? WHERE id = ?').run(Number(pinned), id),
    setDefaultProvider, theme,
    setTheme: (theme) => query('UPDATE appearance SET theme = ? WHERE id = 1').run(theme),
    renameChat: (id, name) => query('UPDATE chats SET name = ? WHERE id = ?').run(name, id),
    pinChat: (id, pinned) => query('UPDATE chats SET pinned = ? WHERE id = ?').run(Number(pinned), id),
    close: () => db.close(),
  };
}

module.exports = { openStore };
