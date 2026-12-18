require('dotenv').config();

const { spawn } = require('node:child_process');

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  GatewayIntentBits,
  Events,
  EmbedBuilder,
  MessageFlags
} = require('discord.js');
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  AudioPlayerStatus,
  NoSubscriberBehavior
} = require('@discordjs/voice');
const youtubeDl = require('youtube-dl-exec');
const ffmpegPath = require('ffmpeg-static');
const YTMusic = require('ytmusic-api');
const sharp = require('sharp');
const { getChatReply } = require('./chatbot');
const { randomUUID } = require('node:crypto');
const { handleModerationCommand } = require('./moderation');
const { filterAntiMessage, handleAntiMessageCommand } = require('./antimessages');
const { logModerationAction, MODERATION_LOG_CHANNEL_ID } = require('./moderation-logs');
const {
  getAlbumTracks,
  getPlaylistTracks,
  getTrack: getSpotifyTrack,
  searchSuggestions: searchSpotifySuggestions,
  searchTracks: searchSpotifyTracks
} = require('./spotify');
const { clearQueue, handleTrackIdle, skipCurrentTrack } = require('./queue-controls');
const { shufflePlaylistTracks } = require('./playlist-shuffle');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const queue = new Map();
const pendingPlaylists = new Map();
const PREFIX = '-';
const MAX_QUEUE_SIZE = 500;
const PLAYLIST_BATCH_SIZE = 10;
const PLAYLIST_CHOICE_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_PLAYLIST_CHOICES = 100;
const BOT_INVITE_URL = 'https://discord.com/oauth2/authorize?client_id=1555583442090070049&permissions=317209141366016&integration_type=0&scope=bot';
const OWNER_SERVER_URL = 'https://discord.gg/f4gdNWwxWV';
const DEFAULT_EMBED_COLOR = 0x5865f2;
const SUCCESS_EMBED_COLOR = 0x57f287;
const WARNING_EMBED_COLOR = 0xed4245;
const VOLUME_STEP = 10;
const AUTOCOMPLETE_RESPONSE_BUDGET_MS = 1700;
const coverColorCache = new Map();
let youtubeMusicClient;

function makeEmbed(title, description, color = DEFAULT_EMBED_COLOR) {
  return new EmbedBuilder().setTitle(title).setDescription(description).setColor(color);
}

function makeTrackEmbed(song, color) {
  const embed = new EmbedBuilder().setTitle(song.title).setColor(color);
  const details = [song.artist, song.audioSource && `Audio source: **${song.audioSource}**`].filter(Boolean);
  if (details.length) embed.setDescription(details.join('\n'));
  if (song.thumbnail) embed.setThumbnail(song.thumbnail);
  return embed;
}

function makePlaybackLogEmbed(song, color, event) {
  const embed = makeEmbed(
    event === 'queued' ? 'PLAYBACK LOG · QUEUED' : 'PLAYBACK LOG · NOW PLAYING',
    [
      song.artist ? `**${song.title}**\n${song.artist}` : `**${song.title}**`,
      song.audioSource && `Audio source: **${song.audioSource}**`
    ].filter(Boolean).join('\n'),
    color
  ).setTimestamp();
  if (song.thumbnail) embed.setThumbnail(song.thumbnail);
  return embed;
}

function volumeControls() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music-volume-down')
      .setLabel('🔉 Volume −')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music-volume-mute')
      .setLabel('🔇 Mute')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('music-volume-up')
      .setLabel('🔊 Volume +')
      .setStyle(ButtonStyle.Secondary)
  );
}

function stopCurrentTrack(state) {
  state.playlistJobId = null;
  state.skipCurrent = state.player.state.status !== AudioPlayerStatus.Idle;
  state.loopCurrent = false;
  state.player.stop();
}

function stopStreamProcesses(state) {
  for (const child of [state.sourceProcess, state.transcoderProcess]) {
    if (child && child.exitCode === null && !child.killed) child.kill();
  }
  state.sourceProcess = null;
  state.transcoderProcess = null;
}

function loopControls(isLooping = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('music-loop-toggle')
      .setLabel(isLooping ? '🔁 Loop: On' : '🔁 Loop: Off')
      .setStyle(isLooping ? ButtonStyle.Success : ButtonStyle.Secondary)
  );
}

function playlistChoiceControls(token) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`spotify-playlist:${token}:shuffle`)
      .setLabel('Shuffle playlist')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`spotify-playlist:${token}:ordered`)
      .setLabel('Play in order')
      .setStyle(ButtonStyle.Secondary)
  );
}

function createPendingPlaylistChoice(userId, voiceChannelId, resolved) {
  const now = Date.now();
  for (const [id, pending] of pendingPlaylists) {
    if (pending.expiresAt <= now) pendingPlaylists.delete(id);
  }
  while (pendingPlaylists.size >= MAX_PENDING_PLAYLIST_CHOICES) {
    pendingPlaylists.delete(pendingPlaylists.keys().next().value);
  }
  const token = randomUUID();
  pendingPlaylists.set(token, {
    userId,
    voiceChannelId,
    resolved,
    expiresAt: now + PLAYLIST_CHOICE_TTL_MS
  });
  return token;
}

function cleanTitle(value) {
  return String(value || 'Untitled track').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function cleanSongTitle(title, artist) {
  let songTitle = cleanTitle(title);
  songTitle = songTitle.replace(/#[\p{L}\p{N}_]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const featuring = songTitle.match(/\s+(?:feat(?:uring)?\.?|ft\.?)\s+(.+?)(?:[\])}]*)?$/i);
  if (featuring) songTitle = songTitle.slice(0, featuring.index);
  if (artist) {
    const artistPrefix = new RegExp(`^${artist.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[-–—:]\\s*`, 'i');
    songTitle = songTitle.replace(artistPrefix, '');
  }
  return songTitle
    .replace(/\s*[\[(](?:official\s+)?(?:music\s+video|audio|video|lyrics?|visuali[sz]er|hd|4k)[^\])]*[\])]/gi, '')
    .replace(/\s*(?:[-|]\s*)?(?:official\s+(?:music\s+)?video|official\s+audio|official\s+lyrics?|music\s+video|lyrics?\s+video)\s*$/i, '')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function getTrackDetails(title, artist) {
  const titleArtist = String(title || '').match(/^(.{1,80}?)\s+[-–—:]\s+(.+)$/);
  const featuring = String(title || '').match(/\s+(?:feat(?:uring)?\.?|ft\.?)\s+(.+?)(?:[\])}]*)?$/i);
  const baseArtist = titleArtist
    ? titleArtist[1].trim()
    : artist;
  const artistName = [
    baseArtist,
    featuring?.[1]?.replace(/[\])}]+$/, '').trim()
  ].filter(Boolean).join(', ');
  return {
    title: cleanSongTitle(title, baseArtist),
    artist: cleanTitle(artistName)
  };
}

