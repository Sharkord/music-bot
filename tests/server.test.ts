import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type TDeferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

const deferred = <T,>(): TDeferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
};

type TFakeProcess = {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  kill: ReturnType<typeof mock>;
};

const createFakeProcess = (
  options: { withStdout?: boolean } = {},
): TFakeProcess => ({
  stdout:
    options.withStdout === false ? null : new ReadableStream<Uint8Array>(),
  stderr: null,
  // never exits: a real track keeps the process alive until it ends
  exited: new Promise<number>(() => {}),
  kill: mock(() => {}),
});

type TMetadata = {
  title: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
};

type TPlaybackOptions = {
  metadataTimeoutSeconds: number;
  signal: AbortSignal;
};

let metadataImpl: (
  url: string,
  options: TPlaybackOptions,
) => Promise<TMetadata>;
let pipeImpl: (url: string) => Promise<TFakeProcess>;
let ytDlpCalls: string[] = [];
let spawnedCommands: unknown[] = [];

const originalSpawn = Bun.spawn;
const {
  DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
  MAX_YT_DLP_METADATA_TIMEOUT_SECONDS,
  spawnYouTubeAudioPipe: spawnRealYouTubeAudioPipe,
} = await import("../src/server/yt-dlp");

const baseOptions = (sourceUrl: string) => ({
  sourceUrl,
  audioPayloadType: 111,
  audioSsrc: 1234,
  rtpHost: "127.0.0.1",
  audioRtpPort: 4000,
  metadataTimeoutSeconds: DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
  signal: new AbortController().signal,
  log: () => {},
  error: () => {},
  debug: () => {},
});

// ---------------------------------------------------------------------------
// Module mocks: the host SDK and the binaries are unavailable under test
// ---------------------------------------------------------------------------

mock.module("@sharkord/plugin-sdk", () => ({
  Permission: {
    JOIN_VOICE_CHANNELS: "join-voice-channels",
    MANAGE_PLUGINS: "manage-plugins",
  },
  PluginSlot: { TOPBAR_RIGHT: "topbar-right" },
}));

mock.module("../src/server/yt-dlp", () => ({
  DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
  MAX_YT_DLP_METADATA_TIMEOUT_SECONDS,
  isYouTubeUrl: (url: string) =>
    url.includes("youtube.com") ||
    url.includes("youtu.be") ||
    url.startsWith("ytsearch:"),
  spawnYouTubeAudioPipe: async (url: string, options: TPlaybackOptions) => {
    ytDlpCalls.push(`audio:${url}`);

    return { process: await pipeImpl(url), metadata: metadataImpl(url, options) };
  },
  logYtDlpLine: () => {},
}));

mock.module("../src/server/downloads", () => ({
  areRequiredBinariesPresent: async () => true,
  downloadBinary: async () => {},
  ensureRequiredBinaries: async () => {},
  isBinaryDownloading: () => false,
  pathExists: async () => false,
}));

const { spawnMusicStream } = await import("../src/server/ffmpeg");
const { clearAllChannelStates } = await import("../src/server/player-state");
const server = await import("../src/server/index");

beforeEach(() => {
  ytDlpCalls = [];
  spawnedCommands = [];
  clearAllChannelStates();

  (Bun as unknown as { spawn: unknown }).spawn = (options: unknown) => {
    spawnedCommands.push(options);

    return createFakeProcess();
  };
});

afterEach(() => {
  (Bun as unknown as { spawn: unknown }).spawn = originalSpawn;
});

