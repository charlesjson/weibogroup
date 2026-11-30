/** Return a useful connection log label without userinfo, query parameters, or secrets. */
export function connectionLogTarget(connectionString: string): string {
  try {
    const url: URL = new URL(connectionString);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '(configured)';
  }
}

export const databaseLogTarget: typeof connectionLogTarget = connectionLogTarget;
