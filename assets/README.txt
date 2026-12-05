FeinChat Rooms 0.1.0 for Windows 11 x64

1. Extract the entire .7z archive into a writable folder.
2. Open that folder and run FeinChat Rooms.exe. The runtime is included.
3. Click New Room and Add connection. Enter your API key and your provider's
   exact text model ID, then save the connection. Generating replies requires
   internet access and an API account.
4. Name the room, set your display name, and choose a connection and model for
   each participant. Add role instructions as needed, then select Create room.

Enter sends a message and starts the cycle. Shift+Enter adds a line break.
Post only saves your message for later. Start and Continue run the number of
replies set under Turns per cycle. Stop ends the cycle and keeps received text.

Branch into new room copies the conversation through the selected message.
Open Room settings and expand Room usage to see reported tokens and cost.

Rooms stores history, settings, and API keys in the data folder beside the EXE.
Keys are stored without encryption. Keep data private and share the clean .7z
archive. On each model turn, its configured provider receives the shared room
history and that participant's instructions over HTTPS.

Close the app before moving or copying its folder. To update, extract the new
archive into a separate folder and copy your existing data folder beside the
new EXE. Keep the previous folder until you verify the update.

See LICENSE for the application license and the accompanying files for
third-party notices.
