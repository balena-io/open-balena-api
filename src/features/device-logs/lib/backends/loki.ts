import _ from 'lodash';
import { EventEmitter } from 'events';
import { errors, sbvrUtils, permissions } from '@balena/pinejs';
import {
	LOKI_QUERY_HOST,
	LOKI_QUERY_HTTP_PORT,
	LOKI_RETRIES_ENABLED,
	LOKI_RETRIES_MAX_DURATION,
	LOKI_PUSH_PROTOCOL,
	LOKI_PUSH_TIMEOUT,
	LOKI_PUSH_BATCHING_ENABLED,
	LOKI_PUSH_BATCH_MAX_BYTES,
	LOKI_HISTORY_TIMEOUT,
} from '../../../../lib/config.ts';
import type {
	DeviceLogsBackend,
	HistoryOpts,
	InternalDeviceLog,
	LogContext,
	LokiLogContext,
	OutputDeviceLog,
	Subscription,
} from '../struct.ts';
import { captureException } from '../../../../infra/error-handling/index.ts';
import {
	decrementSubscription,
	incrementSubscription,
	incrementPublishCallSuccessTotal,
	incrementPublishCallFailedTotal,
	incrementLokiPushErrorTotal,
	incrementPublishLogMessagesTotal,
	incrementPublishLogMessagesDropped,
	incrementLokiPushTotal,
	updateLokiPushDurationHistogram,
	incrementPublishCallTotal,
} from './metrics.ts';
import { setTimeout } from 'timers/promises';
import WebSocket from 'ws';
import querystring from 'node:querystring';
import type {
	LokiEntry,
	LokiLabelPair,
	LokiStream,
} from './loki-push-request.ts';
import type { LokiPusher } from './loki-pushers.ts';
import { createGrpcPusher, createHttpPusher } from './loki-pushers.ts';

const { BadRequestError } = errors;

interface LokiDeviceLog extends Omit<InternalDeviceLog, 'nanoTimestamp'> {
	version?: number;
	createdAt?: number;
}

const lokiQueryAddress = `${LOKI_QUERY_HOST}:${LOKI_QUERY_HTTP_PORT}`;

const MIN_BACKOFF = 100;
// The longest wait between retries, so that a recovered Loki is noticed soon
const MAX_BACKOFF = 10 * 1000;
const VERSION = 2;

/**
 * Retries `fn` for as long as `retryIf` its error, for up to `maxDuration` ms from the first attempt, waiting between
 * attempts for Fibonacci delays capped at MAX_BACKOFF. The last wait is cut short to end at `maxDuration`, so that the
 * final attempt is made then rather than the time being spent waiting for nothing.
 */
function backoff<T extends (...args: any[]) => any>(
	fn: T,
	retryIf: (err: Error) => boolean,
	maxDuration: number,
) {
	return async (...args: Parameters<T>): Promise<Awaited<ReturnType<T>>> => {
		// A monotonic clock, so that changes to the system time can't stretch or cut short the retries
		const giveUpAt = performance.now() + maxDuration;
		let nextBackoff = MIN_BACKOFF;
		let prevBackoff = MIN_BACKOFF;
		while (true) {
			let remaining;
			try {
				return await fn(...args);
			} catch (err) {
				if (!retryIf(err)) {
					throw err;
				}
				remaining = giveUpAt - performance.now();
				if (remaining <= 0) {
					// Include the last error in the message, as `captureException` only logs the message and stack
					throw new Error(`Backoff exceeded: ${err.message}`, { cause: err });
				}
			}
			await setTimeout(Math.min(nextBackoff, remaining));
			// fibonacci
			[prevBackoff, nextBackoff] = [
				nextBackoff,
				Math.min(nextBackoff + prevBackoff, MAX_BACKOFF),
			];
		}
	};
}

const $getLokiContext = _.once(() =>
	sbvrUtils.api.resin.prepare(
		{
			resource: 'application',
			passthrough: { req: permissions.rootRead },
			options: {
				$select: ['id', 'organization'],
				$filter: {
					owns__device: {
						$any: {
							$alias: 'd',
							$expr: { d: { id: { '@': 'id' } } },
						},
					},
				},
			},
		},
		{ id: ['number'] },
	),
);

