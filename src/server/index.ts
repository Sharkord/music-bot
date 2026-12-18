import {
  Permission,
  PluginSlot,
  type PluginContext,
  type UnloadPluginContext,
} from "@sharkord/plugin-sdk";
import type { PlayerActionResponse, TSharkord } from "../contract";
import {
  areRequiredBinariesPresent,
  downloadBinary,
  ensureRequiredBinaries,
  isBinaryDownloading,
  type TBinaryName,
} from "./downloads";
import { killMusicStream, spawnMusicStream } from "./ffmpeg";
import { setDataDir } from "./paths";
import {
  DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
  MAX_YT_DLP_METADATA_TIMEOUT_SECONDS,
} from "./yt-dlp";
import {
  clearAllChannelStates,
  enqueueSource,
  formatSourceLabel,
  getChannelIds,
  getExistingState,
  getPlayerStateSnapshot,
  getState,
  removeQueueItem,
  takeNextFromQueue,
} from "./player-state";

type TMusicContext = PluginContext<TSharkord>;

type TCleanupContext = Pick<TMusicContext, "logger"> &
  Partial<Pick<TMusicContext, "push">>;

type PlaybackSettings = {
  bitrate: string;
  proxy?: string;
  metadataTimeoutSeconds: number;
};

let binariesReady = false;
let binariesInitError: Error | null = null;

const publishPlayerState = (ctx: TCleanupContext, channelId: number): void => {
  ctx.push?.toAll({ channelId, player: getPlayerStateSnapshot(channelId) });
};

const cleanupChannel = (ctx: TCleanupContext, channelId: number): void => {
  const state = getExistingState(channelId);

  if (!state) return;

  const playback = state.playback;
  state.playback = null;
  playback?.abort(new Error("Music playback was cancelled."));

  killMusicStream(state.ffmpegProcess);
  state.ffmpegProcess = null;

  if (state.producerCloseHandler && state.audioProducer) {
    state.audioProducer.observer.off("close", state.producerCloseHandler);
  }

  if (state.routerCloseHandler && state.router) {
    state.router.off("@close", state.routerCloseHandler);
  }

  try {
    state.streamHandle?.remove();
  } catch {}

  try {
    state.audioProducer?.close();
  } catch {}

  try {
    state.audioTransport?.close();
  } catch {}

  state.streamHandle = null;
  state.audioProducer = null;
  state.audioTransport = null;
  state.router = null;
  state.routerCloseHandler = null;
  state.producerCloseHandler = null;
  state.streamActive = false;
  state.streamStarting = false;
  state.currentSong = null;
  state.currentInvokerUserId = null;
  state.currentThumbnailUrl = null;
  state.playbackStartedAtEpochMs = null;
  state.currentTrackDurationSeconds = null;

  publishPlayerState(ctx, channelId);
};

const startBinaryBootstrap = (ctx: TMusicContext): void => {
  binariesReady = false;
  binariesInitError = null;

  ensureRequiredBinaries(ctx.logger)
    .then(() => {
      binariesReady = true;
      ctx.logger.log("Required music binaries are ready");
    })
    .catch((err: unknown) => {
      binariesInitError = err instanceof Error ? err : new Error(String(err));
      ctx.logger.error("Failed to prepare required music binaries", err);
    });
};

const assertStreamingBinariesReady = async (): Promise<void> => {
  if (binariesInitError) {
    throw new Error(
      `Failed to prepare required binaries: ${binariesInitError.message}`,
    );
  }

  if (binariesReady || (await areRequiredBinariesPresent())) {
    binariesReady = true;
    return;
  }

  throw new Error(
    "Required music binaries are still downloading. Try again in a moment.",
  );
};

const requireVoiceChannelId = (
  channelId: number | null | undefined,
  errorMessage: string,
): number => {
  if (!channelId) {
    throw new Error(errorMessage);
  }

  return channelId;
};

