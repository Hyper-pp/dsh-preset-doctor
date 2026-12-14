/**
 * dsh-preset-doctor 核心逻辑：扫描/修复会话绑定的 agent 预设。
 *
 * 会话存储布局（与 DSH 一致）：
 *   <DSH_HOME>/sessions/<工作区目录>/<会话目录>/session.v4.jsonl.zstd
 *
 * ⚠ 文件是「多帧 zstd」：网关每次追加都写入一个新帧，第一帧是元数据行，
 * 后续帧是聊天正文。node:zlib 的解压只读第一个帧、静默忽略其余帧——
 * 如果把整个文件按"单帧"重写，会把正文帧全部抹掉（v0.1.0 的事故）。
 * 因此本文件约定：
 *   - 读元数据 → 只解第一帧（安全）
 *   - 写回 → 用 parseFirstFrame() 定位第一帧边界，只替换第一帧字节，
 *     其余帧原样保留，写后逐字节校验尾部。
 */
import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

/** 会话数据文件的固定文件名。 */
export const SESSION_FILE = 'session.v4.jsonl.zstd';
/** 元数据行里 agentPreset 字段的取值。 */
const FIELD = /"agentPreset":"([^"]*)"/;
/** 官方默认预设，永远视为有效。 */
export const BUILTIN_VALID_PRESETS = ['standard'];

/**
 * 解析 zstd 流，返回第一个真实帧的边界与文本。
 * 返回 { head, end, text }：head=第一帧起始偏移（跳过前置 skippable 帧），
 * end=第一帧结束偏移，text=第一帧解压后的文本。非法数据抛错。
 */
export function parseFirstFrame(buf) {
    let p = 0;
    for (;;) {
        if (p + 4 > buf.length) throw new Error('数据里找不到 zstd 帧');
        const magic = buf.readUInt32LE(p);
        // skippable 帧：magic 0x184D2A50..0x184D2A5F，后跟 4 字节内容长度
        if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
            if (p + 8 > buf.length) throw new Error('skippable 帧头不完整');
            p += 8 + buf.readUInt32LE(p + 4);
            continue;
        }
        if (magic !== 0xfd2fb528) throw new Error(`偏移 ${p} 处不是 zstd 帧 magic`);
        // 帧头描述符（RFC 8878 §3.1.1.1.1）：
        //   bits 1-0 Dictionary_ID_flag | bit 2 Content_Checksum_flag | bit 3 reserved
        //   bit 4 unused | bit 5 Single_Segment_flag | bits 7-6 Frame_Content_Size_flag
        const fhd = buf[p + 4];
        const fcsFlag = (fhd >> 6) & 3;
        const singleSeg = (fhd >> 5) & 1;
        const contentChecksum = (fhd >> 2) & 1;
        const dictFlag = fhd & 3;
        const fcsSize = singleSeg ? [1, 2, 4, 8][fcsFlag] : [0, 2, 4, 8][fcsFlag];
        const dictSize = [0, 1, 2, 4][dictFlag];
        let pos = p + 5 + (singleSeg ? 0 : 1) + dictSize + fcsSize;
        // 块循环：3 字节块头，直到 last_block
        for (;;) {
            if (pos + 3 > buf.length) throw new Error('块头越界');
            const bh = buf.readUIntLE(pos, 3);
            const last = bh & 1;
            const type = (bh >> 1) & 3;
            const bsize = (bh >> 3) & 0x1fffff;
            pos += 3;
            if (type === 1) pos += 1; // RLE 块只有 1 字节内容
            else if (type === 0 || type === 2) pos += bsize;
            else throw new Error('遇到保留块类型');
            if (last) break;
        }
        if (contentChecksum) pos += 4;
        const text = zstdDecompressSync(buf.subarray(p, pos)).toString('utf8');
        return { head: p, end: pos, text };
    }
}

