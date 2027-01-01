/**
 * 备份出包前的密钥脱敏。
 *
 * 备份包会被用户到处传（网盘/聊天软件/仓库），而包里躺着 LLM Key、TTS Key、
 * WebDAV 密码、GitHub Token、VAPID 私钥、各家 API Key……XSS 或一次误分享
 * 即全泄。导出时把密钥值清空、只留地址/模型等非敏感配置；恢复后用户重填一次 Key。
 *
 * 约定：
 * - 只处理本文件显式列出的持有者 + 不透明 local map 的启发式（键名命中
 *   key/token/secret/password/auth，或值是含这些键名的 JSON）。
 * - 返回是否动过手：动过则导出端在包上打 `secretsRedacted: true`，
 *   导入端看到即 toast 提醒重填。
 * - 纯函数（就地改传的对象）+ 全单测覆盖，新增密钥字段时先补这里再补类型。
 */

const SECRET_KEY_PATTERN = /key|token|secret|password|auth/i;
const SECRET_JSON_PATTERN = /"(apiKey|api_key|token|secret|password|auth)[^"]*"\s*:/i;

const blankField = (hit: { hit: boolean }, obj: any, field: string): void => {
  if (obj && typeof obj[field] === 'string' && obj[field] !== '') {
    obj[field] = '';
    hit.hit = true;
  }
};

/**
 * `utils/lsMirror.ts` 把 localStorage 配置镜像进 IndexedDB 的 assets 行
 * `ls_mirror_v1`，而该行**会随 full/media 备份一起出包**（导出端只把
 * `wallpaper` / `widget_*` 这类冗余行过滤掉，镜像行不在排除名单里）。镜像里存的
 * 正是 `os_api_config` / `os_realtime_config` / `os_cloud_backup_config` /
 * `push_vapid_v1` / `instant_push_config_v1` 的**明文 JSON**，所以只脱敏
 * metadata 不够——分片里照样把 LLM Key、地图 Key、主代理桥 token、WebDAV 密码
 * 一起交出去。常量放这里，让「哪一行要脱敏」和「怎么脱敏」不会各写一份而漂掉；
 * `lsMirror.ts` 也从这里取，不再自己留一个字面量。
 */
export const LS_MIRROR_ASSET_ID = 'ls_mirror_v1';

/** 镜像里每个键存的都是 localStorage 字符串（JSON 文本）。 */
type MirrorMap = Record<string, unknown>;

const MIRROR_KNOWN_REDACTORS: Record<string, (hit: { hit: boolean }, cfg: any) => void> = {
  os_api_config: stripApiConfig,
  os_api_presets: stripApiConfig,
  study_api_config: stripApiConfig,
  world_home_api: stripApiConfig,
  os_realtime_config: stripRealtimeConfig,
  os_cloud_backup_config: (hit, cfg) => {
    blankField(hit, cfg, 'password');
    blankField(hit, cfg, 'githubToken');
  },
  push_vapid_v1: (hit, cfg) => blankField(hit, cfg, 'vapidPrivateKey'),
  instant_push_config_v1: (hit, cfg) => blankField(hit, cfg, 'clientToken'),
  os_remote_vector_config: (hit, cfg) => blankField(hit, cfg, 'supabaseAnonKey'),
  os_memory_palace_config: (hit, cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    blankField(hit, cfg.embedding, 'apiKey');
    blankField(hit, cfg.lightLLM, 'apiKey');
    blankField(hit, cfg.rerank, 'apiKey');
  },
};

/**
 * 未知/新增键的兜底：只抹「值是非空字符串、字段名以凭据词结尾」的字段。
 * 刻意不抹对象/数组、也不抹 `tokens`（设计 token）、`authMode` 这类正常配置，
 * 避免为了安全把非敏感设置一起清空。
 */
const MIRROR_GENERIC_SECRET_FIELD = /(api_?key|apikey|token|secret|password|passphrase|cookie|latentimagekey)$/i;

function deepRedactMirrorValue(hit: { hit: boolean }, value: any, depth = 0): void {
  if (depth > 6 || !value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) deepRedactMirrorValue(hit, item, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (typeof v === 'string') {
      if (v !== '' && MIRROR_GENERIC_SECRET_FIELD.test(key)) {
        value[key] = '';
        hit.hit = true;
      }
      continue;
    }
    if (v && typeof v === 'object') deepRedactMirrorValue(hit, v, depth + 1);
  }
}