interface PendingPush {
	stream: LokiStream;
	resolve: () => void;
	reject: (err: Error) => void;
}
interface PushBatch {
	orgId: string;
	pushes: PendingPush[];
	bytes: number;
}

export class LokiBackend implements DeviceLogsBackend {
	private subscriptions: EventEmitter;
	private pusher: LokiPusher;
	private tailCalls: Map<string, WebSocket>;
	private queryAddress: string;
	private pushTimeout: number;
	private batchPushes: boolean;
	private batchMaxBytes: number;
	// The publishes waiting to be pushed together, by organization (Loki tenant)
	private pushBatches = new Map<string, PushBatch>();
	private pushBatchesScheduled = false;

	constructor({
		pusher = LOKI_PUSH_PROTOCOL === 'http'
			? createHttpPusher()
			: createGrpcPusher(),
		queryAddress = lokiQueryAddress,
		retriesEnabled = LOKI_RETRIES_ENABLED,
		retriesMaxDuration = LOKI_RETRIES_MAX_DURATION,
		pushTimeout = LOKI_PUSH_TIMEOUT,
		batchPushes = LOKI_PUSH_BATCHING_ENABLED,
		batchMaxBytes = LOKI_PUSH_BATCH_MAX_BYTES,
	}: {
		pusher?: LokiPusher;
		queryAddress?: string;
		retriesEnabled?: boolean;
		retriesMaxDuration?: number;
		pushTimeout?: number;
		batchPushes?: boolean;
		batchMaxBytes?: number;
	} = {}) {
		this.batchPushes = batchPushes;
		this.batchMaxBytes = batchMaxBytes;
		this.subscriptions = new EventEmitter();
		this.pusher = pusher;
		this.queryAddress = queryAddress;
		this.pushTimeout = pushTimeout;
		this.tailCalls = new Map();
		this.push = backoff(
			this.push.bind(this),
			(err): boolean => {
				incrementLokiPushErrorTotal(this.pusher.errorLabel(err));
				return retriesEnabled && this.pusher.isRetryable(err);
			},
			retriesMaxDuration,
		);
	}

	public readonly available = true;

	/**
	 *
	 * Return $count of logs matching device_id in ascending order.
	 *
	 * The logs are sorted by timestamp since Loki returns a distinct stream for each label combination.
	 *
	 * @param ctx
	 * @param count
	 */
	public async history(
		ctx: LokiLogContext,
		{ count, start }: HistoryOpts,
	): Promise<OutputDeviceLog[]> {
		const res = await fetch(
			`http://${this.queryAddress}/loki/api/v1/query_range?${querystring.stringify(
				{
					query: this.getDeviceQuery(ctx),
					limit: Number.isFinite(count) ? count : 1000,
					start: `${BigInt(start) * 1000000n}`,
				},
			)}`,
			{
				headers: {
					'X-Scope-OrgID': ctx.orgId,
					Accept: 'application/json',
				},
				signal: AbortSignal.timeout(LOKI_HISTORY_TIMEOUT),
			},
		);

		if (res.status !== 200) {
			// Keep the status code in the error even if reading the body fails
			const errorBody = await res
				.text()
				.catch(
					(err: unknown) =>
						`<failed to read body: ${err instanceof Error ? err.message : err}>`,
				);
			throw new Error(
				`Failed to fetch loki history, statusCode=${res.status}, body=${errorBody}`,
			);
		}

		let body: {
			data: {
				result: Array<{
					values: Array<[timestamp: string, logLine: string]>;
				}>;
			};
		};
		try {
			body = await res.json();
		} catch (err) {
			// Include the cause in the message as `captureException` only logs the message/stack
			throw new Error(
				`Failed to read loki history response: ${err instanceof Error ? err.message : err}`,
				{ cause: err },
			);
		}

		return _(body.data.result)
			.flatMap(({ values }) => values)
			.map(([timestamp, logLine]): [bigint, OutputDeviceLog] => {
				const log: LokiDeviceLog = JSON.parse(logLine);
				if (log.version !== VERSION) {
					throw new Error(
						`Invalid Loki serialization version: ${JSON.stringify(log)}`,
					);
				}
				delete log.version;
				const nanoTimestamp = BigInt(timestamp);
				log.createdAt = Math.floor(Number(nanoTimestamp / 1000000n));
				return [nanoTimestamp, log as OutputDeviceLog];
			})
			.sortBy(([timestamp]) => timestamp)
			.map(([, log]) => log)
			.value();
	}

