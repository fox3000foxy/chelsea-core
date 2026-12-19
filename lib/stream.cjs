"use strict";

/**
 * Web Streams adapters over the asynchronous `Chelsea` handle.
 *
 * Two `TransformStream`s sit on top of the existing worker-backed frame
 * API (`process()` = 960 mono samples @ 48 kHz, `finish()` = drain
 * tail). No inference is duplicated here; this module only frames,
 * buffers, and paces.
 *
 * - {@link createChelseaTransformStream}: `Float32Array` chunks in,
 *   `Float32Array` chunks out. Input chunks may be any size (including
 *   0 or 1 samples); samples are reassembled into 960-sample frames.
 * - {@link createChelseaPcmTransformStream}: the same pipeline over an
 *   explicit byte format — little-endian float32, mono, 48 kHz
 *   (`f32le`) in and out. Partial samples are carried across chunks.
 *
 * ## Buffering and backpressure
 *
 * Incoming samples are packed into frames and handed to the engine one
 * at a time, in order. A chunk's `transform()` promise resolves only
 * after every complete frame contained in that chunk has been
 * processed and its output enqueued, so (while the readable side has
 * capacity) `writer.write()` promises resolve in issue order.
 *
 * Node follows the WHATWG spec here: with the default readable
 * high-water mark (0), `transform()` is not invoked until a read is
 * pending — a writer awaiting `write()` before anyone reads would
 * deadlock. Both adapters therefore pass explicit strategies to the
 * `TransformStream` constructor: writable HWM 1 (one chunk in flight),
 * readable HWM 16 (up to 16 output chunks may be enqueued ahead of the
 * reader). Once 16 outputs are queued unread, further transforms wait
 * for reads — that is the backpressure. Consumers must read
 * concurrently with writing (e.g. `readable.pipeTo(...)`, `pipeThrough`,
 * or a `for await` loop running alongside the writes), exactly as with
 * Node's own `Transform` streams; a single very large `write()` may
 * still enqueue a correspondingly large amount of output, so chunk
 * sizes near the frame size (3840 bytes f32le) give the finest pacing.
 *
 * ## Final partial frame (flush) policy
 *
 * Samples left over at end-of-stream (fewer than 960) are handled per
 * `finalFramePolicy`:
 *
 * - `"pad"` (default): zero-pad to a full frame and process it.
 * - `"truncate"`: drop the partial frame.
 * - `"error"`: error the stream with ChelseaError INVALID_ARGUMENT.
 *
 * For the PCM adapter the same policy first applies to a trailing
 * partial sample (1–3 bytes): `"pad"` zero-fills the missing bytes
 * (yielding a `0.0` contribution only for wholly-missing bytes — a
 * partially-present sample is bit-padded at the byte level, so prefer
 * `"error"` in strict pipelines), `"truncate"` drops the bytes,
 * `"error"` rejects the flush.
 *
 * ## Output length policy (explicit)
 *
 * The engine is stateful with lookahead: early `process()` calls may
 * return no output, later calls return variable-length output, and
 * `finish()` appends a drain tail (1.2 s of zero padding inside the
 * engine; measured ≥ 46560 samples even for empty input). The streams
 * therefore do **not** promise output length == input length:
 *
 * - With `allowFinishTail: true` (default) the readable side receives
 *   every `process()` output plus the `finish()` tail, in order. This
 *   is byte-identical to driving the frame API directly.
 * - With `allowFinishTail: false` the `finish()` call (and its tail)
 *   is skipped entirely; output ends with the last `process()` output.
 *   The ~1 s of converted audio the engine holds in its lookahead at
 *   end-of-input is then lost — expect a truncated ending.
 *
 * ## Cancellation and lifecycle
 *
 * Cancelling the readable side (`reader.cancel()`) stops the pipeline:
 * the frame currently in flight may complete inside the engine, but
 * its output is dropped, queued chunks reject with INVALID_STATE
 * ("stream cancelled"), and no further `process()` calls are issued.
 * The underlying handle is **not** closed; call `reset()` on it before
 * reuse (the aborted stream may have left partial state). Errors from
 * the engine (including calling `close()` on the handle mid-stream,
 * which rejects in-flight work with INVALID_STATE) error the stream
 * with that `ChelseaError`. A stream is single-use: after flush or
 * error, create a new one (and `reset()` the handle) for a new program.
 *
 * Handles are accepted structurally: any object whose
 * `process`/`finish`/`reset` return promises works. The intended input
 * is an asynchronous `Chelsea` from `Chelsea.create()`; a synchronous
 * handle also satisfies the shape but blocks the event loop during
 * inference and is not recommended here.
 */