function getThumbnail(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function normalizeTrackName(value) {
  return String(value || '')
    .toLocaleLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(?:feat(?:uring)?|ft)\.?\b.*$/i, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

async function addYouTubeMusicArtwork(song) {
  if (song.artworkSearched) return;
  song.artworkSearched = true;

  try {
    if (!youtubeMusicClient) {
      youtubeMusicClient = new YTMusic();
      await youtubeMusicClient.initialize();
    }

    const query = `${song.title} ${song.artist || ''}`.trim();
    const results = await youtubeMusicClient.search(query);
    const musicSongs = results.filter((result) => result.type === 'SONG' && result.videoId && result.thumbnails?.length);
    const targetTitle = normalizeTrackName(song.title);
    const targetArtist = normalizeTrackName(song.artist);
    const exactVideoId = song.url ? new URL(song.url).searchParams.get('v') : null;
    const rankedSongs = musicSongs
      .map((result) => {
        const resultTitle = normalizeTrackName(result.name || result.title);
        const resultArtist = normalizeTrackName(result.artist?.name || result.artist || '');
        const titleMatches = resultTitle === targetTitle
          || (targetTitle.length >= 5 && resultTitle.startsWith(`${targetTitle} `));
        const artistMatches = !targetArtist || resultArtist === targetArtist
          || resultArtist.includes(targetArtist) || targetArtist.includes(resultArtist);
        return {
          result,
          score: (result.videoId === exactVideoId ? 100 : 0)
            + (titleMatches ? 10 : 0)
            + (artistMatches ? 5 : 0)
        };
      })
      .filter(({ score }) => score >= 10)
      .sort((left, right) => right.score - left.score);
    const match = rankedSongs[0]?.result;
    const artwork = match?.thumbnails?.at(-1)?.url;
    if (!artwork) return;

    const highResolutionArtwork = artwork.replace(/=w\d+-h\d+/, '=w544-h544');
    song.thumbnail = getThumbnail(highResolutionArtwork) || song.thumbnail;
  } catch (error) {
    console.warn(`Could not get YouTube Music cover for "${song.title}":`, error.message);
  }
}

async function getCoverColor(thumbnail) {
  if (!thumbnail) return DEFAULT_EMBED_COLOR;
  if (coverColorCache.has(thumbnail)) return coverColorCache.get(thumbnail);

  const colorPromise = (async () => {
    try {
      const response = await fetch(thumbnail, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`thumbnail request returned HTTP ${response.status}`);
      const declaredLength = Number(response.headers.get('content-length'));
      if (declaredLength > 5 * 1024 * 1024) throw new Error('thumbnail exceeds the 5 MB limit');
      const image = Buffer.from(await response.arrayBuffer());
      if (!image.length || image.length > 5 * 1024 * 1024) throw new Error('thumbnail is empty or exceeds the 5 MB limit');
      const [red, green, blue] = await sharp(image)
        .resize(1, 1, { fit: 'cover' })
        .removeAlpha()
        .raw()
        .toBuffer();
      return (red << 16) | (green << 8) | blue;
    } catch (error) {
      console.warn('Could not sample song cover color:', error.message);
      return DEFAULT_EMBED_COLOR;
    }
  })();

  coverColorCache.set(thumbnail, colorPromise);
  if (coverColorCache.size > 128) coverColorCache.delete(coverColorCache.keys().next().value);
  return colorPromise;
}

function getPlaybackChannel(guild, textChannel) {
  if (!textChannel?.isTextBased() || textChannel.guildId !== guild.id || typeof textChannel.send !== 'function') {
    throw new Error('Use a server text channel where the bot can send playback announcements.');
  }
  return textChannel;
}

async function searchYouTube(query) {
  const result = await youtubeDl(`ytsearch1:${query}`, {
    dumpSingleJson: true,
    skipDownload: true,
    noWarnings: true,
    noPlaylist: true
  });
  const video = result.entries?.find((entry) => entry.id && entry.webpage_url);
  if (!video) return null;
  const artist = cleanTitle(video.artist || video.channel || video.uploader || '');
  const track = getTrackDetails(video.track || video.title, artist);
  return {
    ...track,
    url: video.webpage_url,
    thumbnail: getThumbnail(video.thumbnail),
    audioSource: 'YouTube'
  };
}

function getSpotifyResource(query) {
  const uriMatch = query.match(/^spotify:(track|album|playlist):([A-Za-z0-9]+)$/i);
  if (uriMatch) return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  if (!/^https?:\/\//i.test(query)) return null;

  let url;
  try {
    url = new URL(query);
  } catch {
    return null;
  }
  if (!['open.spotify.com', 'www.open.spotify.com'].includes(url.hostname.toLowerCase())) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0]?.startsWith('intl-')) parts.shift();
  if (!['track', 'album', 'playlist'].includes(parts[0]) || !/^[A-Za-z0-9]+$/.test(parts[1] || '')) {
    return null;
  }
  return { type: parts[0], id: parts[1] };
}

async function findYouTubeAudio(track) {
  let match = await searchYouTube(`${track.title} ${track.artist}`.trim());
  if (!match && track.artist) match = await searchYouTube(track.title);
  if (!match) return null;
  return {
    ...track,
    url: match.url,
    thumbnail: getThumbnail(track.thumbnail) || match.thumbnail,
    audioSource: 'YouTube (Spotify match)'
  };
}

async function resolveSpotifyTracks(tracks, source, guildId, allowNoMatches = false) {
  const available = MAX_QUEUE_SIZE - (queue.get(guildId)?.songs.length || 0);
  const tracksToResolve = tracks.slice(0, Math.max(0, available));
  if (!tracksToResolve.length && !allowNoMatches) {
    throw new Error(`The queue is full (maximum ${MAX_QUEUE_SIZE} tracks).`);
  }
  const results = [];
  for (let index = 0; index < tracksToResolve.length; index += 4) {
    const batch = await Promise.all(tracksToResolve.slice(index, index + 4).map(async (track) => {
      try {
        return await findYouTubeAudio(track);
      } catch (error) {
        console.warn(`Could not find YouTube audio for Spotify track "${track.title}":`, error.message);
        return null;
      }
    }));
    results.push(...batch.filter(Boolean));
  }
  if (!results.length && !allowNoMatches) {
    throw new Error('Spotify found the song, but no matching YouTube audio could be found for Discord playback.');
  }
  return { items: results, total: tracksToResolve.length, source };
}

async function resolveSource(query, guildId) {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('Enter a song name or link.');

  const spotifyResource = getSpotifyResource(trimmed);
  if (spotifyResource) {
    if (spotifyResource.type === 'track') {
      const track = await getSpotifyTrack(spotifyResource.id);
      if (!track) throw new Error('That Spotify track could not be found or is unavailable.');
      return resolveSpotifyTracks([track], 'Spotify track', guildId);
    }
    if (spotifyResource.type === 'album') {
      const tracks = await getAlbumTracks(spotifyResource.id);
      if (!tracks.length) throw new Error('That Spotify album has no playable tracks.');
      return resolveSpotifyTracks(tracks, 'Spotify album', guildId);
    }
    const tracks = await getPlaylistTracks(spotifyResource.id);
    if (!tracks.length) throw new Error('That Spotify playlist has no accessible tracks.');
    return resolveSpotifyTracks(tracks, 'Spotify playlist', guildId);
  }

  if (/^https?:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)) {
    const metadata = await youtubeDl(trimmed, {
      dumpSingleJson: true,
      skipDownload: true,
      noWarnings: true
    });
    const entries = metadata.entries?.filter((entry) => entry.id && (entry.webpage_url || entry.url));
    if (entries) {
      return {
        items: entries.map((entry) => {
          const artist = entry.artist || entry.channel || entry.uploader || '';
          return {
            ...getTrackDetails(entry.track || entry.title, artist),
            url: entry.webpage_url || entry.url,
            thumbnail: getThumbnail(entry.thumbnail),
            audioSource: 'YouTube'
          };
        }),
        total: entries.length,
        source: 'YouTube playlist'
      };
    }
    const artist = cleanTitle(metadata.artist || metadata.channel || metadata.uploader || '');
    return {
      items: [{
        ...getTrackDetails(metadata.track || metadata.title, artist),
        url: metadata.webpage_url || trimmed,
        thumbnail: getThumbnail(metadata.thumbnail),
        audioSource: 'YouTube'
      }]
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error('Use a Spotify or YouTube link, or enter a song name.');
  }

  const spotifyTracks = await searchSpotifyTracks(trimmed, 1);
  if (spotifyTracks.length) return resolveSpotifyTracks(spotifyTracks, 'Spotify search', guildId);
  const youtubeTrack = await searchYouTube(trimmed);
  if (!youtubeTrack) throw new Error(`No Spotify or YouTube match was found for "${trimmed}".`);
  youtubeTrack.audioSource = 'YouTube (no Spotify match)';
  return { items: [youtubeTrack], source: 'YouTube fallback' };
}

function getGuildState(guildId) {
  if (!queue.has(guildId)) {
    const player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause }
    });
    player.on(AudioPlayerStatus.Idle, async () => {
      const state = queue.get(guildId);
      if (!state) return;
      stopStreamProcesses(state);
      await handleTrackIdle(state, guildId, playNext);
    });
    player.on('error', (error) => {
      const state = queue.get(guildId);
      const song = state?.songs[0];
      if (song) reportPlaybackFailure(state, song, error);
    });
    queue.set(guildId, {
      songs: [],
      connection: null,
      player,
      textChannel: null,
      playing: false,
      failedSong: null,
      resource: null,
      playlistJobId: null,
      sourceProcess: null,
      transcoderProcess: null,
      playGeneration: 0,
      loopCurrent: false,
      skipCurrent: false,
      volume: 100,
      volumeBeforeMute: 100
    });
  }
  return queue.get(guildId);
}

