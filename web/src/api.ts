export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  // no request may hang for ever (a change stuck «on its way» froze the app's lists): 2 minutes at most
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 120_000);
  const res = await fetch('/api' + path, {
    method, signal: ctl.signal,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'groshi-ok' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const isJson = res.headers.get('content-type')?.includes('json');
  const data = await (isJson ? res.json() : res.text()).finally(() => clearTimeout(timer));
  if (!res.ok) throw new ApiError(res.status, (isJson && (data as any).message) || res.statusText);
  return data as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown) => api<T>('POST', p, b ?? {});
export const put = <T = any>(p: string, b?: unknown) => api<T>('PUT', p, b ?? {});
export const del = <T = any>(p: string) => api<T>('DELETE', p);

export function qs(params: Record<string, string | number | undefined | null | false>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '' && v !== false) s.set(k, String(v));
  const str = s.toString();
  return str ? '?' + str : '';
}
