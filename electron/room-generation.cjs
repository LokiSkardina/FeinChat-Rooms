const { chatCompletion } = require('./api.cjs');
const {
  MAX_CONTEXT, MAX_TEXT, MAX_ROOM_OUTPUT_TOKENS, UserError, requireInput, text, generationParameters,
} = require('./input.cjs');

const DEFAULT_TURNS = 2;
const MAX_TURNS = 8;
const DEFAULT_MAX_TOKENS = 4096;
const CHECKPOINT_MS = 250;

function buildRoomContext(cycle, participant, history) {
  const { room } = cycle;
  const peer = room.participants.find(({ id }) => id !== participant.id);
  const identities = { you: participant.name, user: room.userName, otherParticipant: peer.name };
  const instructions = [
    'You are taking part in a group conversation with a user and another AI participant.',
    'The room identities are described by this JSON object: ' + JSON.stringify(identities),
    'Each history entry is a JSON record. Its speaker refers to a room identity, its author is the name used at the time, and its text is the original message.',
    'The assistant messages are your own prior speech. The user messages include the user and the other participant.',
    'Write a single natural reply as yourself. Return the reply text without an author prefix.',
  ];
  if (participant.instructions) {
    instructions.push('', 'Instructions for your role:', participant.instructions);
  }
  const messages = [{ role: 'system', content: instructions.join('\n') }];
  let contextSize = messages[0].content.length;
  function add(role, content) {
    contextSize += content.length;
    requireInput(contextSize <= MAX_CONTEXT,
      'The full room history exceeds the local request size limit. All messages are still saved in the room.');
    messages.push({ role, content });
  }
  for (const message of history) {
    if (!message.text.trim()) continue;
    const ownMessage = message.authorId === participant.id;
    const speaker = message.authorId === 0 ? 'user' : ownMessage ? 'you' : 'otherParticipant';
    add(ownMessage ? 'assistant' : 'user', JSON.stringify({
      speaker,
      author: message.authorName,
      text: message.text,
    }));
  }
  if (messages.length === 1) add('user', 'Begin the group conversation with a natural opening remark.');
  return messages;
}

