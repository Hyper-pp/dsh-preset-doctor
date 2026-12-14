/**
 * 命令级冒烟测试：模拟 DSH 主机上下文加载插件，并对真实 ~/.dsh 做只读扫描。
 * 绝不执行 fix。可用 SMOKE_DSH_HOME 指定主目录；目录不存在时跳过真实扫描。
 * 运行：node test/_smoke.mjs
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as plugin from '../lib/index.js';

const realHome = process.env.SMOKE_DSH_HOME ?? join(homedir(), '.dsh');
const hasRealSessions = existsSync(join(realHome, 'sessions'));

assert.equal(plugin.name, 'dsh-preset-doctor');
assert.ok(plugin.Config, '应导出 Config 表单');

let registered = null;
const commands = {
    register(spec) {
        registered = spec;
        return () => {};
    },
};
const ctx = {
    inject(deps, cb) {
        assert.deepEqual(deps, ['commands']);
        cb({ commands, effect: (fn) => fn() });
    },
};
plugin.apply(ctx, { dshHome: realHome });
assert.equal(registered.name, 'preset-doctor');
assert.match(registered.description, /preset/);

const invocation = (rawInput) => ({ rawInput, signal: { aborted: false }, agent: { id: 'smoke' }, commandId: 'smoke' });

// 1) 帮助
const help = await registered.handler(invocation(''));
assert.equal(help.kind, 'success');
assert.match(help.text, /preset-doctor/);

// 2) 真实数据只读扫描（目录存在时才跑）
if (hasRealSessions) {
    const scan = await registered.handler(invocation('scan'));
    assert.equal(scan.kind, 'success');
    console.log('---- 真实扫描输出 ----');
    console.log(scan.text);
} else {
    console.log('（未找到真实会话目录，跳过只读扫描）');
}

// 3) 目标即待修预设的防呆
const guard = await registered.handler(invocation('fix liangshen --to liangshen'));
assert.equal(guard.kind, 'error');
assert.match(guard.text, /换个目标/);

// 4) unknown 命中校验（不写盘，仅解析参数路径）
const parsed = plugin.parseFixArgs('ops-ptc --to standard');
assert.deepEqual(parsed, { names: ['ops-ptc'], to: 'standard' });

console.log('✅ 命令级冒烟测试通过');
