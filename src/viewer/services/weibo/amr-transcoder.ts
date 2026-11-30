import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

/** Keep voice conversion substantially below the generic proxy body limit. */
export const MAX_AMR_INPUT_BYTES: number = 16 * 1024 * 1024;
export const MAX_MP3_OUTPUT_BYTES: number = 32 * 1024 * 1024;
export const AMR_TRANSCODE_TIMEOUT_MS = 30_000 satisfies number;
export const MAX_CONCURRENT_AMR_TRANSCODES = 2 satisfies number;

export type AmrTranscodeErrorCode =
  | 'AMR_INPUT_TOO_LARGE'
  | 'AMR_INVALID_INPUT'
  | 'AMR_OUTPUT_TOO_LARGE'
  | 'AMR_TRANSCODE_BUSY'
  | 'AMR_TRANSCODE_FAILED'
  | 'AMR_TRANSCODE_TIMEOUT';

/** Errors deliberately carry only stable, user-safe messages. */
export class AmrTranscodeError extends Error {
  constructor(
    readonly code: AmrTranscodeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AmrTranscodeError';
  }
}

export interface AmrTranscodeRunnerOptions {
  signal: AbortSignal;
  maxOutputBytes: number;
}

/** Injectable seam used by tests; production defaults to the ffmpeg runner. */
export type AmrTranscodeRunner = (input: Buffer, options: AmrTranscodeRunnerOptions) => Promise<Buffer>;

export interface AmrTranscodeOptions {
  runner?: AmrTranscodeRunner;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

let activeTranscodes: number = 0;

function safeTimeoutMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : AMR_TRANSCODE_TIMEOUT_MS;
}

function safeOutputLimit(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_MP3_OUTPUT_BYTES)
    : MAX_MP3_OUTPUT_BYTES;
}

function killProcess(child: ReturnType<typeof spawn>): void {
  try {
    child.kill('SIGKILL');
  } catch {
    // The process may have exited between the limit/abort check and kill.
  }
}

/** Spawn ffmpeg with stdin/stdout pipes only; no shell or temporary files. */
export const runFfmpegAmrToMp3: AmrTranscodeRunner = (input, { signal, maxOutputBytes }) =>
  new Promise<Buffer>((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'amr',
        '-i',
        'pipe:0',
        '-vn',
        '-map_metadata',
        '-1',
        '-f',
        'mp3',
        '-codec:a',
        'libmp3lame',
        '-b:a',
        '128k',
        'pipe:1',
      ],
      {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const chunks: Buffer[] = [];
    let totalBytes: number = 0;
    let settled: boolean = false;
    let pendingError: AmrTranscodeError | undefined;

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };

    // Request termination but keep the runner promise pending until ffmpeg's
    // close/error event. This makes the conversion slot represent the actual
    // child lifetime, even when abort/kill is asynchronous.
    const requestStop = (error: AmrTranscodeError): void => {
      if (settled) return;
      pendingError ??= error;
      killProcess(child);
    };

    const onAbort = (): void => {
      requestStop(new AmrTranscodeError('AMR_TRANSCODE_TIMEOUT', 'AMR audio conversion timed out'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const output: Buffer<ArrayBuffer> = Buffer.from(chunk);
      totalBytes += output.length;
      if (totalBytes > maxOutputBytes) {
        requestStop(new AmrTranscodeError('AMR_OUTPUT_TOO_LARGE', 'Converted audio exceeds the size limit'));
        return;
      }
      chunks.push(output);
    });
    // Never expose ffmpeg diagnostics to the HTTP caller.
    child.stderr.on('data', () => undefined);
    // A short/invalid AMR stream can close stdin while ffmpeg is still exiting.
    child.stdin.on('error', () => undefined);
    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(pendingError ?? new AmrTranscodeError('AMR_TRANSCODE_FAILED', 'AMR audio conversion failed'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (pendingError) {
        reject(pendingError);
        return;
      } else if (code !== 0 || totalBytes === 0) {
        reject(new AmrTranscodeError('AMR_TRANSCODE_FAILED', 'AMR audio conversion failed'));
        return;
      }
      resolve(Buffer.concat(chunks, totalBytes));
    });

    if (signal.aborted) {
      onAbort();
      return;
    }
    child.stdin.end(input);
  });

/** Convert a bounded AMR payload to MP3 under independent resource limits. */
export async function transcodeAmrToMp3(input: Buffer, options: AmrTranscodeOptions = {}): Promise<Buffer> {
  if (input.length > MAX_AMR_INPUT_BYTES) {
    throw new AmrTranscodeError('AMR_INPUT_TOO_LARGE', 'AMR audio exceeds the size limit');
  }
  // The filename is only a routing hint and is client-controlled. Require the
  // standard AMR file signature before invoking ffmpeg so an arbitrary
  // allowlisted asset cannot be used as a generic media converter.
  if (
    !input.subarray(0, 6).equals(Buffer.from('#!AMR\n')) &&
    !input.subarray(0, 9).equals(Buffer.from('#!AMR-WB\n'))
  ) {
    throw new AmrTranscodeError('AMR_INVALID_INPUT', 'Asset is not an AMR audio file');
  }
  if (activeTranscodes >= MAX_CONCURRENT_AMR_TRANSCODES) {
    throw new AmrTranscodeError('AMR_TRANSCODE_BUSY', 'AMR audio conversion is busy');
  }

  activeTranscodes += 1;
  const timeoutMs: number = safeTimeoutMs(options.timeoutMs);
  const maxOutputBytes: number = safeOutputLimit(options.maxOutputBytes);
  const runner: AmrTranscodeRunner = options.runner ?? runFfmpegAmrToMp3;
  const controller: AbortController = new AbortController();
  let timedOut: boolean = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let slotReleased: boolean = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    activeTranscodes -= 1;
  };
  let runnerPromise: Promise<Buffer> | undefined;

  try {
    runnerPromise = Promise.resolve().then(() =>
      runner(input, {
        signal: controller.signal,
        maxOutputBytes,
      }),
    );
    const timeoutPromise = new Promise<Buffer>((_resolve, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new AmrTranscodeError('AMR_TRANSCODE_TIMEOUT', 'AMR audio conversion timed out'));
      }, timeoutMs);
    });
    const output: Buffer<ArrayBufferLike> = await Promise.race([runnerPromise, timeoutPromise]);
    if (output.length > maxOutputBytes) {
      throw new AmrTranscodeError('AMR_OUTPUT_TOO_LARGE', 'Converted audio exceeds the size limit');
    }
    if (output.length === 0) {
      throw new AmrTranscodeError('AMR_TRANSCODE_FAILED', 'AMR audio conversion failed');
    }
    return output;
  } catch (error: unknown) {
    if (timedOut) {
      // Return the timeout to HTTP immediately, but hold the slot until the
      // runner settles so an abort-ignoring child cannot exceed the gate.
      void runnerPromise?.then(releaseSlot, releaseSlot);
      throw new AmrTranscodeError('AMR_TRANSCODE_TIMEOUT', 'AMR audio conversion timed out');
    }
    if (error instanceof AmrTranscodeError) throw error;
    if (timedOut || controller.signal.aborted) {
      throw new AmrTranscodeError('AMR_TRANSCODE_TIMEOUT', 'AMR audio conversion timed out');
    }
    throw new AmrTranscodeError('AMR_TRANSCODE_FAILED', 'AMR audio conversion failed');
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (!timedOut) releaseSlot();
  }
}
