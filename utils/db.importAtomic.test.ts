import { describe, it, expect, beforeEach } from 'vitest';
import { DB, openDB } from './db';

// 导入前校验 + 单事务回滚：坏备份（非数组 / 条目缺主键 / 中途 put 失败）
// 不能先把旧表清空再抛错。这里用 diaries / messages 两张表钉住行为。

async function seedStore(name: string, records: any[]): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(name, 'readwrite');
        const store = tx.objectStore(name);
        store.clear();
        for (const r of records) store.put(r);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

beforeEach(async () => {
    await seedStore('diaries', [{ id: 'old-diary', charId: 'c1', content: '旧日记', timestamp: 1 }]);
    await seedStore('messages', [{ id: 1, charId: 'c1', role: 'user', content: '旧消息', timestamp: 1 }]);
});

describe('importFullData 清空-写入原子性', () => {
    it('字段不是数组 → 直接抛错，旧表一条不动', async () => {
        await expect(DB.importFullData({ diaries: { bad: true } } as any)).rejects.toThrow(/不是数组/);
        const rows = await DB.getRawStoreData('diaries');
        expect(rows.map((r: any) => r.id)).toEqual(['old-diary']);
    });

    it('条目不是对象 → 直接抛错，旧表一条不动', async () => {
        await expect(DB.importFullData({ diaries: ['not-an-object'] } as any)).rejects.toThrow(/不是对象/);
        const rows = await DB.getRawStoreData('diaries');
        expect(rows.map((r: any) => r.id)).toEqual(['old-diary']);
    });

    it('条目缺主键字段 → 清空前抛错，旧表一条不动', async () => {
        await expect(DB.importFullData({
            diaries: [{ id: 'ok-1', content: 'a' }, { content: '缺 id' }],
        } as any)).rejects.toThrow(/缺少主键字段 id/);
        const rows = await DB.getRawStoreData('diaries');
        expect(rows.map((r: any) => r.id)).toEqual(['old-diary']);
    });

    it('写入中途失败（非法主键）→ 事务 aborted 回滚，旧数据与首条新数据都不留', async () => {
        await expect(DB.importFullData({
            diaries: [
                { id: 'new-1', charId: 'c1', content: '第一条' },
                { id: { notAValidKey: true }, charId: 'c1', content: '坏主键' },
            ],
        } as any)).rejects.toBeTruthy();
        const rows = await DB.getRawStoreData('diaries');
        expect(rows.map((r: any) => r.id)).toEqual(['old-diary']);
        expect(rows[0].content).toBe('旧日记');
    });

    it('全量聊天记录包字段不是数组 → 不清空旧消息', async () => {
        await expect(DB.importFullData({
            characters: [],
            messages: { not: 'array' },
        } as any)).rejects.toThrow(/不是数组/);
        const msgs = await DB.getRawStoreData('messages');
        expect(msgs.map((m: any) => m.id)).toEqual([1]);
    });
});
