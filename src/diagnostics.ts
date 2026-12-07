/** 诊断文本只做技术摘要；完整URL、可能的凭据与长opaque串不应被展示或复制。 */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s<>"'）)\]}]+/gi, '[服务地址已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"']+/gi, '[认证信息已隐藏]')
    .replace(/\b(?:sk|gsk|key|token)[-_][A-Za-z0-9_-]{8,}\b/gi, '[密钥已隐藏]')
    .replace(/((?:api[_ -]?key|access[_ -]?token|token|authorization|secret|password|密钥)\s*[=:：]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/\b[A-Za-z0-9_+\/-]{32,}={0,2}\b/g, '[长标识已隐藏]')
    .slice(0, 16000);
}
