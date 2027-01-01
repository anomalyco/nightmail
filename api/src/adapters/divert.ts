const SEND_PATH = /^\/v1\/(?:emails\/(?:send|batch)|campaigns\/[^/]+\/(?:send|schedule|test)|endpoints\/[^/]+\/verification|inbound\/threads(?:\/[^/]+\/reply)?)$/;
/** Whether a route selector covers a request. gateway/api/src/divert.rs matches the same way. */
export function routeMatches(selector: string, method: string, path: string): boolean {
  if (selector === '*') return true;
  if (selector === 'sends') return method === 'POST' && SEND_PATH.test(path);
  if (selector === 'writes') return method !== 'GET';
  if (selector === 'reads') return method === 'GET';
  const space = selector.indexOf(' ');
  if (space > 0 && selector.slice(0, space) !== method) return false;
  const prefix = space > 0 ? selector.slice(space + 1) : selector;
  return path === prefix || (path.startsWith(prefix) && path[prefix.length] === '/');
}
