import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL('../src/' + file + '.tsx', import.meta.url), 'utf8');
const room = read('MeetingRoom');
const helpers = room.slice(room.indexOf('const groupModes ='), room.indexOf('function MeetingDialog('));
const { groupModes, groupRoomError } = new Function(ts.transpileModule(helpers, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText + 'return {groupModes, groupRoomError};')();

test('RRP-035: all three API modes use the same Indonesian labels during setup and in active rooms', () => {
  assert.deepEqual(groupModes, {
    auto:'Bagi peserta secara otomatis',
    choice:'Peserta memilih ruang sendiri',
    manual:'Bagi peserta secara manual',
  });
  for (const mode of Object.keys(groupModes)) assert.ok(room.includes('{groupModes.' + mode + '}'));
  assert.ok(room.includes('groupModes[breakoutState.mode]'));
  assert.match(read('MeetingControls'), /aria-label="Ruang kelompok"/);
  assert.doesNotMatch(read('App'), /Breakout Room/i);
  assert.doesNotMatch(room, /Assign automatically|Assign manually|Let participants choose room|Create Breakout Rooms/);
});

test('RRP-035: translate standard API errors while retaining other details', () => {
  assert.equal(groupRoomError(new Error('Breakout room tidak ditemukan.')), 'Ruang kelompok tidak ditemukan.');
  assert.equal(groupRoomError(new Error('Jumlah breakout room harus antara 2 hingga 10.')), 'Jumlah ruang kelompok harus antara 2 hingga 10.');
  assert.equal(groupRoomError(new Error('Koneksi terputus.')), 'Koneksi terputus.');
  assert.equal(groupRoomError(null,'Gagal masuk ke ruang kelompok.'), 'Gagal masuk ke ruang kelompok.');
});
