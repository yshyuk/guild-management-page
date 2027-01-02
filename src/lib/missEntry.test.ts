import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchEntryMatches, pickEntry } from './missEntry';
import type { MissLog } from './types';

const log = (id: number, content: MissLog['content'] = '길드전'): MissLog => ({
  id,
  date: '2026-11-10',
  content,
  members: [],
});

afterEach(() => vi.unstubAllGlobals());

describe('fetchEntryMatches', () => {
  it('현황판 기간과 무관하게 입력 날짜만 조회하고 컨텐츠가 같은 기록만 돌려준다', async () => {
    const fetchMock = vi.fn(async (_url: string) => Response.json([log(1), log(2, '공성전')]));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchEntryMatches('2026-11-10', '길드전')).toEqual([log(1)]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/miss-logs?start=2026-11-10&end=2026-11-10');
  });

  it('조회에 실패하면 빈 목록이 아니라 오류를 낸다', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 500 })));
    await expect(fetchEntryMatches('2026-11-10', '길드전')).rejects.toThrow();
  });
});

describe('pickEntry', () => {
  it('중복 행 중에서는 사용자가 고른 기록을 유지하고, 없으면 첫 기록', () => {
    expect(pickEntry([log(1), log(2)], 2)?.id).toBe(2);
    expect(pickEntry([log(1), log(2)], 9)?.id).toBe(1);
    expect(pickEntry([log(1), log(2)], null)?.id).toBe(1);
    expect(pickEntry([], 1)).toBeUndefined();
  });
});
