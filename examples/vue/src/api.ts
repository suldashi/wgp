/** As the server in ../../server describes it. */
export type Song = { id: string; title: string; added: number };

export const manifestUrl = (song: Song) => `/api/songs/${song.id}/manifest.json`;

export const getSongs = () => call<Song[]>('/api/songs');

/** Sends an audio file. The answer comes once the song is ready to play. */
export function uploadSong(file: File) {
  const title = file.name.replace(/\.[^.]+$/, '');
  return call<Song>(`/api/songs?title=${encodeURIComponent(title)}`, { method: 'POST', body: file });
}

async function call<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options), body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error ?? `The server answered ${response.status}.`);
  return body;
}
