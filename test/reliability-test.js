import test from 'node:test';
// dsh-privmask 可靠性测试（数据全部码点/碎片构造，源码无敏感字面）
import { apply, resolveConfig } from '../lib/index.js';
import { createEngine } from '../lib/engine.js';
import { restoreJson } from '../lib/restore.js';
test('dsh-privmask reliability', async () => {

// 隔离测试产物：egressAudit 默认开，把审计/诊断文件指到临时目录，避免污染真实 DSH_HOME
const { mkdtempSync: testHomeTmp } = await import('node:fs');
const { tmpdir: testHomeOs } = await import('node:os');
process.env.DSH_HOME = testHomeTmp(testHomeOs() + '/privmask-test-home-');

const cn = (...cps) => String.fromCharCode(...cps);
const P = (cat, n) => '[REDACTED_' + cat + '_' + n + ']';
const S = {
  email: "alice.wang@privmask-test.com",
  phone: "+86 139 0013 8000",
  sk: "sk-test1234567890abcdef",
  hex40: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718",
  name1: "张三",
  name2: "李四",
  yg: "原告",
  bg: "被告",
  rw: "认为",
  gs: "公司",
  g: "该",
  b: "本",
  xy: "协商",
  yx: "向",
  rmfy: "人民法院",
  qs: "起诉",
  sfz: "身份证号 ",
  idFake: "12345678901234567X",
  id17: "12345678901234567",
  id20: "12345678901234567890",
  id15: "110105491231002",
  no1: "10086",
  time: "12:30:45",
  ver: "v1.2.3",
  date: "2024-01-15",
  url: "https://example.com/a",
  cpp: "std::vector<int> x",
  emoji: "😀🎉🚀 test",
};

function makeHarness(config) {
  let listener = null;
  let received = null;
  const llmStub = {
    stream(options) { received = options; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); },
  };
  const ctx = {
    on(name, fn) { if (name === 'llm/stream') listener = fn; return () => {}; },
    get(name) { return name === 'llm' ? llmStub : undefined; },
  };
  apply(ctx, config);
  async function dispatch(text, opts) {
    received = null;
    const options = { provider: 't', model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...(opts || {}) };
    const result = listener(options, () => { received = options; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
    for await (const _ of result) { /* drain */ }
    return received.messages.map((m) => m.content).flat().map((b) => (b.type === 'text' ? b.text : b.type)).join('\n');
  }
  return { dispatch, get received() { return received; } };
}

let pass = 0, fail = 0;
const t = (name, cond, detail) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' :: ' + detail : '')); cond ? pass++ : fail++; };

const H = makeHarness({});

// A. 边界输入
t('A1 空字符串', (await H.dispatch('')) === '');
t('A2 纯标点', (await H.dispatch('！？，。；：、（）「」')) === '！？，。；：、（）「」');
t('A3 emoji', (await H.dispatch(S.emoji)) === S.emoji);
t('A4 单字符', (await H.dispatch('a')) === 'a');
t('A5 超长文本不崩', (await H.dispatch('x'.repeat(200000))).length === P('B64', 1).length);

// B. 幂等性
const idem1 = await H.dispatch('联系 ' + S.email + ' 或 ' + S.phone + ' 密钥 ' + S.sk);
const idem2 = await H.dispatch(idem1);
t('B1 幂等-第二次不变', idem1 === idem2);

// C. 防误伤回归
t('C1 认为', (await H.dispatch(S.yg + S.rw + S.bg + '的' + '行为构成侵权')) === S.yg + S.rw + S.bg + '的' + '行为构成侵权');
t('C2 该公司', (await H.dispatch(S.g + S.gs + '与' + S.b + S.gs + S.xy)) === S.g + S.gs + '与' + S.b + S.gs + S.xy);
t('C3 向人民法院', (await H.dispatch(S.yx + S.rmfy + S.qs)) === S.yx + S.rmfy + S.qs);
t('C4 C++作用域', (await H.dispatch(S.cpp)) === S.cpp);
t('C5 时间', (await H.dispatch('at ' + S.time)) === 'at ' + S.time);
t('C6 版本号', (await H.dispatch(S.ver)) === S.ver);
t('C7 日期无上下文', (await H.dispatch(S.date)) === S.date);
t('C8 短数字', (await H.dispatch('订单号 ' + S.no1)) === '订单号 ' + S.no1);
t('C9 URL', (await H.dispatch('visit ' + S.url)) === 'visit ' + S.url);

// D. 校验拒绝
t('D1 伪造身份证18-上下文仍脱敏', (await H.dispatch(S.sfz + S.idFake)).includes('[REDACTED_ID18_'));
t('D1b 伪造身份证18-无上下文严格放行', (await H.dispatch(S.idFake)).includes(S.idFake));
t('D2 17位数字', (await H.dispatch('编号 ' + S.id17)) === '编号 ' + S.id17);
t('D3 20位数字', (await H.dispatch('编号 ' + S.id20)) === '编号 ' + S.id20);
t('D4 15位无上下文', (await H.dispatch('编号 ' + S.id15)) === '编号 ' + S.id15);
// 严格模式（默认）：校验位错误 → 放行（避免误伤订单号等）
// 宽松模式（strictId18=false）：校验位错误但日期段合理、或带「身份证号」上下文 → 脱敏
const idShaped = '522424198502122536'; // 校验位错误（应为 8，实际 6），日期段 19850212 合法
const Hr = makeHarness({ strictId18: false });
const d5 = await Hr.dispatch('号码 ' + idShaped);
t('D5 宽松-校验位错但日期合理仍脱敏', d5.includes('[REDACTED_ID18_') && !d5.includes(idShaped), d5);
const d6 = await Hr.dispatch('身份证号 ' + idShaped);
t('D6 宽松-上下文明确-校验位错仍脱敏', d6.includes('[REDACTED_ID18_') && !d6.includes(idShaped), d6);
const d7 = await Hr.dispatch('号码 12345678901234567X'); // 日期段 78901234 不合法
t('D7 宽松-非身份证形态不脱敏', d7.includes('12345678901234567X'), d7);

// E. 同值映射
const same = await H.dispatch(S.email + ' 与 ' + S.email + ' 相同，还有 ' + S.email);
const unique = [...new Set((same.match(/\[REDACTED_EMAIL_\d+\]/g) || []))];
t('E1 同值映射', unique.length === 1, same);

// F. 配置组合
const H2 = makeHarness({ cnEntities: false });
t('F1 关中文实体', (await H2.dispatch(S.yg + S.name1 + ' 密钥 ' + S.sk)).includes(P('NAME', 1)) === false);
const H3 = makeHarness({ longTokens: false });
t('F2 关长Token', (await H3.dispatch('hash ' + S.hex40)).includes(P('HEX', 1)) === false);
const H4 = makeHarness({ dropSessionId: false });
await H4.dispatch('x', { sessionId: 'sess-1' });
t('F3 保留sessionId', H4.received.sessionId === 'sess-1');
const H5 = makeHarness({ enabled: false });
t('F4 总开关关', (await H5.dispatch('密钥 ' + S.sk)).includes(S.sk));
const H6 = makeHarness({ redactPaths: true });
t('F5 路径脱敏开', (await H6.dispatch('/Users/alice/secret.txt')).includes('secret.txt') === false);

// F6-F9. dsh-session 引用是机器 URI，longTokens 不得改写其 base64url 载荷（issue #5）
const sessionRefEngine = createEngine(resolveConfig({}));
const sessionIdForRef = 'session-' + '11111111-1111-1111-1111-111111111111';
const sessionPayload = Buffer.from(JSON.stringify(sessionIdForRef), 'utf8').toString('base64url');
const sessionRef = 'dsh-session:' + sessionPayload;
const sessionRefMessage = '@[测试会话](' + sessionRef + ') 你好';
const sessionRefRes1 = sessionRefEngine.maskPreStep('sess-ref-1', [
  { role: 'user', content: [{ type: 'text', text: sessionRefMessage }] },
]);
const sessionRefText1 = sessionRefRes1.messages[0].content[0].text;
t('F6 默认 longTokens 保留 dsh-session 引用', sessionRefRes1.changed === false && sessionRefText1 === sessionRefMessage, sessionRefText1);

const sessionMap = sessionRefEngine.reverseMap(sessionRefRes1.rctx);
const sessionRefPayloadWithUrlChars = 'A'.repeat(30) + '-_' + 'B'.repeat(30);
const sessionRefUrlChars = 'dsh-session:' + sessionRefPayloadWithUrlChars;
const b64Token = 'Zm9v'.repeat(16);
const mixedSessionText = sessionRefUrlChars + ' token=' + b64Token;
const mixedSessionRes = sessionRefEngine.maskPreStep('sess-ref-2', [
  { role: 'user', content: [{ type: 'text', text: mixedSessionText }] },
]);
const mixedSessionOut = mixedSessionRes.messages[0].content[0].text;
const mixedSessionMap = sessionRefEngine.reverseMap(mixedSessionRes.rctx);
t('F7 base64url 引用与普通长串混排', mixedSessionRes.changed === true
  && mixedSessionOut.includes(sessionRefUrlChars)
  && !mixedSessionOut.includes(b64Token)
  && mixedSessionOut.includes('[REDACTED_')
  && [...mixedSessionMap.values()].includes(b64Token)
  && ![...mixedSessionMap.values()].includes(sessionRefUrlChars), mixedSessionOut);

const mixedSessionRes2 = sessionRefEngine.maskPreStep('sess-ref-2', [
  { role: 'user', content: [{ type: 'text', text: mixedSessionOut }] },
]);
t('F8 dsh-session 混排二次脱敏幂等', mixedSessionRes2.changed === false && mixedSessionRes2.messages[0].content[0].text === mixedSessionOut);
t('F9 引用原值不进入反向映射', sessionMap.size === 0 && sessionRefText1.includes(sessionPayload), JSON.stringify([...sessionMap]));

// G. 多请求交替
const HA = makeHarness({});
const g1 = await HA.dispatch('邮箱 ' + S.email);
const g2 = await HA.dispatch('邮箱 ' + 'bob.wang@' + 'privmask-test.com');
t('G1 同会话顺序编号', g1.includes(P('EMAIL', 1)) && g2.includes(P('EMAIL', 2)));
const g3 = await HA.dispatch('邮箱 ' + S.email);
t('G2 同值复现同号', g3.includes(P('EMAIL', 1)));
const HB = makeHarness({ persistMapping: false });
const gb1 = await HB.dispatch('邮箱 ' + S.email);
const gb2 = await HB.dispatch('邮箱 ' + 'bob.wang@' + 'privmask-test.com');
t('G3 关闭持久映射-各自重新编号', gb1.includes(P('EMAIL', 1)) && gb2.includes(P('EMAIL', 1)));

// H. 性能
const big = ('联系 ' + S.email + ' 和 ' + S.phone + ' 密钥 ' + S.sk + '\n').repeat(5000);
const t0 = Date.now();
await H.dispatch(big);
const cost = Date.now() - t0;
t('H1 性能-150KB敏感文本', cost < 1000, cost + 'ms');
const t0b = Date.now();
await H.dispatch('这是一段没有任何敏感信息的普通法律文书文本，反复出现以填充长度。'.repeat(4000));
const costPlain = Date.now() - t0b;
t('H2 性能-纯文本100KB快速路径', costPlain < 500, costPlain + 'ms');