	public async publish(
		ctx: LokiLogContext,
		logs: Array<InternalDeviceLog & { version?: number }>,
	): Promise<any> {
		const logEntries = this.fromDeviceLogsToEntries(ctx, logs);

		const countLogs = logs.length;
		incrementPublishCallTotal();
		incrementPublishLogMessagesTotal(countLogs);
		const stream = this.fromLogEntriesToStream(ctx, logEntries);
		try {
			if (this.batchPushes) {
				await this.addToPushBatch(ctx.orgId, stream);
			} else {
				await this.push(ctx.orgId, [stream]);
			}
			incrementPublishCallSuccessTotal();
		} catch (err) {
			incrementPublishCallFailedTotal();
			incrementPublishLogMessagesDropped(countLogs);
			// Don't capture 429 errors, which are expected during rate limiting, nor timeouts, which are expected whenever
			// Loki is slow. Both are still counted by the push error and dropped log metrics
			if (err.code !== 429 && !this.pusher.isTimeout(err)) {
				captureException(err, `Failed to publish logs for device ${ctx.uuid}`);
			}
			throw new BadRequestError(
				`Failed to publish logs for device ${ctx.uuid}`,
			);
		}
	}

	/**
	 * Adds a stream to the next push for its organization. The batches are pushed once the publishes made in the
	 * same tick, such as those of all the log streams flushing together, have been added.
	 */
	private addToPushBatch(orgId: string, stream: LokiStream): Promise<void> {
		let bytes = 0;
		for (const entry of stream.entries) {
			bytes += Buffer.byteLength(entry.line);
		}
		return new Promise((resolve, reject) => {
			let batch = this.pushBatches.get(orgId);
			if (batch != null && batch.bytes + bytes > this.batchMaxBytes) {
				// Send the full batch now and start a new one
				this.pushBatches.delete(orgId);
				void this.pushBatch(batch);
				batch = undefined;
			}
			if (batch == null) {
				batch = { orgId, pushes: [], bytes: 0 };
				this.pushBatches.set(orgId, batch);
			}
			batch.pushes.push({ stream, resolve, reject });
			batch.bytes += bytes;
			if (!this.pushBatchesScheduled) {
				this.pushBatchesScheduled = true;
				setImmediate(this.pushScheduledBatches);
			}
		});
	}

	private pushScheduledBatches = () => {
		this.pushBatchesScheduled = false;
		const batches = [...this.pushBatches.values()];
		this.pushBatches.clear();
		for (const batch of batches) {
			void this.pushBatch(batch);
		}
	};

	private async pushBatch({ orgId, pushes }: PushBatch): Promise<void> {
		try {
			await this.push(
				orgId,
				pushes.map(({ stream }) => stream),
			);
			for (const { resolve } of pushes) {
				resolve();
			}
		} catch (err) {
			// Every publish in the batch fails, as it would if each had been pushed on its own during the same error
			for (const { reject } of pushes) {
				reject(err);
			}
		}
	}

	private async push(orgId: string, streams: LokiStream[]): Promise<void> {
		incrementLokiPushTotal();
		const startAt = Date.now();
		try {
			await this.pusher.push(orgId, streams, startAt + this.pushTimeout);
		} finally {
			updateLokiPushDurationHistogram(Date.now() - startAt);
		}
	}

