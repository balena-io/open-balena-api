import type { Application, Request, Response } from 'express';
import axios from 'axios';

// Test endpoint that exercises axios. It makes no outbound request, so it is
// safe to call from anywhere and only reports which axios build is loaded.
export const setup = (app: Application) => {
	app.get('/services/axios-test', (_req: Request, res: Response) => {
		res.json({
			axiosVersion: axios.VERSION,
			uri: axios.getUri({ url: '/ping', params: { source: 'axios-test' } }),
		});
	});
};