/** 兼容 @deepseek-ai/dsh-home-paths 的语义：显式配置 > $DSH_HOME > ~/.dsh。 */
export function resolveDshHome(configured, env = process.env) {
    const fromEnv = env.DSH_HOME;
    const selected = configured ?? (fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), '.dsh'));
    let p = selected;
    if (p === '~') p = homedir();
    else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(homedir(), p.slice(2));
    return resolve(p);
}

export function sessionsRootOf(home) {
    return join(home, 'sessions');
}

/** 已知有效预设 = 官方 standard + 用户在插件设置里补充的名字。 */
export function validPresets(extra) {
    const set = new Set(BUILTIN_VALID_PRESETS);
    for (const name of extra ?? []) {
        const trimmed = String(name ?? '').trim();
        if (trimmed !== '') set.add(trimmed);
    }
    return set;
}

/** 把 `<home>/sessions` 下所有会话数据文件收齐，返回绝对路径列表。 */
export async function collectSessionFiles(root) {
    const out = [];
    async function walk(dir, depth) {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
            if (error?.code === 'ENOENT') return; // 目录不存在：正常
            throw error; // 其它错误（权限等）不该被吞掉
        }
        for (const entry of entries) {
            const p = join(dir, entry.name);
            if (entry.isDirectory()) {
                if (depth <= 0) continue; // 布局固定为 会话目录/文件，两层足够
                await walk(p, depth - 1);
            } else if (entry.name === SESSION_FILE) {
                out.push(p);
            }
        }
    }
    await walk(root, 2);
    return out;
}

/** 从解压后的首行里取 agentPreset 的值；没有该字段返回 null。 */
export function extractPreset(headLine) {
    const m = FIELD.exec(headLine);
    return m === null ? null : m[1];
}

/**
 * 单个会话的扫描结果。
 * status: ok | no-field | unreadable
 * multiFrame: true 表示除元数据帧外还有正文帧（聊天内容）。
 */
export async function scanOne(file, root) {
    const rel = relative(root, file).split(sep).join('/');
    try {
        const raw = await readFile(file);
        let frame;
        try {
            frame = parseFirstFrame(raw);
        } catch (e) {
            return { rel, id: sessionIdOf(rel), status: 'unreadable', error: String(e.message) };
        }
        const head = frame.text.indexOf('\n') === -1 ? frame.text : frame.text.slice(0, frame.text.indexOf('\n'));
        const preset = extractPreset(head);
        const id = sessionIdOf(rel);
        const multiFrame = raw.length - frame.end > 0;
        if (preset === null) return { rel, id, status: 'no-field', multiFrame };
        return { rel, id, status: 'ok', preset, multiFrame };
    } catch (error) {
        return { rel, id: sessionIdOf(rel), status: 'unreadable', error: String(error?.message ?? error) };
    }
}

/** 从相对路径猜会话 id（父目录名）。 */
export function sessionIdOf(rel) {
    const parts = rel.split('/');
    return parts.length >= 2 ? parts[parts.length - 2] : rel;
}

/** 全量扫描：返回 { results, byPreset, unknown }。 */
export async function scanAll(root, known) {
    const files = await collectSessionFiles(root);
    const results = [];
    const byPreset = new Map();
    for (const file of files) {
        const r = await scanOne(file, root);
        results.push(r);
        // 让网关喘口气，别把事件循环堵死。
        await new Promise((resolveTick) => setImmediate(resolveTick));
        if (r.status === 'ok') byPreset.set(r.preset, (byPreset.get(r.preset) ?? 0) + 1);
    }
    const unknown = [...byPreset.keys()].filter((name) => !known.has(name));
    return { total: files.length, results, byPreset, unknown };
}

/**
 * 修复一个会话文件：把元数据帧里的 agentPreset 从 bad 改成 target。
 * 多帧安全：只有第一帧被重写，后续正文帧逐字节原样保留。
 * 返回 { status, ... }，status:
 *   fixed | unchanged | no-field | unreadable | backup-failed | locked | error
 */
