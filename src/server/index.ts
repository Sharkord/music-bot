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
};

let binariesReady = false;
let binariesInitError: Error | null = null;

const publishPlayerState = (ctx: TCleanupContext, channelId: number): void => {
  ctx.push?.toVoiceChannel(channelId, {
    channelId,
    player: getPlayerStateSnapshot(channelId),
  });
};

const cleanupChannel = (ctx: TCleanupContext, channelId: number): void => {
  const state = getExistingState(channelId);

  if (!state) return;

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

  ensureRequiredBinaries(ctx.logger, ctx.signal)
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

const isString = (value: unknown): value is string => typeof value === "string";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isPosition = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0;

// shape checks only: the client always sends the right shape, so a failure here
// is a crafted call and the host's generic "invalid input" answer is enough
const payloadField =
  <K extends string, T>(key: K, isValid: (value: unknown) => value is T) =>
  (payload: unknown): Record<K, T> => {
    const value = (payload as Record<string, unknown> | null)?.[key];

    if (!isValid(value)) throw new Error(`Invalid ${key}`);

    return { [key]: value } as Record<K, T>;
  };

const SKIP_OTHERS_PERMISSION = "skip-others";

// interrupting or dropping your own track is always fine; someone else's
// needs the plugin permission
const assertCanTouchTrack = async (
  ctx: TMusicContext,
  invokerUserId: number,
  ownerUserId: number | null | undefined,
): Promise<void> => {
  if (ownerUserId == null || ownerUserId === invokerUserId) return;

  await ctx.permissions.requiresPermission(
    invokerUserId,
    SKIP_OTHERS_PERMISSION,
  );
};

const updateBinary = async (
  ctx: TMusicContext,
  binary: TBinaryName,
): Promise<void> => {
  await downloadBinary(binary, ctx.logger, ctx.signal);

  ctx.logger.log(`Updated ${binary} to the latest build`);

  // a manual download is also how you recover from a failed bootstrap
  binariesInitError = null;
  binariesReady = await areRequiredBinariesPresent();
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
  options: PlaybackSettings,
  invokerUserId: number,
): Promise<string> => {
  const state = getState(channelId);

  if (state.streamActive) {
    throw new Error("Music is already playing in this channel.");
  }

  if (state.streamStarting) {
    throw new Error("Music is already starting. Please wait.");
  }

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

    state.audioTransport = await router.createPlainTransport({
      listenIp: {
        ip,
        announcedIp: announcedAddress,
      },
      rtcpMux: true,
      comedia: true,
      enableSrtp: false,
    });

    state.audioProducer = await state.audioTransport.produce({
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

    ctx.logger.log("Final source URL:", sourceUrl);

    const result = await spawnMusicStream({
      sourceUrl,
      audioPayloadType: 111,
      audioSsrc,
      rtpHost: ip,
      audioRtpPort: state.audioTransport.tuple.localPort,
      volume: state.volume,
      bitrate: options.bitrate,
      proxy: options.proxy,
      log: ctx.logger.log,
      error: ctx.logger.error,
      debug: ctx.logger.debug,
      onEnd: () => {
        ctx.logger.log("Music ended in channel", channelId);

        const queueHasItems = state.queue.length > 0;
        const shouldStartNext =
          state.endAction === "next" ||
          (state.endAction !== "stop" && queueHasItems);

        state.endAction = "none";
        cleanupChannel(ctx, channelId);

        if (shouldStartNext) {
          playNextInQueue(ctx, channelId, options).catch((err: unknown) =>
            ctx.logger.error("Failed to start the next track", err),
          );
        }
      },
    });

    state.streamHandle = ctx.voice.createStream({
      key: "music",
      channelId,
      title: result.title,
      avatarUrl: "https://i.imgur.com/uVBNUK9.png",
      bannerUrl: result.thumbnailUrl,
      producers: {
        audio: state.audioProducer,
      },
    });

    state.producerCloseHandler = () => cleanupChannel(ctx, channelId);

    state.audioProducer.observer.on("close", state.producerCloseHandler);

    state.ffmpegProcess = result.process;
    state.currentSong = result.title;
    state.currentInvokerUserId = invokerUserId;
    state.currentThumbnailUrl = result.thumbnailUrl ?? null;
    state.playbackStartedAtEpochMs = Date.now();
    state.currentTrackDurationSeconds = result.durationSeconds ?? null;
    state.streamActive = true;
    state.endAction = "none";
    state.streamStarting = false;

    publishPlayerState(ctx, channelId);

    return `Now playing: ${result.title}`;
  } catch (err) {
    state.streamStarting = false;
    cleanupChannel(ctx, channelId);
    throw err;
  }
};

const playNextInQueue = async (
  ctx: TMusicContext,
  channelId: number,
  options: PlaybackSettings,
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
    options,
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

  // JOIN_VOICE_CHANNELS always applies on top; owners narrow this one per role
  ctx.permissions.register([
    { key: "control", name: "Control playback", defaultAccess: "everyone" },
    {
      key: SKIP_OTHERS_PERMISSION,
      name: "Skip or remove other people's tracks",
      description:
        "Stop, skip, jump past or remove a track someone else queued. Everyone can always do this to their own tracks.",
      defaultAccess: "everyone",
    },
  ]);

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
  ] as const);

  const getPlaybackSettings = (): PlaybackSettings => ({
    bitrate: settings.get("bitrate"),
    proxy: settings.get("proxy"),
  });

  ctx.events.on("voice:runtime_closed", ({ channelId }) => {
    const state = getExistingState(channelId);

    if (state) {
      state.endAction = "stop";
    }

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
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    validate: payloadField("query", isString),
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
        getPlaybackSettings(),
        invoker.userId,
      );

      return buildActionResult(ctx, message, channelId);
    },
  });

  ctx.actions.register({
    name: "removeQueueItem",
    description: "Removes one track from the queue",
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    validate: payloadField("position", isPosition),
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to edit the queue.",
      );

      await assertCanTouchTrack(
        ctx,
        invoker.userId,
        getExistingState(channelId)?.queue[payload.position - 1]?.invokerUserId,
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
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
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
          getPlaybackSettings(),
        );

        return buildActionResult(ctx, message, channelId);
      }

      await assertCanTouchTrack(ctx, invoker.userId, state.currentInvokerUserId);

      // the ffmpeg exit handler picks the next track up
      state.endAction = "next";
      cleanupChannel(ctx, channelId);

      return buildActionResult(ctx, "Skipping current track...", channelId);
    },
  });

  ctx.actions.register({
    name: "jumpToQueueItem",
    description: "Plays a queued track right away",
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    validate: payloadField("position", isPosition),
    executes: async (invoker, payload) => {
      await assertStreamingBinariesReady();

      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to control the queue.",
      );
      const state = getState(channelId);

      if (state.streamActive) {
        await assertCanTouchTrack(
          ctx,
          invoker.userId,
          state.currentInvokerUserId,
        );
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
          getPlaybackSettings(),
          selectedItem.invokerUserId,
        );

        return buildActionResult(ctx, message, channelId);
      }

      state.queue.unshift(selectedItem);
      state.endAction = "next";
      cleanupChannel(ctx, channelId);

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
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    validate: payloadField("volume", isFiniteNumber),
    executes: async (invoker, payload) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to change the volume.",
      );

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
    requiresPermission: "control",
    requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
    executes: async (invoker) => {
      const channelId = requireVoiceChannelId(
        invoker.currentVoiceChannelId,
        "You must be in a voice channel to stop music.",
      );
      const state = getExistingState(channelId);

      await assertCanTouchTrack(ctx, invoker.userId, state?.currentInvokerUserId);

      if (state) {
        state.endAction = "stop";
      }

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
      requiresNativePermission: Permission.MANAGE_PLUGINS,
      executes: async () => {
        if (isBinaryDownloading(binary)) {
          return `${binary} is already downloading. Follow it in the plugin logs.`;
        }

        updateBinary(ctx, binary).catch((err: unknown) =>
            ctx.logger.error(`Failed to update ${binary}`, err),
          );

        return `Downloading the latest ${binary}. Follow it in the plugin logs.`;
      },
    });

  registerUpdateCommand("update-ffmpeg", "ffmpeg");
  registerUpdateCommand("update-yt-dlp", "yt-dlp");

  // YouTube breaks extractors often and the nightly build usually has the fix
  // within a day, so keep pulling it rather than waiting for someone to notice
  ctx.tasks.register({
    name: "update-yt-dlp",
    cron: "0 5 * * 0",
    executes: () =>
      updateBinary(ctx, "yt-dlp").catch((err: unknown) =>
        ctx.logger.error("Scheduled yt-dlp update failed", err),
      ),
  });
};

const onUnload = (ctx: UnloadPluginContext) => {
  for (const channelId of getChannelIds()) {
    const state = getExistingState(channelId);

    if (state) {
      state.endAction = "stop";
    }

    cleanupChannel(ctx, channelId);
  }

  clearAllChannelStates();

  ctx.logger.log("Music Bot unloaded");
};

export { onLoad, onUnload };
