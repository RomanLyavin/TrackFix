import { createHandler } from '../lib/vercel-adapter.js';

export const config = { maxDuration: 30 };

export default createHandler('/snap');