// I. 姓名边界回归（漏检 / 吞字）
const Hf = makeHarness({}); // 默认隐私配置（姓名/公司/机关脱敏）下测试
const sfName = cn(0x5f20, 0x4e09, 0x4e30); // 张三丰
const legal = await Hf.dispatch(S.yg + S.name1 + S.rw + S.bg + S.name2 + '的' + '行为违法');
t('I1 姓名不吞字-认为/的行为保留', legal.includes(S.rw) && legal.includes('的' + '行为') && legal.includes('[REDACTED_NAME_') && !legal.includes(S.name1) && !legal.includes(S.name2), legal);
const sanfeng = await Hf.dispatch('被告' + sfName + '的合同');
t('I2 三字名+的（不漏检不吞的）', sanfeng.includes('[REDACTED_NAME_') && !sanfeng.includes(sfName) && sanfeng.includes('的'), sanfeng);
const zsOnly = await Hf.dispatch(S.yg + S.name1 + '与' + '被告' + S.name2 + '协商');
t('I3 姓名+与', zsOnly.includes('[REDACTED_NAME_') && zsOnly.includes('与') && !zsOnly.includes(S.name1) && !zsOnly.includes(S.name2), zsOnly);
// 姓名排除判断曾使用 NAME_EXCLUDE.startsWith(first)（死代码），回归：方/任 等常见姓不得被误排除
const rn1 = await Hf.dispatch('原告' + cn(0x65b9, 0x660e) + '的合同'); // 方明
t('I4 姓氏方不误排除', rn1.includes('[REDACTED_NAME_') && !rn1.includes(cn(0x65b9, 0x660e)), rn1);
const rn2 = await Hf.dispatch('被告' + cn(0x4efb, 0x5f3a) + '违约'); // 任强
t('I5 姓氏任不误排除', rn2.includes('[REDACTED_NAME_') && !rn2.includes(cn(0x4efb, 0x5f3a)), rn2);
const rn3 = await Hf.dispatch('原告 ' + S.name1 + ' 的合同');
t('I6 上下文后带空格', rn3.includes('[REDACTED_NAME_') && !rn3.includes(S.name1), rn3);
const rn4 = await Hf.dispatch('法定代表人是' + sfName);
t('I7 系动词衔接', rn4.includes('[REDACTED_NAME_') && !rn4.includes(sfName), rn4);
const rn5 = await Hf.dispatch('委托人：' + S.name2);
t('I8 委托人角色词', rn5.includes('[REDACTED_NAME_') && !rn5.includes(S.name2), rn5);
// 常见姓缺失（詹）与 2 字名+动词边界（离婚/诉）回归
const zhanYongfei = cn(0x8a79, 0x6c38, 0x98de); // 詹永飞
const liLi = cn(0x674e, 0x4e3d); // 李丽
const rn6 = await Hf.dispatch('原告' + zhanYongfei + '与被告' + liLi + '离婚纠纷一案');
t('I9 詹姓识别+离婚边界', rn6.includes('[REDACTED_NAME_') && !rn6.includes(zhanYongfei) && !rn6.includes(liLi), rn6);
const rn7 = await Hf.dispatch('原告' + zhanYongfei + '诉被告' + liLi + '离婚');
t('I10 诉/离婚边界', rn7.includes('[REDACTED_NAME_') && !rn7.includes(zhanYongfei) && !rn7.includes(liLi), rn7);

// J. 工具元信息脱敏配置
const coName = cn(0x6df1, 0x5733, 0x5e02, 0x5357, 0x5c71, 0x79d1, 0x6280, 0x6709, 0x9650, 0x516c, 0x53f8); // 深圳市南山科技有限公司
const toolWithMeta = (desc) => [{ type: 'function', name: 'lookup', description: desc, parameters: { type: 'object', properties: { q: { type: 'string', description: '公司名' } } } }];
const H8 = makeHarness({});
await H8.dispatch('查', { tools: toolWithMeta('查询' + coName + '的工商信息') });
t('J1 默认脱敏工具描述-查询保留', H8.received.tools[0].description.includes('查询') && H8.received.tools[0].description.includes('[REDACTED_COMPANY_') && !H8.received.tools[0].description.includes(coName), H8.received.tools[0].description);
const H9 = makeHarness({ redactToolMeta: false });
await H9.dispatch('查', { tools: toolWithMeta('查询' + coName + '的工商信息') });
t('J2 关闭工具元信息脱敏', H9.received.tools[0].description.includes(coName), H9.received.tools[0].description);

