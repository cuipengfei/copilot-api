# Anthropic API Compatibility

This document describes compatibility with the official Anthropic Messages API across three upstream paths. For GitHub Copilot, `useMessagesApi` defaults to `true`: when the selected model advertises Messages support, the native Messages path is preferred; otherwise, routing selects an available Responses path, then Chat Completions. Native requests undergo local preprocessing, but upstream JSON responses and SSE event data are preserved. The conversion limitations below apply to the Chat Completions and Responses fallback paths, not to native Messages unless explicitly stated.

**Official API Reference**: https://platform.claude.com/docs/en/api/messages/create.md

---

## Request Parameters

### Supported Parameters

| Parameter | Type | Required | Default | Native Messages | Chat / Responses Fallback |
| --- | --- | --- | --- | --- | --- |
| `max_tokens` | `number` | ✅ | - | Forwarded | Mapped; Grok Responses omits the limit |
| `messages` | `MessageParam[]` | ✅ | - | Preprocessed, then forwarded | Converted |
| `model` | `string` | ✅ | - | Selected upstream model | Selected upstream model |
| `system` | `string \| TextBlockParam[]` | ❌ | - | Forwarded after normalization | Text blocks concatenated |
| `temperature` | `number` | ❌ | - | Forced to `1` | Chat: original value; Responses: `1`, omitted for Grok |
| `top_p` | `number` | ❌ | - | Dropped | Original value; omitted for Grok Responses |
| `top_k` | `number` | ❌ | - | Forwarded | Dropped |
| `stop_sequences` | `string[]` | ❌ | - | Forwarded | Chat: `stop`; Responses: dropped |
| `stream` | `boolean` | ❌ | `false` | Supported | Supported |
| `metadata` | `{ user_id?: string }` | ❌ | - | Forwarded | Chat: `user_id` maps to `user`; Responses: preserved, except Grok |
| `service_tier` | `"auto" \| "standard_only"` | ❌ | - | Forwarded | Dropped |
| `thinking` | `ThinkingConfigParam` | ❌ | Model-dependent | Normalized for model capabilities and tool choice | Chat: budget mapping; Responses: no direct mapping |
| `output_config.effort` | `"low" \| "medium" \| "high" \| "xhigh" \| "max"` | ❌ | Model-dependent | Normalized for model capabilities | Chat: `reasoning_effort`; Responses: overrides configured effort |
| `tool_choice` | `ToolChoice` | ❌ | `auto` | Forwarded; forced tool use affects thinking | Converted, including parallel-tool control |
| `tools` | `ToolUnion[]` | ❌ | - | Forwarded after preprocessing | Custom tools and conditional tool-search / web-search support |

### Parameter Details

#### `max_tokens`

- **Official**: Passed directly to the Messages API.
- **Our Implementation**:
  - Native Messages path: Passed as `max_tokens`.
  - Chat Completions fallback: Passed unchanged as `max_completion_tokens`.
  - Responses fallback: The translator preserves the original value as `max_output_tokens`, and Copilot's Responses sender enforces a minimum of `16` tokens for positive integers `1–15`.
  - Grok Responses requests: `max_output_tokens` is omitted, leaving the limit to the upstream default.

```json
{
  "max_tokens": 1024
}
```

The corresponding Chat field is `"max_completion_tokens": 1024`; the corresponding non-Grok Responses field is `"max_output_tokens": 1024`.

#### `temperature` and `top_p`

- **Official**: Both parameters are sent to the Messages API when supplied, subject to model restrictions.
- **Our Implementation**:
  - Native Messages path: Forces `temperature=1` and removes `top_p`.
  - Chat Completions fallback: Passes both original request values unchanged.
  - Responses fallback: Forces `temperature=1` and preserves `top_p` (using `null` when absent).
  - Grok Responses requests: Omits both fields.

#### `top_k` and `service_tier`

- Native Messages preserves and sends both fields unchanged.
- Chat Completions and Responses converters do not pass either field.

Field forwarding alone does not establish how every Copilot model honors these options; backend behavior across models has not been verified here.

