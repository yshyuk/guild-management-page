import type { ContentType, MissLog } from './types';

// 입력 탭은 현황판 기간과 따로, 고른 날짜의 기록을 직접 조회한다.
export async function fetchEntryMatches(
  date: string,
  content: ContentType,
  signal?: AbortSignal,
): Promise<MissLog[]> {
  const params = new URLSearchParams({ start: date, end: date });
  const res = await fetch(`/api/miss-logs?${params.toString()}`, { cache: 'no-store', signal });
  if (!res.ok) throw new Error('Failed to look up miss logs');
  const logs = (await res.json()) as MissLog[];
  return logs.filter((log) => log.content === content);
}

export function pickEntry(matches: MissLog[], selectedId: number | null): MissLog | undefined {
  return matches.find((log) => log.id === selectedId) ?? matches[0];
}
