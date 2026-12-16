import { createHandler } from '../lib/vercel-adapter.js';

export const config = { maxDuration: 10 };

export default createHandler('/health');