// K. 动词不吞（公司/机关）+ AWS 密钥
const courtName = cn(0x5317, 0x4eac, 0x5e02, 0x7b2c, 0x4e00, 0x4e2d, 0x7ea7, 0x4eba, 0x6c11, 0x6cd5, 0x9662); // [司法机关_1]
const rk1 = await Hf.dispatch('查询' + coName + '的工商信息');
t('K1 公司名不吞查询', rk1.includes('查询') && rk1.includes('[REDACTED_COMPANY_') && !rk1.includes(coName), rk1);
const rk2 = await Hf.dispatch('委托' + courtName + '代理');
t('K2 法院名保留且不吞委托', rk2.includes('委托') && rk2.includes(courtName) && rk2.includes('代理'), rk2);
const procName = cn(0x5317, 0x4eac, 0x5e02, 0x4eba, 0x6c11, 0x68c0, 0x5bdf, 0x9662);
const rk2b = await Hf.dispatch('委托' + procName + '审查起诉');
t('K2b 检察院仍脱敏且不吞委托', rk2b.includes('委托') && rk2b.includes('[REDACTED_ORG_') && !rk2b.includes(procName), rk2b);
const rk3 = await H.dispatch('aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
t('K3 AWS secret key', rk3.includes('[REDACTED_KEY_') && !rk3.includes('wJalrXUtnFEMI'), rk3);
// 公司识别：无地区/行业关键词的常见大公司（集团后缀 / 技术行业词）
const coAlibaba = cn(0x963f, 0x91cc, 0x5df4, 0x5df4, 0x96c6, 0x56e2); // 阿里巴巴集团
const coHuawei = cn(0x534e, 0x4e3a, 0x6280, 0x672f, 0x6709, 0x9650, 0x516c, 0x53f8); // 华为技术有限公司
const rk4 = await Hf.dispatch('与' + coAlibaba + '签订合同');
t('K4 集团后缀公司识别', rk4.includes('[REDACTED_COMPANY_') && !rk4.includes(coAlibaba), rk4);
const rk5 = await Hf.dispatch('与' + coHuawei + '签订合同');
t('K5 技术行业词公司识别', rk5.includes('[REDACTED_COMPANY_') && !rk5.includes(coHuawei), rk5);

// L. 跨请求占位符一致性（同会话同值同号）
const email2 = 'bob.wang@' + 'privmask-test.com';
const HL = makeHarness({});
await HL.dispatch('邮箱 ' + S.email, { sessionId: 'sess-L' });
const rl1 = await HL.dispatch('新邮箱 ' + email2 + ' 旧邮箱 ' + S.email, { sessionId: 'sess-L' });
t('L1 同会话跨请求同值同号', rl1.includes('旧邮箱 [REDACTED_EMAIL_1]') && rl1.includes('新邮箱 [REDACTED_EMAIL_2]') && !rl1.includes(S.email) && !rl1.includes(email2), rl1);
const rl2 = await HL.dispatch('邮箱 ' + S.email, { sessionId: 'sess-L2' });
t('L2 不同会话独立编号', rl2.includes('[REDACTED_EMAIL_1]'), rl2);
const HN = makeHarness({ persistMapping: false });
await HN.dispatch('邮箱 ' + S.email, { sessionId: 'sess-N' });
const rl3 = await HN.dispatch('新邮箱 ' + email2 + ' 旧邮箱 ' + S.email, { sessionId: 'sess-N' });
t('L3 关闭持久映射-重新编号', rl3.includes('新邮箱 [REDACTED_EMAIL_1]') && rl3.includes('旧邮箱 [REDACTED_EMAIL_2]'), rl3);

// M. 非文本内容策略（图片/文件块）
const mB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
function imageHarness(config) {
  let listener = null;
  let received = null;
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop', via: 'stream' } }; })(); } };
  const ctx = { on(n, f) { if (n === 'llm/stream') listener = f; return () => {}; }, get(n) { return n === 'llm' ? llmStub : undefined; } };
  apply(ctx, config);
  return {
    async run(content) {
      received = null;
      const options = { provider: 't', model: 'm', messages: [{ role: 'user', content }] };
      const gen = listener(options, () => { received = options; return (async function* () { yield { type: 'finish', reason: { kind: 'stop', via: 'next' } }; })(); });
      let reason = null;
      for await (const ev of gen) { if (ev.type === 'finish') reason = ev.reason; }
      return { reason, received };
    },
  };
}
const Hi = imageHarness({});
const ri1 = await Hi.run([{ type: 'text', text: '描述图片' }, { type: 'image', image: mB64 }]);
t('M1 默认剥离图片块只留文本', ri1.received !== null && ri1.received.messages[0].content.length === 1 && ri1.received.messages[0].content[0].type === 'text' && !JSON.stringify(ri1.received).includes(mB64), JSON.stringify(ri1.received.messages[0].content));
const Hblk = imageHarness({ nonTextPolicy: 'block' });
const rb1 = await Hblk.run([{ type: 'image', image: mB64 }]);
t('M2 block 策略拦截图片', rb1.reason.kind === 'error' && rb1.reason.failure && rb1.reason.failure.code === 'PRIVMASK_NON_TEXT_BLOCKED' && rb1.received === null, JSON.stringify(rb1.reason));
const ri2 = await Hi.run([{ type: 'file', name: 'x.pdf', content: mB64 }]);
t('M3 file 块默认剥离', ri2.received !== null && !JSON.stringify(ri2.received).includes(mB64), JSON.stringify(ri2.received.messages[0].content));
const Hs = imageHarness({ nonTextPolicy: 'strip' });
const rs1 = await Hs.run([{ type: 'text', text: '描述图片' }, { type: 'image', image: mB64 }]);
t('M4 strip-显式移除图片块只留文本', rs1.received !== null && rs1.received.messages[0].content.length === 1 && rs1.received.messages[0].content[0].type === 'text', JSON.stringify(rs1.received.messages[0].content));
const Ha = imageHarness({ nonTextPolicy: 'allow' });
const ra1 = await Ha.run([{ type: 'text', text: '描述图片' }, { type: 'image', image: mB64 }]);
t('M5 allow-默认拒绝原样透传（需先本地OCR/脱敏）', ra1.received === null && ra1.reason.kind === 'error'
  && ra1.reason.failure.code === 'PRIVMASK_NON_TEXT_BLOCKED', JSON.stringify(ra1.reason));
const Hraw = imageHarness({ nonTextPolicy: 'allow', allowRawMedia: true });
const ra2 = await Hraw.run([{ type: 'text', text: '描述图片' }, { type: 'image', image: mB64 }]);
t('M5b allowRawMedia=true 显式承担风险后放行', ra2.received !== null && ra2.received.messages[0].content.length === 2
  && JSON.stringify(ra2.received).includes(mB64), JSON.stringify(ra2.received.messages[0].content.map((b) => b.type)));
const rt1 = await Hi.run([{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', image: mB64 }] }]);
t('M6 tool-result 内图片默认剥离', rt1.received !== null && !JSON.stringify(rt1.received).includes(mB64), JSON.stringify(rt1.received.messages[0].content));

// M7-M13 base64 文本预检（preflightBase64，默认关）：可判定为 UTF-8 文本的载荷本地脱敏后回编码放行；
// 二进制/不可判定仍按 nonTextPolicy 处置。不是 OCR，不解图片像素。
const mText = '原告张三诉被告李四民间借贷纠纷，电话13800138000，邮箱test123@qq.com。';
const mTextB64 = Buffer.from(mText, 'utf8').toString('base64');
const decodeOut = (content) => {
  const b = Array.isArray(content) && content[0] ? content[0] : null;
  const raw = b && typeof b.content === 'string' ? b.content : (b && typeof b === 'string' ? b : '');
  return raw ? Buffer.from(raw, 'base64').toString('utf8') : '';
};
const Hp = imageHarness({ preflightBase64: true });
const rp1 = await Hp.run([{ type: 'file', name: 'note.txt', mime: 'text/plain', content: mTextB64 }]);
const dp1 = decodeOut(rp1.received && rp1.received.messages[0].content);
t('M7 base64文本预检-解码脱敏后放行', rp1.received !== null && dp1.includes('[REDACTED_NAME_') && dp1.includes('[REDACTED_MOBILE_') && !dp1.includes('张三') && !dp1.includes('13800138000'), dp1.slice(0, 90));
const rp1b = await Hp.run(rp1.received.messages[0].content);
const dp1b = decodeOut(rp1b.received && rp1b.received.messages[0].content);
t('M7b base64预检幂等-二次不新增占位符', dp1b === dp1, dp1b.slice(0, 90));
const rp2 = await Hp.run([{ type: 'image', image: { kind: 'base64', data: 'data:text/plain;base64,' + mTextB64 } }]);
const c2 = rp2.received && rp2.received.messages[0].content[0];
const d2 = c2 && c2.image && typeof c2.image.data === 'string' ? Buffer.from(c2.image.data.slice(c2.image.data.indexOf(',') + 1), 'base64').toString('utf8') : '';
t('M8 嵌套 dataURL 前缀保留且内容脱敏', rp2.received !== null && c2.image.data.startsWith('data:text/plain;base64,') && d2.includes('[REDACTED_EMAIL_') && !d2.includes('test123@qq.com'), d2.slice(0, 90));
const rp3 = await Hp.run([{ type: 'image', image: mB64 }]);
t('M9 二进制图片不可判定-默认仍剥离', rp3.received !== null && !JSON.stringify(rp3.received).includes(mB64), JSON.stringify(rp3.received.messages[0].content));
const Hpb = imageHarness({ preflightBase64: true, nonTextPolicy: 'block' });
const rp4 = await Hpb.run([{ type: 'image', image: mB64 }]);
t('M10 二进制不可判定-block 策略仍拦截', rp4.received === null && rp4.reason.kind === 'error' && rp4.reason.failure.code === 'PRIVMASK_NON_TEXT_BLOCKED', JSON.stringify(rp4.reason));
const rp5 = await Hpb.run([{ type: 'file', name: 'n.txt', content: mTextB64 }]);
const dp5 = decodeOut(rp5.received && rp5.received.messages[0].content);
t('M11 block 下文本预检成功-放行脱敏后内容', rp5.received !== null && dp5.includes('[REDACTED_NAME_') && !dp5.includes('张三'), dp5.slice(0, 90));
const rp5b = await Hpb.run([{ type: 'file', name: 'test123@qq.com.docx', content: mTextB64 }]);
t('M11b 预检放行时同块元数据一并脱敏', rp5b.received !== null && rp5b.received.messages[0].content[0].name.includes('[REDACTED_EMAIL_') && !JSON.stringify(rp5b.received).includes('test123@qq.com'), JSON.stringify(rp5b.received.messages[0].content[0].name));
const rp6 = await Hi.run([{ type: 'file', name: 'n.txt', content: mTextB64 }]);
t('M12 默认关-文本base64仍按strip剥离', rp6.received !== null && !JSON.stringify(rp6.received).includes(mTextB64), JSON.stringify(rp6.received.messages[0].content));
const Hlen = imageHarness({ preflightBase64: true, nonTextPolicy: 'block' });
const rp7 = await Hlen.run([{ type: 'file', name: 'big.bin', content: Buffer.alloc(8 * 1024 * 1024).toString('base64') }]);
t('M13 超长base64不可判定-block 拦截不崩', rp7.received === null && rp7.reason.kind === 'error', JSON.stringify(rp7.reason).slice(0, 120));

// M14-M21 base64 预检对抗边界：白名单、大小写/空白变体、伪 base64、深度与超大元数据
const Hpres = imageHarness({ preflightBase64: true, preserveValues: ['test123@qq.com'] });
const rp14 = await Hpres.run([{ type: 'file', name: 'n.txt', content: mTextB64 }]);
const dp14 = decodeOut(rp14.received && rp14.received.messages[0].content);
t('M14 解码脱敏尊重白名单', rp14.received !== null && dp14.includes('test123@qq.com') && dp14.includes('[REDACTED_NAME_') && !dp14.includes('张三'), dp14.slice(0, 90));
const rp15 = await Hp.run([{ type: 'file', name: 'n.txt', content: 'data:TEXT/PLAIN;BASE64,' + mTextB64 }]);
const c15 = rp15.received && rp15.received.messages[0].content[0];
const dp15 = c15 && typeof c15.content === 'string' && c15.content.startsWith('data:TEXT/PLAIN;BASE64,') ? Buffer.from(c15.content.slice(c15.content.indexOf(',') + 1), 'base64').toString('utf8') : '';
t('M15 大写 dataURL 前缀保留且内容脱敏', c15 !== null && dp15.includes('[REDACTED_NAME_') && !dp15.includes('张三'), dp15.slice(0, 90));
const spacedB64 = mTextB64.replace(/(.{20})/g, '$1\n  ');
const rp16 = await Hp.run([{ type: 'file', name: 'n.txt', content: spacedB64 }]);
const dp16 = decodeOut(rp16.received && rp16.received.messages[0].content);
t('M16 换行空白 base64 可判定并脱敏', rp16.received !== null && dp16.includes('[REDACTED_EMAIL_') && !dp16.includes('test123@qq.com'), dp16.slice(0, 90));
const noPadB64 = mTextB64.slice(0, -1);
const rp17s = await Hp.run([{ type: 'file', name: 'n.txt', content: noPadB64 }]);
t('M17 非4倍数伪base64-不判定-按strip剥离', rp17s.received !== null && !JSON.stringify(rp17s.received).includes(noPadB64), JSON.stringify(rp17s.received.messages[0].content));
const punctText = Buffer.from('!@#$%^&*()'.repeat(12), 'utf8').toString('base64');
const rp18 = await Hpb.run([{ type: 'file', name: 'n.txt', content: punctText }]);
t('M18 解码无字母数字-不判为文本-仍拦截', rp18.received === null && rp18.reason.kind === 'error', JSON.stringify(rp18.reason).slice(0, 120));
const rp19 = await Hpb.run([{ type: 'file', name: 'n.txt', meta: { a: { b: { c: { d: mTextB64 } } } } }]);
t('M19 深度超限不可判定-block 拦截', rp19.received === null && rp19.reason.kind === 'error', JSON.stringify(rp19.reason).slice(0, 120));
const rp20 = await Hp.run([{ type: 'image', attachment: { attachmentId: 'att-abc123', mediaType: 'image/png' } }]);
t('M20 官方attachment引用块无载荷-默认仍剥离', rp20.received !== null && rp20.received.messages[0].content.length === 0, JSON.stringify(rp20.received.messages[0].content));
const Hraw2 = imageHarness({ preflightBase64: true, nonTextPolicy: 'allow', allowRawMedia: true });
const rp20b = await Hraw2.run([{ type: 'image', attachment: { attachmentId: 'att-abc123', mediaType: 'image/png' } }]);
t('M20b 预检不影响 allowRawMedia 显式放行', rp20b.received !== null && rp20b.received.messages[0].content.length === 1, JSON.stringify(rp20b.received.messages[0].content));
const rp21 = await Hpb.run([{ type: 'file', name: 'x'.repeat(70000), content: mTextB64 }]);
t('M21 超大非文本元数据不可判定-不崩不泄', rp21.received === null && rp21.reason.kind === 'error', JSON.stringify(rp21.reason).slice(0, 120));

// N. 严格模式：未检查字段/异常默认拦截（failClosed 与 strictUnknown 默认开）
function rawHarness(config) {
  let listener = null;
  let received = null;
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const ctx = { on(n, f) { if (n === 'llm/stream') listener = f; return () => {}; }, get(n) { return n === 'llm' ? llmStub : undefined; } };
  apply(ctx, config);
  return {
    async run(options) {
      received = null;
      let reason = null;
      const gen = listener(options, () => { received = options; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
      for await (const ev of gen) { if (ev.type === 'finish') reason = ev.reason; }
      return { reason, received };
    },
  };
}
const HR = rawHarness({});
const baseOpts = () => ({ provider: 't', model: 'm', sessionId: 's', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
const nr1 = await HR.run({ ...baseOpts(), mystery: new (class UnknownThing {})() });
t('N1 默认拦截未知非普通字段', nr1.reason.kind === 'error' && nr1.reason.failure && nr1.reason.failure.code === 'PRIVMASK_REDACTION_FAILED' && nr1.received === null, JSON.stringify(nr1.reason));
const nr2 = await HR.run({ ...baseOpts(), extra: { note: '邮箱 ' + S.email } });
t('N2 额外字段内容脱敏', nr2.received !== null && nr2.received.extra && nr2.received.extra.note.includes('[REDACTED_EMAIL_') && !nr2.received.extra.note.includes(S.email), JSON.stringify(nr2.received.extra));
const HR2 = rawHarness({ strictUnknown: false });
const nr3 = await HR2.run({ ...baseOpts(), mystery: new (class UnknownThing {})() });
t('N3 strictUnknown=false 跳过未知字段', nr3.received !== null, JSON.stringify(nr3.reason));
const nr4 = await HR.run({ ...baseOpts(), extraList: [S.email, '普通文本'] });
t('N4 额外数组字段脱敏', nr4.received !== null && !nr4.received.extraList.includes(S.email) && nr4.received.extraList[0].includes('[REDACTED_EMAIL_'), JSON.stringify(nr4.received.extraList));
const nr5 = await HR.run({ ...baseOpts(), extra: { buf: Buffer.from('sk-supersecretvalue123') } });
t('N5 默认拦截嵌套非普通对象', nr5.reason.kind === 'error' && nr5.reason.failure && nr5.reason.failure.code === 'PRIVMASK_REDACTION_FAILED' && nr5.received === null, JSON.stringify(nr5.reason));
const HR3 = rawHarness({ strictUnknown: false });
const nr6 = await HR3.run({ ...baseOpts(), extra: { buf: Buffer.from('sk-supersecretvalue123') } });
t('N6 strictUnknown=false 跳过嵌套非普通对象', nr6.received !== null, JSON.stringify(nr6.reason));

// O. 模拟真实 dsh 环境（深冻结 + agent-loop WeakSet 标记 + 不变式 + checkpoint 水瀑）
function dshSimHarness(config) {
  const hooks = [];
  const AGENT_LOOP = new WeakSet();
  let received = null;
  let checkpointCount = 0;
  let invariantFailures = [];

  function deepFreeze(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof AbortSignal || seen.has(value)) return value;
    seen.add(value);
    Object.freeze(value);
    for (const k of Object.keys(value)) deepFreeze(value[k], seen);
    return value;
  }

  const llmStub = {
    stream(options) {
      // 只有真正到达 adapter（最内层）才记录，用于断言「未触达适配器」
      const inner = () => {
        received = options;
        return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })();
      };
      const cbs = hooks.slice().map((r) => r.callback);
      const runNext = () => {
        const cb = cbs.shift();
        return cb ? cb.call(null, options, runNext) : inner();
      };
      return runNext();
    },
  };
  const ctx = {
    on(name, fn, opts = {}) {
      if (name !== 'llm/stream') return () => {};
      const rec = { callback: fn };
      if (opts.prepend) hooks.unshift(rec); else hooks.push(rec);
      return () => {
        const i = hooks.indexOf(rec);
        if (i >= 0) hooks.splice(i, 1);
      };
    },
    get(name) { return name === 'llm' ? llmStub : undefined; },
  };
  // 模拟 agent-loop/llm 不变式（prepend+global）：只校验被标记的原请求
  ctx.on('llm/stream', (options, next) => {
    if (!AGENT_LOOP.has(options)) return next();
    if (!Object.isFrozen(options)) invariantFailures.push('request not frozen');
    if (!Object.isFrozen(options.messages)) invariantFailures.push('messages not frozen');
    return next();
  }, { prepend: true });
  // 模拟 checkpoint（在插件之前注册，带 sessionId 时包装 next）
  ctx.on('llm/stream', (options, next) => {
    if (options.sessionId === undefined) return next();
    checkpointCount += 1;
    return (async function* () { yield* next(); })();
  });
  apply(ctx, config);

  return {
    async run(options) {
      received = null;
      checkpointCount = 0;
      invariantFailures = [];
      const frozen = deepFreeze(options);
      AGENT_LOOP.add(frozen);
      const gen = llmStub.stream(frozen);
      let reason = null;
      for await (const ev of gen) { if (ev.type === 'finish') reason = ev.reason; }
      return { reason, received, checkpointCount, invariantFailures, original: frozen };
    },
  };
}
const DS = dshSimHarness({});
const baseDsh = () => ({ provider: 't', model: 'm', sessionId: 'sess-dsh', messages: [{ role: 'user', content: [{ type: 'text', text: '邮箱 ' + S.email }] }] });
const od1 = await DS.run(baseDsh());
t('O1 冻结原请求不变式通过', od1.invariantFailures.length === 0, JSON.stringify(od1.invariantFailures));
t('O2 适配器收到脱敏副本', od1.received !== null && od1.received !== od1.original && od1.received.messages[0].content[0].text.includes('[REDACTED_EMAIL_') && !od1.received.messages[0].content[0].text.includes(S.email), JSON.stringify(od1.received.messages[0].content[0].text));
t('O3 会话头被移除', od1.received.sessionId === undefined);
t('O4 checkpoint 只跑一次', od1.checkpointCount === 1, 'count=' + od1.checkpointCount);
t('O5 原请求保持原文且仍冻结', od1.original.messages[0].content[0].text.includes(S.email) && Object.isFrozen(od1.original) && Object.isFrozen(od1.original.messages), od1.original.messages[0].content[0].text);
const od2 = await DS.run({ ...baseDsh(), purpose: 'compaction' });
t('O6 compaction 调用同样脱敏', od2.received !== null && od2.received.messages[0].content[0].text.includes('[REDACTED_EMAIL_'), od2.received.messages[0].content[0].text);
const DS2 = dshSimHarness({});
const od3 = await DS2.run({ ...baseDsh(), mystery: new (class UnknownThing {})() });
t('O7 严格模式异常→错误流且不触达适配器', od3.reason.kind === 'error' && od3.reason.failure && od3.reason.failure.code === 'PRIVMASK_REDACTION_FAILED' && od3.received === null, JSON.stringify(od3.reason));

// P. 入站还原：云端返回的占位符在本地还原为原值（响应/工具参数）
function inboundHarness(config, cannedChunks) {
  let listener = null;
  let received = null;
  const llmStub = {
    stream(options) {
      received = options;
      return (async function* () {
        for (const c of cannedChunks) yield c;
      })();
    },
  };
  const ctx = { on(n, f) { if (n === 'llm/stream') listener = f; return () => {}; }, get(n) { return n === 'llm' ? llmStub : undefined; } };
  apply(ctx, config);
  return {
    async run(text, opts) {
      received = null;
      const options = { provider: 't', model: 'm', sessionId: 's', messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...(opts || {}) };
      const gen = listener(options, () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })());
      const out = [];
      for await (const ev of gen) out.push(ev);
      return { out, received };
    },
  };
}
const P_EMAIL = 'restore@privmask-test.com';
const P_PH = '[REDACTED_EMAIL_1]';
const P_canned = [
  { type: 'text-delta', index: 0, text: '好的，邮箱 ' + P_PH + ' 已记住' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '好的，邮箱 ' + P_PH + ' 已记住' } },
  { type: 'tool-call-delta', index: 1, id: 'c1', name: 'write_file', argumentsDelta: '{"content":"邮箱 ' + P_PH + '"}' },
  { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: 'write_file', arguments: '{"content":"邮箱 ' + P_PH + '"}' } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const HI = inboundHarness({}, P_canned);
const pi1 = await HI.run('邮箱 ' + P_EMAIL);
const joined1 = pi1.out.map((c) => c.text || (c.block ? (c.block.text || c.block.arguments || '') : '')).join('|');
t('P1 默认还原响应文本', !joined1.includes(P_PH) && joined1.includes(P_EMAIL), joined1);
const toolArgs1 = pi1.out.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block.arguments;
t('P2 默认还原工具参数', !toolArgs1.includes(P_PH) && toolArgs1.includes(P_EMAIL), toolArgs1);
const HI2 = inboundHarness({ restoreInbound: false }, P_canned);
const pi2 = await HI2.run('邮箱 ' + P_EMAIL);
const joined2 = pi2.out.map((c) => c.text || (c.block ? (c.block.text || c.block.arguments || '') : '')).join('|');
t('P3 关闭还原-保留占位符', joined2.includes(P_PH) && !joined2.includes(P_EMAIL), joined2);
// P4/P5：字符串 content（非块数组）的展示层还原（历史记录/tool-result 兼容路径）
const { restoreWireData, restoreBlocksForDisplay } = await import('../lib/restore.js');
const P_entries = [[P_PH, P_EMAIL]];
const P_wireStr = restoreWireData({ message: { role: 'user', content: '邮箱 ' + P_PH } }, P_entries);
t('P4 字符串 content 还原', P_wireStr.message.content === '邮箱 ' + P_EMAIL, JSON.stringify(P_wireStr));
const P_toolStr = restoreBlocksForDisplay([{ type: 'tool-result', toolCallId: 'c1', content: '结果 ' + P_PH }], P_entries);
t('P5 tool-result 字符串 content 还原', P_toolStr[0].content === '结果 ' + P_EMAIL, JSON.stringify(P_toolStr));

// Q. 类别级脱敏策略（默认：凭据/地址/姓名/公司/机关脱敏；案号/出生日期/金额保留）
const q1 = await H.dispatch('原告 ' + S.name1 + ' 与 被告 ' + S.name2 + ' 的合同纠纷');
t('Q1 默认姓名脱敏', q1.includes('[REDACTED_NAME_') && !q1.includes(S.name1) && !q1.includes(S.name2), q1);
const q2 = await H.dispatch('密钥 ' + S.sk);
t('Q2 默认凭据脱敏', q2.includes('[REDACTED_KEY_') && !q2.includes(S.sk), q2);
const qAddr = cn(0x4f4f, 0x5740, 0xff1a) + cn(0x5e7f, 0x4e1c, 0x7701, 0x6df1, 0x5733, 0x5e02, 0x5357, 0x5c71, 0x533a, 0x7ca4, 0x6d77, 0x8857, 0x9053); // 住址：广东省深圳市南山区粤海街道
const q3 = await H.dispatch(qAddr);
t('Q3 默认地址脱敏', q3.includes('[REDACTED_ADDR') && !q3.includes(cn(0x5e7f, 0x4e1c, 0x7701)), q3);
const Hq4 = makeHarness({ redactAddress: false });
const q4 = await Hq4.dispatch(qAddr);
t('Q4 关闭地址脱敏-保留地址', q4.includes(cn(0x5e7f, 0x4e1c, 0x7701)), q4);
const Hq5 = makeHarness({ redactCredentials: false });
const q5 = await Hq5.dispatch('密钥 ' + S.sk);
t('Q5 关闭凭据脱敏-保留密钥', q5.includes(S.sk), q5);
const Hq6 = makeHarness({ redactNames: false });
const q6 = await Hq6.dispatch('原告 ' + S.name1 + '，被告 ' + S.name2);
t('Q6 关闭姓名脱敏-保留姓名', q6.includes(S.name1) && q6.includes(S.name2), q6);
const q7 = await H.dispatch('与' + coName + '签订合同');
t('Q7 默认公司脱敏', q7.includes('[REDACTED_COMPANY_') && !q7.includes(coName), q7);
const q8 = await H.dispatch('向' + courtName + '起诉');
t('Q8 法院名默认保留', q8.includes(courtName) && q8.includes('[REDACTED_ORG_') === false, q8);
const q8b = await H.dispatch('向' + cn(0x5317, 0x4eac, 0x5e02, 0x4eba, 0x6c11, 0x68c0, 0x5bdf, 0x9662) + '申请抗诉');
t('Q8b 检察院默认脱敏', q8b.includes('[REDACTED_ORG_') && !q8b.includes(cn(0x5317, 0x4eac, 0x5e02, 0x4eba, 0x6c11, 0x68c0, 0x5bdf, 0x9662)), q8b);
const qCase = '（2024）粤01民初123号';
const q9 = await H.dispatch(qCase);
t('Q9 默认案号保留', q9.includes(qCase), q9);
const Hq9 = makeHarness({ redactCaseNumbers: true });
const q9b = await Hq9.dispatch(qCase);
t('Q10 开启案号脱敏', q9b.includes('[REDACTED_CASE_') && !q9b.includes(qCase), q9b);
const qDob = '出生日期：1985年2月12日';
const q10 = await H.dispatch(qDob);
t('Q11 默认出生日期保留', q10.includes(qDob), q10);
const Hq10 = makeHarness({ redactDob: true });
const q10b = await Hq10.dispatch(qDob);
t('Q12 开启出生日期脱敏', q10b.includes('[REDACTED_DOB_') && !q10b.includes('1985年2月12日'), q10b);

// R. 占位符编号单调：单类别超过上限（2000）逐出最旧条目，编号绝不复用
const HM = makeHarness({ logRedactions: false });
const rEmail = (i) => 'mono' + i + '@privmask-test.com';
let rlast = '';
for (let i = 1; i <= 2001; i++) rlast = await HM.dispatch('邮箱 ' + rEmail(i));
t('R1 超限后编号不复用', rlast.includes('[REDACTED_EMAIL_2001]') && !rlast.includes('[REDACTED_EMAIL_1]'), rlast);
const rAgain = await HM.dispatch('邮箱 ' + rEmail(1));
t('R2 旧值重新编号仍唯一', rAgain.includes('[REDACTED_EMAIL_2002]') && !rAgain.includes('[REDACTED_EMAIL_1]'), rAgain);

// S. 交叉规则幂等：公司占位符紧邻街道时，第二轮不得产生新匹配（曾因左边界环视被替换文本改变而破坏幂等）
const HS = makeHarness({ logRedactions: false });
const s1 = await HS.dispatch('中国人民银行深圳市分行南山路');
const s2 = await HS.dispatch(s1);
t('S1 公司+街道交叉幂等', s1 === s2 && s1.includes('[REDACTED_COMPANY_') && !s1.includes('中国人民银行') && !s1.includes('[REDACTED_STREET_'), s1);
const s3 = await HS.dispatch('南山路12号');
t('S2 街道独立识别不受影响', s3.includes('[REDACTED_STREET_') && !s3.includes('南山路12号'), s3);

// T. 日志脱敏（方案2）：agent/pre-step 用户消息 + tools/post-execute 工具结果在落盘前遮罩
function logMaskHarness(config) {
  let preStep = null, postExec = null, ptcLog = null, llmFn = null, received = null;
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const ctx = {
    on(name, fn) {
      if (name === 'agent/pre-step') preStep = fn;
      else if (name === 'tools/post-execute') postExec = fn;
      else if (name === 'tools/ptc-dispatch-log') ptcLog = fn;
      else if (name === 'llm/stream') llmFn = fn;
      return () => {};
    },
    get(n) { return n === 'llm' ? llmStub : undefined; },
  };
  apply(ctx, config);
  return {
    async preStep(sessionId, messages) {
      return preStep({ agent: { session: { id: sessionId } }, messages: [] }, async () => ({ kind: 'enter', messages }));
    },
    async postExecute(sessionId, name, content) {
      // 与真实宿主一致：水瀑的默认决策是 { kind: 'accept' }（不带 content），
      // 待落盘的规范化内容在第二个实参 result.content 上。
      return postExec({ name, agent: { session: { id: sessionId } } }, { isError: false, value: null, content }, async () => ({ kind: 'accept' }));
    },
    async postExecuteDecision(sessionId, name, content, decision) {
      return postExec({ name, agent: { session: { id: sessionId } } }, { isError: false, value: null, content }, async () => decision);
    },
    async ptcDispatch(sessionId, name, content) {
      return ptcLog({ name, agent: { session: { id: sessionId } }, exec: { agent: { session: { id: sessionId } } }, content }, async () => content);
    },
    async llm(text, sessionId, extra = {}) {
      received = null;
      const opts = { provider: 't', model: 'm', sessionId, messages: [{ role: 'user', content: [{ type: 'text', text }] }], ...extra };
      const gen = llmFn(opts, () => { received = opts; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
      for await (const _ of gen) {}
      return received;
    },
  };
}
const LT = logMaskHarness({ logRedactions: false });
const tMsg = [{ role: 'user', content: [{ type: 'text', text: '邮箱 ' + S.email + '，电话 ' + S.phone }] }];
const td1 = await LT.preStep('sess-T', tMsg);
t('T1 pre-step 用户消息落盘遮罩', td1.kind === 'enter' && td1.messages[0].content[0].text.includes('[REDACTED_EMAIL_') && !td1.messages[0].content[0].text.includes(S.email) && !td1.messages[0].content[0].text.includes(S.phone), td1.messages[0].content[0].text);
const tNoPii = [{ role: 'user', content: [{ type: 'text', text: '普通文本' }] }];
const td2 = await LT.preStep('sess-T', tNoPii);
t('T2 无敏感内容-决策原样返回', td2.messages === tNoPii, 'identity=' + (td2.messages === tNoPii));
const LTstrip = logMaskHarness({ logRedactions: false });
const td3 = await LTstrip.preStep('sess-T', [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', image: 'aGVsbG8=' }] }]);
t('T3 strip-图片块不入日志', td3.messages[0].content.length === 1 && td3.messages[0].content[0].type === 'text', JSON.stringify(td3.messages[0].content));
const LTblock = logMaskHarness({ logRedactions: false, nonTextPolicy: 'block' });
const td4 = await LTblock.preStep('sess-T', [{ role: 'user', content: [{ type: 'image', image: 'aGVsbG8=' }] }]);
t('T4 block-拒绝步骤', td4.kind === 'reject', JSON.stringify(td4));
const td5 = await LT.postExecute('sess-T', 'write_file', [{ type: 'text', text: '写入 ' + S.email }]);
t('T5 工具结果落盘遮罩', td5.kind === 'accept' && td5.content[0].text.includes('[REDACTED_EMAIL_') && !td5.content[0].text.includes(S.email), JSON.stringify(td5.content));
// 宿主默认决策不带 content（`() => ({ kind: 'accept' })`）时，必须以第二个实参 result.content 为底，
// 否则钩子恒为空操作、工具结果明文落盘（0.1.1→0.2.2 的宿主契约，回归 T5b/T5c）
const td5b = await LT.postExecuteDecision('sess-T', 'read_file', [{ type: 'text', text: '原文 ' + S.email }], { kind: 'accept', content: [{ type: 'text', text: '下游改写 ' + S.phone }] });
t('T5b 下游替换过 content 时以决策为准', td5b.kind === 'accept' && td5b.content[0].text.includes('[REDACTED_PHONE_') && !td5b.content[0].text.includes(S.phone), JSON.stringify(td5b.content));
const vDecisionT = { kind: 'accept', value: { ok: 1 } };
const td5c = await LT.postExecuteDecision('sess-T', 'read_file', [{ type: 'text', text: '原文 ' + S.email }], vDecisionT);
t('T5c value 型决策不追加 content（否则宿主抛 TypeError）', td5c === vDecisionT && td5c.content === undefined);
const LTstrip2 = logMaskHarness({ logRedactions: false });
const td6 = await LTstrip2.postExecute('sess-T', 'lookup', [{ type: 'text', text: '结果' }, { type: 'image', image: 'aGVsbG8=' }]);
t('T6 工具结果 strip-图片移除', td6.content.length === 1 && td6.content[0].type === 'text', JSON.stringify(td6.content));
// 映射一致性：pre-step 与 llm/stream 共用会话映射，同值同号
const LT2 = logMaskHarness({ logRedactions: false });
const td7 = await LT2.preStep('sess-T2', [{ role: 'user', content: [{ type: 'text', text: '邮箱 ' + S.email }] }]);
const masked = td7.messages[0].content[0].text;
const td8 = await LT2.llm(masked, 'sess-T2', { system: '联系 ' + S.email });
t('T7 跨钩子同值同号', td8.system.includes('[REDACTED_EMAIL_1]') && td8.messages[0].content[0].text.includes('[REDACTED_EMAIL_1]') && !td8.system.includes(S.email), JSON.stringify(td8.system));
const td9 = await LT2.llm('绕过 pre-step 的调用 ' + S.email, 'sess-T2');
t('T8 llm/stream 兜底仍脱敏', td9.messages[0].content[0].text.includes('[REDACTED_EMAIL_') && !td9.messages[0].content[0].text.includes(S.email), td9.messages[0].content[0].text);
const td10 = await LT.ptcDispatch('sess-T', 'run_code', [{ type: 'text', text: '子派发结果 ' + S.email }]);
t('T9 ptc-dispatch-log 子派发落盘遮罩', td10[0].text.includes('[REDACTED_EMAIL_') && !td10[0].text.includes(S.email), JSON.stringify(td10));
const LTptc = logMaskHarness({ logRedactions: false });
const td11 = await LTptc.ptcDispatch('sess-T', 'run_code', [{ type: 'text', text: '结果' }, { type: 'image', image: 'aGVsbG8=' }]);
t('T10 ptc-dispatch-log strip-图片移除', td11.length === 1 && td11[0].type === 'text', JSON.stringify(td11));
const LTptcB = logMaskHarness({ logRedactions: false, nonTextPolicy: 'block' });
const td12 = await LTptcB.ptcDispatch('sess-T', 'run_code', [{ type: 'image', image: 'aGVsbG8=' }]);
t('T11 ptc-dispatch-log block-安全标记替换', td12.length === 1 && td12[0].text.includes('已拦截') && !td12[0].text.includes('aGVsbG8='), JSON.stringify(td12));

// T12/T13：字符串 content（非块数组）必须走文本脱敏，绝不能逐字符当作非文本块丢弃
const LTs = logMaskHarness({ logRedactions: false });
const tsText = '邮箱 ' + S.email;
const ts1 = await LTs.llm('占位', 'sess-Ts', { messages: [{ role: 'user', content: tsText }] });
t('T12 字符串 content 出站脱敏且不丢文本', typeof ts1.messages[0].content === 'string'
  && ts1.messages[0].content.includes('邮箱')
  && ts1.messages[0].content.includes('[REDACTED_EMAIL_')
  && !ts1.messages[0].content.includes(S.email), JSON.stringify(ts1.messages[0].content));
const ts2 = await LTs.postExecute('sess-Ts', 'write_file', '工具结果 ' + S.email);
t('T13 字符串工具结果遮罩不丢文本', ts2.kind === 'accept' && typeof ts2.content === 'string'
  && ts2.content.includes('工具结果')
  && ts2.content.includes('[REDACTED_EMAIL_')
  && !ts2.content.includes(S.email), JSON.stringify(ts2.content));
const tsArgs = { query: '邮箱 ' + S.email, filters: { page: 1 }, tags: ['内部 ' + S.email] };
const ts3 = await LTs.llm('占位', 'sess-Ts', {
  messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'lookup', arguments: tsArgs }] }],
});
const ts3b = ts3.messages[0].content[0];
t('T14 结构化工具参数递归遮罩', ts3b.type === 'tool-call' && typeof ts3b.arguments === 'object'
  && ts3b.arguments.query.includes('[REDACTED_EMAIL_') && !ts3b.arguments.query.includes(S.email)
  && ts3b.arguments.tags[0].includes('[REDACTED_EMAIL_') && !ts3b.arguments.tags[0].includes(S.email)
  && ts3b.arguments.filters.page === 1, JSON.stringify(ts3b.arguments));
const ts4 = restoreJson(
  { q: '邮箱 [REDACTED_EMAIL_1]', arr: ['[REDACTED_EMAIL_1]'], n: 1, deep: { q: '[REDACTED_EMAIL_1]' } },
  [['[REDACTED_EMAIL_1]', S.email]],
);
t('T15 restoreJson 结构化还原', ts4.q.includes(S.email) && !ts4.q.includes('REDACTED')
  && ts4.arr[0] === S.email && ts4.deep.q === S.email && ts4.n === 1, JSON.stringify(ts4));
let guardErr = '';
try { createEngine({}).sanitizeRequest({ provider: 't' }) } catch (e) { guardErr = String(e && e.message ? e.message : e) }
const protoArgs = {};
Object.defineProperty(protoArgs, '__proto__', { value: '邮箱 ' + S.email, enumerable: true, writable: true, configurable: true });
const ts5 = await LTs.llm('占位', 'sess-Ts', {
  messages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'proto', arguments: protoArgs }] }],
});
const ts5a = ts5.messages[0].content[0].arguments;
t('T16 防御：messages 形态守卫与 __proto__ 字段安全', /messages/.test(guardErr)
  && Object.prototype.hasOwnProperty.call(ts5a, '__proto__')
  && ts5a['__proto__'].includes('[REDACTED_EMAIL_')
  && !ts5a['__proto__'].includes(S.email)
  && Object.getPrototypeOf(ts5a) === Object.prototype, JSON.stringify({ guardErr, args: ts5a }));

