/**
 * dsh-preset-doctor — 会话预设医生。
 *
 * 插件被停用/升级后它注册的 agent 预设会从网关消失，绑定该预设的旧会话
 * 恢复时报 agent-preset/not-found: Unknown agent preset。本插件提供一条
 * 命令：扫描全部会话的预设绑定，把失效预设一键改回有效预设（默认
 * standard），改前自动备份、改后自动校验，聊天内容零改动。
 *
 * 用法（聊天输入框）：
 *   /preset-doctor              扫描并汇报所有会话的预设分布
 *   /preset-doctor fix          把所有「未知/失效」预设的会话改回 standard
 *   /preset-doctor fix ops-ptc  只改指定预设
 *   /preset-doctor fix ops-ptc --to cordis   改成指定目标预设
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import {
    backupDirFor,
    fixAll,
    parseFixArgs,
    resolveDshHome,
    scanAll,
    sessionIdOf,
    validPresets,
} from './doctor.js';

export { parseFixArgs } from './doctor.js';

export const name = 'dsh-preset-doctor';

/**
 * 设置页表单。跟 dsh-market 一样：可编辑字段不给默认值，
 * 「未配置」与「配置了」保持可区分。
 */
export const Config = z.object({
    /** 除 standard 外同样视为有效的预设名，逗号或空格分隔，如 liangshen, cordis。 */
    extraValidPresets: z.string().loose(),
    /** 修复目标预设名，默认 standard。 */
    repairTarget: z.string().loose(),
    /** DSH 主目录，默认 ~/.dsh（或 $DSH_HOME）。一般不用改。 */
    dshHome: z.string().loose(),
}).loose();

const HELP = [
    '🩺 dsh-preset-doctor — 会话预设医生',
    '',
    '插件停用后它注册的预设会消失，绑定的旧会话就打不开（agent-preset/not-found）。本命令直接修会话文件：',
    '',
    '· /preset-doctor → 扫描并汇报所有会话的预设分布',
    '· /preset-doctor fix → 把失效预设的会话改回 standard（自动备份+校验）',
    '· /preset-doctor fix <预设名> → 只修指定预设，如 fix ops-ptc',
    '· /preset-doctor fix <预设名> --to <目标> → 修成指定目标',
    '',
    '设置页可补充「同样有效」的预设名（如你还装着别的模式插件）。修完请完全重启 DSH 再验证。 / Scan & repair the agentPreset binding of existing sessions.',
].join('\n');

function listOf(config, key) {
    const raw = config?.[key];
    if (typeof raw !== 'string') return [];
    return raw.split(/[,\s，、]+/).map((s) => s.trim()).filter((s) => s !== '');
}

function lineOf(invocation) {
    return String(invocation?.rawInput ?? '').trim();
}

function renderScan(report, known, target) {
    const lines = [`🩺 扫描完成：共 ${report.total} 个会话`, '', '预设分布：'];
    const rows = [...report.byPreset.entries()].sort((a, b) => b[1] - a[1]);
    if (rows.length === 0) lines.push('  （没有读到任何会话，检查设置页的 DSH 主目录）');
    for (const [name, count] of rows) {
        const mark = known.has(name) ? '' : '  ⚠ 未知（若对应插件已停用，这些会话将打不开）';
        lines.push(`  ${name}  ${count}${mark}`);
    }
    const badCount = rows.filter(([n]) => !known.has(n)).reduce((s, [, c]) => s + c, 0);
    lines.push('');
    if (badCount === 0) {
        lines.push('✅ 所有会话的预设都有效，无需修复。');
    } else {
        lines.push(`已知有效预设：${[...known].join('、')}（设置页可补充）`);
        lines.push(`如需把 ${badCount} 个会话改回 ${target}：/preset-doctor fix`);
        const names = rows.filter(([n]) => !known.has(n)).map(([n]) => n).join(' ');
        lines.push(`只修其中某个：/preset-doctor fix ${names}`);
    }
    lines.push('');
    lines.push('提示：修复前会自动备份到 ~/.dsh/preset-doctor/backups/<时间戳>/，改完请完全重启 DSH。');
    return lines.join('\n');
}

