'use strict';

/**
 * 一个极小的测试工具：不引框架，`node test/xxx.test.js` 就能看结果。
 * 断言失败不抛异常（抛了后面的检查就全跳过了），先记下来，最后一起报。
 */

let pass = 0;
const failures = [];

function fmt(value) {
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function eq(actual, expected, label) {
  const a = fmt(actual);
  const b = fmt(expected);
  if (a === b) {
    pass += 1;
    return true;
  }
  failures.push(`${label}\n    期望 ${b}\n    实际 ${a}`);
  return false;
}

function ok(value, label) {
  return eq(Boolean(value), true, label);
}

function not(value, label) {
  return eq(Boolean(value), false, label);
}

/** 字符串包含（大小写不敏感） */
function has(text, part, label) {
  return ok(String(text == null ? '' : text).toLowerCase().includes(String(part).toLowerCase()), label);
}

function throws(fn, part, label) {
  try {
    fn();
  } catch (err) {
    if (part) return has(err.message, part, label);
    return ok(true, label);
  }
  return ok(false, `${label}（本应抛错却没抛）`);
}

function section(title) {
  console.log(`\n── ${title}`);
}

function done(name) {
  const total = pass + failures.length;
  if (failures.length) {
    console.log(`\n✗ ${name}：${failures.length}/${total} 项未通过\n`);
    for (const item of failures) console.log('  • ' + item.replace(/\n/g, '\n    '));
    process.exitCode = 1;
    return;
  }
  console.log(`\n✓ ${name}：${pass} 项全部通过`);
}

module.exports = { eq, ok, not, has, throws, section, done, get pass() { return pass; }, get failures() { return failures; } };