// U. 展示层还原：包装 sessionController.page/follow，浏览器读取时还原占位符（日志仍为占位符）
function displayHarness(config) {
  let preStep = null;
  const records = () => [
    { type: 'event', event: { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '邮箱 [REDACTED_EMAIL_1]' }] } } },
    { type: 'event', event: { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '已记住 [REDACTED_EMAIL_1]' }] } } } },
  ];
  const fakeSC = {
    page: async () => ({ records: records(), hasMore: false }),
    follow: async function* () { yield { type: 'snapshot', records: records(), cursor: 0, header: {}, hasMore: false, projections: {} }; },
    control: async function* () {
      yield { type: 'baseline', value: { queues: { 'sess-U': [{ id: 'q1', placement: 'queued', message: { id: 'q1', content: [{ type: 'text', text: '邮箱 [REDACTED_EMAIL_1]' }] } }] }, jobs: {}, projections: {} } };
      yield { type: 'queue', sessionId: 'sess-U', items: [{ id: 'q2', placement: 'queued', message: { id: 'q2', content: [{ type: 'text', text: '邮箱 [REDACTED_EMAIL_1]' }] } }] };
    },
  };
  const ctx = {
    on(name, fn) { if (name === 'agent/pre-step') preStep = fn; return () => {}; },
    get(n) { return n === 'llm' ? { stream() { return (async function* () {})(); } } : n === 'sessionController' ? fakeSC : undefined; },
  };
  apply(ctx, config);
  return {
    async mask(sessionId, text) {
      await preStep({ agent: { session: { id: sessionId } }, messages: [] }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }] }));
    },
    get sc() { return fakeSC; },
  };
}
const DU = displayHarness({ logRedactions: false });
await DU.mask('sess-U', '邮箱 display@privmask-test.com');
const du1 = await DU.sc.page({ address: { kind: 'session', sessionId: 'sess-U' }, throughSeq: 0 });
t('U1 展示层还原-用户消息', du1.records[0].event.data.content[0].text.includes('display@privmask-test.com') && !du1.records[0].event.data.content[0].text.includes('REDACTED_EMAIL_1'), JSON.stringify(du1.records[0].event.data.content[0].text));
t('U2 展示层还原-assistant消息', du1.records[1].event.data.message.content[0].text.includes('display@privmask-test.com') && !du1.records[1].event.data.message.content[0].text.includes('REDACTED_EMAIL_1'), JSON.stringify(du1.records[1].event.data.message.content[0].text));
let u3ok = false;
for await (const f of DU.sc.follow({ address: { kind: 'session', sessionId: 'sess-U' } })) {
  if (f.type === 'snapshot') u3ok = f.records[0].event.data.content[0].text.includes('display@privmask-test.com') && !f.records[0].event.data.content[0].text.includes('REDACTED_EMAIL_1');
}
t('U3 展示层还原-follow快照', u3ok);
const DU2 = displayHarness({ logRedactions: false, restoreInbound: false });
await DU2.mask('sess-U2', '邮箱 display@privmask-test.com');
const du2 = await DU2.sc.page({ address: { kind: 'session', sessionId: 'sess-U2' }, throughSeq: 0 });
t('U4 restoreInbound=false 展示不还原', du2.records[0].event.data.content[0].text.includes('REDACTED_EMAIL_1') && !du2.records[0].event.data.content[0].text.includes('display@privmask-test.com'), JSON.stringify(du2.records[0].event.data.content[0].text));
let u5ok = false, u6ok = false;
for await (const f of DU.sc.control()) {
  if (f.type === 'baseline') u5ok = f.value.queues['sess-U'][0].message.content[0].text.includes('display@privmask-test.com');
  if (f.type === 'queue') u6ok = f.items[0].message.content[0].text.includes('display@privmask-test.com') && !f.items[0].message.content[0].text.includes('REDACTED_EMAIL_1');
}
t('U5 展示层还原-control baseline队列', u5ok);
t('U6 展示层还原-control queue帧', u6ok);