function reportPlaybackFailure(state, song, error) {
  if (state.songs[0] !== song || state.failedSong === song) return;
  state.failedSong = song;
  stopStreamProcesses(state);
  console.error(`Playback failed for "${song.title}":`, error.message);
  state.textChannel?.send({
    embeds: [makeEmbed('Playback error', `Could not stream "${song.title}". Skipping to the next track.`)]
  }).catch((sendError) => {
    console.error('Could not send playback error announcement:', sendError.message);
  });
  state.player.stop(true);
}

async function ensureVoiceConnection(guildId, voiceChannel, textChannel) {
  const state = getGuildState(guildId);
  state.textChannel = textChannel || state.textChannel;
  if (!state.connection || state.connection.joinConfig.channelId !== voiceChannel.id) {
    state.connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator
    });
  }
  return state;
}

async function playNext(guildId) {
  const state = getGuildState(guildId);
  if (!state.songs.length) {
    state.playing = false;
    return;
  }

  const song = state.songs[0];
  const generation = ++state.playGeneration;
  state.playing = true;
  let process;
  try {
    await addYouTubeMusicArtwork(song);
    if (state.playGeneration !== generation || state.songs[0] !== song) return;
    const source = youtubeDl.exec(song.url, {
      format: 'bestaudio/best',
      output: '-',
      quiet: true,
      noWarnings: true,
      noPlaylist: true,
      noPart: true
    });
    state.sourceProcess = source;
    source.stderr?.on('data', (data) => {
      const message = data.toString().trim();
      if (message) console.warn(`yt-dlp: ${message}`);
    });

    process = spawn(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'warning',
      '-nostdin',
      '-i', 'pipe:0',
      '-vn',
      '-f', 's16le',
      '-ar', '48000',
      '-ac', '2',
      'pipe:1'
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    state.transcoderProcess = process;
    process.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE' && state.playGeneration === generation && state.songs[0] === song) {
        reportPlaybackFailure(state, song, error);
      }
    });
    source.stdout.pipe(process.stdin);
    source.catch((error) => {
      if (state.playGeneration === generation && state.songs[0] === song
        && error.code !== 'EPIPE') {
        stopStreamProcesses(state);
        reportPlaybackFailure(state, song, error);
      }
    });
    process.stderr.on('data', (data) => {
      const message = data.toString().trim();
      if (message) console.warn(`ffmpeg: ${message}`);
    });
    process.on('error', (error) => {
      if (state.playGeneration === generation && state.songs[0] === song
        && error.code !== 'EPIPE') {
        reportPlaybackFailure(state, song, error);
      }
    });
    process.on('close', (code) => {
      if (code !== 0 && state.playGeneration === generation && state.songs[0] === song) {
        reportPlaybackFailure(state, song, new Error(`FFmpeg exited with code ${code}.`));
      }
    });
    state.connection?.subscribe(state.player);
    state.resource = createAudioResource(process.stdout, {
      inputType: StreamType.Raw,
      inlineVolume: true
    });
    state.resource.volume.setVolume(state.volume / 100);
    state.player.play(state.resource);
  } catch (error) {
    stopStreamProcesses(state);
    if (state.playGeneration !== generation || state.songs[0] !== song) return;
    console.error(`Failed to play ${song.url}:`, error.message);
    state.songs.shift();
    if (state.songs.length) await playNext(guildId);
    else state.playing = false;
    return;
  }
  try {
    const color = await getCoverColor(song.thumbnail);
    await state.textChannel?.send({
      embeds: [makePlaybackLogEmbed(song, color, 'now-playing')],
      components: [volumeControls(), loopControls(state.loopCurrent)]
    });
  } catch (error) {
    console.error('Could not send now-playing announcement:', error.message);
  }
}

