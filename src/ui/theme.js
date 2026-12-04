// 终端调色盘：只负责把语义色翻译成 ANSI，不认识事件也不认识组件。
// 三档能力按顺序探测：真彩色 → 256 色 → 无色（NO_COLOR / dumb / 非 TTY 输出）。

const RESET = "\u001b[0m";
const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const REVERSE = "\u001b[7m";

const clamp = (value) => Math.max(0, Math.min(255, Math.round(value)));

export function toRgbColor(value) {
    if (Array.isArray(value) && value.length === 3) {
        return { r: clamp(value[0]), g: clamp(value[1]), b: clamp(value[2]) };
    }
    if (value && typeof value === "object" && "r" in value && "g" in value && "b" in value) {
        return { r: clamp(value.r), g: clamp(value.g), b: clamp(value.b) };
    }
    if (typeof value === "string") {
        const hex = value.trim().replace(/^#/, "");
        if (/^[0-9a-f]{6}$/i.test(hex)) {
            return { r: parseInt(hex.slice(0, 2), 16), g: parseInt(hex.slice(2, 4), 16), b: parseInt(hex.slice(4, 6), 16) };
        }
        if (/^[0-9a-f]{3}$/i.test(hex)) {
            return { r: parseInt(hex[0] + hex[0], 16), g: parseInt(hex[1] + hex[1], 16), b: parseInt(hex[2] + hex[2], 16) };
        }
    }
    throw new Error(`无法识别的颜色：${String(value)}`);
}

export function rgbToAnsi256({ r, g, b }) {
    // 6x6x6 色立方与灰阶都试一遍，取更近的那档；不对就退回最接近的纯灰。
    const quantize = (channel) => Math.min(5, Math.floor((channel / 255) * 6));
    const cube = [quantize(r), quantize(g), quantize(b)];
    const cubeRgb = cube.map((index) => (index === 0 ? 0 : 55 + index * 40));
    const cubeDistance = (cubeRgb[0] - r) ** 2 + (cubeRgb[1] - g) ** 2 + (cubeRgb[2] - b) ** 2;
    const average = Math.round((r + g + b) / 3);
    const grayIndex = Math.max(0, Math.min(23, Math.round((average - 8) / 10)));
    const grayValue = 8 + grayIndex * 10;
    const grayDistance = (grayValue - r) ** 2 + (grayValue - g) ** 2 + (grayValue - b) ** 2;
    if (grayDistance < cubeDistance) return 232 + grayIndex;
    return 16 + 36 * cube[0] + 6 * cube[1] + cube[2];
}

// 探测顺序固定，测试可以用环境变量与传入的 env 覆盖。
export function detectColorLevel(env = process.env) {
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return 0;
    if (String(env.FORCE_COLOR ?? "") === "0") return 0;
    if (env.TERM === "dumb") return 0;
    if (env.CLICOLOR === "0") return 0;
    const colorTerm = String(env.COLORTERM ?? "").toLowerCase();
    if (colorTerm === "truecolor" || colorTerm === "24bit") return 3;
    if (env.FORCE_COLOR === "3") return 3;
    if (env.FORCE_COLOR === "2" || env.TERM_PROGRAM === "Apple_Terminal") return 2;
    if (/256/.test(String(env.TERM ?? ""))) return 2;
    if (env.FORCE_COLOR === "1") return 1;
    return 1;
}

function createPaint(level) {
    const plain = (text) => String(text);
    if (level === 0) {
        return {
            level,
            plain,
            fg: () => plain, bg: () => plain, bold: plain, dim: plain, reverse: plain,
            rgb: () => plain, bgRgb: () => plain, trueColor: false,
        };
    }
    const wrap = (prefix, text) => `${prefix}${text}${RESET}`;
    const foreground = (rgb) => level === 3
        ? `\u001b[38;2;${rgb.r};${rgb.g};${rgb.b}m`
        : `\u001b[38;5;${rgbToAnsi256(rgb)}m`;
    const background = (rgb) => level === 3
        ? `\u001b[48;2;${rgb.r};${rgb.g};${rgb.b}m`
        : `\u001b[48;5;${rgbToAnsi256(rgb)}m`;
    return {
        level,
        plain,
        fg(color) { const prefix = foreground(toRgbColor(color)); return (text) => wrap(prefix, text); },
        bg(rgb) { const prefix = background(toRgbColor(rgb)); return (text) => wrap(prefix, text); },
        rgb(color) { return (text) => wrap(foreground(toRgbColor(color)), text); },
        bgRgb(color) { return (text) => wrap(background(toRgbColor(color)), text); },
        bold: (text) => wrap(BOLD, text),
        dim: (text) => wrap(DIM, text),
        reverse: (text) => wrap(REVERSE, text),
        trueColor: level === 3,
    };
}

// 语义色板：沿用「反向加载」黑白灰主调 + #FF3B3F 信号红 + 淡淡暖陶橙点缀，拒绝蓝紫霓虹 AI 味。
export const PALETTE = {
    signal: { r: 255, g: 59, b: 63 },        // 反向加载信号红 (#FF3B3F)：Logo 斜杠点睛
    accent: { r: 224, g: 132, b: 98 },       // 淡暖陶橙 (#E08462)：标题、输入提示符、主强调
    accentAlt: { r: 245, g: 245, b: 244 },   // 哑光纸白 (#F5F5F4)：Logo 主体字色
    success: { r: 134, g: 197, b: 145 },     // 低饱和鼠尾草绿：完成、Diff 新增
    warning: { r: 226, g: 171, b: 93 },      // 暖琥珀：跳过、工具执行中
    danger: { r: 255, g: 77, b: 79 },        // 信号珊瑚红：审批拦截、失败、Diff 删除
    info: { r: 235, g: 174, b: 138 },        // 浅暖杏橙 (#EBAE8A)：流式圆点、工具名、AI 标签
    muted: { r: 140, g: 140, b: 140 },       // 反向加载中性灰 (#8C8C8C)：辅助文字
    text: { r: 244, g: 244, b: 245 },        // 纯净暖白 (#F4F4F5)：正文
};

export function createTheme({ env = process.env, level } = {}) {
    const resolved = level ?? detectColorLevel(env);
    const paint = createPaint(resolved);
    const semantic = (color) => paint.rgb(color);
    const theme = {
        level: resolved,
        enabled: resolved > 0,
        trueColor: resolved === 3,
        palette: PALETTE,
        reset: RESET,
        plain: paint.plain,
        fg: paint.fg,
        bg: paint.bg,
        rgb: paint.rgb,
        bgRgb: paint.bgRgb,
        bold: paint.bold,
        dim: paint.dim,
        reverse: paint.reverse,
        signal: semantic(PALETTE.signal),
        accent: semantic(PALETTE.accent),
        accentAlt: semantic(PALETTE.accentAlt),
        success: semantic(PALETTE.success),
        warning: semantic(PALETTE.warning),
        danger: semantic(PALETTE.danger),
        info: semantic(PALETTE.info),
        muted: semantic(PALETTE.muted),
        text: semantic(PALETTE.text),
        // 反显胶囊：整段反白，用来放状态和快捷键，窄屏也不会糊。
        pill(text) { return paint.reverse(` ${text} `); },
        // 带底色的胶囊，用于需要与周围文字区分、又不想整行反白的场合。
        badge(text, color = PALETTE.accent) {
            if (resolved === 0) return `[${text}]`;
            const ink = paint.rgb({ r: 24, g: 24, b: 27 });
            return paint.bgRgb(color)(ink(` ${text} `));
        },
        // 行内代码：暖炭黑底 + 微暖亮白字。NO_COLOR 时退化成反引号，保持可读。
        code(text) {
            if (resolved === 0) return `\`${text}\``;
            return paint.bgRgb({ r: 44, g: 41, b: 40 })(paint.rgb({ r: 245, g: 226, b: 214 })(` ${text} `));
        },
    };
    return theme;
}