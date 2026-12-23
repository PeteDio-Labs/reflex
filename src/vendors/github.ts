// The GitHub adapter (CHG-0028, PET-1242): the one place that knows GitHub's address and request headers.
// A change of API version or host is an edit here.
export const GITHUB_API = 'https://api.github.com';
const API_VERSION = '2022-11-28';

/** Headers for one GitHub request. Leave `bearer` out for a public read. */
export function githubHeaders(userAgent: string, bearer?: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
    'X-GitHub-Api-Version': API_VERSION,
    'User-Agent': userAgent,
  };
}
