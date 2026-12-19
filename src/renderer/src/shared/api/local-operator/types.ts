/**
 * Local Operator API Types
 * Generated from OpenAPI specification v0.3.7
 */

/**
 * Configuration metadata
 */
export type ConfigMetadata = {
	/** When the configuration was created */
	created_at: string;
	/** When the configuration was last modified */
	last_modified: string;
	/** Description of the configuration */
	description: string;
};

/**
 * Configuration values
 */
export type ConfigValues = {
	/** Maximum number of messages to keep in conversation history */
	conversation_length: number;
	/** Maximum number of messages to show in detail view */
	detail_length: number;
	/** Maximum number of learning history items to keep */
	max_learnings_history: number;
	/** Hosting provider (e.g., 'openrouter') */
	hosting: string;
	/** Model name to use (e.g., 'openai/gpt-4o-mini') */
	model_name: string;
	/** Whether to automatically save conversations */
	auto_save_conversation: boolean;
};

/**
 * Configuration response
 */
export type ConfigResponse = {
	/** Configuration version */
	version: string;
	/** Configuration metadata */
	metadata: ConfigMetadata;
	/** Configuration values */
	values: ConfigValues;
};

/**
 * Configuration update request
 */
export type ConfigUpdate = {
	/** Maximum number of messages to keep in conversation history */
	conversation_length?: number;
	/** Maximum number of messages to show in detail view */
	detail_length?: number;
	/** Maximum number of learning history items to keep */
	max_learnings_history?: number;
	/** Hosting provider (e.g., 'openrouter') */
	hosting?: string;
	/** Model name to use (e.g., 'openai/gpt-4o-mini') */
	model_name?: string;
	/** Whether to automatically save conversations */
	auto_save_conversation?: boolean;
};

/**
 * Enum representing the different roles in a conversation with an AI model.
 * Used to track who sent each message in the conversation history.
 * Maps to the standard roles used by LangChain message types.
 */
export type ConversationRole =
	| "system"
	| "user"
	| "assistant"
	| "human"
	| "ai"
	| "function"
	| "tool"
	| "chat";

/**
 * Enum representing the possible states of a job.
 */
export type JobStatus =
	| "pending"
	| "processing"
	| "completed"
	| "failed"
	| "cancelled";

/**
 * A record of a conversation with an AI model.
 */
export type ConversationRecord = {
	/** The content of the message */
	content: string;
	/** The role of the sender of the message */
	role: ConversationRole;
	/** Whether this message should be summarized */
	should_summarize?: boolean;
	/** Whether this message is temporary/ephemeral */
	ephemeral?: boolean;
	/** Whether this message has been summarized */
	summarized?: boolean;
	/** Whether this message is a system prompt */
	is_system_prompt?: boolean;
	/** When this message was created */
	timestamp?: string;
};

/**
 * Options for controlling the chat generation.
 */
export type ChatOptions = {
	/**
	 * Controls randomness in responses. Higher values like 0.8 make output more
	 * random, while lower values like 0.2 make it more focused and deterministic.
	 * Default: 0.8
	 */
	temperature?: number;
	/**
	 * Controls cumulative probability of tokens to sample from. Higher values (0.95) keep
	 * more options, lower values (0.1) are more selective. Default: 0.9
	 */
	top_p?: number;
	/**
	 * Limits tokens to sample from at each step. Lower values (10) are more selective,
	 * higher values (100) allow more variety. Default: 40
	 */
	top_k?: number;
	/**
	 * Maximum tokens to generate. Model may generate fewer if response completes
	 * before reaching limit. Default: 4096
	 */
	max_tokens?: number;
	/**
	 * List of strings that will stop generation when encountered. Default: None
	 */
	stop?: string[];
	/**
	 * Reduces repetition by lowering likelihood of repeated tokens.
	 * Range from -2.0 to 2.0. Default: 0.0
	 */
	frequency_penalty?: number;
	/**
	 * Increases diversity by lowering likelihood of prompt tokens.
	 * Range from -2.0 to 2.0. Default: 0.0
	 */
	presence_penalty?: number;
	/**
	 * Random number seed for deterministic generation. Default: None
	 */
	seed?: number;
};

