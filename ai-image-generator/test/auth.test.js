'use strict';

/**
 * 账号体系的测试：规则（共用）、密码哈希、令牌、账号文件、限速、归属判断。
 *
 * 这些是**安全边界**上的东西，所以测法也尽量贴着边界走：
 *   · 密码比对要能挡住错密码，而且坏记录不能把登录接口 500 掉；
 *   · 令牌要能挡住改过的、过期的、换了密钥的；
 *   · 账号文件坏了必须报错，**绝不能**当成空表（那等于让所有人重新注册一遍）；
 *   · 归属判断（ownsThing / normalizeOwner）错一个字，跨账号就能看到别人的图。
 *
 * 运行：node test/auth.test.js
 */

const { eq, ok, not, has, throws, group, report } = require('./harness.js');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');

const Rules = require('../lib/auth-rules.js');
const Auth = require('../lib/users.js');

const tmp = (tag) => fsp.mkdtemp(path.join(os.tmpdir(), `lanshai-auth-${tag}-`));

(async function main() {
  console.log('名字与密码的规则（前后端共用）');

  await group('名字：允许中文 / 字母 / 数字 / 下划线 / 短横线，不许空格和符号', () => {
    eq(Rules.validateName('小飞').ok, true, '中文可以');
    eq(Rules.validateName('alice').ok, true, '字母可以');
    eq(Rules.validateName('小林_2026').ok, true, '下划线 + 数字可以');
    eq(Rules.validateName('a-b').ok, true, '短横线可以');

    const empty = Rules.validateName('   ');
    eq(empty.ok, false, '空名字不行');
    has(empty.error, '名字', '说清缺什么');

    eq(Rules.validateName('a').ok, false, '一个字太短');
    eq(Rules.validateName('x'.repeat(Rules.USERNAME_MAX + 1)).ok, false, '太长不行');
    eq(Rules.validateName('小 飞').ok, false, '名字里不能有空格');
    eq(Rules.validateName('小飞@').ok, false, '符号不行');
    eq(Rules.validateName(null).ok, false, 'null 也不炸');

    eq(Rules.validateName('  小飞  ').name, '小飞', '首尾空白被去掉');
    eq(Rules.nameKey('Alice'), Rules.nameKey('alice'), '判重名的键不分大小写');
  });

  await group('密码：只挡太短 / 太长 / 和名字一样', () => {
    eq(Rules.validatePassword('12345678').ok, true, '8 位就行（不逼着加符号）');
    eq(Rules.validatePassword('1234567').ok, false, '7 位不行');
    eq(Rules.validatePassword('').ok, false, '空密码不行');
    eq(Rules.validatePassword('x'.repeat(Rules.PASSWORD_MAX + 1)).ok, false, '太长不行');
    eq(Rules.validatePassword('alice', { name: 'Alice' }).ok, false, '密码不能和名字一样（也不分大小写）');
    // 名字太短时会被「至少 8 位」先挡掉，所以专门用一个够长的名字来测这条
    has(Rules.validatePassword('alicealice', { name: 'AliceAlice' }).error, '名字', '说清为什么');

    eq(Rules.passwordHint('12345678').level, 'weak', '纯数字提示弱');
    eq(Rules.passwordHint('1234567').text.includes('还差 1 位'), true, '短了说还差几位');
    eq(Rules.passwordHint('CorrectHorse9!').level, 'good', '长的多类字符算稳');
    eq(Rules.passwordHint('').level, 'empty', '空的是 empty');
  });

  await group('恢复码：12 位、去掉容易认错的字符、宽容地读', () => {
    eq(Rules.RECOVERY_ALPHABET.includes('I'), false, '没有 I');
    eq(Rules.RECOVERY_ALPHABET.includes('O'), false, '没有 O');
    eq(Rules.RECOVERY_ALPHABET.includes('0'), false, '没有 0');
    eq(Rules.RECOVERY_ALPHABET.includes('1'), false, '没有 1');

    const code = 'ABCD-EFGH-JKMN';
    eq(Rules.isRecoveryCode(code), true, '标准写法认');
    eq(Rules.isRecoveryCode('abcd efgh jkmn'), true, '小写 + 空格也认（人抄的时候就这样）');
    eq(Rules.isRecoveryCode('abcdefghjkmn'), true, '没短横线也认');
    eq(Rules.isRecoveryCode('ABCD-EFGH'), false, '短了不认');
    eq(Rules.isRecoveryCode('ABCD-EFGH-JKM1'), false, '含 1 不认');
    eq(Rules.formatRecoveryCode('abcdefghjkmn'), code, '整理成给人抄的样子');
  });

  await group('归属：认不出来的 owner 一律当成本机', () => {
    eq(Rules.normalizeOwner('u_abc123'), 'u_abc123', '正常 id 原样');
    eq(Rules.normalizeOwner(''), Rules.LOCAL_OWNER, '空 → local');
    eq(Rules.normalizeOwner(null), Rules.LOCAL_OWNER, 'null → local');
    eq(Rules.normalizeOwner('../../etc/passwd'), Rules.LOCAL_OWNER, '奇怪的字符 → local（它会进 JSON 和文件名）');
    eq(Rules.normalizeOwner('x'.repeat(60)), Rules.LOCAL_OWNER, '太长的 → local');

    eq(Rules.ownsThing({ owner: 'u_a' }, 'u_a'), true, '同一个主人');
    eq(Rules.ownsThing({ owner: 'u_a' }, 'u_b'), false, '不同主人');
    eq(Rules.ownsThing({}, 'u_a'), false, '没有 owner 的算本机，不是别人的');
    eq(Rules.ownsThing({}, Rules.LOCAL_OWNER), true, '没登录时看到的就是本机那些');
  });

  console.log('密码哈希');

  await group('scrypt 哈希：同密码不同盐、验得过、错密码验不过', () => {
    const a = Auth.hashPassword('correct horse battery');
    const b = Auth.hashPassword('correct horse battery');
    not(a.salt === b.salt, '每次的盐都不一样');
    not(a.hash === b.hash, '所以哈希也不一样（彩虹表没用）');
    not(JSON.stringify(a).includes('correct horse'), '记录里没有明文');
    eq(a.algorithm, 'scrypt', '算法记着');
    eq(a.N, Auth.SCRYPT.N, '参数跟着记录存（以后调高也能验老密码）');

    eq(Auth.verifyPassword('correct horse battery', a), true, '对的密码验得过');
    eq(Auth.verifyPassword('correct horse batterY', a), false, '差一个字符就不行');
    eq(Auth.verifyPassword('', a), false, '空密码不行');
  });

  await group('坏掉的密码记录只会「验不过」，不会抛异常', () => {
    [null, undefined, 0, '', {}, { salt: 1, hash: 2 }, { salt: 'x', hash: '' }, { salt: 'x', hash: 'zz' }].forEach(
      (bad) => {
        eq(Auth.verifyPassword('whatever', bad), false, `坏记录 ${JSON.stringify(bad)} → false（不是抛错）`);
      }
    );
  });

  console.log('令牌');

  await group('签名令牌：能验、改一个字节就废、过期就废', () => {
    const secret = 'unit-test-secret-'.padEnd(40, 'x');
    const now = 1_700_000_000_000;
    const token = Auth.signToken({ uid: 'u_1', tv: 1, iat: now, exp: now + 1000 }, secret);
    ok(token.includes('.'), '形如 载荷.签名');

    const payload = Auth.verifyToken(token, secret, { now });
    eq(payload && payload.uid, 'u_1', '载荷能读出来');

    const [body, sig] = token.split('.');
    const tampered = `${body}.${sig.slice(0, -2)}xx`;
    eq(Auth.verifyToken(tampered, secret, { now }), null, '签名被改 → null');
    eq(Auth.verifyToken(token, 'another-secret-'.padEnd(40, 'y'), { now }), null, '换了密钥 → null');
    eq(Auth.verifyToken(token, secret, { now: now + 2000 }), null, '过期了 → null');
    eq(Auth.verifyToken('', secret, { now }), null, '空令牌 → null');
    eq(Auth.verifyToken('nodot', secret, { now }), null, '没有点 → null');
    eq(Auth.verifyToken(token, '', { now }), null, '没密钥 → null');
  });

  await group('Cookie：HttpOnly + SameSite，本机 http 不加 Secure', () => {
    const cookie = Auth.sessionCookie('abc.def', { maxAgeSeconds: 100, secure: false });
    has(cookie, 'HttpOnly', '脚本读不到（XSS 偷不走）');
    has(cookie, 'SameSite=Lax', '跨站 POST 不带它');
    has(cookie, 'Max-Age=100', '记住我有时长');
    not(cookie.includes('Secure'), '本机 http 不能加 Secure（加了就永远发不出去）');
    has(Auth.sessionCookie('a.b', { secure: true }), 'Secure', 'https 下才加');

    const clear = Auth.clearSessionCookie();
    has(clear, 'Max-Age=0', '退出就是把它立刻作废');

    eq(Auth.readCookie('a=1; lanshai_session=xx.yy; b=2', Auth.TOKEN_COOKIE), 'xx.yy', '能从 Cookie 头里取出来');
    eq(Auth.readCookie('', Auth.TOKEN_COOKIE), '', '没有就是空串');
    eq(Auth.readCookie('lanshai_session=%E4%BD%A0', Auth.TOKEN_COOKIE), '你', '百分号编码会解开');
    eq(Auth.readCookie('lanshai_session=%E4', Auth.TOKEN_COOKIE), '', '解不开就当空（不炸）');
  });

  console.log('登录限速');

  await group('限速：失败才计数、成功清零、超过就等', () => {
    let clock = 0;
    const limiter = Auth.createRateLimiter({ max: 3, windowMs: 1000, now: () => clock });
    eq(limiter.check('k').allowed, true, '一开始能试');
    limiter.fail('k');
    limiter.fail('k');
    eq(limiter.check('k').allowed, true, '两次失败还能试');
    limiter.fail('k');
    const blocked = limiter.check('k');
    eq(blocked.allowed, false, '三次之后就挡住');
    ok(blocked.retryAfterMs > 0, '并给出要等多久');

    clock = 1500;
    eq(limiter.check('k').allowed, true, '窗口过了又放行');

    limiter.fail('k');
    limiter.succeed('k');
    eq(limiter.check('k').allowed, true, '成功一次就清零（正常用户不该被自己锁住）');
    eq(limiter.size(), 0, '没有残留的键');
  });

  console.log('账号文件');

  await group('注册 → 登录 → 改名（不，这里没有改名）→ 改密码', async () => {
    const dir = await tmp('store');
    const file = path.join(dir, 'users.json');
    try {
      const users = Auth.createUserStore({ file });
      eq(await users.init(), 0, '初始没有账号');

      const reg = await users.register({ name: '小飞', password: 'hunter2hunter2' });
      eq(reg.ok, true, '注册成功');
      eq(reg.user.name, '小飞', '名字存下来了');
      ok(reg.recoveryCode, '给了恢复码');
      ok(reg.user.password && reg.user.password.hash, '密码只存哈希');
      not(JSON.stringify(reg.user).includes('hunter2hunter2'), '记录里没有明文密码');

      const again = await users.register({ name: '小飞', password: 'another-password' });
      eq(again.ok, false, '重名注册被拒');
      eq(again.code, 'name_taken', '原因说清是重名');

      const upper = await users.register({ name: 'ALICE', password: 'another-password' });
      eq(upper.ok, true, '大小写不同的名字算另一个（Alice / alice 才判重）');
      const clash = await users.register({ name: 'alice', password: 'another-password' });
      eq(clash.ok, false, '但 alice 和 ALICE 是同一个（大小写不敏感判重）');

      const good = await users.verify({ name: '小飞', password: 'hunter2hunter2' });
      eq(good.ok, true, '对的名字 + 密码能登录');
      const bad = await users.verify({ name: '小飞', password: 'wrong-password' });
      eq(bad.ok, false, '错密码不行');
      eq(bad.code, 'invalid', '而且不告诉对方是名字错还是密码错');
      const nobody = await users.verify({ name: '不存在的人', password: 'whatever-123' });
      eq(nobody.code, 'invalid', '没有这个人也是同一个 invalid');

      const wrongOld = await users.setPassword(reg.user.id, {
        oldPassword: 'nope-nope',
        newPassword: 'brand-new-password',
      });
      eq(wrongOld.ok, false, '原密码不对就不改');
      const changed = await users.setPassword(reg.user.id, {
        oldPassword: 'hunter2hunter2',
        newPassword: 'brand-new-password',
      });
      eq(changed.ok, true, '原密码对了就能改');
      eq(changed.user.tokenVersion, 2, 'tokenVersion +1（别处的登录立刻失效）');
      eq((await users.verify({ name: '小飞', password: 'brand-new-password' })).ok, true, '新密码能登');
      eq((await users.verify({ name: '小飞', password: 'hunter2hunter2' })).ok, false, '旧密码不能登');

      const same = await users.setPassword(reg.user.id, {
        oldPassword: 'brand-new-password',
        newPassword: 'brand-new-password',
      });
      eq(same.ok, false, '新密码和原密码一样要拒');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('恢复码：能重置密码，且用过的码当场作废', async () => {
    const dir = await tmp('recover');
    const file = path.join(dir, 'users.json');
    try {
      const users = Auth.createUserStore({ file });
      const reg = await users.register({ name: '小飞', password: 'hunter2hunter2' });

      const wrong = await users.recover({ name: '小飞', code: 'AAAA-BBBB-CCCC', newPassword: 'new-password-1' });
      eq(wrong.ok, false, '恢复码不对就不改');
      eq(wrong.code, 'invalid', '而且不说是不是码错');

      const out = await users.recover({
        name: '小飞',
        code: reg.recoveryCode,
        newPassword: 'new-password-1',
      });
      eq(out.ok, true, '对的恢复码能重置');
      ok(out.recoveryCode && out.recoveryCode !== reg.recoveryCode, '换了一把新钥匙');
      eq(out.user.tokenVersion, 2, '重置等于把别处的登录全作废');
      eq((await users.verify({ name: '小飞', password: 'new-password-1' })).ok, true, '新密码能登');

      const reuse = await users.recover({
        name: '小飞',
        code: reg.recoveryCode,
        newPassword: 'new-password-2',
      });
      eq(reuse.ok, false, '旧的恢复码作废了（不然它就是永久后门）');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('账号文件坏了：报错，不当成空表', async () => {
    const dir = await tmp('broken');
    const file = path.join(dir, 'users.json');
    try {
      await fsp.writeFile(file, '{ 这不是 JSON', 'utf8');
      const users = Auth.createUserStore({ file });
      let error = null;
      try {
        await users.init();
      } catch (err) {
        error = err;
      }
      ok(error, '读坏了要抛错');
      eq(error && error.code, 'users_file_broken', '错误码说清是哪类坏');

      await fsp.writeFile(file, '{"users": "not-an-array"}', 'utf8');
      const users2 = Auth.createUserStore({ file });
      let error2 = null;
      try {
        await users2.init();
      } catch (err) {
        error2 = err;
      }
      ok(error2, '结构不对也要抛错（不能顺手当成空表）');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('重启之后账号还在；名录只给名字不给哈希', async () => {
    const dir = await tmp('persist');
    const file = path.join(dir, 'users.json');
    try {
      const users = Auth.createUserStore({ file });
      await users.register({ name: '小飞', password: 'hunter2hunter2' });
      await users.register({ name: '小林', password: 'hunter2hunter2' });

      const again = Auth.createUserStore({ file });
      eq(await again.init(), 2, '重启后还是两个账号');
      eq((await again.verify({ name: '小林', password: 'hunter2hunter2' })).ok, true, '还能登录');

      const names = again.names();
      eq(names.length, 2, '名录两条');
      const dumped = JSON.stringify(names);
      not(dumped.includes('hash'), '名录里没有哈希');
      not(dumped.includes('salt'), '也没有盐');
      not(dumped.includes('u_'), '连 id 都不给（只给本机命令行看）');
      eq(typeof names[0].hasRecovery, 'boolean', '只说有没有恢复码');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  await group('密钥：环境变量优先，否则落一个文件（权限收紧）', async () => {
    const dir = await tmp('secret');
    const file = path.join(dir, 'auth-secret');
    try {
      const fromEnv = await Auth.loadSecret({ file, env: 'e'.repeat(40) });
      eq(fromEnv, 'e'.repeat(40), '环境变量够长就用它');
      eq(await fsp.stat(file).catch(() => null), null, '而且不写文件');

      const generated = await Auth.loadSecret({ file, env: '' });
      eq(generated.length, 64, '生成的密钥是 32 字节的 hex');
      const again = await Auth.loadSecret({ file, env: '' });
      eq(again, generated, '第二次读文件里的同一个（不是每次重新生成）');

      const short = await Auth.loadSecret({ file, env: 'too-short' });
      eq(short, generated, '环境变量太短就当没设');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  report('auth');
})();
