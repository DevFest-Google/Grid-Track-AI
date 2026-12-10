let credential;
let tokenRequest;
async function accessToken() {
  if (credential && credential.expires > Date.now() + 60000) return credential.token;
  tokenRequest ??= (async () => {
    const reply = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(4000),
    });
    if (!reply.ok) throw new Error('Google Cloud runtime credentials are unavailable.');
    const { access_token, expires_in } = await reply.json();
    if (!access_token || !Number.isFinite(expires_in)) throw new Error('Google Cloud returned invalid runtime credentials.');
    credential = { token: access_token, expires: Date.now() + 1000 * expires_in };
    return credential.token;
  })().finally(() => { tokenRequest = undefined; });
  return tokenRequest;
}

export async function googleRequest(url, options = {}) {
  const headers = new Headers(options.headers);
  headers.set('Authorization', 'Bearer ' + await accessToken());
  return fetch(url, { signal: AbortSignal.timeout(15000), ...options, headers });
}

export function cloudOperationsStore(bucket) {
  const storage = 'https://storage.googleapis.com';
  const path = '/storage/v1/b/' + encodeURIComponent(bucket) + '/o';
  const object = 'gridwise/operations.json';
  const url = storage + path + '/' + encodeURIComponent(object);
  const check = response => {
    if (!response.ok) throw new Error('Cloud Storage operations request failed (HTTP ' + response.status + ').');
  };
  return {
    async load() {
      for (let attempt = 0; attempt < 3; attempt++) {
        const metadata = await googleRequest(url + '?fields=generation');
        if (metadata.status === 404) return { state: null, generation: '0' };
        check(metadata);
        const { generation } = await metadata.json();
        if (typeof generation !== 'string' || !/^\d+$/.test(generation)) throw new Error('Missing Cloud Storage object generation.');
        const content = await googleRequest(url + '?alt=media&ifGenerationMatch=' + generation);
        if (content.status === 404 || content.status === 412) continue;
        check(content);
        return { state: await content.json(), generation };
      }
      throw new Error('Records changed in another session. Reload and retry.');
    },
    async save(state, generation) {
      const query = new URLSearchParams({ uploadType: 'media', name: object, ifGenerationMatch: generation });
      const response = await googleRequest(storage + '/upload' + path + '?' + query, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
      });
      if (response.status === 412) throw new Error('Records changed in another session. Reload and retry.');
      check(response);
      await response.json();
    },
  };
}
