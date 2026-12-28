import type { permissions } from '@balena/pinejs';
import { sbvrUtils, errors } from '@balena/pinejs';
import {
	captureException,
	handleHttpErrors,
	translateError,
} from '../../infra/error-handling/index.ts';
import {
	multiCacheMemoizee,
	reqPermissionNormalizer,
} from '../../infra/cache/index.ts';
import { VPN_AUTH_CACHE_TIMEOUT } from '../../lib/config.ts';
import { checkDeviceExistsIsFrozen } from '../device-state/middleware.ts';
import {
	createUnvalidatedRequestHandler,
	createValidatedRequestHandler,
	z,
} from '../../infra/validation/index.ts';

const { api } = sbvrUtils;

const checkAuth = (() => {
	return multiCacheMemoizee(
		async (uuid: string, req: permissions.PermissionReq): Promise<number> => {
			try {
				await api.resin.request({
					method: 'POST',
					// We use a parameter alias to signify to pinejs that it's a beneficial query to cache
					url: `device(uuid=@uuid)/canAccess?@uuid='${uuid}'`,
					passthrough: {
						req,
					},
					body: { action: 'cloudlink' },
				});
				return 200;
			} catch (err) {
				if (err instanceof errors.UnauthorizedError) {
					// We handle `UnauthorizedError` specially so that we can cache it as it's a relatively
					// common case for devices that have been deleted but are still online/trying to connect
					return 401;
				}
				throw err;
			}
		},
		{
			cacheKey: 'checkAuth',
			promise: true,
			primitive: true,
			maxAge: VPN_AUTH_CACHE_TIMEOUT,
			normalizer: ([uuid, req]) => {
				return `${uuid}$${reqPermissionNormalizer(req)}`;
			},
		},
		{ useVersion: false },
	);
})();

/**
 * A middleware to return 401 for deleted devices and avoid doing any additional work.
 * This shares the deleted device cache with device-state
 */
export const denyDeletedDevices = createUnvalidatedRequestHandler(
	async (req, res, next) => {
		const device = await checkDeviceExistsIsFrozen(req.params.uuid);
		if (device == null) {
			// Deny deleted devices
			res.status(401).end();
			return;
		}
		next();
	},
);

export const authDevice = createValidatedRequestHandler(async (req, res) => {
	try {
		const statusCode = await checkAuth(req.params.uuid, req);
		res.status(statusCode).end();
	} catch (err) {
		if (handleHttpErrors(req, res, err)) {
			return;
		}
		captureException(err, 'Error authenticating device for VPN');
		res.status(500).send(translateError(err));
	}
});
export const clientConnect = createValidatedRequestHandler(
	{
		body: z.object({
			uuids: z.array(z.string()).min(1),
			serviceId: z.number(),
		}),
	},
	async (req, res) => {
		const { uuids, serviceId } = req.body;

		try {
			await api.resin.patch({
				resource: 'device',
				passthrough: {
					req,
				},
				options: {
					$filter: {
						uuid: { $in: uuids },
						// Skip devices that are already connected through this vpn service, as the vpn sends
						// their state again periodically and after failures, and writing them would only move
						// `last_vpn_event`/`last_connectivity_event` and run the device hooks again
						$or: [
							{ is_connected_to_vpn: false },
							{ is_online: false },
							{ is_managed_by__service_instance: { $ne: serviceId } },
						],
					},
				},
				body: {
					is_connected_to_vpn: true,
					is_managed_by__service_instance: serviceId,
				},
			});
			res.status(200).end();
		} catch (err) {
			captureException(err, 'Error with vpn client connect');
			if (handleHttpErrors(req, res, err)) {
				return;
			}
			res.status(500).send(translateError(err));
		}
	},
);

export const clientDisconnect = createValidatedRequestHandler(
	{
		body: z.object({
			uuids: z.array(z.string()).min(1),
			serviceId: z.number(),
		}),
	},
	async (req, res) => {
		const { uuids, serviceId } = req.body;

		try {
			await api.resin.patch({
				resource: 'device',
				passthrough: { req },
				options: {
					$filter: {
						uuid: { $in: uuids },
						// Only disconnect if still managed by this vpn
						is_managed_by__service_instance: serviceId,
					},
				},
				body: {
					is_connected_to_vpn: false,
					is_managed_by__service_instance: null,
				},
			});
			res.status(200).end();
		} catch (err) {
			captureException(err, 'Error with vpn client disconnect');
			if (handleHttpErrors(req, res, err)) {
				return;
			}
			res.status(500).send(translateError(err));
		}
	},
);
