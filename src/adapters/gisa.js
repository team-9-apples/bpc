// SI-05 / SCRUM-44: GISA adapter, public interface V2 (BMWET).
// GISA cannot be searched by VAT number, only by FN, name or association
// register number. So the FN comes from the request or, if none was entered,
// from the Firmenbuch check (query.firmenbuch, handed on by runChecks).
//
// DI-04 / SCRUM-88: GISA_URL and GISA_API_KEY come from configuration. The key is
// personal and every call is logged under its owner. Without them the check is UNAVAILABLE.

import { normaliseFn } from './firmenbuch.js';

// The FN to search GISA with: { fn, foundBy } or { reason } when there is none.
// Throws when the Firmenbuch did not answer, because then we cannot know (-> UNAVAILABLE).
export async function resolveFn({ fn: inputFn, firmenbuch }) {
  const fromInput = normaliseFn(inputFn);
  if (fromInput) return { fn: fromInput, foundBy: 'INPUT' };

  const fbResult = await firmenbuch;
  if (fbResult?.state === 'UNAVAILABLE') {
    throw new Error('No FN given and the Firmenbuch check did not answer, so there is no FN to search GISA');
  }
  const fromFirmenbuch = normaliseFn(fbResult?.details?.fn);
  if (fromFirmenbuch) return { fn: fromFirmenbuch, foundBy: 'FIRMENBUCH' };
  return { reason: 'No Firmenbuch number to search GISA with' };
}

export function createGisaAdapter(env) {
  return {
    source: 'GISA',
    async check(query) {
      // runChecks turns a thrown error into UNAVAILABLE.
      if (!env.GISA_URL) throw new Error('GISA_URL is not configured');
      if (!env.GISA_API_KEY) throw new Error('GISA_API_KEY is not configured');

      const { fn, reason } = await resolveFn(query);
      if (!fn) return { state: 'NOT_FOUND', details: { reason } };

      // The GISA query itself (SearchPersonJur, GetGewerbeV2) follows in the next commit.
      throw new Error(`GISA query for FN ${fn} not implemented yet (SCRUM-44)`);
    },
  };
}
