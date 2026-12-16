import { afterEach, describe, expect, it, vi } from 'vitest';
import { pageViewUrl, sendPageView } from './page-views';

const target = { url: 'https://stats.example.org/matomo/', siteId: '3' };

afterEach(() => vi.unstubAllGlobals());

describe('page views', () => {
	it('sends the route pattern as the page', () => {
		const url = new URL(pageViewUrl(target, 'https://mira.example.org', '/arcs/[id]'));
		expect(url.origin + url.pathname).toBe('https://stats.example.org/matomo/matomo.php');
		expect(url.searchParams.get('idsite')).toBe('3');
		expect(url.searchParams.get('rec')).toBe('1');
		expect(url.searchParams.get('url')).toBe('https://mira.example.org/arcs/[id]');
	});

	it('sends no credentials, and nothing with Do Not Track', () => {
		const fetch = vi.fn().mockResolvedValue(undefined);
		vi.stubGlobal('fetch', fetch);
		vi.stubGlobal('location', { origin: 'https://mira.example.org' });
		vi.stubGlobal('navigator', { doNotTrack: '1' });
		sendPageView(target, '/arcs');
		expect(fetch).not.toHaveBeenCalled();
		vi.stubGlobal('navigator', { doNotTrack: null });
		sendPageView(target, '/arcs');
		expect(fetch).toHaveBeenCalledOnce();
		expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: 'omit', mode: 'no-cors' });
	});
});
