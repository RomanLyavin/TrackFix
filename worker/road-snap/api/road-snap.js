import { createHandler } from '../lib/vercel-adapter.js';

export const config = { maxDuration: 120 };

export default createHandler('/road-snap');
