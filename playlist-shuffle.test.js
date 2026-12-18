const test = require('node:test');
const assert = require('node:assert/strict');
const { shufflePlaylistTracks } = require('./playlist-shuffle');

test('shuffle returns each playlist track once without changing original order', () => {
  const tracks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const shuffled = shufflePlaylistTracks(tracks, () => 0);

  assert.notDeepEqual(shuffled, tracks);
  assert.deepEqual([...shuffled].sort((left, right) => left.id.localeCompare(right.id)), tracks);
  assert.deepEqual(tracks.map((track) => track.id), ['a', 'b', 'c', 'd']);
});

test('shuffle handles an empty playlist', () => {
  assert.deepEqual(shufflePlaylistTracks([], () => 0), []);
});
