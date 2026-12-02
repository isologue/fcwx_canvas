export type CurlRequestParams = {
    __format: "curl";
    command: string;
};

function shellQuote(value: string) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 把 FormData 请求转成可复制的 curl 命令。
 * API Key 只保留占位符，避免调用日志泄露凭据。
 */
export function formDataToCurl(formData: FormData, options: { url: string; headers?: Record<string, string> }): CurlRequestParams {
    const lines = [`curl -X POST ${shellQuote(options.url)}`];
    for (const [key, value] of Object.entries(options.headers || {})) {
        lines.push(`  -H ${shellQuote(`${key}: ${value}`)}`);
    }
    for (const [key, value] of formData.entries()) {
        if (value instanceof File) {
            const type = value.type ? `;type=${value.type}` : "";
            lines.push(`  -F ${shellQuote(`${key}=@${value.name}${type}`)}`);
        } else {
            lines.push(`  --form-string ${shellQuote(`${key}=${String(value)}`)}`);
        }
    }
    return { __format: "curl", command: lines.join(" \\\n") };
}