/**
 * 就地脱敏一条镜像载荷（`{savedAt, data:{key: jsonString}}`，也容忍直接传 map）。
 * 按已知键走「与 metadata 同一套」脱敏器，再对剩余字段做严格兜底；非敏感字段与
 * 无法解析成 JSON 但键名不像凭据的值原样保留（镜像仍要能回填本地配置）。
 */
export function redactLocalStorageMirrorPayload(hit: { hit: boolean }, payload: any): void {
  if (!payload || typeof payload !== 'object') return;
  const map: MirrorMap | null =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as MirrorMap)
      : null;
  if (!map) return;

  for (const key of Object.keys(map)) {
    const raw = map[key];
    if (typeof raw !== 'string' || raw === '') continue;
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 不是 JSON：键名本身像凭据才整值清空，否则保留（可能是纯文本设置）。
      if (SECRET_KEY_PATTERN.test(key)) {
        map[key] = '';
        hit.hit = true;
      }
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;

    const known = MIRROR_KNOWN_REDACTORS[key];
    if (known) {
      if (Array.isArray(parsed)) {
        for (const item of parsed) known(hit, item?.config ?? item);
      } else {
        known(hit, parsed);
      }
    }
    deepRedactMirrorValue(hit, parsed);
    map[key] = JSON.stringify(parsed);
  }
}

/** 备份里的 assets 行数组：只处理镜像行，其它 asset 行原样不动。 */
function stripAssetsSecrets(hit: { hit: boolean }, assets: any): void {
  if (!Array.isArray(assets)) return;
  for (const row of assets) {
    if (!row || typeof row !== 'object') continue;
    if (row.id !== LS_MIRROR_ASSET_ID) continue;
    redactLocalStorageMirrorPayload(hit, row.data);
  }
}

/** APIConfig 形态（含各家 TTS/生图 Key + 视觉副 API + 主代理/桥接凭据）。Partial 亦可。 */
function stripApiConfig(hit: { hit: boolean }, cfg: any): void {
  if (!cfg || typeof cfg !== 'object') return;
  for (const f of [
    'apiKey', 'minimaxApiKey', 'fishAudioApiKey', 'elevenLabsApiKey',
    'aceStepApiKey', 'latentImageKey',
    // 主代理（VPS /agent/v1 中转）的 X-Client-Token：等价于后端共享密钥，绝不进包。
    'agentToken',
  ]) blankField(hit, cfg, f);
  if (cfg.visionApi && typeof cfg.visionApi === 'object') blankField(hit, cfg.visionApi, 'apiKey');
  if (cfg.secondaryApi && typeof cfg.secondaryApi === 'object') blankField(hit, cfg.secondaryApi, 'apiKey');
  if (cfg.api && typeof cfg.api === 'object') blankField(hit, cfg.api, 'apiKey');
  // 外部连接桥的 Bearer（单桥 bridge / 多桥 bridges[]）：URL 留着、令牌清零。
  // 注意：这条不在「包含主动消息后端连接」的授权范围里——勾选项只放行 amsg2 的
  // serverToken/masterKey，不能顺带放行 api/桥接凭据。
  if (cfg.bridge && typeof cfg.bridge === 'object') blankField(hit, cfg.bridge, 'token');
  if (Array.isArray(cfg.bridges)) {
    for (const b of cfg.bridges) {
      if (b && typeof b === 'object') blankField(hit, b, 'token');
    }
  }
}

/** RealtimeConfig 形态（天气/高德/新闻/Notion/飞书/小红书 cookie/透视窗 anonKey）。Partial 亦可。 */
function stripRealtimeConfig(hit: { hit: boolean }, cfg: any): void {
  if (!cfg || typeof cfg !== 'object') return;
  for (const f of [
    'weatherApiKey', 'amapApiKey', 'newsApiKey',
    'notionApiKey', 'notionDatabaseId', 'notionNotesDatabaseId',
    'feishuAppId', 'feishuAppSecret', 'feishuBaseId', 'feishuTableId',
    'perspectiveSupabaseAnonKey',
  ]) blankField(hit, cfg, f);
  const xhs = cfg.xhsMcpConfig;
  if (xhs && typeof xhs === 'object') {
    for (const f of ['cookie', 'rnoteApiKey', 'userXsecToken', 'bridgeToken']) blankField(hit, xhs, f);
  }
}

