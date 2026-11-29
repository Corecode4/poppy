import serverless from 'serverless-http';
import { createApp } from '../../server/app.js';
import { openRemoteDatabase } from '../../server/database-remote.js';

let handlerPromise;
export async function handler(event, context) {
  handlerPromise ||= createApp(process.env, { serverless: true, openDatabase: openRemoteDatabase }).then(({ app }) => serverless(app, { binary: ['audio/wav'] }))
    .catch(error => { handlerPromise = undefined; throw error; });
  return (await handlerPromise)(event, context);
}