const normalizePlayableSource = (query: string): string => {
  const trimmedQuery = query.trim();

  if (!trimmedQuery) {
    throw new Error("You must provide a search query or URL.");
  }

  if (!/^https?:\/\//.test(trimmedQuery)) {
    return `ytsearch:${trimmedQuery}`;
  }

  return trimmedQuery;
};

const buildActionResult = (
  ctx: TMusicContext,
  message: string,
  channelId: number,
): PlayerActionResponse => {
  publishPlayerState(ctx, channelId);

  return { message, player: getPlayerStateSnapshot(channelId) };
};

const startMusicStream = async (
  ctx: TMusicContext,
  channelId: number,
  sourceUrl: string,
  getPlaybackSettings: () => PlaybackSettings,
  invokerUserId: number,
): Promise<string> => {
  const state = getState(channelId);

  if (state.streamActive) {
    throw new Error("Music is already playing in this channel.");
  }

  if (state.streamStarting) {
    throw new Error("Music is already starting. Please wait.");
  }

  const playback = new AbortController();
  const { signal } = playback;
  state.playback = playback;
  state.streamStarting = true;
  // let everyone in the channel see the wait; resolving the source takes seconds
  publishPlayerState(ctx, channelId);

  try {
    const router = ctx.voice.getRouter(channelId);
    const { announcedAddress, ip } = ctx.voice.getListenInfo();

    state.router = router;

    state.routerCloseHandler = () => {
      ctx.logger.log("Router closed, cleaning up channel", channelId);
      cleanupChannel(ctx, channelId);
    };

    router.on("@close", state.routerCloseHandler);

    const audioSsrc = Math.floor(Math.random() * 1e9);

    const audioTransport = await router.createPlainTransport({
      listenIp: {
        ip,
        announcedIp: announcedAddress,
      },
      rtcpMux: true,
      comedia: true,
      enableSrtp: false,
    });

    if (signal.aborted) {
      audioTransport.close();
      signal.throwIfAborted();
    }

    state.audioTransport = audioTransport;
    const audioProducer = await audioTransport.produce({
      kind: "audio",
      rtpParameters: {
        codecs: [
          {
            mimeType: "audio/opus",
            payloadType: 111,
            clockRate: 48000,
            channels: 2,
            parameters: {},
            rtcpFeedback: [],
          },
        ],
        encodings: [{ ssrc: audioSsrc }],
      },
    });

    if (signal.aborted) {
      audioProducer.close();
      signal.throwIfAborted();
    }

    state.audioProducer = audioProducer;
    ctx.logger.log("Final source URL:", sourceUrl);

    const settings = getPlaybackSettings();
    const result = await spawnMusicStream({
      sourceUrl,
      audioPayloadType: 111,
      audioSsrc,
      rtpHost: ip,
      audioRtpPort: audioTransport.tuple.localPort,
      volume: state.volume,
      ...settings,
      signal,
      log: ctx.logger.log,
      error: ctx.logger.error,
      debug: ctx.logger.debug,
      onEnd: () => {
        if (state.playback !== playback) return;

        ctx.logger.log("Music ended in channel", channelId);
        cleanupChannel(ctx, channelId);

        if (state.queue.length > 0) {
          playNextInQueue(ctx, channelId, getPlaybackSettings).catch(
            (error: unknown) =>
              ctx.logger.error("Failed to start the next track", error),
          );
        }
      },
    });

    if (signal.aborted) {
      killMusicStream(result.process);
      signal.throwIfAborted();
    }

    state.ffmpegProcess = result.process;
    state.streamHandle = ctx.voice.createStream({
      key: "music",
      channelId,
      title: result.title,
      avatarUrl: "https://i.imgur.com/uVBNUK9.png",
      bannerUrl: result.thumbnailUrl,
      producers: {
        audio: audioProducer,
      },
    });

    state.producerCloseHandler = () => cleanupChannel(ctx, channelId);

    audioProducer.observer.on("close", state.producerCloseHandler);

    state.currentSong = result.title;
    state.currentInvokerUserId = invokerUserId;
    state.currentThumbnailUrl = result.thumbnailUrl ?? null;
    state.playbackStartedAtEpochMs = Date.now();
    state.currentTrackDurationSeconds = result.durationSeconds ?? null;
    state.streamActive = true;
    state.streamStarting = false;

    publishPlayerState(ctx, channelId);

    return `Now playing: ${result.title}`;
  } catch (error) {
    if (state.playback === playback) cleanupChannel(ctx, channelId);
    throw error;
  }
};

