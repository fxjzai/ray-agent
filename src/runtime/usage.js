// 供应商 usage 的归一化账本。缺失 ≠ 0：没返回的字段记 null，界面显示 unknown。
export const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "cachedTokens"];

function tokenCount(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

// 兼容 Responses API 的 input_tokens_details.cached_tokens，
// 以及 DeepSeek 可能返回的 prompt_cache_hit_tokens；原值另存 raw 供核验。
export function normalizeUsage(usage) {
    const source = usage && typeof usage === "object" ? usage : null;
    const cachedTokens = tokenCount(source?.input_tokens_details?.cached_tokens)
        ?? tokenCount(source?.prompt_cache_hit_tokens)
        ?? tokenCount(source?.cached_tokens);
    return {
        inputTokens: tokenCount(source?.input_tokens),
        outputTokens: tokenCount(source?.output_tokens),
        totalTokens: tokenCount(source?.total_tokens),
        cachedTokens,
        raw: source ? {
            input_tokens: tokenCount(source.input_tokens),
            output_tokens: tokenCount(source.output_tokens),
            total_tokens: tokenCount(source.total_tokens),
            input_tokens_details_cached_tokens: tokenCount(source.input_tokens_details?.cached_tokens),
            prompt_cache_hit_tokens: tokenCount(source.prompt_cache_hit_tokens),
            prompt_cache_miss_tokens: tokenCount(source.prompt_cache_miss_tokens),
        } : null,
    };
}

// 累计只加已知值；missing 记录每项缺失的轮次数，不把缺失当 0。
export function sumUsage(usages = []) {
    const totals = { turns: usages.length, inputTokens: null, outputTokens: null, totalTokens: null, cachedTokens: null,
        missing: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0 } };
    for (const usage of usages) {
        for (const field of USAGE_FIELDS) {
            const value = usage?.[field];
            if (typeof value === "number") totals[field] = (totals[field] ?? 0) + value;
            else totals.missing[field] += 1;
        }
    }
    return totals;
}

export function hasMissingUsage(totals) {
    return USAGE_FIELDS.some((field) => (totals?.missing?.[field] ?? 0) > 0);
}