import { sbvrUtils, permissions } from '@balena/pinejs';
import * as fixtures from './test-lib/fixtures.ts';
import _ from 'lodash';
import { expect } from 'chai';
import * as versions from './test-lib/versions.ts';

import { supertest } from './test-lib/supertest.ts';
import { itExpectsError } from './test-lib/common.ts';
import { mock } from 'node:test';
import { PassThrough } from 'node:stream';
import { getMockServer } from './test-lib/mockttp-server.ts';
import {
	getDeviceTypeJsonFromAsset,
	getProxiedDeviceTypeJsons,
} from '../src/features/device-types/device-types-list.ts';
import { EXTERNAL_HTTP_TIMEOUT_MS } from '../src/lib/config.ts';
// All of these test device types are not part of the contracts, so we have to include them manually until we stop syncing with S3.
const addFakeDeviceTypes = () => {
	let fakeDeviceTypeIds: number[];

	before(async () => {
		const rootApi = sbvrUtils.api.resin.clone({
			passthrough: {
				req: permissions.root,
			},
		});

		fakeDeviceTypeIds = await Promise.all(
			[
				'dt-with-ignored-release',
				'dt-with-403-ignore-file-release',
				'dt-with-empty-device-type-json-release',
				'dt-with-404-device-type-json-release',
				'dt-with-500-ignore-file-release',
				'dt-with-500-device-type-json-release',
				'dt-with-no-valid-releases',
				'dt-with-release-asset',
			].map(async (slug, i) => {
				const deviceType = await rootApi.post({
					resource: 'device_type',
					body: {
						id: 990 + i,
						slug,
						name: slug,
						is_of__cpu_architecture: 1,
					},
				});

				await Promise.all(
					[slug, `${slug}-alias`].map(async (alias) => {
						await rootApi.post({
							resource: 'device_type_alias',
							options: { returnResource: false },
							body: {
								device_type: deviceType.id,
								is_referenced_by__alias: alias,
							},
						});
					}),
				);

				return deviceType.id;
			}),
		);
	});

	after(async () => {
		const rootApi = sbvrUtils.api.resin.clone({
			passthrough: {
				req: permissions.root,
			},
		});

		// Applications referencing these fake DTs must be deleted before the DTs
		// themselves, otherwise the FK constraint blocks the device_type delete.
		await rootApi.delete({
			resource: 'application',
			options: {
				$filter: {
					is_for__device_type: { $in: fakeDeviceTypeIds },
				},
			},
		});

		await rootApi.delete({
			resource: 'device_type_alias',
			options: {
				$filter: {
					device_type: { $in: fakeDeviceTypeIds },
				},
			},
		});

		await rootApi.delete({
			resource: 'device_type',
			options: {
				$filter: {
					id: { $in: fakeDeviceTypeIds },
				},
			},
		});
	});
};

