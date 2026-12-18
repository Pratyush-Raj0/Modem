const SPOTIFY_API = 'https://api.spotify.com/v1';
const SPOTIFY_AUTH = 'https://accounts.spotify.com/api/token';
const SPOTIFY_TIMEOUT_MS = 7000;
const SUGGESTION_CACHE_MS = 30_000;
const MAX_SUGGESTIONS = 8;
const MAX_PLAYLIST_TRACKS = 500;

function normalizeTrack(track, album) {
  if (!track || track.type && track.type !== 'track') return null;
  const artists = (track.artists || []).map((artist) => artist.name).filter(Boolean);
  if (!track.id || !track.name || !artists.length) return null;
  return {
    id: track.id,
    title: track.name,
    artist: artists.join(', '),
    album: track.album?.name || album?.name || '',
    thumbnail: track.album?.images?.[0]?.url || album?.images?.[0]?.url || null,
    spotifyUrl: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`
  };
}

function makeSearchOptions(tracks) {
  return tracks
    .map((track) => track?.title && track?.artist ? track : normalizeTrack(track))
    .filter(Boolean)
    .slice(0, MAX_SUGGESTIONS)
    .map((track) => ({
      name: `${track.title} — ${track.artist}`.slice(0, 100),
      value: `spotify:track:${track.id}`
    }));
}

function createSpotifyClient({
  clientId = process.env.SPOTIFY_CLIENT_ID,
  clientSecret = process.env.SPOTIFY_CLIENT_SECRET,
  fetchImpl = globalThis.fetch
} = {}) {
  let token;
  let tokenExpiresAt = 0;
  let tokenRequest;
  const suggestionsCache = new Map();
  const suggestionRequests = new Map();

  async function getAccessToken() {
    if (!clientId || !clientSecret) {
      throw new Error('Spotify search needs SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in your environment.');
    }
    if (token && tokenExpiresAt > Date.now() + 30_000) return token;
    if (tokenRequest) return tokenRequest;

    tokenRequest = (async () => {
      const response = await fetchImpl(SPOTIFY_AUTH, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({ grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS)
      });
      if (!response.ok) {
        throw new Error(`Spotify authorization failed (${response.status}). Check the Spotify app credentials.`);
      }
      const result = await response.json();
      if (!result.access_token || !Number.isFinite(result.expires_in)) {
        throw new Error('Spotify authorization returned an invalid access token response.');
      }
      token = result.access_token;
      tokenExpiresAt = Date.now() + result.expires_in * 1000;
      return token;
    })().finally(() => {
      tokenRequest = null;
    });
    return tokenRequest;
  }

  async function request(path) {
    const accessToken = await getAccessToken();
    const response = await fetchImpl(`${SPOTIFY_API}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(SPOTIFY_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`Spotify request failed (${response.status}).`);
    }
    return response.json();
  }

  async function searchTracks(query, limit = MAX_SUGGESTIONS) {
    const params = new URLSearchParams({ q: query, type: 'track', limit: String(Math.min(limit, MAX_SUGGESTIONS)) });
    const result = await request(`/search?${params}`);
    return (result.tracks?.items || []).map((track) => normalizeTrack(track)).filter(Boolean);
  }

  async function getTrack(id) {
    return normalizeTrack(await request(`/tracks/${encodeURIComponent(id)}`));
  }

  async function getAlbumTracks(id) {
    const album = await request(`/albums/${encodeURIComponent(id)}`);
    const result = await request(`/albums/${encodeURIComponent(id)}/tracks?limit=50`);
    return (result.items || [])
      .map((track) => normalizeTrack({ ...track, album: { name: album.name, images: album.images } }, album))
      .filter(Boolean);
  }

  async function getPlaylistTracks(id) {
    const tracks = [];
    let offset = 0;
    while (offset < MAX_PLAYLIST_TRACKS) {
      const limit = Math.min(50, MAX_PLAYLIST_TRACKS - offset);
      const result = await request(`/playlists/${encodeURIComponent(id)}/items?limit=${limit}&offset=${offset}`);
      const items = result.items || [];
      tracks.push(...items
        .map((entry) => normalizeTrack(entry.item || entry.track))
        .filter(Boolean));
      offset += items.length;
      if (!items.length || !result.next || tracks.length >= (result.total ?? Infinity)) break;
    }
    return tracks.slice(0, MAX_PLAYLIST_TRACKS);
  }

  async function searchSuggestions(input) {
    const query = String(input || '').trim().replace(/\s+/g, ' ');
    if (query.length < 2 || /^https?:\/\//i.test(query)) return [];
    const key = query.toLocaleLowerCase();
    const cached = suggestionsCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.options;
    if (suggestionRequests.has(key)) return suggestionRequests.get(key);

    const pending = searchTracks(query, MAX_SUGGESTIONS)
      .then((tracks) => {
        const options = makeSearchOptions(tracks);
        suggestionsCache.set(key, { options, expiresAt: Date.now() + SUGGESTION_CACHE_MS });
        if (suggestionsCache.size > 80) suggestionsCache.delete(suggestionsCache.keys().next().value);
        return options;
      })
      .catch((error) => {
        console.warn('Spotify autocomplete search failed:', error.message);
        return [];
      })
      .finally(() => suggestionRequests.delete(key));
    suggestionRequests.set(key, pending);
    return pending;
  }

  return { getAlbumTracks, getPlaylistTracks, getTrack, searchSuggestions, searchTracks };
}

const spotify = createSpotifyClient();

module.exports = {
  createSpotifyClient,
  makeSearchOptions,
  normalizeTrack,
  ...spotify
};
