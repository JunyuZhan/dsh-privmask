/**
 * dsh-privmask — DeepSeek Harness 本地脱敏插件（Host-only 静态版）。
 *
 * 在 `llm/stream` 水瀑拦截每次发往云端大模型的请求：把密钥、PII、中文实体
 * （姓名/身份证/统一社会信用代码/手机/座机/银行卡/案号/车牌/证件/出生日期/
 * 公司/司法机关/地址
 *
 * 用户输入与工具结果在写入本地会话日志前遮罩为占位符；模型回复经入站还原
 * 以原值落盘与显示，还原值再次出站时重新脱敏。云端只看到 `[REDACTED_类别_N]`
 * 占位符（同一次请求内同类值映射同一占位符）。
 *
 * @module dsh-privmask
 */
import z from '@deepseek-ai/schemastery';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createEngine } from './engine.js';
import { restoreChunkText, restoreJson, splitPlaceholderTail, countPlaceholderMisses, restoreBlocksForDisplay, restoreWireData, restoreRecord, restoreRecords } from './restore.js';

const execFileAsync = (cmd, args, opts) => new Promise((resolve, reject) => {
  execFile(cmd, args, opts, (error, stdout, stderr) => (error ? reject(error) : resolve({ stdout, stderr })));
});
/** 本地 OCR 支持的图片类型（与 dsh-image-text-fallback 保持一致） */
const OCR_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * 本地 OCR 解释器路径（跨平台）：Python venv 在 Windows 下是 `Scripts\python.exe`，
 * POSIX 下是 `bin/python`。写死 bin/python 会让 Windows 上的 localOcr 直接找不到解释器。
 * @param {string} [homeDir] 家目录（默认当前用户）。
 * @param {string} [platform] 平台标识（默认 process.platform，便于测试）。
 */
export function ocrPythonPath(homeDir = homedir(), platform = process.platform) {
  return platform === 'win32'
    ? join(homeDir, '.ocr-tool', 'venv', 'Scripts', 'python.exe')
    : join(homeDir, '.ocr-tool', 'venv', 'bin', 'python');
}

export const name = 'privmask';

/** 插件名（用于 cordis.yml 挂载行的 id，与 name 一致）。 */
/** 等待 llm 服务就绪后再 apply，否则 ctx.get('llm') 为空导致拦截钩子静默不注册。 */
export const inject = ['llm'];

/** 运行时配置字段（单一来源；下面派生「宿主可见的 Config」与「插件自用的纯 schema」）。 */
const FIELDS = {
  /** 总开关 */
  enabled: z.boolean().default(true),
  /** 路径脱敏（会破坏文件类工具的路径回传，默认关） */
  redactPaths: z.boolean().default(false),
  /** 工具描述/参数 schema 中的敏感信息脱敏（默认开：schema 若含敏感值也会在上云前遮罩；
   *  若担心遮罩影响模型对工具用途的理解，可显式设为 false） */
  redactToolMeta: z.boolean().default(true),
  /** 同一会话内跨请求保持同一值映射同一占位符（利于模型跨轮关联实体） */
  persistMapping: z.boolean().default(true),
  /** 非文本内容（图片/文件块）策略：strip=移除后放行(默认), block=拒绝请求, allow=原样透传 */
  nonTextPolicy: z.union([z.const('block'), z.const('strip'), z.const('allow')]).default('strip'),
  /** 显式承认风险后才允许非文本原样透传（默认 false：allow 也会拒绝，需先本地 OCR/脱敏） */
  allowRawMedia: z.boolean().default(false),
  /** base64 文本预检（默认关）：媒体/文件块中可判定为 UTF-8 文本的 base64 载荷先解码脱敏再回编码上云；
   *  二进制与不可判定内容仍按 nonTextPolicy 处置（不是 OCR） */
  preflightBase64: z.boolean().default(false),
  /** 自定义敏感词表（不受角色上下文限制，边界匹配即脱敏）：如当事人姓名/别名/机构简称 */
  customTerms: z.array(z.string()).default([]),
  /** 白名单：这些值即使命中规则也原样保留（用于标记放行误报） */
  preserveValues: z.array(z.string()).default([]),
  /** 长 hex/base64 串脱敏 */
  longTokens: z.boolean().default(true),
  /** 移除 x-deepseek-harness-session-id 关联头 */
  dropSessionId: z.boolean().default(true),
  /** 中文实体识别 */
  cnEntities: z.boolean().default(true),
  /** 身份证 18 位严格校验（默认开）：仅校验位合法的号码脱敏；关闭后日期段合理或带「身份证号」上下文的号码也脱敏 */
  strictId18: z.boolean().default(true),
  /** 入站还原（默认开）：云端返回的占位符在本地还原为原值（响应显示/工具执行用），下次出站会重新脱敏 */
  restoreInbound: z.boolean().default(true),
  /** 凭据类脱敏（密钥/token/密码等，默认开）：模型永远不需要，脱敏零损失 */
  redactCredentials: z.boolean().default(true),
  /** 地址类脱敏（省市区乡/住址，默认开）：当事人隐私核心，起草文书靠入站还原写回真值 */
  redactAddress: z.boolean().default(true),
  /** 姓名脱敏（默认开）：姓名是对象唯一性信息 */
  redactNames: z.boolean().default(true),
  /** 公司名称脱敏（默认开）：法人唯一标识 */
  redactCompanies: z.boolean().default(true),
  /** 机关/单位名称脱敏（默认开）：单位唯一标识 */
  redactOrgs: z.boolean().default(true),
  /** 案号脱敏（默认关）：公开案件标识，不涉及个人隐私，管辖/关联判断需要真值 */
  redactCaseNumbers: z.boolean().default(false),
  /** 出生日期脱敏（默认关）：非唯一信息，年龄/时效计算需要真值 */
  redactDob: z.boolean().default(false),
  /** 严格模式：脱敏异常时拒绝请求（true），绝不把未脱敏数据发往云端 */
  failClosed: z.boolean().default(true),
  /** 严格模式：发现未检查的未知字段（非普通对象/函数等）时拒绝请求 */
  strictUnknown: z.boolean().default(true),
  /** 离境审计（默认开）：每笔发往云端大模型的请求写一行本地 JSONL（$DSH_HOME/privmask-egress.jsonl） */
  egressAudit: z.boolean().default(true),
  /** 本地 OCR 兜底（默认关）：把图片附件在本地转成文本后再进脱敏/上云管线；
   *  依赖 ~/.ocr-tool（与 dsh-image-text-fallback 相同的本地视觉服务）；未启用时图片仍按 nonTextPolicy 处置 */
  localOcr: z.boolean().default(false),
  /** 高级/测试：自定义 OCR 命令（argv 数组）；空则使用默认 ~/.ocr-tool/ocr.py 调用 */
  localOcrCommand: z.array(z.string()).default([]),
  /** 每次脱敏打印一行统计日志 */
  logRedactions: z.boolean().default(true),
};