/**
 * Request body for chat generation endpoint.
 */
export type ChatRequest = {
	/** Name of the hosting service to use for generation */
	hosting: string;
	/** Name of the model to use for generation */
	model: string;
	/** The prompt to generate a response for */
	prompt: string;
	/** Whether to stream the response token by token. Default: False */
	stream?: boolean;
	/** Optional list of previous messages for context */
	context?: ConversationRecord[];
	/** Optional generation parameters to override defaults */
	options?: ChatOptions;
	/** Optional list of file paths (local or remote) to be used in the analysis.
	 * These files are expected to be publicly accessible. */
	attachments?: string[];
};

/**
 * Request body for agent chat generation endpoint.
 */
export type AgentChatRequest = {
	/** Name of the hosting service to use for generation */
	hosting: string;
	/** Name of the model to use for generation */
	model: string;
	/** The prompt to generate a response for */
	prompt: string;
	/** Whether to stream the response token by token. Default: False */
	stream?: boolean;
	/** Optional generation parameters to override defaults */
	options?: ChatOptions;
	/**
	 * Whether to persist the conversation history by continuously updating the agent's
	 * conversation history with each new message. Default: False
	 */
	persist_conversation?: boolean;
	/**
	 * The ID of the user message that this job is responding to.  This will assign
	 * the ID to the new message in the conversation history such that it will not be
	 * duplicated on refresh.
	 */
	user_message_id?: string;
	/** Optional list of file paths (local or remote) to be used in the analysis.
	 * These files are expected to be publicly accessible. */
	attachments?: string[];
};

/**
 * Statistics about token usage for the chat request.
 */
export type ChatStats = {
	/** Total number of tokens used in prompt and completion */
	total_tokens: number;
	/** Number of tokens in the prompt */
	prompt_tokens: number;
	/** Number of tokens in the completion */
	completion_tokens: number;
};

/**
 * Response from chat generation endpoint.
 */
export type ChatResponse = {
	/** The generated text response */
	response: string;
	/** List of all messages including the new response */
	context: ConversationRecord[];
	/** Token usage statistics */
	stats: ChatStats;
};

/**
 * Health check result containing version information
 */
export type HealthCheckResult = {
	/** API server version */
	version: string;
};

/**
 * Response from health check endpoint.
 */
export type HealthCheckResponse = {
	/** HTTP status code */
	status: number;
	/** Health check message */
	message: string;
	/** Health check result containing version information (may be undefined in older server versions) */
	result?: HealthCheckResult;
};

/**
 * Data required to create a new agent.
 */
export type AgentCreate = {
	/** Agent's name */
	name: string;
	/**
	 * The security prompt for the agent. Allows a user to explicitly specify
	 * the security context for the agent's code security checks.
	 */
	security_prompt?: string;
	/** The hosting environment for the agent. Defaults to 'openrouter'. */
	hosting?: string;
	/** The model to use for the agent. Defaults to 'openai/gpt-4o-mini'. */
	model?: string;
	/** The description of the agent. */
	description?: string;
	/** Controls randomness in responses (0.0-1.0). Higher values make output more random. */
	temperature?: number;
	/** Controls cumulative probability of tokens to sample from (0.0-1.0). */
	top_p?: number;
	/** Limits tokens to sample from at each step. */
	top_k?: number;
	/** Maximum tokens to generate. */
	max_tokens?: number;
	/** List of strings that will stop generation when encountered. */
	stop?: string[];
	/** Reduces repetition by lowering likelihood of repeated tokens (-2.0 to 2.0). */
	frequency_penalty?: number;
	/** Increases diversity by lowering likelihood of prompt tokens (-2.0 to 2.0). */
	presence_penalty?: number;
	/** Random number seed for deterministic generation. */
	seed?: number;
};

/**
 * Data for updating an existing agent.
 */