async function enqueue(guild, voiceChannel, textChannel, resolved) {
  const playbackChannel = getPlaybackChannel(guild, textChannel);
  const state = await ensureVoiceConnection(guild.id, voiceChannel, playbackChannel);
  const available = Math.max(0, MAX_QUEUE_SIZE - state.songs.length);
  const songs = makeQueuedSongs(resolved.items.slice(0, available));
  if (!songs.length) throw new Error(`The queue is full (maximum ${MAX_QUEUE_SIZE} tracks).`);

  await addYouTubeMusicArtwork(songs[0]);
  const color = await getCoverColor(songs[0].thumbnail);
  state.songs.push(...songs);
  if (!state.playing) await playNext(guild.id);
  await playbackChannel.send({
    embeds: [makePlaybackLogEmbed(songs[0], color, 'queued')],
    components: [volumeControls(), loopControls(state.loopCurrent)]
  });
  return { songs, color };
}

function makeQueuedSongs(items) {
  return items.map((item) => ({
    title: cleanTitle(item.title),
    artist: cleanTitle(item.artist || ''),
    url: item.url,
    thumbnail: getThumbnail(item.thumbnail),
    audioSource: item.audioSource || 'YouTube',
    artworkSearched: false
  }));
}

async function appendPlaylistBatch(guild, textChannel, items, jobId) {
  const state = queue.get(guild.id);
  if (!state || state.playlistJobId !== jobId) return 0;
  const available = Math.max(0, MAX_QUEUE_SIZE - state.songs.length);
  if (!available) return 0;

  const resolved = await resolveSpotifyTracks(
    items.slice(0, available),
    'Spotify playlist',
    guild.id,
    true
  );
  if (state.playlistJobId !== jobId) return 0;
  const songs = makeQueuedSongs(resolved.items)
    .slice(0, Math.max(0, MAX_QUEUE_SIZE - state.songs.length));
  if (!songs.length) return 0;

  if (!state.playing && !state.songs.length) await addYouTubeMusicArtwork(songs[0]);
  const color = await getCoverColor(songs[0].thumbnail);
  if (state.playlistJobId !== jobId) return 0;
  state.songs.push(...songs);
  if (!state.playing) await playNext(guild.id);

  return songs.length;
}

async function continueSpotifyPlaylist(guild, textChannel, tracks, jobId) {
  let added = 0;
  let skipped = 0;
  try {
    for (let offset = 0; offset < tracks.length; offset += PLAYLIST_BATCH_SIZE) {
      const state = queue.get(guild.id);
      if (!state || state.playlistJobId !== jobId) return;
      const available = MAX_QUEUE_SIZE - state.songs.length;
      if (available <= 0) break;

      const batch = tracks.slice(offset, offset + Math.min(PLAYLIST_BATCH_SIZE, available));
      const count = await appendPlaylistBatch(guild, textChannel, batch, jobId);
      added += count;
      skipped += batch.length - count;
      if (batch.length < Math.min(PLAYLIST_BATCH_SIZE, available)) break;
    }

    const state = queue.get(guild.id);
    if (state?.playlistJobId === jobId && textChannel) {
      const reachedLimit = state.songs.length >= MAX_QUEUE_SIZE;
      try {
        await textChannel.send({
          embeds: [makeEmbed(
            reachedLimit ? 'Spotify playlist queue limit reached' : 'Spotify playlist loaded',
            `Added **${added}** more track${added === 1 ? '' : 's'}${skipped ? `; **${skipped}** could not be matched or queued` : ''}.${reachedLimit ? ` The queue holds a maximum of **${MAX_QUEUE_SIZE}** tracks.` : ''}`
          )]
        });
      } catch (error) {
        console.error('Could not send playlist completion announcement:', error.message);
      }
    }
  } catch (error) {
    console.error('Spotify playlist background loading failed:', error.message);
    if (textChannel) {
      try {
        await textChannel.send({
          embeds: [makeEmbed(
            'Spotify playlist loading paused',
            `Added **${added}** more track${added === 1 ? '' : 's'} before loading stopped: ${error.message}`,
            WARNING_EMBED_COLOR
          )]
        });
      } catch (sendError) {
        console.error('Could not send playlist loading error:', sendError.message);
      }
    }
  } finally {
    const state = queue.get(guild.id);
    if (state?.playlistJobId === jobId) state.playlistJobId = null;
  }
}

async function handlePlay(query, guild, member, textChannel) {
  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) throw new Error('Join a voice channel first.');
  const resolved = await resolveSource(query, guild.id);
  return enqueue(guild, voiceChannel, textChannel, resolved);
}

async function handleSpotifyPlaylist(query, guild, member, textChannel) {
  const playlist = getSpotifyResource(query.trim());
  if (playlist?.type !== 'playlist') {
    throw new Error('Provide a Spotify playlist link, for example `-spotifyplaylist https://open.spotify.com/playlist/...`.');
  }
  const voiceChannel = member?.voice?.channel;
  if (!voiceChannel) throw new Error('Join a voice channel first.');
  const tracks = await getPlaylistTracks(playlist.id);
  if (!tracks.length) throw new Error('That Spotify playlist has no accessible tracks.');
  const resolved = { items: tracks, total: tracks.length, source: 'Spotify playlist' };
  const token = createPendingPlaylistChoice(member.user.id, voiceChannel.id, resolved);
  return { token, resolved };
}

function makePlaylistChoiceEmbed(resolved) {
  return makeEmbed(
    'Spotify playlist ready',
    `Found **${resolved.items.length}** Spotify track${resolved.items.length === 1 ? '' : 's'}. Choose shuffle or original order. The bot starts with up to **${PLAYLIST_BATCH_SIZE}** tracks and loads the rest while they play. YouTube audio is used for Discord playback.`
  );
}

