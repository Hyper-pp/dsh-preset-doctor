/**
 * dsh-preset-doctor 自测：合成 zstd 会话文件，验证扫描与修复全链路。
 * 运行：node test/doctor.test.mjs（需 Node ≥ 22.15 / ≥ 23.8，原生 zstd）
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import {
    collectSessionFiles,
    fixAll,
    fixOne,
    parseFirstFrame,
    parseFixArgs,
    resolveDshHome,
    scanAll,
    scanOne,
    sessionIdOf,
    validPresets,
    SESSION_FILE,
} from '../lib/doctor.js';

const EVENT_LINE = '{"type":"event","seq":0,"text":"你好世界 hello 🌏"}';

async function makeSession(home, ws, id, preset, extraLines = 3) {
    const dir = join(home, 'sessions', ws, id);
    await mkdir(dir, { recursive: true });
    const head =
        preset === null
            ? `{"type":"session","version":4,"id":"${id}","cwd":"C:\\\\ws"}`
            : `{"type":"session","version":4,"id":"${id}","agentPreset":"${preset}"}`;
    const lines = [head];
    for (let i = 0; i < extraLines; i++) {
        lines.push(i === 0 ? EVENT_LINE : `{"type":"event","seq":${i}}`);
    }
    await writeFile(join(dir, SESSION_FILE), zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')));
    return join(dir, SESSION_FILE);
}

async function headOf(path) {
    const text = zstdDecompressSync(await readFile(path)).toString('utf8');
    const nl = text.indexOf('\n');
    return nl === -1 ? text : text.slice(0, nl);
}

let home = await mkdtemp(join(tmpdir(), 'preset-doctor-test-'));
try {
    // ---------- 造数据 ----------
    await makeSession(home, 'ws-a', 'session-1', 'ops-ptc');
    await makeSession(home, 'ws-a', 'session-2', 'standard');
    await makeSession(home, 'ws-b', 'session-3', 'liangshen');
    await makeSession(home, 'ws-b', 'session-4', null);
    await makeSession(home, 'ws-a', 'session-5', 'ops-ptc', 100);

    // ---------- resolveDshHome ----------
    assert.match(resolveDshHome(undefined, {}), /[\\/]\.dsh$/);
    assert.match(resolveDshHome(undefined, { DSH_HOME: 'C:/x' }), /^C:[\\\/]x$/);
    assert.equal(resolveDshHome('~/dh', {}), join((await import('node:os')).homedir(), 'dh'));

    // ---------- collect / scan ----------
    const files = await collectSessionFiles(join(home, 'sessions'));
    assert.equal(files.length, 5, '应找到 5 个会话文件');
    assert.equal(sessionIdOf('ws-a/session-1/' + SESSION_FILE), 'session-1');

    const known = validPresets(['liangshen']);
    assert.deepEqual([...known].sort(), ['liangshen', 'standard']);

    const report = await scanAll(join(home, 'sessions'), known);
    assert.equal(report.total, 5);
    assert.equal(report.byPreset.get('ops-ptc'), 2);
    assert.equal(report.byPreset.get('standard'), 1);
    assert.equal(report.byPreset.get('liangshen'), 1);
    assert.deepEqual(report.unknown.sort(), ['ops-ptc']);

    // ---------- fix：指定预设 ----------
    const backupDir = join(home, 'backups', 't1');
    const out1 = await fixAll(join(home, 'sessions'), 'standard', backupDir, new Set(['ops-ptc']));
    assert.equal(out1.fixed.length, 2, '应修复 2 个');
    for (const r of out1.fixed) {
        assert.equal(r.from, 'ops-ptc');
        assert.equal(r.to, 'standard');
        // 备份应保留原始值
        const bakHead = await headOf(join(backupDir, r.rel));
        assert.match(bakHead, /"agentPreset":"ops-ptc"/, '备份应是原始内容');
        // 修复后的文件：首行已改，事件行原样
        const text = zstdDecompressSync(await readFile(join(home, 'sessions', r.rel))).toString('utf8');
        const lines = text.split('\n');
        assert.match(lines[0], /"agentPreset":"standard"/);
        assert.equal(lines[1], EVENT_LINE, '事件行必须原样');
    }

    // ---------- fix 后再扫 ----------
    const report2 = await scanAll(join(home, 'sessions'), known);
    assert.equal(report2.byPreset.get('ops-ptc'), undefined);
    assert.equal(report2.byPreset.get('standard'), 3);
    assert.deepEqual(report2.unknown.sort(), []);

    // ---------- fix：幂等 ----------
    const out2 = await fixAll(join(home, 'sessions'), 'standard', backupDir, new Set(['ops-ptc']));
    assert.equal(out2.fixed.length, 0, '再修一次应无事可做');

    // ---------- fixOne：no-field / 不在名单 → 跳过 ----------
    const all = await collectSessionFiles(join(home, 'sessions'));
    const noField = all.find((p) => p.includes('session-4'));
    const r1 = await fixOne(noField, join(home, 'sessions'), 'standard', backupDir, new Set(['ops-ptc']));
    assert.equal(r1.status, 'no-field');
    const liang = all.find((p) => p.includes('session-3'));
    const r2 = await fixOne(liang, join(home, 'sessions'), 'standard', backupDir, new Set(['ops-ptc']));
    assert.equal(r2.status, 'unchanged');

    // ---------- fix：liangshen → cordis（自定义目标） ----------
    const out3 = await fixAll(join(home, 'sessions'), 'cordis', join(home, 'backups', 't2'), new Set(['liangshen']));
    assert.equal(out3.fixed.length, 1);
    assert.equal(out3.fixed[0].to, 'cordis');
    assert.match(await headOf(join(home, 'sessions', out3.fixed[0].rel)), /"agentPreset":"cordis"/);

    // ---------- parseFixArgs ----------
    assert.deepEqual(parseFixArgs(''), { names: [], to: undefined });
    assert.deepEqual(parseFixArgs('ops-ptc'), { names: ['ops-ptc'], to: undefined });
    assert.deepEqual(parseFixArgs('ops-ptc liangshen --to cordis'), { names: ['ops-ptc', 'liangshen'], to: 'cordis' });
    assert.deepEqual(parseFixArgs('--to standard'), { names: [], to: 'standard' });

    // ---------- 多帧安全（v0.1.1 回归测试） ----------
    // 造一个"元数据帧 + 两个正文帧"的会话文件
    const mfDir = join(home, 'sessions', 'ws-mf', 'session-mf');
    await mkdir(mfDir, { recursive: true });
    const mfPath = join(mfDir, SESSION_FILE);
    const f1 = zstdCompressSync(Buffer.from('{"type":"session","version":4,"id":"session-mf","agentPreset":"ops-ptc"}\n', 'utf8'));
    const f2 = zstdCompressSync(Buffer.from('{"type":"event","text":"第一段正文 🌏"}\n', 'utf8'));
    const f3 = zstdCompressSync(Buffer.from('{"type":"event","text":"第二段正文"}\n', 'utf8'));
    await writeFile(mfPath, Buffer.concat([f1, f2, f3]));

    // 解析：第一帧是元数据，且检测到多帧
    const raw0 = await readFile(mfPath);
    const pf = parseFirstFrame(raw0);
    assert.match(pf.text, /"agentPreset":"ops-ptc"/);
    assert.ok(raw0.length - pf.end > 0, '应检测到正文帧');

    const sc = await scanOne(mfPath, join(home, 'sessions'));
    assert.equal(sc.status, 'ok');
    assert.equal(sc.multiFrame, true);

    // 修复后：尾部帧必须逐字节保留
    const bakMf = join(home, 'backups', 'mf');
    const rMf = await fixOne(mfPath, join(home, 'sessions'), 'standard', bakMf, new Set(['ops-ptc']));
    assert.equal(rMf.status, 'fixed');
    const after = await readFile(mfPath);
    const pf2 = parseFirstFrame(after);
    assert.match(pf2.text, /"agentPreset":"standard"/);
    assert.ok(after.subarray(pf2.end).equals(Buffer.concat([f2, f3])), '正文帧必须逐字节一致');

    // 备份仍是原始多帧原样
    const bakBytes = await readFile(join(bakMf, 'ws-mf', 'session-mf', SESSION_FILE));
    assert.deepEqual(bakBytes.subarray(bakBytes.length - f2.length - f3.length), Buffer.concat([f2, f3]));

    console.log('✅ doctor.js 全部断言通过（含多帧安全回归）');
} finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
}