export type AgentUpdate = {
	/** Agent's name */
	name?: string;
	/** Free text tags for the agent */
	tags?: string[];
	/** Enum categories (snake_case) for the agent */
	categories?: string[];
	/**
	 * The security prompt for the agent. Allows a user to explicitly specify
	 * the security context for the agent's code security checks.
	 */
	security_prompt?: string;
	/** The hosting environment for the agent. Defaults to 'openrouter'. */
	hosting?: string;
	/** The model to use for the agent. Defaults to 'openai/gpt-4o-mini'. */
	model?: string;
	/** The description of the agent. */
	description?: string;
	/** Controls randomness in responses (0.0-1.0). Higher values make output more random. */
	temperature?: number;
	/** Controls cumulative probability of tokens to sample from (0.0-1.0). */
	top_p?: number;
	/** Limits tokens to sample from at each step. */
	top_k?: number;
	/** Maximum tokens to generate. */
	max_tokens?: number;
	/** List of strings that will stop generation when encountered. */
	stop?: string[];
	/** Reduces repetition by lowering likelihood of repeated tokens (-2.0 to 2.0). */
	frequency_penalty?: number;
	/** Increases diversity by lowering likelihood of prompt tokens (-2.0 to 2.0). */
	presence_penalty?: number;
	/** Random number seed for deterministic generation. */
	seed?: number;
};

/**
 * Schema for getting an agent conversation.
 */
export type AgentGetConversationResult = {
	/** ID of the agent involved in the conversation */
	agent_id: string;
	/** Date of the last message in the conversation */
	last_message_datetime: string;
	/** Date of the first message in the conversation */
	first_message_datetime: string;
	/** List of messages in the conversation */
	messages?: ConversationRecord[];
	/** Current page number */
	page: number;
	/** Number of messages per page */
	per_page: number;
	/** Total number of messages in the conversation */
	total: number;
	/** Total number of messages queried */
	count: number;
};

/**
 * Standard response schema for CRUD operations.
 */
export type CRUDResponse<T = unknown> = {
	/** HTTP status code */
	status: number;
	/** Outcome message of the operation */
	message: string;
	/** The resulting data, which can be an object, paginated list, or empty. */
	result?: T;
};

/**
 * Validation error details
 */
export type ValidationError = {
	/** Location of the error */
	loc: (string | number)[];
	/** Error message */
	msg: string;
	/** Error type */
	type: string;
};

/**
 * HTTP validation error response
 */
export type HTTPValidationError = {
	/** List of validation errors */
	detail: ValidationError[];
};

/**
 * Agent list response
 */
export type AgentListResult = {
	/** Total number of agents */
	total: number;
	/** Current page number */
	page: number;
	/** Number of agents per page */
	per_page: number;
	/** List of agents */
	agents: AgentDetails[];
};

/**
 * Detailed information about an AI agent
 * Contains all properties needed to identify, display, and interact with an agent
 */
/** An agent's stored picture: the record core keeps in `agent.yml`. */
export type AgentAvatarMeta = {
	sha256: string;
	mime: "image/png" | "image/jpeg" | string;
	bytes: number;
	updated_at: string;
};

export type AgentDetails = {
	/** Unique identifier for the agent */
	id: string;
	/** Free text tags for the agent */
	tags?: string[];
	/** Enum categories (snake_case) for the agent */
	categories?: string[];
	/** Display name of the agent */
	name: string;
	/**
	 * The agent's profile picture, as `agent.yml` records it, or null when it has
	 * none (agent profile pictures contract, 2026-10-30). `sha256` is the digest
	 * of the stored file and is how every surface addresses the bytes; absent on
	 * a backend that predates the field, which reads exactly as null.
	 */
	avatar?: AgentAvatarMeta | null;
	/** ISO timestamp when the agent was created */
	created_date: string;
	/** Version string of the agent software */
	version: string;
	/** Security constraints applied to the agent */
	security_prompt: string;
	/** Provider/platform where the agent is hosted (e.g., 'openrouter') */
	hosting: string;
	/** Full model identifier including provider and model name (e.g., 'openai/gpt-4o-mini') */
	model: string;
	/** Human-readable description of the agent's purpose and capabilities */
	description: string;
	/** Content of the most recent message from this agent */
	last_message?: string;
	/** ISO timestamp of when the last message was sent */
	last_message_datetime?: string;
	/** Controls randomness in responses (0.0-1.0) */
	temperature?: number;
	/** Controls cumulative probability of tokens to sample from (0.0-1.0) */
	top_p?: number;
	/** Limits tokens to sample from at each step */
	top_k?: number;
	/** Maximum tokens to generate in response */
	max_tokens?: number;
	/** List of strings that will stop generation when encountered */
	stop?: string[];
	/** Reduces repetition by lowering likelihood of repeated tokens (-2.0 to 2.0) */
	frequency_penalty?: number;
	/** Increases diversity by lowering likelihood of prompt tokens (-2.0 to 2.0) */
	presence_penalty?: number;
	/** Random number seed for deterministic generation */
	seed?: number;
	/** Current working directory of the agent */
	current_working_directory?: string;
};