async function handleSpotifyPlaylistChoice(interaction) {
  const match = interaction.customId.match(/^spotify-playlist:([0-9a-f-]+):(shuffle|ordered)$/i);
  if (!match) return false;
  const [, token, mode] = match;
  const pending = pendingPlaylists.get(token);
  if (!pending || pending.expiresAt <= Date.now()) {
    pendingPlaylists.delete(token);
    await interaction.reply({
      embeds: [makeEmbed('Playlist choice expired', 'Run the Spotify playlist command again to queue it.', WARNING_EMBED_COLOR)],
      flags: MessageFlags.Ephemeral
    });
    return true;
  }
  if (pending.userId !== interaction.user.id) {
    await interaction.reply({
      embeds: [makeEmbed('This playlist choice belongs to another user.', 'Run the Spotify playlist command to create your own playlist choice.', WARNING_EMBED_COLOR)],
      flags: MessageFlags.Ephemeral
    });
    return true;
  }

  const voiceChannel = interaction.member?.voice?.channel;
  if (!voiceChannel || voiceChannel.id !== pending.voiceChannelId) {
    await interaction.reply({
      embeds: [makeEmbed('Join your original voice channel', 'Join the voice channel you were in when you requested this playlist, then choose again.', WARNING_EMBED_COLOR)],
      flags: MessageFlags.Ephemeral
    });
    return true;
  }

  pendingPlaylists.delete(token);
  await interaction.deferUpdate();
  try {
    await interaction.editReply({
      embeds: [makeEmbed(
        'Preparing Spotify playlist',
        `Finding audio for the first ${Math.min(PLAYLIST_BATCH_SIZE, pending.resolved.items.length)} tracks. The rest will load while they play.`
      )],
      components: []
    });
    const resolved = mode === 'shuffle'
      ? { ...pending.resolved, items: shufflePlaylistTracks(pending.resolved.items) }
      : pending.resolved;
    const initialBatch = resolved.items.slice(0, PLAYLIST_BATCH_SIZE);
    const firstBatch = await resolveSpotifyTracks(
      initialBatch,
      'Spotify playlist',
      interaction.guild.id
    );
    const state = getGuildState(interaction.guild.id);
    state.playlistJobId = token;
    const result = await enqueue(interaction.guild, voiceChannel, interaction.channel, firstBatch);
    await interaction.editReply({
      embeds: [makePlayConfirmation(result).setFooter({
        text: `Queued the first ${result.songs.length} tracks. Loading the rest in the background.`
      })],
      components: [volumeControls(), loopControls(getGuildState(interaction.guild.id).loopCurrent)]
    });
    void continueSpotifyPlaylist(
      interaction.guild,
      interaction.channel,
      resolved.items.slice(initialBatch.length),
      token
    );
  } catch (error) {
    const state = queue.get(interaction.guild.id);
    if (state?.playlistJobId === token) state.playlistJobId = null;
    console.error('Spotify playlist selection failed:', error.message);
    await interaction.editReply({
      embeds: [makeEmbed('Spotify playlist error', error.message, WARNING_EMBED_COLOR)],
      components: []
    });
  }
  return true;
}

function makePlayConfirmation(result) {
  return makeTrackEmbed(result.songs[0], result.color);
}

function helpEmbed() {
  return new EmbedBuilder()
    .setColor(DEFAULT_EMBED_COLOR)
    .setTitle('Musictrix')
    .setDescription('Commands use the `-` prefix. Slash commands are listed separately.')
    .addFields(
      {
        name: 'Music',
        value: '`-play <song, Spotify link, or YouTube link>` — Search Spotify first, then play the matching audio in Discord. If Spotify has no match, YouTube is used as a fallback.\n`-spotifyplaylist <Spotify playlist link>` / `-spl <link>` — Choose **Shuffle playlist** or **Play in order**. It starts with 10 matched tracks, then loads more while they play.\n`/play <query>` — Same command, with Spotify suggestions as you type; `/spotifyplaylist <link>` also shows the two playlist-order buttons. Playback announcements identify when YouTube audio is used.',
        inline: false
      },
      {
        name: 'Playback controls',
        value: '`-join` / `/join` — Join your voice channel.\n`-pause` / `/pause` — Pause the current song.\n`-resume` / `/resume` — Continue the paused song.\n`-skip` / `/skip` — Remove the current song and start the next queued song.\n`-queue` / `/queue` — Show queued songs and what is playing.\n`-remove <number or title>` — Remove one queued song; use its number if titles match.\n`-clear` — Clear the entire queue and stop playback, staying connected.\n`-stop` / `/stop` — Stop playback, clear the queue, and disconnect.\n`-leave` / `/leave` — Disconnect from voice.',
        inline: false
      },
      {
        name: 'Chat & information',
        value: '`-<message>` — Ask the chat assistant, for example `-what is in the queue?`.\n`@Musictrix <message>` — Chat by mentioning the bot.\n`-ping` — Show message and gateway latency.\n`-invite` — Get the bot invite link.\n`-server` — Get the bot owner’s server invite.\n`-help` — Show this command guide.',
        inline: false
      },
      {
        name: 'Moderation',
        value: '`-kick` / `-ki <member> [reason]` — Remove a member from the server.\n`-ban` / `-ba <member> [reason]` — Ban a member.\n`-unban` / `-ub <user ID> [reason]` — Unban a user by Discord ID.\n`-timeout` / `-to <member> <duration> [reason]` — Temporarily prevent a member from chatting (1 second–28 days; `s`, `m`, `h`, `d`, `w`).\n`-untimeout` / `-uto <member> [reason]` — Remove a member’s timeout.\n`-purge` / `-pu <1-100>` — Delete up to 100 recent messages.\nEach action requires the matching Discord permission; role hierarchy also applies.',
        inline: false
      },
      {
        name: 'Auto-purge filter',
        value: '`-antimessage add <word or phrase>` / `-am add ...` — Add a term whose matching messages are deleted.\n`-antimessage remove <word or phrase>` / `-am remove ...` — Remove a blocked term.\n`-antimessage list` / `-am list` — Show this server’s blocked terms.\nRequires **Manage Messages**. Matching ignores case and uses whole words or exact phrases.',
        inline: false
      },
      {
        name: 'Slash commands & buttons',
        value: 'Slash commands: `/play`, `/spotifyplaylist`, `/join`, `/pause`, `/resume`, `/skip`, `/queue`, `/stop`, `/leave`, `/help`.\nTrack buttons: **Volume − / Mute / Volume +** adjust volume; **Loop** repeats the current song until toggled off. Skipping or removing the current song disables looping.',
        inline: false
      }
    )
    .setFooter({ text: 'Moderation actions and auto-purge changes are logged in the moderation log channel.' });
}

