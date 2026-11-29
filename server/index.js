import { createApp } from './app.js';
import { openDatabase } from './database.js';

const { app } = await createApp(process.env, { openDatabase });
const port = Number(process.env.PORT || 3100);
app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Poppy listening at http://localhost:${port}`));