/**
 * Job details
 */
export type JobDetails = {
	/** Job ID */
	id: string;
	/** Associated agent ID */
	agent_id: string;
	/** Job status */
	status: JobStatus;
	/** Original prompt */
	prompt: string;
	/** Model used */
	model: string;
	/** Hosting environment */
	hosting: string;
	/** Creation timestamp */
	created_at: string;
	/** Start timestamp */
	started_at?: string;
	/** Completion timestamp */
	completed_at?: string;
	/** Job result (for completed jobs) */
	result?: {
		/** Generated response */
		response: string;
		/** Conversation context */
		context: ConversationRecord[];
		/** Token usage statistics */
		stats: ChatStats;
	};
	/** Current execution details */
	current_execution?: AgentExecutionRecord;
};

/**
 * Job list response
 */
export type JobListResult = {
	/** List of jobs */
	jobs: JobDetails[];
	/** Total count of jobs matching criteria */
	count: number;
};

/**
 * Job cleanup result
 */
export type JobCleanupResult = {
	/** Number of jobs removed */
	removed_count: number;
};

/**
 * Action type enum
 * Represents the different types of actions that can be taken in a conversation.
 * Used to track the type of action being taken in a conversation.
 */
export type ActionType =
	| "CODE" // Execute code
	| "DELEGATE" // Delegate/assign a task to another agent
	| "WRITE" // Write content
	| "EDIT" // Edit existing content
	| "DONE" // Complete the current task
	| "ASK" // Ask a question
	| "BYE" // End the conversation
	| "READ"; // Read content

/**
 * Execution type enum
 * Represents the different types of execution in a conversation workflow.
 * Used to track the execution phase within the agent's thought process.
 */
export type ExecutionType =
	| "plan" // Initial planning phase where the agent outlines its approach
	| "action" // Execution of specific actions like running code or accessing resources
	| "reflection" // Analysis and evaluation of previous actions and their results
	| "response" // Final response generation based on the execution results
	| "security_check" // Security check phase where the agent checks the safety of the code
	| "classification" // Classification phase where the agent classifies the user's request
	| "system" // An automatic static response from the system, such as an action cancellation
	| "user_input" // Input provided by the user
	| "info" // Informational message, like an import notification
	| "none"; // No specific execution type

/**
 * Agent execution history record
 */
export type AgentExecutionRecord = {
	/** ID of the execution, this is a uuidv4 string */
	id: string;
	/** Code that was executed */
	code: string;
	/** Standard output from the execution */
	stdout: string;
	/** Standard error output from the execution */
	stderr: string;
	/** Logging information */
	logging: string;
	/** Status message about the execution */
	message: string;
	/** Formatted print output */
	formatted_print: string;
	/** Role of the execution (e.g., system, assistant, user) */
	role: string;
	/** Execution status (success, error, etc.) */
	status: string;
	/** Timestamp of when the execution occurred */
	timestamp: string;
	/** Files associated with the execution */
	files: string[];
	/** Action type taken during the execution */
	action?: ActionType;
	/** Type of execution performed (plan, action, reflection, etc.) */
	execution_type: ExecutionType;
	/** The classification of the task that was performed */
	task_classification: string;
	/** Whether the execution is complete */
	is_complete: boolean;
	/** Whether the execution is streamable */
	is_streamable: boolean;
	/** The content of the execution for the WRITE action */
	content?: string;
	/** The file path of the action operation */
	file_path?: string;
	/** The replacements of the execution, in git diff format */
	replacements?: string;
	/** The agent being delegated to for the DELEGATE action */
	agent?: string;
	/** Learnings noted during this step about previous steps */
	learnings?: string;
	/** Thinking process of the agent */
	thinking?: string;
};