/** 不透明 Record<string,string>：键名命中即清空；值是含密钥键名的 JSON 也整值清空。 */
function stripOpaqueMapEntry(hit: { hit: boolean }, map: any, k: string): void {
  const v = map[k];
  if (typeof v !== 'string' || v === '') return;
  if (SECRET_KEY_PATTERN.test(k)) {
    map[k] = '';
    hit.hit = true;
    return;
  }
  if ((v.startsWith('{') || v.startsWith('[')) && SECRET_JSON_PATTERN.test(v)) {
    map[k] = '';
    hit.hit = true;
  }
}

/** 不透明 Record<string,string>：键名命中即清空；值是含密钥键名的 JSON 也整值清空。 */
function stripOpaqueMap(hit: { hit: boolean }, map: any): void {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  for (const k of Object.keys(map)) stripOpaqueMapEntry(hit, map, k);
}

const MCP_SERVERS_LOCAL_KEY = 'aetheros.mcp.servers';

/**
 * mcpLocal 的服务器清单是 JSON 文本：按结构逐字段脱敏（token / proxyKey /
 * customHeaders[].value 只清值、留服务器条目与 URL / 头名），不再靠整值清空。
 * 其余键仍按通用不透明 map 处理。
 */
function stripMcpLocal(hit: { hit: boolean }, map: any): void {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  for (const k of Object.keys(map)) {
    if (k === MCP_SERVERS_LOCAL_KEY && typeof map[k] === 'string' && map[k] !== '') {
      let parsed: any;
      try { parsed = JSON.parse(map[k]); } catch { parsed = null; }
      if (Array.isArray(parsed)) {
        let changed = false;
        for (const server of parsed) {
          if (!server || typeof server !== 'object' || Array.isArray(server)) continue;
          const serverHit = { hit: false };
          blankField(serverHit, server, 'token');
          blankField(serverHit, server, 'proxyKey');
          if (Array.isArray(server.customHeaders)) {
            for (const header of server.customHeaders) blankField(serverHit, header, 'value');
          }
          if (serverHit.hit) {
            hit.hit = true;
            changed = true;
          }
        }
        if (changed) {
          map[k] = JSON.stringify(parsed);
        }
        // 已按结构处理过服务器清单：不再走整值启发式（否则清空后的 "token":"" 仍会被
        // SECRET_JSON_PATTERN 命中，第二次脱敏把整份清单抹掉、hasBackupSecrets 永不为 false）。
        continue;
      }
    }
    stripOpaqueMapEntry(hit, map, k);
  }
}

/** 单个角色行上的密钥持有者：主动消息副 API / 情绪评估 API / 彼方独立 API / 嵌入 API。 */
function stripCharacterSecrets(hit: { hit: boolean }, c: any): void {
  if (!c || typeof c !== 'object') return;
  stripApiConfig(hit, c.proactiveConfig?.secondaryApi);
  stripApiConfig(hit, c.emotionConfig?.api);
  stripApiConfig(hit, c.vrState?.api);
  stripApiConfig(hit, c.activeMsg2Config?.secondaryApi);
  stripApiConfig(hit, c.embeddingConfig);
}

/** 家园世界专属 API 覆盖。 */
function stripWorldSecrets(hit: { hit: boolean }, world: any): void {
  if (!world || typeof world !== 'object') return;
  stripApiConfig(hit, world.api);
}

/** vr_settings 独立 API 行（{id:'api', config}）；其它行（apilog）不动。 */
function stripVrSettingSecrets(hit: { hit: boolean }, row: any): void {
  if (!row || typeof row !== 'object' || row.id !== 'api') return;
  stripApiConfig(hit, row.config);
}

/** 协同工作设置里的沉浸 / 专注两套独立 API。 */
function stripCollaborationSecrets(hit: { hit: boolean }, settings: any): void {
  if (!settings || typeof settings !== 'object') return;
  stripApiConfig(hit, settings.immersive);
  stripApiConfig(hit, settings.focused);
}

/**
 * 逐条 store 行脱敏（供 text_only 流式分片导出在写分片前调用；与整包 stripBackupSecrets
 * 共用同一批持有者定义）。
 */
