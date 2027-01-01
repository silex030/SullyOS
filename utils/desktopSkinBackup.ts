// 桌面皮肤本机偏好的备份/恢复（随 设置→导出 一起走）。
// 涉及：电子宠物(tamagotchi) / 手游风(mobilegame) 的界面配色方案 + 看板 banner。
// 这些偏好存在 localStorage，不挂在角色上，早期导出清单里没有——补齐后才能跨设备迁移。
//
// 看板图（tama_board_img）可能是 blobref 令牌（指向本机 blob_assets）。整包备份（v3）
// 令牌原样进包：本模块的输出落在 metadata.json，令牌由导出管线统一收集、二进制随
// blobs/* 旁路走、导入端按原 id 写回（见 utils/backupBlobs.ts）。这里只负责一件事：
// 图已丢的死令牌不带，恢复端拿到的键要么可解析、要么干脆没有。

import { isBlobRef, getBlobForRef, migrateDataUrlToRef } from './blobRef';
import { POMODORO_PREFS_LS_KEY } from './pomodoroPrefs';

// 纯字符串偏好键（原样带走）
const PLAIN_KEYS = [
    'companion_frame_style_v1', // 陪伴桌面：框架风格（科技 / 手游 / 卡面 / 画报）
    'companion_layout_v1', // 陪伴桌面：真实布局（舞台 / 陪伴 / 轻巧）
    'tama_style_v2',   // 电子宠物：界面风格方案 {hue,dark,gold,mute}
    'mg_style_v1',     // 手游风：界面配色方案
    'tama_board_fg',   // 看板文字色（空=自动）
    'tama_accent_hue', // 旧版单色相偏好（迁移用，带上无害）
];
const BOARD_IMG_KEY = 'tama_board_img'; // 看板 banner 图（blobref 令牌 / data: / http）
const BOARD_IMG_PREFIX = 'tama_board_img_'; // 按角色键：tama_board_img_${charId}
const BOARD_FG_PREFIX = 'tama_board_fg_';  // 按角色看板文字色：tama_board_fg_${charId}
const FAKE_CAMERA_IMAGE_KEY = 'sully-call-fake-camera-image-v1'; // 通话假摄像头静态画面（blobref）

/**
 * 导出：读齐本机偏好。
 * @param includeImage 是否带看板图（false=纯文本备份，跳过大图，只带配色偏好）。
 *   blobref 令牌原样带走（二进制由导出管线的 blobs/* 旁路随包）；图床 http / 旧 data: 原样带。
 * 无内容返回 undefined。
 */
export async function exportDesktopSkinLocal(includeImage = true): Promise<Record<string, string> | undefined> {
    const rec: Record<string, string> = {};
    try {
        for (const k of PLAIN_KEYS) {
            const v = localStorage.getItem(k);
            if (v != null) rec[k] = v;
        }
        const img = includeImage ? localStorage.getItem(BOARD_IMG_KEY) : null;
        if (img) {
            if (isBlobRef(img)) {
                // 解析得到才带令牌；图已丢就不带，避免导出一个恢复端解不开的死键
                if (await getBlobForRef(img)) rec[BOARD_IMG_KEY] = img;
            } else {
                rec[BOARD_IMG_KEY] = img; // 旧 data: / 图床 http，原样可移植
            }
        }
    } catch { /* 私密模式等读盘失败：能带多少带多少 */ }
    return Object.keys(rec).length > 0 ? rec : undefined;
}

/** 导入：写回本机偏好；看板图若是 data URL 则落成本机 blob，字段换成新令牌。 */
export async function importDesktopSkinLocal(rec?: Record<string, string> | null): Promise<void> {
    if (!rec) return;
    try {
        for (const k of PLAIN_KEYS) {
            if (typeof rec[k] === 'string') localStorage.setItem(k, rec[k]);
        }
        const img = rec[BOARD_IMG_KEY];
        if (typeof img === 'string' && img) {
            // data URL → 本机 blob（换设备后令牌重建）；http/已是令牌则原样写
            const stored = img.startsWith('data:') ? await migrateDataUrlToRef(img) : img;
            localStorage.setItem(BOARD_IMG_KEY, stored);
        }
    } catch { /* 写盘失败无妨，用默认皮肤 */ }
}

