import randomstring from 'randomstring';
import { expect } from 'chai';
import { permissions, sbvrUtils } from '@balena/pinejs';
import { resetStaleConnections } from '../src/features/vpn/index.ts';
import { VPN_SERVICE_API_KEY } from '../src/lib/config.ts';
import * as fixtures from './test-lib/fixtures.ts';
import { generateDeviceUuid } from './test-lib/fake-device.ts';
import { registerService } from './test-lib/connect-device-and-wait.ts';
import { supertest } from './test-lib/supertest.ts';
import { VPN_SERVICE_API_KEY } from '../src/lib/config.ts';

export default () => {
	describe('vpn authentication endpoint', function () {
		let ctx: AnyObject;
		before(async function () {
			const fx = await fixtures.load('17-vpn');
			this.loadedFixtures = fx;
			this.user = fx.users.admin;
			this.application = fx.applications.app1;

			const res = await supertest(this.user)
				.post(`/api-key/application/${this.application.id}/provisioning`)
				.expect(200);
			this.provisioningKey = res.body;
			expect(res.body).to.be.a('string');
			ctx = this;
		});

		after(async function () {
			await fixtures.clean(this.loadedFixtures);
		});

		const registerDevice = async ({
			uuid = generateDeviceUuid(),
			deviceKey = randomstring.generate(),
		}: {
			uuid?: string;
			deviceKey?: string;
		} = {}) => {
			const { body: device } = await supertest()
				.post(`/device/register?apikey=${ctx.provisioningKey}`)
				.send({
					user: ctx.user.id,
					application: ctx.application.id,
					device_type: 'raspberry-pi',
					uuid,
					api_key: deviceKey,
				})
				.expect(201);
			expect(device).to.have.property('id').that.is.a('number');
			expect(device).to.have.property('uuid', uuid);
			expect(device).to.have.property('api_key', deviceKey);
			return device;
		};

		describe('given a newly registered device', function () {
			before(async function () {
				this.device = await registerDevice();
			});

			// Keep this succesful authentication first, so that we can test that the caching mechanism is working as expected
			it('should authorize the device to access the VPN', async function () {
				await supertest(this.device.api_key)
					.get(`/services/vpn/auth/${this.device.uuid}`)
					.expect(200);
			});

			it('should not authorize access when using a device key of a different device', async function () {
				const device2 = await registerDevice();
				await supertest(device2.api_key)
					.get(`/services/vpn/auth/${device2.uuid}`)
					.expect(200);
				await supertest(device2.api_key)
					.get(`/services/vpn/auth/${this.device.uuid}`)
					.expect(401);
			});

			it('should not authorize the device to access the VPN if a randomstring is used as the device key', async function () {
				const nonExistingDeviceKey = randomstring.generate();
				await supertest(nonExistingDeviceKey)
					.get(`/services/vpn/auth/${this.device.uuid}`)
					.expect(401);
			});
		});

		describe('client connect and disconnect', function () {
			const registerService = async () => {
				const { body } = await supertest()
					.post('/resin/service_instance')
					.query({ apikey: VPN_SERVICE_API_KEY })
					.expect(201);
				return body.id as number;
			};
			const report = async (
				event: 'connect' | 'disconnect',
				serviceId: number,
				uuid: string,
			) => {
				await supertest()
					.post(`/services/vpn/client-${event}`)
					.query({ apikey: VPN_SERVICE_API_KEY })
					.send({ uuids: [uuid], serviceId })
					.expect(200);
			};
			const getVpnState = async (id: number) => {
				const {
					body: {
						d: [device],
					},
				} = await supertest(ctx.user)
					.get(
						`/resin/device(${id})?$select=is_connected_to_vpn,is_online,is_managed_by__service_instance,last_vpn_event`,
					)
					.expect(200);
				return {
					isConnected: device.is_connected_to_vpn as boolean,
					isOnline: device.is_online as boolean,
					serviceId: (device.is_managed_by__service_instance?.__id ?? null) as
						number | null,
					lastVpnEvent: device.last_vpn_event as string | null,
				};
			};

			before(async function () {
				this.device = await registerDevice();
				this.service1 = await registerService();
				this.service2 = await registerService();
			});

			it('should mark the device as connected through the reporting service', async function () {
				await report('connect', this.service1, this.device.uuid);
				const state = await getVpnState(this.device.id);
				expect(state).to.include({
					isConnected: true,
					isOnline: true,
					serviceId: this.service1,
				});
				expect(state.lastVpnEvent).to.be.a('string');
				this.lastVpnEvent = state.lastVpnEvent;
			});

			it('should not write a device that is already connected through the same service', async function () {
				await report('connect', this.service1, this.device.uuid);
				expect(await getVpnState(this.device.id)).to.deep.equal({
					isConnected: true,
					isOnline: true,
					serviceId: this.service1,
					lastVpnEvent: this.lastVpnEvent,
				});
			});

			it('should move the device to another service that reports it connected', async function () {
				await report('connect', this.service2, this.device.uuid);
				const state = await getVpnState(this.device.id);
				expect(state).to.include({
					isConnected: true,
					isOnline: true,
					serviceId: this.service2,
				});
				expect(state.lastVpnEvent).to.not.equal(this.lastVpnEvent);
			});

			it('should ignore a disconnect from a service that no longer manages the device', async function () {
				await report('disconnect', this.service1, this.device.uuid);
				expect(await getVpnState(this.device.id)).to.include({
					isConnected: true,
					serviceId: this.service2,
				});
			});

			it('should mark the device as connected again after it disconnected from the same service', async function () {
				await report('disconnect', this.service2, this.device.uuid);
				expect(await getVpnState(this.device.id)).to.include({
					isConnected: false,
					isOnline: false,
					serviceId: null,
				});
				await report('connect', this.service2, this.device.uuid);
				expect(await getVpnState(this.device.id)).to.include({
					isConnected: true,
					isOnline: true,
					serviceId: this.service2,
				});
			});
		});

		describe(`given a token that doesn't match any device api key`, function () {
			before(function () {
				this.uuid = generateDeviceUuid();
				this.deviceKey = randomstring.generate();
			});

			// Populates the vpn auth cache.
			it('should return a 401 when using a non-existing device api key', async function () {
				await supertest(this.deviceKey)
					.get(`/services/vpn/auth/${this.uuid}`)
					.expect(401);
			});

			// Tests that the vpn auth cache gets cleared when the key is created.
			it('should return a 200 once a device gets registered with the given api key', async function () {
				this.device = await registerDevice({
					uuid: this.uuid,
					deviceKey: this.deviceKey,
				});
				await supertest(this.deviceKey)
					.get(`/services/vpn/auth/${this.uuid}`)
					.expect(200);
			});
		});

		describe('resetStaleConnections()', function () {
			const connect = async (uuid: string): Promise<number> => {
				const serviceId = await registerService('v7');
				await supertest()
					.post('/services/vpn/client-connect')
					.query({ apikey: VPN_SERVICE_API_KEY })
					.send({ uuids: [uuid], serviceId })
					.expect(200);
				return serviceId;
			};
			const getDevice = (id: number) =>
				sbvrUtils.api.resin.get({
					resource: 'device',
					id,
					passthrough: { req: permissions.root },
					options: {
						$select: ['is_connected_to_vpn', 'is_managed_by__service_instance'],
					},
				});

			it('should only disconnect the devices of service instances that stopped sending heartbeats', async function () {
				const staleDevice = await registerDevice();
				const liveDevice = await registerDevice();
				const staleServiceId = await connect(staleDevice.uuid);
				const liveServiceId = await connect(liveDevice.uuid);
				await sbvrUtils.api.resin.patch({
					resource: 'service_instance',
					id: staleServiceId,
					passthrough: { req: permissions.root },
					body: { last_heartbeat: new Date(0) },
				});

				await resetStaleConnections();

				expect(await getDevice(staleDevice.id)).to.deep.include({
					is_connected_to_vpn: false,
					is_managed_by__service_instance: null,
				});
				expect(await getDevice(liveDevice.id)).to.deep.include({
					is_connected_to_vpn: true,
					is_managed_by__service_instance: { __id: liveServiceId },
				});
			});
		});
	});
};