function createRoomGeneration(store, emit, storageError) {
  let active = null;
  let revision = 0;
  let nextCycleId = 0;

  function state() {
    const job = active?.job;
    return {
      revision,
      running: active && {
        roomId: active.room.id,
        cycleId: active.id,
        messageId: job.messageId,
        authorId: job.participant.id,
        authorName: job.participant.name,
        turn: active.turn,
        totalTurns: active.totalTurns,
        stopping: active.stopping,
      },
    };
  }

  function publish(cycle, status = null, error = null, userMessage = null, replacedMessageId = null) {
    revision++;
    const job = cycle.job;
    const message = status && {
      id: job.messageId,
      roomId: cycle.room.id,
      authorId: job.participant.id,
      authorName: job.participant.name,
      text: job.text,
      status,
      error,
    };
    const event = { ...state(), roomId: cycle.room.id, message, error, userMessage };
    if (replacedMessageId !== null) event.replacedMessageId = replacedMessageId;
    emit(event);
  }

  function saveTurn(job, status, error) {
    clearTimeout(job.timer);
    job.finished = true;
    store.finishRoomTurn(job, status, error);
  }

  function checkpoint(cycle, job) {
    if (active !== cycle || job.finished || job.text === job.saved) return;
    try {
      store.saveRoomProgress(job.messageId, job.text);
    } catch {
      active = null;
      job.controller.abort();
      try {
        saveTurn(job, 'stopped', null);
      } catch {
        // The last successfully checkpointed text is still in the database.
      }
      storageError();
      return;
    }
    job.saved = job.text;
    job.lastSavedAt = Date.now();
    publish(cycle, 'streaming');
  }

  function onText(cycle, job, part) {
    if (active !== cycle || job.finished) return;
    job.text += part;
    // Abort may synchronously flush a buffered suffix before Stop saves the turn.
    if (cycle.stopping) return;
    const delay = CHECKPOINT_MS - (Date.now() - job.lastSavedAt);
    if (delay <= 0) {
      clearTimeout(job.timer);
      job.timer = null;
      checkpoint(cycle, job);
    } else if (!job.timer) {
      job.timer = setTimeout(() => {
        job.timer = null;
        checkpoint(cycle, job);
      }, delay);
    }
  }

  function beginTurn(cycle, history, userText = null, replacedMessageId = null) {
    const index = (cycle.first + cycle.turn - 1) % cycle.room.participants.length;
    const participant = cycle.room.participants[index];
    const config = cycle.configs[index];
    const context = buildRoomContext(cycle, participant, history);
    const { messageId, requestId, userMessage } = store.beginRoomTurn(cycle.room.id, participant,
      config.endpoint, userText, replacedMessageId);
    cycle.job = {
      messageId, requestId, participant, config, context, controller: new AbortController(),
      text: '', saved: '', lastSavedAt: 0, timer: null, usage: {}, finished: false,
    };
    return userMessage;
  }

  function startCycle(room, history, { first, turns, userText = null, replacedMessageId = null }) {
    const configs = room.participants.map((participant, index) => {
      if (turns === 1 && index !== first) return null;
      const provider = store.provider(participant.connectionId);
      requireInput(provider?.apiKey, `Add an API key in Connections for ${participant.name}.`);
      requireInput(participant.model, `Enter a model ID for ${participant.name} in Room settings.`);
      const endpoint = URL.parse(provider.baseUrl);
      requireInput(endpoint?.protocol === 'https:' && !endpoint.username && !endpoint.password &&
        !endpoint.search && !endpoint.hash, `Enter a valid HTTPS Base URL for ${participant.name} in Connections.`);
      requireInput(endpoint.origin === participant.approvedOrigin,
        `The connection host for ${participant.name} has changed. Review and save Room settings before starting.`);
      const parameters = generationParameters({
        temperature: participant.temperature ?? provider.temperature ?? null,
        maxTokens: Math.min(participant.maxTokens ?? provider.maxTokens ?? DEFAULT_MAX_TOKENS, MAX_ROOM_OUTPUT_TOKENS),
      });
      return {
        endpoint: endpoint.host,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        model: participant.model,
        ...parameters,
        includeUsage: true,
      };
    });
    const cycle = { id: ++nextCycleId, room, configs, first, turn: 1, totalTurns: turns, stopping: false };
    const userMessage = beginTurn(cycle, history, userText, replacedMessageId);
    active = cycle;
    publish(cycle, 'streaming', null, userMessage, replacedMessageId);
    void run(cycle);
  }

  function end(cycle, error = null) {
    active = null;
    publish(cycle, null, error);
  }

  function stop(cycle) {
    if (cycle.stopping) return;
    cycle.stopping = true;
    const job = cycle.job;
    if (job.finished) {
      end(cycle);
      return;
    }
    job.controller.abort();
    try {
      saveTurn(job, 'stopped', null);
    } catch {
      active = null;
      storageError();
      return;
    }
    publish(cycle, 'stopped');
  }

  async function run(cycle) {
    while (active === cycle) {
      if (cycle.stopping) {
        end(cycle);
        return;
      }
      const job = cycle.job;
      let status = 'done';
      let error = null;
      try {
        const reason = await chatCompletion(job.config, job.context, {
          signal: job.controller.signal,
          onText: (part) => onText(cycle, job, part),
          onUsage: (usage) => {
            if (active === cycle && !cycle.stopping) job.usage = usage;
          },
        });
        if (reason === 'length') error = 'The API ended the response at the token limit.';
      } catch (failure) {
        status = 'failed';
        error = failure instanceof UserError ? failure.message : 'Could not receive the API response.';
      }
      if (active !== cycle) return;
      if (cycle.stopping) {
        end(cycle);
        return;
      }

      const more = status === 'done' && cycle.turn < cycle.totalTurns;
      try {
        saveTurn(job, status, error);
      } catch {
        active = null;
        storageError();
        return;
      }
      if (!more) active = null;
      publish(cycle, status, error);
      if (!more) return;

      // Give a queued Stop a chance to run before starting the next request.
      await new Promise((resolve) => setImmediate(resolve));
      if (active !== cycle) return;
      cycle.turn++;
      try {
        beginTurn(cycle, store.roomMessages(cycle.room.id));
      } catch (failure) {
        if (failure instanceof UserError) {
          end(cycle, failure.message);
        } else {
          active = null;
          storageError();
        }
        return;
      }
      publish(cycle, 'streaming');
    }
  }

  return {
    state,
    start(roomId, { content = null, turns = DEFAULT_TURNS, lastId } = {}) {
      requireInput(!active, 'Wait for the current conversation to finish or press Stop.');
      requireInput(Number.isSafeInteger(turns) && turns >= 1 && turns <= MAX_TURNS,
        `Choose between 1 and ${MAX_TURNS} turns.`);
      const room = store.room(roomId);
      requireInput(room, 'Room not found.');
      requireInput(store.roomTailId(roomId) === lastId, 'The room history has changed. Try again.');
      const history = store.roomMessages(roomId);
      const userText = content === null ? null : text(content, MAX_TEXT, 'Message', { trim: false });
      if (userText !== null) history.push({ authorId: 0, authorName: room.userName, text: userText });
      const lastSpeaker = history.findLast((message) => message.text.trim())?.authorId;
      const first = lastSpeaker === room.participants[0].id ? 1 : 0;
      startCycle(room, history, { first, turns, userText });
    },
    retry(roomId, messageId, confirmed) {
      requireInput(!active, 'Wait for the current conversation to finish or press Stop.');
      const room = store.room(roomId);
      requireInput(room, 'Room not found.');
      const target = store.roomMessage(roomId, messageId);
      const first = room.participants.findIndex((participant) => participant.id === target?.authorId);
      requireInput(first !== -1 && target.status !== 'streaming' && store.roomTailId(roomId) === messageId,
        'Only the last AI reply can be retried.');
      requireInput(!target.text || confirmed === true, 'Confirm replacing the last AI reply.');
      const history = store.roomMessages(roomId).slice(0, -1);
      startCycle(room, history, { first, turns: 1, replacedMessageId: messageId });
    },
    stop(roomId, cycleId) {
      if (active?.room.id === roomId && active.id === cycleId) stop(active);
    },
    close() {
      if (active) stop(active);
      active = null;
    },
  };
}

module.exports = { createRoomGeneration };
