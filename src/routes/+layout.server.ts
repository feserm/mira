import { config } from '$lib/server/env';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = () => ({ pageViews: config.matomo });
