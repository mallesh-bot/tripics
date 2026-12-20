export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message || `Request failed (${status})`);
    this.status = status;
    this.code = body?.error?.code;
    this.data = body?.error || {};
  }
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = { 'x-tripics': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal, credentials: 'same-origin' });
  const isJson = (res.headers.get('content-type') || '').includes('json');
  const data = isJson ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

api.get = (p, o) => api(p, o);
api.post = (p, body = {}) => api(p, { method: 'POST', body });
api.patch = (p, body) => api(p, { method: 'PATCH', body });
api.del = (p, body) => api(p, { method: 'DELETE', body });

export const thumbUrl = (id, size = 400) => `/api/media/${id}/thumb?size=${size}`;
export const faceUrl = (id) => `/api/faces/${id}/thumb`;
export const playUrl = (id) => `/api/media/${id}/play`;
export const originalUrl = (id, download) => `/api/media/${id}/original${download ? '?download=1' : ''}`;

/** Trigger a streamed zip download. ids → form POST (long lists); otherwise a GET. */
export function downloadZip(tripId, params) {
  if (params.ids) {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = `/api/trips/${tripId}/download`;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'ids';
    input.value = params.ids.join(',');
    form.appendChild(input);
    document.body.appendChild(form);
    form.submit();
    form.remove();
    return;
  }
  const qs = new URLSearchParams(params).toString();
  const a = document.createElement('a');
  a.href = `/api/trips/${tripId}/download?${qs}`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
