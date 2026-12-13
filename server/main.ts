import { startServer } from './index';
import { geebFromEnv } from '../vendor/geebkit/seats';
const port = Number(process.env.PORT ?? 8787);
const staticDir = process.env.STATIC_DIR ?? 'dist';
startServer({ geeb: geebFromEnv(), port, dataDir: process.env.DATA_DIR ?? 'data', staticDir, host: process.env.HOST ?? '0.0.0.0' }).then((s) => console.log(`cabin-country listening on :${s.port}, serving ${staticDir}, saving games in ${process.env.DATA_DIR ?? 'data'}`));
