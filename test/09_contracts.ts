import { once } from 'node:events';
import { mock } from 'node:test';
import { PassThrough } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import {
	CONTRACT_FETCH_TIMEOUT,
	fetchContractsLocally,
	getContracts,
	removeContractDirectory,
} from '../src/features/contracts/contracts-directory.ts';
import { expect } from 'chai';
import { getMockServer } from './test-lib/mockttp-server.ts';
import { supertest } from './test-lib/supertest.ts';
import * as versions from './test-lib/versions.ts';
import {
	removeContractInterceptors,
	mockRepo,
	addContractInterceptors,
	tarballBuffer,
} from './test-lib/contracts-mock.ts';
import type { RepositoryInfo } from '../src/features/contracts/index.ts';
import { synchronizeContracts } from '../src/features/contracts/index.ts';
import { sbvrUtils, permissions } from '@balena/pinejs';
import type { DeviceType, DeviceTypeAlias } from '../src/balena-model.ts';
import { assertExists, waitFor } from './test-lib/common.ts';
import glob from 'fast-glob';
import os from 'node:os';

const contractRepository: RepositoryInfo = {
	owner: 'balena-io',
	name: 'contracts',
};

const contractsFixtureDir = fileURLToPath(
	new URL('./fixtures/contracts', import.meta.url),
);

const clearDeviceTypeResource = async () => {
	await sbvrUtils.api.resin.delete({
		resource: 'device_type_alias',
		passthrough: { req: permissions.root },
	});

	await sbvrUtils.api.resin.delete({
		resource: 'device_type',
		passthrough: { req: permissions.root },
	});
};