describe("yt-dlp metadata lifecycle", () => {
  test.each([
    ["timeout", "yt-dlp metadata timed out after 1s"],
    ["abort", "cancelled playback"],
  ])("terminates the process and cleans up on %s", async (mode, message) => {
    let metadataPath = "";
    const controller = new AbortController();
    const originalOptions = baseOptions("https://youtu.be/abc");

    (Bun as unknown as { spawn: unknown }).spawn = ({ cmd }: { cmd: string[] }) => {
      metadataPath = cmd[cmd.indexOf("--print-to-file") + 2] ?? "";
      expect(metadataPath).toBeTruthy();

      return originalSpawn({
        cmd: [process.execPath, "-e", "setTimeout(() => {}, 3500)"],
        stdout: "pipe",
        stderr: "pipe",
      });
    };

    const stream = await spawnRealYouTubeAudioPipe(originalOptions.sourceUrl, {
      ...originalOptions,
      signal: controller.signal,
      metadataTimeoutSeconds: 1,
    });

    try {
      if (mode === "abort") controller.abort(new Error(message));

      await expect(stream.metadata).rejects.toThrow(message);
      expect(await stream.process.exited).not.toBe(0);

      const metadataDir = dirname(metadataPath);
      for (let retries = 0; retries < 50 && existsSync(metadataDir); retries++) {
        await Bun.sleep(10);
      }

      expect(existsSync(metadataDir)).toBe(false);
    } finally {
      if (stream.process.exitCode === null && stream.process.signalCode === null) {
        stream.process.kill();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// spawnMusicStream
// ---------------------------------------------------------------------------

describe("spawnMusicStream", () => {
  test("uses one yt-dlp process for metadata and audio", async () => {
    const metadata = deferred<TMetadata>();

    metadataImpl = () => metadata.promise;
    pipeImpl = async () => createFakeProcess();

    const pending = spawnMusicStream(baseOptions("https://youtu.be/abc"));

    expect(ytDlpCalls).toEqual(["audio:https://youtu.be/abc"]);
    expect(spawnedCommands).toEqual([]);

    metadata.resolve({ title: "Track", durationSeconds: 42 });

    const result = await pending;

    expect(result.title).toBe("Track");
    expect(result.durationSeconds).toBe(42);
  });

  test("feeds the audio pipe to ffmpeg", async () => {
    metadataImpl = async () => ({ title: "Track" });
    const pipe = createFakeProcess();

    pipeImpl = async () => pipe;

    await spawnMusicStream(baseOptions("https://youtu.be/abc"));

    const spawnOptions = spawnedCommands[0] as { cmd: string[]; stdin: unknown };

    expect(spawnOptions.cmd).toContain("pipe:0");
    expect(spawnOptions.stdin).toBe(pipe.stdout);
  });

  test("kills the audio pipe when the metadata fails", async () => {
    const metadata = deferred<TMetadata>();
    const pipe = createFakeProcess();

    metadataImpl = () => metadata.promise;
    pipeImpl = async () => pipe;

    const pending = spawnMusicStream(baseOptions("https://youtu.be/abc"));

    metadata.reject(new Error("metadata exploded"));

    await expect(pending).rejects.toThrow("metadata exploded");
    expect(pipe.kill).toHaveBeenCalledWith("SIGTERM");
  });

  test("rejects when the audio pipe has no stdout", async () => {
    const pipe = createFakeProcess({ withStdout: false });

    metadataImpl = async () => ({ title: "Track" });
    pipeImpl = async () => pipe;

    await expect(
      spawnMusicStream(baseOptions("https://youtu.be/abc")),
    ).rejects.toThrow("yt-dlp pipe is not available");
    expect(pipe.kill).toHaveBeenCalledWith("SIGTERM");
  });

  test("sends non-YouTube sources straight to ffmpeg", async () => {
    const result = await spawnMusicStream(
      baseOptions("https://example.com/track.mp3"),
    );

    expect(ytDlpCalls).toEqual([]);
    expect(result.title).toBe("https://example.com/track.mp3");
    expect((spawnedCommands[0] as { cmd: string[] }).cmd).toContain(
      "https://example.com/track.mp3",
    );
  });
});

// ---------------------------------------------------------------------------
// playMusic action
// ---------------------------------------------------------------------------

type TAction = {
  name: string;
  executes: (invoker: unknown, payload: unknown) => Promise<unknown>;
};

type TPush = {
  channelId: number;
  player: { streamActive: boolean; streamStarting: boolean; currentSong: string | null };
};

const createContext = () => {
  const actions = new Map<string, TAction>();
  const pushes: TPush[] = [];
  let metadataTimeoutSeconds = DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS;
  const producer = {
    observer: { on: mock(() => {}), off: mock(() => {}) },
    close: mock(() => {}),
  };

  const ctx = {
    dataPath: "/tmp/opencode/music-bot-test",
    logger: { log: () => {}, error: () => {}, debug: () => {} },
    push: { toAll: (payload: TPush) => pushes.push(payload) },
    voice: {
      getRouter: () => ({
        on: mock(() => {}),
        off: mock(() => {}),
        createPlainTransport: async () => ({
          produce: async () => producer,
          tuple: { localPort: 41234 },
          close: mock(() => {}),
        }),
      }),
      getListenInfo: () => ({ announcedAddress: "127.0.0.1", ip: "127.0.0.1" }),
      createStream: () => ({ remove: mock(() => {}) }),
    },
    settings: {
      register: async () => ({
        get: (key: string) => {
          if (key === "metadata-timeout-seconds") return metadataTimeoutSeconds;

          return key === "bitrate" ? "128k" : "";
        },
      }),
    },
    ui: { enable: () => {} },
    events: { on: () => {} },
    actions: { register: (action: TAction) => actions.set(action.name, action) },
    commands: { register: () => {} },
  };

  return {
    actions,
    ctx,
    pushes,
    setMetadataTimeout: (value: number) => {
      metadataTimeoutSeconds = value;
    },
  };
};

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("playMusic", () => {
  test("a stopped startup cannot replace the next track", async () => {
    const { actions, ctx, pushes } = createContext();
    await server.onLoad(ctx as never);

    const metadata = deferred<TMetadata>();
    const pipe = createFakeProcess();
    let startupSignal: AbortSignal | undefined;
    pipeImpl = async () => pipe;
    metadataImpl = (_url, options) => {
      startupSignal = options.signal;
      return metadata.promise;
    };

    const invoker = { currentVoiceChannelId: 55, userId: 7 };
    const play = actions.get("playMusic")!;
    const pending = play.executes(invoker, { query: "https://youtu.be/abc" });
    await settle();
    await actions.get("stopMusic")!.executes(invoker, undefined);
    expect(startupSignal?.aborted).toBe(true);

    const next = "https://example.com/next.mp3";
    await play.executes(invoker, { query: next });
    metadata.resolve({ title: "Cancelled track" });

    await expect(pending).rejects.toThrow("Music playback was cancelled.");
    expect(pipe.kill).toHaveBeenCalledWith("SIGTERM");
    expect(pushes.at(-1)?.player).toMatchObject({
      currentSong: next,
      streamActive: true,
    });
  });

  test("automatically queued tracks read the latest timeout", async () => {
    const { actions, ctx, setMetadataTimeout } = createContext();
    await server.onLoad(ctx as never);

    const times: number[] = [];
    metadataImpl = async (_url, options) => {
      times.push(options.metadataTimeoutSeconds);
      return { title: "Track" };
    };
    pipeImpl = async () => createFakeProcess();
    const playbackEnded = deferred<number>();
    const spawn = Bun.spawn;
    (Bun as unknown as { spawn: unknown }).spawn = (options: never) => {
      const process = spawn(options) as unknown as TFakeProcess;

      return spawnedCommands.length === 1
        ? { ...process, exited: playbackEnded.promise }
        : process;
    };

    const play = actions.get("playMusic")!;
    const invoker = { currentVoiceChannelId: 55, userId: 7 };
    await play.executes(invoker, { query: "https://youtu.be/one" });
    await play.executes(invoker, { query: "https://youtu.be/two" });

    setMetadataTimeout(45);
    playbackEnded.resolve(0);
    await settle();

    expect(times).toEqual([25, 45]);
  });

  test("announces the starting state before the source resolves", async () => {
    const { actions, ctx, pushes } = createContext();

    await server.onLoad(ctx as never);

    const metadata = deferred<TMetadata>();
    const pipe = deferred<TFakeProcess>();

    metadataImpl = () => metadata.promise;
    pipeImpl = () => pipe.promise;

    const play = actions.get("playMusic");

    if (!play) throw new Error("playMusic was not registered");

    const pending = play.executes(
      { currentVoiceChannelId: 55, userId: 7 },
      { query: "https://youtu.be/abc" },
    );

    await settle();

    const startingPush = pushes.find(
      (push) =>
        push.channelId === 55 &&
        push.player.streamStarting &&
        !push.player.streamActive,
    );

    expect(startingPush).toBeDefined();

    metadata.resolve({ title: "Song", durationSeconds: 100 });
    pipe.resolve(createFakeProcess());

    await expect(pending).resolves.toMatchObject({
      message: "Now playing: Song",
    });

    const lastPush = pushes.at(-1);

    expect(lastPush?.player).toMatchObject({
      streamActive: true,
      streamStarting: false,
      currentSong: "Song",
    });
  });

  test("clears the starting state when the source fails", async () => {
    const { actions, ctx, pushes } = createContext();

    await server.onLoad(ctx as never);

    const metadata = deferred<TMetadata>();
    const pipe = createFakeProcess();

    metadataImpl = () => metadata.promise;
    pipeImpl = async () => pipe;

    const play = actions.get("playMusic");

    if (!play) throw new Error("playMusic was not registered");

    const pending = play.executes(
      { currentVoiceChannelId: 56, userId: 7 },
      { query: "https://youtu.be/abc" },
    );

    await settle();
    metadata.reject(new Error("extract failed"));

    await expect(pending).rejects.toThrow("extract failed");

    const lastPush = pushes.at(-1);

    expect(lastPush?.player).toMatchObject({
      streamActive: false,
      streamStarting: false,
    });
  });
});
