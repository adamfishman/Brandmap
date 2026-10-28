import { describe, it, expect } from 'vitest';
import { isProbePath } from '../../worker/index';

const probe = (path: string) => isProbePath(`https://brandmap.test${path}`);

describe('isProbePath', () => {
  it('flags dot-file and file-extension probes', () => {
    for (const path of ['/.env', '/.aws/config', '/build/.env', '/@fs/src/.env', '/files../.env', '/.git/HEAD',
      '/terraform.tfvars', '/docker-compose.prod.yml', '/wp-login.php', '/firebase-config.js', '/.env.development::$DATA']) {
      expect(probe(path), path).toBe(true);
    }
  });

  it('lets app pages, data fetches and admin paths through', () => {
    for (const path of ['/', '/brands', '/brands/kapital', '/stores/son-of-a-stag-london', '/map', '/travel',
      '/brands.data', '/stores/x.data', '/_root.data', '/admin', '/admin/brands/12', '/admin.data', '/__manifest']) {
      expect(probe(path), path).toBe(false);
    }
  });

  it('ignores the query string', () => {
    expect(probe('/travel?city=St.%20Louis')).toBe(false);
  });
});