const playNextInQueue = async (
  ctx: TMusicContext,
  channelId: number,
  getPlaybackSettings: () => PlaybackSettings,
): Promise<string> => {
  const nextItem = takeNextFromQueue(channelId);

  if (!nextItem) {
    publishPlayerState(ctx, channelId);

    return "Queue is empty.";
  }

  return startMusicStream(
    ctx,
    channelId,
    nextItem.sourceUrl,
    getPlaybackSettings,
    nextItem.invokerUserId,
  );
};

const onLoad = async (ctx: TMusicContext) => {
  setDataDir(ctx.dataPath);
  startBinaryBootstrap(ctx);

  ctx.logger.log("Music Bot loaded");

  // the panel is only useful to someone who can be in a voice channel; owners
  // narrow this further per role in the plugin's permissions
  ctx.ui.enable({ [PluginSlot.TOPBAR_RIGHT]: Permission.JOIN_VOICE_CHANNELS });

  const settings = await ctx.settings.register([
    {
      key: "bitrate",
      name: "Bitrate",
      description: "The bitrate for the music stream",
      type: "string",
      defaultValue: "128k",
    },
    {
      key: "proxy",
      name: "Proxy URL",
      description:
        "Optional proxy URL for YouTube requests (e.g. http://localhost:8080)",
      type: "string",
      defaultValue: "",
    },
    {
      key: "metadata-timeout-seconds",
      name: "YouTube metadata timeout",
      description: `Seconds to wait for YouTube metadata, from 1 to ${MAX_YT_DLP_METADATA_TIMEOUT_SECONDS}.`,
      type: "number",
      defaultValue: DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
    },
  ] as const);

  const getPlaybackSettings = (): PlaybackSettings => ({
    bitrate: settings.get("bitrate"),
    proxy: settings.get("proxy"),
    metadataTimeoutSeconds: settings.get("metadata-timeout-seconds"),
  });

  ctx.events.on("voice:runtime_closed", ({ channelId }) => {
    cleanupChannel(ctx, channelId);
  });

  ctx.actions.register({
    name: "getPlayerState",
    description: "Reads what is playing in the caller's voice channel",
    executes: async (invoker) =>
      getPlayerStateSnapshot(invoker.currentVoiceChannelId),
  });

  ctx.actions.register({
    name: "playMusic",
    description: "Plays a track, or queues it when something is already on",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to play music.",
      );
      const sourceUrl = normalizePlayableSource(payload.query);
      const state = getState(channelId);

      if (state.streamActive || state.streamStarting) {
        const position = enqueueSource(channelId, sourceUrl, invoker.userId);

        return buildActionResult(
          ctx,
          `Added to queue (#${position}): ${formatSourceLabel(sourceUrl)}`,
          channelId,
        );
      }

      const message = await startMusicStream(
        ctx,
        channelId,
        sourceUrl,
        getPlaybackSettings,
        invoker.userId,
      );

      return buildActionResult(ctx, message, channelId);
    },
  });

  ctx.actions.register({
    name: "removeQueueItem",
    description: "Removes one track from the queue",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to edit the queue.",
      );
      const removedItem = removeQueueItem(channelId, payload.position);

      if (!removedItem) {
        throw new Error("Queue item not found.");
      }

      return buildActionResult(
        ctx,
        `Removed from queue: ${formatSourceLabel(removedItem.sourceUrl)}`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "nextMusic",
    description: "Skips to the next queued track",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to skip music.",
      );
      const state = getState(channelId);

      if (state.streamStarting) {
        throw new Error("Music is still starting. Try again in a moment.");
      }

      if (!state.streamActive) {
        const message = await playNextInQueue(
          ctx,
          channelId,
          getPlaybackSettings,
        );

        return buildActionResult(ctx, message, channelId);
      }

      killMusicStream(state.ffmpegProcess);

      return buildActionResult(ctx, "Skipping current track...", channelId);
    },
  });

  ctx.actions.register({
    name: "jumpToQueueItem",
    description: "Plays a queued track right away",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to control the queue.",
      );
      const state = getState(channelId);

      if (state.streamStarting) {
        throw new Error("Music is still starting. Try again in a moment.");
      }

      const selectedItem = removeQueueItem(channelId, payload.position);

      if (!selectedItem) {
        throw new Error("Queue item not found.");
      }

      if (!state.streamActive) {
        const message = await startMusicStream(
          ctx,
          channelId,
          selectedItem.sourceUrl,
          getPlaybackSettings,
          selectedItem.invokerUserId,
        );

        return buildActionResult(ctx, message, channelId);
      }

      state.queue.unshift(selectedItem);
      killMusicStream(state.ffmpegProcess);

      return buildActionResult(
        ctx,
        `Jumping to: ${formatSourceLabel(selectedItem.sourceUrl)}`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "setVolume",
    description: "Sets the channel's master volume, used by the next track",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to change the volume.",
      );

      if (!Number.isFinite(payload.volume)) {
        throw new Error("Volume must be a number between 0 and 100.");
      }

      const volume = Math.min(100, Math.max(0, Math.round(payload.volume)));

      getState(channelId).volume = volume;

      // ffmpeg bakes the volume filter in at spawn time, so the track already
      // playing keeps the level it started with
      return buildActionResult(
        ctx,
        `Volume set to ${volume}%. It applies from the next track.`,
        channelId,
      );
    },
  });

  ctx.actions.register({
    name: "stopMusic",
    description: "Stops playback and clears the channel's playback state",
    requires: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to stop music.",
      );
      // unconditional, so a half started stream is recoverable too
      cleanupChannel(ctx, channelId);

      return buildActionResult(ctx, "Stopped music.", channelId);
    },
  });

  const registerUpdateCommand = (
    name: "update-ffmpeg" | "update-yt-dlp",
    binary: TBinaryName,
  ) =>
    ctx.commands.register({
      name,
      description: `Downloads the latest ${binary} build`,
      requires: Permission.MANAGE_PLUGINS,
      executes: async () => {
        if (isBinaryDownloading(binary)) {
          return `${binary} is already downloading. Follow it in the plugin logs.`;
        }

        downloadBinary(binary, ctx.logger)
          .then(async () => {
            ctx.logger.log(`Updated ${binary} to the latest build`);

            // a manual download is also how you recover from a failed bootstrap
            binariesInitError = null;
            binariesReady = await areRequiredBinariesPresent();
          })
          .catch((err: unknown) =>
            ctx.logger.error(`Failed to update ${binary}`, err),
          );

        return `Downloading the latest ${binary}. Follow it in the plugin logs.`;
      },
    });

  registerUpdateCommand("update-ffmpeg", "ffmpeg");
  registerUpdateCommand("update-yt-dlp", "yt-dlp");
};

const onUnload = (ctx: UnloadPluginContext) => {
  for (const channelId of getChannelIds()) {
    cleanupChannel(ctx, channelId);
  }

  clearAllChannelStates();

  ctx.logger.log("Music Bot unloaded");
};

export { onLoad, onUnload };
