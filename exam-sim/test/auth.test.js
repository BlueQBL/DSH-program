'use strict';

/**
 * 账号与权限测试（test/auth.test.js）
 *
 * 三块：
 *   1. lib/auth-rules.js —— 纯规则（名字/密码/谁能看谁能改），前后端共用同一份
 *   2. lib/auth.js 的密码与令牌 —— 认证路径上"失败"和"异常"必须走同一出口
 *   3. 账号文件 —— 坏文件绝不能被当成空（那等于清空所有人的账号）
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const h = require('./harness.js');
const Rules = require('../lib/auth-rules.js');
const Auth = require('../lib/auth.js');

const { eq, ok, not, has, section, done } = h;
const ROOT = path.join(__dirname, '..', 'data-authtest');

const USER_A = { id: 'u_a' };
const mine = { id: 'bk1', owner: 'u_a' };
const publicBank = { id: 'bk2', owner: '' };
const otherBank = { id: 'bk3', owner: 'u_b' };

async function main() {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});

  section('规则：名字与密码');
  const nameOk = Rules.validateUsername('张三');
  eq(nameOk.ok, true, '两个汉字的名字可以');
  eq(nameOk.name, '张三', '名字原样返回');
  eq(Rules.validateUsername('  张三  ').name, '张三', '首尾空白被去掉');
  eq(Rules.validateUsername('a').ok, false, '太短的名字不行');
  eq(Rules.validateUsername('x'.repeat(21)).ok, false, '太长的名字不行');
  eq(Rules.validateUsername('a b').ok, false, '带空格的名字不行');
  eq(Rules.validateUsername('张三@').ok, false, '带符号的名字不行');
  eq(Rules.validateUsername('dev_01').ok, true, '下划线可以');
  eq(Rules.validateUsername('dev-01').ok, true, '短横线可以');
  eq(Rules.validateUsername('').ok, false, '空名字不行');
  has(Rules.validateUsername('a').message, '至少', '太短时提示说清怎么办');

  eq(Rules.validatePassword('12345678').ok, true, '8 位密码可以');
  eq(Rules.validatePassword('1234567').ok, false, '7 位不行');
  eq(Rules.validatePassword('        ').ok, false, '全是空格不行');
  eq(Rules.validatePassword('x'.repeat(201)).ok, false, '超长不行');
  has(Rules.validatePassword('1').message, '至少 8 位', '密码太短时提示说清怎么办');

  section('规则：谁能看、谁能改');
  eq(Rules.canViewBank(null, mine), true, '游客能看别人的题库（需求就是"不登录能看全部"）');
  eq(Rules.canViewBank(null, publicBank), true, '游客能看无主题库');
  eq(Rules.canViewBank(USER_A, mine), true, '登录用户能看自己的');
  eq(Rules.canViewBank(USER_A, publicBank), true, '登录用户能看无主题库');
  eq(Rules.canViewBank(USER_A, otherBank), false, '登录用户看不到别人的（这就是登录的意义）');
  eq(Rules.canViewBank(USER_A, null), false, '题库不存在时不可见');

  eq(Rules.canWriteBank(null, otherBank), false, '游客不能改别人的题库');
  eq(Rules.canWriteBank(null, publicBank), true, '游客能改无主题库（装登录之前的老用法）');
  eq(Rules.canWriteBank(USER_A, mine), true, '能改自己的');
  eq(Rules.canWriteBank(USER_A, publicBank), true, '也能改无主题库');
  eq(Rules.canWriteBank(USER_A, otherBank), false, '不能改别人的');

  eq(Rules.canClaimBank(USER_A, publicBank), true, '登录用户可以认领无主题库');
  eq(Rules.canClaimBank(null, publicBank), false, '游客不能认领');
  eq(Rules.canClaimBank(USER_A, mine), false, '自己的题库不用认领');
  eq(Rules.canClaimBank(USER_A, otherBank), false, '别人的题库不能认领');

  const all = [mine, publicBank, otherBank];
  eq(Rules.visibleBanks(null, all).map((b) => b.id), ['bk1', 'bk2', 'bk3'], '游客看到全部 3 个');
  eq(Rules.visibleBanks(USER_A, all).map((b) => b.id), ['bk1', 'bk2'], '登录用户看到 2 个（别人的不出现）');
  eq(Rules.visibleBanks(USER_A, []).length, 0, '空列表不会炸');
  eq(Rules.visibleBanks(USER_A, null).length, 0, 'null 也不会炸');

  eq(Rules.describeScope(null).mode, 'guest', '游客模式标注');
  eq(Rules.describeScope(USER_A).mode, 'user', '登录模式标注');
  has(Rules.describeScope(null).label, '全部', '游客的说明里写了"能看到全部"');

  section('密码：scrypt 加盐');
  const recordA = Auth.hashPassword('correct horse battery');
  const recordB = Auth.hashPassword('correct horse battery');
  eq(recordA.algorithm, 'scrypt', '记录里写明算法');
  not(recordA.salt === recordB.salt, '同一个密码两次的盐不一样');
  not(recordA.hash === recordB.hash, '哈希也不一样（盐不同）');
  not(JSON.stringify(recordA).includes('correct horse'), '记录里没有明文密码');
  eq(Auth.verifyPassword('correct horse battery', recordA), true, '正确密码验证通过');
  eq(Auth.verifyPassword('wrong password', recordA), false, '错误密码验证失败');
  eq(Auth.verifyPassword('correct horse battery', null), false, '记录为 null 时返回 false 而不是抛错');
  eq(Auth.verifyPassword('x', { salt: '', hash: '' }), false, '空记录返回 false');
  eq(Auth.verifyPassword('x', { salt: 'abc', hash: 'nothex' }), false, '坏哈希返回 false');
  eq(Auth.verifyPassword('x', 'nonsense'), false, '记录不是对象也返回 false');

  section('令牌：自己签，自己验');
  const secret = 'test-secret-0123456789abcdef0123456789';
  const payload = { uid: 'u_a', tv: 1 };
  const now = 1_700_000_000_000;
  const token = Auth.signToken({ ...payload, iat: now, exp: now + 60_000 }, secret);
  eq(typeof token, 'string', '令牌是字符串');
  eq(token.split('.').length, 2, '令牌是「载荷.签名」两段');
  eq(Auth.verifyToken(token, secret, { now }), { uid: 'u_a', tv: 1, iat: now, exp: now + 60_000 }, '能验回来');
  eq(Auth.verifyToken(token, 'another-secret-0123456789abcdef0123456', { now }), null, '换密钥就验不过');
  eq(Auth.verifyToken(token, secret, { now: now + 60_001 }), null, '过期就验不过');
  eq(Auth.verifyToken(`${token}x`, secret, { now }), null, '签名被改就验不过');
  eq(Auth.verifyToken(token, '', { now }), null, '没有密钥返回 null');
  eq(Auth.verifyToken('', secret, { now }), null, '空令牌返回 null');
  eq(Auth.verifyToken('nodelimiter', secret, { now }), null, '形状不对返回 null');
  eq(Auth.verifyToken(`${Buffer.from('{"uid":"x"}').toString('base64url')}.fakesig`, secret, { now }), null, '伪造签名返回 null');
  const noUid = Auth.signToken({ tv: 1, iat: now, exp: now + 1000 }, secret);
  eq(Auth.verifyToken(noUid, secret, { now }), null, '载荷里没有 uid 返回 null');

  const issued = Auth.issueToken({ id: 'u_a', tokenVersion: 3 }, secret, { now });
  const back = Auth.verifyToken(issued.token, secret, { now: now + 1 });
  eq(back.tv, 3, '令牌里带着令牌版本');
  eq(back.uid, 'u_a', '令牌里带着用户 id');
  ok(issued.expiresAt > now, '还返回了过期时间');

  section('登录限速');
  let clock = 1_700_000_000_000;
  const limiter = Auth.createRateLimiter({ max: 3, windowMs: 60_000, now: () => clock });
  eq(limiter.check('ip|login|a').allowed, true, '一开始允许');
  limiter.fail('ip|login|a');
  limiter.fail('ip|login|a');
  eq(limiter.check('ip|login|a').allowed, true, '错两次还允许（上限 3）');
  limiter.fail('ip|login|a');
  const blocked = limiter.check('ip|login|a');
  eq(blocked.allowed, false, '错到上限就不许了');
  ok(blocked.retryAfterMs > 0, '并且告诉还要等多久');
  eq(limiter.check('ip|login|b').allowed, true, '换个名字不受影响（不搞"锁账号"那一套）');
  clock += 61_000;
  eq(limiter.check('ip|login|a').allowed, true, '窗口滑过去之后又允许');
  limiter.fail('ip|login|a');
  limiter.reset('ip|login|a');
  eq(limiter.check('ip|login|a').allowed, true, 'reset 能清掉计数');

  section('账号文件：读写与坏文件保护');
  const store = Auth.createUserStore({ file: path.join(ROOT, 'users.json') });
  eq(await store.count(), 0, '一开始没有账号');

  const created = await store.register({ name: '张三', password: 'zhangsan123' });
  ok(created.user && created.user.id.startsWith('u_'), '注册成功并拿到 id');
  not(JSON.stringify(created.user).includes('password'), '返回给前端的用户信息里没有密码字段');
  eq(await store.count(), 1, '账号数变成 1');

  const dup = await store.register({ name: '张三', password: 'another123' });
  has(dup.error, '已经有人用了', '同名不能重复注册');
  const dupCase = await store.register({ name: '张三 ', password: 'another123' });
  ok(dupCase.error, '首尾空白也算同名（nameKey 归一化）');
  const badName = await store.register({ name: 'a', password: 'abcd1234' });
  has(badName.error, '至少', '名字太短被规则挡住');
  const badPass = await store.register({ name: '李四', password: '123' });
  has(badPass.error, '至少 8 位', '密码太短被规则挡住（后端也拦，不只靠前端）');

  const authed = await store.authenticate('张三', 'zhangsan123');
  ok(authed && authed.id === created.user.id, '正确的名字密码能登进去');
  eq(await store.authenticate('张三', 'wrong'), null, '密码错返回 null');
  eq(await store.authenticate('不存在', 'whatever'), null, '没这个账号也返回 null（不区分原因）');

  const bumped = await store.setPassword(created.user.id, 'newpassword123');
  eq(bumped.user.tokenVersion, 2, '改密码会把令牌版本 +1（旧令牌立刻作废）');
  eq(await store.authenticate('张三', 'zhangsan123'), null, '老密码登不进去了');
  ok(await store.authenticate('张三', 'newpassword123'), '新密码可以登');

  const rawFile = JSON.parse(await fsp.readFile(path.join(ROOT, 'users.json'), 'utf8'));
  not(JSON.stringify(rawFile).includes('newpassword123'), '落盘的文件里没有明文密码');
  ok(rawFile.users[0].password.hash.length >= 64, '存的是 scrypt 哈希');
  const leftovers = (await fsp.readdir(ROOT)).filter((name) => name.endsWith('.tmp'));
  eq(leftovers.length, 0, '原子写不留临时文件');

  // 坏文件：绝不能当成空
  await fsp.writeFile(path.join(ROOT, 'bad.json'), '{ 这不是 JSON', 'utf8');
  const brokenStore = Auth.createUserStore({ file: path.join(ROOT, 'bad.json') });
  let brokenMessage = '';
  try {
    await brokenStore.count();
  } catch (err) {
    brokenMessage = err.message;
  }
  has(brokenMessage, 'JSON', '坏文件报错，而不是静默当成空');
  const wrongShape = path.join(ROOT, 'wrong-shape.json');
  await fsp.writeFile(wrongShape, JSON.stringify({ nope: true }), 'utf8');
  let shapeMessage = '';
  try {
    await Auth.createUserStore({ file: wrongShape }).count();
  } catch (err) {
    shapeMessage = err.message;
  }
  has(shapeMessage, 'users', '结构不对也报错');

  section('签名密钥');
  const secretFile = path.join(ROOT, 'auth-secret');
  const first = await Auth.loadSecret(secretFile);
  ok(first.length >= 32, '密钥够长');
  const second = await Auth.loadSecret(secretFile);
  eq(second, first, '第二次读到的还是同一个（不会每次重启把所有会话踢掉）');
  ok(fs.existsSync(secretFile), '密钥落在单独的文件里');

  section('Cookie 属性');
  const cookie = Auth.sessionCookie('abc.def', { maxAgeSeconds: 3600 });
  has(cookie, 'HttpOnly', 'Cookie 是 HttpOnly（XSS 偷不走）');
  has(cookie, 'SameSite=Lax', 'SameSite=Lax（防跨站表单提交）');
  has(cookie, 'Max-Age=3600', '记住我时带 Max-Age');
  not(cookie.includes('Secure'), '本机 http 下不加 Secure（加了就永远发不出去）');
  eq(Auth.readCookie(`${Auth.TOKEN_COOKIE}=abc.def; other=1`, Auth.TOKEN_COOKIE), 'abc.def', '能从 Cookie 头里取回令牌');
  eq(Auth.readCookie('nothing=1', Auth.TOKEN_COOKIE), '', '取不到返回空串');
  has(Auth.clearSessionCookie(), 'Max-Age=0', '退出登录用立刻过期的空值覆盖');

  done('auth');
}

main()
  .catch((err) => {
    console.error('测试崩了：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => {});
  });