#### `stop_sequences`

- **Official**: Passed directly to API
- **Our Implementation**:
  - Native Messages path: ✅ Forwarded unchanged.
  - Chat Completions fallback path: ✅ Passed as `stop`
  - Responses API fallback path: ❌ Not passed (silently dropped)

```json
// Official API
{
  "stop_sequences": ["END", "STOP"]
}

// Our translation to Chat Completions
{
  "stop": ["END", "STOP"]
}

// Our translation to Responses API
// stop_sequences is NOT included
```

#### `thinking` and `output_config.effort`

The request type accepts `thinking.type` values `enabled`, `disabled`, and `adaptive`, with optional `budget_tokens` and `display` fields.

Before path-specific handling, `applyClaudeNoToolsEffort` sets `output_config.effort` to `"low"` for requests whose `User-Agent` contains `claude` and that include no tools, overriding any explicit effort value.

- **Native Messages**: Models with adaptive-thinking support are rewritten to `thinking.type="adaptive"` when tool choice does not force tool use. On other requests, explicit `output_config.effort` takes precedence over configured effort, then is adjusted to the model's supported values. For models without adaptive thinking, an `adaptive` request is converted to `enabled` with a model-based budget; unsupported reasoning effort is removed. Forced tool choices (`any` or `tool`) prevent the adaptive rewrite, and remove `thinking` on non-adaptive models.
- **Chat Completions fallback**: A supplied thinking budget is mapped to `thinking_budget` and clamped to model capabilities. `output_config.effort` maps to `reasoning_effort`, subject to the converter's model-capability validation.
- **Responses fallback**: `thinking` is not directly mapped. Reasoning settings are generated separately: on requests not overridden by the Claude no-tools rule, the request's `output_config.effort` takes precedence over configured model effort and is mapped to a Responses effort value; absent an explicit effort, the model configuration is used.

```typescript
interface ThinkingConfigParam {
  type: "enabled" | "disabled" | "adaptive"
  budget_tokens?: number
  display?: string
}
```

#### `tool_choice`

`disable_parallel_tool_use` is supported in the request type.

- Native Messages preserves the option in `tool_choice`.
- Chat Completions fallback sets `parallel_tool_calls` to the inverse of an explicitly supplied boolean when translated tools are present; otherwise that field is omitted.
- Responses fallback sets `parallel_tool_calls = !tool_choice?.disable_parallel_tool_use`, so an absent option produces `true`.

