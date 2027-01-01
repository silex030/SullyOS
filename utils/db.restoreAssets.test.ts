import { describe, it, expect, beforeEach } from 'vitest';
import { DB, openDB } from './db';

// 导出端不在 noImageStores 的 store 会把 data:image 抽成 assets/* 路径；
// 导入端必须传 restoreAssets=true 才会走 beforeWrite 把路径还原回 data URL。
// 这里锁住每日程 / 课程 / 歌曲三条修复（之前 clearAndAdd(..., false) → 死链）。

const restoreAssetsInPlace = async (root: any) => {
    const walk = (node: any) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(walk); return; }
        for (const key of Object.keys(node)) {
            const value = node[key];
            if (typeof value === 'string' && value.startsWith('assets/')) {
                node[key] = `data:image/png;base64,RESTORED(${value})`;
            } else if (value && typeof value === 'object') {
                walk(value);
            }
        }
    };
    walk(root);
};

async function seedEmpty(names: string[]): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(names, 'readwrite');
        for (const name of names) tx.objectStore(name).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

beforeEach(async () => {
    await seedEmpty(['daily_schedule', 'courses', 'songs', 'vr_music', 'vr_plays']);
});

describe('含图 store 导入 restoreAssets=true（beforeWrite 还原 assets/* 路径）', () => {
    it('每日程封面 / 歌曲封面 / 课程内嵌图都在导入时还原', async () => {
        await DB.importFullData({
            dailySchedules: [{
                id: 'schedule-c1-2026-01-01',
                charId: 'c1',
                date: '2026-01-01',
                slots: [],
                generatedAt: 1,
                coverImage: 'assets/asset_cover.png',
            }],
            songs: [{
                id: 'song-1',
                title: '封面歌',
                coverImage: 'assets/asset_song.png',
            }],
            courses: [{
                id: 'course-1',
                title: 'EPUB 课',
                rawText: '',
                chapters: [{ title: '第一章', rawHtml: '<p>正文</p>' }],
                currentChapterIndex: 0,
                createdAt: 1,
                coverStyle: 'default',
                totalProgress: 0,
                coverImageRef: 'assets/asset_epub_cover.png',
            }],
            vrMusicRoom: {
                id: 'state',
                nowPlaying: {
                    song: {
                        id: 1, name: '歌', artists: 'a', album: 'b',
                        albumPic: 'assets/asset_album.png', duration: 1, fee: 0,
                    },
                    charId: 'c1', charName: '角色', since: 1,
                },
                queue: [],
                updatedAt: 1,
            },
            vrStagedPlays: [{
                id: 'play-1',
                scriptId: 'script-1',
                title: '话剧',
                logline: '',
                cast: [{ roleName: '主角', actorId: 'npc_1', actorName: '临时演员', isNpc: true, npcChibi: 'assets/asset_npc.png' }],
                notes: [],
                stage: [],
                reviews: [],
                rating: 'A',
                createdAt: 1,
            }],
        } as any, { beforeWrite: restoreAssetsInPlace } as any);

        const [schedule] = await DB.getRawStoreData('daily_schedule');
        expect(schedule.coverImage).toContain('RESTORED(assets/asset_cover.png)');
        const [song] = await DB.getRawStoreData('songs');
        expect(song.coverImage).toContain('RESTORED(assets/asset_song.png)');
        const [course] = await DB.getRawStoreData('courses');
        expect(course.chapters[0].rawHtml).toBe('<p>正文</p>');
        expect(course.coverImageRef).toContain('RESTORED(assets/asset_epub_cover.png)');
        const [room] = await DB.getRawStoreData('vr_music');
        expect(room.nowPlaying.song.albumPic).toContain('RESTORED(assets/asset_album.png)');
        const [play] = await DB.getRawStoreData('vr_plays');
        expect(play.cast[0].npcChibi).toContain('RESTORED(assets/asset_npc.png)');
    });
});
