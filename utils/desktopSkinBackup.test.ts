import { describe, it, expect, beforeEach } from 'vitest';
import { exportDeviceLocalPrefs, importDeviceLocalPrefs } from './desktopSkinBackup';
import { putImageBlob, dataUrlToBlob } from './blobRef';
import { DB } from './db';

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

beforeEach(() => {
    localStorage.clear();
});

describe('设备本地图片/偏好指针导出（desktopSkinBackup）', () => {
    it('按前缀收集看板图/文字色、假摄像头、番茄钟；旧全局键与非相关键不混进来', async () => {
        const liveToken = await putImageBlob(dataUrlToBlob(TINY_PNG));
        localStorage.setItem('tama_board_img_c1', 'https://img.example/c1.png');
        localStorage.setItem('tama_board_fg_c1', '#ffcc00');
        localStorage.setItem('tama_board_img_c2', 'blobref:b_dead_token'); // 死令牌不带
        localStorage.setItem('tama_board_img_c3', liveToken);
        localStorage.setItem('tama_board_img', 'https://img.example/legacy.png'); // 旧全局键归 desktopSkinLocal
        localStorage.setItem('tama_board_fg', '#000000');
        localStorage.setItem('sully-call-fake-camera-image-v1', liveToken);
        const pomo = JSON.stringify({ bgImage: liveToken, accent: '#112233', messageMode: 'voice' });
        localStorage.setItem('pomodoro_prefs_v1', pomo);
        localStorage.setItem('os_theme', '{"id":"t"}');

        const rec = await exportDeviceLocalPrefs();

        expect(rec).toEqual({
            'tama_board_img_c1': 'https://img.example/c1.png',
            'tama_board_fg_c1': '#ffcc00',
            'tama_board_img_c3': liveToken,
            'sully-call-fake-camera-image-v1': liveToken,
            'pomodoro_prefs_v1': pomo,
        });
    });

    it('includeImage=false（text_only）：不带看板图与假摄像头，番茄钟只剥掉 bgImage 保留其它偏好', async () => {
        localStorage.setItem('tama_board_img_c1', 'https://img.example/c1.png');
        localStorage.setItem('tama_board_fg_c1', '#ffcc00');
        localStorage.setItem('sully-call-fake-camera-image-v1', 'blobref:b_x');
        localStorage.setItem('pomodoro_prefs_v1', JSON.stringify({
            bgImage: 'blobref:b_bg', bgDim: 0.3, accent: '#AABBCC', messageMode: 'mixed',
        }));

        const rec = await exportDeviceLocalPrefs(false);

        expect(rec).toBeDefined();
        expect(Object.keys(rec!).sort()).toEqual(['pomodoro_prefs_v1', 'tama_board_fg_c1']);
        expect(rec!['tama_board_fg_c1']).toBe('#ffcc00');
        const pomo = JSON.parse(rec!['pomodoro_prefs_v1']);
        expect(pomo.bgImage).toBeUndefined();
        expect(pomo.accent).toBe('#AABBCC');
        expect(pomo.messageMode).toBe('mixed');
    });

    it('import 只写允许的键；未知键/恶意键不落地，旧备份无字段时不动本机值', async () => {
        localStorage.setItem('tama_board_img_c1', 'https://img.example/old.png');
        localStorage.setItem('os_theme', '{"id":"keep"}');

        await importDeviceLocalPrefs(undefined);
        expect(localStorage.getItem('tama_board_img_c1')).toBe('https://img.example/old.png');

        await importDeviceLocalPrefs({
            'tama_board_img_c1': 'https://img.example/new.png',
            'tama_board_fg_c1': '#123456',
            'pomodoro_prefs_v1': '{"accent":"#654321"}',
            'os_theme': '{"id":"hacked"}',
            'tama_board_img_': 'empty-suffix-ignored',
            'evil_key': 'x',
        });
        expect(localStorage.getItem('tama_board_img_c1')).toBe('https://img.example/new.png');
        expect(localStorage.getItem('tama_board_fg_c1')).toBe('#123456');
        expect(localStorage.getItem('pomodoro_prefs_v1')).toBe('{"accent":"#654321"}');
        expect(localStorage.getItem('os_theme')).toBe('{"id":"keep"}');
        expect(localStorage.getItem('tama_board_img_')).toBeNull();
        expect(localStorage.getItem('evil_key')).toBeNull();
    });

    it('import 把 data URL 看板图迁移成本机 blobref 令牌', async () => {
        await importDeviceLocalPrefs({ 'tama_board_img_c1': TINY_PNG });
        const stored = localStorage.getItem('tama_board_img_c1');
        expect(stored).toBeTruthy();
        expect(stored!.startsWith('blobref:')).toBe(true);
    });
});

describe('deviceLocalPrefs 随全量备份往返（DB.exportFullData / importFullData）', () => {
    it('导出写入 FullBackupData.deviceLocalPrefs，导入后恢复 localStorage 键', async () => {
        localStorage.setItem('tama_board_img_c1', 'https://img.example/c1.png');
        localStorage.setItem('tama_board_fg_c1', '#abcdef');
        const liveCam = await putImageBlob(dataUrlToBlob(TINY_PNG));
        localStorage.setItem('sully-call-fake-camera-image-v1', liveCam);
        localStorage.setItem('pomodoro_prefs_v1', '{"accent":"#112233","bgImage":"blobref:b_bg"}');

        const exported = await DB.exportFullData();
        expect(exported.deviceLocalPrefs).toMatchObject({
            'tama_board_img_c1': 'https://img.example/c1.png',
            'tama_board_fg_c1': '#abcdef',
            'sully-call-fake-camera-image-v1': liveCam,
            'pomodoro_prefs_v1': '{"accent":"#112233","bgImage":"blobref:b_bg"}',
        });

        localStorage.clear();
        await DB.importFullData(JSON.parse(JSON.stringify(exported)) as any);

        expect(localStorage.getItem('tama_board_img_c1')).toBe('https://img.example/c1.png');
        expect(localStorage.getItem('tama_board_fg_c1')).toBe('#abcdef');
        expect(localStorage.getItem('sully-call-fake-camera-image-v1')).toBe(liveCam);
        expect(localStorage.getItem('pomodoro_prefs_v1')).toBe('{"accent":"#112233","bgImage":"blobref:b_bg"}');
    });

    it('旧备份包没有 deviceLocalPrefs 字段：不动本机现有键', async () => {
        localStorage.setItem('tama_board_fg_c9', '#999999');
        await DB.importFullData({} as any);
        expect(localStorage.getItem('tama_board_fg_c9')).toBe('#999999');
    });
});