/**
 * Agent execution history result
 */
export type AgentExecutionHistoryResult = {
	/** ID of the agent */
	agent_id: string;
	/** List of execution records */
	history: AgentExecutionRecord[];
	/** Timestamp of the first execution */
	first_execution_datetime: string;
	/** Timestamp of the last execution */
	last_execution_datetime: string;
	/** Current page number */
	page: number;
	/** Number of executions per page */
	per_page: number;
	/** Total number of executions */
	total: number;
	/** Number of executions returned */
	count: number;
};

/**
 * Credential list result
 */
export type CredentialListResult = {
	/** List of credential keys */
	keys: string[];
};

/**
 * Credential update request
 */
export type CredentialUpdate = {
	/** Credential key */
	key: string;
	/** Credential value */
	value: string;
};

/**
 * System prompt response
 */
export type SystemPromptResponse = {
	/** The content of the system prompt */
	content: string;
	/** When the system prompt was last modified */
	last_modified: string;
};

/**
 * System prompt update request
 */
export type SystemPromptUpdate = {
	/** The new content for the system prompt */
	content: string;
};

// --- Schedule Types ---

/**
 * Enum representing the units for a schedule interval.
 */
export type ScheduleUnit = "minutes" | "hours" | "days";

/**
 * Request model for creating a new schedule.
 */
export type ScheduleCreateRequest = {
	/** The prompt for the scheduled task. */
	prompt: string;
	/** The interval value for the schedule (e.g., 5 for every 5 minutes). */
	interval: number;
	/** The unit for the interval (MINUTES, HOURS, DAYS). */
	unit: ScheduleUnit;
	/** Whether the schedule is active upon creation. Defaults to true. */
	is_active?: boolean;
	/** Whether this is a one-time schedule. Defaults to false. */
	one_time?: boolean;
	/** Optional UTC start time for the schedule. */
	start_time_utc?: string | null;
	/** Optional UTC end time for the schedule. */
	end_time_utc?: string | null;
};

/**
 * Response model for a schedule.
 */
export type ScheduleResponse = {
	/** Unique identifier for the schedule (UUID). */
	id: string;
	/** Unique identifier for the agent associated with the schedule (UUID). */
	agent_id: string;
	/** The prompt for the scheduled task. */
	prompt: string;
	/** The interval value for the schedule. */
	interval: number;
	/** The unit for the interval. */
	unit: ScheduleUnit;
	/** Whether the schedule is active. */
	is_active: boolean;
	/** Whether this is a one-time schedule. */
	one_time: boolean;
	/** Timestamp when the schedule was created (ISO 8601). */
	created_at: string;
	/** Timestamp of the last run (ISO 8601), or null if never run. */
	last_run_at?: string | null;
	/** Optional UTC start time for the schedule (ISO 8601). */
	start_time_utc?: string | null;
	/** Optional UTC end time for the schedule (ISO 8601). */
	end_time_utc?: string | null;
	/** Optional name for the schedule. */
	name?: string | null;
	/** Optional description for the schedule. */
	description?: string | null;
};

/**
 * Response model for a paginated list of schedules.
 */
export type ScheduleListResponse = {
	/** Total number of schedules. */
	total: number;
	/** Current page number. */
	page: number;
	/** Number of schedules per page. */
	per_page: number;
	/** List of schedules for the current page. */
	schedules: ScheduleResponse[];
};

/**
 * Request model for updating an existing schedule. All fields are optional.
 */
export type ScheduleUpdateRequest = {
	/** The prompt for the scheduled task. */
	prompt?: string | null;
	/** The interval value for the schedule. */
	interval?: number | null;
	/** The unit for the interval. */
	unit?: ScheduleUnit | null;
	/** Whether the schedule is active. */
	is_active?: boolean | null;
	/** Whether this is a one-time schedule. */
	one_time?: boolean | null;
	/** Optional UTC start time for the schedule. */
	start_time_utc?: string | null;
	/** Optional UTC end time for the schedule. */
	end_time_utc?: string | null;
};

// --- End Schedule Types ---