const {
	ChelseaError,
	ChelseaErrorCode,
	FRAME_SAMPLES,
	assertAsyncHandle,
	assertFiniteSamples,
	invalidArg,
} = require("./errors.cjs");

/**
 * Structural async-handle contract used by the stream/WAV adapters.
 * Satisfied by `Chelsea` instances (and any promise-returning
 * `process`/`finish`/`reset` triple).
 *
 * @typedef {object} ChelseaAsyncHandleLike
 * @property {(frame: Float32Array) => Promise<Float32Array>} process
 *   Process one 960-sample frame.
 * @property {() => Promise<Float32Array>} finish Drain the tail (`[]` if none).
 * @property {() => Promise<void>} reset Clear streaming state.
 */

/**
 * Options shared by both stream factories.
 *
 * @typedef {object} ChelseaTransformOptions
 * @property {(frame: Float32Array) => (void | Promise<void>)} [onFrame]
 *   Observability/testing hook invoked (and awaited) immediately before
 *   each frame is handed to the engine. The frame is a view into the
 *   adapter's assembly buffer and is only valid during the call.
 *   Throwing/rejecting errors the stream; queued frames are dropped.
 * @property {"pad" | "truncate" | "error"} [finalFramePolicy]
 *   End-of-stream handling of a partial (<960-sample) frame.
 *   Default `"pad"`.
 * @property {boolean} [allowFinishTail]
 *   When true (default), call `finish()` at flush and enqueue its
 *   output. When false, skip `finish()` entirely (truncated ending).
 */

/**
 * Validate and normalize stream-adapter options.
 *
 * @param {ChelseaTransformOptions | undefined} options Raw options.
 * @returns {{ onFrame: ((frame: Float32Array) => (void | Promise<void>)) | null, finalFramePolicy: "pad" | "truncate" | "error", allowFinishTail: boolean }} Normalized options.
 * @throws {ChelseaError} INVALID_ARGUMENT on bad option values.
 */
function normalizeTransformOptions(options) {
	if (options === undefined || options === null) {
		return { onFrame: null, finalFramePolicy: "pad", allowFinishTail: true };
	}
	if (typeof options !== "object") {
		throw invalidArg("Stream options must be an object");
	}
	const o = /** @type {ChelseaTransformOptions} */ (options);
	if (o.onFrame !== undefined && typeof o.onFrame !== "function") {
		throw invalidArg("Stream option onFrame must be a function");
	}
	const policy = o.finalFramePolicy ?? "pad";
	if (policy !== "pad" && policy !== "truncate" && policy !== "error") {
		throw invalidArg(
			`Stream option finalFramePolicy must be "pad", "truncate", or "error" (got ${JSON.stringify(o.finalFramePolicy)})`,
		);
	}
	return {
		onFrame: o.onFrame ?? null,
		finalFramePolicy: policy,
		allowFinishTail: o.allowFinishTail ?? true,
	};
}

/**
 * Human-readable type label for error messages (constructor name when
 * the value is an object, otherwise its typeof).
 *
 * @param {unknown} value Value to label.
 * @returns {string} Label for error messages.
 */
function ctorNameOf(value) {
	if (value && typeof value === "object") {
		return value.constructor?.name ?? "object";
	}
	return typeof value;
}

