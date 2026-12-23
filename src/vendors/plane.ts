// The Plane adapter (CHG-0028, PET-1242): the one place that knows Plane's API path and auth header.
// A change of API version or of how Plane takes a token is an edit here.

/** `<base>/api/v1/workspaces/<workspace>`. A trailing slash on the base is dropped. */
export function planeWorkspaceUrl(base: string, workspace: string): string {
  return `${base.replace(/\/+$/, '')}/api/v1/workspaces/${encodeURIComponent(workspace)}`;
}

/** Headers for one Plane request. */
export function planeHeaders(token: string): Record<string, string> {
  return { 'X-API-Key': token, Accept: 'application/json' };
}
