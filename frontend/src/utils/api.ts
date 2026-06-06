export async function fetchJson<T = unknown>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    throw new Error(String(body.error) || `${response.status} ${response.statusText}`);
  }
  return response.json() as Promise<T>;
}
