import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathExists } from "./downloads";
import { getCookiesPath, getYtDlpBinaryPath } from "./paths";
import { terminateProcess } from "./process";

type TYtDlpMetadataResult = {
  title: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
};

type TYtDlpOptions = {
  log: (...messages: unknown[]) => void;
  debug: (...messages: unknown[]) => void;
  error: (...messages: unknown[]) => void;
  proxy?: string;
  metadataTimeoutSeconds: number;
  signal: AbortSignal;
};

const DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS = 25;
const MAX_YT_DLP_METADATA_TIMEOUT_SECONDS = 120;
const YT_DLP_HEARTBEAT_MS = 5000;
const YT_DLP_METADATA_POLL_MS = 100;
const YT_DLP_SOCKET_TIMEOUT_SECONDS = 15;

const logYtDlpLine = (line: string, options: TYtDlpOptions): void => {
  const safeLine = options.proxy
    ? line.replaceAll(options.proxy, "[proxy URL]")
    : line;

  if (line.startsWith("ERROR:")) {
    options.error("[yt-dlp]", safeLine);

    return;
  }

  if (line.startsWith("WARNING:")) {
    options.log("[yt-dlp]", safeLine);

    return;
  }

  options.debug("[yt-dlp]", safeLine);
};

const isYouTubeUrl = (url: string): boolean =>
  url.includes("youtube.com") ||
  url.includes("youtu.be") ||
  url.startsWith("ytsearch:");

const getYtDlpBaseArgs = async (options: TYtDlpOptions): Promise<string[]> => {
  const cookiesPath = getCookiesPath();
  const cookiesArgs = (await pathExists(cookiesPath))
    ? ["--cookies", cookiesPath]
    : [];
  const proxyArgs = options.proxy ? ["--proxy", options.proxy] : [];

  return [
    "--js-runtimes",
    "bun",
    "--no-warnings",
    "--no-playlist",
    "--socket-timeout",
    String(YT_DLP_SOCKET_TIMEOUT_SECONDS),
    ...cookiesArgs,
    ...proxyArgs,
  ];
};

const parseYtDlpMetadata = (
  json: string,
  sourceUrl: string,
): TYtDlpMetadataResult => {
  const metadata = JSON.parse(json) as {
    title?: unknown;
    thumbnail?: unknown;
    duration?: unknown;
  };

  const title =
    typeof metadata.title === "string" && metadata.title.trim()
      ? metadata.title.trim()
      : sourceUrl;

  const thumbnailUrl =
    typeof metadata.thumbnail === "string" && metadata.thumbnail.trim()
      ? metadata.thumbnail.trim()
      : undefined;

  const durationSeconds =
    typeof metadata.duration === "number" && Number.isFinite(metadata.duration)
      ? Math.max(0, Math.floor(metadata.duration))
      : undefined;

  return { title, thumbnailUrl, durationSeconds };
};

const waitForMetadata = async (
  process: ReturnType<typeof Bun.spawn>,
  metadataPath: string,
  sourceUrl: string,
  options: TYtDlpOptions,
): Promise<TYtDlpMetadataResult> => {
  const timeoutMs = options.metadataTimeoutSeconds * 1000;
  const startedAt = performance.now();
  let nextHeartbeat = YT_DLP_HEARTBEAT_MS;

  while (performance.now() - startedAt < timeoutMs) {
    options.signal.throwIfAborted();
    const exit = process.exitCode ?? process.signalCode;
    const content = await readFile(metadataPath, "utf8");
    options.signal.throwIfAborted();
    const lineEnd = content.indexOf("\n");

    if (lineEnd !== -1) {
      return parseYtDlpMetadata(content.slice(0, lineEnd), sourceUrl);
    }

    if (exit != null) {
      throw new Error(`yt-dlp exited before providing metadata (${exit})`);
    }

    const elapsed = performance.now() - startedAt;

    if (elapsed >= nextHeartbeat) {
      options.log(
        `[yt-dlp] waiting for metadata after ${Math.floor(elapsed / 1000)}s`,
      );
      nextHeartbeat += YT_DLP_HEARTBEAT_MS;
    }

    await Bun.sleep(YT_DLP_METADATA_POLL_MS);
  }

  options.signal.throwIfAborted();
  throw new Error(`yt-dlp metadata timed out after ${options.metadataTimeoutSeconds}s`);
};

const spawnYouTubeAudioPipe = async (
  sourceUrl: string,
  options: TYtDlpOptions,
) => {
  const { metadataTimeoutSeconds, signal } = options;
  signal.throwIfAborted();

  if (
    !Number.isInteger(metadataTimeoutSeconds) ||
    metadataTimeoutSeconds < 1 ||
    metadataTimeoutSeconds > MAX_YT_DLP_METADATA_TIMEOUT_SECONDS
  ) {
    throw new Error(
      `YouTube metadata timeout must be a whole number between 1 and ${MAX_YT_DLP_METADATA_TIMEOUT_SECONDS} seconds.`,
    );
  }

  const baseArgs = await getYtDlpBaseArgs(options);
  const metadataDir = await mkdtemp(join(tmpdir(), "sharkord-music-"));
  const metadataPath = join(metadataDir, "metadata.jsonl");
  const cleanUp = async () => {
    try {
      await rm(metadataPath, { force: true });
      await rmdir(metadataDir);
    } catch (error) {
      options.error("[yt-dlp metadata cleanup]", error);
    }
  };

  try {
    await writeFile(metadataPath, "", { mode: 0o600 });
    signal.throwIfAborted();

    const process = Bun.spawn({
      cmd: [
        getYtDlpBinaryPath(),
        ...baseArgs,
        "--no-simulate",
        "--print-to-file",
        "before_dl:%(.{title,thumbnail,duration})j",
        metadataPath.replaceAll("%", "%%"),
        "-f",
        "bestaudio/best",
        "-o",
        "-",
        sourceUrl,
      ],
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const metadata = waitForMetadata(
      process,
      metadataPath,
      sourceUrl,
      options,
    ).catch((error: unknown) => {
      terminateProcess(process);
      throw error;
    });

    void Promise.allSettled([process.exited, metadata]).then(cleanUp);

    return { process, metadata };
  } catch (error) {
    await cleanUp();

    throw error;
  }
};

export {
  DEFAULT_YT_DLP_METADATA_TIMEOUT_SECONDS,
  MAX_YT_DLP_METADATA_TIMEOUT_SECONDS,
  isYouTubeUrl,
  logYtDlpLine,
  spawnYouTubeAudioPipe,
};
