/** Parses a comma-separated list of queue URLs. Blank entries are ignored. */
export function parseQueueUrls(raw: string): string[] {
  const urls: string[] = [];
  const token = /[^,\s]+/g;
  for (let match = token.exec(raw); match !== null; match = token.exec(raw)) {
    urls.push(match[0]);
  }
  return urls;
}
