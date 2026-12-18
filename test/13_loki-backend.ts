import _ from 'lodash';
import diagnosticsChannel from 'node:diagnostics_channel';
import http from 'node:http';
import net from 'node:net';
import pTimeout from 'p-timeout';
import * as mockttp from 'mockttp';
import { context } from '@opentelemetry/api';
import { isTracingSuppressed } from '@opentelemetry/core';
import { expect } from 'chai';
import { LokiBackend } from '../src/features/device-logs/lib/backends/loki.ts';
import { encodePushRequest } from '../src/features/device-logs/lib/backends/loki-push-request.ts';
import type { LokiStream } from '../src/features/device-logs/lib/backends/loki-push-request.ts';
import type { LokiPusher } from '../src/features/device-logs/lib/backends/loki-pushers.ts';
import {
	createGrpcPusher,
	createHttpPusher,
	LokiHttpPushError,
} from '../src/features/device-logs/lib/backends/loki-pushers.ts';
import { uncompressSync } from 'snappy';
import { getNanoTimestamp } from '../src/lib/utils.ts';
import type {
	InternalDeviceLog,
	LogContext,
	LokiLogContext,
	OutputDeviceLog,
} from '../src/features/device-logs/lib/struct.ts';
import { setTimeout } from 'timers/promises';
import { once } from 'node:events';
import { Server, ServerCredentials, status } from '@grpc/grpc-js';
import type {
	sendUnaryData,
	ServerUnaryCall,
	ServiceError,
} from '@grpc/grpc-js';
import { getMockServer } from './test-lib/mockttp-server.ts';
import { mock } from 'node:test';
import { LOKI_HISTORY_TIMEOUT } from '../src/lib/config.ts';

const createLog = (
	extra: Partial<InternalDeviceLog> = {},
): InternalDeviceLog => {
	const nanoTimestamp = extra.nanoTimestamp ?? getNanoTimestamp();
	return {
		isStdErr: true,
		isSystem: true,
		message: `a log line`,
		nanoTimestamp,
		timestamp: Date.now(),
		...extra,
	};
};
const convertToOutputLog = (log: InternalDeviceLog): OutputDeviceLog => {
	const { nanoTimestamp, ...outputLog } = log;
	return {
		...outputLog,
		createdAt: Math.floor(Number(nanoTimestamp / 1000000n)),
	};
};

const createContext = (extra = {}): LogContext & LokiLogContext => {
	return {
		id: 1,
		uuid: '1',
		appId: '1',
		orgId: '1',
		retention_limit: 100,
		...extra,
	};
};

const start = Date.now();

const pushError = async (
	pusher: LokiPusher,
	streams: LokiStream[],
	deadline = Date.now() + 1000,
) => {
	try {
		await pusher.push('42', streams, deadline);
	} catch (err) {
		return err;
	}
	throw new Error('Expected the push to fail');
};