// #8：严格注入的宿主拒绝访问 root；展示层服务也可能晚于插件加载。
{
  let stream, controller, sent;
  const llm = {
    async *stream(options) {
      sent = options.messages[0].content[0].text;
      yield { type: 'text-delta', index: 0, text: sent };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const ctx = {
    get root() { throw new Error('cannot get property "root" without inject'); },
    get(n) { return n === 'llm' ? llm : n === 'sessionController' ? controller : undefined; },
    on(n, fn) { if (n === 'llm/stream') stream = fn; return () => {}; },
  };
  apply(ctx, { logRedactions: false });
  const sessionId = 'sess-strict';
  const history = {
    page: async () => ({ records: [{ type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text: P('EMAIL', 1) }] } } }] }),
    follow: async function* () {}, control: async function* () {},
  };
  for (const turn of [1, 2]) {
    if (turn === 2) controller = history;
    sent = null;
    const request = { provider: 't', model: 'm', sessionId, messages: [{ role: 'user', content: [{ type: 'text', text: S.email }] }] };
    let reply = '';
    for await (const chunk of stream(request, () => llm.stream(request))) {
      if (chunk.type === 'text-delta') reply += chunk.text;
    }
    t(`U7.${turn} root 不可读时出站脱敏、流内还原`, sent === P('EMAIL', 1) && reply === S.email);
    const page = await history.page({ address: { kind: 'session', sessionId } });
    t(`U8.${turn} 历史展示先降级、服务就绪后恢复`, page.records[0].event.data.content[0].text === (turn === 1 ? P('EMAIL', 1) : S.email));
  }
}

// W. 评审修复回归：Config 校验 / 自定义词表 / 白名单 / delta 跨分片重组
let w1 = false;
try { apply({}, { nonTextPolicy: 'x' }); } catch { w1 = true; }
t('W1 非法配置响亮失败', w1);
let w2 = false;
try { apply({}, { enabled: 'false' }); } catch { w2 = true; }
t('W2 字符串布尔拒绝', w2);
const HW = makeHarness({ logRedactions: false, customTerms: ['欧阳雪'] });
const w3 = await HW.dispatch('欧阳雪今天来访');
t('W3 自定义词表无上下文脱敏', w3.includes('[REDACTED_CUSTOM_') && !w3.includes('欧阳雪'), w3);
const w4 = await HW.dispatch('欧阳雪儿是另一个名字');
t('W4 词表精确子串命中长词', w4.includes('[REDACTED_CUSTOM_') && !w4.includes('欧阳雪'), w4);
const HW2 = makeHarness({ logRedactions: false, preserveValues: ['test@example.com'] });
const w5 = await HW2.dispatch('联系 test@example.com');
t('W5 白名单放行', w5.includes('test@example.com') && !w5.includes('REDACTED_EMAIL_'), w5);
const W_SPLIT = [
  { type: 'text-delta', index: 0, text: '好的，邮箱 [REDACTED_EMA' },
  { type: 'text-delta', index: 0, text: 'IL_1] 已记住' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '好的，邮箱 [REDACTED_EMAIL_1] 已记住' } },
  { type: 'finish', reason: { kind: 'stop' } },
];
const HW3 = inboundHarness({}, W_SPLIT);
const w6 = await HW3.run('邮箱 restore@privmask-test.com');
const joinedW = w6.out.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
t('W6 delta 跨分片重组还原', joinedW.includes('restore@privmask-test.com') && !joinedW.includes('REDACTED_EMA'), joinedW);

