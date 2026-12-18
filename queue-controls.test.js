const test = require('node:test');
const assert = require('node:assert/strict');
const { clearQueue } = require('./queue-controls');

test('clearing the queue cancels an active Spotify playlist loader', () => {
  const state = {
    songs: [{ title: 'current' }, { title: 'queued' }],
    playlistJobId: 'active-playlist-job',
    playGeneration: 3,
    loopCurrent: true,
    skipCurrent: false,
    playing: true,
    player: { stop: () => {} }
  };

  assert.equal(clearQueue(state), 2);
  assert.deepEqual(state.songs, []);
  assert.equal(state.playlistJobId, null);
});
