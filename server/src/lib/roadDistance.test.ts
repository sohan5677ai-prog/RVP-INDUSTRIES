import { afterEach, describe, expect, it, vi } from 'vitest';

// Each test loads the module fresh: it keeps its caches in module scope.
async function load(handler: (url: string) => unknown) {
  vi.resetModules();
  vi.stubEnv('GOOGLE_MAPS_API_KEY', '');
  const fetchMock = vi.fn(async (url: string) => {
    const body = handler(String(url));
    if (body === undefined) throw new Error('unreachable');
    return { ok: true, status: 200, json: async () => body };
  });
  vi.stubGlobal('fetch', fetchMock);
  return (await import('./roadDistance.js')).roadDistanceKm;
}

const AT: Record<string, [number, number]> = { '629162': [8.2847, 77.1986], '517247': [13.3654, 78.5721] };
const pinIn = (url: string) => Object.keys(AT).find((p) => url.includes(p))!;
const photon = (url: string) => {
  const pin = pinIn(url);
  return { features: [{ properties: { name: pin, countrycode: 'IN' }, geometry: { coordinates: [AT[pin][1], AT[pin][0]] } }] };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('roadDistanceKm when the free map services fail', () => {
  it('finds the PIN on the second host when Nominatim refuses us', async () => {
    const km = await load((url) =>
      url.includes('photon') ? photon(url) : url.includes('osrm') ? { routes: [{ distance: 721_400 }] } : undefined);
    expect(await km('629162', '517247')).toBe(722);
  }, 15_000);

  it('estimates from the straight line when the router is down', async () => {
    const km = await load((url) => (url.includes('photon') ? photon(url) : undefined));
    const got = await km('629162', '517247');
    expect(got).toBeGreaterThan(650);
    expect(got).toBeLessThan(800);
  }, 15_000);

  it('asks again after an outage instead of remembering the failure', async () => {
    let up = false;
    const km = await load((url) => {
      if (!up) return undefined;
      return url.includes('photon') ? photon(url) : url.includes('osrm') ? { routes: [{ distance: 721_400 }] } : undefined;
    });
    expect(await km('629162', '517247')).toBeNull();
    up = true;
    expect(await km('629162', '517247')).toBe(722);
  }, 20_000);
});