/**
 * Allowed agent categories (snake_case).
 * These should match the backend enum values.
 */
export const ALLOWED_AGENT_CATEGORIES = [
	"investment",
	"accounting",
	"healthcare",
	"legal",
	"software",
	"security",
	"role_play",
	"personal_assistance",
	"education",
	"marketing",
	"sales",
	"research",
	"analysis",
	"management",
	"social_media",
	"other",
];

// --- Transcription & Voice Lock API Types ---

/** Voice Lock operating modes (`stt.voice_lock.mode`, RFC §10.1–§10.2). */
export type VoiceLockMode = "off" | "first_speaker" | "voiceprint";

/** Voice Lock cosine-threshold sensitivity presets (`stt.voice_lock.sensitivity`). */
export type VoiceLockSensitivity = "relaxed" | "standard" | "strict";

/** Voice Lock failure disposition (`stt.voice_lock.fail_mode`). */
export type VoiceLockFailMode = "closed" | "degraded_passthrough";

/** Closed wire vocabulary for `speaker_isolation.outcome` (RFC §5.3). */
export type SpeakerIsolationOutcome =
	| "matched"
	| "no_target_speech"
	| "insufficient_audio"
	| "degraded_passthrough"
	| "none"
	| "first_speaker_kept";

/**
 * Validated speaker-isolation acknowledgement returned on Stage A Voice Lock
 * transcription responses (RFC §5.3, §10.1).
 */
export type SpeakerIsolationMetadata = {
	applied: boolean;
	mode: "none" | "first_speaker" | "voiceprint";
	profile_id?: string;
	model_id?: string;
	sensitivity?: VoiceLockSensitivity;
	outcome: SpeakerIsolationOutcome;
	degraded: boolean;
	degraded_reason?: string;
	speakers_detected: number;
	target_speakers_kept: string[];
	target_confidence: number | null;
	background_words_filtered: number;
	filter_latency_ms?: number;
};

/** Metadata-only enrolled voice profile (embeddings are never returned). */
export type VoiceProfile = {
	id: string;
	label: string;
	sensitivity: VoiceLockSensitivity;
	is_default: boolean;
	model_id: string;
	vector_dim: number;
	vector_count: number;
	consent_version: string;
	consent_accepted_at?: string;
	created_at: string;
	updated_at: string;
	last_used_at?: string;
	expires_at?: string;
};

/** Response payload for `GET /v1/stt/voice-profiles`. */
export type VoiceProfileListResponse = {
	profiles: VoiceProfile[];
};

/** Authoritative server-issued privacy and processor retention disclosure (RFC §6.3). */
export type VoiceProfileConsentDisclosure = {
	summary: string;
	enrollment_processing: string;
	storage_and_encryption: string;
	retention_and_erasure: string;
	batch_scratch_handling: string;
	transcription_vendor_terms: string;
};

/** Response payload for `GET /v1/stt/voice-profiles/consent`. */
export type VoiceProfileConsent = {
	consent_version: string;
	zero_retention_mode: boolean;
	inactivity_expiry_months: number;
	max_profiles: number;
	max_samples_per_profile: number;
	disclosure: VoiceProfileConsentDisclosure;
};

/** Response payload for `POST /v1/stt/voice-profiles/:id/test`. */
export type VoiceProfileTestResult = {
	profile_id: string;
	model_id?: string;
	sensitivity: VoiceLockSensitivity;
	score: number;
	threshold: number;
	effective_threshold?: number;
	matched: boolean;
	preset_matches: Record<string, boolean>;
	snr_db: number;
	voiced_secs: number;
	duration_secs: number;
};

/** Parameters for `POST /v1/stt/voice-profiles` (1–2 memory-only audio clips). */
export type CreateVoiceProfileParams = {
	files: File[];
	consent_accepted: true;
	consent_version: string;
	label?: string;
	sensitivity?: VoiceLockSensitivity;
	is_default?: boolean;
};

/** Parameters for `PATCH /v1/stt/voice-profiles/:id`. */
export type UpdateVoiceProfileParams = {
	label?: string;
	sensitivity?: VoiceLockSensitivity;
	is_default?: boolean;
};