/**
 * 宿主可见的 schema：0.1.7+ 的 SettingsForms **只**把标了 `meta.volatile` 的字段纳入设置表单
 * （`volatileForm()` 对没有 volatile 字段的对象返回 undefined，整个插件条目都不进表单），
 * 并把它们的值换成交互盒（`{ get(), [write] }`）；而 schemastery ≤3.18.2（0.1.5 宿主）
 * 没有 `Schema.prototype.volatile`，直接调用会在加载期抛错——所以按能力派生。
 *
 * 注意：schemastery 的 `Schema(x)` 对已有 schema **返回同一实例**（不是克隆），所以
 * `markVolatile` 会就地改写这些子 schema —— 因此下面用同一个 schema 校验后**解盒**，
 * 而不再另建一份「纯 schema」（那样会被一起改成 volatile，解析出一堆盒子）。
 */
function markVolatile(schema) {
  if (typeof schema.volatile !== 'function') return schema;
  if (!schema.dict) return schema.volatile();
  return z.object(Object.fromEntries(Object.entries(schema.dict).map(([key, child]) => [key, markVolatile(child)])));
}
export const Config = markVolatile(z.object(FIELDS));

/** 活引用盒判定（0.1.7+ 的 schemastery 把 volatile 字段解析成 `{ get(), [write] }`）。 */
const isLiveRef = (v) => typeof v === 'object' && v !== null && typeof v.get === 'function';

/**
 * 校验配置并解盒——**所有内部消费者都应走这里**（`apply` 与各 CLI）。
 * 直接 `Config(raw)` 在 schemastery ≥3.18.4 上会把 volatile 字段解析成活引用盒，
 * 后续 `cfg.xxx.includes(...)` 之类立刻炸（CI 真机与本地都踩到过）。
 */
export function resolveConfig(raw) {
  const unbox = (v) => (isLiveRef(v) ? v.get() : v);
  const input = Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, unbox(v)]));
  return Object.fromEntries(Object.entries(Config(input)).map(([k, v]) => [k, unbox(v)]));
}


// ─────────────────────────── 插件主体 ───────────────────────────