/**
 * Shared serial frame processor behind both adapters.
 *
 * Owns the <960-sample carry buffer, the serial work queue (one
 * `push()` at a time, FIFO), and the terminal-state flags. Output
 * chunks are delivered synchronously through `onOutput` as the engine
 * returns them; `push()` promises resolve only after all complete
 * frames in the pushed samples have been processed (the backpressure
 * contract documented at the top of this module).
 *
 * @param {ChelseaAsyncHandleLike} handle Async engine handle.
 * @param {{ onFrame: ((frame: Float32Array) => (void | Promise<void>)) | null, finalFramePolicy: "pad" | "truncate" | "error", allowFinishTail: boolean }} opts Normalized adapter options.
 * @param {(out: Float32Array) => void} onOutput Delivers one engine output chunk.
 * @returns {{ push: (samples: Float32Array) => Promise<void>, flush: () => Promise<void>, cancel: (reason?: unknown) => void, readonly failed: boolean }} Processor instance.
 */
function createFrameProcessor(handle, opts, onOutput) {
	/** @type {Float32Array} Samples carried across pushes (< 960). */
	let pending = new Float32Array(0);
	/** @type {Promise<void>} Tail of the serial work chain (never rejects). */
	let tail = Promise.resolve();
	/** @type {unknown} First terminal error, once failed. */
	let failure = null;
	let cancelled = false;
	let finished = false;

	/**
	 * Error used to reject work queued after cancellation.
	 *
	 * @returns {ChelseaError} INVALID_STATE cancellation error.
	 */
	const cancelledError = () =>
		new ChelseaError(
			ChelseaErrorCode.INVALID_STATE,
			"Stream cancelled by the reader",
		);

	/**
	 * Deliver an engine output unless the stream is already dead.
	 *
	 * @param {Float32Array} out Engine output chunk (may be length 0, dropped).
	 * @returns {void}
	 */
	const deliver = (out) => {
		if (cancelled || failure !== null) return;
		if (!out || out.length === 0) return;
		onOutput(out);
	};

	/**
	 * Run one full frame through the optional hook and the engine.
	 *
	 * @param {Float32Array} frame Exactly 960 samples (may be a view).
	 * @returns {Promise<void>} Settles after output delivery (or drop).
	 */
	const runFrame = async (frame) => {
		if (opts.onFrame) await opts.onFrame(frame);
		if (cancelled || failure !== null) return;
		const out = await handle.process(frame);
		deliver(out);
	};

	return {
		/** True once the processor has failed (terminal). */
		get failed() {
			return failure !== null;
		},

		/**
		 * Queue samples for serial processing. Arbitrary lengths are
		 * accepted; complete frames are processed in order and the
		 * remainder (< 960) is carried to the next push/flush.
		 *
		 * @param {Float32Array} samples Finite samples to queue.
		 * @returns {Promise<void>} Resolves when every complete frame
		 *   in `samples` (plus carried samples) has been processed.
		 *   Rejects with the first engine/validation error, or
		 *   INVALID_STATE after cancellation/failure.
		 */
		push(samples) {
			if (failure !== null) return Promise.reject(failure);
			if (cancelled) return Promise.reject(cancelledError());
			if (finished) {
				return Promise.reject(
					new ChelseaError(
						ChelseaErrorCode.INVALID_STATE,
						"Cannot write to a finished stream",
					),
				);
			}
			const run = tail.then(async () => {
				if (failure !== null) throw failure;
				if (cancelled) throw cancelledError();
				/** @type {Float32Array} */
				let buf;
				if (pending.length === 0) {
					buf = samples;
				} else {
					buf = new Float32Array(pending.length + samples.length);
					buf.set(pending, 0);
					buf.set(samples, pending.length);
				}
				let off = 0;
				while (buf.length - off >= FRAME_SAMPLES) {
					await runFrame(buf.subarray(off, off + FRAME_SAMPLES));
					if (cancelled) {
						// Buffer the unprocessed remainder only so flush()
						// state stays coherent; cancellation drops output anyway.
						pending = buf.slice(off);
						throw cancelledError();
					}
					if (failure !== null) throw failure;
					off += FRAME_SAMPLES;
				}
				pending = buf.slice(off);
			});
			// Record the first failure for the whole processor, keep the
			// chain alive for later pushes (which reject via the flag).
			run.catch((e) => {
				if (failure === null) failure = e;
			});
			tail = run.catch(() => undefined);
			return run;
		},

		/**
		 * End-of-stream handling: drain queued pushes, apply the
		 * final-partial-frame policy, then optionally append the
		 * engine `finish()` tail.
		 *
		 * @returns {Promise<void>} Settles after the tail is delivered.
		 *   Rejects INVALID_ARGUMENT for policy `"error"` with a
		 *   partial frame pending; resolves silently after cancellation.
		 */
		async flush() {
			if (finished) return;
			finished = true;
			await tail;
			if (cancelled) return;
			if (failure !== null) throw failure;
			if (pending.length > 0) {
				if (opts.finalFramePolicy === "error") {
					throw invalidArg(
						`Final partial frame of ${pending.length} sample(s) at end of stream (finalFramePolicy "error")`,
					);
				}
				if (opts.finalFramePolicy === "pad") {
					const frame = new Float32Array(FRAME_SAMPLES);
					frame.set(pending, 0);
					pending = new Float32Array(0);
					await runFrame(frame);
					if (cancelled) return;
					if (failure !== null) throw failure;
				} else {
					pending = new Float32Array(0);
				}
			}
			if (opts.allowFinishTail && !cancelled && failure === null) {
				const tailOut = await handle.finish();
				deliver(tailOut);
			}
		},

		/**
		 * Stop the pipeline: drop the in-flight frame's output, reject
		 * queued/future pushes with INVALID_STATE. Does not close the
		 * underlying handle.
		 *
		 * @param {unknown} [reason] Unused; kept for the stream cancel signature.
		 * @returns {void}
		 */
		cancel(reason) {
			void reason;
			cancelled = true;
		},
	};
}