export default () => {
	describe('loki backend', () => {
		it('should successfully publish log', async () => {
			const loki = new LokiBackend();
			const response = await loki.publish(createContext(), [createLog()]);
			expect(response).to.be.not.null;
		});

		it('should store and retrieve device log', async () => {
			const loki = new LokiBackend();
			const ctx = createContext();
			const log = createLog();
			const response = await loki.publish(ctx, [_.clone(log)]);
			expect(response).to.be.not.null;
			const history = await loki.history(ctx, { count: 1000, start });
			expect(history.at(-1)).to.deep.equal(convertToOutputLog(log));
		});

		it('should push multiple logs with different labels and return in order', async function () {
			const loki = new LokiBackend();
			const ctx = createContext();
			const now = getNanoTimestamp();
			const logs = [
				createLog({ nanoTimestamp: now - 4n }),
				createLog({ nanoTimestamp: now - 3n }),
				createLog({ nanoTimestamp: now - 2n, isStdErr: false }),
				createLog({ nanoTimestamp: now - 1n, isStdErr: false }),
				createLog({ nanoTimestamp: now, isStdErr: false, isSystem: false }),
			];
			const response = await loki.publish(ctx, _.cloneDeep(logs));
			expect(response).to.be.not.null;
			const history = await loki.history(ctx, { count: 1000, start });
			expect(history.slice(-5)).to.deep.equal(logs.map(convertToOutputLog));
		});

		it('should de-duplicate multiple identical logs', async function () {
			const loki = new LokiBackend();
			const ctx = createContext();
			const log = createLog();
			const logs = [_.clone(log), _.clone(log), _.clone(log)];
			const response = await loki.publish(ctx, _.cloneDeep(logs));
			expect(response).to.be.not.null;
			const history = await loki.history(ctx, { count: 1000, start });
			expect(history[1].timestamp).to.not.equal(log.timestamp);
		});

		it('should subscribe and receive a published logs', async function () {
			const ctx = createContext();
			const loki = new LokiBackend();
			const log = createLog();
			const p = pTimeout(
				new Promise((resolve) => {
					loki.subscribe(ctx, resolve);
				}),
				{ milliseconds: 5000, message: 'Subscription did not receive log' },
			);
			await setTimeout(100); // wait for the subscription to connect
			await loki.publish(ctx, [_.clone(log)]);
			await p;
		});

		it('should subscribe and receive multiple published logs', async function () {
			const ctx = createContext({ belongs_to__application: 2 });
			const loki = new LokiBackend();
			const p = pTimeout(
				new Promise<void>((resolve) => {
					let countLogs = 0;
					loki.subscribe(ctx, () => {
						countLogs += 1;
						if (countLogs === 5) {
							resolve();
						}
					});
				}),
				{ milliseconds: 5000, message: 'Subscription did not receive logs' },
			);
			// let time pass after subscription so multiple logs with different times can be published
			await setTimeout(100);
			const now = getNanoTimestamp();
			const logs = [
				createLog({ nanoTimestamp: now - 4n }),
				createLog({ nanoTimestamp: now - 3n }),
				createLog({ nanoTimestamp: now - 2n, isStdErr: false }),
				createLog({ nanoTimestamp: now - 1n, isStdErr: false }),
				createLog({ nanoTimestamp: now, isStdErr: false, isSystem: false }),
			];
			await loki.publish(ctx, logs);
			await p;
		});
	});

	describe('loki push request encoding', () => {
		// The expected bytes were produced by serializing the same requests with google-protobuf (loki-grpc-client)
		const deviceMetadata = [{ name: 'device_id', value: '1' }];

		it('should encode a stream with one entry', () => {
			expect(
				encodePushRequest([
					{
						labels: '{fleet_id="1"}',
						entries: [
							{
								seconds: 1700000000,
								nanos: 123456789,
								line: '{"message":"a log line"}',
								structuredMetadata: deviceMetadata,
							},
						],
					},
				]).toString('hex'),
			).to.equal(
				'0a490a0e7b666c6565745f69643d2231227d12370a0b0880e2cfaa0610959aef3a12187b226d657373616765223a2261206c6f67206c696e65227d1a0e0a096465766963655f6964120131',
			);
		});

		it('should encode multiple streams, omitting empty fields and using multi-byte lengths', () => {
			expect(
				encodePushRequest([
					{
						labels: '{fleet_id="1"}',
						entries: [
							{
								seconds: 1700000000,
								nanos: 0,
								line: '',
								structuredMetadata: deviceMetadata,
							},
							{
								seconds: 1700000001,
								nanos: 1,
								line: 'ünïcödé 🎉',
								structuredMetadata: [
									{ name: 'device_id', value: '2' },
									{ name: 'service', value: 'main' },
								],
							},
						],
					},
					{
						labels: '{fleet_id="2"}',
						entries: [
							{
								seconds: 1,
								nanos: 999999999,
								line: 'x'.repeat(200),
								structuredMetadata: [],
							},
						],
					},
				]).toString('hex'),
			).to.equal(
				'0a690a0e7b666c6565745f69643d2231227d12180a060880e2cfaa061a0e0a096465766963655f6964120131123d0a080881e2cfaa0610011210c3bc6ec3af63c3b664c3a920f09f8e891a0e0a096465766963655f69641201321a0f0a077365727669636512046d61696e0ae8010a0e7b666c6565745f69643d2232227d12d5010a08080110ff93ebdc0312c801' +
					'78'.repeat(200),
			);
		});

		it('should encode an empty request', () => {
			expect(encodePushRequest([])).to.have.lengthOf(0);
		});
	});

	describe('loki http push', () => {
		it('should store and retrieve device logs pushed over HTTP', async () => {
			const loki = new LokiBackend({ pusher: createHttpPusher() });
			const ctx = createContext();
			const log = createLog({ message: 'pushed over HTTP' });
			await loki.publish(ctx, [_.clone(log)]);
			const history = await loki.history(ctx, { count: 1000, start });
			expect(history.at(-1)).to.deep.equal(convertToOutputLog(log));
		});

		it('should fail with the status and message of a push that Loki rejects', async () => {
			const pusher = createHttpPusher();
			const err = await pushError(pusher, [
				{
					labels: '{fleet_id=}',
					entries: [
						{
							seconds: Math.floor(Date.now() / 1000),
							nanos: 0,
							line: '{"message":"a log line"}',
							structuredMetadata: [],
						},
					],
				},
			]);
			expect(err).to.be.instanceOf(LokiHttpPushError);
			expect(err).to.have.property('code', 400);
			expect(err.message).to.match(/^Loki push failed with status 400: \S/);
			expect(pusher.errorLabel(err)).to.equal('HTTP_400');
			expect(pusher.isRetryable(err)).to.equal(false);
		});

		describe('requests', () => {
			// The mock server stands in for Loki's push API, to check the requests and set the responses
			const createMockPusher = () =>
				createHttpPusher({ host: '127.0.0.1', port: getMockServer().port });
			const forPush = () => getMockServer().forPost('/loki/api/v1/push').once();

			const streams: LokiStream[] = [
				{
					labels: '{fleet_id="1"}',
					entries: [
						{
							seconds: 1700000000,
							nanos: 1,
							line: '{"message":"a log line"}',
							structuredMetadata: [{ name: 'device_id', value: '1' }],
						},
					],
				},
			];

			it('should push snappy compressed protobuf to the push API', async () => {
				const endpoint = await forPush().thenReply(204);
				await createMockPusher().push('42', streams, Date.now() + 1000);
				const requests = await endpoint.getSeenRequests();
				expect(requests).to.have.lengthOf(1);
				const [{ path, headers, body }] = requests;
				expect(path).to.equal('/loki/api/v1/push');
				expect(headers).to.have.property(
					'content-type',
					'application/x-protobuf',
				);
				expect(headers).to.have.property('x-scope-orgid', '42');
				expect(uncompressSync(body.buffer)).to.deep.equal(
					encodePushRequest(streams),
				);
			});

			it('should treat Loki being unavailable as retryable', async () => {
				await forPush().thenReply(503);
				const pusher = createMockPusher();
				const err = await pushError(pusher, streams);
				expect(err).to.have.property('code', 503);
				expect(pusher.isRetryable(err)).to.equal(true);
				expect(pusher.isTimeout(err)).to.equal(false);
			});

			// The errors that Loki's distributor answers with a 500 when the stream's ingester can't take it
			for (const body of [
				'rpc error: code = Unknown desc = Ingester is shutting down',
				'at least 1 live replicas required, could only find 0 - unhealthy instances: 10.0.0.1:9095',
			]) {
				it(`should treat a 500 as retryable: ${body}`, async () => {
					await forPush().thenReply(500, body);
					const pusher = createMockPusher();
					const err = await pushError(pusher, streams);
					expect(err).to.be.instanceOf(LokiHttpPushError);
					expect(err).to.have.property('code', 500);
					expect(err.message).to.equal(
						`Loki push failed with status 500: ${body}`,
					);
					expect(pusher.errorLabel(err)).to.equal('HTTP_500');
					expect(pusher.isRetryable(err)).to.equal(true);
					expect(pusher.isTimeout(err)).to.equal(false);
				});
			}

			for (const statusCode of [400, 413, 429]) {
				it(`should not treat a ${statusCode} as retryable`, async () => {
					await forPush().thenReply(statusCode);
					const pusher = createMockPusher();
					const err = await pushError(pusher, streams);
					expect(err).to.have.property('code', statusCode);
					expect(pusher.isRetryable(err)).to.equal(false);
				});
			}

			it('should fail pushes that are still waiting for a response at the deadline', async () => {
				await forPush().thenTimeout();
				const pusher = createMockPusher();
				const err = await pushError(pusher, streams, Date.now() + 100);
				expect(err).to.have.property('code', 'ETIMEDOUT');
				expect(pusher.errorLabel(err)).to.equal('ETIMEDOUT');
				expect(pusher.isRetryable(err)).to.equal(false);
				expect(pusher.isTimeout(err)).to.equal(true);
			});

			// Publishes, expecting it to fail, and returns the error with the messages captured for it
			const publishWithConsoleErrorSpy = async (
				// Retries disabled whatever LOKI_RETRIES_ENABLED says, as a retried push would miss the `once` rules
				loki = new LokiBackend({
					pusher: createMockPusher(),
					retriesEnabled: false,
				}),
			) => {
				const consoleError = mock.method(console, 'error', () => {
					// Silence the expected error logs
				});
				try {
					await loki.publish(createContext(), [createLog()]);
				} catch (err) {
					// Only the publish's own captures, as the rest of the app may log errors meanwhile
					const captures = consoleError.mock.calls
						.map((call) => call.arguments)
						.filter(
							([, message]) =>
								typeof message === 'string' &&
								message.startsWith('Failed to publish logs'),
						);
					return {
						err,
						messages: captures.map(([, message]) => message),
						// The message of each captured error
						errorMessages: captures.map(([, , errorMessage]) => errorMessage),
					};
				} finally {
					consoleError.mock.restore();
				}
				throw new Error('Expected the publish to fail');
			};

			describe('publish errors', () => {
				it('should capture pushes that Loki rejects', async () => {
					await forPush().thenReply(500);
					const { err, messages } = await publishWithConsoleErrorSpy();
					expect(err).to.have.property(
						'message',
						'Failed to publish logs for device 1',
					);
					expect(messages).to.deep.equal([
						'Failed to publish logs for device 1',
					]);
				});

				it('should not capture pushes that time out', async () => {
					await forPush().thenTimeout();
					const { err, messages } = await publishWithConsoleErrorSpy(
						new LokiBackend({
							pusher: createMockPusher(),
							retriesEnabled: false,
							pushTimeout: 100,
						}),
					);
					expect(err).to.have.property(
						'message',
						'Failed to publish logs for device 1',
					);
					expect(messages).to.deep.equal([]);
				});
			});

			describe('retries', () => {
				// A Loki mock of its own, so that rules answering every push can be reset without affecting other specs
				const lokiMock = mockttp.getLocal();
				before(async () => {
					await lokiMock.start();
				});
				afterEach(() => {
					lokiMock.reset();
				});
				after(async () => {
					await lokiMock.stop();
				});
				const forLokiPush = () => lokiMock.forPost('/loki/api/v1/push');
				const createRetryingLoki = () =>
					new LokiBackend({
						pusher: createHttpPusher({
							host: '127.0.0.1',
							port: lokiMock.port,
						}),
						retriesEnabled: true,
						retriesMaxDuration: 450,
					});

				it('should retry pushes that fail with a 500 until they succeed', async () => {
					const failed = await forLokiPush()
						.once()
						.thenReply(
							500,
							'rpc error: code = Unknown desc = Ingester is shutting down',
						);
					const succeeded = await forLokiPush().once().thenReply(204);
					await createRetryingLoki().publish(createContext(), [createLog()]);
					expect(await failed.getSeenRequests()).to.have.lengthOf(1);
					expect(await succeeded.getSeenRequests()).to.have.lengthOf(1);
				});

				it('should keep retrying until retriesMaxDuration, with a last attempt then', async () => {
					const endpoint = await forLokiPush()
						.always()
						.thenReply(
							500,
							'rpc error: code = Unknown desc = Ingester is shutting down',
						);
					const startedAt = Date.now();
					const { err, messages, errorMessages } =
						await publishWithConsoleErrorSpy(createRetryingLoki());
					expect(err).to.have.property(
						'message',
						'Failed to publish logs for device 1',
					);
					expect(messages).to.deep.equal([
						'Failed to publish logs for device 1',
					]);
					// The captured error says what the last attempt failed with
					expect(errorMessages).to.deep.equal([
						'Backoff exceeded: Loki push failed with status 500: rpc error: code = Unknown desc = Ingester is shutting down',
					]);
					// Attempts at about 0, 100, 300 and 450 ms: the third wait (300 ms) is cut short to end at the 450 ms limit,
					// rather than being skipped (no attempt at the limit) or waited in full (an attempt at about 600 ms)
					const requests = await endpoint.getSeenRequests();
					expect(requests).to.have.length.of.at.least(3);
					const lastAttemptAt = Math.max(
						...requests.map(({ timingEvents }) => timingEvents.startTime),
					);
					// A little slack below the limit for timers rounded to the ms
					expect(lastAttemptAt - startedAt)
						.to.be.at.least(445)
						.and.below(590);
				});

				it('should not retry pushes that Loki rejects with a 4xx', async () => {
					const endpoint = await forLokiPush()
						.always()
						.thenReply(400, 'error parsing labels');
					const { err } =
						await publishWithConsoleErrorSpy(createRetryingLoki());
					expect(err).to.have.property(
						'message',
						'Failed to publish logs for device 1',
					);
					expect(await endpoint.getSeenRequests()).to.have.lengthOf(1);
				});
			});

			describe('tracing', () => {
				const requestCreatedChannel = 'http.client.request.created';

				// This relies on the context manager that index.js, mocha's entry point, registers: without one, contexts
				// aren't propagated and so tracing is never suppressed
				it('should push with tracing suppressed, so that the instrumentation of outgoing requests skips it', async () => {
					await forPush().thenReply(204);
					await getMockServer().forGet('/traced').once().thenReply(204);
					// The http.client.request.created channel is published to synchronously from http.request, in the
					// request's context, and is also how Sentry instruments outgoing requests
					const tracingSuppressedByPath = new Map<string, boolean>();
					const onRequestCreated = (message: unknown) => {
						const { request } = message as { request: http.ClientRequest };
						tracingSuppressedByPath.set(
							request.path,
							isTracingSuppressed(context.active()),
						);
					};
					diagnosticsChannel.subscribe(requestCreatedChannel, onRequestCreated);
					try {
						await createMockPusher().push('42', streams, Date.now() + 1000);
						// A request made after the push, which should still be traced
						await new Promise<void>((resolve, reject) => {
							http
								.get(
									{
										host: '127.0.0.1',
										port: getMockServer().port,
										path: '/traced',
									},
									(res) => {
										res.resume();
										res.on('end', resolve);
									},
								)
								.on('error', reject);
						});
					} finally {
						diagnosticsChannel.unsubscribe(
							requestCreatedChannel,
							onRequestCreated,
						);
					}
					expect(tracingSuppressedByPath.get('/loki/api/v1/push')).to.equal(
						true,
					);
					expect(tracingSuppressedByPath.get('/traced')).to.equal(false);
				});
			});
		});
	});

	describe('loki history requests', () => {
		// The mock server stands in for Loki's query API, to set the responses
		const createMockBackend = () =>
			new LokiBackend({ queryAddress: `127.0.0.1:${getMockServer().port}` });
		const forQuery = () =>
			getMockServer().forGet('/loki/api/v1/query_range').once();

		const historyError = async (loki: LokiBackend) => {
			try {
				await loki.history(createContext(), { count: 1000, start });
			} catch (err) {
				return err;
			}
			throw new Error('Expected fetching the history to fail');
		};

		it('should time out after LOKI_HISTORY_TIMEOUT', async () => {
			const timeout = new AbortController();
			const timeoutReason = new DOMException(
				'The operation was aborted due to timeout',
				'TimeoutError',
			);
			// Simulate the timeout firing once the request reaches Loki
			await forQuery().thenCallback(() => {
				timeout.abort(timeoutReason);
				return { statusCode: 200, json: { data: { result: [] } } };
			});

			const loki = createMockBackend();
			// The timeout is created synchronously, so the mock can be restored straight away,
			// before any other code gets to call `AbortSignal.timeout`
			const timeoutMock = mock.method(
				AbortSignal,
				'timeout',
				() => timeout.signal,
			);
			const errPromise = historyError(loki);
			timeoutMock.mock.restore();
			expect(timeoutMock.mock.calls.map((c) => c.arguments)).to.deep.equal([
				[LOKI_HISTORY_TIMEOUT],
			]);
			expect(await errPromise).to.equal(timeoutReason);
		});

		it('should fail with the status and body of an error response', async () => {
			await forQuery().thenReply(500, 'too many outstanding requests');
			const err = await historyError(createMockBackend());
			expect(err).to.be.instanceOf(Error);
			expect(err.message).to.equal(
				'Failed to fetch loki history, statusCode=500, body=too many outstanding requests',
			);
		});

		it('should fail when the response is not valid JSON', async () => {
			await forQuery().thenReply(200, 'not json', {
				'content-type': 'application/json',
			});
			const err = await historyError(createMockBackend());
			expect(err).to.be.instanceOf(Error);
			expect(err.message).to.match(/^Failed to read loki history response: /);
		});
	});

	describe('loki grpc push', () => {
		it('should fail pushes that are still connecting at the deadline as timeouts', async () => {
			// A server that accepts connections but never completes the HTTP/2 handshake, so the push can only end at
			// its deadline
			const sockets = new Set<net.Socket>();
			const server = net.createServer((socket) => sockets.add(socket));
			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			try {
				const pusher = createGrpcPusher({
					host: '127.0.0.1',
					port: (server.address() as net.AddressInfo).port,
				});
				const err = await pushError(pusher, [], Date.now() + 100);
				expect(err).to.have.property('code', status.DEADLINE_EXCEEDED);
				expect(pusher.errorLabel(err)).to.equal('DEADLINE_EXCEEDED');
				expect(pusher.isRetryable(err)).to.equal(false);
				expect(pusher.isTimeout(err)).to.equal(true);
			} finally {
				for (const socket of sockets) {
					socket.destroy();
				}
				server.close();
			}
		});

		describe('errors', () => {
			// A gRPC server standing in for Loki's push service, failing every push with the given status
			const withFailingPushServer = async (
				pushStatus: Partial<ServiceError>,
				fn: (pusher: LokiPusher) => Promise<void>,
			) => {
				const server = new Server();
				server.addService(
					{
						push: {
							path: '/logproto.Pusher/Push',
							requestStream: false,
							responseStream: false,
							requestDeserialize: (body: Buffer) => body,
							requestSerialize: (body: Buffer) => body,
							responseSerialize: () => Buffer.alloc(0),
							responseDeserialize: () => ({}),
						},
					},
					{
						push: (
							_call: ServerUnaryCall<Buffer, object>,
							callback: sendUnaryData<object>,
						) => {
							callback(pushStatus);
						},
					},
				);
				const port = await new Promise<number>((resolve, reject) => {
					server.bindAsync(
						'127.0.0.1:0',
						ServerCredentials.createInsecure(),
						(err, boundPort) => {
							if (err) {
								reject(err);
							} else {
								resolve(boundPort);
							}
						},
					);
				});
				try {
					await fn(createGrpcPusher({ host: '127.0.0.1', port }));
				} finally {
					server.forceShutdown();
				}
			};

			it('should treat UNKNOWN as retryable, as Loki answers that when the ingester is shutting down', async () => {
				await withFailingPushServer(
					{ code: status.UNKNOWN, details: 'Ingester is shutting down' },
					async (pusher) => {
						const err = await pushError(pusher, []);
						expect(err).to.have.property('code', status.UNKNOWN);
						expect(err).to.have.property(
							'details',
							'Ingester is shutting down',
						);
						expect(pusher.errorLabel(err)).to.equal('UNKNOWN');
						expect(pusher.isRetryable(err)).to.equal(true);
						expect(pusher.isTimeout(err)).to.equal(false);
					},
				);
			});

			it('should not treat a client error as retryable', async () => {
				// Loki answers client errors with their HTTP status as the gRPC code
				await withFailingPushServer(
					{ code: 400 as status, details: 'error parsing labels' },
					async (pusher) => {
						const err = await pushError(pusher, []);
						expect(err).to.have.property('code', 400);
						expect(pusher.isRetryable(err)).to.equal(false);
					},
				);
			});
		});
	});

	describe('loki push batching', () => {
		const ctx1 = createContext({ id: 101, uuid: '101' });
		const ctx2 = createContext({ id: 102, uuid: '102' });
		const otherOrgCtx = createContext({
			id: 103,
			uuid: '103',
			appId: '2',
			orgId: '2',
		});

		// Wraps the backend's push to record, or change, what it is asked to push
		const interceptPushes = (
			loki: LokiBackend,
			intercept?: (streams: LokiStream[]) => void,
		) => {
			const pushes: string[] = [];
			const backend = loki as any;
			const push = backend.push;
			backend.push = async (orgId: string, streams: LokiStream[]) => {
				pushes.push(`${orgId}:${streams.length}`);
				intercept?.(streams);
				await push(orgId, streams);
			};
			return pushes;
		};
		const lokiError = (code: number) =>
			Object.assign(new Error(`Loki error ${code}`), { code });

		it('should push the publishes of an organization made in the same tick together', async () => {
			const loki = new LokiBackend({ batchPushes: true });
			const pushes = interceptPushes(loki);
			const now = getNanoTimestamp();
			const log1 = createLog({ nanoTimestamp: now - 2n, message: 'batched 1' });
			const log2 = createLog({ nanoTimestamp: now - 1n, message: 'batched 2' });
			await Promise.all([
				loki.publish(ctx1, [_.clone(log1)]),
				loki.publish(ctx2, [_.clone(log2)]),
				loki.publish(otherOrgCtx, [createLog()]),
			]);
			expect(pushes).to.deep.equal(['1:2', '2:1']);
			const history1 = await loki.history(ctx1, { count: 1000, start });
			expect(history1.at(-1)).to.deep.equal(convertToOutputLog(log1));
			const history2 = await loki.history(ctx2, { count: 1000, start });
			expect(history2.at(-1)).to.deep.equal(convertToOutputLog(log2));
		});

		it('should start a new push when a batch would exceed the maximum size', async () => {
			const loki = new LokiBackend({ batchPushes: true, batchMaxBytes: 1 });
			const pushes = interceptPushes(loki);
			await Promise.all([
				loki.publish(ctx1, [createLog()]),
				loki.publish(ctx2, [createLog()]),
			]);
			expect(pushes).to.deep.equal(['1:1', '1:1']);
		});

		it('should fail every publish in a batch that fails', async () => {
			const loki = new LokiBackend({ batchPushes: true });
			const pushes = interceptPushes(loki, () => {
				throw lokiError(400);
			});
			const results = await Promise.allSettled([
				loki.publish(ctx1, [createLog()]),
				loki.publish(ctx2, [createLog()]),
			]);
			expect(results.map((result) => result.status)).to.deep.equal([
				'rejected',
				'rejected',
			]);
			expect(pushes).to.deep.equal(['1:2']);
		});
	});
};