/**
 * 导出设备本地图片/偏好指针（FullBackupData.deviceLocalPrefs）：
 *  - 按角色键的看板图 / 文字色 tama_board_img_<charId> / tama_board_fg_<charId>
 *  - 通话假摄像头静态画面 sully-call-fake-camera-image-v1
 *  - 番茄钟外观与消息偏好 pomodoro_prefs_v1（含 bgImage blobref）
 * 这些是后来才改成按角色/新键保存的 localStorage 值，旧 desktopSkinLocal 只认全局键。
 * includeImage=false（text_only）时不带图片指针：看板图与假摄像头跳过，番茄钟剥掉 bgImage。
 * blobref 死令牌不带走（与旧看板图同口径）。
 */
export async function exportDeviceLocalPrefs(includeImage = true): Promise<Record<string, string> | undefined> {
    const rec: Record<string, string> = {};
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            if (key.startsWith(BOARD_FG_PREFIX)) {
                if (key.length === BOARD_FG_PREFIX.length) continue;
                const v = localStorage.getItem(key);
                if (v !== null) rec[key] = v;
                continue;
            }
            if (key.startsWith(BOARD_IMG_PREFIX)) {
                if (!includeImage || key.length === BOARD_IMG_PREFIX.length) continue;
                const v = localStorage.getItem(key);
                if (!v) continue;
                if (isBlobRef(v)) {
                    if (await getBlobForRef(v)) rec[key] = v;
                } else {
                    rec[key] = v;
                }
            }
        }
        if (includeImage) {
            const fakeCam = localStorage.getItem(FAKE_CAMERA_IMAGE_KEY);
            if (fakeCam && (!isBlobRef(fakeCam) || await getBlobForRef(fakeCam))) {
                rec[FAKE_CAMERA_IMAGE_KEY] = fakeCam;
            }
        }
        const pomoRaw = localStorage.getItem(POMODORO_PREFS_LS_KEY);
        if (pomoRaw) {
            if (includeImage) {
                rec[POMODORO_PREFS_LS_KEY] = pomoRaw;
            } else {
                try {
                    const parsed = JSON.parse(pomoRaw);
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                        delete parsed.bgImage;
                        rec[POMODORO_PREFS_LS_KEY] = JSON.stringify(parsed);
                    } else {
                        rec[POMODORO_PREFS_LS_KEY] = pomoRaw;
                    }
                } catch {
                    rec[POMODORO_PREFS_LS_KEY] = pomoRaw;
                }
            }
        }
    } catch { /* 私密模式等读盘失败：能带多少带多少 */ }
    return Object.keys(rec).length > 0 ? rec : undefined;
}

const isAllowedDevicePrefKey = (key: string): boolean => {
    if (key === FAKE_CAMERA_IMAGE_KEY || key === POMODORO_PREFS_LS_KEY) return true;
    if (key.startsWith(BOARD_FG_PREFIX)) return key.length > BOARD_FG_PREFIX.length;
    if (key.startsWith(BOARD_IMG_PREFIX)) return key.length > BOARD_IMG_PREFIX.length;
    return false;
};

/** 导入设备本地偏好；旧备份无此字段时不调用 / 传空即不动本机任何键。 */
export async function importDeviceLocalPrefs(rec?: Record<string, string> | null): Promise<void> {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
    try {
        for (const [key, value] of Object.entries(rec)) {
            if (typeof value !== 'string' || !isAllowedDevicePrefKey(key)) continue;
            if (key.startsWith(BOARD_IMG_PREFIX) || key === FAKE_CAMERA_IMAGE_KEY) {
                const stored = value.startsWith('data:') ? await migrateDataUrlToRef(value) : value;
                localStorage.setItem(key, stored);
            } else {
                localStorage.setItem(key, value);
            }
        }
    } catch { /* 写盘失败无妨，用默认偏好 */ }
}
