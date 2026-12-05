param([Parameter(Mandatory = $true)][string]$Release)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$releasePath = (Resolve-Path -LiteralPath $Release).Path
if (!$releasePath.StartsWith((Join-Path $project 'release') + [IO.Path]::DirectorySeparatorChar,
        [StringComparison]::OrdinalIgnoreCase)) { throw 'Select a build under the project release directory.' }

$buildExe = Join-Path $releasePath 'FeinChat Rooms.exe'
if (Test-Path -LiteralPath (Join-Path $releasePath 'data')) { throw 'Use a clean release without data.' }
$headers = [IO.File]::ReadAllBytes($buildExe)
$nt = [BitConverter]::ToInt32($headers, 60)
if ([BitConverter]::ToUInt16($headers, $nt + 4) -ne 0x8664) { throw 'Expected Windows x64.' }
if ([BitConverter]::ToUInt16($headers, $nt + 92) -ne 2) { throw 'Expected the Windows GUI subsystem.' }
if ((Get-Item -LiteralPath $buildExe).VersionInfo.ProductName -ne 'FeinChat Rooms') { throw 'Incorrect executable metadata.' }

$tmp = Join-Path $project '.cache\tmp'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$env:TEMP = $env:TMP = $tmp
$fixture = Join-Path $tmp ('portable-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture | Out-Null
$first = Join-Path $fixture 'First location'
$relocated = Join-Path $fixture 'Перенесённая копия'
Copy-Item -LiteralPath $releasePath -Destination $first -Recurse

function Launch-And-Close([string]$Directory) {
    $exe = Join-Path $Directory 'FeinChat Rooms.exe'
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $fixture
    $child = [Diagnostics.Process]::Start($start)
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        do {
            $child.Refresh()
            if ($child.HasExited) { throw "FeinChat Rooms quit with $($child.ExitCode)." }
            if ($child.MainWindowTitle -eq 'FeinChat Rooms') { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($child.MainWindowTitle -ne 'FeinChat Rooms') { throw 'FeinChat Rooms window did not appear.' }
        foreach ($name in 'feinchat-rooms.sqlite3', 'chromium', 'session', 'crashes', 'logs', 'tmp') {
            if (!(Test-Path -LiteralPath (Join-Path $Directory "data\$name"))) { throw "Missing data\$name." }
        }
        if (!$child.CloseMainWindow() -or !$child.WaitForExit(10000) -or $child.ExitCode -ne 0) {
            throw 'FeinChat Rooms did not quit cleanly.'
        }
        $deadline = [DateTime]::UtcNow.AddSeconds(5)
        do {
            $remaining = @(Get-Process -Name 'FeinChat Rooms' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
            if (!$remaining.Count) { return }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        throw 'FeinChat Rooms process remained after closing the window.'
    } finally {
        if (!$child.HasExited) { Stop-Process -Id $child.Id -Force }
    }
}

Push-Location -LiteralPath $project
try {
    Launch-And-Close $first
    $seed = @'
const {openStore} = require('./electron/store.cjs');
const assert = require('node:assert/strict');
const db = openStore(process.argv[1]);
assert.equal(db.roomSnapshot().rooms.length, 0);
assert.equal(db.roomSnapshot().providers.length, 0);
db.setTheme('dark');
const connectionId = db.saveProvider({id: null, name: 'Portable fixture', baseUrl: 'https://fixture.example',
  apiKey: 'fixture-key', model: 'fixture/model', temperature: null, maxTokens: null});
const first = {name: 'First', connectionId, model: 'fixture/model', instructions: 'First role', temperature: 0, maxTokens: 1234};
const second = {...first, name: 'Second', model: 'fixture/other-model', instructions: 'Second role'};
const roomId = db.createRoom({title: 'Relocated history', userName: 'Reader', participants: [first, second]});
db.pinRoom(roomId, true);
const completed = db.beginRoomTurn(roomId, {id: 1}, 'fixture.example', 'Earlier portable context');
db.finishRoomTurn({...completed, text: 'Earlier portable answer', usage: {
  inputTokens: 7, outputTokens: 5, totalTokens: 12, cost: 0.004, currency: 'USD',
}}, 'done', null);
const job = db.beginRoomTurn(roomId, {id: 2}, 'fixture.example', 'Portable context');
db.saveRoomProgress(job.messageId, 'Saved partial');
db.close();
'@
    node -e $seed (Join-Path $first 'data\feinchat-rooms.sqlite3')
    if ($LASTEXITCODE -ne 0) { throw 'Could not seed the isolated relocation fixture.' }
    Launch-And-Close $first
    Copy-Item -LiteralPath $first -Destination $relocated -Recurse
    Launch-And-Close $relocated
    $verify = @'
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync(process.argv[1], {readOnly: true});
assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
assert.equal(db.prepare('SELECT title FROM rooms').get().title, 'Relocated history');
assert.equal(db.prepare('SELECT pinned FROM rooms').get().pinned, 1);
assert.deepEqual(db.prepare('SELECT model FROM room_participants ORDER BY id').all().map(row => row.model),
  ['fixture/model', 'fixture/other-model']);
assert.equal(db.prepare('SELECT apiKey FROM providers').get().apiKey, 'fixture-key');
assert.deepEqual(db.prepare('SELECT text, authorId FROM room_messages ORDER BY id').all().map(row => [row.text, row.authorId]), [
  ['Earlier portable context', 0], ['Earlier portable answer', 1], ['Portable context', 0], ['Saved partial', 2],
]);
assert.equal(db.prepare('SELECT totalTokens FROM room_requests WHERE totalTokens IS NOT NULL').get().totalTokens, 12);
assert.equal(db.prepare('SELECT cost FROM room_requests WHERE cost IS NOT NULL').get().cost, 0.004);
const parameters = db.prepare('SELECT temperature, maxTokens FROM room_participants WHERE id = 1').get();
assert.equal(parameters.temperature, 0);
assert.equal(parameters.maxTokens, 1234);
assert.equal(db.prepare('SELECT status FROM room_messages ORDER BY id DESC LIMIT 1').get().status, 'interrupted');
assert.equal(db.prepare('SELECT theme FROM appearance WHERE id = 1').get().theme, 'dark');
db.close();
'@
    node -e $verify (Join-Path $relocated 'data\feinchat-rooms.sqlite3')
    if ($LASTEXITCODE -ne 0) { throw 'Relocated data failed verification.' }
    if (Test-Path -LiteralPath (Join-Path $fixture 'data')) { throw 'FeinChat Rooms used the current working directory.' }
    Write-Output 'Portable x64 GUI, clean first start, relocation with participants, keys, history and usage and process exit passed.'
    Write-Output $fixture
} finally {
    Pop-Location
}
