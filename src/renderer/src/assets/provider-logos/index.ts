// The desktop census also synthesizes chooser IDs for API-key methods.
const API_KEY_SUFFIX = /:api-key$/;

// An inline module has no directory for relative artwork. Use the same
// monogram as an unknown provider rather than failing the entire row.
const canResolveArtwork = URL.canParse("./", import.meta.url);

/**
 * Keep artwork local and independent of the plugin catalog. Vite bundles each
 * literal URL; callers never supply a path, and don't need an image loader.
 * Match the registry's login/storage IDs and unambiguous search aliases. A
 * custom provider or generic search term (e.g. "local") has no brand to infer.
 */
export function providerLogo(id: string): string | undefined {
	if (!canResolveArtwork) return undefined;
	const key = id.trim().toLowerCase().replace(API_KEY_SUFFIX, "");
	switch (key) {
		case "alibaba":
		case "qwen":
		case "dashscope":
		case "tongyi":
			return new URL("./alibaba.png", import.meta.url).href;
		case "anthropic":
		case "claude":
		case "sonnet":
		case "opus":
		case "haiku":
		case "anthropic-key":
		case "anthropic-api-key":
		case "claude-api-key":
			return new URL("./anthropic.png", import.meta.url).href;
		case "bedrock":
		case "aws":
		case "aws-bedrock":
		case "amazon-bedrock":
		case "claude-bedrock":
		case "bedrock-claude":
			return new URL("./bedrock.png", import.meta.url).href;
		case "brave":
			return new URL("./brave.png", import.meta.url).href;
		case "deepseek":
		case "ds":
			return new URL("./deepseek.png", import.meta.url).href;
		case "elevenlabs":
		case "eleven":
			return new URL("./elevenlabs.png", import.meta.url).href;
		case "exa":
			return new URL("./exa.png", import.meta.url).href;
		case "fal":
			return new URL("./fal.png", import.meta.url).href;
		case "google":
		case "gemini":
		case "aistudio":
		case "google-ai-studio":
		case "google-key":
		case "google-ai-ultra":
		case "ultra":
			return new URL("./google.png", import.meta.url).href;
		case "google-vertex":
		case "vertex":
		case "vertexai":
		case "vertex-ai":
		case "gcp":
		case "gcloud":
		case "google-vertex-key":
		case "vertex-key":
		case "vertex-api-key":
		case "google-vertex-sa":
		case "vertex-sa":
		case "service-account":
		case "gcp-sa":
			return new URL("./google-cloud.png", import.meta.url).href;
		case "keenable":
			return new URL("./keenable.png", import.meta.url).href;
		case "kimi":
		case "moonshot":
		case "k2":
		case "k3":
		case "kimi-code":
		case "kimi-key":
		case "kimi-api-key":
		case "kimi-wechat":
		case "kimi-cn":
		case "moonshot-cn":
		case "wechat":
			return new URL("./kimi.png", import.meta.url).href;
		case "llamacpp":
		case "llama-cpp":
		case "llama.cpp":
			return new URL("./llamacpp.png", import.meta.url).href;
		case "lmstudio":
		case "lm-studio":
			return new URL("./lmstudio.png", import.meta.url).href;
		case "meta-muse":
		case "muse":
		case "wonder":
		case "spark":
		case "meta":
		case "ember":
		case "meta-api":
		case "meta-model-api":
		case "meta-payg":
			return new URL("./meta.png", import.meta.url).href;
		case "mistral":
		case "mistralai":
		case "mistral-key":
		case "codestral":
		case "magistral":
			return new URL("./mistral.png", import.meta.url).href;
		case "ollama":
			return new URL("./ollama.png", import.meta.url).href;
		case "openai":
		case "gpt":
		case "chatgpt":
		case "codex":
		case "openai-device":
		case "openai-codex":
		case "openai-api-key":
		case "openai-api":
		case "openai-chat-key":
		case "openai-compatible":
		case "openai-key":
		case "openai-speech":
		case "openai-tts":
			return new URL("./openai.png", import.meta.url).href;
		case "openrouter":
		case "openrouter-key":
		case "openrouter-api-key":
		case "or":
		case "router":
			return new URL("./openrouter.png", import.meta.url).href;
		case "parallel":
			return new URL("./parallel.png", import.meta.url).href;
		case "perplexity":
			return new URL("./perplexity.png", import.meta.url).href;
		case "alibaba-token-plan":
		case "token-plan":
		case "tokenplan":
		case "qwencloud":
		case "alibaba-token-plan-oauth":
			return new URL("./qwencloud.png", import.meta.url).href;
		case "radient":
		case "radient-oauth":
		case "radient-pass":
		case "radient-key":
		case "radient-api-key":
			return new URL("./radient.png", import.meta.url).href;
		case "serpapi":
			return new URL("./serpapi.png", import.meta.url).href;
		case "tavily":
			return new URL("./tavily.png", import.meta.url).href;
		case "together":
		case "togetherai":
		case "together-ai":
			return new URL("./together.png", import.meta.url).href;
		case "typesafe":
		case "jev":
		case "typesafe-jev":
			return new URL("./typesafe.png", import.meta.url).href;
		case "vllm":
			return new URL("./vllm.png", import.meta.url).href;
		case "xai":
		case "x-ai":
		case "grok":
		case "xai-oauth":
			return new URL("./xai.png", import.meta.url).href;
		case "zai":
		case "glm":
		case "zhipu":
		case "bigmodel":
		case "z-ai":
		case "zai-oauth":
			return new URL("./zai.png", import.meta.url).href;
		default:
			return undefined;
	}
}
