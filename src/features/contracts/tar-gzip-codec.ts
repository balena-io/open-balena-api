import zlib from 'node:zlib';
import * as tar from 'tar';

// TODO: Remove this module once tar's built-in gzip codec is fixed, and stop
// passing it to `tar.extract`.
//
// tar v8's built-in gzip codec (`codecStream` in tar/dist/esm/server/codecs.js,
// unchanged up to at least 8.0.5) can throw an uncaught "Invalid state: Controller is already closed" error,
// crashing the process, when its input fails partway through (eg. a connection
// reset while downloading): the zlib stream can still emit a `data` event after
// the codec has closed its output, and its `data` handler enqueues it anyway.
// This is a copy of that codec stream, limited to decompression, with the
// `done` check added to the `data` handler.

// The size of each chunk of decompressed output, as in tar
const CHUNK = 64 * 1024;

const gunzipStream = (): tar.CodecStream => {
	const stream = zlib.createGunzip({ chunkSize: CHUNK });
	let output: ReadableStreamDefaultController<Uint8Array>;
	let input: WritableStreamDefaultController;
	// True while the reader waits for output
	let wanted = false;
	// True when the zlib stream is closed
	let done = false;
	// Settles the write or the close that waits for the zlib stream
	let settle: (() => void) | undefined;
	// Settles the write that waits for the reader
	let wake: (() => void) | undefined;
	// A write has no callback when the zlib stream fails or is destroyed
	const release = () => {
		done = true;
		settle?.();
		wake?.();
	};
	const stop = () => {
		release();
		stream.destroy();
	};
	stream.pause();
	stream.on('data', (chunk: Buffer) => {
		// The fix: drop any output that comes after the codec has stopped
		if (done) {
			return;
		}
		wanted = false;
		stream.pause();
		output.enqueue(chunk);
	});
	stream.on('end', () => {
		if (!done) {
			output.close();
		}
	});
	stream.on('error', (err) => {
		output.error(err);
		input.error(err);
		release();
	});
	stream.on('close', release);
	return {
		readable: new ReadableStream<Uint8Array>(
			{
				start: (controller) => {
					output = controller;
				},
				pull: () => {
					wanted = true;
					wake?.();
					stream.resume();
				},
				cancel: (reason) => {
					// Stop the source of the input also
					input.error(reason);
					stop();
				},
			},
			{ highWaterMark: 0 },
		),
		writable: new WritableStream<Uint8Array>({
			start: (controller) => {
				input = controller;
				// An abort does not wait for a write that waits
				const { signal } = controller;
				signal.addEventListener('abort', () => {
					output.error(signal.reason);
					stop();
				});
			},
			write: async (chunk) => {
				await new Promise<void>((resolve) => {
					settle = resolve;
					stream.write(chunk, () => {
						resolve();
					});
				});
				// As with a `TransformStream`, the write waits until the reader wants
				// output, so a pipe from the source does not start a write to a stream
				// that the reader cancelled
				if (!wanted && !done) {
					await new Promise<void>((resolve) => (wake = resolve));
				}
			},
			close: async () => {
				await new Promise<void>((resolve) => {
					settle = resolve;
					stream.end();
				});
			},
		}),
	};
};

const builtinGzip = tar.zlibCodecs().find((codec) => codec.name === 'gzip');
if (builtinGzip == null) {
	throw new Error("tar's built-in gzip codec was not found");
}

// tar tries the codecs passed in the `codecs` option before its built-in ones,
// so passing this replaces the built-in gzip decompression
export const gzipCodec: tar.Codec = {
	...builtinGzip,
	decompress: gunzipStream,
};