For example, `{"type":"auto","disable_parallel_tool_use":true}` maps to `parallel_tool_calls: false` on both conversion paths. See [tool choice mappings](#tool_choice-mapping-details) for protocol-specific tool selection.

#### `tools`

- **Official**: Supports custom tools and server tools (bash, text_editor, web_search)
- **Our Implementation**: Supports custom tools. The native Messages path forwards tools after preprocessing; the fallback converters map custom tools to their upstream protocol. Server-side `web_search` has a separate, conditional route: a search model must be configured, every tool in the request must be a `web_search` server tool, and either Copilot Responses web search must be enabled or the configured search provider must be available. Unsupported or mixed-tool requests have the `web_search` server tools removed before ordinary processing. The Responses search route supports streaming and non-streaming replies and reconstructs `server_tool_use` / `web_search_tool_result` blocks when the result contains a query or sources. This does not establish general fallback support for `bash` or `text_editor` server tools.

```json
// Official API - Custom tool
{
  "tools": [
    {
      "name": "get_weather",
      "description": "Get weather info",
      "input_schema": {
        "type": "object",
        "properties": {
          "city": { "type": "string" }
        }
      }
    }
  ]
}

// Official API - Server tools (web_search requires the conditions above)
{
  "tools": [
    {
      "type": "bash_20250124",
      "name": "bash"
    },
    {
      "type": "text_editor_20250124",
      "name": "str_replace_editor"
    },
    {
      "type": "web_search_20250305",
      "name": "web_search",
      "max_uses": 5
    }
  ]
}
```

### Content Block Support

| Block Type | Native Messages | Chat / Responses Fallback |
| --- | --- | --- |
| `TextBlockParam` | Forwarded | Supported |
| `ImageBlockParam` | Subject to upstream capabilities | Base64 conversion; URL-source conversion is not supported |
| `ToolUseBlockParam` | Forwarded | Supported |
| `ToolResultBlockParam` | Forwarded | Text/image support; document support depends on the path and PDF capabilities; `search_result` is not converted |
| `ThinkingBlockParam` | Signature filtering before forwarding | Signature and model restrictions apply |
| `DocumentBlockParam` | Subject to upstream document/PDF support | Responses: base64 `input_file`; Chat: file content only with PDF support explicitly enabled |
| `SearchResultBlockParam` | Subject to upstream support | Not converted |
| `RedactedThinkingBlockParam` | Preserved in assistant history | Not converted |
| `ServerToolUseBlockParam` | Upstream response blocks preserved | Generated by the conditional web-search route, not general-purpose conversion |
| `WebSearchToolResultBlockParam` | Upstream response blocks preserved | Generated by the conditional web-search route, not general-purpose conversion |

Responses converts base64 documents, including documents inside tool results, to `input_file` with a filename from the title or `document.pdf`. Chat uses `file` content only when PDF support is enabled; without it, the document bytes are not sent and a text notice is used instead. For Copilot Chat, PDF file support requires an explicit per-model `supportPdf=true` setting; model metadata alone does not enable it. Rich tool-result content may be moved to a user message when the upstream tool-message format cannot accept it.

### Other Features

| Feature | Native Messages | Chat / Responses Fallback |
| --- | --- | --- |
| `cache_control` | Block-level markers preserved; system-block `scope` removed; top-level marker moved to the last cacheable message block | Anthropic block-level breakpoints are not preserved by conversion |
| `citations` | Upstream annotations preserved | No general document-citation conversion |

The native path removes the top-level `cache_control` field after attempting to move it to the last eligible text, image, tool-use, or tool-result block. An existing block marker is retained. Forwarding these markers does not guarantee a cache hit.

---

## Response Parameters

### Supported Response Fields

| Field | Type | Native Messages | Chat / Responses Fallback |
| --- | --- | --- | --- |
| `id` | `string` | Upstream value | Supported |
| `type` | `"message"` | Upstream value | Supported |
| `role` | `"assistant"` | Upstream value | Supported |
| `model` | `string` | Upstream value | Supported |
| `content` | `ContentBlock[]` | Upstream blocks | Partial conversion |
| `stop_reason` | `StopReason` | Upstream value | Limited mapping |
| `stop_sequence` | `string \| null` | Upstream value | Always `null` |
| `usage` | `Usage` | Upstream fields | Partial conversion |

### Response Content Blocks

| Block Type | Native Messages | Chat / Responses Fallback |
| --- | --- | --- |
| `TextBlock` | Preserved | Supported |
| `ThinkingBlock` | Preserved | Supported |
| `ToolUseBlock` | Preserved | Supported |
| `RedactedThinkingBlock` | Preserved | Not generated by conversion |
| `ServerToolUseBlock` | Preserved | Conditional web-search route |
| `WebSearchToolResultBlock` | Preserved | Conditional web-search route |

### `stop_reason` Values

| Value | Official | Native Messages | Chat / Responses Fallback |
| --- | --- | --- | --- |
| `end_turn` | ✅ | Preserved when upstream supplies it | Supported |
| `max_tokens` | ✅ | Preserved when upstream supplies it | Supported |
| `stop_sequence` | ✅ | Preserved when upstream supplies it | Not generated |
| `tool_use` | ✅ | Preserved when upstream supplies it | Supported |
| `pause_turn` | ✅ | Preserved when upstream supplies it | Not mapped |
| `refusal` | ✅ | Preserved when upstream supplies it | Not mapped |

**Conversion-path note**: Chat finish reasons `stop` and `content_filter` map to `end_turn`; Responses content-filter incompletion also maps to `end_turn`. Neither converter produces `stop_reason="stop_sequence"`, and converted `stop_sequence` is always `null`, even when Chat receives stop sequences. Native JSON and SSE retain the upstream stop fields.

```json
// Official API response
{
  "id": "msg_123",
  "type": "message",
  "role": "assistant",
  "model": "claude-sonnet-4-20250514",
  "content": [
    {
      "type": "text",
      "text": "Hello!"
    }
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 10,
    "output_tokens": 5,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0,
    "service_tier": "standard"
  }
}
```

### `usage` Fields

| Field | Native Messages | Chat / Responses Fallback |
| --- | --- | --- |
| `input_tokens` | Upstream value | Uncached input tokens, calculated from upstream usage |
| `output_tokens` | Upstream value | Supported |
| `cache_creation_input_tokens` | Preserved when provided | Emitted when upstream provides cache-write statistics |
| `cache_read_input_tokens` | Preserved when provided | Emitted when upstream provides cache-read statistics |
| `service_tier` | Preserved when provided | Not generated by conversion |
| `cache_creation` | Preserved when provided | Not generated by conversion |
| `server_tool_use` | Preserved when provided | Generated by the conditional web-search route; not general-purpose conversion |

---

## Streaming Events

### Supported Events

| Event Type            | Status |
| --------------------- | ------ |
| `message_start`       | ✅     |
| `content_block_start` | ✅     |
| `content_block_delta` | ✅     |
| `content_block_stop`  | ✅     |
| `message_delta`       | ✅     |
| `message_stop`        | ✅     |
| `ping`                | ✅     |
| `error`               | ✅     |

Native Messages forwards upstream event names and data. The event and delta lists describe the standard events handled by the implementation, not a filter on native upstream content.

**Note**: `ping` events are generated by the handler layer (periodic keepalive) or forwarded from upstream (Native Messages and Responses paths), not by the translation layer.

### Delta Types

| Delta Type         | Status |
| ------------------ | ------ |
| `text_delta`       | ✅     |
| `thinking_delta`   | ✅     |
| `signature_delta`  | ✅     |
| `input_json_delta` | ✅     |

---

## Backend Limitations

Our implementation proxies to GitHub Copilot. Parameter forwarding differs by path and does not by itself establish backend support across every model.

| Parameter | Native Messages | Chat Completions Fallback | Responses Fallback |
| --- | --- | --- | --- |
| `temperature` | Forced to `1` | Original value | Forced to `1`; omitted for Grok |
| `top_p` | Removed | Original value | Original value or `null`; omitted for Grok |
| `top_k` | Preserved | Not passed | Not passed |
| `service_tier` | Preserved | Not passed | Not passed |

Actual backend handling remains model-dependent; this document does not claim that Copilot rejects `top_k` or `service_tier` on native requests.

---

## Full Request Example

```json
{
  "model": "claude-sonnet-4-20250514",
  "max_tokens": 4096,
  "messages": [
    {
      "role": "user",
      "content": "Hello, Claude!"
    }
  ],
  "system": "You are a helpful assistant.",
  "temperature": 0.7,
  "top_p": 0.9,
  "top_k": 40,
  "stream": true,
  "thinking": {
    "type": "enabled",
    "budget_tokens": 8000
  },
  "tools": [
    {
      "name": "get_weather",
      "description": "Get current weather",
      "input_schema": {
        "type": "object",
        "properties": {
          "location": { "type": "string" }
        },
        "required": ["location"]
      }
    }
  ],
  "tool_choice": {
    "type": "auto"
  },
  "metadata": {
    "user_id": "user-123"
  }
}
```

### What Gets Passed Through

| Field | Native Messages Path | Chat Completions Fallback | Responses Fallback |
| --- | --- | --- | --- |
| `max_tokens` | `max_tokens` unchanged | `max_completion_tokens` unchanged | `max_output_tokens` (min `16` on Copilot for `1–15`); omitted for Grok |
| `temperature` | Forced to `1` | Original value | Forced to `1`; omitted for Grok |
| `top_p` | Dropped | Original value | Original value or `null`; omitted for Grok |
| `top_k` | Preserved | Dropped | Dropped |
| `service_tier` | Preserved | Dropped | Dropped |
| `stop_sequences` | Preserved | `stop` | Dropped |
| `thinking` | Normalized for model capability and forced tool choice | Budget mapped to `thinking_budget` | No direct mapping |
| `output_config.effort` | `low` for Claude no-tools; otherwise explicit preferred, then normalized | `reasoning_effort` (`low` for Claude no-tools) | `low` for Claude no-tools; otherwise explicit preferred over model configuration |
| `tool_choice.disable_parallel_tool_use` | Preserved | Inverted when explicitly boolean and tools are present | Inverted; absent option gives `true` |

---

## Full Response Example

```json
{
  "id": "msg_abc123",
  "type": "message",
  "role": "assistant",
  "model": "claude-sonnet-4-20250514",
  "content": [
    {
      "type": "thinking",
      "thinking": "Let me analyze this request...",
      "signature": "abc123..."
    },
    {
      "type": "text",
      "text": "Hello! I'm Claude, an AI assistant."
    }
  ],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 25,
    "output_tokens": 150,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0
  }
}
```

---

## Behavioral Differences

Beyond parameter support, our implementation has behavioral differences that affect how messages are processed.

### System Prompt Concatenation

When `system` is an array of text blocks, the concatenation strategy differs:

| Path | Join Strategy |
|------|---------------|
| Native Messages | Blocks retained after normalization |
| Chat Completions | `\n\n` (paragraph separator) |
| Responses API | ` ` (single space) |

### thinking_budget Clamping

On the Chat Completions fallback path, the `budget_tokens` value is clamped to model capabilities:

```
final_budget = max(
  min(budget_tokens, model.max_thinking_budget, model.max_output_tokens - 1),
  model.min_thinking_budget ?? 1024
)
```

If `budget_tokens` is not provided or the model doesn't support thinking, the parameter is silently ignored.

### Metadata and Prompt Cache Keys (Responses API)

The Responses converter preserves `metadata`, including `user_id`; it does not parse `user_id` with a regular expression to derive a safety identifier or cache key. Grok Responses requests omit `metadata`.

`prompt_cache_key` comes from request-session context: the trimmed `rootSessionId`, or `sessionAffinity` when no root session ID is available. The current Responses converter sets this field only when the original request contains tools; the key may be `null` if session context is unavailable.

### tool_choice Mapping Details

| Anthropic Value | Chat Completions Fallback | Responses Fallback |
| --- | --- | --- |
| `auto` | `auto` | `auto` |
| `any` | `required` | `required` |
| `tool` (with name) | `{ type: "function", function: { name } }` | `{ type: "function", name }` |
| `tool` (no name) | Field omitted | `auto` |
| `none` | `none` | `none` |

Native Messages keeps the Anthropic tool-choice structure. Both fallback paths omit tool selection when no tools are translated. On Responses, forcing a recognized tool-search tool maps to `auto` instead of a function choice when tool-search mode is enabled (bridge tool names, plus Claude ToolSearch in native tool-search mode).

### tool_result Reordering (Chat Completions Path)

Within a user message, `tool_result` blocks are moved to the front and emitted as separate `tool` role messages before other content. This differs from the official API which preserves content order.

### Thinking Signature Requirement (Responses API)

Ordinary thinking history is converted to Responses reasoning only when a signature is present and contains `@`. The converter uses the final `@` to separate encrypted content from the reasoning ID. IDs longer than 64 characters cause that block to be omitted, with a warning log; non-Responses signatures are skipped with an informational log.

Compaction carriers are handled before ordinary reasoning. A recognized encoded compaction signature becomes a `compaction` item containing its original ID and encrypted content; it does not use the ordinary `@` reasoning-signature rule. Responses compaction output is carried back to Messages as a thinking block with empty text and an encoded signature for a later request.

### Consecutive Same-Role Messages

Official API documentation states:
> "Consecutive `user` or `assistant` turns in your request will be combined into a single turn."

The Chat Completions and Responses converters process each input message separately rather than combining consecutive same-role messages. Native Messages forwards the preprocessed message list and leaves any upstream turn combination to the Messages backend.

### Streaming Usage

For events generated by the Chat Completions and Responses converters, output usage is finalized in `message_delta`:

| Generated Event | `output_tokens` |
| --- | --- |
| `message_start` | `0` |
| `message_delta` (final) | Actual upstream count when available |

Native Messages preserves upstream usage in JSON and SSE, including any nonzero `message_start.output_tokens`; it is not subject to this conversion rule.

### Error Event Handling

**Chat Completions fallback**:
- Detected upstream failure or an interrupted stream produces a single Anthropic `error` event.
- Pending successful completion is discarded. Open content blocks are closed, and available usage may be sent with a null stop reason before the error; no successful `message_stop` terminal event follows the failure.
- Backend error details are used when available. Incomplete-stream and upstream-stream interruption failures use the generic retry message.

**Responses fallback**:
- Failure and error events retain the upstream error `message` in an Anthropic `api_error` event; no fixed explanatory prefix is added.
- Generic text is used only when the upstream message is unavailable.

**Native Messages**:
- Upstream SSE errors are forwarded unchanged. If the stream ends without `message_stop` or an upstream error, the handler sends a generic error event rather than synthesizing successful completion.

```json
{
  "type": "error",
  "error": {
    "type": "api_error",
    "message": "The response failed due to an unknown error."
  }
}
```

This example is the Responses failure fallback when no upstream error message is supplied.

### Tool Arguments Parsing (Non-Streaming)

The Chat Completions converter parses tool arguments with `JSON.parse()` without a local try/catch, so malformed upstream JSON can throw during non-streaming conversion. The Responses converter catches parse errors, logs a warning, and returns `{ raw_arguments: <original string> }` for malformed arguments instead. Native Messages returns upstream tool-use blocks without reparsing their input.

### `anthropic-beta` Header Behavior

On the Copilot execution path, the warmup small-model rewrite requires all of the following:

1. The selected runtime is not using token-based billing (`!runtime.tokenBasedBilling`).
2. The execution options do not preserve the selected model (`!preserveModel`).
3. The `anthropic-beta` header is present.
4. The request has no tools.
5. The request is not a compact request (`compactType === 0`).

Only then is the model replaced with the configured small model. Compact requests have a separate, configuration-controlled small-model rewrite.

Tool-result content merging is a separate legacy-billing behavior, not a consequence of the beta header. It runs only when `!runtime.tokenBasedBilling`, across eligible user messages with array content containing tool results plus text or supported attachments. It does not require a beta header or a Claude model. For a compact request, the final compact message is excluded; earlier eligible messages are still processed. The final message's cache marker is restored after processing.

### Function Call Whitespace Guard (Responses API Streaming)

In Responses API streaming, function call arguments are monitored for excessive consecutive whitespace characters (`\r`, `\n`, `\t`). If more than 20 consecutive whitespace characters are detected, the stream terminates with an error event.

### `usage.input_tokens` Semantics

On the conversion paths, upstream aggregate input usage is separated into uncached input, cache reads, and cache writes:

```text
input_tokens = raw_input_tokens - cache_read_tokens - cache_write_tokens
```

Chat Completions applies a lower bound of `0`; Responses uses the subtraction directly. Cache-read and cache-write fields are emitted when the upstream supplies those statistics. Native Messages preserves the upstream usage fields.

In Anthropic usage accounting, total input tokens are the sum of `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`; `input_tokens` alone is the uncached input count.

### Thinking Signature Filtering (Chat Completions Path, Claude Models)

In the Chat Completions path, Claude models filter out thinking blocks where the signature **contains** `@`:

```typescript
if (modelId.startsWith("claude")) {
  thinkingBlocks = thinkingBlocks.filter(
    (b) => !b.signature.includes("@")  // Filter out GPT-style signatures
  )
}
```

This is the inverse of the Responses API path which **requires** `@` in the signature.

---

## Version

- **Anthropic API Version**: `2023-06-01`
- **Document Updated**: 2026-12-26