function getBotContext(guildId) {
  const state = queue.get(guildId);
  const commands = [
    'Text commands: -play <song name, Spotify track/album/playlist link, or YouTube URL>; -spotifyplaylist/-spl <Spotify playlist URL>; -join; -pause; -resume; -skip; -queue; -remove <queue number or song title>; -clear; -stop; -leave; -help; -ping; -invite; -server.',
    '-play searches Spotify first, then finds matching YouTube audio for Discord voice; if Spotify returns no song match, it falls back to YouTube search. -spotifyplaylist (alias -spl) and /spotifyplaylist show Shuffle playlist and Play in order buttons; the first 10 matched tracks start first and the rest load into the queue in batches while they play. The loader stops when the queue is cleared or playback is stopped. Playback announcements identify YouTube audio. Spotify and YouTube track/playlist links are supported. -remove removes a matching queued song; use a queue number if a title is ambiguous. Removing the playing song advances playback. -queue shows queued tracks. -clear immediately removes every queued track and stops the current one while staying connected to voice. -stop clears the queue, stops playback, and disconnects; -leave disconnects from voice. -skip removes the current song and starts the next queued song. Finished songs are removed automatically. -pause and -resume control the current track. -join connects to the caller’s voice channel.',
    '-ping reports message and gateway latency. -invite shares the Musictrix bot invite link. -server shares the bot owner’s server invite. -help displays the command guide.',
    'Slash commands: /play <query>, /spotifyplaylist <playlist>, /join, /pause, /resume, /skip, /queue, /stop, /leave, /help. Slash commands do not include moderation or -remove.',
    'Moderation commands (and equivalent aliases): -kick/-ki <member> [reason], -ban/-ba <member> [reason], -unban/-ub <user ID> [reason], -timeout/-to <member> <duration> [reason], -untimeout/-uto <member> [reason], -purge/-pu <1-100>.',
    'Kick requires Kick Members; ban and unban require Ban Members; timeout and untimeout require Moderate Members; purge requires Manage Messages. For kick, ban, timeout, and untimeout, moderators cannot act on themselves or members at/elevated above their role; the bot must have the needed permission and role hierarchy. Unban takes a Discord user ID. Timeout duration units are s, m, h, d, or w, with a maximum of 28 days. Purge deletes 1 to 100 recent messages.',
    'Auto-purge commands: -antimessage/-am add <word or phrase>, -antimessage/-am remove <word or phrase>, -antimessage/-am list. Manage Messages is required to manage the list. Each server has up to 100 persisted terms; matching is case-insensitive, whole-word for words, and exact-phrase for phrases. Matching messages are automatically deleted if the bot has Manage Messages.',
    `Successful moderation actions, purges, auto-purged messages, and auto-purge list changes are logged in channel ${MODERATION_LOG_CHANNEL_ID}.`,
    'Playback controls include volume-down, mute/unmute, and volume-up buttons on track messages; volume ranges from 0% to 100% in 10% steps.',
    'The Loop button below volume controls toggles repeat for the currently playing song. When enabled, that song restarts at the end; disabling it returns to normal queue progression. Skipping or removing the current song clears loop mode.'
  ];
  const details = [
    'Musictrix is a Discord music bot and chat assistant. Users can chat by mentioning the bot or sending -<message>; chatbot replies are regular text. The bot can explain commands but cannot execute commands on a user’s behalf.',
    'Spotify provides search results and track metadata. Spotify does not provide audio for Discord voice; actual playback uses matching YouTube audio through yt-dlp, and each playback embed labels that source. Direct YouTube links are also supported.',
    `The per-server queue holds at most ${MAX_QUEUE_SIZE} tracks. Playback failures are announced and the bot skips to the next track.`,
    'Music playback and queue announcements work in any server where the bot is installed; playback announcements appear in the text channel where -play or /play was used.',
    ...commands
  ];

  if (!state) {
    details.push('Live playback state: no queue/player state has been created for this server yet.');
    return details.join('\n');
  }

  const current = state.playing ? state.songs[0] : null;
  details.push(`Live playback state: ${state.songs.length} of ${MAX_QUEUE_SIZE} queue slots are in use.`);
  details.push(current
    ? `Currently playing: ${current.title}.`
    : state.songs.length
      ? `Nothing is currently marked as playing; next queued track: ${state.songs[0].title}.`
      : 'Nothing is currently playing and the queue is empty.');
  if (state.songs.length > 1) {
    details.push(`Next in queue: ${state.songs.slice(current ? 1 : 0, 6).map((song) => song.title).join('; ')}.`);
  }
  return details.join('\n');
}

function findQueuedSongIndex(songs, query) {
  const trimmed = query.trim();
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed) - 1;
    if (index < 0 || index >= songs.length) {
      throw new Error(`Choose a queue number from 1 to ${songs.length}.`);
    }
    return index;
  }
  if (!trimmed) throw new Error('Use `-remove <queue number or song title>`.');

  const normalized = trimmed.toLocaleLowerCase();
  const exactMatches = songs
    .map((song, index) => ({ song, index }))
    .filter(({ song }) => song.title.toLocaleLowerCase() === normalized);
  const matches = exactMatches.length
    ? exactMatches
    : songs
      .map((song, index) => ({ song, index }))
      .filter(({ song }) => `${song.title} ${song.artist}`.toLocaleLowerCase().includes(normalized));

  if (!matches.length) throw new Error(`No queued song matches “${trimmed}”.`);
  if (matches.length > 1) {
    throw new Error(`“${trimmed}” matches multiple songs. Use a queue number with \`-remove <number>\`.`);
  }
  return matches[0].index;
}

async function removeQueuedSong(state, query, guildId) {
  if (!state.songs.length) throw new Error('The queue is empty.');
  const index = findQueuedSongIndex(state.songs, query);
  const [song] = state.songs.slice(index, index + 1);

  if (index === 0 && state.playing) {
    await skipCurrentTrack(state, guildId, playNext);
  } else {
    state.songs.splice(index, 1);
    if (index === 0 && state.songs.length && !state.playing) {
      await playNext(guildId);
    }
  }
  return song;
}

async function replyError(channel, error, label) {
  console.error(`${label}:`, error.message);
  await channel.send({
    embeds: [makeEmbed('Playback error', error.message, WARNING_EMBED_COLOR)]
  });
}