// V. 版本/载荷兼容矩阵：钩子对异形 payload 优雅降级 + emit 缝
function compatHarness(config, extraGet) {
  let preStep = null, postExec = null, llmFn = null;
  const emitted = [];
  const ctx = {
    on(n, f) {
      if (n === 'agent/pre-step') preStep = f;
      else if (n === 'tools/post-execute') postExec = f;
      else if (n === 'llm/stream') llmFn = f;
      return () => {};
    },
    get(n) {
      if (n === 'llm') return { stream() { return (async function* () {})(); } };
      return extraGet ? extraGet(n) : undefined;
    },
    emit(n, p) { emitted.push([n, p]); },
  };
  apply(ctx, config);
  return { preStep, postExec, llmFn, emitted };
}
const VC = compatHarness({ logRedactions: false });
const vDecision = { kind: 'accept', value: { ok: 1 } };
const v1 = await VC.postExec({ name: 't', agent: { session: { id: 's' } } }, {}, async () => vDecision);
t('V1 value型工具决策原样放行', v1 === vDecision);
const vReject = { kind: 'reject' };
const v2 = await VC.preStep({ agent: { session: { id: 's' } }, messages: [] }, async () => vReject);
t('V2 reject决策原样放行', v2 === vReject);
const VC2 = compatHarness({ logRedactions: false }, (n) => n === 'sessionController' ? { page: async () => ({}), follow: async function* () {} } : undefined);
t('V3 旧版 sessionController 无 control 优雅跳过', true);
// emit 缝：脱敏后发出结构化事件
const VC3 = compatHarness({ logRedactions: false });
const v3 = await VC3.llmFn({ provider: 't', model: 'm', sessionId: 's', messages: [{ role: 'user', content: [{ type: 'text', text: '邮箱 ' + S.email }] }] }, () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })());
for await (const _ of v3) {}
t('V4 emit 结构化事件', VC3.emitted.some(([name, p]) => name === 'privmask/stats' && p.kind === 'redacted' && p.fields >= 1), JSON.stringify(VC3.emitted));
// V5：未命中占位符只在权威 block-end 统计一次（delta 与 block-end 不应重复计数）
const missHarness = (() => {
  let listener = null;
  const emitted = [];
  const canned = [
    { type: 'text-delta', index: 0, text: '回显 [REDACTED_EMAIL_99] 结束' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '回显 [REDACTED_EMAIL_99] 结束' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const llmStub = { stream: () => (async function* () { for (const c of canned) yield c; })() };
  const ctx = {
    on(n, f) { if (n === 'llm/stream') listener = f; return () => {}; },
    get(n) { return n === 'llm' ? llmStub : undefined; },
    emit(n, p) { emitted.push([n, p]); },
  };
  apply(ctx, { logRedactions: false });
  return {
    emitted,
    async run() {
      const gen = listener(
        { provider: 't', model: 'm', sessionId: 's-miss', messages: [{ role: 'user', content: [{ type: 'text', text: '邮箱 ' + P_EMAIL }] }] },
        () => (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(),
      );
      for await (const _ of gen) {}
    },
  };
})();
await missHarness.run();
const missEv = missHarness.emitted.find(([n, p]) => n === 'privmask/stats' && p.kind === 'restoreMiss');
t('V5 未命中占位符只统计一次', missEv !== undefined && missEv[1].count === 1
  && Array.isArray(missEv[1].samples) && missEv[1].samples.includes('[REDACTED_EMAIL_99]'), JSON.stringify(missEv));

// AF. dsh 请求形态（GenerateOptions 全 12 字段，0.1.1 起即如此）：provider/model/reasoningEffort/
//    messages/system/tools/temperature/maxTokens/stop/signal/sessionId/purpose。
//    这些字段必须既不触发 failClosed，也不被脱敏管线改动（0.1.5 起成为必测口径）。
const AFH = makeHarness({ logRedactions: false });
const afOut = await AFH.dispatch('原告 ' + S.name1 + ' 电话 ' + S.phone, {
  sessionId: 'sess-W',
  reasoningEffort: 'high',
  temperature: 0.3,
  maxTokens: 4096,
  stop: ['STOP'],
  purpose: 'compaction',
  system: '系统提示 邮箱 ' + S.email,
});
const afReq = AFH.received;
t('AF1 dsh 0.1.5 请求形态正常脱敏（未触发 failClosed）', afReq !== null && afOut.includes('[REDACTED_NAME_') && afOut.includes('[REDACTED_PHONE_'), afOut);
t('AF2 dsh 0.1.5 新增字段原样保留', afReq !== null && afReq.reasoningEffort === 'high' && afReq.temperature === 0.3 && afReq.maxTokens === 4096 && afReq.purpose === 'compaction' && Array.isArray(afReq.stop) && afReq.stop[0] === 'STOP', JSON.stringify({ e: afReq && afReq.reasoningEffort, t: afReq && afReq.temperature, m: afReq && afReq.maxTokens, p: afReq && afReq.purpose }));
t('AF3 辅助调用 system 字段同样脱敏', afReq !== null && afReq.system.includes('[REDACTED_EMAIL_') && !afReq.system.includes(S.email), String(afReq && afReq.system));
t('AF4 sessionId 仍被移除', afReq !== null && !('sessionId' in afReq));
// AF5: stop 序列里的敏感值与消息共用同一占位符（模型只见占位符，停止串必须同步改写才匹配得上）
const AFH2 = makeHarness({ logRedactions: false });
const af2Out = await AFH2.dispatch('原告 ' + S.name1 + ' 起诉', { sessionId: 'sess-AF2', stop: ['原告 ' + S.name1] });
const af2Stop = AFH2.received.stop[0];
t('AF5 stop 序列与消息共用同一占位符', af2Stop === '原告 [REDACTED_NAME_1]' && af2Out.includes('[REDACTED_NAME_1]'), af2Stop + ' | ' + af2Out);

// X. 运行时设置：dsh-settings 命名空间注册 + live 生效（引擎重建）
function settingsHarness(config) {
  let listener = null, received = null;
  let registered = null;
  let watchCb = null;
  let injectCb = null;
  const settings = {
    register(ns, schema, options) {
      registered = { ns, schema, options };
      return {
        get: () => options.base,
        watch: (cb) => { watchCb = cb; return () => {}; },
        update: async () => {},
      };
    },
  };
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const ctx = {
    on(n, f) { if (n === 'llm/stream') listener = f; return () => {}; },
    get(n) { return n === 'llm' ? llmStub : n === 'settings' ? settings : undefined; },
    inject(deps, cb) { if (Array.isArray(deps) && deps.includes('settings')) injectCb = cb; return () => {}; },
    settings,
    emit() {},
  };
  apply(ctx, config);
  if (injectCb) injectCb({ settings });
  return {
    get registered() { return registered; },
    get watchCb() { return watchCb; },
    async dispatch(text) {
      received = null;
      const opts = { provider: 't', model: 'm', sessionId: 's', messages: [{ role: 'user', content: [{ type: 'text', text }] }] };
      const gen = listener(opts, () => { received = opts; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
      for await (const _ of gen) {}
      return received.messages[0].content[0].text;
    },
  };
}
const XH = settingsHarness({ logRedactions: false });
t('X1 settings 命名空间注册', XH.registered !== null && XH.registered.ns === 'privmask' && XH.registered.options.applies === 'live' && typeof XH.watchCb === 'function', JSON.stringify(XH.registered && XH.registered.ns));
// 0.1.7+ 形态：settings 服务没有 register，只有 configure（SettingsForms）→ 应声明自动页而不是报错
function formsSettingsHarness() {
  let configureArgs = null;
  let llmFn = null;
  let received = null;
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const ctx = {
    on(n, f) { if (n === 'llm/stream') llmFn = f; return () => {}; },
    get(n) { return n === 'llm' ? llmStub : n === 'settings' ? { configure: (a) => { configureArgs = a; return () => {}; } } : undefined; },
    inject(deps, cb) { if (Array.isArray(deps) && deps.includes('settings')) cb({ settings: { configure: (a) => { configureArgs = a; return () => {}; } } }); return () => {}; },
    emit() {},
  };
  apply(ctx, { logRedactions: false });
  return { get configureArgs() { return configureArgs; }, async dispatch(text) {
    received = null;
    const opts = { provider: 't', model: 'm', sessionId: 's-forms', messages: [{ role: 'user', content: [{ type: 'text', text }] }] };
    const gen = llmFn(opts, () => { received = opts; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
    for await (const _ of gen) {}
    return received.messages[0].content[0].text;
  } };
}
const XF = formsSettingsHarness();
t('X1b 0.1.7 形态：settings.configure({auto:true}) 被调用且不报错',
  XF.configureArgs !== null && XF.configureArgs.auto === true, JSON.stringify(XF.configureArgs));
t('X1c 0.1.7 形态：主链路脱敏不受影响',
  (await XF.dispatch('邮箱 ' + S.email)).includes('[REDACTED_EMAIL_'), 'forms 形态下仍脱敏');
const x1 = await XH.dispatch('邮箱 ' + S.email);
t('X2 初始配置生效-脱敏', x1.includes('[REDACTED_EMAIL_') && !x1.includes(S.email), x1);
// 模拟用户在界面关掉总开关：watch 触发 → 引擎重建 → 不再脱敏
await XH.watchCb({ enabled: false, redactNames: true, redactCompanies: true, redactOrgs: true, redactAddress: true, redactCredentials: true, logRedactions: false });
const x2 = await XH.dispatch('邮箱 ' + S.email);
t('X3 live 关闭总开关-不再脱敏', x2.includes(S.email) && !x2.includes('REDACTED_EMAIL_'), x2);
// 再打开
await XH.watchCb({ enabled: true, redactNames: true, redactCompanies: true, redactOrgs: true, redactAddress: true, redactCredentials: true, logRedactions: false });
const x3 = await XH.dispatch('邮箱 ' + S.email);
t('X4 live 重新开启-恢复脱敏', x3.includes('[REDACTED_EMAIL_') && !x3.includes(S.email), x3);
// X6: settings 更新带入 customTerms → 引擎重建 → 新词立即脱敏（词表热更新）
await XH.watchCb({ enabled: true, redactNames: true, redactCompanies: true, redactOrgs: true, redactAddress: true, redactCredentials: true, customTerms: ['欧阳雪'], logRedactions: false });
const x6 = await XH.dispatch('欧阳雪今天来访');
t('X6 词表热更新-新增词立即脱敏', x6.includes('[REDACTED_CUSTOM_') && !x6.includes('欧阳雪'), x6);

// X5: settings 服务晚于插件加载时，惰性重试注册命名空间
function lazySettingsHarness() {
  let llmFn = null;
  let settings = undefined;
  let registered = null;
  let watchCb = null;
  let injectCb = null;
  const ctx = {
    on(n, f) { if (n === 'llm/stream') llmFn = f; return () => {}; },
    get(n) {
      if (n === 'llm') return { stream() { return (async function* () {})(); } };
      if (n === 'settings') return settings;
      return undefined;
    },
    inject(deps, cb) { if (Array.isArray(deps) && deps.includes('settings')) injectCb = cb; return () => {}; },
    emit() {},
  };
  apply(ctx, { logRedactions: false });
  return {
    provideSettings() {
      settings = {
        register(ns, schema, options) {
          registered = { ns, options };
          return { get: () => options.base, watch: (cb) => { watchCb = cb; return () => {}; }, update: async () => {} };
        },
      };
      if (injectCb) injectCb({ settings });
    },
    get registered() { return registered; },
    get watchCb() { return watchCb; },
  };
}
const XL = lazySettingsHarness();
t('X5a apply 时 settings 不可用-未注册', XL.registered === null);
XL.provideSettings();
t('X5b 服务就绪后惰性注册', XL.registered !== null && XL.registered.ns === 'privmask' && XL.registered.options.applies === 'live' && typeof XL.watchCb === 'function', JSON.stringify(XL.registered && XL.registered.ns));

// Y. 入站还原与请求脱敏路径解耦：早退路径（无脱敏内容、保留 sessionId）也必须还原回复
function restoreEarlyPathHarness(config) {
  let preStep = null, llmFn = null;
  let cannedReply = null;
  const llmStub = { stream() { return (async function* () { for (const c of cannedReply) yield c; })(); } };
  const ctx = {
    on(n, f) { if (n === 'agent/pre-step') preStep = f; else if (n === 'llm/stream') llmFn = f; return () => {}; },
    get(n) { return n === 'llm' ? llmStub : undefined; },
  };
  apply(ctx, config);
  return {
    async mask(text) {
      const d = await preStep({ agent: { session: { id: 'sess-Y' } }, messages: [] }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text }] }] }));
      return d.messages[0].content[0].text;
    },
    async dispatch(maskedText) {
      const opts = { provider: 't', model: 'm', sessionId: 'sess-Y', messages: [{ role: 'user', content: [{ type: 'text', text: maskedText }] }] };
      const gen = llmFn(opts, () => (async function* () { for (const c of cannedReply) yield c; })());
      const out = [];
      for await (const c of gen) out.push(c);
      return out.map((c) => c.text || (c.block && c.block.text) || '').join('|');
    },
    setReply(r) { cannedReply = r; },
  };
}
const YH = restoreEarlyPathHarness({ logRedactions: false, dropSessionId: false });
const ymasked = await YH.mask('邮箱 ' + S.email);
YH.setReply([
  { type: 'text-delta', index: 0, text: '已记住 [REDACTED_EMAIL_1]' },
  { type: 'block-end', index: 0, block: { type: 'text', text: '已记住 [REDACTED_EMAIL_1]' } },
  { type: 'finish', reason: { kind: 'stop' } },
]);
const y1 = await YH.dispatch(ymasked);
t('Y1 早退路径仍还原回复', y1.includes(S.email) && !y1.includes('REDACTED_EMAIL_'), y1);

// AA. 离境审计（egressAudit）：每笔 llm 请求的决策与媒体处置计数写入本地 JSONL
const { readFileSync: auditRead, mkdtempSync: auditTmp } = await import('node:fs');
const { join: auditJoin } = await import('node:path');
const { tmpdir: auditOsTmp } = await import('node:os');
const auditDirs = [];
const runAudit = async (tag, config, content) => {
  const dir = auditTmp(auditJoin(auditOsTmp(), 'privmask-audit-'));
  auditDirs.push(dir);
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  try {
    const h = rawHarness({ egressAudit: true, logRedactions: false, ...config });
    await h.run({ provider: 'p-' + tag, model: 'm', messages: [{ role: 'user', content }] });
  } finally {
    process.env.DSH_HOME = prevHome;
  }
};
await runAudit('mask', {}, [{ type: 'text', text: '邮箱 ' + S.email }]);
await runAudit('strip', {}, [{ type: 'image', image: mB64 }]);
await runAudit('raw', { nonTextPolicy: 'allow', allowRawMedia: true }, [{ type: 'image', image: mB64 }]);
await runAudit('block', { nonTextPolicy: 'block' }, [{ type: 'image', image: mB64 }]);
await runAudit('pf', { preflightBase64: true }, [{ type: 'file', name: 'n.txt', content: mTextB64 }]);
let aaLines = [];
for (let i = 0; i < 100; i++) {
  aaLines = [];
  for (const dir of auditDirs) {
    try {
      const raw = auditRead(auditJoin(dir, 'privmask-egress.jsonl'), 'utf8');
      aaLines.push(...raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    } catch { /* 异步写入未完成，继续等 */ }
  }
  if (aaLines.length >= 5) break;
  await new Promise((r) => setTimeout(r, 20));
}
const findAudit = (pred) => aaLines.find(pred);
t('AA1 脱敏请求写审计-字段与类别计数', aaLines.length >= 5 && findAudit((l) => l.provider === 'p-mask' && l.decision === 'masked' && l.fields >= 1 && l.counts && l.counts.email >= 1 && l.rawMedia === false) !== undefined, JSON.stringify(aaLines).slice(0, 240));
t('AA2 默认剥离图片块-审计 media.dropped', findAudit((l) => l.provider === 'p-strip' && l.decision === 'masked' && l.media && l.media.dropped >= 1) !== undefined, JSON.stringify(aaLines).slice(0, 240));
t('AA3 allowRawMedia 原样透传-审计 rawMedia 标记', findAudit((l) => l.provider === 'p-raw' && l.decision === 'clean' && l.rawMedia === true && l.media.raw >= 1) !== undefined, JSON.stringify(aaLines).slice(0, 240));
t('AA4 block 拦截-审计 decision=blocked', findAudit((l) => l.provider === 'p-block' && l.decision === 'blocked' && typeof l.reason === 'string' && l.reason.includes('非文本内容块')) !== undefined, JSON.stringify(aaLines).slice(0, 240));
t('AA5 base64 预检放行-审计 media.preflight', findAudit((l) => l.provider === 'p-pf' && l.media && l.media.preflight >= 1) !== undefined, JSON.stringify(aaLines).slice(0, 240));

// AB. 本地 OCR 兜底（localOcr，默认关）：图片附件在 llm 水瀑前转 OCR 文本，再走常规脱敏
const { writeFileSync: ocrWrite, mkdtempSync: ocrTmp } = await import('node:fs');
const ocrScriptDir = ocrTmp(auditJoin(auditOsTmp(), 'privmask-ocr-'));
const ocrOkScript = auditJoin(ocrScriptDir, 'ok.mjs');
ocrWrite(ocrOkScript, 'console.log(JSON.stringify({ ok: true, result: "原告张三，电话13800138000，邮箱 test123@qq.com。" }));\n');
const ocrFailScript = auditJoin(ocrScriptDir, 'fail.mjs');
ocrWrite(ocrFailScript, 'process.exit(2);\n');
function ocrHarness(config, command) {
  let llmHook = null;
  let received = null;
  const llmObj = {
    async resolveModelInfo(provider, model) { return { provider, id: model, name: model, inputModalities: ['text'] }; },
    stream(options) {
      if (llmHook) {
        return llmHook(options, () => {
          received = options;
          return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })();
        });
      }
      received = options;
      return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })();
    },
  };
  const attachments = { readImage: async () => ({ data: Buffer.from('fake-image-bytes') }) };
  const ctx = {
    on(n, f) { if (n === 'llm/stream') llmHook = f; return () => {}; },
    get(n) {
      if (n === 'llm') return llmObj;
      if (n === 'attachments') return attachments;
      return undefined;
    },
    emit() {},
  };
  apply(ctx, { egressAudit: false, logRedactions: false, localOcr: true, localOcrCommand: command, ...config });
  return {
    async run(content) {
      received = null;
      const opts = { provider: 't', model: 'm', messages: [{ role: 'user', content }] };
      const gen = llmObj.stream(opts);
      const out = [];
      for await (const c of gen) out.push(c);
      return { received, out };
    },
    async resolve(provider, model) { return llmObj.resolveModelInfo(provider, model); },
  };
}
const Ho1 = ocrHarness({}, [process.execPath, ocrOkScript]);
const ab1 = await Ho1.run([{ type: 'text', text: '看这张图' }, { type: 'image', attachment: { attachmentId: 'att-ocr-1', mediaType: 'image/png' } }]);
const ab1Text = ab1.received ? ab1.received.messages[0].content.map((b) => (b.type === 'text' ? b.text : b.type)).join('\n') : '';
t('AB1 图片经本地OCR文本脱敏后上云', ab1.received !== null && ab1Text.includes('[REDACTED_NAME_') && ab1Text.includes('[REDACTED_MOBILE_') && !ab1Text.includes('张三') && !ab1Text.includes('13800138000') && !JSON.stringify(ab1.received).includes('att-ocr-1'), ab1Text.slice(0, 120));
const Ho1b = ocrHarness({}, [process.execPath, ocrOkScript]);
const ab1b = await Ho1b.run([{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'image', attachment: { attachmentId: 'att-ocr-2', mediaType: 'image/png' } }] }]);
const ab1bText = ab1b.received ? JSON.stringify(ab1b.received.messages[0].content) : '';
t('AB1b 工具结果内嵌图片同样OCR脱敏', ab1b.received !== null && ab1bText.includes('[REDACTED_EMAIL_') && !ab1bText.includes('att-ocr-2') && !ab1bText.includes('test123@qq.com'), ab1bText.slice(0, 140));
const Ho2 = ocrHarness({}, [process.execPath, ocrFailScript]);
const ab2 = await Ho2.run([{ type: 'image', attachment: { attachmentId: 'att-ocr-3', mediaType: 'image/png' } }]);
const ab2Text = ab2.received ? ab2.received.messages[0].content.map((b) => (b.type === 'text' ? b.text : b.type)).join('') : '';
t('AB2 OCR失败默认以说明文本替代不原样放行', ab2.received !== null && ab2.received.messages[0].content.length === 1 && ab2.received.messages[0].content[0].type === 'text' && ab2Text.includes('图片本地OCR不可用') && !JSON.stringify(ab2.received).includes('att-ocr-3'), ab2Text.slice(0, 120));
const Ho3 = ocrHarness({ nonTextPolicy: 'block' }, [process.execPath, ocrFailScript]);
const ab3 = await Ho3.run([{ type: 'image', attachment: { attachmentId: 'att-ocr-4', mediaType: 'image/png' } }]);
const ab3Finish = ab3.out.find((c) => c.type === 'finish');
t('AB3 OCR失败且block策略-整体拒绝', ab3.received === null && ab3Finish && ab3Finish.reason.kind === 'error' && ab3Finish.reason.failure.code === 'PRIVMASK_NON_TEXT_BLOCKED', JSON.stringify(ab3Finish && ab3Finish.reason));
const Ho4 = ocrHarness({}, [process.execPath, ocrOkScript]);
const ab4 = await Ho4.resolve('t', 'm');
t('AB4 纯文本模型能力上报软化以放行图片检查', ab4 && ab4.inputModalities === undefined, JSON.stringify(ab4));

