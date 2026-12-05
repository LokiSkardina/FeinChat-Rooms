import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUp, Check, Copy, Ellipsis, GitBranch, Moon, Pencil, Pin, PinOff, Play, Plus, RotateCcw, Settings as SettingsIcon,
  Square, Sun, Trash2, X,
} from 'lucide-react';
import mark from '../assets/feinchat-mark.png?no-inline';
import { MarkdownMessage } from './MarkdownMessage.jsx';
import { hostOf, Settings } from './Settings.jsx';
import { RoomSettings } from './RoomSettings.jsx';
import './styles.css';

const api = window.feinchatRooms;
const MAX_TEXT = 1_000_000;
const messageStates = {
  streaming: 'Generating…',
  stopped: 'Stopped',
  failed: 'Response failed',
  interrupted: 'Response interrupted when the app closed',
};

function Modal({ label, close, children, wide = false }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={label} className={wide ? 'wide' : ''} onCancel={(event) => {
      event.preventDefault();
      close();
    }}>
      {children}
    </dialog>
  );
}

function ActionDialog({ action, close, busy }) {
  const [value, setValue] = useState(action.value ?? '');
  const [error, setError] = useState('');
  const ConfirmIcon = action.icon ?? Check;
  const invalidValue = action.field && (!value.trim() || value === action.value);
  async function submit(event) {
    event.preventDefault();
    if (busy || invalidValue) return;
    const reply = await action.submit(value);
    if (reply.ok) close();
    else setError(reply.error);
  }
  return (
    <Modal label={action.title} close={() => { if (!busy) close(); }}>
      <form className="dialog-content" onSubmit={submit}>
        <h2>{action.title}</h2>
        {action.description && <p>{action.description}</p>}
        {action.field === 'name' && (
          <input autoFocus aria-label="Room name" required maxLength={120}
            value={value} onChange={(event) => setValue(event.target.value)} />
        )}
        {action.field === 'message' && (
          <textarea autoFocus aria-label="Message text" required rows={5} maxLength={MAX_TEXT}
            value={value} onChange={(event) => setValue(event.target.value)} />
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={close} disabled={busy} autoFocus={!action.field}><X />Cancel</button>
          <button type="submit" className={action.danger ? 'danger' : 'primary'} disabled={busy || invalidValue}>
            <ConfirmIcon />{action.label}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function RoomRow({ room, selected, running, busy, choose, pin, rename, remove, configure }) {
  const menuRef = useRef(null);
  const menuId = `room-actions-${room.id}`;
  const label = `Room actions for ${room.title}`;
  const action = (callback) => {
    menuRef.current.hidePopover();
    callback(room);
  };
  return (
    <div className={`chat-row${selected ? ' selected' : ''}`}>
      <button className="chat-name" title={room.title} aria-current={selected ? 'page' : undefined}
        disabled={busy} onClick={() => choose(room.id)}>
        {Boolean(room.pinned) && <span className="pin-mark" title="Pinned" aria-label="Pinned"><Pin /></span>}
        <span className="chat-title">{room.title}</span>
        {running && <span className="running-dot" title="Generating" />}
      </button>
      <button className="icon-button chat-menu" aria-label={label} title={label} popoverTarget={menuId}>
        <Ellipsis />
      </button>
      <div className="chat-actions" popover="auto" id={menuId} ref={menuRef} role="group" aria-label={label}
        onToggle={(event) => {
          if (event.currentTarget.matches(':popover-open')) {
            event.currentTarget.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
          }
        }}>
        <button disabled={busy} onClick={() => action(configure)}><SettingsIcon />Room settings</button>
        <button disabled={busy} onClick={() => action(pin)}>
          {room.pinned ? <PinOff /> : <Pin />}{room.pinned ? 'Unpin' : 'Pin'}
        </button>
        <button disabled={busy} onClick={() => action(rename)}><Pencil />Rename</button>
        <button className="menu-danger" disabled={busy || running} onClick={() => action(remove)}><Trash2 />Delete</button>
      </div>
    </div>
  );
}

function Sidebar({
  rooms, selectedId, running, busy, choose, create, pin, rename, remove, configure, openSettings, theme, toggleTheme,
}) {
  const themeLabel = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div className="brand-row">
          <div className="brand"><img src={mark} alt="" /><span>FeinChat Rooms</span></div>
          <div className="sidebar-tools">
            <button className="icon-button theme-button" type="button" aria-label={themeLabel} title={themeLabel}
              disabled={busy} onClick={toggleTheme}>{theme === 'dark' ? <Sun /> : <Moon />}</button>
            <button className="icon-button settings-button" type="button" aria-label="Settings" title="Settings"
              disabled={busy} onClick={openSettings}><SettingsIcon /></button>
          </div>
        </div>
        <button className="new-chat" disabled={busy} onClick={create}><Plus />New Room</button>
      </div>
      {rooms.length > 0 && <div className="sidebar-caption">Rooms</div>}
      <nav className="chats" aria-label="Rooms"
        onScroll={(event) => event.currentTarget.querySelector('.chat-actions:popover-open')?.hidePopover()}>
        {rooms.map((room) => (
          <RoomRow key={room.id} room={room} selected={room.id === selectedId} running={running?.roomId === room.id}
            busy={busy} choose={choose} pin={pin} rename={rename} remove={remove} configure={configure} />
        ))}
      </nav>
    </aside>
  );
}

function Messages({ room, copy, copied, copyText, openLink, busy, running, retry, edit, remove, branch }) {
  const ref = useRef(null);
  const atBottom = useRef(true);
  const previousRoom = useRef(null);
  useLayoutEffect(() => {
    const scroller = ref.current;
    if (room?.id !== previousRoom.current) {
      atBottom.current = true;
      previousRoom.current = room?.id;
    }
    if (atBottom.current) scroller.scrollTop = scroller.scrollHeight;
  }, [room?.id, room?.messages]);

  return (
    <div className={`history${room?.messages.length ? '' : ' history-empty'}`} ref={ref} onScroll={(event) => {
      const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
      atBottom.current = scrollHeight - scrollTop - clientHeight < 75;
    }}>
      {!room?.messages.length && (
        <div className="empty">
          <img src={mark} alt="" />
          <p>{room ? 'Send a message or start the models’ conversation.' : 'Create a room to get started.'}</p>
        </div>
      )}
      {Boolean(room?.messages.length) && (
        <div className="message-list">
          {room.messages.map((message, index) => {
            const fromUser = message.authorId === 0;
            const canBranch = message.status !== 'streaming';
            const isLast = canBranch && index === room.messages.length - 1;
            const historyBusy = busy || running?.roomId === room.id;
            const isCopied = copied?.id === message.id && copied.text === message.text;
            const copyLabel = isCopied ? 'Copied' : 'Copy';
            return (
              <article className={`message ${fromUser ? 'user' : 'assistant'}`} key={message.id}
                aria-label={`Message from ${message.authorName}`}>
                <div className="message-role">{message.authorName}</div>
                {message.text && (
                  <div className="message-text">
                    <MarkdownMessage text={message.text} copy={copyText} openLink={openLink} />
                  </div>
                )}
                {messageStates[message.status] && (message.status !== 'streaming' || !message.text) && (
                  <div className="message-status">{messageStates[message.status]}</div>
                )}
                {message.error && (
                  <div className={message.status === 'failed' ? 'message-error' : 'message-status'}>{message.error}</div>
                )}
                {(message.text || canBranch) && (
                  <div className="message-actions">
                    {message.text && (
                      <button className={`icon-button${isCopied ? ' copied' : ''}`} type="button"
                        aria-label={copyLabel} title={copyLabel} onClick={() => copy(message)}>
                        {isCopied ? <Check /> : <Copy />}
                      </button>
                    )}
                    {isLast && !fromUser && (
                      <button className="icon-button" type="button" aria-label="Retry" title="Retry"
                        disabled={busy || Boolean(running)} onClick={() => retry(message)}><RotateCcw /></button>
                    )}
                    {isLast && fromUser && (
                      <button className="icon-button" type="button" aria-label="Edit message" title="Edit message"
                        disabled={historyBusy} onClick={() => edit(message)}><Pencil /></button>
                    )}
                    {isLast && (
                      <button className="icon-button" type="button" aria-label="Delete message" title="Delete message"
                        disabled={historyBusy} onClick={() => remove(message)}><Trash2 /></button>
                    )}
                    {canBranch && (
                      <button className="icon-button" type="button" aria-label="Branch into new room" title="Branch into new room"
                        disabled={historyBusy} onClick={() => branch(message)}><GitBranch /></button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function mergeGeneration(state, event) {
  if (!state || !event || state.revision >= event.revision) return state;
  let room = state.room;
  if (room && event.room?.id === room.id) {
    room = event.room;
  } else {
    if (room?.id === event.roomId && event.replacedMessageId != null) {
      room = { ...room, messages: room.messages.filter(({ id }) => id !== event.replacedMessageId) };
    }
    for (const message of [event.userMessage, event.message]) {
      if (!room || message?.roomId !== room.id) continue;
      const messages = room.messages.slice();
      const index = messages.findIndex(({ id }) => id === message.id);
      if (index < 0) messages.push(message);
      else messages[index] = message;
      room = { ...room, messages };
    }
  }
  return { ...state, room, revision: event.revision, running: event.running };
}

function Composer({
  room, running, busy, error, draft, changeDraft, turns, changeTurns, providers, send, post, run, stop,
  openSettings, reviewRoom,
}) {
  const connections = [...new Set(room.participants.map(({ connectionId }) => connectionId))]
    .map((connectionId) => providers.find(({ id }) => id === connectionId));
  const readiness = room.participants.map((participant) => {
    const connection = providers.find(({ id }) => id === participant.connectionId);
    const origin = URL.parse(connection?.baseUrl ?? '')?.origin;
    return { hasKey: connection?.hasKey, needsReview: Boolean(origin && origin !== participant.approvedOrigin) };
  });
  const available = ({ hasKey, needsReview }) => hasKey && !needsReview;
  const previous = room.messages.findLast((message) => message.text.trim());
  const next = previous?.authorId === room.participants[0].id ? 1 : 0;
  const ready = !running && !busy;
  const hasDraft = Boolean(draft.trim());
  const canRun = ready && (turns === 1 ? available(readiness[next]) : readiness.every(available));
  const canSend = ready && hasDraft && (turns === 1 ? available(readiness[0]) : readiness.every(available));
  const canPost = running?.roomId !== room.id && !busy && hasDraft;
  const cycleLabel = room.messages.length ? 'Continue' : 'Start';
  let status = room.messages.length ? 'Paused' : 'Ready';
  if (running?.roomId === room.id) {
    status = running.stopping ? 'Stopping…' : `${running.authorName || 'Starting'} · turn ${running.turn} of ${running.totalTurns}`;
  } else if (running) {
    status = running.stopping ? 'Stopping the other room…' : 'Another room is generating';
  }
  return (
    <div className="composer">
      {error && <p className="error" role="alert">{error}</p>}
      <div className="cycle-toolbar">
        <p className="cycle-status" role="status">{status}</p>
        <div className="cycle-actions">
          <label className="cycle-turns">Turns per cycle
            <select value={turns} onChange={(event) => changeTurns(Number(event.target.value))} disabled={Boolean(running) || busy}>
              {Array.from({ length: 8 }, (_, index) => <option key={index + 1}>{index + 1}</option>)}
            </select>
          </label>
          {running ? (
            <button className="cycle-stop" type="button" onClick={stop} disabled={busy || running.stopping}><Square />Stop</button>
          ) : (
            <button className="cycle-run" type="button" onClick={run} disabled={!canRun}><Play />{cycleLabel}</button>
          )}
        </div>
      </div>
      <form onSubmit={send} className="compose-row">
        <textarea rows={1} key={room.id} placeholder={`Write as ${room.userName}`} aria-label="Message"
          maxLength={MAX_TEXT} value={draft} onChange={(event) => changeDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!event.repeat && canSend) void send();
            }
          }} />
        <button className="send icon-button primary" type="submit" title="Send and run a cycle" aria-label="Send and run a cycle"
          disabled={!canSend}><ArrowUp /></button>
      </form>
      <div className="composer-footer">
        <div className="composer-disclosure">
          <p>Each model receives the full room history through {connections.map((connection) => connection
            ? `${connection.name} (${hostOf(connection.baseUrl)})` : 'an unavailable connection').join(' and ')}.</p>
          {readiness.some(({ hasKey }) => !hasKey) && (
            <p>A connection needs an API key.{' '}
              <button type="button" className="text-button" onClick={openSettings}>Connections</button>
            </p>
          )}
          {readiness.some(({ needsReview }) => needsReview) && (
            <p>A connection address changed. Review and save the room before sending its history.{' '}
              <button type="button" className="text-button" onClick={reviewRoom}>Room settings</button>
            </p>
          )}
        </div>
        <button type="button" className="text-button" disabled={!canPost} onClick={post}
          title="Save to the room without running the models">Post only</button>
      </div>
    </div>
  );
}

function App() {
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [cycleError, setCycleError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(null);
  const [roomSettings, setRoomSettings] = useState(null);
  const [action, setAction] = useState(null);
  const [drafts, setDrafts] = useState({});
  const [turns, setTurns] = useState(2);
  const [copied, setCopied] = useState(null);
  const pending = useRef(false);
  const issued = useRef(0);
  const received = useRef(0);
  const latestEvent = useRef(null);

  const invoke = useCallback(async (operation) => {
    const seq = ++issued.current;
    try {
      const reply = await operation();
      if (reply.state && seq >= received.current) {
        received.current = seq;
        setState((previous) => {
          const snapshot = reply.state;
          if (previous?.revision > snapshot.revision && previous.room?.id === snapshot.room?.id) {
            return { ...snapshot, room: previous.room, revision: previous.revision, running: previous.running };
          }
          return mergeGeneration(snapshot, latestEvent.current);
        });
      }
      return reply;
    } catch {
      return { ok: false, error: 'Connection to the FeinChat Rooms main process was lost.' };
    }
  }, []);

  const copyText = useCallback(async (content) => {
    const reply = await invoke(() => api.copy(content));
    if (!reply.ok) setError(reply.error);
    return reply;
  }, [invoke]);
  const openLink = useCallback(async (url) => {
    const reply = await invoke(() => api.openLink(url));
    if (!reply.ok) setError(reply.error);
  }, [invoke]);

  useEffect(() => {
    let mounted = true;
    async function refresh() {
      const reply = await invoke(() => api.read());
      if (mounted && !reply.ok) setError(reply.error);
    }
    const off = api?.onGeneration((event) => {
      if (latestEvent.current?.revision >= event.revision) return;
      latestEvent.current = event;
      setState((previous) => mergeGeneration(previous, event));
      if (event.room) setRoomSettings((current) => current?.id === event.room.id ? event.room : current);
      if (event.error && !event.message) setCycleError({ roomId: event.roomId, message: event.error });
      if (event.message?.status === 'streaming') {
        setCycleError((current) => current?.roomId === event.roomId ? null : current);
      }
      if (!event.running) void refresh();
    });
    void refresh();
    return () => { mounted = false; off?.(); };
  }, [invoke]);

  useLayoutEffect(() => {
    if (state?.theme) document.documentElement.dataset.theme = state.theme;
  }, [state?.theme]);

  async function command(operation, showError = true) {
    if (pending.current) return { ok: false, error: 'Wait for the previous operation to finish.' };
    pending.current = true;
    setBusy(true);
    if (showError) setError('');
    try {
      const reply = await invoke(operation);
      if (!reply.ok && showError) setError(reply.error);
      return reply;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const room = state?.room;
  const running = state?.running;
  const draft = drafts[room?.id] ?? '';
  const existingRoom = roomSettings && roomSettings !== 'new';
  const details = existingRoom && (roomSettings.id === room?.id ? room : roomSettings);
  const changeDraft = (value) => setDrafts((previous) => ({ ...previous, [room.id]: value }));

  async function openRoomSettings(target) {
    if (target.id === room?.id) {
      setRoomSettings(room);
      return;
    }
    const reply = await command(() => api.readRoom(target.id));
    if (reply.ok) setRoomSettings(reply.room);
  }

  async function conversation(event, mode) {
    event?.preventDefault();
    if (!room || busy || (mode !== 'run' && !draft.trim())) return;
    if (mode === 'post' ? running?.roomId === room.id : running) return;
    const target = { roomId: room.id, lastId: room.messages.at(-1)?.id ?? null };
    const reply = await command(() => {
      if (mode === 'post') return api.addMessage({ ...target, content: draft });
      return api.start(mode === 'run' ? { ...target, turns } : { ...target, turns, content: draft });
    });
    if (reply.ok && mode !== 'run') {
      setDrafts((previous) => previous[room.id] === draft ? { ...previous, [room.id]: '' } : previous);
    }
  }

  function rename(target) {
    setAction({
      title: 'Rename room', field: 'name', value: target.title, label: 'Save',
      submit: (title) => command(() => api.renameRoom(target.id, title), false),
    });
  }

  function remove(target) {
    setAction({
      title: 'Delete room?', label: 'Delete', danger: true, icon: Trash2,
      description: `The room “${target.title}” and its history will be permanently deleted.`,
      submit: async () => {
        const reply = await command(() => api.deleteRoom(target.id, true), false);
        if (reply.ok) setDrafts((previous) => {
          const next = { ...previous };
          delete next[target.id];
          return next;
        });
        return reply;
      },
    });
  }

  function retryMessage(message) {
    if (!message.text) {
      void command(() => api.retry(message.roomId, message.id, false));
      return;
    }
    setAction({
      title: 'Retry reply?', label: 'Retry', danger: true, icon: RotateCcw,
      description: 'Retry sends a new request to the same participant. The original reply will be replaced. Recorded usage stays in this room.',
      submit: () => command(() => api.retry(message.roomId, message.id, true), false),
    });
  }

  function editMessage(message) {
    setAction({
      title: 'Edit message', field: 'message', value: message.text, label: 'Save',
      submit: (content) => command(() => api.editLastMessage(message.roomId, message.id, content), false),
    });
  }

  function removeMessage(message) {
    setAction({
      title: 'Delete message?', label: 'Delete', danger: true, icon: Trash2,
      description: 'This message will be permanently deleted. Recorded usage stays in this room.',
      submit: () => command(() => api.deleteLastMessage(message.roomId, message.id, true), false),
    });
  }

  return (
    <div className="app-shell">
      <Sidebar rooms={state?.rooms ?? []} selectedId={room?.id} running={running} busy={busy || !state}
        openSettings={() => setSettings('connections')} theme={state?.theme}
        toggleTheme={() => command(() => api.setTheme(state.theme === 'dark' ? 'light' : 'dark'))}
        choose={(id) => command(() => api.selectRoom(id))} create={() => setRoomSettings('new')} configure={openRoomSettings}
        pin={(target) => command(() => api.pinRoom(target.id, !target.pinned))} rename={rename} remove={remove} />
      <main>
        <header className="topbar">
          <h1 title={room?.title}>{room?.title ?? 'Rooms'}</h1>
          {room && (
            <button className="model" type="button" aria-label="Room settings" disabled={busy} title="Room settings"
              onClick={() => openRoomSettings(room)}>
              <SettingsIcon /><span>{room.participants.map(({ name }) => name).join(' · ')}</span>
            </button>
          )}
        </header>
        <div className="chat-workspace">
          {!state && !error ? (
            <div className="history history-empty"><div className="empty" role="status">Loading…</div></div>
          ) : (
            <Messages room={room} copied={copied} copyText={copyText} openLink={openLink} busy={busy} running={running}
              retry={retryMessage} edit={editMessage} remove={removeMessage}
              branch={(message) => command(() => api.branchRoom(message.roomId, message.id))}
              copy={async (message) => {
                const reply = await copyText(message.text);
                if (reply.ok) setCopied({ id: message.id, text: message.text });
              }} />
          )}
          {room ? (
            <Composer room={room} running={running} busy={busy} draft={draft} changeDraft={changeDraft}
              error={error || (cycleError?.roomId === room.id ? cycleError.message : '')}
              turns={turns} changeTurns={setTurns} providers={state.providers} openSettings={() => setSettings('connections')}
              reviewRoom={() => openRoomSettings(room)}
              send={(event) => conversation(event, 'send')} post={() => conversation(null, 'post')}
              run={() => conversation(null, 'run')} stop={() => command(() => api.stop(running.roomId, running.cycleId))} />
          ) : (error || running) && (
            <div className="composer">
              {error && <p className="error" role="alert">{error}</p>}
              {running && <button type="button" onClick={() => command(() => api.stop(running.roomId, running.cycleId))}
                disabled={busy || running.stopping}><Square />Stop</button>}
            </div>
          )}
        </div>
      </main>
      {roomSettings && (
        <RoomSettings room={details || null} providers={state.providers} defaultProviderId={state.selected.providerId}
          busy={busy} active={Boolean(details && running?.roomId === details.id)} Modal={Modal}
          close={() => setRoomSettings(null)} openConnections={() => setSettings('add')}
          save={(values) => command(() => details ? api.updateRoom(details.id, values) : api.createRoom(values), false)} />
      )}
      {settings && (
        <Settings state={state} busy={busy} command={command} close={() => setSettings(null)}
          Modal={Modal} api={api} startAdding={settings === 'add'} />
      )}
      {action && <ActionDialog action={action} busy={busy} close={() => setAction(null)} />}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
