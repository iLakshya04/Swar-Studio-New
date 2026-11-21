import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import ffmpegStaticPath from 'ffmpeg-static';

const execFileAsync = promisify(execFile);

let cachedBinaryPath: string | null = null;
let cachedBinarySource: 'env' | 'ffmpeg-static' | 'system-path' | null = null;

export function resolveFfmpegBinary(): {
  path: string;
  source: 'env' | 'ffmpeg-static' | 'system-path';
} {
  if (cachedBinaryPath && cachedBinarySource) {
    return { path: cachedBinaryPath, source: cachedBinarySource };
  }

  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    cachedBinaryPath = envPath;
    cachedBinarySource = 'env';
    return { path: cachedBinaryPath, source: cachedBinarySource };
  }

  if (typeof ffmpegStaticPath === 'string' && ffmpegStaticPath.length > 0 && fs.existsSync(ffmpegStaticPath)) {
    // Ensure executable permission on container filesystems
    try {
      fs.chmodSync(ffmpegStaticPath, 0o755);
    } catch {
      // Ignore chmod error on read-only layer
    }
    cachedBinaryPath = ffmpegStaticPath;
    cachedBinarySource = 'ffmpeg-static';
    return { path: cachedBinaryPath, source: cachedBinarySource };
  }

  cachedBinaryPath = 'ffmpeg';
  cachedBinarySource = 'system-path';
  return { path: cachedBinaryPath, source: cachedBinarySource };
}

export async function runFfmpegCommand(
  args: string[],
  timeoutMs = 25000
): Promise<{ stdout: string; stderr: string }> {
  const { path: binPath } = resolveFfmpegBinary();
  return execFileAsync(binPath, args, { timeout: timeoutMs });
}

export function checkFfmpegAvailable(): {
  available: boolean;
  path: string;
  source: 'env' | 'ffmpeg-static' | 'system-path';
} {
  const resolved = resolveFfmpegBinary();
  if (resolved.source === 'env' || resolved.source === 'ffmpeg-static') {
    return { available: true, ...resolved };
  }
  // Check common Unix PATH locations
  const candidates = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/bin/ffmpeg'];
  const existsInSystem = candidates.some((c) => fs.existsSync(c));
  return {
    available: existsInSystem,
    ...resolved,
  };
}

/**
 * Bounded async concurrency limiter to prevent burst parallel MCP calls
 * from overwhelming single-process audio synthesis or external rate limits.
 */
export function createAsyncConcurrencyLimiter(maxConcurrent = 2) {
  let active = 0;
  const queue: Array<() => void> = [];

  return async function runWithLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}