export default () => {
	versions.test((version, pineTest) => {
		const compareContractsToDb = async ({
			contract,
			db,
		}: {
			contract: string;
			db: string;
		}) => {
			const fromContracts = (await getContracts(contract))
				.map((x) => x.slug)
				.sort();
			const fromDb = (
				await supertest().get(`/${version}/${db}`).expect(200)
			).body.d
				.map((x: { slug: string }) => x.slug)
				.sort();

			expect(fromContracts).to.deep.equal(fromDb);
		};

		describe('contracts', () => {
			before(() => {
				removeContractInterceptors();
			});

			after(async () => {
				await removeContractDirectory();
				await clearDeviceTypeResource();

				addContractInterceptors();
				await synchronizeContracts([contractRepository]);
				// Reload the device-type fixtures, since after
				// synchronizeContracts() the DB IDs have changed.
				(await import('./test-lib/device-type.ts')).loadDefaultFixtures();
			});

			beforeEach(async () => {
				await removeContractDirectory();
			});

			describe('contract fetching', () => {
				it('should fetch the specified contracts repo locally', async () => {
					await mockRepo(contractRepository, 'base-contracts');
					await fetchContractsLocally([contractRepository]);
					const contracts = await getContracts('hw.device-type');

					expect(contracts).to.have.length(17);
					assertExists(
						contracts.find((contract) => contract.slug === 'raspberrypi3'),
					);
				});

				it('should merge multiple contracts repos', async () => {
					const otherContractRepository = {
						...contractRepository,
						name: 'other-contracts',
					};
					await mockRepo(contractRepository, 'base-contracts');
					await mockRepo(otherContractRepository);
					await fetchContractsLocally([
						contractRepository,
						otherContractRepository,
					]);
					const contracts = await getContracts('hw.device-type');

					expect(contracts).to.have.length(18);
					assertExists(
						contracts.find((contract) => contract.slug === 'other-contract-dt'),
					);
				});

				it('should normalize the assets included with the contracts', async () => {
					const otherContractRepository = {
						...contractRepository,
						name: 'other-contracts',
					};
					await mockRepo(contractRepository, 'base-contracts');
					await mockRepo(otherContractRepository);
					await fetchContractsLocally([
						contractRepository,
						otherContractRepository,
					]);

					const contracts = await getContracts('hw.device-type');
					const rpiContract = contracts.find(
						(contract) => contract.slug === 'raspberry-pi',
					);
					const rpi3Contract = contracts.find(
						(contract) => contract.slug === 'raspberrypi3',
					);
					const otherDtContract = contracts.find(
						(contract) => contract.slug === 'other-contract-dt',
					);

					expect(rpi3Contract?.assets?.logo).to.exist;
					expect(rpi3Contract?.assets?.logo.url).to.contain(
						'data:image/svg+xml;base64,',
					);
					expect(rpi3Contract?.assets?.logo.url).to.have.length(6850);

					expect(otherDtContract?.assets?.logo).to.exist;
					expect(otherDtContract?.assets?.logo.url).to.equal(
						'https://balena.io/logo.png',
					);

					expect(rpi3Contract?.aliases).to.deep.equal(
						['raspberrypi3'],
						'Should use the slug as an alias when there are none',
					);
					expect(rpiContract?.aliases?.slice().sort()).to.deep.equal(
						['raspberry-pi', 'raspberrypi'],
						'Should include the slug in the list of aliases',
					);
				});

				it('should fetch a contracts archive with padding after its end', async () => {
					// An uncompressed archive, padded with zero blocks after its
					// end-of-archive marker as `git archive` does
					const archive = await buffer(
						tar.create({ cwd: contractsFixtureDir }, ['base-contracts']),
					);
					const body = new PassThrough();
					body.write(Buffer.concat([archive, Buffer.alloc(19 * 512)]));
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenStream(200, body);

					try {
						const result = fetchContractsLocally([contractRepository]).then(
							() => undefined,
							(err: unknown) => err,
						);
						// Hold back the last block of padding until the extraction has had
						// time to reach the end of the archive, which is when the fetch used
						// to fail
						await Promise.race([result, setTimeout(500)]);
						body.end(Buffer.alloc(512));
						expect(await result).to.be.undefined;
					} finally {
						body.destroy();
					}

					const contracts = await getContracts('hw.device-type');
					expect(contracts).to.have.length(17);
				});

				it('should fail without crashing when the contracts download fails partway through', async () => {
					const archive = await buffer(
						tar.create({ gzip: true, cwd: contractsFixtureDir }, [
							'base-contracts',
						]),
					);
					// tar's built-in gzip codec threw an uncaught error after some of
					// these failures (see tar-gzip-codec.ts), so cut the download off at
					// several points
					for (let i = 0; i < 10; i++) {
						const body = new PassThrough();
						body.write(
							archive.subarray(0, Math.floor(archive.length * (0.5 + i / 20))),
						);
						await getMockServer()
							.forGet(
								`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
							)
							.forHostname('api.github.com')
							.once()
							.thenStream(200, body);

						const result = fetchContractsLocally([contractRepository]).then(
							() => undefined,
							(err: unknown) => err,
						);
						// Wait for mockttp to start sending the body, and for the client to
						// receive it, before failing the response, which mockttp then aborts
						await once(body, 'resume');
						await setTimeout(20);
						body.destroy(new Error('Connection reset'));
						expect(await result).to.be.instanceOf(Error);
					}
				});

				it('should time out fetching contracts after CONTRACT_FETCH_TIMEOUT', async () => {
					const timeout = new AbortController();
					const timeoutReason = new DOMException(
						'The operation was aborted due to timeout',
						'TimeoutError',
					);
					// Simulate the timeout firing once the request reaches the server
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenCallback(() => {
							timeout.abort(timeoutReason);
							return { statusCode: 500 };
						});

					// The timeout is created synchronously, so the mock can be restored straight away,
					// before any other code gets to call `AbortSignal.timeout`
					const timeoutMock = mock.method(
						AbortSignal,
						'timeout',
						() => timeout.signal,
					);
					// Handle the rejection straight away, so a failed assertion below can't leave it unhandled
					const errPromise = fetchContractsLocally([contractRepository]).then(
						() => undefined,
						(err: unknown) => err,
					);
					timeoutMock.mock.restore();
					expect(
						timeoutMock.mock.calls.map((call) => call.arguments),
					).to.deep.equal([[CONTRACT_FETCH_TIMEOUT]]);

					expect(await errPromise).to.equal(timeoutReason);
				});

				it('should cancel the response body when fetching contracts fails', async () => {
					// A body that never ends, so it can only be released by cancelling it
					const body = new PassThrough();
					body.write('Not Found');
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenStream(404, body);

					// Keep hold of the contracts responses, to check their bodies were released
					const responses: Response[] = [];
					const realFetch = globalThis.fetch;
					const fetchMock = mock.method(
						globalThis,
						'fetch',
						async (...args: Parameters<typeof fetch>) => {
							const response = await realFetch(...args);
							if (response.url.startsWith('https://api.github.com/')) {
								responses.push(response);
							}
							return response;
						},
					);
					let err;
					try {
						await fetchContractsLocally([contractRepository]);
					} catch (e) {
						err = e;
					} finally {
						fetchMock.mock.restore();
						body.destroy();
					}
					expect(err).to.be.instanceOf(Error);
					expect(err.message).to.equal(
						'Invalid response while fetching contracts: 404 Not Found',
					);
					expect(responses).to.have.lengthOf(1);
					expect(responses[0].status).to.equal(404);
					expect(responses[0].bodyUsed).to.equal(true);
				});

				it('should fail with the invalid response even if cancelling its body fails', async () => {
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenReply(404, 'Not Found');

					// Make cancelling the contracts response bodies fail, after actually cancelling them
					const realFetch = globalThis.fetch;
					const fetchMock = mock.method(
						globalThis,
						'fetch',
						async (...args: Parameters<typeof fetch>) => {
							const response = await realFetch(...args);
							const { body } = response;
							if (
								body != null &&
								response.url.startsWith('https://api.github.com/')
							) {
								const realCancel = body.cancel.bind(body);
								mock.method(body, 'cancel', async (reason?: unknown) => {
									await realCancel(reason);
									throw new Error('Failed to cancel the body');
								});
							}
							return response;
						},
					);
					let err;
					try {
						await fetchContractsLocally([contractRepository]);
					} catch (e) {
						err = e;
					} finally {
						fetchMock.mock.restore();
					}
					expect(err).to.be.instanceOf(Error);
					expect(err.message).to.equal(
						'Invalid response while fetching contracts: 404 Not Found',
					);
				});

				it('should abort the download when the contracts archive is invalid', async () => {
					const tarballUrl = `https://api.github.com/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`;
					// A body that never ends, so the download only stops if the client
					// aborts it. It is a gzip header followed by a deflate block of the
					// reserved type, so the extraction fails as soon as it reads it
					// (tar only reports other invalid archives once the input ends).
					const body = new PassThrough();
					body.write(
						Buffer.concat([
							Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0x03]),
							Buffer.alloc(4096, 0x07),
						]),
					);
					const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
					// mockttp has no way to remove a listener, but resolving an already
					// resolved promise in later tests is harmless
					await getMockServer().on('abort', (req) => {
						if (req.url === tarballUrl) {
							aborted.resolve();
						}
					});
					await getMockServer()
						.forGet(new URL(tarballUrl).pathname)
						.forHostname('api.github.com')
						.once()
						.thenStream(200, body);

					try {
						let err;
						try {
							await fetchContractsLocally([contractRepository]);
						} catch (e) {
							err = e;
						}
						expect(err).to.be.instanceOf(Error);
						expect(err).to.have.property('code', 'Z_DATA_ERROR');
						// Times out unless the download was aborted
						await aborted.promise;
					} finally {
						body.destroy();
					}
				});

				it('should keep the previous contracts when a download fails part way', async () => {
					await mockRepo(contractRepository, 'base-contracts');
					await fetchContractsLocally([contractRepository]);

					// The updated contracts uncompressed and without the end-of-archive marker, on a body that never
					// ends, so that all of their files get extracted while the download carries on until it times out
					const archive = await tarballBuffer('updated-base-contracts', {
						gzip: false,
					});
					let archiveEnd = archive.length;
					while (archiveEnd > 0 && archive[archiveEnd - 1] === 0) {
						archiveEnd--;
					}
					const body = new PassThrough();
					body.write(archive.subarray(0, Math.ceil(archiveEnd / 512) * 512));
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenStream(200, body);

					const timeout = new AbortController();
					const timeoutReason = new DOMException(
						'The operation was aborted due to timeout',
						'TimeoutError',
					);
					const timeoutMock = mock.method(
						AbortSignal,
						'timeout',
						() => timeout.signal,
					);
					const errPromise = fetchContractsLocally([contractRepository]).then(
						() => undefined,
						(err: unknown) => err,
					);
					timeoutMock.mock.restore();
					try {
						// Wait for the new device type to be extracted, wherever it's extracted to
						await waitFor({
							checkFn: async () =>
								(
									await glob(
										`${os.tmpdir()}/contracts{,-download-*}/**/hw.device-type/new-dt/contract.json`,
									)
								).length > 0,
						});
						timeout.abort(timeoutReason);
						expect(await errPromise).to.equal(timeoutReason);
					} finally {
						body.destroy();
					}

					const contracts = await getContracts('hw.device-type');
					expect(contracts).to.have.length(17);
					expect(contracts.find(({ slug }) => slug === 'new-dt')).to.equal(
						undefined,
					);
				});

				it('should stop the other downloads when fetching one repo fails', async () => {
					const otherContractRepository = {
						...contractRepository,
						name: 'other-contracts',
					};
					const otherPath = `/repos/${otherContractRepository.owner}/${otherContractRepository.name}/tarball/`;
					const otherRequested: PromiseWithResolvers<void> =
						Promise.withResolvers();
					const otherAborted: PromiseWithResolvers<void> =
						Promise.withResolvers();
					await getMockServer().on('request-initiated', (req) => {
						if (req.path === otherPath) {
							otherRequested.resolve();
						}
					});
					await getMockServer().on('abort', (req) => {
						if (req.path === otherPath) {
							otherAborted.resolve();
						}
					});
					// Fail only once the other download has started
					await getMockServer()
						.forGet(
							`/repos/${contractRepository.owner}/${contractRepository.name}/tarball/`,
						)
						.forHostname('api.github.com')
						.once()
						.thenCallback(async () => {
							await otherRequested.promise;
							return { statusCode: 404 };
						});
					// A download that never ends, so it only stops if it's aborted
					const body = new PassThrough();
					body.write((await tarballBuffer('other-contracts')).subarray(0, 100));
					await getMockServer()
						.forGet(otherPath)
						.forHostname('api.github.com')
						.once()
						.thenStream(200, body);

					try {
						let err;
						try {
							await fetchContractsLocally([
								contractRepository,
								otherContractRepository,
							]);
						} catch (e) {
							err = e;
						}
						expect(err).to.be.instanceOf(Error);
						expect(err.message).to.equal(
							'Invalid response while fetching contracts: 404 Not Found',
						);
						// The client closes the other download's connection, rather than leaving it running
						await otherAborted.promise;
					} finally {
						body.destroy();
					}
				});

				it('should update data as the contracts change', async () => {
					await mockRepo(contractRepository, 'base-contracts');
					await fetchContractsLocally([contractRepository]);

					// A new device type was added, and the fin contract was modified in the updated contracts tarball.
					await mockRepo(contractRepository, 'updated-base-contracts');
					await fetchContractsLocally([contractRepository]);

					const contracts = await getContracts('hw.device-type');

					const newDt = contracts.find(
						(dbDeviceType) => dbDeviceType.slug === 'new-dt',
					);
					const finDt = contracts.find(
						(dbDeviceType) => dbDeviceType.slug === 'fincm3',
					);

					expect(contracts).to.have.length(18);
					assertExists(newDt);
					expect(finDt).to.have.property('name', 'Fin');
				});
			});

			describe('contract synchronization', () => {
				before(async function () {
					await clearDeviceTypeResource();
				});

				it('should write the set contract data to the DB', async () => {
					await mockRepo(contractRepository, 'base-contracts');
					await synchronizeContracts([contractRepository]);
					await Promise.all(
						[
							{ contract: 'hw.device-type', db: 'device_type' },
							{ contract: 'arch.sw', db: 'cpu_architecture' },
							{ contract: 'hw.device-family', db: 'device_family' },
							{ contract: 'hw.device-manufacturer', db: 'device_manufacturer' },
						].map(compareContractsToDb),
					);
				});

				it('should update the DB data once a contract changes', async () => {
					await mockRepo(contractRepository, 'base-contracts');
					await synchronizeContracts([contractRepository]);

					await mockRepo(contractRepository, 'updated-base-contracts');
					await synchronizeContracts([contractRepository]);

					const contracts = await getContracts('hw.device-type');

					const finDtContract = contracts.find(
						(dbDeviceType) => dbDeviceType.slug === 'fincm3',
					);

					const { body: dbDeviceTypes } = await pineTest
						.get<
							Array<
								DeviceType['Read'] & {
									device_type_alias: Array<
										Pick<DeviceTypeAlias['Read'], 'is_referenced_by__alias'>
									>;
								}
							>
						>({
							resource: 'device_type',
							options: {
								$select: ['slug', 'name', 'contract'],
								$expand: {
									device_type_alias: {
										$select: 'is_referenced_by__alias',
									},
								},
							},
						} as const)
						.expect(200);

					const newDt = dbDeviceTypes.find(
						(dbDeviceType) => dbDeviceType.slug === 'new-dt',
					);
					const finDt = dbDeviceTypes.find(
						(dbDeviceType) => dbDeviceType.slug === 'fincm3',
					);
					const rpiDt = dbDeviceTypes.find(
						(dbDeviceType) => dbDeviceType.slug === 'raspberry-pi',
					);

					expect(dbDeviceTypes).to.have.length(18);
					assertExists(newDt);
					expect(finDt).to.have.property('name', 'Fin');
					expect(finDt).to.have.deep.property(
						'contract',
						JSON.parse(JSON.stringify(finDtContract)),
					);

					assertExists(rpiDt);
					expect(rpiDt)
						.to.have.property('device_type_alias')
						.that.is.an('array');
					expect(
						rpiDt.device_type_alias
							.map((a) => a.is_referenced_by__alias)
							.sort(),
					).to.deep.equal(['raspberry-pi', 'raspberrypi']);
				});
			});
		});
	});
};
