const FORCE_KILL_TIMEOUT_MS = 1500;

const terminating = new WeakSet<ReturnType<typeof Bun.spawn>>();

const terminateProcess = (process: ReturnType<typeof Bun.spawn> | null): void => {
  if (
    !process ||
    process.exitCode != null ||
    process.signalCode != null ||
    terminating.has(process)
  ) {
    return;
  }

  terminating.add(process);

  try {
    process.kill("SIGTERM");
  } catch {}

  const timer = setTimeout(() => {
    try {
      process.kill("SIGKILL");
    } catch {}
  }, FORCE_KILL_TIMEOUT_MS);
  timer.unref();
  void process.exited.then(() => clearTimeout(timer));
};

export { terminateProcess };
