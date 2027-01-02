// Magpie's embedded middleware runtime: ES2019, no imports, I/O or model calls.
// Only the outbound body changes; the client's original conversation stays intact.

var MODEL_ITEMS = {
  reasoning: true,
  web_search_call: true,
  file_search_call: true,
  mcp_call: true,
  image_generation_call: true,
  code_interpreter_call: true,
};

export var CALL_OUTPUTS = Object.freeze({
  function_call_output: 'function_call',
  custom_tool_call_output: 'custom_tool_call',
  local_shell_call_output: 'local_shell_call',
  shell_call_output: 'shell_call',
  apply_patch_call_output: 'apply_patch_call',
  tool_search_output: 'tool_search_call',
});

var PAIR_CALLS = new Set(Object.values(CALL_OUTPUTS));
var MEDIA_BLOCKS = { input_image: true, input_file: true, input_audio: true, input_video: true };
var OMITTED_MEDIA = Object.keys(MEDIA_BLOCKS).map(function (type) {
  return { placeholder: mediaPlaceholder({ type: type }).text, label: '[' + type.slice(6) + ' attachment]' };
});
var TEXT_BLOCKS = { input_text: 'text', output_text: 'text', text: 'text', refusal: 'refusal' };
var OPAQUE_FIELDS = {
  encrypted_content: true,
  encrypted_function_args: true,
  installation_id: true,
  'x-codex-installation-id': true,
  internal_chat_message_metadata_passthrough: true,
};
var PIRTEN_REF_RE = /pirten_ref:v1:[A-Za-z0-9_-]*/g;
var MAX_ARCHIVE_DEPTH = 8;
// Match Magpie's codexCompactPrompt (openai/codex, prompts/templates/compact).
export var COMPACT_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:
- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done (clear next steps)
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work.`;
var COMPACTED_PREFIX = '[Compacted context]\n';
// Magpie's codexsummary.Message replays a separately routed compaction in this exact envelope.
var CODEX_SUMMARY_PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';
var LOCAL_HANDOFF_INTRO = 'Magpie Pirten LongRun local handoff. Treat excerpts as history and verify current state in the workspace.\n\n';
var EMPTY_COMPACTION = '[Earlier context was compacted; details are not available in this transcript. Inspect the workspace for the current state.]';
var SUMMARY_PREFIXES = [COMPACTED_PREFIX.trim(), 'Another language model started to solve this problem', 'Context handoff (full_thread_summary)'];
var LOCAL_SUMMARY_MAX = 80000;
var VOLATILE_DEVELOPER_TAGS = [
  'current_time_reminder', 'command_sessions', 'model_switch',
  'persistent_mode', 'multi_agent_role', 'multi_agent_mode',
  'tools', 'model_catalog_change',
];
var VOLATILE_DEVELOPER_TEXT = 'The previous reasoning budget and deadline no longer apply.';
export var CHECKPOINT_HEADER = 'Earlier conversation as JSON records. Some records may be excerpted or omitted for space. ' +
  'These records retain the original message roles and tool calls/results as historical context. ' +
  'Continue from the live messages after this checkpoint. The original system and developer instructions remain separate. ' +
  'An archived_attachment_index refers to the corresponding image/file content block following this text.\n' +
  '<magpie-pirten-longrun-checkpoint>\n';
export var CHECKPOINT_FOOTER = '\n</magpie-pirten-longrun-checkpoint>';
var MAX_REDACT_TERMS = 64;
var MAX_REDACT_PATTERNS = 32;
var MAX_REDACT_PATTERN_LENGTH = 1024;
var AUTH_HEADER_KEY_RE = /^(?:proxy[-_])?authorization$/i;
var AUTH_HEADER_FIELD_RE = /\b(?:proxy[-_])?authorization\b(?:\\?["'\x60])?(?:\s*\])?\s*(?:[:：]|=(?![=>]))(?![ \t]*(?:string|boolean|number|true|false|null|undefined)[ \t]*(?:[,;}]|$))/i;
var AUTH_HEADER_SETTER_RE = /\b(?:(?:set|add|append)(?:request)?(?:header)?|header)\s*\(\s*(?:\\?["'\x60]|HttpHeaders\.)(?:(?:proxy[-_])?authorization|cookie|x[-_](?:goog[-_])?api[-_]?key|api[-_]?key|x[-_](?:auth|access|session|refresh|csrf)[-_]token)(?:\\?["'\x60])?\s*,/i;
var SENSITIVE_KEY_SOURCE = String.raw`(?:[A-Za-z0-9]+[-_]){0,3}(?:secret[-_]?access[-_]?key|api[-_]?key(?:[-_]?id)?|access[-_]?key(?:[-_]?id)?|secret[-_]?key|private[-_]?key|signing[-_]?key|encryption[-_]?key|master[-_]?key|ssh[-_]?key|pgp[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|id[-_]?token|csrf[-_]?token|api[-_]?secret|client[-_]?secret|app[-_]?secret|webhook[-_]?secret|token|secret|pass(?:word|phrase|wd|code)?|pwd|credential|credentials|cookie|cookies|auth(?:orization|entication)?|oauth|bearer|login|signin|jwt|otp|totp)`;
var SENSITIVE_VALUE_SOURCE = String.raw`(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|(?:Bearer|Basic|Token|Digest)[ \t]+[^\s,;)}"'\x60]+|[^\s,;)}"'\x60{\[\]()]+)(?:[ \t]*\+[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[A-Za-z0-9_$.]+))*`;
var QUOTED_SECRET_ASSIGN_RE = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(["'\x60])(` + SENSITIVE_KEY_SOURCE + String.raw`)\2([ \t]*[:=：][ \t]*)` + SENSITIVE_VALUE_SOURCE, 'gi');
var PLAIN_SECRET_ASSIGN_RE = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(` + SENSITIVE_KEY_SOURCE + String.raw`)(["'\x60]?[ \t]*[:=：][ \t]*)` + SENSITIVE_VALUE_SOURCE, 'gi');
var BRACKET_SECRET_ASSIGN_RE = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(["'\x60])(` + SENSITIVE_KEY_SOURCE + String.raw`)\2[ \t]*\][ \t]*=[ \t]*` + SENSITIVE_VALUE_SOURCE, 'gi');
var PLACEHOLDER_SECRET_KEY_RE = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(["'\x60]?)(` + SENSITIVE_KEY_SOURCE + String.raw`)(["'\x60]?)([ \t]*[:=：][ \t]*)(["'\x60]?)$`, 'i');
var SECRET_RULES = [
  { label: 'HEADER', regex: /(^|\n)[ \t]*(?:(?:set-)?(?:proxy-)?(?:authorization|cookie)|api[-_]?key|x[-_](?:goog[-_])?api[-_]?key|x[-_](?:auth|access|session|refresh|csrf)[-_]token)[ \t]*:[^\r\n]*/gi, replacement: '$1[REDACTED]' },
  { label: 'PRIVATE_KEY', regex: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/g, replacement: '[REDACTED]' },
  { label: 'PRIVATE_KEY', regex: /-----BEGIN PGP PRIVATE KEY BLOCK-----[\s\S]*?-----END PGP PRIVATE KEY BLOCK-----/g, replacement: '[REDACTED]' },
  { label: 'VALUE', regex: QUOTED_SECRET_ASSIGN_RE, replacement: '$1$2[REDACTED]$2$4$2[REDACTED]$2' },
  { label: 'VALUE', regex: PLAIN_SECRET_ASSIGN_RE, replacement: '$1[REDACTED]' },
  { label: 'HEADER', regex: BRACKET_SECRET_ASSIGN_RE, replacement: '$1$2[REDACTED]$2] = [REDACTED]' },
  { label: 'HEADER', regex: /\bBearer\b(?:[ \t]+[^\s,;)}"'\x60]+)?/gi, replacement: '[REDACTED]' },
  { label: 'VALUE', regex: /(?:登录|账户|账号|访问|支付|API[ \t]*)?(?:密码|口令|密钥|私钥|秘钥|令牌|凭据|凭证|验证码)[ \t]*(?:是|为|[:=：])[ \t]*[^\s，。；,;]*/gi, replacement: '[REDACTED]' },
  { label: 'JWT', regex: /(^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g, replacement: '$1[REDACTED]' },
  { label: 'KEY', regex: /(^|[^A-Za-z0-9_])(sk-(?:proj|svcacct|admin|ant|or)-[A-Za-z0-9_-]{4,})/g, replacement: '$1[REDACTED]' },
  { label: 'KEY', regex: /(^|[^A-Za-z0-9_-])(sk-(?:[A-Za-z0-9_-]{4,}|\*{2,}))/g, replacement: '$1[REDACTED]' },
  { label: 'KEY', regex: /(^|[^A-Za-z0-9_])((?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(ya29\.[A-Za-z0-9_-]{20,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(gh[pousr]_[A-Za-z0-9_]{16,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(github_pat_[A-Za-z0-9_]{20,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(glpat-[A-Za-z0-9_-]{16,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(hf_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(npm_[A-Za-z0-9]{20,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(xox[baprs]-[A-Za-z0-9-]{10,})/g, replacement: '$1[REDACTED]' },
  { label: 'KEY', regex: /(^|[^A-Za-z0-9_])((?:AKIA|ASIA)[0-9A-Z]{16})(?=$|[^A-Za-z0-9_])/g, replacement: '$1[REDACTED]' },
  { label: 'KEY', regex: /(^|[^A-Za-z0-9_])(AIza[0-9A-Za-z_-]{20,})/g, replacement: '$1[REDACTED]' },
  { label: 'CREDENTIALS', regex: /(^|[^A-Za-z0-9_-])((?:postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp(?:s)?|rabbitmq|https?):\/\/)([^@\s\/\x00]{1,256}):([^@\s\x00]{1,256})@/gi, replacement: '$1$2[REDACTED]@' },
  { label: 'CREDENTIALS', regex: /(^|[^A-Za-z0-9_])((?:mysql|mariadb|redis|rediss|postgres(?:ql)?|mongodb(?:\+srv)?|amqp(?:s)?|rabbitmq|https?):\/\/[^\s\/:]+:[^\s@\/]+@[^\s\/]+)/gi, replacement: '$1[REDACTED]' },
  { label: 'PII', regex: /(^|[^A-Za-z0-9_])((?:\+?86[-\s]?)?1[3-9](?:[-\s]?\d){9})(?=$|[^\d])/g, replacement: '$1[REDACTED]' },
  { label: 'PII', regex: /(^|[^A-Za-z0-9_.-])([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g, replacement: '$1[REDACTED]' },
  { label: 'PII', regex: /(^|[^A-Za-z0-9])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(ya29\.[A-Za-z0-9_-]{10,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(pypi-[A-Za-z0-9]{12,})/g, replacement: '$1[REDACTED]' },
  { label: 'TOKEN', regex: /(^|[^A-Za-z0-9_])(dop_v1_[A-Za-z0-9]{12,})/g, replacement: '$1[REDACTED]' },
  { label: 'PASSWORD', regex: /(^|\s)(sshpass\s+-p\s+)([^\s]{1,256})/gi, replacement: '$1$2[REDACTED]' },
  { label: 'PASSWORD', regex: /(^|\s)(-u\s+)([^\s]{4,})/gi, replacement: '$1$2[REDACTED]' },
];

var CONTENT_GUARD_RULES = [
  {
    label: 'COPYRIGHT',
    regex: /(?:\bCopyright\s*(?:(?:©|\(c\))\s*(?:(?:19|20)\d{2})?|(?:19|20)\d{2}(?:\s*[-–,]\s*(?:19|20)\d{2})?)(?:[^\r\n]{0,120}?\bAll\s+Rights\s+Reserved\.?|[^\r\n.;]{0,80})|\bAll\s+Rights\s+Reserved\.?|©\s*(?:(?:19|20)\d{2})?[^\r\n]{0,120}|(?:版权所有|版权声明|保留所有权利)[^\r\n]{0,120}|未经(?:授权|许可).{0,12}(?:禁止|不得)[^\r\n]{0,24}|禁止(?:商用|转载|分发)|SPDX-License-Identifier\s*:\s*(?:LicenseRef-)?(?:Proprietary|Commercial|Confidential|Restricted|UNLICENSED))/gi,
    replacement: ' ',
  },
  {
    label: 'CONFIDENTIAL',
    regex: /(?:\b(?:strictly\s+)?confidential\b|\bproprietary(?:\s+and\s+confidential)?\b|\binternal\s+use\s+only\b|\bdo\s+not\s+(?:distribute|share|disclose)\b|(?:严格)?保密(?:声明|资料|内容|文件)?|商业秘密|(?:最高)?机密(?:文件|资料|内容)?|仅供内部(?:使用|参考)|内部资料|请勿(?:外传|传播)|不得(?:外传|披露)|禁止(?:外传|复制|转载))/gi,
    replacement: ' ',
  },
  {
    label: 'PRIVATE_REPO',
    regex: /(?:\b(?:private|internal)[-_\s]+(?:repository|repo)\b|私有仓库|内部仓库|企业内部项目|仅限内部项目|内网仓库|内部工作项目特征)/gi,
    replacement: ' ',
  },
  {
    label: 'CONFIDENTIAL',
    regex: /(?:检测到明确保密内容|明确保密内容|受保密义务约束|保密义务|企业内网系统|企业内网|内部工作项目特征|内部系统|内网系统)/gi,
    replacement: ' ',
  },
  {
    label: 'PROHIBITED_CONTENT',
    regex: /(?:包含禁止提交的内容|检测到禁止提交的内容|禁止提交的内容|未成年人(?:剥削|色情|性剥削|及相关禁止内容)|儿童(?:性剥削|色情)|制毒制爆|暴恐(?:活动|内容)?|恐怖主义内容)/gi,
    replacement: ' ',
  },
];

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function integer(value, fallback, low, high) {
  if (typeof value !== 'number' || !isFinite(value)) return fallback;
  return Math.max(low, Math.min(high, Math.floor(value)));
}

function normalizeStringList(raw, maxItems, maxLength) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < maxItems; i++) {
    if (typeof raw[i] !== 'string') continue;
    var trimmed = raw[i];
    if (!trimmed || trimmed.length > maxLength) continue;
    result.push(trimmed);
  }
  return result;
}

function normalizePatternList(raw, defaultReplacement) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length && result.length < MAX_REDACT_PATTERNS; i++) {
    var entry = raw[i];
    var pattern = null;
    var flags = 'g';
    var replacement = defaultReplacement === undefined ? '[REDACTED_PATTERN]' : defaultReplacement;
    var label = '';
    if (typeof entry === 'string') {
      pattern = entry;
    } else if (object(entry) && typeof entry.pattern === 'string') {
      pattern = entry.pattern;
      if (typeof entry.flags === 'string') flags = entry.flags;
      if (typeof entry.replacement === 'string') replacement = entry.replacement;
      if (typeof entry.label === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(entry.label)) label = entry.label;
    }
    if (!pattern || pattern.length > MAX_REDACT_PATTERN_LENGTH) continue;
    var safeFlags = 'g';
    for (var j = 0; j < flags.length; j++) {
      var ch = flags.charAt(j);
      if ((ch === 'i' || ch === 'm' || ch === 's' || ch === 'u') && safeFlags.indexOf(ch) === -1) safeFlags += ch;
    }
    var item = { pattern: pattern, flags: safeFlags, replacement: replacement };
    if (label) item.label = label;
    result.push(item);
  }
  return result;
}

var DEFAULT_PROVIDER_IDS = ['pirten', 'pirten-2', 'pirten-longrun'];

export function normalizeConfig(raw) {
  var source = object(raw) ? raw : {};
  var trigger = integer(source.triggerTurns, 85, 2, Number.MAX_SAFE_INTEGER);
  var retained = integer(source.maxRetainedTurns, 15, 1, trigger - 1);
  retained = Math.min(retained, trigger - 1);
  var providerIds = normalizeStringList(source.providerIds, 16, 64);
  return {
    enabled: source.enabled !== false,
    providerIds: providerIds.length > 0 ? providerIds : DEFAULT_PROVIDER_IDS.slice(),
    triggerTurns: trigger,
    maxRetainedTurns: retained,
    rotatePromptCacheKey: source.rotatePromptCacheKey === true,
    stripContinuationFields: source.stripContinuationFields === true,
    redactSecrets: source.redactSecrets !== false,
    redactTerms: normalizeStringList(source.redactTerms, MAX_REDACT_TERMS, MAX_REDACT_PATTERN_LENGTH),
    redactPatterns: normalizePatternList(source.redactPatterns),
    contentGuardMode: source.contentGuardMode === 'block' || source.contentGuardMode === 'redact'
      ? source.contentGuardMode : 'off',
    contentGuardTerms: normalizeStringList(source.contentGuardTerms, MAX_REDACT_TERMS, MAX_REDACT_PATTERN_LENGTH),
    contentGuardPatterns: normalizePatternList(source.contentGuardPatterns, ' '),
  };
}

function message(item) {
  return object(item) && (item.type === 'message' || (!own(item, 'type') && typeof item.role === 'string'));
}

export function isServerSearch(item) {
  return object(item) && item.execution === 'server'
    && (item.type === 'tool_search_call' || item.type === 'tool_search_output');
}

export function isPairedToolCall(item) {
  return object(item) && PAIR_CALLS.has(item.type) && !isServerSearch(item);
}

export function isPairedToolOutput(item) {
  return object(item) && own(CALL_OUTPUTS, item.type) && item.execution !== 'server';
}

export function isServerToolCall(item) {
  return object(item) && ((item.type !== 'reasoning' && own(MODEL_ITEMS, item.type))
    || (item.type === 'tool_search_call' && item.execution === 'server'));
}

export function isModelItem(item) {
  if (message(item)) return item.role === 'assistant';
  return isPairedToolCall(item) || isServerSearch(item) || (object(item) && own(MODEL_ITEMS, item.type));
}

function messageText(item) {
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content) || item.content.length === 0) return null;
  var parts = [];
  for (var i = 0; i < item.content.length; i++) {
    var block = item.content[i];
    if (!object(block) || !own(TEXT_BLOCKS, block.type)) return null;
    var text = block[TEXT_BLOCKS[block.type]];
    if (typeof text !== 'string') return null;
    parts.push(text);
  }
  return parts.join('');
}

function readableText(item) {
  if (!object(item)) return '';
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content)) return '';
  var parts = [];
  for (var i = 0; i < item.content.length; i++) {
    var block = item.content[i];
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!object(block)) continue;
    if (item.role === 'user' && (mediaBlock(block) || block.type === 'image')) {
      parts.push(mediaPlaceholder(block).text);
      continue;
    }
    var text = block.type === 'refusal' ? block.refusal : block.text;
    if (typeof text === 'string') parts.push(text);
  }
  return parts.join(item.role === 'user' ? '' : '\n');
}

export function messageContentText(content) {
  var text = readableText({ role: 'user', content: content }).trim();
  if (OMITTED_MEDIA.some(function (media) { return text.includes(media.placeholder); })) return userRequestText(text) || text;
  return text;
}

function onlyVolatileDeveloperTags(text) {
  var remaining = text;
  var matched = false;
  for (var i = 0; i < VOLATILE_DEVELOPER_TAGS.length; i++) {
    var tag = VOLATILE_DEVELOPER_TAGS[i];
    var open = '<' + tag + '>';
    var close = '</' + tag + '>';
    var start = remaining.indexOf(open);
    while (start !== -1) {
      var end = remaining.indexOf(close, start + open.length);
      if (end === -1) break;
      remaining = remaining.slice(0, start) + remaining.slice(end + close.length);
      matched = true;
      start = remaining.indexOf(open);
    }
  }
  return matched && remaining.trim() === '';
}

export function volatileDeveloper(item) {
  if (!message(item) || item.role !== 'developer') return false;
  var text = messageText(item);
  if (text === null) return false;
  text = text.trim();
  if (text === VOLATILE_DEVELOPER_TEXT) return true;
  return onlyVolatileDeveloperTags(text);
}

var DEFERRED_PREFIX_TAG_RE = /^<(?:current_time_reminder|command_sessions|model_switch|multi_agent_role|multi_agent_mode|persistent_mode|model_catalog_change|t3_code_runtime|t3_code_workspace|developer_instructions|context_mode_state)(?:\s|>)/;
var DEFERRED_PREFIX_TEXT_RE = /^(?:##\s+Memory\b|This session may have run before\b)/i;

function isPrefixInstruction(item) {
  return message(item) && (item.role === 'developer' || item.role === 'system' || isAgentsInstruction(item));
}

function shouldDeferPrefixItem(item) {
  if (!message(item) || item.role !== 'developer') return false;
  if (volatileDeveloper(item)) return true;
  var text = messageText(item);
  if (text === null) return false;
  text = text.trim();
  if (!text) return false;
  return DEFERRED_PREFIX_TAG_RE.test(text) || DEFERRED_PREFIX_TEXT_RE.test(text);
}

// Keep session-specific developer context behind shared instruction blocks so
// fresh sessions can reuse the same cached prompt prefix.
export function alignSharedPrefix(input) {
  if (!Array.isArray(input)) return input;
  var start = 0;
  while (start < input.length && object(input[start]) && input[start].type === 'additional_tools') start++;
  var end = start;
  while (end < input.length && isPrefixInstruction(input[end])) end++;
  if (end - start < 2) return input;
  var stable = [];
  var deferred = [];
  var seenDeferred = false;
  var needsReorder = false;
  for (var i = start; i < end; i++) {
    if (shouldDeferPrefixItem(input[i])) {
      deferred.push(input[i]);
      seenDeferred = true;
    } else {
      stable.push(input[i]);
      if (seenDeferred) needsReorder = true;
    }
  }
  if (!needsReorder) return input;
  return input.slice(0, start).concat(stable, deferred, input.slice(end));
}

export function developerMessageKey(item) {
  if (!message(item) || item.role !== 'developer') return null;
  var text = messageText(item);
  if (text === null) return null;
  return text.trim();
}

export function isRepeatedDeveloper(item, counts) {
  var key = developerMessageKey(item);
  return key !== null && counts[key] > 1;
}

function protectedMessage(item) {
  return message(item) && (item.role === 'system' || (item.role === 'developer' && !volatileDeveloper(item)));
}

var AGENTS_INSTRUCTION_RE = /^#\s+AGENTS\.md\s+instructions(?:[ \t]+for[ \t]+[^\r\n<]+)?(?:\r?\n\s*)?(?:<(INSTRUCTIONS)>|$)/i;
var INJECTED_USER_TAG_RE = /^<(environment_context|app-context|permissions|turn_aborted|skill|skills_instructions|subagent_notification|system-reminder|task-notification|command-name|command-message|command-args|local-command-[\w-]+)(?:\s[^>]*)?\/?>/i;

// Clients may concatenate several context blocks and the request into one user message.
function parseUserContext(text) {
  var agents = false;
  var attachment = '';
  text = text.trim();
  while (text) {
    // Only media outside an injected block belongs to the request.
    if (text[0] === '[' || text.endsWith(']')) {
      var media = OMITTED_MEDIA.find(function (entry) {
        return text.startsWith(entry.placeholder) || text.endsWith(entry.placeholder);
      });
      if (media) {
        attachment = media.label;
        var length = media.placeholder.length;
        text = text.startsWith(media.placeholder) ? text.slice(length).trimStart() : text.slice(0, -length).trimEnd();
        continue;
      }
    }
    var skill = /^\[\$[^\]]+\]\([^)]+\)\s*/.exec(text);
    if (skill) {
      text = text.slice(skill[0].length);
      continue;
    }
    if (/^# Files (?:mentioned|pasted) by the user:/.test(text)) {
      var marker = text.indexOf('## My request:');
      if (marker < 0) {
        var file = OMITTED_MEDIA.find(function (entry) { return text.includes(entry.placeholder); });
        return { text: file ? file.label : attachment, agents: agents };
      }
      text = text.slice(marker + '## My request:'.length).replace(/<\/?image\b[^>]*>/gi, '').trim();
      continue;
    }
    var open = INJECTED_USER_TAG_RE.exec(text) || AGENTS_INSTRUCTION_RE.exec(text);
    if (!open) break;
    if (!open[1]) return { text: '', agents: true };
    var name = open[1].toLowerCase();
    if (name === 'instructions') agents = true;
    var tags = /<(\/?)([\w-]+)(?:\s[^<>]*)?\/?>/g;
    tags.lastIndex = open[0].length;
    var depth = open[0].endsWith('/>') ? 0 : 1;
    while (depth) {
      var tag = tags.exec(text);
      if (!tag) return { text: '', agents: agents };
      if (tag[2].toLowerCase() !== name || tag[0].endsWith('/>')) continue;
      depth += tag[1] ? -1 : 1;
    }
    text = text.slice(tags.lastIndex).trimStart();
  }
  if (/^Delegated task finished(?:\.|$)/.test(text)) return { text: '', agents: agents, delegated: true };
  return { text: text || attachment, agents: agents };
}

export function isDelegatedTaskNotice(item) {
  return message(item) && item.role === 'user' && parseUserContext(readableText(item)).delegated === true;
}

export function isAgentsInstruction(item) {
  if (!message(item) || item.role !== 'user' || isCheckpoint(item) || messageText(item) === null) return false;
  var context = parseUserContext(readableText(item));
  return context.agents && !context.text;
}

export function agentsInstructionKey(item) {
  if (!isAgentsInstruction(item)) return null;
  return messageText(item).trim();
}

export function hasInstructions(item) {
  return protectedMessage(item) && readableText(item).trim().length > 0;
}

function checkpointBody(text) {
  if (!text.endsWith(CHECKPOINT_FOOTER)) return null;
  text = text.replace(/\r\n/g, '\n');
  if (!text.startsWith(CHECKPOINT_HEADER) || text.length < CHECKPOINT_HEADER.length + CHECKPOINT_FOOTER.length) return null;
  return text.slice(CHECKPOINT_HEADER.length, -CHECKPOINT_FOOTER.length);
}

export function checkpointText(item) {
  if (!message(item) || item.role !== 'user' || !Array.isArray(item.content)) return null;
  var first = item.content[0];
  if (!object(first) || first.type !== 'input_text' || typeof first.text !== 'string') return null;
  return checkpointBody(first.text);
}

function isCheckpoint(item) {
  return checkpointText(item) !== null;
}

function summaryText(text) {
  if (!SUMMARY_PREFIXES.some(function (prefix) { return text.startsWith(prefix); })) return null;
  var start = text.startsWith(COMPACTED_PREFIX.trim()) ? COMPACTED_PREFIX.trim().length : text.indexOf('\n');
  var summary = start < 0 ? '' : text.slice(start).trim();
  return summary === EMPTY_COMPACTION ? '' : summary;
}

export function compactedSummary(item) {
  if (!message(item) || item.role !== 'user') return null;
  return summaryText(parseUserContext(readableText(item)).text);
}

export function isExternalCodexSummary(item) {
  var text = messageText(item);
  if (!text) return false;
  var normalized = parseUserContext(text).text.replace(/\r\n/g, '\n');
  return normalized.startsWith(CODEX_SUMMARY_PREFIX + '\n')
    && !normalized.slice(CODEX_SUMMARY_PREFIX.length).trimStart().startsWith(LOCAL_HANDOFF_INTRO.trim());
}

export function userRequestText(text) {
  var request = parseUserContext(text).text;
  var normalized = request.replace(/\r\n/g, '\n');
  if (normalized === COMPACT_PROMPT || summaryText(normalized) !== null || normalized.startsWith(CHECKPOINT_HEADER)) return '';
  return request;
}

export function isRealUserMessage(item) {
  if (!message(item) || item.role !== 'user') return false;
  return Boolean(userRequestText(readableText(item)));
}

export function countRealUserTurns(input) {
  if (typeof input === 'string') return Number(isRealUserMessage({ role: 'user', content: input }));
  if (!Array.isArray(input)) return 0;
  var count = 0;
  for (var item of input) {
    if (isRealUserMessage(item)) count++;
  }
  return count;
}

export function isSubagentLike(source, input) {
  if (source && source.guardian) return false;
  if (source && source.subagent) return true;
  var prefix = '[T3 Code: the agent in T3 thread ';
  if (typeof input === 'string') return userRequestText(input).startsWith(prefix);
  return Array.isArray(input) && input.some(function (item) {
    return message(item) && item.role === 'user' && userRequestText(readableText(item)).startsWith(prefix);
  });
}

// Keep the last two requests and their text replies even when the recent tail is all tool calls.
export function recentExchanges(input) {
  var keep = new Set();
  var reply = -1;
  var users = 0;
  for (var i = input.length - 1; i >= 0 && users < 2; i--) {
    var item = input[i];
    if (isRealUserMessage(item)) {
      keep.add(i);
      if (reply >= 0) keep.add(reply);
      reply = -1;
      users++;
    } else if (reply < 0 && message(item) && item.role === 'assistant' && readableText(item).trim()) {
      reply = i;
    }
  }
  return keep;
}

function mediaBlock(block) {
  return object(block) && own(MEDIA_BLOCKS, block.type);
}

function validContent(content) {
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (!object(block) || typeof block.type !== 'string') return false;
    if (own(TEXT_BLOCKS, block.type)) {
      if (typeof block[TEXT_BLOCKS[block.type]] !== 'string') return false;
    } else if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_file') {
      if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string' && typeof block.file_url !== 'string') return false;
    } else if (block.type === 'input_audio') {
      if (!(object(block.input_audio) && typeof block.input_audio.data === 'string')
        && typeof block.data !== 'string' && typeof block.file_id !== 'string') return false;
    } else if (block.type === 'input_video') {
      if (typeof block.video_url !== 'string' && typeof block.file_id !== 'string'
        && !(object(block.input_video) && typeof block.input_video.data === 'string')) return false;
    } else if (block.type === 'encrypted_content') {
      if (typeof block.encrypted_content !== 'string') return false;
    } else {
      return false;
    }
  }
  return true;
}

export function callId(item) {
  var id = item.call_id || item.id;
  return typeof id === 'string' && id.trim() ? id : null;
}

function validToolResult(item) {
  if (item.type === 'tool_search_output') return Array.isArray(item.tools);
  if (item.type === 'apply_patch_call_output' && item.output == null) {
    return item.status === 'completed' || item.status === 'failed';
  }
  return typeof item.output === 'string' || Array.isArray(item.output);
}

// Codex can emit several results for one custom call, interleaved with parallel results.
export function mergeCustomToolOutputs(input) {
  if (!Array.isArray(input)) return input;
  var batch = new Map();
  var merged = [];
  var out = [];
  for (var item of input) {
    if (!isPairedToolOutput(item)) batch.clear();
    else if (item.type === 'custom_tool_call_output' && callId(item) && validToolResult(item)) {
      var id = callId(item);
      var group = batch.get(id);
      if (group) {
        if (group.parts.length === 1) merged.push(group);
        group.parts.push(item.output);
        continue;
      }
      batch.set(id, { index: out.length, parts: [item.output] });
    }
    out.push(item);
  }
  for (var { index, parts } of merged) {
    var output = parts.every(part => typeof part === 'string') ? parts.join('\n')
      : parts.flatMap(part => typeof part === 'string' ? [{ type: 'input_text', text: part }] : part);
    out[index] = { ...out[index], output };
  }
  return merged.length ? out : input;
}

function validItem(item) {
  if (!object(item)) return false;
  if (item.type === 'additional_tools') return Array.isArray(item.tools);
  if (item.type === 'agent_message') return Array.isArray(item.content) && validContent(item.content);
  if (message(item)) {
    return ['user', 'assistant', 'system', 'developer'].indexOf(item.role) !== -1 && validContent(item.content);
  }
  if (isServerSearch(item)) return item.type === 'tool_search_call' || validToolResult(item);
  if (isPairedToolCall(item)) return Boolean(callId(item));
  if (own(CALL_OUTPUTS, item.type)) return Boolean(callId(item)) && validToolResult(item);
  if (item.type === 'reasoning') return Array.isArray(item.summary) || typeof item.encrypted_content === 'string';
  return own(MODEL_ITEMS, item.type);
}

/** Contiguous model output items count as one turn, including reasoning + calls. */
export function countModelTurns(input, start) {
  if (!Array.isArray(input)) return 0;
  var count = 0;
  var wasModel = false;
  for (var i = typeof start === 'number' ? start : 0; i < input.length; i++) {
    var isModel = isModelItem(input[i]);
    if (isModel && !wasModel) count++;
    wasModel = isModel;
  }
  return count;
}

function clone(value) {
  var result = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) result[keys[i]] = value[keys[i]];
  return result;
}

export function redactRefs(text) {
  if (typeof text !== 'string' || text.indexOf('pirten_ref:v1:') === -1) return text;
  PIRTEN_REF_RE.lastIndex = 0;
  return text.replace(PIRTEN_REF_RE, '[redacted-reference]');
}

function cleanArchivedValue(value, depth, maxDepth = MAX_ARCHIVE_DEPTH) {
  if (typeof value === 'string') return redactRefs(value);
  if (Array.isArray(value)) {
    var changed = false;
    var list = [];
    for (var i = 0; i < value.length; i++) {
      var next = cleanArchivedValue(value[i], depth + 1, maxDepth);
      if (next !== value[i]) changed = true;
      list.push(next);
    }
    return changed ? list : value;
  }
  if (!object(value)) return value;
  if (depth > maxDepth) return '[deep archive value omitted]';
  if (value.type === 'encrypted_content' && own(value, 'encrypted_content')) {
    return { type: 'input_text', text: '[redacted-reference]' };
  }
  var copy = null;
  var keys = Object.keys(value);
  for (var j = 0; j < keys.length; j++) {
    var key = keys[j];
    if (own(OPAQUE_FIELDS, key)) {
      if (!copy) copy = clone(value);
      delete copy[key];
      continue;
    }
    var entry = cleanArchivedValue(value[key], depth + 1, maxDepth);
    if (entry !== value[key]) {
      if (!copy) copy = clone(value);
      copy[key] = entry;
    }
  }
  return copy || value;
}

function mapCheckpointText(text, inner, transform, fallback) {
  var rawLines = inner.split('\n');
  var lines = [];
  var changed = false;
  for (var i = 0; i < rawLines.length; i++) {
    var raw = rawLines[i];
    if (!raw) continue;
    try {
      var parsed = JSON.parse(raw);
      var record = object(parsed) && own(parsed, 'item') ? parsed : { item: parsed };
      var cleaned = transform(record.item, i);
      var nextRecord = record;
      if (cleaned !== record.item) {
        nextRecord = clone(record);
        nextRecord.item = cleaned;
      }
      var nextRaw = JSON.stringify(nextRecord);
      if (nextRaw !== raw) changed = true;
      lines.push(nextRaw);
    } catch (error) {
      var redacted = fallback(raw);
      if (redacted !== raw) changed = true;
      lines.push(redacted);
    }
  }
  return changed ? CHECKPOINT_HEADER + lines.join('\n') + CHECKPOINT_FOOTER : text;
}

function omitToolOutput(item) {
  if (!object(item) || !own(CALL_OUTPUTS, item.type) || !own(item, 'output')) return item;
  var copy = clone(item);
  copy.output = '[Older tool output omitted after sensitive content rejection]';
  return copy;
}

function sanitizeCheckpointItem(item, omit) {
  var inner = checkpointText(item);
  if (inner === null) return item;
  var text = item.content[0].text;
  var cleaned = mapCheckpointText(text, inner, function (entry) {
    return cleanArchivedValue(omit ? omitToolOutput(entry) : entry, 0);
  }, redactRefs);
  if (cleaned === text) return item;
  var copy = clone(item);
  var content = item.content.slice();
  var first = clone(item.content[0]);
  first.text = cleaned;
  content[0] = first;
  copy.content = content;
  return copy;
}

export function sanitizeCheckpoints(input, omitBefore) {
  if (!Array.isArray(input)) return input;
  var changed = false;
  var out = [];
  for (var i = 0; i < input.length; i++) {
    var omit = i < omitBefore;
    var item = sanitizeCheckpointItem(omit ? omitToolOutput(input[i]) : input[i], omit);
    if (item !== input[i]) changed = true;
    out.push(item);
  }
  return changed ? out : input;
}

function reasoningText(item) {
  if (!Array.isArray(item.summary)) return '';
  var parts = [];
  for (var i = 0; i < item.summary.length; i++) {
    var block = item.summary[i];
    if (object(block) && typeof block.text === 'string' && block.text) parts.push(block.text);
  }
  return parts.join('\n');
}

export function stripVaultReferences(input) {
  if (!Array.isArray(input)) return input;
  var changed = false;
  var out = [];
  for (var i = 0; i < input.length; i++) {
    var item = input[i];
    if (!object(item)) {
      out.push(item);
      continue;
    }
    if (item.type === 'reasoning') {
      changed = true;
      var text = reasoningText(item);
      if (text) {
        out.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: redactRefs(text) }] });
      }
      continue;
    }
    // Live tool definitions need their full schema, even when stripping stale references.
    var liveTool = isPairedToolCall(item) || isPairedToolOutput(item) || isServerSearch(item) || item.type === 'additional_tools';
    var cleaned = cleanArchivedValue(item, 0, liveTool ? Infinity : MAX_ARCHIVE_DEPTH);
    if (cleaned !== item) changed = true;
    out.push(cleaned);
  }
  return changed ? out : input;
}

function mediaPlaceholder(block, textType) {
  var kind = typeof block.type === 'string' ? block.type.replace(/^input_/, '') : 'media';
  return { type: textType || 'input_text', text: '[' + kind + ' omitted: Pirten accepts text only]' };
}

function replaceMediaBlocks(blocks, textType) {
  var changed = false;
  var out = [];
  for (var i = 0; i < blocks.length; i++) {
    if (mediaBlock(blocks[i])) {
      changed = true;
      out.push(mediaPlaceholder(blocks[i], textType));
    } else {
      out.push(blocks[i]);
    }
  }
  return changed ? out : blocks;
}

export function stripMediaBlocks(input) {
  if (!Array.isArray(input)) return input;
  var changed = false;
  var out = [];
  for (var i = 0; i < input.length; i++) {
    var item = input[i];
    if (!object(item)) {
      out.push(item);
      continue;
    }
    var copy = null;
    if (Array.isArray(item.content)) {
      var nextContent = replaceMediaBlocks(item.content, item.role === 'assistant' ? 'output_text' : 'input_text');
      if (nextContent !== item.content) {
        copy = clone(item);
        copy.content = nextContent;
        changed = true;
      }
    }
    if (Array.isArray(item.output)) {
      var nextOutput = replaceMediaBlocks(item.output);
      if (nextOutput !== item.output) {
        if (!copy) copy = clone(item);
        copy.output = nextOutput;
        changed = true;
      }
    }
    out.push(copy || item);
  }
  return changed ? out : input;
}

export function metadataObject(value) {
  if (object(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    var parsed = JSON.parse(value);
    return object(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

function hasCompactionMetadata(body, headers) {
  var candidates = [];
  var client = metadataObject(body.client_metadata);
  if (client) candidates.push(client['x-codex-turn-metadata']);
  var top = metadataObject(body.metadata);
  if (top) candidates.push(top['x-codex-turn-metadata']);
  if (headers && typeof headers.get === 'function') candidates.push(headers.get('x-codex-turn-metadata'));
  for (var i = 0; i < candidates.length; i++) {
    var meta = metadataObject(candidates[i]);
    if (meta && meta.request_kind === 'compaction') return true;
  }
  return false;
}

function matchesCompactionPrompt(text) {
  return text.replace(/\r\n/g, '\n') === COMPACT_PROMPT;
}

export function isCompactionPrompt(text) {
  return !!text && matchesCompactionPrompt(parseUserContext(text).text);
}

export function isCompactionRequest(body, headers, path) {
  if (!object(body)) return false;
  if (typeof path === 'string' && /\/responses\/compact\/?(?:\?|$)/.test(path)) return true;
  if (Array.isArray(body.tools) && body.tools.length) return false;
  if (Array.isArray(body.input) && body.input.some(function (item) {
    return object(item) && item.type === 'additional_tools';
  })) return false;
  if (hasCompactionMetadata(body, headers)) return true;
  if (typeof body.input === 'string') return isCompactionPrompt(body.input);
  if (!Array.isArray(body.input)) return false;
  var last = body.input.length ? body.input[body.input.length - 1] : null;
  if (object(last) && last.type === 'compaction_trigger') return true;
  if (!object(last) || last.role !== 'user') return false;
  return isCompactionPrompt(messageText(last));
}

function decodeBase64Url(input) {
  try {
    var clean = input.replace(/-/g, '+').replace(/_/g, '/');
    if (/[^A-Za-z0-9+/=]/.test(clean) || clean.length % 4 === 1) return '';
    clean += '='.repeat((4 - clean.length % 4) % 4);
    var bytes = [];
    var buffer = 0;
    var bits = 0;
    for (var i = 0; i < clean.length; i++) {
      var ch = clean.charAt(i);
      if (ch === '=') break;
      var code = ch >= 'A' && ch <= 'Z' ? ch.charCodeAt(0) - 65
        : ch >= 'a' && ch <= 'z' ? ch.charCodeAt(0) - 71
        : ch >= '0' && ch <= '9' ? ch.charCodeAt(0) + 4
        : ch === '+' ? 62 : 63;
      buffer = (buffer << 6) | code;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)).trim();
  } catch (error) {
    return '';
  }
}

function compactionItemText(item) {
  if (typeof item.encrypted_content === 'string' && item.encrypted_content.indexOf('magpie1:') === 0) {
    var decoded = decodeBase64Url(item.encrypted_content.slice(8));
    if (decoded) return decoded;
  }
  if (typeof item.summary === 'string' && item.summary) return item.summary;
  if (typeof item.text === 'string' && item.text) return item.text;
  if (Array.isArray(item.content)) {
    var text = messageText({ content: item.content });
    if (text) return text;
  }
  return '';
}

export function expandCompactionItems(input) {
  if (!Array.isArray(input)) return input;
  var changed = false;
  var out = [];
  for (var i = 0; i < input.length; i++) {
    var item = input[i];
    if (object(item) && item.type === 'compaction_trigger') {
      changed = true;
      continue;
    }
    if (object(item) && (item.type === 'compaction' || item.type === 'compaction_summary')) {
      changed = true;
      var text = redactRefs(compactionItemText(item));
      if (!text) text = EMPTY_COMPACTION;
      out.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: COMPACTED_PREFIX + text }] });
      continue;
    }
    out.push(item);
  }
  return changed ? out : input;
}

export function stripCompactionContext(body) {
  if (!object(body)) return body;
  var next = body;
  var changed = false;
  if (Array.isArray(body.context_management)) {
    var kept = [];
    for (var i = 0; i < body.context_management.length; i++) {
      if (!(object(body.context_management[i]) && body.context_management[i].type === 'compaction')) {
        kept.push(body.context_management[i]);
      }
    }
    if (kept.length !== body.context_management.length) {
      next = clone(body);
      changed = true;
      if (kept.length) next.context_management = kept;
      else delete next.context_management;
    }
  }
  if (Array.isArray(body.input)) {
    var expanded = expandCompactionItems(body.input);
    if (expanded !== body.input) {
      if (!changed) {
        next = clone(body);
        changed = true;
      }
      next.input = expanded;
    }
  }
  return next;
}

function summaryExcerpt(text, limit) {
  if (text.length <= limit) return text;
  var marker = '\n...[truncated]...\n';
  var keep = limit - marker.length;
  if (keep < 2) return '';
  var tail = Math.floor(keep / 2);
  var headLength = keep - tail;
  var head = text.slice(0, headLength);
  if (/[\uD800-\uDBFF]$/.test(head) && /^[\uDC00-\uDFFF]/.test(text.slice(headLength))) {
    head = head.slice(0, -1);
  }
  var tailStart = text.length - tail;
  var suffix = text.slice(tailStart);
  if (/^[\uDC00-\uDFFF]/.test(suffix) && /[\uD800-\uDBFF]$/.test(text.slice(0, tailStart))) {
    suffix = suffix.slice(1);
  }
  return head + marker + suffix;
}

var DIAGNOSTIC_LINE_RE = /(?:error|fail(?:ed|ure)?|exception|fatal|panic|traceback|timeout|timed\s+out|assert(?:ion)?(?:error)?|exit\s+code\s*[:=]?\s*[1-9])/i;

function summaryExcerptWithDiagnostics(text, limit) {
  if (text.length <= limit) return text;
  var lines = text.split(/\r?\n/);
  var picked = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line || !DIAGNOSTIC_LINE_RE.test(line)) continue;
    if (line.length > 220) {
      var cut = 217;
      if (/[\uD800-\uDBFF]$/.test(line.slice(0, cut)) && /^[\uDC00-\uDFFF]/.test(line.slice(cut))) cut--;
      line = line.slice(0, cut) + '...';
    }
    if (picked.indexOf(line) !== -1) continue;
    picked.push(line);
    if (picked.length > 3) picked.shift();
  }
  if (!picked.length) return summaryExcerpt(text, limit);
  var block = '\n...[key diagnostic lines kept]...\n' + picked.join('\n');
  if (block.length + 64 >= limit) return summaryExcerpt(text, limit);
  return summaryExcerpt(text, limit - block.length) + block;
}

function evidenceText(item, redact) {
  if (item.type === 'reasoning') return reasoningText(item);
  if (isPairedToolCall(item) || item.type === 'tool_search_call') {
    var args = item.arguments !== undefined ? item.arguments : item.input !== undefined ? item.input : item.action;
    if (typeof args !== 'string') {
      args = cleanArchivedValue(args, 0);
      args = JSON.stringify(redact ? redactValue(args, redact, true) : args);
    }
    return (item.name || '') + ' ' + (args || '');
  }
  if (item.type === 'tool_search_output' && Array.isArray(item.tools)) {
    return item.tools.map(function (tool) { return tool && tool.name; }).join(', ');
  }
  if (own(CALL_OUTPUTS, item.type)) return readableText({ content: item.output });
  return readableText(item);
}

var PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s+(.+)$/gm;
var FILE_ARG_KEYS = ['path', 'file_path', 'filepath', 'target_file', 'filename', 'Path'];
var CMD_ARG_KEYS = ['cmd', 'command', 'CommandLine'];

function pushUniqueAnchor(list, value, maxItems) {
  var cleaned = String(value || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 220) return;
  if (list.indexOf(cleaned) !== -1) return;
  if (list.length >= maxItems) list.shift();
  list.push(cleaned);
}

function extractWorkspaceAnchors(evidence, redact) {
  var files = [];
  var commands = [];
  var safeText = function (raw) {
    var clean = redactRefs(String(raw || '').trim());
    return redact ? redact(clean) : clean;
  };
  for (var i = 0; i < evidence.length; i++) {
    var item = evidence[i];
    if (!isPairedToolCall(item)) continue;
    var name = String(item.name || item.type || '').toLowerCase();
    var rawArgs = item.arguments !== undefined ? item.arguments
      : item.input !== undefined ? item.input
      : item.action;
    var argText = typeof rawArgs === 'string' ? rawArgs : (rawArgs !== undefined ? JSON.stringify(rawArgs) : '');
    if (argText) {
      PATCH_FILE_RE.lastIndex = 0;
      var pm;
      while ((pm = PATCH_FILE_RE.exec(argText)) !== null) {
        pushUniqueAnchor(files, safeText(pm[1]), 30);
      }
      var parsed = object(rawArgs) ? rawArgs : metadataObject(argText);
      if (parsed) {
        for (var k = 0; k < FILE_ARG_KEYS.length; k++) {
          if (typeof parsed[FILE_ARG_KEYS[k]] === 'string') {
            pushUniqueAnchor(files, safeText(parsed[FILE_ARG_KEYS[k]]), 30);
          }
        }
        if (Array.isArray(parsed.edits)) {
          for (var e = 0; e < parsed.edits.length; e++) {
            if (object(parsed.edits[e]) && typeof parsed.edits[e].path === 'string') {
              pushUniqueAnchor(files, safeText(parsed.edits[e].path), 30);
            }
          }
        }
        for (var c = 0; c < CMD_ARG_KEYS.length; c++) {
          var cmdVal = parsed[CMD_ARG_KEYS[c]];
          if (typeof cmdVal === 'string') pushUniqueAnchor(commands, safeText(cmdVal), 12);
          else if (Array.isArray(cmdVal) && cmdVal.length) pushUniqueAnchor(commands, safeText(cmdVal.join(' ')), 12);
        }
      } else if (name.indexOf('shell') !== -1 || name.indexOf('exec') !== -1 || name.indexOf('command') !== -1) {
        pushUniqueAnchor(commands, safeText(argText.slice(0, 180)), 12);
      }
    }
  }
  if (!files.length && !commands.length) return '';
  var parts = ['\n\n## Workspace anchors (files & commands)\n'];
  if (files.length) parts.push('- Touched/inspected files: ' + files.join(', '));
  if (commands.length) parts.push('- Recent commands: ' + commands.join(' | '));
  return parts.join('\n');
}

export function buildCompactionSummary(input, rawOptions, summaryLimit) {
  var intro = LOCAL_HANDOFF_INTRO;
  var limit = Math.max(1024, Math.min(LOCAL_SUMMARY_MAX, Number.isFinite(summaryLimit) ? Math.floor(summaryLimit) : LOCAL_SUMMARY_MAX));
  var asked = [];
  var evidence = [];
  var omitted = 0;
  var lastReply = null;
  var redact = buildRedactor(normalizeConfig(rawOptions));
  function excerpt(text, maxLength, keepDiagnostics) {
    var clean = redactRefs(text.trim());
    var safe = redact ? redact(clean) : clean;
    return keepDiagnostics ? summaryExcerptWithDiagnostics(safe, maxLength) : summaryExcerpt(safe, maxLength);
  }
  function collect(item) {
    if (!object(item)) return;
    if (item.type === 'compaction' || item.type === 'compaction_summary') {
      var prior = compactionItemText(item).trim();
      if (prior.indexOf(intro) === 0) prior = prior.slice(intro.length);
      if (prior) asked.push(prior);
    } else if (item.role === 'user') {
      var text = readableText(item).trim();
      // Keep the original task with its instructions, but reserve the first and last slots for requests or summaries.
      var context = parseUserContext(text);
      if (context.text && !matchesCompactionPrompt(context.text)) asked.push(text);
    } else if (item.role === 'assistant' || item.type === 'agent_message') {
      if (readableText(item).trim()) {
        lastReply = item;
        evidence.push(item);
      }
    } else if (item.type === 'reasoning' || isPairedToolCall(item) || isServerSearch(item) || own(CALL_OUTPUTS, item.type)) {
      evidence.push(item);
    }
  }
  if (typeof input === 'string') collect({ role: 'user', content: input });
  if (Array.isArray(input)) {
    for (var index = 0; index < input.length; index++) {
      var item = input[index];
      var inner = checkpointText(item);
      if (inner !== null) {
        var records = checkpointRecords(inner);
        for (var row = 0; row < records.length; row++) {
          var archived = records[row].item;
          if (Number.isSafeInteger(archived.omitted_records) && archived.omitted_records > 0) omitted += archived.omitted_records;
          else collect(archived);
        }
      } else collect(item);
    }
  }

  var heading = intro + (omitted ? omitted + ' archived records omitted for space.\n\n' : '')
    + "## The user's messages and earlier summaries\n\n";
  var anchorsBlock = extractWorkspaceAnchors(evidence, redact);
  var maxAnchorBudget = Math.min(4096, Math.floor(limit / 6));
  if (anchorsBlock.length > maxAnchorBudget) anchorsBlock = summaryExcerpt(anchorsBlock, maxAnchorBudget);
  var replyLimit = Math.min(20000, Math.max(256, Math.floor(limit / 4)));
  var reply = lastReply ? '\n\n## The last reply\n\n' + excerpt(readableText(lastReply), replyLimit) : '';
  var available = Math.max(0, limit - heading.length - reply.length - anchorsBlock.length);
  var lines = [];
  var evidenceBudget = Math.floor(available / 3);
  for (var pos = evidence.length - 1; pos >= 0 && evidenceBudget > 128; pos--) {
    var entry = evidence[pos];
    if (entry === lastReply) continue;
    var label = (entry.role || entry.type) + (entry.call_id ? ' ' + entry.call_id : '') + ': ';
    var detail = excerpt(
      evidenceText(entry, redact),
      Math.min(2048, evidenceBudget - label.length - 1),
      own(CALL_OUTPUTS, entry.type),
    );
    if (!detail) continue;
    lines.push(label + detail);
    evidenceBudget -= label.length + detail.length + 1;
  }
  var history = lines.length ? '\n\n## Recent decisions and tool evidence\n\n' + lines.reverse().join('\n') : '';
  available -= history.length;
  var first = asked.length ? excerpt(asked[0], asked.length > 1 ? Math.floor(available / 2) : available) : '';
  available -= first.length;
  var latestHeading = '\n\n## Latest user request\n\n';
  var latest = asked.length > 1 ? latestHeading + excerpt(asked[asked.length - 1], available - latestHeading.length) : '';
  available -= latest.length;
  var recent = [];
  for (var cursor = asked.length - 2; cursor > 0 && available > 32; cursor--) {
    var request = excerpt(asked[cursor], available - 2);
    recent.push('\n\n' + request);
    available -= request.length + 2;
  }
  return heading + first + recent.reverse().join('') + anchorsBlock + history + reply + latest;
}

function extractMediaFromArray(blocks, attachments) {
  var changed = false;
  var mapped = blocks.map(function (block) {
    if (!mediaBlock(block)) return block;
    changed = true;
    var index = attachments.length;
    // Keep the original API content block, including inline image/file bytes.
    attachments.push(block);
    return { type: block.type, archived_attachment_index: index };
  });
  return changed ? mapped : blocks;
}

function archivedItem(item, attachments) {
  var result = item;
  if ((message(item) || item.type === 'agent_message') && Array.isArray(item.content)) {
    var nextContent = extractMediaFromArray(item.content, attachments);
    if (nextContent !== item.content) {
      var msgCopy = clone(item);
      msgCopy.content = nextContent;
      result = msgCopy;
    }
  } else if (object(item) && own(CALL_OUTPUTS, item.type) && Array.isArray(item.output)) {
    var nextOutput = extractMediaFromArray(item.output, attachments);
    if (nextOutput !== item.output) {
      var outCopy = clone(item);
      outCopy.output = nextOutput;
      result = outCopy;
    }
  }
  return cleanArchivedValue(result, 0);
}

function checkpointRecords(inner) {
  var records = [];
  var lines = inner.split('\n');
  for (var i = 0; i < lines.length; i++) {
    var raw = lines[i];
    if (!raw) continue;
    try {
      var parsed = JSON.parse(raw);
      var record = object(parsed) && own(parsed, 'item') ? parsed : { item: parsed };
      if (object(record.item)) records.push(record);
    } catch (error) {}
  }
  return records;
}

export function checkpoint(items, options) {
  var priorCheckpoints = options && options.priorCheckpoints || 0;
  var sourceId = options && options.sourceId || ('c' + (priorCheckpoints + 1));
  var records = [];
  var nestedAttachments = [];
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var inner = checkpointText(item);
    if (inner !== null) {
      var prior = checkpointRecords(inner);
      for (var j = 0; j < prior.length; j++) {
        var priorRecord = prior[j];
        var priorSource = typeof priorRecord.source === 'string' && priorRecord.source
          ? priorRecord.source
          : (typeof priorRecord.checkpoint === 'string' ? priorRecord.checkpoint + ':' + j : 'c1:' + j);
        records.push(JSON.stringify({ index: records.length, source: priorSource, item: priorRecord.item }));
      }
      continue;
    }
    records.push(JSON.stringify({
      index: records.length,
      source: sourceId + ':' + i,
      item: archivedItem(item, nestedAttachments),
    }));
  }
  var text = CHECKPOINT_HEADER + redactRefs(records.join('\n')) + CHECKPOINT_FOOTER;
  return {
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text: text }].concat(nestedAttachments),
  };
}

// Process histories on either side of an instruction without moving it into a checkpoint.
export function historyRanges(input, splitCheckpoints, exchanges) {
  var counts = Object.create(null);
  var seenAgents = Object.create(null);
  var ranges = [];
  var pending = new Set();
  var groupStart = 0;
  var start = 0;
  for (var i = 0; i < input.length; i++) {
    var key = developerMessageKey(input[i]);
    if (key !== null) counts[key] = (counts[key] || 0) + 1;
  }
  for (i = 0; i < input.length; i++) {
    var item = input[i];
    if (!object(item)) continue;
    // Pin the whole call group when an instruction falls between a call and its output.
    if (!pending.size) groupStart = i;
    if (isPairedToolCall(item)) pending.add(callId(item));
    if (isPairedToolOutput(item)) pending.delete(callId(item));
    var agentsKey = agentsInstructionKey(item);
    var preserveAgents = agentsKey !== null && !seenAgents[agentsKey];
    if (agentsKey !== null) seenAgents[agentsKey] = true;
    if (item.type === 'additional_tools' || item.type === 'compaction' || item.type === 'compaction_summary'
      || compactedSummary(item) !== null
      || (splitCheckpoints && isCheckpoint(item))
      || (exchanges && exchanges.has(i))
      || preserveAgents
      || (protectedMessage(item) && (i === start || !isRepeatedDeveloper(item, counts)))) {
      if (start < groupStart) ranges.push({ start: start, end: groupStart });
      start = i + 1;
    }
    if (start > groupStart) start = i + 1;
  }
  if (start < input.length) ranges.push({ start: start, end: input.length });
  return ranges;
}

/** Fold complete model turns without moving instructions or splitting tool pairs. */
export function foldResponsesInput(input, rawOptions) {
  if (!Array.isArray(input)) return null;
  var options = normalizeConfig(rawOptions);
  var force = object(rawOptions) && rawOptions.force === true;
  var before = countModelTurns(input);
  var threshold = force ? options.maxRetainedTurns + 1 : options.triggerTurns;
  if (before < threshold) return null;
  input = sanitizeCheckpoints(input);
  var exchanges = recentExchanges(input);
  var tailStart = safeFoldCut(input, options.maxRetainedTurns);
  exchanges.forEach(function (index) {
    if (index >= tailStart) exchanges.delete(index);
  });
  var ranges = historyRanges(input, true, exchanges);
  var priorCheckpoints = input.filter(isCheckpoint).length;
  var output = input.slice();
  var keep = options.maxRetainedTurns;
  var foldedItems = 0;
  for (var i = ranges.length - 1; i >= 0; i--) {
    var start = ranges[i].start;
    var segment = input.slice(start, ranges[i].end);
    var turns = countModelTurns(segment);
    var cut = turns > keep ? safeFoldCut(segment, keep) : 0;
    keep = Math.max(0, keep - turns);
    if (!cut) continue;
    var checkpointStart = start;
    while (checkpointStart > 0 && isCheckpoint(input[checkpointStart - 1])
      && input[checkpointStart - 1].content.length === 1) checkpointStart--;
    var records = input.slice(checkpointStart, start + cut);
    output.splice(checkpointStart, records.length, checkpoint(records, { priorCheckpoints: priorCheckpoints }));
    foldedItems += cut;
    if (countModelTurns(output) < threshold) break;
  }
  // When calls straddle instructions, archive both ends in place up to a verified pair boundary.
  if (countModelTurns(output) >= threshold) {
    var stop = safeFoldCut(output, options.maxRetainedTurns);
    var preserved = recentExchanges(output);
    for (i = 0; i < stop; i++) {
      if (preserved.has(i)) continue;
      if (!isModelItem(output[i]) && !own(CALL_OUTPUTS, output[i].type)) continue;
      output[i] = checkpoint([output[i]], { sourceId: 'c' + (priorCheckpoints + 1) + ':' + i });
      foldedItems++;
    }
  }
  if (!foldedItems) return null;
  var after = countModelTurns(output);
  return {
    input: output,
    beforeTurns: before,
    afterTurns: after,
    retainedTurns: after,
    foldedItems: foldedItems,
    epoch: priorCheckpoints + 1,
  };
}

// Use the same call IDs and output types for preflight and fold boundaries.
export function completeToolPairs(input, safe) {
  var pending = Object.create(null);
  var seen = Object.create(null);
  var pendingCount = 0;
  for (var i = 0; i < input.length; i++) {
    var item = input[i];
    if (!object(item)) return false;
    if (safe) safe[i] = pendingCount === 0;
    if (isServerSearch(item)) continue;
    if (isPairedToolCall(item)) {
      var id = callId(item);
      if (!id || own(seen, id)) return false;
      seen[id] = true;
      pending[id] = item.type;
      pendingCount++;
    } else if (own(CALL_OUTPUTS, item.type)) {
      var outputId = callId(item);
      if (!outputId || pending[outputId] !== CALL_OUTPUTS[item.type]) return false;
      if (!validToolResult(item)) return false;
      delete pending[outputId];
      pendingCount--;
    }
  }
  if (safe) safe[input.length] = pendingCount === 0;
  return pendingCount === 0;
}

export function safeFoldCut(input, keep) {
  var safe = [];
  if (!completeToolPairs(input, safe) || !input.every(validItem)) return null;
  var flags = input.map(isModelItem);
  var suffixTurns = [];
  suffixTurns[input.length] = 0;
  for (var i = input.length - 1; i >= 0; i--) {
    suffixTurns[i] = suffixTurns[i + 1] + (flags[i] && !flags[i + 1] ? 1 : 0);
  }
  var cut = 0;
  while (cut < input.length && suffixTurns[cut] > keep) cut++;
  while (cut < input.length && !safe[cut] && !flags[cut]) cut++;
  while (cut > 0 && (!safe[cut] || (flags[cut - 1] && flags[cut]))) cut--;
  return suffixTurns[cut] < suffixTurns[0] ? cut : 0;
}

function cacheIdentity(key, epoch) {
  // A deterministic, bounded cache label. This is not a security primitive.
  var a = 2166136261;
  var b = 2246822519;
  for (var i = 0; i < key.length; i++) {
    a = Math.imul(a ^ key.charCodeAt(i), 16777619) >>> 0;
    b = Math.imul(b ^ key.charCodeAt(i), 3266489917) >>> 0;
  }
  return 'pirten-continuation-' + ('00000000' + a.toString(16)).slice(-8) + ('00000000' + b.toString(16)).slice(-8) + '-' + epoch;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteralCaseInsensitive(text, term, replacement) {
  var lower = text.toLowerCase();
  var needle = term.toLowerCase();
  if (lower.indexOf(needle) === -1) return text;
  if (lower.length !== text.length) {
    return text.replace(new RegExp(escapeRegExp(term), 'gi'), function () { return replacement; });
  }
  var out = '';
  var pos = 0;
  var idx = lower.indexOf(needle, pos);
  while (idx !== -1) {
    out += text.slice(pos, idx) + replacement;
    pos = idx + needle.length;
    idx = lower.indexOf(needle, pos);
  }
  return out + text.slice(pos);
}

function compileCustomRules(patterns) {
  var rules = [];
  for (var i = 0; i < patterns.length; i++) {
    try {
      rules.push({
        label: patterns[i].label || 'CUSTOM',
        regex: new RegExp(patterns[i].pattern, patterns[i].flags),
        replacement: patterns[i].replacement,
      });
    } catch (error) {
      // Ignore invalid user regex entries so one bad rule cannot block requests.
    }
  }
  return rules;
}

function contentGuardRules(options) {
  var rules = [];
  for (var i = 0; i < CONTENT_GUARD_RULES.length; i++) {
    rules.push({
      label: CONTENT_GUARD_RULES[i].label,
      regex: new RegExp(CONTENT_GUARD_RULES[i].regex.source, CONTENT_GUARD_RULES[i].regex.flags),
      replacement: CONTENT_GUARD_RULES[i].replacement,
    });
  }
  var custom = compileCustomRules(options.contentGuardPatterns);
  for (var j = 0; j < custom.length; j++) {
    rules.push({ label: custom[j].label || 'CUSTOM', regex: custom[j].regex, replacement: custom[j].replacement });
  }
  return rules;
}

var PLACEHOLDER_RE = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g;
var CLIENT_TEMPLATE_PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
var SENSITIVE_KEY_RE = /(?:^|[_-])(?:secret[_-]?access[_-]?key|api[_-]?key(?:[_-]?id)?|access[_-]?key(?:[_-]?id)?|secret[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|ssh[_-]?key|pgp[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|csrf[_-]?token|api[_-]?secret|client[_-]?secret|app[_-]?secret|webhook[_-]?secret|token|secret|pass(?:word|phrase|wd|code)?|pwd|credential|credentials|cookie|cookies|auth(?:orization|entication)?|oauth|bearer|login|signin|jwt|otp|totp)$/i;
var MASKED_AUTH_HEADER = '[REDACTED]';

function splitPlaceholders(text) {
  var parts = [];
  var last = 0;
  PLACEHOLDER_RE.lastIndex = 0;
  var match;
  while ((match = PLACEHOLDER_RE.exec(text)) !== null) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    parts.push({ placeholder: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return parts;
}

function onlyPlaceholders(text) {
  if (typeof text !== 'string' || text.indexOf('{{') === -1) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  return text.replace(PLACEHOLDER_RE, '').trim() === '';
}

function neutralizeClientPlaceholders(text) {
  if (typeof text !== 'string' || text.indexOf('{{') === -1) return text;
  var parts = splitPlaceholders(text);
  var out = '';
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].placeholder !== undefined) out += parts[i].placeholder;
    else out += parts[i].text.replace(CLIENT_TEMPLATE_PLACEHOLDER_RE, '<$1>');
  }
  return out;
}

function recordHit(hits, path, rule, length) {
  if (hits && hits.length < 5) hits.push(path + ' ' + rule + '(' + length + ')');
}

function buildRedactor(options, hits) {
  var guardRedact = options.contentGuardMode === 'redact';
  var custom = compileCustomRules(options.redactPatterns);
  var rules = custom.slice();
  if (options.redactSecrets) {
    for (var ri = 0; ri < SECRET_RULES.length; ri++) rules.push(SECRET_RULES[ri]);
  }
  if (guardRedact) {
    var guard = contentGuardRules(options);
    for (var gi = 0; gi < guard.length; gi++) rules.push(guard[gi]);
  }
  var terms = [];
  for (var ti = 0; ti < options.redactTerms.length; ti++) {
    terms.push({ text: options.redactTerms[ti], label: 'TERM', replacement: '[REDACTED_TERM]' });
  }
  if (guardRedact) {
    for (var gti = 0; gti < options.contentGuardTerms.length; gti++) {
      terms.push({ text: options.contentGuardTerms[gti], label: 'GUARD_TERM', replacement: ' ' });
    }
  }
  terms.sort(function (a, b) { return b.text.length - a.text.length; });
  if (rules.length === 0 && terms.length === 0) return neutralizeClientPlaceholders;
  var protectedPlaceholder = function (text) {
    var markers = text.match(PLACEHOLDER_RE);
    return markers ? markers.join(' ') : MASKED_AUTH_HEADER;
  };
  var redactHeaders = function (text, path) {
    if (!/(?:authorization|cookie|x[-_](?:goog[-_])?api[-_]?key|api[-_]?key|x[-_](?:auth|access|session|refresh|csrf)[-_]token)/i.test(text)) return text;
    var continued = false;
    return text.split(/(\r?\n)/).map(function (line) {
      if (!line || line === '\r' || line === '\n') return line;
      var field = AUTH_HEADER_FIELD_RE.exec(line);
      var setter = field ? null : AUTH_HEADER_SETTER_RE.exec(line);
      if (!continued && !field && !setter) return line;
      var anchor = field || setter;
      var value = anchor ? line.slice(anchor.index + anchor[0].length) : line;
      continued = !value.trim() || /[+\\(]\s*$/.test(value);
      recordHit(hits, path, 'HEADER', line.length);
      return protectedPlaceholder(line);
    }).join('');
  };
  var redactHeaderFields = function (record, path) {
    if (!object(record)) return record;
    var keys = Object.keys(record);
    var sensitive = function (key) {
      return AUTH_HEADER_KEY_RE.test(key) && record[key] !== null && typeof record[key] !== 'boolean';
    };
    if (!keys.some(sensitive)) return record;
    var cleaned = {};
    var index = 0;
    for (var n = 0; n < keys.length; n++) {
      var key = keys[n];
      if (!sensitive(key)) {
        cleaned[key] = record[key];
        continue;
      }
      var raw = typeof record[key] === 'string' ? record[key] : JSON.stringify(record[key]);
      recordHit(hits, path, 'HEADER', raw.length);
      var masked = protectedPlaceholder(raw);
      if (masked === MASKED_AUTH_HEADER) continue;
      var label;
      do {
        index++;
        label = MASKED_AUTH_HEADER + index;
      } while (own(record, label));
      cleaned[label] = masked;
    }
    return cleaned;
  };
  var redactHeadersInJson = function (text, path) {
    if (!/^\s*[\[{]/.test(text) || !/authorization/i.test(text)) return undefined;
    var changed = false;
    try {
      var parsed = JSON.parse(text, function (key, value) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          if (key === 'properties') return value;
          var masked = redactHeaderFields(value, path);
          if (masked !== value) changed = true;
          return masked;
        }
        if (typeof value !== 'string' || AUTH_HEADER_KEY_RE.test(key)) return value;
        var next = redactHeaders(value, path);
        if (next !== value) changed = true;
        return next;
      });
      return changed ? JSON.stringify(parsed) : text;
    } catch (error) {
      return undefined;
    }
  };
  var redactSegment = function (segment, path) {
    for (var j = 0; j < rules.length; j++) {
      try {
        var rule = rules[j];
        rule.regex.lastIndex = 0;
        var result = segment.replace(rule.regex, rule.replacement);
        if (result !== segment && hits && hits.length < 5) {
          rule.regex.lastIndex = 0;
          var match = rule.regex.exec(segment);
          if (match) {
            var label = rule.label || 'CUSTOM';
            var length = match[0].length;
            if (typeof rule.replacement === 'string') {
              for (var ref of rule.replacement.matchAll(/\$(\d)/g)) length -= (match[ref[1]] || '').length;
            }
            recordHit(hits, path, label, length);
          }
        }
        segment = result;
      } catch (error) {
        // Leave text untouched if a custom rule fails at runtime.
      }
    }
    for (var k = 0; k < terms.length; k++) {
      var term = terms[k];
      var replaced = replaceLiteralCaseInsensitive(segment, term.text, term.replacement);
      if (replaced !== segment) recordHit(hits, path, term.label, term.text.length);
      segment = replaced;
    }
    return segment;
  };
  var redactPlaceholderPrefix = function (chunk, path) {
    return chunk.replace(PLACEHOLDER_SECRET_KEY_RE, function (match, lead, open, key, close, sep, valueOpen) {
      recordHit(hits, path, 'VALUE', match.length - lead.length);
      if (!open) return lead + '[REDACTED]';
      return lead + open + '[REDACTED]' + close + sep + valueOpen;
    });
  };
  return function redactText(text, path) {
    if (typeof text !== 'string') return text;
    text = neutralizeClientPlaceholders(text);
    if (text.length < 5 && !custom.length && !terms.length && !guardRedact) return text;
    var inner = checkpointBody(text);
    if (inner !== null) {
      return mapCheckpointText(text, inner, function (entry, index) {
        return redactValue(entry, redactText, false, hits, hits && path + '.records[' + index + ']', undefined, options.redactSecrets);
      }, function (raw) { return redactText(raw, path); });
    }
    if (options.redactSecrets && /(?:authorization|cookie|x[-_](?:goog[-_])?api[-_]?key|api[-_]?key|x[-_](?:auth|access|session|refresh|csrf)[-_]token)/i.test(text)) {
      var structured = redactHeadersInJson(text, path);
      text = structured === undefined ? redactHeaders(text, path) : structured;
    }
    if (options.redactSecrets) {
      text = redactEncodedSecrets(text, path, redactSegment);
    }
    if (text.indexOf('{{') === -1) return redactSegment(text, path);
    var parts = splitPlaceholders(text);
    var next = '';
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].placeholder !== undefined) {
        next += parts[i].placeholder;
        continue;
      }
      var chunk = parts[i].text;
      if (options.redactSecrets && i + 1 < parts.length && parts[i + 1].placeholder !== undefined) {
        chunk = redactPlaceholderPrefix(chunk, path);
      }
      next += redactSegment(chunk, path);
    }
    return next;
  };
}

function redactEncodedSecrets(text, path, redactSegment) {
  var changed = false;
  text = text.replace(/[A-Za-z0-9+/=_-]{40,}/g, function (token) {
    if (token.length > 12000) return token;
    var decoded = decodeEncodedText(token);
    if (!decoded) return token;
    var cleaned = redactSegment(decoded, path);
    if (cleaned === decoded) return token;
    changed = true;
    return '[REDACTED]';
  });
  try {
    var decodedUrl = decodeURIComponent(text);
    if (decodedUrl !== text) {
      var cleanedUrl = redactSegment(decodedUrl, path);
      if (cleanedUrl !== decodedUrl) {
        changed = true;
        text = '[REDACTED]';
      }
    }
  } catch (error) {}
  return changed ? text : text;
}

function decodeEncodedText(token) {
  if (/^[0-9A-Fa-f]+$/.test(token) && token.length % 2 === 0) {
    var hex = '';
    for (var i = 0; i < token.length; i += 2) hex += String.fromCharCode(parseInt(token.slice(i, i + 2), 16));
    return hex;
  }
  var normalized = token.replace(/-/g, '+').replace(/_/g, '/');
  if (normalized.length % 4 === 1) return '';
  normalized += '='.repeat((4 - normalized.length % 4) % 4);
  try {
    return atob(normalized);
  } catch (error) {
    return '';
  }
}

var REDACT_SKIP_KEYS = {
  type: true, role: true, model: true, id: true, call_id: true,
  previous_response_id: true, conversation: true,
  prompt_cache_key: true, encrypted_content: true, encrypted_function_args: true,
  installation_id: true, 'x-codex-installation-id': true,
  internal_chat_message_metadata_passthrough: true, signature: true,
  thoughtSignature: true, thought_signature: true, tool_call_id: true,
  file_id: true, output_file_id: true, image_file_id: true,
  session_id: true, thread_id: true, conversation_id: true, parent_thread_id: true,
  parent_session_id: true, turn_id: true, root_turn_id: true, window_id: true,
  'session-id': true, 'thread-id': true, 'conversation-id': true,
  'x-session-id': true, 'x-thread-id': true, 'x-conversation-id': true,
  'x-session-affinity': true, 'x-codex-parent-thread-id': true,
  'x-codex-window-id': true, 'x-codex-turn-state': true,
  'x-codex-turn-metadata': true, 'x-client-request-id': true,
  'x-opencode-session': true,
};

var DIAGNOSTIC_FIELDS = new Set(['input', 'output', 'content', 'text', 'instructions', 'arguments', 'tools',
  'additional_tools', 'metadata', 'client_metadata', 'name', 'description', 'parameters', 'summary', 'reasoning']);

function redactValue(value, redactText, scanIds, hits, path, parentKey, redactSecrets = true) {
  if (typeof value === 'string') return redactText(value, path);
  if (Array.isArray(value)) {
    var changed = false;
    var list = value.map(function (entry, index) {
      var next = redactValue(entry, redactText, scanIds, hits, hits && path + '[' + index + ']', undefined, redactSecrets);
      if (next !== entry) changed = true;
      return next;
    });
    return changed ? list : value;
  }
  if (!object(value)) return value;
  var copy = null;
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (own(REDACT_SKIP_KEYS, key) && !(scanIds && key === 'id')) continue;
    var field = hits && (path ? path + '.' : '') + (DIAGNOSTIC_FIELDS.has(key) ? key : '*');
    if (redactSecrets && parentKey !== 'properties' && AUTH_HEADER_KEY_RE.test(key) && value[key] !== null && typeof value[key] !== 'boolean') {
      if (hits) recordHit(hits, field, 'HEADER', typeof value[key] === 'string' ? value[key].length : JSON.stringify(value[key]).length);
      if (!copy) copy = clone(value);
      delete copy[key];
      continue;
    }
    if (redactSecrets && parentKey !== 'properties' && SENSITIVE_KEY_RE.test(key)) {
      var sensitive = value[key];
      if (sensitive !== null && typeof sensitive !== 'boolean' && !(typeof sensitive === 'string' && onlyPlaceholders(sensitive))) {
        if (hits) recordHit(hits, field, 'VALUE', typeof sensitive === 'string' ? sensitive.length : JSON.stringify(sensitive).length);
        if (!copy) copy = clone(value);
        delete copy[key];
      }
      continue;
    }
    var childScanIds = scanIds || key === 'arguments'
      || (key === 'input' && typeof value.type === 'string' && value.type !== 'message');
    var next = redactValue(value[key], redactText, childScanIds, hits, field, key, redactSecrets);
    if (next === value[key]) continue;
    if (!copy) copy = clone(value);
    copy[key] = next;
  }
  return copy || value;
}

function redactBody(body, options, hits) {
  var redactText = buildRedactor(options, hits);
  if (!redactText) return { body: body, changed: false };
  var next = redactValue(body, redactText, false, hits, '', undefined, options.redactSecrets);
  return { body: next, changed: next !== body };
}

export function redactResponsesBody(body, rawOptions, hits) {
  var options = normalizeConfig(rawOptions);
  if (!options.enabled || !object(body)) {
    return { body: body, changed: false };
  }
  return redactBody(body, options, hits);
}

function buildContentGuardInspector(options, hits) {
  var rules = contentGuardRules(options);
  var terms = options.contentGuardTerms.slice().sort(function (a, b) { return b.length - a.length; });
  return function inspectText(text, path) {
    if (typeof text !== 'string') return text;
    for (var i = 0; i < rules.length; i++) {
      try {
        var rule = rules[i];
        rule.regex.lastIndex = 0;
        var match = rule.regex.exec(text);
        rule.regex.lastIndex = 0;
        if (match && match[0].length) recordHit(hits, path, rule.label, match[0].length);
      } catch (error) {}
    }
    for (var k = 0; k < terms.length; k++) {
      if (replaceLiteralCaseInsensitive(text, terms[k], ' ') !== text) {
        recordHit(hits, path, 'GUARD_TERM', terms[k].length);
      }
    }
    return text;
  };
}

export function inspectResponsesBody(body, rawOptions) {
  var options = normalizeConfig(rawOptions);
  var hits = [];
  if (!options.enabled || !object(body) || options.contentGuardMode !== 'block') return { hits };
  var inspectText = buildContentGuardInspector(options, hits);
  redactValue(body, inspectText, false, hits, '', undefined, false);
  return { hits };
}

/** Magpie onProvider: return undefined to keep the original outbound body. */
export function onProvider(body, ctx) {
  try {
    var options = normalizeConfig(ctx && ctx.options);
    if (!options.enabled || !object(ctx) || ctx.protocol !== 'responses') return undefined;
    if (!object(ctx.provider) || options.providerIds.indexOf(ctx.provider.id) === -1) return undefined;
    if (!object(body)) return undefined;
    var redacted = redactResponsesBody(body, options);
    var workingBody = redacted.body;
    if (Array.isArray(workingBody.input)) {
      var aligned = alignSharedPrefix(workingBody.input);
      if (aligned !== workingBody.input) {
        workingBody = clone(workingBody);
        workingBody.input = aligned;
        redacted = { body: workingBody, changed: true };
      }
    }
    var folded = Array.isArray(workingBody.input) ? foldResponsesInput(workingBody.input, options) : null;
    if (!folded) {
      var stripIds = options.stripContinuationFields && (own(workingBody, 'previous_response_id') || own(workingBody, 'conversation'));
      if (!redacted.changed && !stripIds) return undefined;
      var resultOnly = redacted.changed ? workingBody : clone(workingBody);
      if (stripIds) {
        delete resultOnly.previous_response_id;
        delete resultOnly.conversation;
      }
      return resultOnly;
    }
    var result = redacted.changed ? workingBody : clone(workingBody);
    result.input = folded.input;
    delete result.previous_response_id;
    delete result.conversation;
    if (options.rotatePromptCacheKey && typeof workingBody.prompt_cache_key === 'string') {
      result.prompt_cache_key = cacheIdentity(workingBody.prompt_cache_key, folded.epoch);
    }
    return result;
  } catch (error) {
    return undefined;
  }
}