/**
 * Parameters for creating a transcription.
 * Based on the multipart/form-data for the /v1/transcriptions endpoint.
 */
export type CreateTranscriptionParams = {
	/**
	 * Attended desktop dictation surfaces opt into `POST /v1/stt/transcriptions`
	 * (`composer=true`) so Voice Lock isolation and #5334 attribution apply.
	 */
	composer?: true;
	sessionId?: string;
	audioDurationS?: number;
	file: File;
	model?: string;
	prompt?: string;
	response_format?: string;
	temperature?: number;
	language?: string;
	provider?: string;
	speaker_isolation?: "none" | "first_speaker" | "voiceprint";
	voice_profile_id?: string;
	isolation_sensitivity?: VoiceLockSensitivity;
	isolation_fail_mode?: VoiceLockFailMode;
};

/**
 * Data part of the response when creating a transcription.
 * Preserves composer `cost`, `spend`, `provider`, and `stt_receipt_id`/`receipt`
 * dictation attribution fields (local-operator#5334) alongside optional
 * `speaker_isolation` metadata.
 */
export type RadientTranscriptionResponseData = {
	path?: string;
	text: string;
	provider: string;
	status: string;
	error?: string | null;
	duration?: number | null;
	duration_s?: number | null;
	cost?: Record<string, unknown> | null;
	spend?: Record<string, unknown> | null;
	stt_receipt_id?: string | null;
	receipt?: string | null;
	speaker_isolation?: SpeakerIsolationMetadata | null;
	// The OpenAPI spec indicates `additionalProperties: true`,
	// so we can allow other properties if needed, though not explicitly defined here.
	[key: string]: unknown;
};

/** Parameters for `POST /v1/stt/sessions` (long-form chunked transcription). */
export type CreateTranscriptionSessionParams = {
	provider?: string;
	model?: string;
	language?: string;
	vad_mode?: string;
	cleanup?: string;
	remove_disfluencies?: boolean;
	include_audio_events?: boolean;
	idempotency_key?: string;
	/** Optional Local Operator chat session ID for voice spend attribution. */
	session_id?: string;
};

/** Data returned by `POST /v1/stt/sessions`. */
export type TranscriptionSessionCreateData = {
	session_id: string;
	state: string;
	provider?: string;
	model?: string;
	language?: string | null;
	vad_mode?: string;
	next_chunk_index?: number;
	[key: string]: unknown;
};

/** Parameters for `POST /v1/stt/sessions/{sessionId}/chunks`. */
export type UploadTranscriptionSessionChunkParams = {
	/** Radient transcription session ID (`tsess_...`). */
	sessionId: string;
	file: File;
	chunkIndex: number;
	idempotencyKey: string;
	/** Optional Local Operator chat session ID for voice spend attribution. */
	chatSessionId?: string;
};

/** Data returned by `POST /v1/stt/sessions/{sessionId}/chunks`. */
export type TranscriptionSessionChunkData = {
	chunk_index: number;
	text: string;
	raw_text?: string | null;
	source_secs?: number;
	voiced_secs?: number;
	silence_skipped_secs?: number;
	skipped_silence?: boolean;
	skipped_reason?: string | null;
	is_flush?: boolean;
	next_chunk_index?: number;
	cost_usd?: number | null;
	billed_secs?: number;
	provider?: string;
	model?: string;
	spend?: Record<string, unknown> | null;
	[key: string]: unknown;
};

/** Parameters for `POST /v1/stt/sessions/{sessionId}/complete`. */
export type CompleteTranscriptionSessionParams = {
	/** Radient transcription session ID (`tsess_...`). */
	sessionId: string;
	/** Optional Local Operator chat session ID for voice spend attribution. */
	chatSessionId?: string;
};

/** Data returned by `POST /v1/stt/sessions/{sessionId}/complete`. */
export type TranscriptionSessionCompleteData = {
	session_id: string;
	state: string;
	transcript?: string | null;
	/** Optional explicit trailing flush text emitted on session completion. */
	flush_text?: string | null;
	trailing_text?: string | null;
	text?: string | null;
	/** Chunk list returned by agent-server/Radient on `/complete` (flush chunks marked `is_flush: true`). */
	chunks?: TranscriptionSessionChunkData[];
	source_secs_total?: number;
	voiced_secs_total?: number;
	silence_skipped_secs_total?: number;
	cost_usd_total?: number | null;
	reduction_pct?: number;
	total_source_secs?: number;
	total_voiced_secs?: number;
	total_silence_skipped_secs?: number;
	cost_reduction_pct?: number;
	total_cost_usd?: number | null;
	spend?: Record<string, unknown> | null;
	stt_receipt_id?: string | null;
	[key: string]: unknown;
};