/**
 * Create a `TransformStream` over an async handle: `Float32Array`
 * chunks in (any size), `Float32Array` chunks out (engine-native
 * lengths, in order). See the module docstring for buffering,
 * backpressure, final-partial-frame, output-length, and cancellation
 * semantics.
 *
 * @param {ChelseaAsyncHandleLike} handle Ready handle (`Chelsea.create()`).
 * @param {ChelseaTransformOptions} [options] Adapter options.
 * @returns {TransformStream<Float32Array, Float32Array>} Stream pair.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad handle/options.
 * @example
 * ```js
 * const v = await Chelsea.create('path/to/models', target);
 * const { readable, writable } = createChelseaTransformStream(v);
 * const writer = writable.getWriter();
 * // Read concurrently (pipeTo/for-await): past the readable HWM,
 * // writes block until the reader drains — that IS the backpressure.
 * const draining = readable.pipeTo(new WritableStream());
 * await writer.write(new Float32Array(480)); // arbitrary chunking OK
 * await writer.write(new Float32Array(480)); // completes the frame
 * await writer.close(); // pad policy + finish tail on flush
 * await draining;
 * ```
 */
function createChelseaTransformStream(handle, options) {
	assertAsyncHandle(handle, "createChelseaTransformStream");
	const opts = normalizeTransformOptions(options);
	/** @type {ReturnType<typeof createFrameProcessor> | null} */
	let processor = null;
	// Explicit strategies (see the backpressure note in the module
	// docstring): readable HWM 0 would never invoke transform() until
	// a read is pending and deadlock write-first consumers.
	return new TransformStream(
		/** @type {Transformer<Float32Array, Float32Array> & { cancel: (reason?: unknown) => Promise<void> }} */ ({
			/**
			 * @param {TransformStreamDefaultController<Float32Array>} controller Stream controller.
			 * @returns {void}
			 */
			start(controller) {
				processor = createFrameProcessor(handle, opts, (out) => {
					controller.enqueue(out);
				});
			},
			/**
			 * Validate + queue one chunk; resolves after its frames ran.
			 *
			 * @param {Float32Array} chunk Arbitrary-size finite chunk.
			 * @param {TransformStreamDefaultController<Float32Array>} _controller Stream controller.
			 * @returns {Promise<void>} Backpressure promise for this chunk.
			 */
			async transform(chunk, _controller) {
				void _controller;
				if (!processor) {
					throw new ChelseaError(
						ChelseaErrorCode.INVALID_STATE,
						"Transform stream used before start()",
					);
				}
				if (!(chunk instanceof Float32Array)) {
					throw invalidArg(
						`Float32 transform chunks must be Float32Array (got ${ctorNameOf(chunk)})`,
					);
				}
				assertFiniteSamples(chunk, "Stream chunk");
				await processor.push(chunk);
			},
			/**
			 * @param {TransformStreamDefaultController<Float32Array>} _controller Stream controller.
			 * @returns {Promise<void>} Settles after flush delivery.
			 */
			async flush(_controller) {
				void _controller;
				if (!processor) return;
				await processor.flush();
			},
			/**
			 * @param {unknown} reason Cancellation reason (state only, never logged).
			 * @returns {Promise<void>} Resolves immediately.
			 */
			async cancel(reason) {
				if (processor) processor.cancel(reason);
			},
		}),
		new CountQueuingStrategy({ highWaterMark: 1 }),
		new CountQueuingStrategy({ highWaterMark: 16 }),
	);
}