	private createTailCall(ctx: LokiLogContext, key: string) {
		if (!this.tailCalls.has(key)) {
			let ws: WebSocket | undefined = new WebSocket(
				`ws://${this.queryAddress}/loki/api/v1/tail?${querystring.stringify({
					query: this.getDeviceQuery(ctx),
					start: `${BigInt(Date.now()) * 1000000n}`,
				})}`,
				{ headers: { 'X-Scope-OrgID': ctx.orgId } },
			);
			this.tailCalls.set(key, ws);

			const reconnect = () => {
				if (ws == null) {
					return;
				}
				ws.removeAllListeners();
				if (this.tailCalls.get(key) === ws) {
					// Only clean up/reconnect if the current tailCall matches
					this.tailCalls.delete(key);
					if (this.subscriptions.listenerCount(key) > 0) {
						// If there are still listeners, recreate the tail call
						this.createTailCall(ctx, key);
					}
				}
				ws = undefined;
			};

			ws.on('error', (err) => {
				captureException(
					err,
					`Loki tail call message error for device ${ctx.uuid}`,
				);
				reconnect();
			});
			ws.on('close', reconnect);

			ws.on('message', (data) => {
				try {
					const result = JSON.parse(data.toString()) as {
						streams: Array<{
							stream: Record<string, string>;
							values: Array<[timestamp: string, logLine: string]>;
						}>;
					};

					for (const stream of result.streams) {
						// TODO: if there are multiple streams we may have to buffer the logs and sort them by timestamp
						for (const [timestamp, logLine] of stream.values) {
							const log: LokiDeviceLog = JSON.parse(logLine);
							if (log.version !== VERSION) {
								throw new Error(
									`Invalid Loki serialization version: ${JSON.stringify(log)}`,
								);
							}
							delete log.version;
							const nanoTimestamp = BigInt(timestamp);
							log.createdAt = Math.floor(Number(nanoTimestamp / 1000000n));
							this.subscriptions.emit(key, log);
						}
					}
				} catch (err) {
					captureException(
						err,
						`Loki tail call message error for device ${ctx.uuid}`,
					);
				}
			});
		}
	}

	public subscribe(ctx: LokiLogContext, subscription: Subscription) {
		const key = this.getKey(ctx);
		this.createTailCall(ctx, key);

		this.subscriptions.on(key, subscription);
		incrementSubscription();
	}

	public unsubscribe(ctx: LokiLogContext, subscription: Subscription) {
		const key = this.getKey(ctx);
		this.subscriptions.removeListener(key, subscription);
		decrementSubscription();

		if (!this.subscriptions.listenerCount(key)) {
			const call = this.tailCalls.get(key);
			if (call != null) {
				this.tailCalls.delete(key);
				call.close();
			}
		}
	}

	private getDeviceQuery(ctx: LokiLogContext) {
		return `{fleet_id="${ctx.appId}"} | device_id="${ctx.id}"`;
	}

	private getKey(ctx: LokiLogContext) {
		return `o${ctx.orgId}:a${ctx.appId}:d${ctx.id}`;
	}

	private getStructuredMetadata(ctx: LogContext): LokiLabelPair[] {
		return [{ name: 'device_id', value: `${ctx.id}` }];
	}

	private getLabels(ctx: LokiLogContext): string {
		return `{fleet_id="${ctx.appId}"}`;
	}

	private fromDeviceLogsToEntries(
		ctx: LogContext,
		logs: Array<InternalDeviceLog & { version?: number }>,
	): LokiEntry[] {
		const structuredMetadata = this.getStructuredMetadata(ctx);
		return logs.map((log) => {
			// Strip nanoTimestamp from the log as it cannot be serialized, and avoid a replacer lets us stay on the stringify fast path
			const { nanoTimestamp, ...jsonableLog } = log;
			jsonableLog.version = VERSION;
			return {
				seconds: Math.floor(Number(log.nanoTimestamp / 1000000000n)),
				nanos: Number(log.nanoTimestamp % 1000000000n),
				line: JSON.stringify(jsonableLog),
				structuredMetadata,
			};
		});
	}
	private fromLogEntriesToStream(
		ctx: LokiLogContext,
		logEntries: LokiEntry[],
	): LokiStream {
		return { labels: this.getLabels(ctx), entries: logEntries };
	}

	async addAdditionalContext(
		ctx: Writable<LogContext & Partial<LokiLogContext>>,
	): Promise<void> {
		const [app] = await $getLokiContext()({ id: ctx.id });
		if (app == null) {
			throw new Error(`Device '${ctx.id}' app not found`);
		}
		ctx.appId = `${app.id}`;
		ctx.orgId = `${app.organization.__id}`;
	}
}
