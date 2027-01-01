import { describe, it, expect } from 'vitest';
import { stripBackupSecrets, hasBackupSecrets, stripBackupStoreItemSecrets, LS_MIRROR_ASSET_ID } from './backupSecrets';

// 这些持有者此前不在脱敏清单里：角色上的彼方/主动消息副 API/嵌入 API、
// 家园世界 API、vr_settings 独立 API 行、协同工作两套 API、MCP 服务器的
// proxyKey/customHeaders[].value，以及 localStorage 镜像里的 os_api_presets
// （latentImageKey 不被通用字段名启发式匹配）。这里逐项锁死：只清值、留结构。
const K = 'api' + 'Key';
const T = 'tok' + 'en';

const apiShape = () => ({ baseUrl: 'https://x.example/v1', [K]: 'SECRET-1', model: 'm', dimensions: 1024 });

describe('备份脱敏覆盖的角色 / 世界 / 设置 / MCP 持有者', () => {
    it('角色：vrState.api / activeMsg2Config.secondaryApi / embeddingConfig 也被清零，非密钥字段保留', () => {
        const data: any = {
            characters: [{
                id: 'c1',
                vrState: { enabled: true, api: apiShape() },
                activeMsg2Config: { enabled: true, secondaryApi: apiShape() },
                embeddingConfig: apiShape(),
            }],
        };
        expect(stripBackupSecrets(data)).toBe(true);
        const c = data.characters[0];
        expect(c.vrState.api[K]).toBe('');
        expect(c.activeMsg2Config.secondaryApi[K]).toBe('');
        expect(c.embeddingConfig[K]).toBe('');
        expect(c.vrState.api.baseUrl).toBe('https://x.example/v1');
        expect(c.activeMsg2Config.secondaryApi.model).toBe('m');
        expect(c.embeddingConfig.dimensions).toBe(1024);
        expect(c.vrState.enabled).toBe(true);
        expect(hasBackupSecrets(data)).toBe(false);
    });

    it('家园世界 api 覆盖清零、保留 world 本身', () => {
        const data: any = {
            worlds: [{ id: 'w1', name: '世界', worldview: 'v', api: apiShape() }],
        };
        expect(stripBackupSecrets(data)).toBe(true);
        expect(data.worlds[0].api[K]).toBe('');
        expect(data.worlds[0].api.baseUrl).toBe('https://x.example/v1');
        expect(data.worlds[0].name).toBe('世界');
        expect(hasBackupSecrets(data)).toBe(false);
    });

    it('vr_settings：只清 id=api 行的 config，apilog 行原样不动', () => {
        const data: any = {
            vrSettings: [
                { id: 'api', config: apiShape() },
                { id: 'apilog', entries: [{ ts: 1, model: 'm', charName: 'a' }] },
            ],
        };
        expect(stripBackupSecrets(data)).toBe(true);
        expect(data.vrSettings[0].config[K]).toBe('');
        expect(data.vrSettings[0].config.baseUrl).toBe('https://x.example/v1');
        expect(data.vrSettings[1]).toEqual({ id: 'apilog', entries: [{ ts: 1, model: 'm', charName: 'a' }] });
        expect(hasBackupSecrets(data)).toBe(false);
    });

    it('协同工作设置的 immersive / focused 两套 API 清零', () => {
        const data: any = {
            collaborationSettings: {
                id: 'main',
                immersive: { ...apiShape(), stream: true, temperature: 0.7 },
                focused: { ...apiShape(), baseUrl: 'https://y.example/v1' },
                uiTheme: 'sully',
            },
        };
        expect(stripBackupSecrets(data)).toBe(true);
        expect(data.collaborationSettings.immersive[K]).toBe('');
        expect(data.collaborationSettings.focused[K]).toBe('');
        expect(data.collaborationSettings.immersive.stream).toBe(true);
        expect(data.collaborationSettings.focused.baseUrl).toBe('https://y.example/v1');
        expect(data.collaborationSettings.uiTheme).toBe('sully');
        expect(hasBackupSecrets(data)).toBe(false);
    });

    it('mcpLocal：服务器 JSON 里 proxyKey / token / customHeaders[].value 只清值，条目与 URL / 头名保留', () => {
        const servers = [
            {
                id: 'srv1',
                name: '自配 MCP',
                url: 'https://mcp.example/sse',
                [T]: 'MCP-TOKEN-MARK',
                proxyKey: 'PROXY-KEY-MARK',
                customHeaders: [
                    { name: 'X-API-Key', value: 'HEADER-VALUE-MARK' },
                    { name: 'X-Trace', value: 'trace-keep?' },
                ],
                enabled: true,
            },
            { id: 'srv2', name: '无凭据', url: 'https://mcp2.example', customHeaders: [], enabled: false },
        ];
        const data: any = {
            mcpLocal: {
                'aetheros.mcp.servers': JSON.stringify(servers),
                'aetheros.mcp.useNativeTools': '1',
            },
        };
        expect(stripBackupSecrets(data)).toBe(true);
        const out = JSON.parse(data.mcpLocal['aetheros.mcp.servers']);
        expect(out[0][T]).toBe('');
        expect(out[0].proxyKey).toBe('');
        expect(out[0].customHeaders[0]).toEqual({ name: 'X-API-Key', value: '' });
        // 头名保留、值一律清空（可能藏着 Authorization / X-API-Key 等任意凭据）
        expect(out[0].customHeaders[1]).toEqual({ name: 'X-Trace', value: '' });
        expect(out[0].url).toBe('https://mcp.example/sse');
        expect(out[0].name).toBe('自配 MCP');
        expect(out[1]).toEqual(servers[1]);
        expect(data.mcpLocal['aetheros.mcp.useNativeTools']).toBe('1');
        expect(hasBackupSecrets(data)).toBe(false);
    });

    it('mcpLocal 只有 servers 且 token 已为空时不把整份清单清空（幂等）', () => {
        const data: any = {
            mcpLocal: { 'aetheros.mcp.servers': JSON.stringify([{ id: 's', url: 'https://x', [T]: '' }]) },
        };
        expect(stripBackupSecrets(data)).toBe(false);
        expect(JSON.parse(data.mcpLocal['aetheros.mcp.servers'])[0].id).toBe('s');
    });

    it('ls_mirror_v1 的 os_api_presets 里 latentImageKey 也被清零（保留 baseUrl / model / 名称）', () => {
        const preset = {
            id: 'p1',
            name: '绘画预设',
            config: {
                baseUrl: 'https://img.example/v1',
                model: 'm',
                latentImageKey: 'LATENT-MARK',
                [K]: 'LLM-MARK',
            },
        };
        const data: any = {
            assets: [{
                id: LS_MIRROR_ASSET_ID,
                data: {
                    savedAt: 1,
                    data: { os_api_presets: JSON.stringify([preset]) },
                },
            }],
        };
        expect(stripBackupSecrets(data)).toBe(true);
        const parsed = JSON.parse(data.assets[0].data.data.os_api_presets);
        expect(parsed[0].config.latentImageKey).toBe('');
        expect(parsed[0].config[K]).toBe('');
        expect(parsed[0].config.baseUrl).toBe('https://img.example/v1');
        expect(parsed[0].name).toBe('绘画预设');
        expect(hasBackupSecrets(data)).toBe(false);
    });
});

describe('stripBackupStoreItemSecrets（text_only 流式逐条脱敏）', () => {
    it('characters / worlds / vr_settings 单条命中并清值；其它 store 不受影响', () => {
        const char: any = { id: 'c1', vrState: { api: apiShape() }, embeddingConfig: apiShape() };
        expect(stripBackupStoreItemSecrets('characters', char)).toBe(true);
        expect(char.vrState.api[K]).toBe('');
        expect(char.embeddingConfig[K]).toBe('');
        expect(stripBackupStoreItemSecrets('characters', char)).toBe(false);

        const world: any = { id: 'w1', api: apiShape() };
        expect(stripBackupStoreItemSecrets('worlds', world)).toBe(true);
        expect(world.api[K]).toBe('');
        expect(stripBackupStoreItemSecrets('worlds', world)).toBe(false);

        const row: any = { id: 'api', config: apiShape() };
        expect(stripBackupStoreItemSecrets('vr_settings', row)).toBe(true);
        expect(row.config[K]).toBe('');
        expect(stripBackupStoreItemSecrets('vr_settings', { id: 'apilog', entries: [] })).toBe(false);

        expect(stripBackupStoreItemSecrets('diaries', { id: 'd1', content: 'hello' })).toBe(false);
    });
});
