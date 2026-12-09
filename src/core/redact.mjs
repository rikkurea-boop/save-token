const TOKEN_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "PEM_KEY"],
  [/\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,}\b/g, "API_KEY"],
  [/\bsk-[A-Za-z0-9]{20,}\b/g, "API_KEY"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "GITHUB_TOKEN"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "GITHUB_TOKEN"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "AWS_KEY"],
  [/\bAIza[0-9A-Za-z\-_]{35}\b/g, "GOOGLE_KEY"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "SLACK_TOKEN"],
  [/\b[sr]k_live_[0-9A-Za-z]{16,}\b/g, "STRIPE_KEY"],
];

function isPlaceholder(value) {
  return /^(?:<|\$\{|\$[A-Za-z_]|\[REDACTED:)/.test(value) || /^\*+$/.test(value) || /^changeme\??$/i.test(value);
}

export function redactSecretsDetailed(value) {
  let text = value == null ? "" : String(value);
  let redactions = 0;
  const types = new Set();
  const replace = (type) => {
    redactions++;
    types.add(type);
    return `[REDACTED:${type}]`;
  };
  for (const [pattern, type] of TOKEN_RULES) {
    text = text.replace(pattern, () => replace(type));
  }
  text = text.replace(/(\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    (match, prefix, password, suffix) => isPlaceholder(password) ? match : prefix + replace("URL_PASS") + suffix);
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, () => replace("JWT"));
  text = text.replace(/(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s'",;]+)/gi,
    (match, prefix, token) => isPlaceholder(token) ? match : prefix + replace("AUTH"));
  text = text.replace(/(\bBearer\s+)([A-Za-z0-9\-._~+/=]{16,})/gi,
    (match, prefix) => prefix + replace("AUTH"));
  text = text.replace(/(\b(?:[A-Z0-9_]*?(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DB_PASSWORD|DATABASE_URL|CSRF_TOKEN|PASSWORD|PASSWD))\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/gi,
    (match, prefix, secret, suffix) => isPlaceholder(secret) ? match : prefix + replace("SECRET") + suffix);
  return { text, redactions, types: [...types].sort() };
}

export function redactSecrets(text) {
  return redactSecretsDetailed(text).text;
}

export function redactObject(value) {
  const seen = new WeakMap();
  function clone(item) {
    if (typeof item === "string") return redactSecrets(item);
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    const result = Array.isArray(item) ? new Array(item.length) : {};
    seen.set(item, result);
    for (const key of Object.keys(item)) {
      Object.defineProperty(result, key, { value: clone(item[key]), enumerable: true, writable: true, configurable: true });
    }
    return result;
  }
  return clone(value);
}