export function apply(ctx, config = {}) {
  // 统一走 schema 校验：程序化 apply() 与 cordis yml 加载行为一致，
  // 默认值单一来源，非法配置响亮失败（消除 schema/手写两份默认值漂移）
  //
  // 0.1.7+（SettingsForms）把 volatile 字段的值传成「活引用盒」`{ get(), [write] }`：
  // 校验前先拆盒取当前值，同时留着盒子做变更探测（用户改设置后无需重载进程）。
  const isLiveRef = (v) => typeof v === 'object' && v !== null && typeof v.get === 'function';
  const unbox = (v) => (isLiveRef(v) ? v.get() : v);
  const unboxAll = (raw) => Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, unbox(v)]));
  const liveRefs = Object.fromEntries(Object.entries(config || {}).filter(([, v]) => isLiveRef(v)));
  /** 解盒后的入参既用于校验，也留作刷新时的底（宿主可能只把部分字段做成盒）。 */
  const plainBase = unboxAll(config);
  let cfg;
  try {
    cfg = unboxAll(Config(plainBase));
  } catch (error) {
    throw new Error('[privmask] 配置校验失败: ' + (error && error.message ? error.message : error));
  }

  /** 有活引用盒时探测设置是否被改：变了就按新值重建配置与引擎（等价于旧宿主的 watch）。 */
  let liveSignature = JSON.stringify(cfg);
  function refreshLiveConfig() {
    if (Object.keys(liveRefs).length === 0) return;
    let next;
    try {
      next = unboxAll(Config({ ...plainBase, ...unboxAll(liveRefs) }));
    } catch { return; /* 用户填了非法值：保持上一份有效配置，等改正后再生效 */ }
    const signature = JSON.stringify(next);
    if (signature === liveSignature) return;
    liveSignature = signature;
    cfg = next;
    engine = createEngine(cfg);
    if (cfg.logRedactions) {
      console.log('[privmask] 设置已更新（volatile 活引用，live 生效）: enabled=' + cfg.enabled + ' redactNames=' + cfg.redactNames + ' redactCompanies=' + cfg.redactCompanies + ' redactOrgs=' + cfg.redactOrgs + ' redactAddress=' + cfg.redactAddress + ' redactCredentials=' + cfg.redactCredentials);
    }
    emitStats('settingsUpdated', { enabled: cfg.enabled, fields: Object.keys(next).length, source: 'volatile' });
  }

  // ── 诊断日志（文件 + 控制台）：定位真实环境入站还原问题 ──
  const DIAG_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'privmask-restore.log');
  const DIAG_MAX = 5 * 1024 * 1024;
  let diagTail = Promise.resolve();
  function diag(line) {
    if (cfg.logRedactions) console.log('[privmask] ' + line);
    // 串行追加 + 超限轮转（与 egress 审计同策略）：诊断日志此前无上限，长期运行会无限增长
    const msg = new Date().toISOString() + ' ' + line + '\n';
    diagTail = diagTail.then(async () => {
      try {
        const st = await stat(DIAG_FILE).catch(() => null);
        if (st !== null && st.size > DIAG_MAX) await rename(DIAG_FILE, DIAG_FILE + '.1').catch(() => {});
      } catch { /* 轮转失败不阻塞主链路 */ }
      await appendFile(DIAG_FILE, msg);
    }).catch(() => {});
  }
  diag('启动 cfg: restoreInbound=' + cfg.restoreInbound + ' dropSessionId=' + cfg.dropSessionId + ' persistMapping=' + cfg.persistMapping + ' nonTextPolicy=' + cfg.nonTextPolicy + ' preflightBase64=' + cfg.preflightBase64 + ' egressAudit=' + cfg.egressAudit + ' enabled=' + cfg.enabled);
  if (cfg.restoreInbound && !cfg.persistMapping) {
    console.warn('[privmask] restoreInbound=true 且 persistMapping=false：流内实时还原仍生效，但浏览器历史展示层无法把已落盘占位符还原为原文（展示层还原依赖会话持久映射）');
  }

  // ── 宿主适配自检：升级后“有没有降级”要一眼可见，而不是静默 ──
  const adaptProbe = (() => {
    const out = { llm: false, settings: false, loaderEntries: null, sessionController: false }
    try {
      out.llm = Boolean(ctx.get && ctx.get('llm'))
      out.settings = Boolean(ctx.get && ctx.get('settings'))
    } catch { /* ignore */ }
    try {
      const loader = (ctx.get && ctx.get('loader')) || ctx.loader
      if (loader && typeof loader.entries === 'function') {
        let entries = 0
        for (const entry of loader.entries()) {
          if (!entry) continue
          entries += 1
          if (entry.id === 'session-controller') out.sessionController = true
        }
        out.loaderEntries = entries
      }
    } catch { /* ignore */ }
    return out
  })()
  const degraded = []
  if (!adaptProbe.sessionController) degraded.push('sessionController（展示层还原不可用，界面用户消息显示占位符）')
  console.log('[privmask] 适配检查: llm=' + (adaptProbe.llm ? '✓' : '✗')
    + ' settings=' + (adaptProbe.settings ? '✓' : '惰性注册（服务就绪后自动启用）')
    + ' 模块表条目=' + String(adaptProbe.loaderEntries)
    + ' sessionController=' + (adaptProbe.sessionController ? '✓' : '✗')
    + (degraded.length ? '；降级项：' + degraded.join('；') : '；全量能力可用'));

  const llm = ctx.get('llm');
  if (llm === undefined) {
    // 理论上 inject: ['llm'] 已保证服务存在；这里仅作兜底并明确告警
    console.warn('[privmask] llm 服务不可用，脱敏拦截未注册（请确认 dsh-llm 已加载）');
    return;
  }

  // ── 本地 OCR 兜底（M3，默认关）：启用 localOcr 时，在请求进入 llm/stream 水瀑前
  // 先把 image 附件转成本地 OCR 文本（与 dsh-image-text-fallback 同构、可叠加）：
  // OCR 文本随后走常规脱敏，图片字节不出本地。依赖 ~/.ocr-tool 本地视觉服务。──
  if (cfg.localOcr) {
    const attachmentsSvc = () => (ctx.get && ctx.get('attachments')) || ctx.attachments;
    const shortError = (error) => String(error && error.message ? error.message : error)
      .replace(/[A-Za-z]:\\[^\s"'*?<>|]*/g, '<路径>') // Windows 盘符路径（C:\Users\...）
      .replace(/\/[^\s:]*/g, '<路径>')
      .slice(0, 200);
    const runOcrFile = async (file, signal) => {
      const cmd = cfg.localOcrCommand.length > 0
        ? cfg.localOcrCommand
        : [ocrPythonPath(), join(homedir(), '.ocr-tool', 'ocr.py')];
      for (const profile of ['balanced', 'accurate']) {
        let out = null;
        try {
          const args = profile === 'balanced'
            ? [...cmd.slice(1), file, '--mode', 'json', '--both']
            : [...cmd.slice(1), file, '--mode', 'json', '--both', '--profile', 'accurate'];
          const { stdout } = await execFileAsync(cmd[0], args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024, signal });
          out = JSON.parse(stdout.trim());
        } catch (error) {
          return { ok: false, error: shortError(error) };
        }
        if (out && out.ok) return { ok: true, text: String(out.result ?? '') };
        if (profile === 'accurate') {
          return { ok: false, error: shortError((out && (out.metadata && out.metadata.error)) || (out && out.error) || 'unknown') };
        }
      }
      return { ok: false, error: 'unknown' };
    };
    const ocrImage = async (attachment, signal, cache) => {
      const key = attachment && attachment.attachmentId;
      if (key !== undefined && key !== null && cache.has(key)) return cache.get(key);
      const fail = (error) => {
        const r = { ok: false, error: shortError(error) };
        if (key !== undefined && key !== null) cache.set(key, r);
        return r;
      };
      const att = attachmentsSvc();
      if (!att || typeof att.readImage !== 'function') {
        return fail('attachments 服务不可用，无法本地 OCR（图片将按 nonTextPolicy 处置）');
      }
      let stored = null;
      try {
        stored = await att.readImage(attachment, signal);
      } catch (error) {
        return fail(error);
      }
      const ext = OCR_EXT[(attachment && attachment.mediaType) || ''] || 'png';
      const dir = await mkdtemp(join(tmpdir(), 'privmask-ocr-'));
      const file = join(dir, 'img-' + randomUUID() + '.' + ext);
      try {
        await writeFile(file, stored && stored.data);
        const r = await runOcrFile(file, signal);
        if (key !== undefined && key !== null) cache.set(key, r);
        return r;
      } catch (error) {
        return fail(error);
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    };
    const visitBlocks = async (blocks, cache, signal, replaced) => {
      let changed = false;
      const out = [];
      for (const block of blocks || []) {
        if (!block || typeof block !== 'object') { out.push(block); continue; }
        if (block.type === 'image' && block.attachment) {
          changed = true;
          replaced.value += 1;
          const r = await ocrImage(block.attachment, signal, cache);
          if (r.ok) {
            out.push({ type: 'text', text: String(r.text) });
          } else if (cfg.nonTextPolicy === 'block') {
            out.push(block); // 保持原块：llm/stream 门禁会整体拒绝
          } else {
            out.push({ type: 'text', text: '(图片本地OCR不可用: ' + r.error + ')' });
          }
          continue;
        }
        if (block.type === 'tool-result' && Array.isArray(block.content)) {
          const inner = await visitBlocks(block.content, cache, signal, replaced);
          if (inner.changed) {
            changed = true;
            out.push({ ...block, content: inner.blocks });
          } else {
            out.push(block);
          }
          continue;
        }
        out.push(block);
      }
      return { changed, blocks: changed ? out : blocks };
    };
    const downgrade = async (options) => {
      if (!options || !Array.isArray(options.messages)) return options;
      const cache = new Map();
      const replaced = { value: 0 };
      let changed = false;
      const messages = [];
      for (const m of options.messages) {
        if (m && Array.isArray(m.content)) {
          const r = await visitBlocks(m.content, cache, options.signal, replaced);
          if (r.changed) {
            changed = true;
            messages.push({ ...m, content: r.blocks });
          } else {
            messages.push(m);
          }
        } else {
          messages.push(m);
        }
      }
      if (!changed) return options;
      if (cfg.logRedactions) {
        console.log('[privmask] 本地 OCR 已替换 ' + replaced.value + ' 个图片块（图片字节不出本地）');
      }
      return { ...options, messages };
    };
    const origPrepare = typeof llm.prepareCall === 'function' ? llm.prepareCall.bind(llm) : null;
    if (origPrepare) {
      llm.prepareCall = async (callConfig, signal) => {
        const call = await origPrepare(callConfig, signal);
        const callStream = call && typeof call.stream === 'function' ? call.stream.bind(call) : null;
        if (!callStream) return call;
        return {
          ...call,
          stream: async function* (options) {
            yield* callStream(await downgrade(options));
          },
        };
      };
    }
    const origStreamMethod = typeof llm.stream === 'function' ? llm.stream.bind(llm) : null;
    if (origStreamMethod) {
      llm.stream = async function* (options) {
        yield* origStreamMethod(await downgrade(options));
      };
    }
    const origResolveInfo = typeof llm.resolveModelInfo === 'function' ? llm.resolveModelInfo.bind(llm) : null;
    if (origResolveInfo) {
      llm.resolveModelInfo = async (provider, model, signal) => {
        const info = await origResolveInfo(provider, model, signal);
        if (info && (!Array.isArray(info.inputModalities) || !info.inputModalities.includes('image'))) {
          return { ...info, inputModalities: undefined };
        }
        return info;
      };
    }
    if (cfg.logRedactions) {
      console.log('[privmask] 本地 OCR 兜底已启用：图片附件将在本地转文本后进入脱敏管线（localOcr=true）');
    }
  }

  let engine = createEngine(cfg);
  const SEEN = new WeakSet();
  const stats = { requests: 0, redacted: 0, fields: 0, blocked: 0, errors: 0, restoreMisses: 0, lastError: null };

  // ── 离境审计：每笔发往云端的 llm 请求留痕（本地 JSONL，随 restore 日志同目录；
  // 只记录脱敏决策与媒体处置计数，不记录消息原文，避免审计日志本身成为明文副本）──
  const EGRESS_FILE = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'privmask-egress.jsonl');
  const EGRESS_MAX = 10 * 1024 * 1024;
  let egressTail = Promise.resolve();
  let egressDirReady = null;
  function auditEgress(entry) {
    if (!cfg.egressAudit) return;
    const line = JSON.stringify({ v: 1, ts: new Date().toISOString(), ...entry }) + '\n';
    egressTail = egressTail.then(async () => {
      if (egressDirReady === null) {
        egressDirReady = mkdir(dirname(EGRESS_FILE), { recursive: true }).catch(() => {});
      }
      await egressDirReady;
      try {
        const st = await stat(EGRESS_FILE).catch(() => null);
        if (st !== null && st.size > EGRESS_MAX) {
          await rename(EGRESS_FILE, EGRESS_FILE + '.1').catch(() => {});
        }
      } catch { /* 旋转失败不阻塞主链路 */ }
      await appendFile(EGRESS_FILE, line);
    }).catch((error) => {
      console.warn('[privmask] 出站审计写入失败: ' + (error && error.message ? error.message : error));
    });
  }
  const mediaOf = (rctx) => ({
    dropped: rctx ? (rctx.mediaDropped || 0) : 0,
    preflight: rctx ? (rctx.mediaPreflight || 0) : 0,
    raw: rctx ? (rctx.mediaRaw || 0) : 0,
  });

  // ── 运行时设置（dsh-settings 命名空间）：用户在界面改开关后 live 生效 ──
  // 注册失败（settings 服务不可用/非 profile 环境）则保持配置模式，不影响主链路。
  let settingsScope = null;
  let settingsApplied = false;
  function installSettingsNamespace() {
    if (settingsApplied || typeof ctx.inject !== 'function') return;
    // 官方推荐访问方式：ctx.inject 软依赖，settings 服务可用时自动回调；
    // 服务缺失（如无 settings provider 的 profile）时保持配置文件模式，不影响主链路。
    ctx.inject(['settings'], (sctx) => {
      if (settingsApplied) return;
      try {
        const settings = sctx.settings;
        // 上游改过两代设置 API：0.1.1–0.1.5 是「插件注册命名空间 + watch」；
        // 0.1.7 起换成 SettingsForms（插件声明自动页策略，写回 profile 后由 loader 重新 apply）。
        if (typeof settings.register !== 'function') {
          if (typeof settings.configure !== 'function') {
            throw new Error('settings 服务既无 register 也无 configure（形态未知，可能又变了）');
          }
          settings.configure({ auto: true });
          settingsApplied = true;
          if (cfg.logRedactions) {
            console.log('[privmask] 运行时设置已注册（0.1.7+ SettingsForms：自动页已声明，配置写回 profile 后由 loader 重载生效）');
          }
          return;
        }
        settingsScope = sctx.settings.register('privmask', Config, {
          base: cfg,
          applies: 'live',
        });
        settingsScope.watch((next) => {
          // 用户覆盖优先的解析结果 → 重建引擎与配置（钩子经 let 绑定读到最新值）
          // 校验后解盒：0.1.7+ 的 schemastery 会把 volatile 字段解析成活引用盒，不能直接当值用
          const resolved = unboxAll(Config(next));
          cfg = resolved;
          engine = createEngine(cfg);
          if (cfg.logRedactions) {
            console.log('[privmask] 设置已更新（live 生效）: enabled=' + cfg.enabled + ' redactNames=' + cfg.redactNames + ' redactCompanies=' + cfg.redactCompanies + ' redactOrgs=' + cfg.redactOrgs + ' redactAddress=' + cfg.redactAddress + ' redactCredentials=' + cfg.redactCredentials);
          }
          emitStats('settingsUpdated', { enabled: cfg.enabled, fields: Object.keys(resolved).length });
        });
        settingsApplied = true;
        if (cfg.logRedactions) {
          console.log('[privmask] 运行时设置已注册（dsh-settings 命名空间 privmask，live 生效）');
        }
      } catch (error) {
        if (cfg.logRedactions) {
          console.warn('[privmask] settings 命名空间注册失败，保持配置模式: ' + (error && error.message ? error.message : error));
        }
      }
    });
  }
  try { installSettingsNamespace(); } catch (error) {
    console.warn('[privmask] 设置命名空间安装失败（保持配置文件模式，不影响脱敏主链路）', error);
  }

  /** 结构化事件缝：供 UI/审计消费；消费方异常不影响主链路 */
  function emitStats(kind, detail) {
    if (typeof ctx.emit !== 'function') return;
    try {
      ctx.emit('privmask/stats', { kind, ...detail, ts: Date.now() });
    } catch { /* 事件消费方异常不影响主链路 */ }
  }

  function failClosedStream(error) {
    const message = 'privmask: 脱敏失败，请求已被拦截: ' + String(error && error.message ? error.message : error);
    return (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'PRIVMASK_REDACTION_FAILED' } } };
    })();
  }

  function blockedStream(reason) {
    const message = 'privmask: ' + reason + '（nonTextPolicy=block；如需发送图片/文件请配置为 strip 或 allow）';
    return (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'PRIVMASK_NON_TEXT_BLOCKED' } } };
    })();
  }

  // 入站还原：把云端返回流里的占位符按会话映射还原为原值（仅本地）。
  // 替换按占位符长度降序，避免 EMAIL_1 与 EMAIL_10 部分匹配；
  // text/reasoning 的 delta 尽力还原（含跨 delta 的尾部缓冲重组），block-end 为权威结果。
  // 排序在每条流只做一次；无占位符的 chunk 直接短路，避免大映射下的无谓开销。
  const MAX_PH_LEN = 48; // 占位符最长形态 [REDACTED_类别_N]
  /** 从还原后的文本尾部提取「可能是占位符前缀」的未完成片段（跨 delta 重组用） */
  function restoreStream(stream, rev, sessionId) {
    const entries = [...rev.entries()].sort((a, b) => b[0].length - a[0].length);
    let misses = 0;
    const missedSamples = new Set();
    const noteMisses = (text) => {
      const n = countPlaceholderMisses(text);
      if (n === 0) return;
      misses += n;
      for (const ph of text.match(/\[REDACTED_[A-Z0-9_]+_\d+\]/g) || []) {
        if (missedSamples.size < 3) missedSamples.add(ph);
      }
    };
    return (async function* () {
      let pending = '';
      let pendingType = null;
      try {
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
            const combined = pending + chunk.text;
            const restored = restoreChunkText(combined, entries);
            const { head, tail } = splitPlaceholderTail(restored);
            pending = tail;
            pendingType = tail === '' ? null : chunk.type;
            if (head !== '') yield { ...chunk, text: head };
          } else if (chunk.type === 'block-end') {
            pending = '';
            pendingType = null;
            const block = chunk.block;
            if (block.type === 'text' || block.type === 'reasoning') {
              const t = restoreChunkText(block.text, entries);
              noteMisses(t);
              yield { ...chunk, block: { ...block, text: t } };
            } else if (block.type === 'tool-call') {
              if (typeof block.arguments === 'string') {
                const a = restoreChunkText(block.arguments, entries);
                noteMisses(a);
                yield { ...chunk, block: { ...block, arguments: a } };
              } else {
                const a = restoreJson(block.arguments, entries);
                yield a === block.arguments ? chunk : { ...chunk, block: { ...block, arguments: a } };
              }
            } else {
              yield chunk;
            }
          } else {
            yield chunk;
          }
        }
      } finally {
        // 流在没有 block-end 的情况下结束且尾部残留疑似占位符前缀：
        // 原样冲刷，避免静默吞掉文本（不完整占位符不含原值，冲刷无泄漏风险）
        if (pending !== '') {
          noteMisses(pending);
          yield { type: pendingType || 'text-delta', text: pending };
        }
        if (misses > 0) {
          stats.restoreMisses += misses;
          emitStats('restoreMiss', { sessionId, count: misses, samples: [...missedSamples] });
          if (cfg.logRedactions) {
            const sample = [...missedSamples].join(' ');
            console.log('[privmask] 入站还原未命中占位符 ' + misses + ' 处 session=' + String(sessionId) + (sample ? ' 例: ' + sample : '') + '（映射被逐出或模型改写）');
          }
        }
      }
    })();
  }

  // 核心拦截：llm/stream 水瀑（dsh 唯一请求边界，在 agent-loop 不变式之后运行）。
  //
  // 架构约束（来自 dsh 源码）：
  // 1. agent-loop 构建的请求被 deepFreeze 冻结，且用 WeakSet 标记（isAgentLoopRequest），
  //    因此无法原地修改 options，也无法把脱敏副本塞回原水瀑（next() 只传原参数）。
  // 2. adapter 会按 options.sessionId 发送 x-deepseek-harness-session-id 头，
  //    所以脱敏副本必须删除 sessionId 才能真正去掉该头。
  // 3. 因此脱敏后只能「重入水瀑」：llm.stream(projected) 重新跑一遍水瀑，
  //    我们的 hook 通过 SEEN 放行，其余 hook 只看到脱敏副本；
  //    projected 未被打上 agent-loop 标记，不变式会跳过它，不会误触发校验失败。
  // 4. checkpoint 等前置 hook 在原水瀑中先于我们执行（带 sessionId），
  //    所以会话持久化仍正常；重入后的 checkpoint 因 sessionId 已删而跳过，不会重复。
  // 5. 只有 message.content 会上云（source 元数据不序列化）；reasoning 会上云
  //    （reasoning_content），compaction/session-title 等辅助调用也经过本水瀑——
  //    它们都会被脱敏（生成脱敏副本重入水瀑）；日志落盘遮罩由 agent/pre-step、
  //    tools/post-execute 与 ptc-dispatch-log 负责，模型回复经入站还原以真值落盘。
  ctx.on('llm/stream', (options, next) => {
    refreshLiveConfig(); // 0.1.7 的 volatile 活引用：用户改设置后下一次请求即生效
    if (!cfg.enabled || SEEN.has(options)) return next();
    // 展示层还原惰性安装：web profile 中 sessionController 可能晚于插件加载
    tryInstallDisplayRestore();
    // 入站还原包装：无论请求是否被脱敏，响应流都做占位符→原值还原
    // （原实现只在“请求被脱敏/删除 sessionId”分支包装，早退路径会漏掉还原）
    const wrapRestore = (stream, rctx) => {
      if (!cfg.restoreInbound) return stream;
      const rev = engine.reverseMap(rctx);
      if (rev.size === 0) {
        diag('还原跳过：会话映射为空 sessionId=' + String(options.sessionId) + ' messages=' + String(options.messages && options.messages.length) + ' keys=' + JSON.stringify(Object.keys(options)));
        return stream;
      }
      return restoreStream(stream, rev, options.sessionId);
    };
    try {
      const { result, rctx } = engine.sanitizeRequest(options);
      if (result !== null && typeof result === 'object' && result.blocked !== undefined) {
        stats.requests += 1;
        stats.blocked += 1;
        emitStats('blocked', { provider: options.provider, model: options.model, reason: result.blocked });
        if (cfg.logRedactions) {
          console.log('[privmask] 已拦截请求 provider=' + options.provider + ' model=' + options.model + ' 原因=' + result.blocked);
        }
        auditEgress({ provider: options.provider, model: options.model, decision: 'blocked', reason: result.blocked });
        return blockedStream(result.blocked);
      }
      const projected = result;
      if (projected === options) {
        stats.requests += 1;
        const media = mediaOf(rctx);
        auditEgress({ provider: options.provider, model: options.model, decision: 'clean', media, rawMedia: media.raw > 0 });
        return wrapRestore(next(), rctx);
      }
      SEEN.add(projected);
      stats.requests += 1;
      stats.redacted += 1;
      stats.fields += rctx.fields;
      emitStats('redacted', { provider: options.provider, model: options.model, fields: rctx.fields, counts: Object.fromEntries(rctx.counts) });
      if (cfg.logRedactions) {
        console.log('[privmask] 已脱敏请求 provider=' + options.provider + ' model=' + options.model + ' 字段=' + rctx.fields + ' ' + JSON.stringify(Object.fromEntries(rctx.counts)));
      }
      const media = mediaOf(rctx);
      auditEgress({
        provider: options.provider,
        model: options.model,
        decision: 'masked',
        fields: rctx.fields,
        counts: Object.fromEntries(rctx.counts),
        media,
        rawMedia: media.raw > 0,
      });
      // 用脱敏后的请求发起流式调用（内层水瀑由 SEEN 放行），并对返回流做本地还原
      const stream = llm.stream(projected);
      return wrapRestore(stream, rctx);
    } catch (error) {
      stats.errors += 1;
      stats.lastError = String(error && error.message ? error.message : error);
      emitStats('error', { provider: options.provider, model: options.model, error: stats.lastError });
      console.error('[privmask] 脱敏失败（failClosed=' + cfg.failClosed + '）', error);
      stats.requests += 1;
      auditEgress({ provider: options.provider, model: options.model, decision: 'error', reason: String(stats.lastError || '').slice(0, 500) });
      if (cfg.failClosed) return failClosedStream(error);
      return next();
    }
  });

  // 日志脱敏（方案2）：用户输入与工具结果在写入会话日志前遮罩。
  // agent/pre-step 是 dsh 唯一能在消息落盘前改写内容的水瀑；改写后的消息
  // 同时进入会话日志与 llm/stream（llm/stream 兜底见上，幂等）。
  // 模型回复与工具调用参数仍由 llm/stream 入站还原为真值（方案2 取舍）。
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    refreshLiveConfig();
    if (!cfg.enabled) return next();
    try {
      const sessionId = agent && agent.session ? agent.session.id : undefined;
      if (sessionId === undefined || sessionId === null || sessionId === '') return next();
      const decision = await next();
      if (decision.kind !== 'enter') return decision;
      const result = engine.maskPreStep(sessionId, decision.messages);
      if (result.blocked !== null) {
        stats.requests += 1;
        stats.blocked += 1;
        emitStats('blocked', { sessionId, reason: result.blocked });
        if (cfg.logRedactions) {
          console.log('[privmask] 已拒绝用户消息 session=' + sessionId + ' 原因=' + result.blocked);
        }
        return { kind: 'reject' };
      }
      if (!result.changed) return decision;
      stats.requests += 1;
      stats.redacted += 1;
      stats.fields += result.rctx.fields;
      emitStats('logRedacted', { sessionId, fields: result.rctx.fields, counts: Object.fromEntries(result.rctx.counts) });
      if (cfg.logRedactions) {
        console.log('[privmask] 已脱敏用户消息 session=' + sessionId + ' 字段=' + result.rctx.fields + ' ' + JSON.stringify(Object.fromEntries(result.rctx.counts)));
      }
      return { ...decision, messages: result.messages };
    } catch (error) {
      stats.errors += 1;
      stats.lastError = String(error && error.message ? error.message : error);
      emitStats('error', { sessionId, error: stats.lastError });
      console.error('[privmask] 用户消息脱敏失败（failClosed=' + cfg.failClosed + '）', error);
      if (cfg.failClosed) return { kind: 'reject' };
      return next();
    }
  });

  ctx.on('tools/post-execute', async (exec, hostResult, next) => {
    refreshLiveConfig();
    if (!cfg.enabled) return next();
    try {
      const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : undefined;
      if (sessionId === undefined || sessionId === null || sessionId === '') return next();
      const decision = await next();
      if (decision.kind !== 'accept') return decision;
      // 宿主的标准默认决策是 { kind: 'accept' }（**不带** content），待落盘的规范化内容在第二个
      // 实参 result.content 上（dsh-tools 的 waterfall 默认 `() => ({ kind: 'accept' })`，0.1.1→0.2.2
      // 一贯如此）。只看 decision.content 会让本钩子在真实宿主上恒为空操作——工具结果以明文落盘。
      // 下游监听器（如 spill）替换过 content 时仍以它为准；value 型决策不能同时带 content
      // （宿主会抛「cannot replace both value and content」），原样放行。
      const source = decision.content !== undefined
        ? decision.content
        : decision.value === undefined && hostResult && hostResult.content !== undefined
          ? hostResult.content
          : undefined;
      if (source === undefined) return decision;
      const result = engine.maskToolResult(sessionId, source);
      if (result.blocked !== null) {
        stats.requests += 1;
        stats.blocked += 1;
        emitStats('blocked', { sessionId, tool: exec.name, reason: result.blocked });
        if (cfg.logRedactions) {
          console.log('[privmask] 已拒绝工具结果 tool=' + exec.name + ' 原因=' + result.blocked);
        }
        return { kind: 'block', feedback: [{ type: 'text', text: 'privmask: ' + result.blocked + '（nonTextPolicy=block）' }] };
      }
      if (!result.changed) return decision;
      stats.requests += 1;
      stats.redacted += 1;
      stats.fields += result.rctx.fields;
      emitStats('logRedacted', { sessionId, tool: exec.name, fields: result.rctx.fields, counts: Object.fromEntries(result.rctx.counts) });
      if (cfg.logRedactions) {
        console.log('[privmask] 已脱敏工具结果 tool=' + exec.name + ' 字段=' + result.rctx.fields + ' ' + JSON.stringify(Object.fromEntries(result.rctx.counts)));
      }
      return { ...decision, content: result.content };
    } catch (error) {
      stats.errors += 1;
      stats.lastError = String(error && error.message ? error.message : error);
      emitStats('error', { sessionId, tool: exec.name, error: stats.lastError });
      console.error('[privmask] 工具结果脱敏失败（failClosed=' + cfg.failClosed + '）', error);
      if (cfg.failClosed) return { kind: 'block', feedback: [{ type: 'text', text: 'privmask: 工具结果脱敏失败，已拒绝（failClosed=true）' }] };
      return next();
    }
  });

  // run_code 子派发落盘遮罩（dsh >= 0.1.2 的 tools/ptc-dispatch-log 缝）：
  // PTC 模式下每个 run_code 子派发的 tool/code-dispatch 事件走此水瀑，
  // 与 tools/post-execute 相互独立，需单独遮罩，否则子派发结果以明文落盘
  // （该落盘副本后续会进入会话投影，回到模型上下文）。
  ctx.on('tools/ptc-dispatch-log', async (dispatch, next) => {
    refreshLiveConfig();
    if (!cfg.enabled) return next();
    try {
      const sessionId = (dispatch.agent && dispatch.agent.session
        ? dispatch.agent.session.id
        : dispatch.exec && dispatch.exec.agent && dispatch.exec.agent.session
          ? dispatch.exec.agent.session.id
          : undefined);
      if (sessionId === undefined || sessionId === null || sessionId === '') return next();
      const content = await next();
      const result = engine.maskToolResult(sessionId, content);
      if (result.blocked !== null) {
        // 日志专用缝没有拒绝决策：以安全标记替换落盘副本，程序已拿到原始值
        stats.requests += 1;
        stats.blocked += 1;
        emitStats('blocked', { sessionId, tool: dispatch.name, reason: result.blocked });
        if (cfg.logRedactions) {
          console.log('[privmask] 已拦截 run_code 子派发日志 tool=' + dispatch.name + ' 原因=' + result.blocked);
        }
        return [{ type: 'text', text: '[privmask: 非文本内容已拦截，未写入日志]' }];
      }
      if (!result.changed) return content;
      stats.requests += 1;
      stats.redacted += 1;
      stats.fields += result.rctx.fields;
      emitStats('logRedacted', { sessionId, tool: dispatch.name, fields: result.rctx.fields, counts: Object.fromEntries(result.rctx.counts) });
      if (cfg.logRedactions) {
        console.log('[privmask] 已脱敏 run_code 子派发日志 tool=' + dispatch.name + ' 字段=' + result.rctx.fields + ' ' + JSON.stringify(Object.fromEntries(result.rctx.counts)));
      }
      return result.content;
    } catch (error) {
      stats.errors += 1;
      stats.lastError = String(error && error.message ? error.message : error);
      emitStats('error', { sessionId, tool: dispatch.name, error: stats.lastError });
      console.error('[privmask] run_code 子派发日志脱敏失败（failClosed=' + cfg.failClosed + '）', error);
      if (cfg.failClosed) return [{ type: 'text', text: '[privmask: 子派发日志脱敏失败，已拦截（failClosed=true）]' }];
      return next();
    }
  });

  // ── 展示层还原：包装 sessionController.page/follow，在返回浏览器前把占位符
  // 还原为原值（仅本地内存映射）：用户消息的落盘副本保持占位符、界面显示原文；
  // 模型回复与工具调用参数经入站还原以真值显示并落盘。
  // dsh gateway 在每次 RPC 调用时用 Reflect.get(receiver, method) 解析方法，
  // 因此实例上的包装方法会生效；若服务不可用（非 web profile 或加载顺序问题）
  // 则静默跳过，不影响脱敏主链路。re-apply/HMR 时用符号保存的原始方法重建包装。
  const DISPLAY_WRAP = Symbol('privmask.displayWrap');
  const DISPLAY_ORIG = Symbol('privmask.displayOrig');
  let displayWarned = false;
  let loaderProbe = null;

  function displayEntries(sessionId) {
    return [...engine.sessionReverseMap(sessionId).entries()].sort((a, b) => b[0].length - a[0].length);
  }

  function sessionIdOfAddress(address) {
    if (!address || typeof address !== 'object') return undefined;
    if (address.kind === 'session') return address.sessionId;
    if (address.kind === 'subagent') return address.childSessionId;
    return undefined;
  }

  function installDisplayRestore() {
    if (!cfg.restoreInbound) return;
    // 多路径解析：不同 dsh 组合下服务可能挂在属性、严格 get、非严格 get 或根上下文
    const candidates = [];
    const probe = (label, fn) => {
      try {
        const v = fn();
        if (v && typeof v === 'object') candidates.push({ label, value: v });
      } catch { /* 探测失败不中断 */ }
    };
    probe('ctx.sessionController', () => ctx.sessionController);
    probe('ctx.get(strict)', () => ctx.get && ctx.get('sessionController'));
    probe('ctx.get(non-strict)', () => ctx.get && ctx.get('sessionController', false));
    // 严格注入的宿主可能拒绝读取 root；保留已找到的候选和当前层 loader 探测。
    let root;
    try { root = ctx.root; } catch { /* 根上下文不可用 */ }
    if (root && root !== ctx) {
      probe('root.sessionController', () => root.sessionController);
      probe('root.get(strict)', () => root.get && root.get('sessionController'));
    }
    // session-controller 可能注册在 web-app 内层 include：通过 loader 服务枚举 entry，
    // 从目标 entry 的 fiber 上下文里取服务（外层 profile 插件直接 ctx.get 不到）。
    // 注意：只做当前 loader 的线性枚举——递归下钻 include fiber 会在 apply 期触发
    // 未就绪 entry 的材料化，导致宿主启动死循环（0.2.32 实测 100% CPU 卡死）。
    try {
      const loaderOf = (c) => (c && typeof c.get === 'function' ? c.get('loader') : undefined) || (c && c.loader);
      const loader = loaderOf(ctx) || loaderOf(root);
      if (loader && typeof loader.entries === 'function') {
        loaderProbe = { present: true, entries: 0, sessionSeen: false, sessionFiber: null };
        let iter;
        try { iter = loader.entries(); } catch { return; }
        for (const entry of iter) {
          if (!entry) continue;
          loaderProbe.entries += 1;
          if (entry.id !== 'session-controller') continue;
          loaderProbe.sessionSeen = true;
          loaderProbe.sessionFiber = entry.fiber ? String(entry.fiber.state) : 'none';
          const fc = entry.fiber && entry.fiber.ctx;
          if (!fc || fc === ctx) continue;
          probe('loader:session-controller.ctx', () => fc.sessionController);
          probe('loader:session-controller.ctx.get', () => fc.get && fc.get('sessionController'));
        }
      }
    } catch { /* loader 树探测失败不影响主链路 */ }
    const sc = candidates[0] ? candidates[0].value : undefined;
    if (!sc || typeof sc.page !== 'function' || typeof sc.follow !== 'function') {
      if (!displayWarned && cfg.logRedactions) {
        displayWarned = true;
        const llmProbe = (() => { try { return String(typeof (ctx.get && ctx.get('llm'))); } catch { return 'unknown'; } })();
        console.warn('[privmask] 展示层还原未安装：sessionController 服务不可用（候选路径: ' + (candidates.map((c) => c.label).join(', ') || '无') + '；控制探针 llm=' + llmProbe + '；loader=' + JSON.stringify(loaderProbe) + '）');
      }
      return;
    }
    const orig = sc[DISPLAY_ORIG];
    const origPage = orig ? orig.page : sc.page;
    const origFollow = orig ? orig.follow : sc.follow;
    const origControl = orig ? orig.control : sc.control;
    if (typeof origControl !== 'function') {
      if (!displayWarned && cfg.logRedactions) {
        displayWarned = true;
        console.warn('[privmask] 展示层还原未安装：sessionController.control 不可用');
      }
      return;
    }
    sc[DISPLAY_ORIG] = { page: origPage, follow: origFollow, control: origControl };
    sc[DISPLAY_WRAP] = true;
    if (!displayWarned && cfg.logRedactions) {
      console.log('[privmask] 展示层还原已安装（' + candidates[0].label + '，sessionController.page/follow/control）');
    }

    sc.page = async (request, signal) => {
      const page = await origPage.call(sc, request, signal);
      if (!page || !Array.isArray(page.records)) return page;
      const entries = displayEntries(sessionIdOfAddress(request && request.address));
      const records = restoreRecords(page.records, entries);
      return records === page.records ? page : { ...page, records };
    };

    sc.follow = async function* (request, signal) {
      const frames = origFollow.call(sc, request, signal);
      const entries = displayEntries(sessionIdOfAddress(request && request.address));
      for await (const frame of frames) {
        if (frame && frame.type === 'snapshot' && Array.isArray(frame.records)) {
          const records = restoreRecords(frame.records, entries);
          if (records !== frame.records) yield { ...frame, records };
          else yield frame;
        } else if (frame && frame.type === 'event' && frame.event && typeof frame.event === 'object') {
          const data = restoreWireData(frame.event.data, entries);
          if (data !== frame.event.data) yield { ...frame, event: { ...frame.event, data } };
          else yield frame;
        } else {
          yield frame;
        }
      }
    };

    // control 流：host 级实时状态（queues 含用户消息、projections 为元数据投影），
    // 界面主视图订阅此流；按会话还原 queue 消息内容块
    sc.control = async function* (signal) {
      const frames = origControl.call(sc, signal);
      for await (const frame of frames) {
        if (frame && frame.type === 'baseline' && frame.value && frame.value.queues) {
          const queues = frame.value.queues;
          let changed = false;
          const out = {};
          for (const sid of Object.keys(queues)) {
            const items = queues[sid];
            const entries = displayEntries(sid);
            let itemsChanged = false;
            const newItems = Array.isArray(items)
              ? items.map((item) => {
                if (!item || !item.message || !Array.isArray(item.message.content)) return item;
                const c = restoreBlocksForDisplay(item.message.content, entries);
                if (c !== item.message.content) {
                  itemsChanged = true;
                  return { ...item, message: { ...item.message, content: c } };
                }
                return item;
              })
              : items;
            if (itemsChanged) { changed = true; out[sid] = newItems; }
            else out[sid] = items;
          }
          if (changed) yield { ...frame, value: { ...frame.value, queues: out } };
          else yield frame;
        } else if (frame && frame.type === 'queue' && Array.isArray(frame.items)) {
          const entries = displayEntries(frame.sessionId);
          let itemsChanged = false;
          const newItems = frame.items.map((item) => {
            if (!item || !item.message || !Array.isArray(item.message.content)) return item;
            const c = restoreBlocksForDisplay(item.message.content, entries);
            if (c !== item.message.content) {
              itemsChanged = true;
              return { ...item, message: { ...item.message, content: c } };
            }
            return item;
          });
          if (itemsChanged) yield { ...frame, items: newItems };
          else yield frame;
        } else {
          yield frame;
        }
      }
    };
  }

  // 初始化与每轮惰性重试共用降级边界，不捕获出站脱敏或流内还原的异常。
  function tryInstallDisplayRestore() {
    try { installDisplayRestore(); } catch (error) {
      if (displayWarned) return;
      displayWarned = true;
      console.warn('[privmask] 展示层还原安装失败（已降级为占位符显示；不影响脱敏主链路）', error);
    }
  }
  tryInstallDisplayRestore();
}

export default { name, inject, Config, apply };
