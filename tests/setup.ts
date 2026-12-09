import { beforeEach } from 'vitest';
import { resetBrandListCache } from '../worker/store-brands';
import { resetTagVocabularyCache } from '../worker/brand-enrich';
import { resetUncountedBraveSearches } from '../worker/brave';

// Some worker modules keep D1 reads in memory between queue messages. Each test has its own
// fresh database, so nothing kept from an earlier test may carry over.
beforeEach(() => {
  resetBrandListCache();
  resetTagVocabularyCache();
  resetUncountedBraveSearches();
});
