import serverless from 'serverless-http';
import { createApp } from '../../server/app.js';

const { app } = await createApp(process.env, { serverless: true });
export const handler = serverless(app);