/** Data returned by `GET /v1/stt/sessions/{sessionId}`. */
export type TranscriptionSessionStatusData = {
	session_id: string;
	state: string;
	provider?: string;
	model?: string;
	language?: string | null;
	vad_mode?: string;
	next_chunk_index?: number;
	transcript?: string;
	source_secs_total?: number;
	voiced_secs_total?: number;
	silence_skipped_secs_total?: number;
	cost_usd_total?: number | null;
	reduction_pct?: number;
	total_source_secs?: number;
	total_voiced_secs?: number;
	total_silence_skipped_secs?: number;
	total_cost_usd?: number | null;
	[key: string]: unknown;
};

/** Data returned by `DELETE /v1/stt/sessions/{sessionId}`. */
export type TranscriptionSessionCancelData = {
	session_id?: string;
	state?: string;
	cancelled?: boolean;
	[key: string]: unknown;
};

// --- End Transcription & Voice Lock API Types ---

// --- Speech API Types ---

/**
 * Request body for speech generation endpoint.
 */
export type SpeechRequest = {
	/** The text to generate speech from. */
	input: string;
	/** The instructions to use for generation. */
	instructions?: string;
	/**
	 * The model to use for generation. Optional since the agent-less speech
	 * press: the hub owns the speech model choice, and the daemon's own client
	 * omits the field when a caller named none (`radient_client.create_speech`:
	 * "a caller that named no voice must not have one invented client-side").
	 * A caller that leaves it out is asking the daemon for its configured model.
	 */
	model?: string;
	/**
	 * The voice to use for generation, or the female/male ALIAS the hub resolves
	 * to a voice id. Optional for the same reason `model` is: the daemon's
	 * `speech.voice.*` settings govern when a caller names none.
	 */
	voice?: string;
	/** The format of the audio response. Default: "mp3". */
	response_format?: string;
	/** The speed of the speech. Default: 1.0. */
	speed?: number;
	/** The provider to use for generation. Default: "openai". */
	provider?: string;
};

/**
 * Request body for agent speech generation endpoint.
 */
export type AgentSpeechRequest = {
	/** The text to generate speech from. */
	input_text: string;
	/** The format of the audio response. Default: "mp3". */
	response_format?: string;
	/**
	 * ISO 639-1 language code (e.g. "en", "es"). Optional and forwarded only
	 * when a caller sets it; the UI sends none yet - the field is here so the
	 * selection/message surfaces can pass a language without a second request
	 * shape. Dropped server-side for models that do not accept it.
	 */
	language_code?: string;
};

// --- End Speech API Types ---

// --- Agent Edit Types ---

/**
 * A single edit diff.
 */
export type EditDiff = {
	find: string;
	replace: string;
};

/**
 * Request body for agent edit endpoint.
 */
export type AgentEditFileRequest = {
	/** Live editor buffer, including an empty document. When supplied, file_path
	 * is display identity only; omission requests a server workspace read. */
	file_content?: string;
	/** The hosting service to use for the edit. */
	hosting: string;
	/** The model to use for the edit. */
	model: string;
	/** The path to the file to edit. */
	file_path: string;
	/** The selection to edit. */
	selection?: string;
	/** The prompt for the edit. */
	edit_prompt: string;
	/** The agent to use for the edit. */
	attachments?: string[];
};

/**
 * Response from agent edit endpoint.
 */
export type AgentEditFileResponse = {
	/** The path to the file that was edited. */
	file_path: string;
	/** The raw response from the model. */
	raw_response: string;
	/** The prompt for the edit. */
	edit_prompt: string;
	/** The generated edit diffs. */
	edit_diffs: EditDiff[];
};

// --- End Agent Edit Types ---
