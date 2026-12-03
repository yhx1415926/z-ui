import type { TagDto } from '@z-ui/shared';
import { post } from '../api/client.ts';

/** Tag ids for a tags <Select>: names typed that don't exist yet are created first. */
export async function ensureTags(values: string[] | undefined, known: TagDto[]): Promise<string[]> {
  const ids = new Set(known.map((x) => x.id));
  const out: string[] = [];
  for (const v of values ?? []) {
    if (ids.has(v)) out.push(v);
    else {
      const existing = known.find((x) => x.name.toLowerCase() === v.toLowerCase());
      out.push(existing ? existing.id : (await post<TagDto>('/tags', { name: v })).id);
    }
  }
  return [...new Set(out)];
}