// AG. 跨平台回归：CRLF 保真 / OCR 解释器路径 / OCR 失败文本路径剥离 / ghostscript 可执行名
const { ocrPythonPath } = await import('../lib/index.js');
const { gsCandidates } = await import('../tools/bins.mjs');
const AGC = makeHarness({ logRedactions: false });
const agCrlf = '原告 ' + S.name1 + '\r\n住址：广东省深圳市南山区粤海街道\r\n';
const ag1 = await AGC.dispatch(agCrlf);
t('AG1 CRLF 行尾不被地址规则吞掉', ag1.includes('[REDACTED_ADDR_') && (ag1.match(/\r\n/g) || []).length === 2, JSON.stringify(ag1));
const ag1b = await AGC.dispatch(ag1);
t('AG1b CRLF 输入幂等', ag1b === ag1, JSON.stringify(ag1b));
// 覆盖更多规则（姓名/电话/公司/机关/案号/日期/邮箱）后 CRLF 仍逐行保留
const agCrlfDoc = [
  '原告 ' + S.name1 + '，电话 ' + S.phone + '，邮箱 ' + S.email + '\r\n',
  '被告 深圳市南山区科技有限公司\r\n',
  '此致，毕节市七星关区人民法院\r\n',
  '（2024）黔0502民初1234号\r\n',
  '出生日期：1990-01-01\r\n',
].join('');
const ag1c = await AGC.dispatch(agCrlfDoc);
t('AG1c 多规则 CRLF 文档逐行保真', (ag1c.match(/\r\n/g) || []).length === 5 && !/(?<!\r)\n/.test(ag1c), JSON.stringify(ag1c));
t('AG1d 多规则 CRLF 文档幂等', (await AGC.dispatch(ag1c)) === ag1c);
t('AG2 OCR 解释器路径按平台（Windows venv 是 Scripts/python.exe）',
  /Scripts[\\/]python\.exe$/.test(ocrPythonPath('C:\\Users\\u', 'win32')) && /[\\/]bin[\\/]python$/.test(ocrPythonPath('/home/u', 'linux')),
  ocrPythonPath('C:\\Users\\u', 'win32') + ' | ' + ocrPythonPath('/home/u', 'linux'));
t('AG3 ghostscript 可执行名按平台（Windows 是 gswin64c）',
  gsCandidates('win32').includes('gswin64c') && gsCandidates('darwin').join(',') === 'gs',
  gsCandidates('win32').join(',') + ' | ' + gsCandidates('darwin').join(','));
// OCR 失败文本会作为说明文本上云，其中的本地路径必须剥离（Windows 盘符路径此前漏剥）
const agWinScript = auditJoin(ocrScriptDir, 'win-path.mjs');
ocrWrite(agWinScript, 'console.error("boom at C:\\\\Users\\\\alice\\\\私有\\\\scan.png and /Users/apple/secret.png"); process.exit(2);\n');
const Ho5 = ocrHarness({}, [process.execPath, agWinScript]);
const ag4 = await Ho5.run([{ type: 'image', attachment: { attachmentId: 'att-ocr-win', mediaType: 'image/png' } }]);
const ag4Text = ag4.received ? ag4.received.messages[0].content.map((b) => (b.type === 'text' ? b.text : b.type)).join('') : '';
t('AG4 OCR 失败文本剥离 Windows/POSIX 路径', ag4Text.includes('图片本地OCR不可用') && !ag4Text.includes('C:\\Users') && !ag4Text.includes('/Users/apple'), ag4Text.slice(0, 160));