/**
 * Create a `TransformStream` over an async handle for an explicit
 * byte format: little-endian float32, mono, 48 kHz (`f32le`) in and
 * out. Bytes may arrive in any split (including inside a 4-byte
 * sample); partial samples are carried across chunks and handled at
 * flush per `finalFramePolicy` (see module docstring). Input samples
 * must be finite — NaN/±Infinity decoded from the byte stream error
 * the stream with INVALID_ARGUMENT, exactly like the Float32 adapter.
 *
 * Concurrency/backpressure match the Float32 adapter: a chunk's
 * `transform()` resolves after its complete samples' frames ran.
 * Output chunks correspond 1:1 to engine output chunks, encoded as
 * f32le (`Buffer`-compatible `Uint8Array`s).
 *
 * @param {ChelseaAsyncHandleLike} handle Ready handle (`Chelsea.create()`).
 * @param {ChelseaTransformOptions} [options] Adapter options.
 * @returns {TransformStream<Uint8Array, Uint8Array>} Byte stream pair.
 * @throws {ChelseaError} INVALID_ARGUMENT on a bad handle/options.
 * @example
 * ```js
 * const { readable, writable } = createChelseaPcmTransformStream(v);
 * const w = writable.getWriter();
 * await w.write(new Uint8Array([0, 0, 0, 0])); // one 0.0 sample, f32le
 * ```
 */