function renderFix(outcome, target) {
    const { fixed, results } = outcome;
    const lines = [];
    if (fixed.length === 0) {
        lines.push(`🩺 没有需要改的会话（目标预设：${target}）。`);
    } else {
        lines.push(`✅ 已把 ${fixed.length} 个会话改回 ${target}（聊天内容未动，全部已备份）：`);
        for (const r of fixed) lines.push(`  ✔ ${sessionIdOf(r.rel)}  ${r.from} → ${r.to}`);
        lines.push('');
        lines.push('请完全退出 DSH（含托盘）后重开，再打开旧会话验证。');
    }
    const others = results.filter((r) => r.status !== 'fixed' && r.status !== 'unchanged');
    if (others.length > 0) {
        lines.push('');
        lines.push(`另有 ${others.length} 个文件未处理：`);
        for (const r of others.slice(0, 20)) {
            lines.push(`  ! ${r.id} [${r.status}]${r.error ? ' ' + r.error : ''}`);
        }
        if (others.length > 20) lines.push(`  …（其余 ${others.length - 20} 个略）`);
        if (others.some((r) => r.status === 'locked')) {
            lines.push('有文件被占用：先完全退出 DSH，再重新运行本命令。');
        }
    }
    return lines.join('\n');
}

/** 插件入口：只依赖 commands 服务，老版本主机没有该服务时安静跳过。 */
export function apply(ctx, config) {
    ctx.inject(['commands'], (commandsCtx) => {
        const commands = commandsCtx.commands;
        commandsCtx.effect(
            () =>
                commands.register({
                    name: 'preset-doctor',
                    description:
                        '扫描并修复旧会话绑定的失效 agent 预设（agent-preset/not-found 的自救工具） / Scan & repair sessions bound to missing agent presets',
                    input: { hint: '空=扫描；fix=修复；fix ops-ptc --to standard' },
                    handler: async (invocation) => {
                        try {
                            return await run(invocation, config);
                        } catch (error) {
                            return { kind: 'error', text: 'preset-doctor 出错了：' + String(error?.message ?? error) };
                        }
                    },
                }),
            'dsh-preset-doctor: /preset-doctor command',
        );
    });
}

/** 命令实现，独立导出方便测试。 */
export async function run(invocation, config) {
    const input = lineOf(invocation);
    if (input === '' || input === 'help' || input === '--help') {
        return { kind: 'success', text: HELP };
    }
    const home = resolveDshHome(typeof config?.dshHome === 'string' && config.dshHome.trim() !== '' ? config.dshHome.trim() : undefined);
    const known = validPresets(listOf(config, 'extraValidPresets'));
    const target = typeof config?.repairTarget === 'string' && config.repairTarget.trim() !== '' ? config.repairTarget.trim() : 'standard';
    const root = join(home, 'sessions');
    const verb = input.split(/\s+/)[0].toLowerCase();

    if (verb === 'scan' || verb === 'status') {
        const report = await scanAll(root, known);
        return { kind: 'success', text: renderScan(report, known, target) };
    }

    if (verb === 'fix' || verb === 'repair') {
        if (invocation?.signal?.aborted) return { kind: 'error', text: '已取消。' };
        const { names, to } = parseFixArgs(input.slice(verb.length).trim());
        const repairTarget = (to ?? target).trim();
        if (repairTarget === '') return { kind: 'error', text: '目标预设名不能为空。' };
        const badNames = names.length > 0 ? names : (await scanAll(root, known)).unknown;
        if (badNames.includes(repairTarget)) {
            return { kind: 'error', text: `目标预设「${repairTarget}」同时在待修复名单里——它自己就是坏的，换个目标（比如 standard）。` };
        }
        const badPresets = new Set(badNames);
        if (badPresets.size === 0) {
            return { kind: 'success', text: `✅ 扫描结果：所有会话的预设都有效（已知：${[...known].join('、')}），没有需要修复的。` };
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const backupDir = backupDirFor(home, stamp);
        await mkdir(backupDir, { recursive: true });
        const outcome = await fixAll(root, repairTarget, backupDir, badPresets);
        const text = renderFix(outcome, repairTarget);
        const summary = badPresets.size > 0 && outcome.fixed.length > 0 ? `\n备份目录：${backupDir}` : '';
        return { kind: 'success', text: text + summary };
    }

    if (verb === 'valid' || verb === 'known') {
        return { kind: 'success', text: `已知有效预设：${[...known].join('、')}\n在插件设置页「extraValidPresets」里补充名字（逗号分隔）。` };
    }

    return { kind: 'success', text: HELP };
}

export default { name, Config, apply };