function queueEmbed(songs, playing) {
  const visibleSongs = songs.slice(0, 20);
  const description = visibleSongs.map((song, index) => {
    const marker = playing && index === 0 ? '**Now playing** · ' : '';
    const artist = song.artist ? ` — ${song.artist}` : '';
    return `${marker}${index + 1}. ${song.title}${artist}`;
  }).join('\n');
  const embed = makeEmbed('Music queue', description);
  if (songs.length > visibleSongs.length) {
    embed.setFooter({ text: `Showing ${visibleSongs.length} of ${songs.length} tracks` });
  } else {
    embed.setFooter({ text: `${songs.length} track${songs.length === 1 ? '' : 's'}` });
  }
  return embed;
}

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  const content = message.content.trim();
  if (content.startsWith(PREFIX)) {
    const [antiMessageCommand, ...antiMessageArgs] = content.slice(PREFIX.length).trim().split(/\s+/);
    const logAction = (entry) => logModerationAction(client, message.guild, entry);
    if (await handleAntiMessageCommand(message, antiMessageCommand, antiMessageArgs, logAction)) {
      return;
    }
  }
  const logAction = (entry) => logModerationAction(client, message.guild, entry);
  if (await filterAntiMessage(message, logAction)) {
    return;
  }
  if (!content.startsWith(PREFIX) && client.user && message.mentions.has(client.user)) {
    const prompt = content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
    if (!prompt) {
      return message.reply('Mention me with a message or question and I will reply.');
    }
    try {
      await message.channel.sendTyping();
      const reply = await getChatReply(prompt, getBotContext(message.guild.id));
      await message.reply({ content: reply, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error('Chat reply failed:', error.message);
      await message.reply({
        content: `Chat is unavailable: ${error.message}`,
        allowedMentions: { parse: [] }
      });
    }
    return;
  }
  if (!content.startsWith(PREFIX)) return;
  const [command, ...args] = content.slice(PREFIX.length).trim().split(/\s+/);
  const guildId = message.guild.id;

  if (await handleModerationCommand(message, command, args, logAction)) {
    return;
  }
  if (command === 'ping') {
    const gatewayLatency = Math.round(client.ws.ping);
    const messageLatency = Math.max(0, Date.now() - message.createdTimestamp);
    await message.reply(`Pong! Message: ${messageLatency}ms · Gateway: ${gatewayLatency}ms`);
  } else if (command === 'invite') {
    await message.reply({
      embeds: [
        makeEmbed('Invite Musictrix', '[Add Musictrix to your server](<' + BOT_INVITE_URL + '>)', 0x57f287)
          .setURL(BOT_INVITE_URL)
          .setFooter({ text: 'Bring music and chat to your Discord server' })
      ],
      allowedMentions: { parse: [] }
    });
  } else if (command === 'server') {
    await message.reply({ content: `Join the bot owner's server: ${OWNER_SERVER_URL}`, allowedMentions: { parse: [] } });
  } else if (command === 'help') {
    await message.reply({ embeds: [helpEmbed()] });
  } else if (command === 'play') {
    try {
      const result = await handlePlay(args.join(' '), message.guild, message.member, message.channel);
      await message.reply({
        embeds: [makePlayConfirmation(result)],
        components: [volumeControls(), loopControls(getGuildState(guildId).loopCurrent)]
      });
    } catch (error) {
      await replyError(message.channel, error, 'Play command failed');
    }
  } else if (command === 'spotifyplaylist' || command === 'spl') {
    try {
      const { token, resolved } = await handleSpotifyPlaylist(args.join(' '), message.guild, message.member, message.channel);
      await message.reply({
        embeds: [makePlaylistChoiceEmbed(resolved)],
        components: [playlistChoiceControls(token)]
      });
    } catch (error) {
      await replyError(message.channel, error, 'Spotify playlist command failed');
    }
  } else if (command === 'join') {
    const voiceChannel = message.member?.voice?.channel;
    if (!voiceChannel) {
      return message.reply({ embeds: [makeEmbed('Join a voice channel first', 'Then use `-join` again.', WARNING_EMBED_COLOR)] });
    }
    await ensureVoiceConnection(guildId, voiceChannel, message.channel);
    await message.reply({ embeds: [makeEmbed('Connected', `Joined **${voiceChannel.name}**.`, SUCCESS_EMBED_COLOR)] });
  } else if (command === 'pause' || command === 'resume') {
    const player = getGuildState(guildId).player;
    if (command === 'pause') player.pause();
    else player.unpause();
    await message.reply({
      embeds: [makeEmbed(
        command === 'pause' ? 'Playback paused' : 'Playback resumed',
        command === 'pause' ? 'The current track is paused.' : 'The current track is playing again.',
        SUCCESS_EMBED_COLOR
      )]
    });
  } else if (command === 'skip') {
    const state = getGuildState(guildId);
    if (!state.songs.length) {
      return message.reply({ embeds: [makeEmbed('Queue is empty', 'There is no track to skip.', WARNING_EMBED_COLOR)] });
    }
    await skipCurrentTrack(state, guildId, playNext);
    await message.reply({ embeds: [makeEmbed('Track skipped', 'Moving to the next track.', SUCCESS_EMBED_COLOR)] });
  } else if (command === 'remove') {
    try {
      const state = getGuildState(guildId);
      const song = await removeQueuedSong(state, args.join(' '), guildId);
      const color = await getCoverColor(song.thumbnail);
      const embed = makeEmbed('Removed from queue', `**${song.title}** has been removed from the queue.`, color);
      if (song.artist) embed.addFields({ name: 'Artist', value: song.artist });
      if (song.thumbnail) embed.setThumbnail(song.thumbnail);
      await message.reply({
        embeds: [embed]
      });
    } catch (error) {
      await message.reply({ embeds: [makeEmbed('Could not remove song', error.message, WARNING_EMBED_COLOR)] });
    }
  } else if (command === 'queue') {
    const state = getGuildState(guildId);
    if (!state.songs.length) {
      return message.reply({ embeds: [makeEmbed('Queue is empty', 'Add a track with `-play`.', WARNING_EMBED_COLOR)] });
    }
    await message.reply({ embeds: [queueEmbed(state.songs, state.playing)] });
  } else if (command === 'clear') {
    const state = getGuildState(guildId);
    const clearedCount = state.songs.length;
    clearQueue(state);
    await message.reply({
      embeds: [makeEmbed(
        'Queue cleared',
        `Cleared **${clearedCount}** queued song${clearedCount === 1 ? '' : 's'} and stopped playback. Still connected to voice.`,
        SUCCESS_EMBED_COLOR
      )]
    });
  } else if (command === 'stop' || command === 'leave') {
    const state = getGuildState(guildId);
    if (command === 'stop') state.songs = [];
    stopCurrentTrack(state);
    state.playing = false;
    if (state.connection) {
      state.connection.destroy();
      state.connection = null;
    }
    await message.reply({
      embeds: [makeEmbed(
        command === 'stop' ? 'Playback stopped' : 'Disconnected',
        command === 'stop' ? 'Playback stopped and the queue was cleared.' : 'Left the voice channel.',
        SUCCESS_EMBED_COLOR
      )]
    });
  } else {
    const prompt = content.slice(PREFIX.length).trim();
    if (!prompt) {
      return message.reply('Add a message after `-` and I will reply.');
    }
    try {
      await message.channel.sendTyping();
      const reply = await getChatReply(prompt, getBotContext(guildId));
      await message.reply({ content: reply, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error('Chat reply failed:', error.message);
      await message.reply({
        content: `Chat is unavailable: ${error.message}`,
        allowedMentions: { parse: [] }
      });
    }
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.guild) return;
  const { commandName } = interaction;
  const guildId = interaction.guild.id;

  if (interaction.isAutocomplete()) {
    if (commandName !== 'play') return;
    let timeoutId;
    try {
      const suggestions = await Promise.race([
        searchSpotifySuggestions(interaction.options.getFocused()),
        new Promise((resolve) => {
          timeoutId = setTimeout(() => resolve([]), AUTOCOMPLETE_RESPONSE_BUDGET_MS);
        })
      ]);
      await interaction.respond(suggestions);
    } catch (error) {
      if (error.code === 10062 || error.code === 10015) {
        console.debug('Autocomplete interaction expired before Discord accepted its response.');
      } else {
        console.warn('Could not respond to /play suggestions:', error.message);
      }
    } finally {
      clearTimeout(timeoutId);
    }
    return;
  }

  if (interaction.isButton()) {
    if (interaction.customId.startsWith('spotify-playlist:')) {
      await handleSpotifyPlaylistChoice(interaction);
      return;
    }
    if (interaction.customId === 'music-loop-toggle') {
      const state = queue.get(guildId);
      if (!state?.playing || !state.songs.length) {
        await interaction.reply({
          embeds: [makeEmbed('No active song', 'Start a song before toggling loop.', WARNING_EMBED_COLOR)],
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      state.loopCurrent = !state.loopCurrent;
      await interaction.update({
        components: [volumeControls(), loopControls(state.loopCurrent)]
      });
      await interaction.followUp({
        embeds: [makeEmbed(
          state.loopCurrent ? 'Song loop enabled' : 'Song loop disabled',
          state.loopCurrent
            ? `**${state.songs[0].title}** will replay when it ends.`
            : `**${state.songs[0].title}** will advance to the next queued song when it ends.`,
          SUCCESS_EMBED_COLOR
        )],
        flags: MessageFlags.Ephemeral
      });
      return;
    }
    if (!['music-volume-down', 'music-volume-mute', 'music-volume-up'].includes(interaction.customId)) return;
    const state = queue.get(guildId);
    if (!state?.playing || !state.resource?.volume) {
      await interaction.reply({
        embeds: [makeEmbed('No active song', 'Start a song before adjusting its volume.', WARNING_EMBED_COLOR)],
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (interaction.customId === 'music-volume-mute') {
      if (state.volume > 0) {
        state.volumeBeforeMute = state.volume;
        state.volume = 0;
      } else {
        state.volume = state.volumeBeforeMute || 100;
      }
    } else {
      const adjustment = interaction.customId === 'music-volume-up' ? VOLUME_STEP : -VOLUME_STEP;
      state.volume = Math.max(0, Math.min(100, state.volume + adjustment));
      if (state.volume > 0) state.volumeBeforeMute = state.volume;
    }
    state.resource.volume.setVolume(state.volume / 100);
    await interaction.reply({
      embeds: [makeEmbed(
        state.volume === 0 ? 'Playback muted' : 'Volume updated',
        state.volume === 0 ? 'Click **Mute** again to restore the previous volume.' : `Playback volume: **${state.volume}%**.`
      )],
      flags: MessageFlags.Ephemeral
    });
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  if (commandName === 'help') {
    await interaction.reply({ embeds: [helpEmbed()], flags: MessageFlags.Ephemeral });
  } else if (commandName === 'play') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const result = await handlePlay(
        interaction.options.getString('query'),
        interaction.guild,
        interaction.member,
        interaction.channel
      );
      await interaction.editReply({
        embeds: [makePlayConfirmation(result)],
        components: [volumeControls(), loopControls(getGuildState(guildId).loopCurrent)]
      });
    } catch (error) {
      console.error('Slash play command failed:', error.message);
      await interaction.editReply({
        embeds: [makeEmbed('Playback error', error.message, WARNING_EMBED_COLOR)]
      });
    }
  } else if (commandName === 'spotifyplaylist') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const { token, resolved } = await handleSpotifyPlaylist(
        interaction.options.getString('playlist'),
        interaction.guild,
        interaction.member,
        interaction.channel
      );
      await interaction.editReply({
        embeds: [makePlaylistChoiceEmbed(resolved)],
        components: [playlistChoiceControls(token)]
      });
    } catch (error) {
      console.error('Spotify playlist command failed:', error.message);
      await interaction.editReply({
        embeds: [makeEmbed('Spotify playlist error', error.message, WARNING_EMBED_COLOR)]
      });
    }
  } else if (commandName === 'join') {
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      return interaction.reply({
        embeds: [makeEmbed('Join a voice channel first', 'Then use `/join` again.', WARNING_EMBED_COLOR)],
        flags: MessageFlags.Ephemeral
      });
    }
    await ensureVoiceConnection(guildId, voiceChannel, interaction.channel);
    await interaction.reply({
      embeds: [makeEmbed('Connected', `Joined **${voiceChannel.name}**.`, SUCCESS_EMBED_COLOR)],
      flags: MessageFlags.Ephemeral
    });
  } else if (commandName === 'pause' || commandName === 'resume') {
    const player = getGuildState(guildId).player;
    if (commandName === 'pause') player.pause();
    else player.unpause();
    await interaction.reply({
      embeds: [makeEmbed(
        commandName === 'pause' ? 'Playback paused' : 'Playback resumed',
        commandName === 'pause' ? 'The current track is paused.' : 'The current track is playing again.',
        SUCCESS_EMBED_COLOR
      )],
      flags: MessageFlags.Ephemeral
    });
  } else if (commandName === 'skip') {
    const state = getGuildState(guildId);
    if (!state.songs.length) {
      return interaction.reply({
        embeds: [makeEmbed('Queue is empty', 'There is no track to skip.', WARNING_EMBED_COLOR)],
        flags: MessageFlags.Ephemeral
      });
    }
    await skipCurrentTrack(state, guildId, playNext);
    await interaction.reply({
      embeds: [makeEmbed('Track skipped', 'Moving to the next track.', SUCCESS_EMBED_COLOR)],
      flags: MessageFlags.Ephemeral
    });
  } else if (commandName === 'queue') {
    const state = getGuildState(guildId);
    if (!state.songs.length) {
      return interaction.reply({
        embeds: [makeEmbed('Queue is empty', 'Add a track with `/play`.', WARNING_EMBED_COLOR)],
        flags: MessageFlags.Ephemeral
      });
    }
    await interaction.reply({ embeds: [queueEmbed(state.songs, state.playing)] });
  } else if (commandName === 'stop' || commandName === 'leave') {
    const state = getGuildState(guildId);
    if (commandName === 'stop') state.songs = [];
    stopCurrentTrack(state);
    state.playing = false;
    if (state.connection) {
      state.connection.destroy();
      state.connection = null;
    }
    await interaction.reply({
      embeds: [makeEmbed(
        commandName === 'stop' ? 'Playback stopped' : 'Disconnected',
        commandName === 'stop' ? 'Playback stopped and the queue was cleared.' : 'Left the voice channel.',
        SUCCESS_EMBED_COLOR
      )]
    });
  }
});

const token = process.env.DISCORD_TOKEN;
if (!token) {
  console.error('Missing DISCORD_TOKEN in .env. Copy .env.example to .env and add your bot token.');
  process.exit(1);
}

client.login(token);