function createChelseaPcmTransformStream(handle, options) {
	assertAsyncHandle(handle, "createChelseaPcmTransformStream");
	const opts = normalizeTransformOptions(options);
	/** @type {ReturnType<typeof createFrameProcessor> | null} */
	let processor = null;
	/** @type {Uint8Array} Trailing 0–3 bytes of an incomplete sample. */
	let byteCarry = new Uint8Array(0);

	/**
	 * Encode Float32 samples as little-endian f32 bytes (fresh Buffer).
	 * `Buffer.from(samples.buffer, byteOffset, byteLength)` could alias
	 * caller memory; copying keeps enqueued chunks stable — important
	 * because stream consumers may retain chunks across writes.
	 *
	 * @param {Float32Array} samples Engine output chunk.
	 * @returns {Buffer} f32le bytes in a fresh allocation.
	 */
	const encodeF32Le = (samples) => {
		const bytes = Buffer.alloc(samples.length * 4);
		for (let i = 0; i < samples.length; i++) {
			// `?? 0`, not `|| 0`: -0 is falsy and would be normalized to
			// +0, breaking bit-exact f32le passthrough of engine output.
			bytes.writeFloatLE(samples[i] ?? 0, i * 4);
		}
		return bytes;
	};

	return new TransformStream(
		/** @type {Transformer<Uint8Array, Uint8Array> & { cancel: (reason?: unknown) => Promise<void> }} */ ({
			/**
			 * @param {TransformStreamDefaultController<Uint8Array>} controller Stream controller.
			 * @returns {void}
			 */
			start(controller) {
				processor = createFrameProcessor(handle, opts, (out) => {
					controller.enqueue(encodeF32Le(out));
				});
			},
			/**
			 * Decode whole f32le samples from this chunk (+ carry) and queue
			 * them; resolves after processing (backpressure).
			 *
			 * @param {Uint8Array} chunk Arbitrary byte chunk (may split samples).
			 * @param {TransformStreamDefaultController<Uint8Array>} _controller Stream controller.
			 * @returns {Promise<void>} Backpressure promise for this chunk.
			 */
			async transform(chunk, _controller) {
				void _controller;
				if (!processor) {
					throw new ChelseaError(
						ChelseaErrorCode.INVALID_STATE,
						"PCM transform stream used before start()",
					);
				}
				if (!(chunk instanceof Uint8Array)) {
					throw invalidArg(
						`PCM transform chunks must be Uint8Array/Buffer (got ${ctorNameOf(chunk)})`,
					);
				}
				/** @type {Uint8Array} */
				let bytes;
				if (byteCarry.length === 0) {
					bytes = chunk;
				} else {
					bytes = new Uint8Array(byteCarry.length + chunk.length);
					bytes.set(byteCarry, 0);
					bytes.set(chunk, byteCarry.length);
				}
				const sampleCount = Math.floor(bytes.byteLength / 4);
				byteCarry = bytes.slice(sampleCount * 4);
				if (sampleCount === 0) return;
				// Copy into an exact-size, 4-byte-aligned buffer so the
				// Float32Array view is well-defined regardless of the
				// caller's chunk alignment/offset.
				const aligned = new ArrayBuffer(sampleCount * 4);
				new Uint8Array(aligned).set(bytes.subarray(0, sampleCount * 4));
				const samples = new Float32Array(aligned);
				assertFiniteSamples(samples, "PCM stream samples");
				await processor.push(samples);
			},
			/**
			 * Resolve a trailing partial sample per policy, then flush.
			 *
			 * @param {TransformStreamDefaultController<Uint8Array>} _controller Stream controller.
			 * @returns {Promise<void>} Settles after flush delivery.
			 */
			async flush(_controller) {
				void _controller;
				if (!processor) return;
				if (byteCarry.length > 0) {
					if (opts.finalFramePolicy === "error") {
						throw invalidArg(
							`Truncated f32le sample at end of PCM stream (${byteCarry.length} trailing byte(s), finalFramePolicy "error")`,
						);
					}
					if (opts.finalFramePolicy === "pad") {
						const padded = new Uint8Array(4);
						padded.set(byteCarry, 0);
						byteCarry = new Uint8Array(0);
						const samples = new Float32Array(padded.buffer);
						assertFiniteSamples(samples, "PCM stream samples");
						await processor.push(samples);
					} else {
						byteCarry = new Uint8Array(0);
					}
				}
				await processor.flush();
			},
			/**
			 * @param {unknown} reason Cancellation reason.
			 * @returns {Promise<void>} Resolves immediately.
			 */
			async cancel(reason) {
				if (processor) processor.cancel(reason);
			},
		}),
		new CountQueuingStrategy({ highWaterMark: 1 }),
		new CountQueuingStrategy({ highWaterMark: 16 }),
	);
}

module.exports = {
	createChelseaTransformStream,
	createChelseaPcmTransformStream,
	createFrameProcessor,
	normalizeTransformOptions,
};
