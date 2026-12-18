import { mock } from 'node:test';
import { expect } from 'chai';
import { connectDeviceAndWaitForUpdate } from './test-lib/connect-device-and-wait.ts';
import * as fakeDevice from './test-lib/fake-device.ts';
import type { UserObjectParam } from './test-lib/supertest.ts';
import * as versions from './test-lib/versions.ts';
import * as fixtures from './test-lib/fixtures.ts';
import { getUnhandledRejections, waitFor } from './test-lib/common.ts';
import type { Application } from '../src/balena-model.ts';
import { permissions, sbvrUtils } from '@balena/pinejs';
import type { PineTest } from 'pinejs-client-supertest';

const { api } = sbvrUtils;

export default () => {
	versions.test((version, pineTest) => {
		describe(`Supervisor notification`, () => {
			let fx: fixtures.Fixtures;
			let admin: UserObjectParam;
			let pineUser: PineTest;
			let app1: Application['Read'];
			let device: fakeDevice.Device;

			before(async () => {
				fx = await fixtures.load('20-supervisor-notification');

				admin = fx.users.admin;
				app1 = fx.applications.app1;
				pineUser = pineTest.clone({
					passthrough: { user: admin },
				});

				// create a new device in this test application...
				device = await fakeDevice.provisionDevice(
					admin,
					app1.id,
					'balenaOS 2.42.0+rev1',
					'9.11.1',
				);
			});

			after(async () => {
				await fixtures.clean(fx);
			});

			for (const { resource, getNaturalKey } of [
				{
					resource: 'application_environment_variable',
					getNaturalKey: () => ({
						application: app1.id,
						name: 'testAppVar',
					}),
				},
				{
					resource: 'device_environment_variable',
					getNaturalKey: () => ({
						device: device.id,
						name: 'testDeviceVar',
					}),
				},
			]) {
				it(`should notify the supervisor after adding a ${resource}`, async function () {
					await connectDeviceAndWaitForUpdate(
						device.uuid,
						version,
						async () => {
							await pineUser
								.post({
									resource,
									body: {
										...getNaturalKey(),
										value: 'valueFromPOST',
									},
								})
								.expect(201);
						},
					);
				});

				it(`should notify the supervisor after modifying a ${resource}`, async function () {
					await connectDeviceAndWaitForUpdate(
						device.uuid,
						version,
						async () => {
							await pineUser
								.patch({
									resource,
									id: getNaturalKey(),
									body: {
										value: 'valueFromPATCH',
									},
								})
								.expect(200);
						},
					);
				});

				it(`should notify the supervisor deleting modifying a ${resource}`, async function () {
					await connectDeviceAndWaitForUpdate(
						device.uuid,
						version,
						async () => {
							await pineUser
								.delete({
									resource,
									id: getNaturalKey(),
								})
								.expect(200);
						},
					);
				});
			}

			it('should not leave an unhandled rejection when it fails to look up the devices to notify', async function () {
				const originalReadTransaction = sbvrUtils.db.readTransaction;
				let failedLookups = 0;
				const readTransaction = mock.method(
					sbvrUtils.db,
					'readTransaction',
					function (
						this: typeof sbvrUtils.db,
						...args: Parameters<typeof originalReadTransaction>
					) {
						// Only fail the hook's lookup, which it runs in the background after the request's transaction
						if (new Error().stack?.includes('/hooks/vars-update-trigger.ts:')) {
							failedLookups++;
							return Promise.reject(new Error('Simulated database failure'));
						}
						return originalReadTransaction.apply(this, args);
					} as typeof originalReadTransaction,
				);
				try {
					const unhandledRejections = await getUnhandledRejections(async () => {
						await pineUser
							.post({
								resource: 'application_environment_variable',
								body: {
									application: app1.id,
									name: 'testFailedDeviceLookup',
									value: 'value',
								},
							})
							.expect(201);
						await waitFor({ maxWait: 5000, checkFn: () => failedLookups > 0 });
					});
					expect(unhandledRejections).to.be.empty;
				} finally {
					readTransaction.mock.restore();
					await pineUser
						.delete({
							resource: 'application_environment_variable',
							id: { application: app1.id, name: 'testFailedDeviceLookup' },
						})
						.expect(200);
				}
			});

			describe('given a big number of vars', function () {
				// PG uses 16 bits to address binds and as a result queries using more than ~66k binds throw an `code: '42P01'` error.
				// See: https://www.postgresql.org/docs/13/protocol-message-formats.html#:~:text=The%20number%20of%20parameter%20values%20that%20follow
				const MAX_SAFE_SQL_BINDS = Math.pow(2, 16) - 1;
				const testVarSetCount = MAX_SAFE_SQL_BINDS + 1;

				const getDeviceEnvVarCount = async (deviceId: number) => {
					const { body: varsCount } = await pineUser
						.get({
							resource: 'device_environment_variable',
							options: {
								$count: {
									$filter: {
										device: deviceId,
									},
								},
							},
						})
						.expect(200);
					return varsCount;
				};

				before(async function () {
					// Doing this with SQL, since otherwise simple pine requests would take very long.
					await sbvrUtils.db.executeSql(`
						INSERT INTO "device environment variable" ("device", "name", "value")
						SELECT ${device.id}, 'testDeviceVar_intenalApiDelete_' || i, 'testValue'
						FROM GENERATE_SERIES(1,${testVarSetCount}) i;
					`);
					await sbvrUtils.db.executeSql(`
						INSERT INTO "device environment variable" ("device", "name", "value")
						SELECT ${device.id}, 'testDeviceVar_cascadeDelete_' || i, 'testValue'
						FROM GENERATE_SERIES(1,${testVarSetCount}) i;
					`);

					expect(await getDeviceEnvVarCount(device.id)).to.equal(
						testVarSetCount * 2,
					);
				});

				after(async function () {
					// Manually deleted b/c the fixtures.clean() atm fails to delete them w/ a `code: '08P01'`.
					await sbvrUtils.db.executeSql(`
						DELETE FROM "device environment variable"
						WHERE "device" = ${device.id} AND "name" LIKE 'testDeviceVar_%'
					`);
				});

				// Just to confirm that such an external request still fails with a 431 Request Header Fields Too Large error
				// Should either return a 431 or throw an ECONNRESET if the socket is destroyed first.
				it('should fail when an external request uses a $in with more parameters than the number of binds that PG supports', async function () {
					try {
						await pineUser
							.delete({
								resource: 'device_environment_variable',
								options: {
									$filter: {
										device: device.id,
										name: {
											$in: Array.from(
												{ length: testVarSetCount },
												(_, i) => `testDeviceVar_intenalApiDelete_${i + 1}`,
											),
										},
									},
								},
							})
							.expect(431);
					} catch (err) {
						expect((err as { code?: string }).code).to.equal('ECONNRESET');
					}
				});

				// Confirm that internal requests are not affected by the PG limitation of using 16 bits to address binds,
				// since it should be emitting an `= ANY($something)` expression.
				it('should work when an internal request uses a $in with more parameters than the number of binds that PG supports', async function () {
					// Use a bigger timeout since this is going to delete MAX_SAFE_SQL_BINDS+1 rows
					this.timeout(59000);
					expect(await getDeviceEnvVarCount(device.id)).to.equal(
						testVarSetCount * 2,
					);
					await api.resin.delete({
						resource: 'device_environment_variable',
						passthrough: {
							req: permissions.root,
						},
						options: {
							$filter: {
								device: device.id,
								name: {
									$in: Array.from(
										{ length: testVarSetCount },
										(_, i) => `testDeviceVar_intenalApiDelete_${i + 1}`,
									),
								},
							},
						},
					});
					expect(await getDeviceEnvVarCount(device.id)).to.equal(
						testVarSetCount,
					);
				});

				it(`should notify the supervisor after deleting ${testVarSetCount} device_environment_variables`, async function () {
					// Use the request timeout, since this is going to delete MAX_SAFE_SQL_BINDS+1 rows
					this.timeout(59000);
					expect(
						await getDeviceEnvVarCount(device.id),
					).to.be.greaterThanOrEqual(testVarSetCount);

					await connectDeviceAndWaitForUpdate(
						device.uuid,
						version,
						async () => {
							await pineUser
								.delete({
									resource: 'device_environment_variable',
									options: {
										$filter: {
											device: device.id,
										},
									},
								})
								.expect(200);
						},
					);
					expect(await getDeviceEnvVarCount(device.id)).to.equal(0);
				});
			});
		});
	});
};
