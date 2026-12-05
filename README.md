# FeinChat Rooms

FeinChat Rooms is a portable Windows app for text conversations with two AI participants. Assign each participant a name, a role, and a model. Join the conversation yourself or let the models take turns. Try two characters in a scene, two models on the same question, or a planner and a reviewer working through an idea together.

**0.1.0** · **Windows 11 x64** · **[MIT License](LICENSE)**

## Get started

1. Extract the entire `FeinChat-Rooms-0.1.0-Windows-x64.7z` archive into a writable folder and run `FeinChat Rooms.exe`. The archive includes the runtime.
2. Click **New Room**, then **Add connection**. Choose a provider and save the connection with your API key and a default model ID.
3. Name the room and both participants, choose a **Model ID** for each, and click **Create room**. Send a message to join the conversation, or click **Start** to let the models open it.

For a source checkout, see [Build from source](#build-from-source).

## A look inside

### The main window

The sidebar holds **New Room**, your saved rooms, the light and dark theme toggle, and the **Settings** gear.

![FeinChat Rooms at first launch with the New Room button, theme toggle, and Settings in the sidebar](docs/screenshots/1.png)

### Provider catalog

Open **Settings → Add connection** to choose a preset. Each preset fills in the connection name and HTTPS base URL.

| Provider | HTTPS Base URL |
| --- | --- |
| **OpenRouter** | `https://openrouter.ai/api/v1` |
| **Venice.ai** | `https://api.venice.ai/api/v1` |
| **abliteration.ai** | `https://api.abliteration.ai/v1` |
| **UncensoredLLM.ai** | `https://api.uncensoredllm.ai/v1` |
| **OpenUncensored** | `https://api.openuncensored.com/v1` |
| **Refuseless** | `https://api.refuseless.com/v1` |
| **RouterHub** | `https://api.routerhub.ai/v1` |
| **Morph** | `https://api.morphllm.com/v1` |
| **DeepSeek** | `https://api.deepseek.com` |
| **Groq** | `https://api.groq.com/openai/v1` |
| **Together AI** | `https://api.together.ai/v1` |
| **OpenAI** | `https://api.openai.com/v1` |

Choose **Custom provider** to enter your own HTTPS base URL for an OpenAI-compatible Chat Completions endpoint.

![Provider catalog showing all twelve presets and the Custom provider option](docs/screenshots/2.png)

### Connection settings

The connection editor shows which host receives your API key and messages. For a new connection, enter your **API key** and the provider’s exact text model ID under **Default model ID**. You can also set **Temperature** and **Max output tokens**. Click **Save connection** to keep these defaults for rooms that use this connection. The editor masks a saved API key.

![OpenRouter connection form with its HTTPS Base URL, a masked API key, Default model ID, Temperature, and Max output tokens](docs/screenshots/3.png)

### Room setup

Give the room a name and set **Your display name**. The **Model 1** and **Model 2** cards each have their own settings.

- **Display name** identifies the participant in the conversation.
- **API connection** and **Model ID** select where the reply comes from.
- **Role / system instructions** guide that participant's replies.
- **Temperature** and **Max output tokens** can be set for each participant. Blank fields use the defaults shown in the form.

Pip the kitten and Bella the mother cat use the same connection and model in this example. Their names and role instructions give them different parts in the conversation.

![New Room form with a room name, the user's display name, and separate model settings and roles for Pip and Bella](docs/screenshots/4.png)

### Conversation controls

Replies stream one at a time under each participant's display name. **Turns per cycle** sets how many replies to generate before pausing. The range is 1–8, with two by default.

- **Enter** sends your message and starts the cycle. **Shift+Enter** adds a new line. **Post only** saves your message for later.
- **Start** lets the models open the conversation. **Continue** starts another cycle with the current room history. **Stop** ends the cycle and keeps any text received so far.
- **Copy** copies one message. **Retry** requests one replacement for the last model reply. You can edit your own message when it is last or delete the last message.
- **Branch into new room** copies the room settings and the conversation through the selected message into a separate room.

Markdown supports headings, lists, tables, and code blocks with a **Copy code** button. Use the **⋯** menu beside a room to open its settings, rename it, pin or unpin it, or delete it.

![Conversation between Pip and Bella with named replies, copy and branch icons, and the Turns per cycle and Continue controls](docs/screenshots/5.png)

### Room usage

Click the participants’ names in the top-right corner to open **Room settings**, then expand **Room usage**. It shows input, output, and total tokens and reported cost for the room. Expand a participant's row to see their figures. The app marks missing or partial totals when providers report incomplete data. Usage already recorded stays in the room after a retry or message deletion. A branch starts its own usage totals.

![Expanded Room usage showing input, output, and total tokens and USD cost for the room, Pip, and Bella](docs/screenshots/6.png)

## Data and portability

Rooms keeps its working files in `data/` beside `FeinChat Rooms.exe`. The SQLite database at `data/feinchat-rooms.sqlite3` stores the conversation history, connections, settings, and usage. **API keys are stored without encryption.** Keep your `data/` folder private and leave it out of anything you share.

On each model turn, Rooms sends the current conversation history and that participant's instructions over HTTPS to its configured API. Each provider used in the room can receive the shared history on its turn. The provider's retention policy applies to the requests it receives. Rooms shows the configured hosts below the message field.

Close the app before moving or copying its folder. To update, extract the new release into a separate folder and copy your existing `data/` folder beside the new EXE. Keep the previous folder until you verify the update.

## Build from source

FeinChat Rooms uses Electron, React, Vite, and SQLite. On Windows x64, use Node.js 22.13 or newer in the 22.x series, or Node.js 24. From PowerShell in the project root, run the commands below.

```powershell
npm.cmd run setup      # Install project dependencies
npm.cmd run dev        # Build the UI and launch FeinChat Rooms
npm.cmd run check      # Run checks with simulated API responses
npm.cmd run portable   # Build the unpacked Windows x64 release
```

The portable build goes to `release/build-.../win-unpacked/`. Package the entire folder as a `.7z` archive to distribute it.
