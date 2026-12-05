import React, { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { hostOf, SettingsHeading } from './Settings.jsx';

const tokens = new Intl.NumberFormat('en-US');
const money = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 });
const MAX_OUTPUT = 32_768;
const DEFAULT_OUTPUT = 4096;

function usageValue(value, known, count, format) {
  if (!known) return 'Not available';
  return format(value) + (known < count ? ' (partial)' : '');
}

function UsageTotals({ usage }) {
  const items = [
    ['Input tokens', usageValue(usage.inputTokens, usage.inputKnown, usage.requests, tokens.format)],
    ['Output tokens', usageValue(usage.outputTokens, usage.outputKnown, usage.requests, tokens.format)],
    ['Total tokens', usageValue(usage.totalTokens, usage.totalKnown, usage.requests, tokens.format)],
    ['Total cost', usageValue(usage.costs, usage.costKnown, usage.requests, (costs) => costs.map((cost) =>
      money.format(cost.amount) + ' ' + (cost.currency ?? `(currency unspecified, ${cost.host})`)).join(' + '))],
  ];
  return (
    <dl className="room-usage" title="Partial totals include only values reported by providers.">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd className="room-usage-value">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function RoomUsage({ room }) {
  if (!room.usage) return null;
  return (
    <details className="settings-section room-usage-section">
      <summary>Room usage</summary>
      <div className="room-usage-content">
        <UsageTotals usage={room.usage} />
        {room.participants.map((participant) => {
          const usage = room.usage.participants?.find(({ id }) => id === participant.id);
          return usage && (
            <details className="participant-usage" key={participant.id}>
              <summary>{participant.name}</summary>
              <UsageTotals usage={usage} />
            </details>
          );
        })}
      </div>
    </details>
  );
}

function ParticipantFields({ participant, providers, disabled, update }) {
  const provider = providers.find(({ id }) => id === participant.connectionId);
  const inheritedOutput = Math.min(provider?.maxTokens ?? DEFAULT_OUTPUT, MAX_OUTPUT);
  return (
    <fieldset className="participant-card" disabled={disabled}>
      <legend>Model {participant.id}</legend>
      <label>Display name
        <input required maxLength={100} value={participant.name} autoComplete="off"
          onChange={(event) => update({ name: event.target.value })} />
      </label>
      <label>API connection
        <select required value={participant.connectionId ?? ''} onChange={(event) => {
          const connection = providers.find(({ id }) => id === Number(event.target.value));
          update({ connectionId: connection?.id ?? null, model: connection?.model ?? '' });
        }}>
          <option value="" disabled>Select a connection</option>
          {providers.map((item) => (
            <option key={item.id} value={item.id}>{item.name}{item.hasKey ? '' : ' (no API key)'}</option>
          ))}
        </select>
      </label>
      {provider && <p className="form-note copyable">{hostOf(provider.baseUrl)}</p>}
      <label>Model ID
        <input required maxLength={256} value={participant.model} autoComplete="off"
          onChange={(event) => update({ model: event.target.value })} />
      </label>
      <label>Role / system instructions
        <textarea rows={2} maxLength={8000} value={participant.instructions}
          onChange={(event) => update({ instructions: event.target.value })} />
      </label>
      <div className="number-fields">
        <label>Temperature
          <input type="number" min="0" max="2" step="any" value={participant.temperature}
            placeholder={provider?.temperature == null ? 'API default' : String(provider.temperature)}
            onChange={(event) => update({ temperature: event.target.value })} />
        </label>
        <label>Max output tokens
          <input type="number" min="1" max={MAX_OUTPUT} value={participant.maxTokens}
            placeholder={String(inheritedOutput)} onChange={(event) => update({ maxTokens: event.target.value })} />
        </label>
      </div>
    </fieldset>
  );
}

function roomForm(room, provider) {
  return {
    title: room?.title ?? '',
    userName: room?.userName ?? 'You',
    participants: [1, 2].map((id) => {
      const current = room?.participants.find((participant) => participant.id === id);
      return {
        id,
        name: current?.name ?? `Participant ${id}`,
        connectionId: current?.connectionId ?? provider?.id ?? null,
        model: current?.model ?? provider?.model ?? '',
        instructions: current?.instructions ?? '',
        temperature: current?.temperature ?? '',
        maxTokens: current?.maxTokens ?? '',
      };
    }),
  };
}

export function RoomSettings({ room, providers, defaultProviderId, active, busy, close, Modal, save, openConnections }) {
  const defaultProvider = providers.find(({ id }) => id === defaultProviderId) ?? providers[0];
  const [form, setForm] = useState(() => roomForm(room, defaultProvider));
  const [error, setError] = useState('');
  const title = room ? 'Room settings' : 'New Room';
  const defaultConnectionId = defaultProvider?.id;
  const defaultModel = defaultProvider?.model;

  useEffect(() => {
    if (!defaultConnectionId) return;
    setForm((previous) => {
      if (previous.participants.every(({ connectionId }) => connectionId !== null)) return previous;
      return {
        ...previous,
        participants: previous.participants.map((participant) => participant.connectionId !== null ? participant : {
          ...participant, connectionId: defaultConnectionId, model: participant.model || defaultModel || '',
        }),
      };
    });
  }, [defaultConnectionId, defaultModel]);

  function updateParticipant(id, fields) {
    setForm((previous) => ({
      ...previous,
      participants: previous.participants.map((item) => item.id === id ? { ...item, ...fields } : item),
    }));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || active) return;
    const reply = await save({
      ...form,
      participants: form.participants.map((participant) => ({
        ...participant,
        temperature: participant.temperature === '' ? null : Number(participant.temperature),
        maxTokens: participant.maxTokens === '' ? null : Number(participant.maxTokens),
      })),
    });
    if (reply.ok) close();
    else setError(reply.error);
  }

  return (
    <Modal label={title} close={() => { if (!busy) close(); }} wide>
      <SettingsHeading title={title} busy={busy} close={close} />
      <div className="settings-body">
        <form className="settings-section" onSubmit={submit}>
          <div className="number-fields">
            <label>Room name
              <input required maxLength={120} value={form.title} autoFocus disabled={busy || active}
                onChange={(event) => setForm((previous) => ({ ...previous, title: event.target.value }))} />
            </label>
            <label>Your display name
              <input required maxLength={100} value={form.userName} disabled={busy || active}
                onChange={(event) => setForm((previous) => ({ ...previous, userName: event.target.value }))} />
            </label>
          </div>
          {providers.length === 0 && (
            <p className="form-note">Add an API connection to configure the participants.{' '}
              <button type="button" className="text-button" onClick={openConnections} disabled={busy}>Add connection</button>
            </p>
          )}
          <div className="participant-cards">
            {form.participants.map((participant) => (
              <ParticipantFields key={participant.id} participant={participant} providers={providers} disabled={busy || active}
                update={(fields) => updateParticipant(participant.id, fields)} />
            ))}
          </div>
          <p className="form-note">Blank generation settings use the defaults shown in the fields.</p>
          {active && <p className="form-note">Stop the current cycle before changing this room.</p>}
          <div className="settings-actions">
            <button type="submit" className="primary" disabled={busy || active || providers.length === 0}>
              <Check />{room ? 'Save room' : 'Create room'}
            </button>
            {error && <p className="error" role="alert">{error}</p>}
          </div>
        </form>
        {room && <RoomUsage room={room} />}
      </div>
    </Modal>
  );
}
