import { spawn } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { safeRemotePath } from '../bambu/ftps.ts';
import { mediaOf } from '../../shared/files.ts';
import { config } from '../config.ts';
import { HttpError } from '../http-error.ts';
import { trackStream } from '../streams.ts';
import { idParams, remotePathQuery, type RemotePathQuery } from '../validation.ts';
import { withPrinter, type PrinterRoute } from './shared.ts';

/**
 * ffmpeg converting a video (AVI / MKV timelapses) to fragmented MP4 on stdout.
 * `input` is "pipe:0" (bytes from the printer on stdin) or a local file path.
 * The bytes are untrusted: only the AVI and Matroska demuxers may read them
 * (others, like hls or concat, open further URLs named in the data), and only
 * the one protocol the input needs may be opened.
 */
export function transcoder(input: string) {
  const piped = input === 'pipe:0';
  return spawn(
    config.ffmpegPath,
    ['-hide_banner', '-loglevel', 'error',
      '-protocol_whitelist', piped ? 'pipe' : 'file', '-format_whitelist', 'avi,matroska',
      '-i', piped ? input : `file:${input}`, '-an', '-c:v', 'libx264', '-preset', 'veryfast',
      '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
}

export type ByteRange = { start?: number; end?: number; suffix?: number };

/** A `Range: bytes=…` header (one range); null without one. */
export function parseRange(header: string | undefined): ByteRange | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? ''));
  if (!m) return null;
  return m[1] === '' ? { suffix: Number(m[2]) } : { start: Number(m[1]), end: m[2] === '' ? undefined : Number(m[2]) };
}

/** A range resolved against the file size. */
export function resolveRange(range: ByteRange, size: number) {
  let start = range.start ?? 0;
  let end = Math.min(range.end ?? size - 1, size - 1);
  if (range.suffix !== undefined) {
    start = Math.max(0, size - range.suffix);
    end = size - 1;
  }
  return { start, end };
}

/** Write the status and headers for bytes [start, end]; false (after a 416) when they're out of the file. */
export function openRange(res: ServerResponse, type: string, partial: boolean, size: number, start: number, end: number): boolean {
  if (start >= size || start > end) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return false;
  }
  const headers: Record<string, string | number> = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Cache-Control': 'private, max-age=300',
  };
  if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(partial ? 206 : 200, headers);
  return true;
}

/** Long-lived binary streams: live camera (MJPEG), snapshots, and timelapse/image playback. */
export async function mediaRoutes(app: FastifyInstance) {
  app.get(
    '/api/printers/:id/camera/stream',
    { schema: { params: idParams } },
    withPrinter(async (p, request, reply) => {
      if (!p.camera.enabled) throw new HttpError(404, 'Camera disabled for this printer');
      reply.hijack();
      const res = reply.raw;
      const boundary = 'bambuframe';
      res.writeHead(200, {
        'Content-Type': `multipart/x-mixed-replace; boundary=${boundary}`,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
        Connection: 'close',
      });
      const writeFrame = (jpeg: Buffer) => {
        if (res.writableNeedDrain) return;
        res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
        res.write(jpeg);
        res.write('\r\n');
      };
      if (p.camera.latest) writeFrame(p.camera.latest);
      const unsubscribe = p.camera.subscribe(writeFrame);
      const untrack = trackStream(request, () => res.destroy());
      request.raw.on('close', () => {
        unsubscribe();
        untrack();
      });
    }),
  );

  app.get(
    '/api/printers/:id/camera/snapshot',
    { schema: { params: idParams } },
    withPrinter(async (p, _request, reply) => {
      if (!p.camera.enabled) throw new HttpError(404, 'Camera disabled for this printer');
      const jpeg = await p.camera.snapshot();
      return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'no-store').send(jpeg);
    }),
  );

  app.get(
    '/api/printers/:id/files/stream',
    { schema: { params: idParams, querystring: remotePathQuery } },
    withPrinter<PrinterRoute & { Querystring: RemotePathQuery }>(async (p, request, reply) => {
      const path = safeRemotePath(request.query.path);
      const media = mediaOf(path);
      if (!media) throw new HttpError(415, 'Not a playable media file');
      const type = media.type;

      reply.hijack();
      const res = reply.raw;
      const controller = new AbortController();
      const untrack = trackStream(request, () => res.destroy());
      res.on('close', () => {
        untrack();
        controller.abort();
      });
      const fail = (status: number, message: string) => {
        if (res.headersSent) return res.destroy();
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: message }));
      };

      try {
        if (media.transcoded) {
          // AVI (MJPEG timelapses on A1/P1) isn't playable in browsers: convert to
          // fragmented MP4 on the fly. No seeking in this mode.
          const ff = transcoder('pipe:0');
          ff.on('error', (err) => {
            request.log.error({ err }, 'ffmpeg failed');
            fail(500, 'ffmpeg not available');
          });
          ff.stdin.on('error', () => {});
          controller.signal.addEventListener('abort', () => ff.kill('SIGKILL'));
          await p.ftps.stream(
            path,
            {},
            () => {
              res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
              ff.stdout.pipe(res);
              return ff.stdin;
            },
            controller.signal,
          );
          return;
        }

        const range = parseRange(request.headers.range);
        const m = range !== null;

        await p.ftps.stream(path, range ?? {}, (size, start, end) => (openRange(res, type, m, size, start, end) ? res : null), controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof HttpError) {
          request.log.warn({ err }, 'media stream failed');
          fail(err.statusCode, err.message);
        } else {
          request.log.error({ err }, 'media stream failed');
          fail(500, 'Internal server error');
        }
      }
    }),
  );
}
