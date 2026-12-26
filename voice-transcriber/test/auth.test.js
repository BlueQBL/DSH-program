'use strict';

/**
 * 账号体系（lib/auth.js + lib/auth-rules.js）。
 *
 * 这一套是从前面三个应用（ai-chat / writing-assistant / ai-image-generator）
 * 照搬同一套做法，所以那些「为什么这么写」的坑都在这儿重新钉一遍：
 *
 *   1. 密码永不明文落盘；比较用 timingSafeEqual（`===` 会早退，把哈希一个字节一个字节漏出去）
 *   2. 令牌自己签：签名不对 / 过期 / 账号改过密码（tokenVersion 变了）一律作废
 *   3. **账号文件坏了就报错，绝不当作空**（静默清空等于让所有人重新注册一遍）
 *   4. 恢复码只以哈希落盘；用掉就换一把新的
 *   5. 规则两份拷贝不许分叉（lib/auth-rules.js 与 js/auth-rules.mjs）
 */

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { eq, ok, not, has, throws, rejects, group, report, sleep } = require('./harness.js');
const Auth = require('../lib/auth.js');
const Rules = require('../lib/auth-rules.js');

const SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

(async () => {
  await group('密码哈希：不明文、带盐、参数跟着记录走', async () => {
    const rec = Auth.hashPassword('correct horse battery');
    eq(rec.algorithm, 'scrypt', '用的是 scrypt');
    eq(rec.N, 16384, '参数记下来了');
    ok(rec.salt && rec.salt.length >= 32, '随机盐（十六进制，至少 32 位）');
    ok(rec.hash && rec.hash.length >= 64, '哈希长度够');
    not(JSON.stringify(rec).includes('correct horse battery'), '**记录里没有密码原文**');

    eq(Auth.verifyPassword('correct horse battery', rec), true, '对得上');
    eq(Auth.verifyPassword('wrong password', rec), false, '错的进不去');

    // 同一个密码两次哈希必须不一样（盐是随机的）
    const again = Auth.hashPassword('correct horse battery');
    not(again.hash === rec.hash, '同一个密码两次哈希不一样（有盐）');
    not(again.salt === rec.salt, '两次的盐也不一样');
    eq(Auth.verifyPassword('correct horse battery', again), true, '第二次那份照样能验');

    // 形状不对的记录一律 false，不抛异常（认证路径上「异常」和「失败」必须同一出口）
    for (const bad of [null, undefined, 'x', 42, {}, { salt: 'a' }, { hash: 'b' }, { salt: '', hash: '' }]) {
      eq(Auth.verifyPassword('anything', bad), false, `坏记录 ${JSON.stringify(bad)} 回 false 而不是抛`);
    }
  });

  await group('令牌：自己签、自己验，改一个字节就不认', async () => {
    const payload = { uid: 'u_1', tv: 1, iat: Date.now(), exp: Date.now() + 60000 };
    const token = Auth.signToken(payload, SECRET);
    eq(token.split('.').length, 2, '形状是 base64url(载荷).base64url(HMAC)');
    has(token, '.', '中间有一个点');
    not(token.includes('u_1'), '载荷是 base64，不是明文（但也只是编码，不是加密）');

    const got = Auth.verifyToken(token, SECRET);
    eq(got.uid, 'u_1', '验得过，载荷回来了');
    eq(got.exp, payload.exp, '过期时间也在');

    eq(Auth.verifyToken(token, 'another-secret'), null, '换了密钥就不认');
    eq(Auth.verifyToken(token + 'x', SECRET), null, '签名被改过就不认');
    eq(Auth.verifyToken('x' + token, SECRET), null, '前面加了东西也不认');
    eq(Auth.verifyToken('not-a-token', SECRET), null, '形状不对回 null');
    eq(Auth.verifyToken('', SECRET), null, '空串回 null');
    eq(Auth.verifyToken(token, ''), null, '**没有密钥时不认**（别退化成「不验签」）');

    // 过期：拿 now 把它摆到眼前
    const expired = Auth.signToken({ uid: 'u_1', tv: 1, exp: Date.now() - 1 }, SECRET);
    eq(Auth.verifyToken(expired, SECRET), null, '过期的令牌不认');
    eq((Auth.verifyToken(expired, SECRET, { now: Date.now() - 100000 }) || {}).uid, 'u_1',
      '把时间拨回去就认（说明真是按 exp 判的）');

    // 载荷里没有 uid 的一律不认（防止「签了个空壳」也算登录）
    eq(Auth.verifyToken(Auth.signToken({ exp: Date.now() + 1000 }, SECRET), SECRET), null, '没有 uid 的载荷不认');
  });

  await group('Cookie：HttpOnly + SameSite=Lax，https 才加 Secure', async () => {
    const plain = Auth.sessionCookie('tok123', { maxAgeSeconds: 3600 });
    has(plain, `${Auth.TOKEN_COOKIE}=tok123`, '名字和值都在');
    has(plain, 'Path=/', '整个站点都要用');
    has(plain, 'HttpOnly', '**页面脚本读不到它**');
    has(plain, 'SameSite=Lax', '跨站发起的 POST 不带它');
    has(plain, 'Max-Age=3600', '记住我才带 Max-Age');
    not(/Secure/.test(plain), 'http 下不能带 Secure（带了这条 Cookie 就永远发不出去）');
    has(Auth.sessionCookie('tok123', { secure: true }), 'Secure', 'https 下才加 Secure');

    not(/Max-Age/.test(Auth.sessionCookie('tok')), '不勾「记住我」就是浏览器会话 Cookie（关窗口就没了）');
    const cleared = Auth.clearSessionCookie();
    has(cleared, 'Max-Age=0', '退出登录用一个立刻过期的空值盖掉');
    has(cleared, 'HttpOnly', '清的时候属性也要跟上（不然某些浏览器不清）');

    eq(Auth.readCookie('a=1; vt_session=abc%2Fdef; b=2', Auth.TOKEN_COOKIE), 'abc/def', '从 Cookie 头里取出来并解码');
    eq(Auth.readCookie('other=1', Auth.TOKEN_COOKIE), '', '没有就是空串');
    eq(Auth.readCookie('', Auth.TOKEN_COOKIE), '', '没有 Cookie 头也不炸');
    eq(Auth.readCookie('vt_session=%E4%BD%A0', Auth.TOKEN_COOKIE), '你', '非 ASCII 也解得开');
  });

  await group('登录限速：按 IP + 名字计数，成功一次就清零', async () => {
    let clock = 1000;
    const limiter = Auth.createRateLimiter({ max: 3, windowMs: 10000, now: () => clock });
    const key = '127.0.0.1|ali';
    eq(limiter.check(key).allowed, true, '一开始能试');
    limiter.fail(key);
    limiter.fail(key);
    eq(limiter.check(key).allowed, true, '两次失败后还能试（上限 3）');
    limiter.fail(key);
    const blocked = limiter.check(key);
    eq(blocked.allowed, false, '第三次失败之后挡住');
    ok(blocked.retryAfterMs > 0, `并且告诉还要等多久：${blocked.retryAfterMs}ms`);
    eq(limiter.check('127.0.0.1|bob').allowed, true, '**别人不受连坐**（键里带名字）');

    limiter.succeed(key);
    eq(limiter.check(key).allowed, true, '成功一次就清零（正常的用户不该被自己锁住）');

    // 窗口过去之后自动放行
    limiter.fail(key);
    limiter.fail(key);
    limiter.fail(key);
    eq(limiter.check(key).allowed, false, '又挡上了');
    clock += 10001;
    eq(limiter.check(key).allowed, true, '窗口过去自动放行');
  });

  await group('恢复码：形状、宽容读取、只存哈希', async () => {
    const code = Auth.makeRecoveryCode();
    ok(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code), `形状对：${code}`);
    not(/[IO01]/.test(code.replace(/-/g, '')), '字母表里没有 I / O / 0 / 1（抄写最容易看错的四个）');

    eq(Rules.isRecoveryCode(code), true, '自己生成的当然认');
    eq(Rules.isRecoveryCode('abcd-efgh-jkmn'), true, '小写也认');
    eq(Rules.isRecoveryCode('ABCD EFGH JKMN'), true, '带空格也认');
    eq(Rules.isRecoveryCode('abcdefghjkmn'), true, '漏了短横线也认');
    eq(Rules.isRecoveryCode('ABCD-EFGH-JKM'), false, '少一位不认');
    eq(Rules.isRecoveryCode('ABCD-EFGH-JKMI'), false, 'I 不在字母表里');

    const record = Auth.hashRecovery(code);
    not(JSON.stringify(record).includes(code.replace(/-/g, '')), '**落盘的是哈希，不是恢复码原文**');
    eq(Auth.verifyRecovery(code, record), true, '标准写法验得过');
    eq(Auth.verifyRecovery(code.toLowerCase().replace(/-/g, ' '), record), true, '小写 + 空格也验得过（宽容地读）');
    eq(Auth.verifyRecovery('AAAA-BBBB-CCCC', record), false, '别的码验不过');
    eq(Auth.verifyRecovery(code, null), false, '没有记录就是 false');

    // 两次生成的码几乎不可能一样
    not(Auth.makeRecoveryCode() === Auth.makeRecoveryCode(), '两次生成的恢复码不一样');
  });

  await group('账号文件：注册 / 登录 / 改名字 / 改密码', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const store = Auth.createUserStore({ file: path.join(dir, 'users.json') });
    try {
      eq(await store.init(), 0, '一开始没有账号');

      const bad = await store.register({ name: 'a', password: 'longenough1' });
      eq(bad.ok, false, '名字太短不行');
      eq(bad.code, 'bad_name', '说清是名字的问题');
      const shortPwd = await store.register({ name: 'ali', password: '123' });
      eq(shortPwd.code, 'bad_password', '密码太短不行');
      const sameAsName = await store.register({ name: 'ali', password: 'ali' });
      eq(sameAsName.ok, false, '密码不能和名字一样');

      const made = await store.register({ name: 'Ali', password: 'longenough1' });
      eq(made.ok, true, '注册成功');
      ok(made.recoveryCode, '给了恢复码');
      eq(made.user.name, 'Ali', '名字按用户写的存');
      eq(made.user.nameKey, 'ali', '判重键是小写的');
      eq(made.user.tokenVersion, 1, 'tokenVersion 从 1 开始');
      not(JSON.stringify(made.user).includes('longenough1'), '**账号记录里没有密码原文**');
      not(JSON.stringify(made.user).includes(made.recoveryCode.replace(/-/g, '')), '也没有恢复码原文');

      const dup = await store.register({ name: 'ali', password: 'longenough1' });
      eq(dup.code, 'name_taken', '**大小写不敏感地判重**（Ali / ali 是同一个人）');

      // 登录
      eq((await store.verify({ name: 'Ali', password: 'longenough1' })).ok, true, '名字密码都对就能登');
      eq((await store.verify({ name: 'ali', password: 'longenough1' })).ok, true, '名字大小写不影响登录');
      const wrongPwd = await store.verify({ name: 'Ali', password: 'wrong-password' });
      eq(wrongPwd.ok, false, '密码错 → 失败');
      eq(wrongPwd.code, 'invalid', '说「名字或密码不对」');
      const noUser = await store.verify({ name: 'nobody', password: 'longenough1' });
      eq(noUser.code, 'invalid', '**账号不存在也是同一个错误**（不告诉对方有没有这个人）');
      eq(noUser.error, wrongPwd.error, '两句话一模一样（不然可以拿来探测谁注册过）');

      // 改名字
      const renamed = await store.rename(made.user.id, '阿黎');
      eq(renamed.ok, true, '改名成功');
      eq(renamed.user.name, '阿黎', '名字换了');
      eq(renamed.user.nameKey, '阿黎', '**判重键跟着换**（不然旧名字还占着）');
      eq(renamed.user.tokenVersion, 1, '**改名不动 tokenVersion**（名字不是凭证，不该把别的设备踢下线）');
      eq((await store.rename(made.user.id, '阿黎')).unchanged, true, '改成现在的名字 = 没变');
      eq((await store.verify({ name: '阿黎', password: 'longenough1' })).ok, true, '用新名字能登');
      eq((await store.verify({ name: 'Ali', password: 'longenough1' })).ok, false, '用旧名字登不进去了');
      // 排除自己：只改大小写不该被自己拦下
      const other = await store.register({ name: 'bob', password: 'longenough1' });
      ok(other.ok, '第二个账号也建得出来');
      const caseOnly = await store.rename(other.user.id, 'BOB');
      eq(caseOnly.ok, true, '**只改大小写不算重名**（查重要排除自己）');
      eq(caseOnly.user.name, 'BOB', '大小写按用户写的存');
      const taken = await store.rename(other.user.id, '阿黎');
      eq(taken.code, 'name_taken', '换成别人的名字不行');

      // 改密码
      const pwd = await store.setPassword(made.user.id, { oldPassword: 'longenough1', newPassword: 'brand-new-pass9' });
      eq(pwd.ok, true, '改密码成功');
      eq(pwd.user.tokenVersion, 2, '**tokenVersion +1**（别处的旧令牌立刻失效）');
      const noOld = await store.setPassword(made.user.id, { oldPassword: 'wrong', newPassword: 'another-pass-1' });
      eq(noOld.code, 'bad_old_password', '原密码不对就不改（不能省这一步）');
      eq(noOld.user, undefined, '也没把 user 带出去');
      const same = await store.setPassword(made.user.id, { oldPassword: 'brand-new-pass9', newPassword: 'brand-new-pass9' });
      eq(same.code, 'same_password', '新密码和原密码一样不行');
      eq((await store.verify({ name: '阿黎', password: 'brand-new-pass9' })).ok, true, '新密码能登');

      // 名录不许带秘密
      const names = store.names();
      ok(names.length >= 2, '名录列得出来');
      const namesJson = JSON.stringify(names);
      not(/"password"|"hash"|"salt"/.test(namesJson), '名录里没有密码哈希那一套');
      not(/[a-f0-9]{32,}/.test(namesJson), '也没有任何长十六进制串（盐 / 哈希都长这样）');
      eq(names.some((n) => 'id' in n), false, '连 id 都不给（一份能列出 id 的名单就是一份靶子）');
      ok(names.every((n) => n.name && n.createdAt), '只有名字和时间这些不敏感的');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('恢复码找回密码：换一把新钥匙，旧的当场作废', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const store = Auth.createUserStore({ file: path.join(dir, 'users.json') });
    try {
      const made = await store.register({ name: 'ali', password: 'longenough1' });
      const first = made.recoveryCode;

      eq((await store.recover({ name: 'ali', code: 'AAAA-BBBB-CCCC', newPassword: 'new-password-1' })).ok, false,
        '恢复码不对 → 什么都不改');
      eq((await store.verify({ name: 'ali', password: 'longenough1' })).ok, true, '失败之后原密码还能用');

      const recovered = await store.recover({ name: 'ali', code: first, newPassword: 'new-password-1' });
      eq(recovered.ok, true, '用恢复码重置成功');
      eq(recovered.user.tokenVersion, 2, 'tokenVersion +1（忘了密码往往意味着有台设备不干净）');
      not(recovered.recoveryCode === first, '**换了一把新的钥匙**（旧的不换就是永久后门）');
      eq(recovered.user.recoveredAt ? true : false, true, '记了重置时间');
      eq((await store.verify({ name: 'ali', password: 'new-password-1' })).ok, true, '新密码能登');
      eq((await store.verify({ name: 'ali', password: 'longenough1' })).ok, false, '旧密码不能用了');

      const reuse = await store.recover({ name: 'ali', code: first, newPassword: 'third-password-1' });
      eq(reuse.ok, false, '**旧恢复码已经作废**（再用一次不行）');
      const again = await store.recover({ name: 'ali', code: recovered.recoveryCode, newPassword: 'third-password-1' });
      eq(again.ok, true, '新恢复码能用');
      const samePwd = await store.recover({ name: 'ali', code: again.recoveryCode, newPassword: 'third-password-1' });
      eq(samePwd.code, 'same_password', '新密码和原密码一样不行');
      eq((await store.recover({ name: 'nobody', code: first, newPassword: 'x-password-1' })).code, 'invalid',
        '账号不存在也是同一个错误');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('本机命令行的强制重置（凭证是「能读写 data/」这件事）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const store = Auth.createUserStore({ file: path.join(dir, 'users.json') });
    try {
      const made = await store.register({ name: 'ali', password: 'longenough1' });
      const forced = await store.forcePassword('ali', 'from-cli-pass1');
      eq(forced.ok, true, '强制重置成功');
      ok(forced.recoveryCode, '顺手发一把新钥匙');
      eq(forced.user.tokenVersion, 2, 'tokenVersion +1（旧登录全作废）');
      eq((await store.verify({ name: 'ali', password: 'from-cli-pass1' })).ok, true, '新密码能登');
      const noReissue = await store.forcePassword('ali', 'from-cli-pass2', { reissueRecovery: false });
      ok(!noReissue.recoveryCode, '可以要求不发新钥匙');
      eq((await store.forcePassword('nobody', 'x-password-1')).code, 'no_user', '没有这个账号就说没有');
      not(made.ok === false, '原来那个账号还在');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('账号文件坏了：**报错，绝不当作空**（最要紧的一条）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const file = path.join(dir, 'users.json');
    try {
      // 先建一个正常账号，再把文件写坏
      const store = Auth.createUserStore({ file });
      await store.register({ name: 'ali', password: 'longenough1' });
      await fsp.writeFile(file, '{ 这不是 JSON', 'utf8');

      const broken = Auth.createUserStore({ file });
      let err = null;
      try {
        await broken.init();
      } catch (e) {
        err = e;
      }
      ok(err, '**读坏了必须抛**');
      eq(err.code, 'users_file_broken', '带上一个能认出来的 code');
      has(err.message, '账号文件', '说清是账号文件的问题');

      // 结构不对（少了 users 数组）也算坏
      await fsp.writeFile(file, '{"version":1}', 'utf8');
      let err2 = null;
      try {
        await Auth.createUserStore({ file }).init();
      } catch (e) {
        err2 = e;
      }
      eq(err2 && err2.code, 'users_file_broken', '结构不对也当坏文件');

      // 不存在的文件 = 全新安装，那不是错
      const fresh = Auth.createUserStore({ file: path.join(dir, 'nope.json') });
      eq(await fresh.init(), 0, '文件不存在就是 0 个账号（不是错）');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('账号落盘：原子写 + 重启还在', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const file = path.join(dir, 'users.json');
    try {
      const store = Auth.createUserStore({ file });
      await store.register({ name: 'ali', password: 'longenough1' });
      const raw = await fsp.readFile(file, 'utf8');
      has(raw, '"users"', '文件里有 users 数组');
      has(raw, '"version": 1', '带版本号（将来好迁移）');
      not(raw.includes('longenough1'), '**文件里没有明文密码**');
      const leftovers = (await fsp.readdir(dir)).filter((n) => n.endsWith('.tmp'));
      eq(leftovers, [], '没有留下 .tmp（原子写的临时文件要清掉）');

      // 重启：新开一个 store 读同一个文件
      const again = Auth.createUserStore({ file });
      await again.init();
      eq(again.count(), 1, '重启之后账号还在');
      eq((await again.verify({ name: 'ali', password: 'longenough1' })).ok, true, '重启之后能登');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('签名密钥：环境变量优先，否则落盘一个（不进账号文件）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'vt-auth-'));
    const file = path.join(dir, 'auth-secret');
    try {
      const fromEnv = await Auth.loadSecret({ file, env: 'x'.repeat(40) });
      eq(fromEnv.length, 40, '够长的环境变量直接用');
      not(await fsp.stat(file).then(() => true).catch(() => false), '这时不该写文件');

      // 太短的不用（那等于没密钥）
      const generated = await Auth.loadSecret({ file, env: 'short' });
      ok(generated.length >= 64, '太短的忽略，自己生成一个够长的');
      eq((await fsp.readFile(file, 'utf8')).trim(), generated, '落到文件里了');

      const again = await Auth.loadSecret({ file, env: '' });
      eq(again, generated, '再来一次读到的是同一把（重启不会把大家踢下线）');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('主人（owner）：不登录是 local，怪值一律退回 local', async () => {
    eq(Auth.LOCAL_OWNER, 'local', '本地桶叫 local');
    eq(Auth.normalizeOwner(''), 'local', '空 → local');
    eq(Auth.normalizeOwner(null), 'local', 'null → local');
    eq(Auth.normalizeOwner('u_abc_123'), 'u_abc_123', '账号 id 原样留着');
    eq(Auth.normalizeOwner('../../etc/passwd'), 'local', '**带路径符号的一律退回 local**（它会被当文件名用）');
    eq(Auth.normalizeOwner('x'.repeat(60)), 'local', '太长的也退回');
    eq(Auth.normalizeOwner('  u_ok  '), 'u_ok', '首尾空白去掉');

    eq(Auth.ownsRecord({ owner: 'local' }, null), true, '没登录时能看 local 的');
    eq(Auth.ownsRecord({}, null), true, '老记录没有 owner 字段 → 当 local');
    eq(Auth.ownsRecord({ owner: 'u_1' }, null), false, '没登录时看不到账号的');
    eq(Auth.ownsRecord({ owner: 'u_1' }, { id: 'u_1' }), true, '登录了能看自己的');
    eq(Auth.ownsRecord({ owner: 'u_1' }, { id: 'u_2' }), false, '看不了别人的');
    eq(Auth.ownsRecord({ owner: 'local' }, { id: 'u_2' }), false, '登录了也看不到 local（那是没登录那一桶）');
  });

  await group('发给浏览器的账号信息：密码 / 盐 / tokenVersion 一个都不许出去', async () => {
    const user = {
      id: 'u_1',
      name: 'Ali',
      createdAt: '2026-01-01T00:00:00.000Z',
      tokenVersion: 3,
      password: { salt: 's', hash: 'h' },
      recovery: { salt: 's', hash: 'h' },
    };
    const pub = Rules.publicUser(user);
    eq(pub.id, 'u_1', 'id 给出去（前端要用）');
    eq(pub.name, 'Ali', '名字给出去');
    eq(pub.tokenVersion, undefined, '**tokenVersion 不给**');
    eq(pub.password, undefined, '**密码哈希不给**');
    eq(pub.recovery, undefined, '**恢复码哈希不给**');
    eq(Rules.publicUser(null), null, 'null 就回 null（不是抛）');
    eq(Rules.publicUser(undefined), null, 'undefined 也是 null');
    ok(pub.avatar && pub.avatar.kind === 'initial', '头像形状带上（没有就用首字母）');
  });

  await group('首字母头像：颜色按名字算，认不出来的头像回落成首字母', async () => {
    const view = Rules.avatarView({ name: 'ali' });
    eq(view.text, 'A', '拉丁字母转大写');
    ok(/^#[0-9a-f]{6}$/.test(view.color), `颜色从表里挑：${view.color}`);
    eq(Rules.avatarView({ name: 'ali' }).color, view.color, '同一个名字永远同一个颜色（不用存）');
    eq(Rules.avatarView({ name: '张工' }).text, '张', '中文照原样');
    eq(Rules.avatarView({}).text, '?', '没有名字就用问号');
    eq(Rules.avatarView({ name: 'x', avatar: { kind: 'image', dataUrl: 'data:image/png;base64,AAA' } }).text, 'X',
      '**不认识的头像形态（这个项目不做上传头像）回落成首字母**');
    eq(Rules.normalizeAvatar({ kind: 'initial', color: '#a8431f' }).color, '#a8431f', '表里的颜色认');
    eq(Rules.normalizeAvatar({ kind: 'initial', color: '#ff0000' }).color, null, '表外的颜色不收（头像是要写进页面的）');
  });

  await group('两份规则不许分叉（lib/auth-rules.js ↔ js/auth-rules.mjs）', async () => {
    // 这个项目把 lib/ 整个挡在浏览器外面（静态服务 403），而前端又要在提交前先拦一层，
    // 所以规则有两份拷贝。拷贝的代价是可能分叉，这条测试就是那个代价的对冲：
    // 同一张输入表，两边逐个函数比对输出 —— 有一个不一样就变红。
    const browser = await import('../js/auth-rules.mjs');

    const constants = ['USERNAME_MIN', 'USERNAME_MAX', 'PASSWORD_MIN', 'PASSWORD_MAX', 'RECOVERY_ALPHABET',
      'RECOVERY_GROUPS', 'RECOVERY_GROUP_LEN', 'LOCAL_OWNER'];
    for (const name of constants) {
      eq(browser[name], Rules[name], `常量 ${name} 两边一样`);
    }
    eq(browser.AVATAR_COLORS, Rules.AVATAR_COLORS, '**头像颜色表连顺序都一样**（不然同一个名字两边算出两个色）');

    const names = ['', 'a', 'ab', 'ali', 'Ali', '阿黎', '张 工', 'x'.repeat(21), '带.点', 'ali_1', 'ali-2', '张三丰'];
    for (const n of names) {
      eq(browser.validateName(n), Rules.validateName(n), `validateName(${JSON.stringify(n)})`);
      eq(browser.normalizeName(n), Rules.normalizeName(n), `normalizeName(${JSON.stringify(n)})`);
      eq(browser.nameKey(n), Rules.nameKey(n), `nameKey(${JSON.stringify(n)})`);
      eq(browser.initialChar(n), Rules.initialChar(n), `initialChar(${JSON.stringify(n)})`);
      eq(browser.avatarColorFor(n), Rules.avatarColorFor(n), `avatarColorFor(${JSON.stringify(n)})`);
    }

    const passwords = ['', '1', '1234567', '12345678', 'longenough1', 'x'.repeat(201), 'ali', 'Ali'];
    for (const p of passwords) {
      eq(browser.validatePassword(p, { name: 'ali' }), Rules.validatePassword(p, { name: 'ali' }), `validatePassword(${JSON.stringify(p)})`);
      eq(browser.passwordHint(p), Rules.passwordHint(p), `passwordHint(${JSON.stringify(p)})`);
    }
    for (const sample of ['12345678', 'abcdefgh', 'Abcdefgh1', 'Abcdefgh123!', '1234567890123']) {
      eq(browser.passwordHint(sample).level, Rules.passwordHint(sample).level, `强度档位（${sample}）`);
    }

    const codes = ['', 'abcd-efgh-jkmn', 'ABCD EFGH JKMN', 'abcdefghjkmn', 'ABCD-EFGH-JKM', 'ABCD-EFGH-JKM1',
      Auth.makeRecoveryCode(), Auth.makeRecoveryCode()];
    for (const c of codes) {
      eq(browser.normalizeRecoveryCode(c), Rules.normalizeRecoveryCode(c), `normalizeRecoveryCode(${JSON.stringify(c)})`);
      eq(browser.isRecoveryCode(c), Rules.isRecoveryCode(c), `isRecoveryCode(${JSON.stringify(c)})`);
      eq(browser.formatRecoveryCode(c), Rules.formatRecoveryCode(c), `formatRecoveryCode(${JSON.stringify(c)})`);
    }

    for (const o of ['', 'u_1', '../../x', 'local', 'x'.repeat(50), null, undefined, '  ok  ']) {
      eq(browser.normalizeOwner(o), Rules.normalizeOwner(o), `normalizeOwner(${JSON.stringify(o)})`);
    }

    const users = [
      null,
      { name: 'ali' },
      { name: '张工', avatar: { kind: 'initial', color: '#a8431f' } },
      { name: 'x', avatar: { kind: 'emoji', emoji: '🖋' } },
      { name: 'y', avatar: { kind: 'image', dataUrl: 'data:image/png;base64,AAA' } },
    ];
    for (const u of users) {
      eq(browser.avatarView(u), Rules.avatarView(u), `avatarView(${JSON.stringify(u)})`);
      eq(browser.normalizeAvatar(u && u.avatar), Rules.normalizeAvatar(u && u.avatar), `normalizeAvatar(${JSON.stringify(u && u.avatar)})`);
      eq(browser.publicUser(u), Rules.publicUser(u), `publicUser(${JSON.stringify(u)})`);
    }
  });

  report('auth');
})();
