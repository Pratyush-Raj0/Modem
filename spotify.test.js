const test = require('node:test');
const assert = require('node:assert/strict');
const { createSpotifyClient } = require('./spotify');

function makeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

const sampleTrack = {
  id: 'track123',
  type: 'track',
  name: 'Example Song',
  artists: [{ name: 'Example Artist' }],
  album: {
    name: 'Example Album',
    images: [{ url: 'https://images.example.test/cover.jpg' }]
  },
  external_urls: { spotify: 'https://open.spotify.com/track/track123' }
};

test('Spotify search authenticates and normalizes track metadata', async () => {
  const calls = [];
  const client = createSpotifyClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).includes('/api/token')) {
        return makeResponse({ access_token: 'test-token', expires_in: 3600 });
      }
      return makeResponse({ tracks: { items: [sampleTrack] } });
    }
  });

  assert.deepEqual(await client.searchTracks('Example Song'), [{
    id: 'track123',
    title: 'Example Song',
    artist: 'Example Artist',
    album: 'Example Album',
    thumbnail: 'https://images.example.test/cover.jpg',
    spotifyUrl: 'https://open.spotify.com/track/track123'
  }]);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /q=Example\+Song/);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer test-token');
});

test('Spotify autocomplete returns selectable Spotify track URIs', async () => {
  const client = createSpotifyClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    fetchImpl: async (url) => String(url).includes('/api/token')
      ? makeResponse({ access_token: 'test-token', expires_in: 3600 })
      : makeResponse({ tracks: { items: [sampleTrack] } })
  });

  assert.deepEqual(await client.searchSuggestions('Example Song'), [{
    name: 'Example Song — Example Artist',
    value: 'spotify:track:track123'
  }]);
});

test('Spotify search reports missing credentials clearly', async () => {
  const client = createSpotifyClient({ clientId: '', clientSecret: '', fetchImpl: async () => {
    throw new Error('fetch should not be called');
  } });

  await assert.rejects(client.searchTracks('Example Song'), /SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET/);
});

test('Spotify playlist tracks are fetched across pages', async () => {
  const offsets = [];
  const client = createSpotifyClient({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      if (requestUrl.includes('/api/token')) {
        return makeResponse({ access_token: 'test-token', expires_in: 3600 });
      }
      const offset = Number(new URL(requestUrl).searchParams.get('offset'));
      offsets.push(offset);
      const count = offset === 0 ? 50 : 25;
      const items = Array.from({ length: count }, (_, index) => ({
        item: { ...sampleTrack, id: `track-${offset + index}` }
      }));
      return makeResponse({
        items,
        total: 75,
        next: offset === 0 ? 'https://api.spotify.com/v1/playlists/playlist123/items?offset=50' : null
      });
    }
  });

  const tracks = await client.getPlaylistTracks('playlist123');
  assert.equal(tracks.length, 75);
  assert.deepEqual(offsets, [0, 50]);
});