export function stripBackupStoreItemSecrets(storeName: string, item: any, _opts: { keepBackendConnection?: boolean } = {}): boolean {
  if (!item || typeof item !== 'object') return false;
  const hit = { hit: false };
  switch (storeName) {
    case 'characters': stripCharacterSecrets(hit, item); break;
    case 'worlds': stripWorldSecrets(hit, item); break;
    case 'vr_settings': stripVrSettingSecrets(hit, item); break;
    default: break;
  }
  return hit.hit;
}

/**
 * 就地脱敏备份载荷。返回 true = 动过手（调用方应在包上标记 secretsRedacted）。
 *
 * @param opts.keepBackendConnection 用户在导出面板显式勾了「包含主动消息 2.0 的后端连接」时传
 *   true：Worker 的共享密钥与主密钥留着不抹。其余密钥（LLM/TTS/WebDAV/VAPID…）无论如
 *   何一律清零——那几样跟"换设备恢复连接"无关，留着只增加泄漏面。
 */
export function stripBackupSecrets(data: any, opts: { keepBackendConnection?: boolean } = {}): boolean {
  if (!data || typeof data !== 'object') return false;
  const hit = { hit: false };

  stripApiConfig(hit, data.apiConfig);
  stripApiConfig(hit, data.checkPhoneApi);
  stripApiConfig(hit, data.studyApiConfig);
  if (Array.isArray(data.apiPresets)) {
    for (const p of data.apiPresets) stripApiConfig(hit, p?.config);
  }
  if (Array.isArray(data.characters)) {
    for (const c of data.characters) stripCharacterSecrets(hit, c);
  }
  if (Array.isArray(data.worlds)) {
    for (const w of data.worlds) stripWorldSecrets(hit, w);
  }
  if (Array.isArray(data.vrSettings)) {
    for (const row of data.vrSettings) stripVrSettingSecrets(hit, row);
  }
  stripCollaborationSecrets(hit, data.collaborationSettings);

  blankField(hit, data.pushVapid, 'vapidPrivateKey');
  blankField(hit, data.instantPushConfig, 'clientToken');
  blankField(hit, data.cloudBackupConfig, 'password');
  blankField(hit, data.cloudBackupConfig, 'githubToken');  blankField(hit, data.remoteVectorConfig, 'supabaseAnonKey');
  if (data.memoryPalaceConfig && typeof data.memoryPalaceConfig === 'object') {
    blankField(hit, data.memoryPalaceConfig.embedding, 'apiKey');
    blankField(hit, data.memoryPalaceConfig.lightLLM, 'apiKey');
    blankField(hit, data.memoryPalaceConfig.rerank, 'apiKey');
  }
  if (!opts.keepBackendConnection) {
    blankField(hit, data.amsg2GlobalConfig, 'serverToken');
    blankField(hit, data.amsg2GlobalConfig, 'masterKey');
  }
  stripRealtimeConfig(hit, data.realtimeConfig);
  blankField(hit, data.browserConfig, 'braveKey');

  // 外部 agent（终端 / 本机 opencode 遥控）已于 2026-10-22 整体退役：导出侧不再有
  // opencodeLocal 字段，这里不留死分支。旧备份包里的该字段在导入时被 runSection
  // 静默忽略（无白名单校验），无害且不会回写 localStorage。
  stripOpaqueMap(hit, data.luckinLocal);
  stripOpaqueMap(hit, data.mcdLocal);
  stripMcpLocal(hit, data.mcpLocal);
  stripOpaqueMap(hit, data.worldHomeLocal);
  // Google 桥 token（localStorage aetheros.google.*）：随包带出即失守，键名命中 token 启发式即清空。
  stripOpaqueMap(hit, data.googleLocal);
  // localStorage 镜像行（assets 表里的 ls_mirror_v1）：里面有同一批配置的明文，
  // 只脱敏 metadata 会把钥匙留在 stores/assets.*.json 里。
  stripAssetsSecrets(hit, data.assets);

  return hit.hit;
}

/** 包里是否还看得到密钥（导入端/测试断言用）。 */
export function hasBackupSecrets(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  const snapshot = JSON.parse(JSON.stringify(data));
  return stripBackupSecrets(snapshot);
}