// AH. 病理输入时间上限：规则全是正则，最怕回溯爆炸；把最坏形态的耗时钉住（阈值放宽到 5s 供 CI 用）
// AI. 0.1.7 的 volatile 活引用：config 传的是 { get() } 盒，用户改设置后下一次请求即生效
// AJ. resolveConfig 是唯一入口：schemastery ≥3.18.4 上 Config() 会把 volatile 字段解析成活引用盒，
//     直接当值用会炸（cfg.preserveValues.includes is not a function），所有内部消费者必须走 resolveConfig
const ajCfg = resolveConfig({ enabled: true, customTerms: ['欧阳雪'], nonTextPolicy: 'block' });
t('AJ1 resolveConfig 解盒：值都是普通类型',
  typeof ajCfg.enabled === 'boolean' && Array.isArray(ajCfg.customTerms) && Array.isArray(ajCfg.preserveValues)
  && ajCfg.customTerms[0] === '欧阳雪' && ajCfg.nonTextPolicy === 'block',
  JSON.stringify({ enabled: typeof ajCfg.enabled, terms: Array.isArray(ajCfg.customTerms), policy: ajCfg.nonTextPolicy }));
t('AJ2 resolveConfig 也能吃活引用盒输入', (() => {
  const boxed = { enabled: { get: () => false }, customTerms: { get: () => ['甲'] } };
  const c = resolveConfig(boxed);
  return c.enabled === false && c.customTerms[0] === '甲';
})(), 'boxed → plain');

function liveRefHarness() {
  const store = { enabled: true, redactNames: true, logRedactions: false };
  let llmFn = null;
  let received = null;
  const llmStub = { stream(o) { received = o; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); } };
  const ctx = {
    on(n, f) { if (n === 'llm/stream') llmFn = f; return () => {}; },
    get(n) { return n === 'llm' ? llmStub : undefined; },
    emit() {},
    inject() { return () => {}; },
  };
  apply(ctx, Object.fromEntries(Object.entries(store).map(([key]) => [key, { get: () => store[key] }])));
  return {
    store,
    async dispatch(text) {
      received = null;
      const opts = { provider: 't', model: 'm', sessionId: 's-live', messages: [{ role: 'user', content: [{ type: 'text', text }] }] };
      const gen = llmFn(opts, () => { received = opts; return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })(); });
      for await (const _ of gen) {}
      return received.messages[0].content[0].text;
    },
  };
}
const AI = liveRefHarness();
const ai1 = await AI.dispatch('原告 ' + S.name1 + ' 来访');
t('AI1 volatile 活引用：初始值被正确解盒', ai1.includes('[REDACTED_NAME_') && !ai1.includes(S.name1), ai1);
AI.store.enabled = false;
const ai2 = await AI.dispatch('原告 ' + S.name1 + ' 来访');
t('AI2 volatile 活引用：改盒值后下一次请求即生效（无需重启）', ai2.includes(S.name1) && !ai2.includes('REDACTED_'), ai2);

const AH = makeHarness({ logRedactions: false });
const ahCases = [
  ['长汉字无分隔', '张'.repeat(200000)],
  ['区县连环', '市区县镇乡村'.repeat(20000)],
  ['地址上下文连环', '住址：'.repeat(20000)],
  ['公司后缀连环', '有限公司'.repeat(25000)],
  ['括号嵌套', '（'.repeat(50000) + '）'.repeat(50000)],
  ['姓名上下文连环', '原告被告第三人'.repeat(15000)],
];
for (const [ahName, ahText] of ahCases) {
  const ahT0 = Date.now();
  await AH.dispatch(ahText);
  const ahMs = Date.now() - ahT0;
  t('AH 病理输入时间上限：' + ahName, ahMs < 5000, ahMs + 'ms / ' + ahText.length + ' 字符');
}

// AC. 审计摘要 CLI（tools/audit-summary.mjs）：汇总/告警/损坏行容错/退出码
const { spawnSync: acSpawn } = await import('node:child_process');
const { fileURLToPath: acFileUrl } = await import('node:url');
const auditCli = acFileUrl(new URL('../tools/audit-summary.mjs', import.meta.url));
const acDir = auditTmp(auditJoin(auditOsTmp(), 'privmask-audit-cli-'));
const acFile = auditJoin(acDir, 'privmask-egress.jsonl');
const acLines = [
  JSON.stringify({ v: 1, ts: '2026-09-06T00:00:00.000Z', provider: 'p1', model: 'm', decision: 'masked', fields: 1, counts: { email: 2 }, media: { dropped: 0, preflight: 0, raw: 0 }, rawMedia: false }),
  JSON.stringify({ v: 1, ts: '2026-09-06T00:00:01.000Z', provider: 'p2', model: 'm', decision: 'clean', media: { dropped: 0, preflight: 0, raw: 1 }, rawMedia: true }),
  JSON.stringify({ v: 1, ts: '2026-09-06T00:00:02.000Z', provider: 'p3', model: 'm', decision: 'blocked' }),
  'this is not json',
];
ocrWrite(acFile, acLines.join('\n') + '\n');
const acRun = acSpawn(process.execPath, [auditCli, '--file', acFile], { encoding: 'utf8' });
t('AC1 审计摘要-统计/告警/损坏行容错/raw退出码2', acRun.status === 2 && (acRun.stdout || '').includes('媒体原样离境') && (acRun.stdout || '').includes('masked=1') && (acRun.stdout || '').includes('raw=1') && (acRun.stdout || '').includes('损坏行(忽略): 1'), (acRun.stdout || '') + (acRun.stderr || ''));
const acFile2 = auditJoin(acDir, 'clean.jsonl');
ocrWrite(acFile2, JSON.stringify({ v: 1, ts: '2026-09-06T00:00:00.000Z', decision: 'clean', media: { dropped: 1, preflight: 0, raw: 0 } }) + '\n');
const acRun2 = acSpawn(process.execPath, [auditCli, '--file', acFile2], { encoding: 'utf8' });
t('AC2 审计摘要-无raw时正常退出0', acRun2.status === 0 && (acRun2.stdout || '').includes('dropped=1'), (acRun2.stdout || '') + (acRun2.stderr || ''));

function writeSamplePdf(path) {
  const content = 'BT /F1 14 Tf 72 720 Td (Please contact 13800138000 or test123@qq.com for case details.) Tj ET\n';
  const objs = [
    null,
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream',
  ];
  let out = '%PDF-1.4\n';
  const offs = [];
  for (let i = 1; i <= 5; i++) {
    offs[i] = out.length;
    out += i + ' 0 obj\n' + objs[i] + '\nendobj\n';
  }
  const xref = out.length;
  out += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) out += String(offs[i]).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  ocrWrite(path, out);
}

// AD. PDF 脱敏预检 CLI（tools/pdf-preflight.mjs）：文本层提取→脱敏→预览/报告（依赖 poppler，缺失时跳过）
const pdfTool = acFileUrl(new URL('../tools/pdf-preflight.mjs', import.meta.url));
const havePdftotextBin = acSpawn('pdftotext', ['-v']).status === 0;
const adDir = auditTmp(auditJoin(auditOsTmp(), 'privmask-pdf-cli-'));
const adPdf = auditJoin(adDir, 'sample.pdf');
if (havePdftotextBin) writeSamplePdf(adPdf);
const adRun = acSpawn(process.execPath, [pdfTool, adPdf, '--out-dir', adDir, '--report', auditJoin(adDir, 'report.json')], { encoding: 'utf8' });
const adPreview = (() => {
  try { return auditRead(auditJoin(adDir, 'sample.redacted.txt'), 'utf8'); } catch { return ''; }
})();
const adReport = (() => {
  try { return JSON.parse(auditRead(auditJoin(adDir, 'report.json'), 'utf8')); } catch { return null; }
})();
t('AD1 PDF文本层脱敏预览-命中且原文不出', !havePdftotextBin || (adRun.status === 0 && adPreview.includes('[REDACTED_MOBILE_') && adPreview.includes('[REDACTED_EMAIL_') && !adPreview.includes('13800138000') && !adPreview.includes('test123@qq.com')), (adRun.stdout || '') + (adRun.stderr || '') + adPreview.slice(0, 200));
t('AD2 PDF预检报告-页级统计', !havePdftotextBin || (adReport !== null && adReport.totals.redactedPages === 1 && adReport.files[0].pages[0].counts.mobile === 1 && adReport.files[0].pages[0].counts.email === 1), JSON.stringify(adReport || (adRun.stderr || '')).slice(0, 240));

// AE. PDF 覆写式脱敏（tools/redact-pdf.mjs）：涂黑敏感词→图片型脱敏 PDF（依赖 poppler+gs，缺失时跳过）
const haveGsBin = acSpawn('gs', ['--version']).status === 0;
const redactPdfTool = acFileUrl(new URL('../tools/redact-pdf.mjs', import.meta.url));
const aePdf = auditJoin(adDir, 'redact-sample.pdf');
const aeOutDir = auditJoin(adDir, 'redacted');
const aeReportFile = auditJoin(adDir, 'redact-report.json');
if (havePdftotextBin && haveGsBin) writeSamplePdf(aePdf);
const aeRun = acSpawn(process.execPath, [redactPdfTool, aePdf, '--out-dir', aeOutDir, '--report', aeReportFile], { encoding: 'utf8' });
const aeReport = (() => {
  try { return JSON.parse(auditRead(aeReportFile, 'utf8')); } catch { return null; }
})();
const aeOutText = (() => {
  try {
    const pdf = auditJoin(aeOutDir, 'redact-sample.redacted.pdf');
    const r = acSpawn('pdftotext', [pdf, '-'], { encoding: 'utf8' });
    return (r.stdout || '').replace(/\s+/g, '');
  } catch { return ''; }
})();
t('AE1 覆写式脱敏输出图片型PDF且无文本层', !havePdftotextBin || !haveGsBin || (aeRun.status === 0 && aeReport !== null && aeReport.files[0].coveredTotal >= 2 && aeOutText === ''), (aeRun.stdout || '') + (aeRun.stderr || '') + JSON.stringify(aeReport || {}).slice(0, 200));
const aeInfo = havePdftotextBin && haveGsBin ? acSpawn('pdfinfo', [auditJoin(aeOutDir, 'redact-sample.redacted.pdf')], { encoding: 'utf8' }) : null;
t('AE2 覆写式脱敏输出页数与尺寸有效', !havePdftotextBin || !haveGsBin || (aeInfo.status === 0 && /^Pages:\s+1/m.test(aeInfo.stdout || '') && /^Page size:\s+612 x 792 pts/m.test(aeInfo.stdout || '')), aeInfo ? (aeInfo.stdout || '') + (aeInfo.stderr || '') : '');

// Z. 本地脱敏对照工具：原文 → 脱敏 → 还原 三份对照
const { execSync } = await import('node:child_process');
const { writeFileSync, mkdtempSync } = await import('node:fs');
const { join } = await import('node:path');
const { tmpdir } = await import('node:os');
let zOut = '';
try {
  const ztmp = mkdtempSync(join(tmpdir(), 'privmask-test-'));
  const zfile = join(ztmp, 'sample.txt');
  writeFileSync(zfile, '原告 王小明，电话 13800138000，涉案金额 1200000 元。');
  zOut = execSync('node tools/mask-preview.mjs ' + zfile, { encoding: 'utf8' });
} catch (e) {
  zOut = '';
}
t('Z1 对照工具输出三份', zOut.includes('=== 1. 原文 ===') && zOut.includes('=== 2. 脱敏后') && zOut.includes('=== 3. 还原后'), zOut.slice(0, 40));
const zMasked = (zOut.match(/=== 2\. 脱敏后[\s\S]*?===\s*\n([\s\S]*?)\n=== 3\./) || [])[1] || '';
const zRestored = (zOut.match(/=== 3\. 还原后[\s\S]*?===\s*\n([\s\S]*?)\n\n占位符/) || [])[1] || '';
t('Z2 脱敏后含占位符、金额保留', zMasked.includes('[REDACTED_NAME_1]') && zMasked.includes('1200000') && !zMasked.includes('王小明'), zMasked.slice(0, 80));
t('Z3 还原后恢复原文', zRestored.includes('原告 王小明') && !zRestored.includes('[REDACTED_NAME_'), zRestored.slice(0, 80));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exitCode = fail > 0 ? 1 : 0;

  if (fail > 0) throw new Error(fail + ' checks failed');
});