export async function fixOne(file, root, target, backupDir, badPresets) {
    const rel = relative(root, file).split(sep).join('/');
    const id = sessionIdOf(rel);
    let raw;
    try {
        raw = await readFile(file);
    } catch (error) {
        return { rel, id, status: 'locked', error: String(error?.code ?? error) };
    }
    // 多帧感知：只拆第一帧（元数据），后续帧留在 rest 里原样保留
    let frame;
    try {
        frame = parseFirstFrame(raw);
    } catch (error) {
        return { rel, id, status: 'unreadable', error: String(error?.message ?? error) };
    }
    const nl = frame.text.indexOf('\n');
    const head = nl === -1 ? frame.text : frame.text.slice(0, nl);
    const preset = extractPreset(head);
    if (preset === null) return { rel, id, status: 'no-field' };
    if (!badPresets.has(preset) || preset === target) return { rel, id, status: 'unchanged', preset };
    // 1) 原样备份
    const backupPath = join(backupDir, rel);
    try {
        await mkdir(dirname(backupPath), { recursive: true });
        await copyFile(file, backupPath);
    } catch (error) {
        return { rel, id, status: 'backup-failed', error: String(error?.message ?? error) };
    }
    // 2) 只替换元数据行里的 agentPreset 字段
    const newHead = head.replace(`"agentPreset":"${preset}"`, `"agentPreset":"${target}"`);
    if (extractPreset(newHead) !== target) {
        return { rel, id, status: 'error', error: '替换后字段校验不一致，已放弃写回' };
    }
    const newFrameText = newHead + (nl === -1 ? '' : frame.text.slice(nl));
    // 3) 组装：帧1之前的字节 + 新帧1 + 原始后续帧（逐字节原样）
    const out = Buffer.concat([
        raw.subarray(0, frame.head),
        zstdCompressSync(Buffer.from(newFrameText, 'utf8')),
        raw.subarray(frame.end),
    ]);
    // 4) 原子替换
    const tmp = join(dirname(file), `.${randomUUID()}.tmp`);
    try {
        await writeFile(tmp, out);
        await rename(tmp, file);
    } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        return { rel, id, status: 'locked', error: String(error?.code ?? error) };
    }
    // 5) 写后校验：新文件第一帧字段正确，且尾部帧与原文件逐字节一致
    try {
        const back = await readFile(file);
        const bf = parseFirstFrame(back);
        const backHead = bf.text.indexOf('\n') === -1 ? bf.text : bf.text.slice(0, bf.text.indexOf('\n'));
        const tailOk =
            back.length - bf.end === raw.length - frame.end &&
            back.subarray(bf.end).equals(raw.subarray(frame.end));
        if (extractPreset(backHead) !== target || !tailOk) throw new Error('尾部帧不一致');
    } catch (error) {
        // 校验失败 → 用备份原样回滚
        await copyFile(backupPath, file).catch(() => {});
        return { rel, id, status: 'error', error: '校验失败已回滚: ' + String(error?.message ?? error) };
    }
    return { rel, id, status: 'fixed', from: preset, to: target, backupPath };
}

/**
 * 批量修复：只处理 agentPreset 落在 badPresets 里的会话。
 * 返回 { fixed, results }。
 */
export async function fixAll(root, target, backupDir, badPresets) {
    const files = await collectSessionFiles(root);
    const results = [];
    for (const file of files) {
        results.push(await fixOne(file, root, target, backupDir, badPresets));
        await new Promise((resolveTick) => setImmediate(resolveTick));
    }
    const fixed = results.filter((r) => r.status === 'fixed');
    return { fixed, results };
}

/** 备份目录：<DSH_HOME>/preset-doctor/backups/<时间戳>/。 */
export function backupDirFor(home, stamp) {
    return join(home, 'preset-doctor', 'backups', stamp);
}

/** 解析 fix 子命令参数：`fix [names...] [--to target]`。 */
export function parseFixArgs(input) {
    const words = String(input ?? '').trim().split(/\s+/).filter(Boolean);
    let to;
    const names = [];
    for (let i = 0; i < words.length; i++) {
        if (words[i] === '--to' && i + 1 < words.length) {
            to = words[i + 1];
            i++;
        } else {
            names.push(words[i]);
        }
    }
    return { names, to };
}