export default () => {
	versions.test((version) => {
		describe('device type resource', () => {
			it('should succeed to return a result', async () => {
				const res = await supertest()
					.get(`/${version}/device_type`)
					.expect(200);
				expect(res.body.d).to.be.an('array');
				for (const deviceType of res.body.d) {
					expect(deviceType).to.be.an('object');
					expect(deviceType).to.have.property('slug').that.is.a('string');
					expect(deviceType).to.have.property('name').that.is.a('string');
				}

				expect(res.body.d).to.have.property('length', 17);
			});
		});
	});

	describe('device type endpoints', () => {
		addFakeDeviceTypes();

		let fx: fixtures.Fixtures;
		before(async () => {
			fx = await fixtures.load('02-device-types');
		});
		after(async () => {
			await fixtures.clean(fx);
		});

		describe('/device-types/v1', () => {
			it('should succeed to return a result', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				for (const deviceType of res.body) {
					expect(deviceType).to.be.an('object');
					expect(deviceType).to.have.property('slug').that.is.a('string');
					if (deviceType.slug !== 'edge') {
						expect(deviceType).to.have.property('version').that.is.a('number');
					}
					if (_.has(deviceType, 'aliases')) {
						expect(deviceType).to.have.property('aliases').that.is.an('array');
					}
					expect(deviceType).to.have.property('name').that.is.a('string');
					expect(deviceType).to.have.property('arch').that.is.a('string');
					expect(deviceType).to.have.property('state').that.is.a('string');
					expect(deviceType).to.have.property('buildId').that.is.a('string');
				}
			});

			it('should omit releases that have an IGNORE file', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-ignored-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should omit releases that have an IGNORE file that gives an unauthorized error', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-403-ignore-file-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should omit releases that have an empty device-type.json', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-empty-device-type-json-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should omit releases that do not have a device-type.json', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-404-device-type-json-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should succeed and omit releases that the retrieval of the IGNORE file fails', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-500-ignore-file-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should succeed and omit releases that the retrieval of device-type.json fails', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-500-device-type-json-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should succeed and omit device types whose details fail to be retrieved', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-500-device-type-json-release',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('buildId', '2.0.1+rev1.prod');
			});

			it('should not contain device types with no valid releases', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const emptyDeviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-no-valid-releases',
				);
				expect(emptyDeviceType).to.be.undefined;
			});

			it('should not contain device types whose details fail to be retrieved', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const emptyDeviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-failing-listing',
				);
				expect(emptyDeviceType).to.be.undefined;
			});

			it('should return a proper result', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				expect(res.body).to.have.property('length', 19);
				const rpi3config = _.find(
					res.body,
					({ slug }) => slug === 'raspberrypi3',
				);
				expect(rpi3config).to.be.an('object');
				expect(rpi3config).to.have.property('buildId', '2.19.0+rev1.prod');
			});

			it('should serve a device type whose device-type.json comes from a release asset', async () => {
				const res = await supertest().get('/device-types/v1').expect(200);
				expect(res.body).to.be.an('array');
				const deviceType = _.find(
					res.body,
					({ slug }) => slug === 'dt-with-release-asset',
				);
				expect(deviceType).to.be.an('object');
				expect(deviceType).to.have.property('name', 'DT With Release Asset');
				expect(deviceType).to.have.property('arch', 'amd64');
				expect(deviceType).to.have.property('state', 'RELEASED');
				expect(deviceType).to.have.property('buildId').that.is.a('string');
				expect(deviceType)
					.to.have.property('aliases')
					.that.deep.equals([
						'dt-with-release-asset',
						'dt-with-release-asset-alias',
					]);
			});
		});

		describe('/device-types/v1/:deviceType', () => {
			it('should return a proper result', async () => {
				const res = await supertest()
					.get('/device-types/v1/raspberrypi3')
					.expect(200);
				expect(res.body).to.be.an('object');
				expect(res.body).to.have.property('slug', 'raspberrypi3');
				expect(res.body).to.have.property('version', 1);
				expect(res.body)
					.to.have.property('aliases')
					.that.deep.equals(['raspberrypi3']);
				expect(res.body).to.have.property('name', 'Raspberry Pi 3');
				expect(res.body).to.have.property('arch', 'armv7hf');
				expect(res.body).to.have.property('state', 'RELEASED');
				expect(res.body).to.have.property('buildId', '2.19.0+rev1.prod');
			});

			it('should show devices types for aliases as well', async () => {
				const res = await supertest()
					.get('/device-types/v1/raspberrypi')
					.expect(200);
				expect(res.body).to.be.an('object');
				expect(res.body).to.have.property('slug', 'raspberry-pi');
				expect(res.body).to.have.property('version', 1);
				expect(res.body)
					.to.have.property('aliases')
					.that.deep.equals(['raspberrypi']);
				expect(res.body).to.have.property('name', 'Raspberry Pi (v1 and Zero)');
				expect(res.body).to.have.property('arch', 'rpi');
				expect(res.body).to.have.property('state', 'RELEASED');
				expect(res.body).to.have.property('buildId', '2.19.0+rev1.prod');
			});

			it('should return the device-type.json sourced from the release asset', async () => {
				const res = await supertest()
					.get('/device-types/v1/dt-with-release-asset')
					.expect(200);
				expect(res.body).to.be.an('object');
				expect(res.body).to.have.property('slug', 'dt-with-release-asset');
				expect(res.body).to.have.property('version', 1);
				expect(res.body).to.have.property('name', 'DT With Release Asset');
				expect(res.body).to.have.property('arch', 'amd64');
				expect(res.body).to.have.property('state', 'RELEASED');
				expect(res.body)
					.to.have.property('aliases')
					.that.deep.equals([
						'dt-with-release-asset',
						'dt-with-release-asset-alias',
					]);
				expect(res.body).to.have.nested.property('yocto.machine');
			});

			it('should resolve an alias to the device-type.json from the release asset', async () => {
				const res = await supertest()
					.get('/device-types/v1/dt-with-release-asset-alias')
					.expect(200);
				expect(res.body).to.be.an('object');
				expect(res.body).to.have.property('slug', 'dt-with-release-asset');
				expect(res.body).to.have.property('name', 'DT With Release Asset');
				expect(res.body).to.have.property('arch', 'amd64');
			});

			it('should include the logoUrl only when an icon is available', async () => {
				const { body: rpi3Config } = await supertest()
					.get('/device-types/v1/raspberrypi3')
					.expect(200);
				expect(rpi3Config).to.have.property(
					'logoUrl',
					'https://files_host.com/images/raspberrypi3/2.19.0%2Brev1.prod/logo.svg',
				);

				const { body: rpiConfig } = await supertest()
					.get('/device-types/v1/raspberry-pi')
					.expect(200);
				expect(rpiConfig).to.not.have.property('logoUrl');
			});
		});

		describe('/device-types/v1/:deviceType/images/:version/download-size', () => {
			it('should return the file size estimate of an OS release by summing the .deflate files', async () => {
				const res = await supertest()
					.get('/device-types/v1/generic-amd64/images/2.112.0/download-size')
					.expect(200);
				expect(res.body).to.deep.equal({ size: 865186311 });
			});

			it('should return the file size estimate of an OS release with a revision and variant by summing the .deflate files', async () => {
				const res = await supertest()
					.get(
						'/device-types/v1/raspberrypi3/images/2.19.0%2Brev1.prod/download-size',
					)
					.expect(200);
				expect(res.body).to.deep.equal({ size: 148267593 });
			});

			it('should return the file size estimate of a draft OS release w/o a rev part using the "eventually final" semver', async () => {
				expect(fx.releases.releaseAmd64_2_112_12).to.have.property(
					'is_final',
					false,
				);
				const res = await supertest()
					.get('/device-types/v1/generic-amd64/images/2.112.12/download-size')
					.expect(200);
				expect(res.body).to.deep.equal({ size: 865209802 });
			});

			it('should return the file size estimate of a draft OS release with a rev part using the "eventually final" semver', async () => {
				expect(fx.releases.releaseAmd64_2_112_12_rev1).to.have.property(
					'is_final',
					false,
				);
				const res = await supertest()
					.get(
						'/device-types/v1/generic-amd64/images/2.112.12%2Brev1/download-size',
					)
					.expect(200);
				expect(res.body).to.deep.equal({ size: 865221509 });
			});

			// TODO: We should add support for this
			itExpectsError(
				'should return the file size estimate of a draft OS release using the raw_version',
				async () => {
					const res = await supertest()
						.get(
							`/device-types/v1/generic-amd64/images/${fx.releases.releaseAmd64_2_112_12.raw_version}/download-size`,
						)
						.expect(200);
					expect(res.body).to.deep.equal({ size: 865209802 });
				},
				(err) =>
					err.message.includes(
						`Device generic-amd64 not found for ${fx.releases.releaseAmd64_2_112_12.raw_version} version`,
					),
			);

			it('should return the file size estimate of an OS release that also includes .deflate.enc files', async () => {
				const res = await supertest()
					.get('/device-types/v1/generic-amd64/images/6.8.1/download-size')
					.expect(200);
				expect(res.body).to.deep.equal({ size: 1117921014 });
			});

			it('should return the file size estimate of an OS release that has release_assets and no S3 artifacts, counting only the .deflate files', async () => {
				const res = await supertest()
					.get('/device-types/v1/generic-amd64/images/6.8.0/download-size')
					.expect(200);
				expect(res.body).to.deep.equal({ size: 1106214629 });
			});

			it('should return the file size estimate of the latest OS release', async () => {
				const resLatest = await supertest()
					.get('/device-types/v1/generic-amd64/images/latest/download-size')
					.expect(200);
				const resSpecificVersion = await supertest()
					.get('/device-types/v1/generic-amd64/images/6.8.1/download-size')
					.expect(200);
				expect(resLatest.body).to.deep.equal(resSpecificVersion.body);
				expect(resLatest.body).to.deep.equal({ size: 1117921014 });
			});
		});
	});

	describe('fetching device type jsons', () => {
		// Make the call with a mocked `AbortSignal.timeout`, which is restored straight away so that
		// only timeouts created synchronously by the call itself get the returned signal
		const callWithMockedTimeout = <T>(
			signal: AbortSignal,
			fn: () => Promise<T>,
		) => {
			const timeoutMock = mock.method(AbortSignal, 'timeout', () => signal);
			// Handle the rejection straight away, so a failed assertion on the timeouts can't leave it unhandled
			const errPromise = fn().then(
				() => undefined,
				(err: unknown) => err,
			);
			timeoutMock.mock.restore();
			return {
				errPromise,
				timeouts: timeoutMock.mock.calls.map((call) => call.arguments[0]),
			};
		};

		// Make the call with the responses of `fetch` from the mock server captured, to check what happened to their bodies
		// Optionally make cancelling their bodies fail, after actually cancelling them
		const callCapturingResponses = async <T>(
			fn: () => Promise<T>,
			{ failCancel = false } = {},
		) => {
			const responses: Response[] = [];
			const realFetch = globalThis.fetch;
			const fetchMock = mock.method(
				globalThis,
				'fetch',
				async (...args: Parameters<typeof fetch>) => {
					const response = await realFetch(...args);
					if (response.url.startsWith(getMockServer().url)) {
						responses.push(response);
						const { body } = response;
						if (failCancel && body != null) {
							const realCancel = body.cancel.bind(body);
							mock.method(body, 'cancel', async (reason?: unknown) => {
								await realCancel(reason);
								throw new Error('Failed to cancel the body');
							});
						}
					}
					return response;
				},
			);
			let err;
			try {
				await fn();
			} catch (e) {
				err = e;
			} finally {
				fetchMock.mock.restore();
			}
			return { err, responses };
		};

		// A response body that never ends, so it can only be released by cancelling it
		const neverEndingBody = () => {
			const body = new PassThrough();
			body.write('Internal error');
			return body;
		};

		describe('from release assets', () => {
			it('should fail with the error response even if cancelling its body fails', async () => {
				await getMockServer()
					.forGet('/asset/device-type.json')
					.once()
					.thenReply(500, 'Internal error');
				const { err } = await callCapturingResponses(
					() =>
						getDeviceTypeJsonFromAsset(
							getMockServer().urlFor('/asset/device-type.json'),
						),
					{ failCancel: true },
				);
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'Failed to retrieve device type json from release asset',
				);
			});

			it('should cancel the response body when the fetch fails', async () => {
				const body = neverEndingBody();
				await getMockServer()
					.forGet('/asset/device-type.json')
					.once()
					.thenStream(500, body);
				const { err, responses } = await callCapturingResponses(() =>
					getDeviceTypeJsonFromAsset(
						getMockServer().urlFor('/asset/device-type.json'),
					),
				);
				body.destroy();
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.equal(
					'Failed to retrieve device type json from release asset',
				);
				expect(responses).to.have.lengthOf(1);
				expect(responses[0].status).to.equal(500);
				expect(responses[0].bodyUsed).to.equal(true);
			});

			it('should return the device-type.json of the asset', async () => {
				await getMockServer()
					.forGet('/asset/device-type.json')
					.once()
					.thenJson(200, { slug: 'asset-dt' });
				expect(
					await getDeviceTypeJsonFromAsset(
						getMockServer().urlFor('/asset/device-type.json'),
					),
				).to.deep.equal({ slug: 'asset-dt' });
			});

			it('should time out after EXTERNAL_HTTP_TIMEOUT_MS', async () => {
				const timeout = new AbortController();
				const timeoutReason = new DOMException(
					'The operation was aborted due to timeout',
					'TimeoutError',
				);
				// Simulate the timeout firing once the request reaches the server
				await getMockServer()
					.forGet('/asset/device-type.json')
					.once()
					.thenCallback(() => {
						timeout.abort(timeoutReason);
						return { statusCode: 200, json: { slug: 'asset-dt' } };
					});

				const { errPromise, timeouts } = callWithMockedTimeout(
					timeout.signal,
					() =>
						getDeviceTypeJsonFromAsset(
							getMockServer().urlFor('/asset/device-type.json'),
						),
				);
				expect(timeouts).to.deep.equal([EXTERNAL_HTTP_TIMEOUT_MS]);
				expect(await errPromise).to.equal(timeoutReason);
			});
		});

		describe('from DEVICE_TYPES_V1_PROXY_URL', () => {
			it('should fail with the error response even if cancelling its body fails', async () => {
				await getMockServer()
					.forGet('/device-types/v1')
					.once()
					.thenReply(500, 'Internal error');
				const { err } = await callCapturingResponses(
					() =>
						getProxiedDeviceTypeJsons(
							getMockServer().urlFor('/device-types/v1'),
						),
					{ failCancel: true },
				);
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.match(/^Failed to retrieve device types from /);
			});

			it('should cancel the response body when the fetch fails', async () => {
				const body = neverEndingBody();
				await getMockServer()
					.forGet('/device-types/v1')
					.once()
					.thenStream(500, body);
				const { err, responses } = await callCapturingResponses(() =>
					getProxiedDeviceTypeJsons(getMockServer().urlFor('/device-types/v1')),
				);
				body.destroy();
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.match(/^Failed to retrieve device types from /);
				expect(responses).to.have.lengthOf(1);
				expect(responses[0].status).to.equal(500);
				expect(responses[0].bodyUsed).to.equal(true);
			});

			it('should return the upstream device types by slug', async () => {
				await getMockServer()
					.forGet('/device-types/v1')
					.once()
					.thenJson(200, [{ slug: 'dt-a' }, { slug: 'dt-b' }]);
				expect(
					await getProxiedDeviceTypeJsons(
						getMockServer().urlFor('/device-types/v1'),
					),
				).to.deep.equal({
					'dt-a': { slug: 'dt-a' },
					'dt-b': { slug: 'dt-b' },
				});
			});

			it('should reject a non-array response', async () => {
				await getMockServer()
					.forGet('/device-types/v1')
					.once()
					.thenJson(200, { slug: 'dt-a' });
				let err;
				try {
					await getProxiedDeviceTypeJsons(
						getMockServer().urlFor('/device-types/v1'),
					);
				} catch (e) {
					err = e;
				}
				expect(err).to.be.instanceOf(Error);
				expect(err.message).to.match(/non-array device types response/);
			});

			it('should time out after EXTERNAL_HTTP_TIMEOUT_MS', async () => {
				const timeout = new AbortController();
				const timeoutReason = new DOMException(
					'The operation was aborted due to timeout',
					'TimeoutError',
				);
				// Simulate the timeout firing once the request reaches the server
				await getMockServer()
					.forGet('/device-types/v1')
					.once()
					.thenCallback(() => {
						timeout.abort(timeoutReason);
						return { statusCode: 200, json: [] };
					});

				const { errPromise, timeouts } = callWithMockedTimeout(
					timeout.signal,
					() =>
						getProxiedDeviceTypeJsons(
							getMockServer().urlFor('/device-types/v1'),
						),
				);
				expect(timeouts).to.deep.equal([EXTERNAL_HTTP_TIMEOUT_MS]);
				expect(await errPromise).to.equal(timeoutReason);
			});
		});
	});
};
