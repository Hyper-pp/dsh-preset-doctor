/**
 * 解析器实弹验证（可选集成测试）：
 * 对真实备份语料逐个验证 parseFirstFrame 的分帧边界与 python-zstandard 一致。
 * 设置环境变量 PRESET_DOCTOR_CORPUS 指向备份语料根目录后运行本文件；
 * 未设置或目录不存在则跳过。
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFirstFrame } from '../lib/doctor.js';

const BAK = process.env.PRESET_DOCTOR_CORPUS ?? '';
if (!BAK) {
    console.log('（未设置 PRESET_DOCTOR_CORPUS，跳过实弹语料验证）');
    process.exit(0);
}
try { if (!(await stat(BAK)).isDirectory()) process.exit(0); } catch { process.exit(0); }

const here = dirname(fileURLToPath(import.meta.url));
const pyBench = join(here, 'pybench.py');

// Python 基准：每个文件的帧1长度与尾部长度
const pyOut = execSync(`python "${pyBench}" "${BAK}"`, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
});
const py = new Map();
for (const line of pyOut.trim().split('\n')) {
    const [p, t1, rest] = line.split('|');
    py.set(p, { t1: Number(t1), rest: Number(rest) });
}

let ok = 0, bad = 0;
for (const [p, expect] of py) {
    const data = await readFile(p);
    try {
        const f = parseFirstFrame(data);
        const headTextBytes = Buffer.byteLength(f.text, 'utf8');
        if (headTextBytes === expect.t1 && data.length - f.end === expect.rest) {
            ok++;
        } else {
            bad++;
            console.log(`✗ ${p}: JS 帧1=${headTextBytes}/尾=${data.length - f.end}  Python 帧1=${expect.t1}/尾=${expect.rest}`);
        }
    } catch (e) {
        bad++;
        console.log(`✗ ${p}: 解析异常 ${e.message}`);
    }
}
console.log(`\n实弹验证: 一致 ${ok} / ${py.size}，异常 ${bad}`);
if (bad > 0) process.exit(1);
