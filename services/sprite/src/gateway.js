// Every outside call goes through the Sprites gateway, which knows the calling Sprite by its identity and adds the
// stored credential on the way out. This process therefore never holds a provider token.
const GATEWAY = 'https://api.sprites.dev/v1/gateway';
const TIMEOUT_MS = 20_000;

export class GatewayError extends Error {
  constructor(message, { status = null, cause } = {}) {
    super(message, { cause });
    this.name = 'GatewayError';
    this.status = status;
  }
}

async function request(url, init, fetchImpl, timeoutMs = TIMEOUT_MS) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new GatewayError(`gateway not reached: ${error.message}`, { cause: error });
  }
  if (!response.ok) {
    throw new GatewayError(`gateway answered ${response.status}`, { status: response.status });
  }
  return response;
}

// The list groups ready connectors apart from ones still to set up, and the docs name the fields of an entry but not
// of the groups. A ready connector is the one that carries a gateway_base_url, wherever it sits.
export function readyConnectors(list) {
  const found = [];
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== 'object') return;
    if (typeof value.gateway_base_url === 'string') found.push(value);
    else Object.values(value).forEach(walk);
  };
  walk(list);
  return found.map(({ gateway_base_url: baseUrl, name, display_name: displayName }) => {
    // The provider is the path segment after /gateway/ in .../v1/gateway/<provider>/<connection_id>
    const provider = baseUrl.match(/\/gateway\/([^/]+)/)?.[1] ?? 'unknown';
    return { provider, name: String(name ?? displayName ?? ''), baseUrl: baseUrl.replace(/\/+$/, '') };
  });
}

export async function listConnectors({ fetchImpl = fetch } = {}) {
  const response = await request(`${GATEWAY}/list`, {}, fetchImpl);
  let list;
  try {
    list = await response.json();
  } catch (error) {
    throw new GatewayError('gateway list was not JSON', { cause: error });
  }
  return readyConnectors(list);
}

// The names of the headers that say who is calling (Authorization, Proxy-Authorization, Cookie, X-Api-Key), in any
// letter case. The gateway adds the credential on its way out; nothing here may set one.
const CREDENTIAL = /^(?:authorization|proxy-authorization|cookie|x-api-key)$/i;

// `headers` is for what a service wants named on each call, such as the version of its API.
export async function callConnector(connector, path, { method = 'GET', body, headers = {}, fetchImpl = fetch, timeoutMs } = {}) {
  // A base URL from anywhere but the gateway would send the request, and whatever it carries, to someone else.
  if (!connector.baseUrl.startsWith(`${GATEWAY}/`)) {
    throw new GatewayError(`not a gateway address: ${connector.baseUrl}`);
  }
  if (!path.startsWith('/') || path.split(/[/?#]/).includes('..')) {
    throw new GatewayError(`not a plain connector path: ${path}`);
  }
  if (Object.keys(headers).some((name) => CREDENTIAL.test(name))) throw new GatewayError('a call does not carry a credential of its own');
  const named = Object.keys(headers).length > 0;
  const init = body === undefined ? { method, ...(named ? { headers: { ...headers } } : {}) }
    : { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  return request(connector.baseUrl + path, init, fetchImpl, timeoutMs);
}
